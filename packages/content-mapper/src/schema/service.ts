/**
 * Service parameter schemas — the `Schema` field of a modda, bean or deployer
 * entry in `webda.module.json`.
 *
 * This is the first third of stage 7 and the easiest: plain configuration
 * objects, no accessors, no model semantics, but it exercises the whole
 * pipeline. 1,589 of the corpus's 4,154 schema nodes come from here.
 *
 * The schema is generated from the **type argument** of the service's base
 * clause — the `X` in `class Store extends Service<StoreParameters>` — not
 * from the service class and not from `loadParameters`. That is what
 * `ModuleGenerator.getSchemaNode` does, and the committed artefact reflects
 * it.
 */
import type { Checker, Project, Symbol as TsSymbol, Type } from "typescript/sync";
import { SyntaxKind } from "typescript/ast";
import type { ClassDeclaration, Node, TypeNode } from "typescript/ast";
import * as is from "typescript/ast/is";
import { readDocs } from "./annotations.ts";
import { SchemaConverter } from "./converter.ts";
import type { JSONSchema7 } from "./types.ts";

/** What is needed to find and convert a service's parameters. */
export interface ServiceSchemaOptions {
  /** Project the checker belongs to. */
  project: Project;
  /** The resident checker. */
  checker: Checker;
  /**
   * Base type the parameters must derive from. `ServiceParameters` for moddas
   * and beans, `DeployerResources` for deployers.
   */
  parametersBase?: string;
  /**
   * Add the free-form `openapi` property. True for moddas and beans, false
   * for deployers — `WebdaSchemaResults.generateSchemas` gates it the same
   * way.
   */
  addOpenApi?: boolean;
  /** `title` for the document; the service class name, not the parameters class. */
  title?: string;
}

/**
 * Find the parameters type node on a service class.
 *
 * Two shapes are accepted, matching `getSchemaNode`:
 *
 * - `class S extends Service<SParameters>` — the type argument
 * - `class S<T extends SParameters> extends Service<T>` — the constraint
 *
 * The base chain is walked because a service commonly names its parameters on
 * an intermediate class rather than on itself.
 * @param declaration - the service class
 * @param checker - the checker resolving base types
 * @param project - project used to resolve declaration handles
 * @param base - name of the type the parameters must derive from
 * @returns the type node, or undefined when the class declares none
 */
export function findParametersNode(
  declaration: ClassDeclaration,
  checker: Checker,
  project: Project,
  base = "ServiceParameters"
): TypeNode | undefined {
  for (const cls of classChain(declaration, checker, project)) {
    for (const clause of cls.heritageClauses ?? []) {
      if (clause.token !== SyntaxKind.ExtendsKeyword) continue;
      for (const heritage of clause.types) {
        for (const argument of heritage.typeArguments ?? []) {
          if (derivesFrom(checker.getTypeFromTypeNode(argument), base, checker)) return argument;
        }
      }
    }
    for (const parameter of cls.typeParameters ?? []) {
      const constraint = parameter.constraint;
      if (constraint && derivesFrom(checker.getTypeFromTypeNode(constraint), base, checker)) return constraint;
    }
  }
  return undefined;
}

/**
 * Find a model or behavior's static Parameters declaration, including inherited declarations.
 * @param declaration - configurable class
 * @param checker - type checker
 * @param project - active project
 * @returns parameter class declaration
 */
export function findStaticParametersDeclaration(
  declaration: ClassDeclaration,
  checker: Checker,
  project: Project
): ClassDeclaration | undefined {
  for (const cls of classChain(declaration, checker, project)) {
    for (const member of cls.members) {
      if (
        !is.isPropertyDeclaration(member) ||
        !is.isIdentifier(member.name) ||
        member.name.text !== "Parameters" ||
        !member.modifiers?.some(modifier => modifier.kind === SyntaxKind.StaticKeyword)
      )
        continue;
      return resolveClass(checker.getTypeAtLocation(member.initializer ?? member), project);
    }
  }
  return undefined;
}

/**
 * Generate a service's `Schema` entry.
 * @param declaration - the service class
 * @param options - checker, project and post-processing switches
 * @returns the schema, or undefined when the service declares no parameters
 */
export function generateServiceSchema(
  declaration: ClassDeclaration,
  options: ServiceSchemaOptions
): JSONSchema7 | undefined {
  const node = findParametersNode(declaration, options.checker, options.project, options.parametersBase);
  if (!node) return undefined;

  const converter = new SchemaConverter({ project: options.project, checker: options.checker, mode: "input" });
  const schema = converter.fromNode(node);

  // Both of these are applied after the recursive key sort in the TypeScript 6
  // pipeline, so they land at the end of their objects. `webda.module.json` is
  // compared by value, not by key order, but the same order is kept here so a
  // textual diff of the artefact stays clean.
  if (options.addOpenApi) {
    schema.properties ??= {};
    schema.properties.openapi = { type: "object", additionalProperties: true };
  }
  if (options.title) schema.title = options.title;
  return schema;
}

/**
 * JSON type of a value, as named by the JSON Schema `type` keyword.
 * @param value - the value
 * @returns the type name
 */
function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * The value a `@default` tag gives to a property, when it is a literal.
 *
 * `@default` is free text: it also documents defaults that are computed
 * (`twice keepAlive`), read from the environment, or built from a template
 * (`dist/${package.version}.zip`). Only a JSON literal of the property's own
 * type is a value the runtime can assign:
 *
 * - the text parses as JSON: `true`, `3`, `"text"`, `[]`, `{"a": 1}`. A
 *   string therefore has to be quoted — `@default us-east-1` cannot be told
 *   from `@default the unit name`;
 * - unquoted text is accepted when it is one of the property's `enum` values;
 * - the JSON type is the `type` of the property (or one of them), and one of
 *   the `enum` values when there is an enum. A property without `type` (a
 *   reference or a union) is not checked;
 * - a string holding a template (`${`) is left to whoever resolves it.
 * @param text - the tag text
 * @param property - the property schema
 * @returns `{ value }` for a literal, undefined otherwise
 */
export function literalDefaultOf(text: string, property: JSONSchema7): { value: unknown } | undefined {
  const trimmed = text.trim();
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return property.enum?.includes(trimmed) ? { value: trimmed } : undefined;
  }
  const type = jsonTypeOf(value);
  if (type === "string" && (value as string).includes("${")) return undefined;
  if (property.enum) return property.enum.includes(value as any) ? { value } : undefined;
  if (property.type === undefined) return { value };
  const types = Array.isArray(property.type) ? property.type : [property.type];
  return types.some(t => t === type || (t === "integer" && type === "number" && Number.isInteger(value)))
    ? { value }
    : undefined;
}

/**
 * Generate a service's `Defaults` entry: the parameters the runtime sets when
 * the configuration leaves them undefined.
 *
 * Read from the `@default` tags of the parameters class, see
 * {@link literalDefaultOf}. The `default` keyword of the schema cannot serve:
 * it also carries the descriptions, and the `false` written on every boolean
 * that declares nothing.
 * @param declaration - the service class
 * @param options - checker, project and parameters base
 * @param schema - the service schema, from {@link generateServiceSchema}
 * @returns the defaults, or undefined when there is none
 */
export function generateServiceDefaults(
  declaration: ClassDeclaration,
  options: Pick<ServiceSchemaOptions, "checker" | "project" | "parametersBase">,
  schema: JSONSchema7
): Record<string, unknown> | undefined {
  // A service with a schema has a parameters node, and its schema has properties: `type` at least
  const node = findParametersNode(declaration, options.checker, options.project, options.parametersBase)!;
  const properties = schema.properties as Record<string, JSONSchema7 | boolean | undefined>;
  const defaults: Record<string, unknown> = {};
  for (const property of options.checker.getPropertiesOfType(options.checker.getTypeAtLocation(node))) {
    // Methods and accessors of the parameters class are not in the schema
    const propertySchema = properties[property.name];
    if (typeof propertySchema !== "object") continue;
    const tag = readDocs(property, options.checker, options.project)
      .tags.filter(t => t.name === "default")
      .pop();
    const literal = tag && literalDefaultOf(tag.text, propertySchema);
    if (literal) defaults[property.name] = literal.value;
  }
  const names = Object.keys(defaults).sort();
  return names.length > 0 ? Object.fromEntries(names.map(name => [name, defaults[name]])) : undefined;
}

/**
 * A class declaration and each class it derives from, nearest first.
 *
 * Keyed on declaration rather than name: `class Store extends Store` is
 * ordinary in Webda, and a name-keyed guard stops the walk one link short.
 * @param declaration - the starting class
 * @param checker - the checker resolving base types
 * @param project - project used to resolve declaration handles
 * @returns the class declarations in the chain
 */
function classChain(declaration: ClassDeclaration, checker: Checker, project: Project): ClassDeclaration[] {
  const chain: ClassDeclaration[] = [];
  const seen = new Set<Node>();
  let current: ClassDeclaration | undefined = declaration;

  while (current && !seen.has(current) && chain.length < 64) {
    seen.add(current);
    chain.push(current);

    const symbol: TsSymbol | undefined = current.name ? checker.getSymbolAtLocation(current.name) : undefined;
    const declared: Type | undefined = symbol ? checker.getDeclaredTypeOfSymbol(symbol) : undefined;
    const baseType: Type | undefined = declared?.isClassOrInterface() ? checker.getBaseTypes(declared)[0] : undefined;
    current = baseType ? resolveClass(baseType, project) : undefined;
  }
  return chain;
}

/**
 * Whether a type is, or derives from, a named class.
 * @param type - the type to test
 * @param name - the base class name
 * @param checker - the checker resolving base types
 * @returns true on a match
 */
export function derivesFrom(type: Type, name: string, checker: Checker): boolean {
  const seen = new Set<number>();
  const queue: Type[] = [type];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current.id)) continue;
    seen.add(current.id);

    const symbol = current.getSymbol();
    if (symbol?.name === name) return true;

    // `Service<StoreParameters<T>>` hands back an instantiated reference, and
    // an instantiated reference reports no base types of its own. Re-resolving
    // through the symbol reaches the generic target, which does — without this
    // a generic parameters class silently falls back to the base
    // `ServiceParameters` and emits the wrong schema.
    const declared: Type = symbol ? checker.getDeclaredTypeOfSymbol(symbol) : current;
    const walkable = declared.isClassOrInterface() ? declared : current;
    if (!walkable.isClassOrInterface()) continue;
    queue.push(...checker.getBaseTypes(walkable));
  }
  return false;
}

/**
 * The class declaration behind a type, if it has one.
 * @param type - the type
 * @param project - project used to resolve the declaration handle
 * @returns the class declaration
 */
function resolveClass(type: Type, project: Project): ClassDeclaration | undefined {
  const symbol = type.getSymbol();
  const node = symbol?.valueDeclaration?.resolve(project) ?? symbol?.declarations[0]?.resolve(project);
  return node && is.isClassDeclaration(node) ? node : undefined;
}
