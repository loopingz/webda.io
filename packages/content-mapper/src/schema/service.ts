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
import { DEFAULT_TEMPLATE_KEYWORD, readDocs } from "./annotations.ts";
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
 *
 * Unlike model schemas, service parameter schemas disable automatic `default: false` on untagged booleans and
 * normalize every property's `@default` tag so that:
 * - valid JSON literals matching the property type stay in `default`
 * - `${...}` template/expression defaults are stored in `x-webda-default` (and omitted from `default`)
 * - non-literal prose descriptions are removed from `default`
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

  const converter = new SchemaConverter({
    project: options.project,
    checker: options.checker,
    mode: "input",
    disableBooleanDefaultToFalse: true
  });
  const schema = converter.fromNode(node);
  normalizeServiceDefaults(node, options, schema);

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

/** Valid dotted identifier path inside `${...}`. */
const PLACEHOLDER_PATH = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

/** Prototype-chain keys rejected in template paths. */
const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "prototype", "constructor"]);

/**
 * Check whether a placeholder path is a valid, safe dotted identifier.
 * @param path - the text inside `${...}`
 * @returns true when valid
 */
function isValidPlaceholderPath(path: string): boolean {
  if (!PLACEHOLDER_PATH.test(path)) return false;
  return !path.split(".").some(segment => FORBIDDEN_PATH_KEYS.has(segment));
}

/**
 * Check whether a template string contains at least one valid `${path}` placeholder and no malformed placeholders.
 * @param text - the candidate template string
 * @returns true when every `${...}` placeholder is valid and at least one is present
 */
function hasValidPlaceholders(text: string): boolean {
  let count = 0;
  let cursor = 0;
  let index: number;
  while ((index = text.indexOf("${", cursor)) !== -1) {
    const end = text.indexOf("}", index + 2);
    if (end === -1) return false;
    const inner = text.slice(index + 2, end);
    if (!isValidPlaceholderPath(inner)) return false;
    count++;
    cursor = end + 1;
  }
  return count > 0;
}

/**
 * Validate a numeric arithmetic expression over numeric literals and `${path}` placeholders.
 *
 * Grammar:
 * - `expr  := term (('+' | '-') term)*`
 * - `term  := unary (('*' | '/' | '%') unary)*`
 * - `unary := ('+' | '-') unary | primary`
 * - `primary := NUMBER | '${' PATH '}' | '(' expr ')'`
 * @param expr - the expression string
 * @returns true when the whole string is a valid arithmetic expression containing at least one placeholder
 */
function isValidNumericTemplate(expr: string): boolean {
  let pos = 0;
  let placeholders = 0;
  const skipWs = () => {
    while (pos < expr.length && /\s/.test(expr[pos])) pos++;
  };
  const parseExpr = (): boolean => {
    if (!parseTerm()) return false;
    while (true) {
      skipWs();
      if (expr[pos] === "+" || expr[pos] === "-") {
        pos++;
        if (!parseTerm()) return false;
      } else {
        return true;
      }
    }
  };
  const parseTerm = (): boolean => {
    if (!parseUnary()) return false;
    while (true) {
      skipWs();
      if (expr[pos] === "*" || expr[pos] === "/" || expr[pos] === "%") {
        pos++;
        if (!parseUnary()) return false;
      } else {
        return true;
      }
    }
  };
  const parseUnary = (): boolean => {
    skipWs();
    if (expr[pos] === "+" || expr[pos] === "-") {
      pos++;
      return parseUnary();
    }
    return parsePrimary();
  };
  const parsePrimary = (): boolean => {
    skipWs();
    if (pos >= expr.length) return false;
    if (expr[pos] === "(") {
      pos++;
      if (!parseExpr()) return false;
      skipWs();
      if (expr[pos] !== ")") return false;
      pos++;
      return true;
    }
    if (expr.startsWith("${", pos)) {
      const end = expr.indexOf("}", pos + 2);
      if (end === -1) return false;
      const inner = expr.slice(pos + 2, end);
      if (!isValidPlaceholderPath(inner)) return false;
      placeholders++;
      pos = end + 1;
      return true;
    }
    const numMatch = /^(?:\d+(?:\.\d+)?|\.\d+)/.exec(expr.slice(pos));
    if (numMatch) {
      pos += numMatch[0].length;
      return true;
    }
    return false;
  };
  if (!parseExpr()) return false;
  skipWs();
  return pos === expr.length && placeholders > 0;
}

/**
 * The value a `@default` tag gives to a property, when it is a literal.
 *
 * `@default` is free text: it also documents defaults that are computed
 * (`2*${keepAlive}`), read from the environment, or built from a template
 * (`dist/${package.version}.zip`). Only a JSON literal of the property's own
 * type belongs in JSON Schema `default`:
 *
 * - the text parses as JSON: `true`, `3`, `"text"`, `[]`, `{"a": 1}`. A
 *   string therefore has to be quoted — `@default us-east-1` cannot be told
 *   from `@default the unit name`;
 * - unquoted text is accepted when it is one of the property's `enum` values;
 * - the JSON type is the `type` of the property (or one of them), and one of
 *   the `enum` values when there is an enum. A property without `type` (a
 *   reference or a union) is not checked;
 * - a string holding a template (`${`) is handled by {@link templatedDefaultOf}.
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
 * The template expression a `@default` tag gives to a property, when it is a valid template.
 *
 * Accepts a single-line string (optionally JSON-quoted) containing `${path}` placeholders:
 * - for numeric-only properties (`number` / `integer`), the whole text must be a safe arithmetic expression over
 *   numbers and `${path}` placeholders (e.g. `2*${keepAlive}`, `(${keepAlive} + 1000) / 2`)
 * - for non-string, non-numeric properties (`boolean`, `array`, `object`, `null`), only a single `${path}`
 *   placeholder is accepted
 * - for string or untyped properties, any single-line template with valid `${path}` placeholders is accepted
 *   (e.g. `./${url}`, `http://host/${namespace}/${broker}`)
 * @param text - the tag text
 * @param property - the property schema
 * @returns `{ template }` for a valid template, undefined otherwise
 */
export function templatedDefaultOf(text: string, property: JSONSchema7): { template: string } | undefined {
  const trimmed = text.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return undefined;
  let expr = trimmed;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed !== "string" || /[\r\n]/.test(parsed)) return undefined;
      expr = parsed;
    } catch {
      return undefined;
    }
  }
  if (!hasValidPlaceholders(expr)) return undefined;
  const types = property.type === undefined ? [] : Array.isArray(property.type) ? property.type : [property.type];
  if (types.length > 0 && types.every(t => t === "number" || t === "integer")) {
    return isValidNumericTemplate(expr) ? { template: expr } : undefined;
  }
  if (types.length > 0 && !types.includes("string")) {
    return /^\$\{[^}]+\}$/.test(expr.trim()) ? { template: expr.trim() } : undefined;
  }
  return { template: expr };
}

/**
 * Recursively sort object keys in a JSON value so emitted schema defaults stay deterministic.
 * @param value - any JSON value
 * @returns a copy with sorted object keys
 */
function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map(key => [key, sortJson(record[key])])
    );
  }
  return value;
}

/**
 * Normalize `default` and `x-webda-default` on every top-level property of a service parameter schema.
 *
 * Properties whose default came from a TypeScript class initializer (with no `@default` tag) keep their literal
 * `default`. Properties with a `@default` tag keep `default` only when it is a valid typed literal, move valid
 * `${...}` expressions to `x-webda-default`, and drop prose descriptions from `default`.
 * @param node - the parameters type node
 * @param options - checker and project
 * @param schema - the generated service schema to normalize in place
 */
function normalizeServiceDefaults(
  node: TypeNode,
  options: Pick<ServiceSchemaOptions, "checker" | "project">,
  schema: JSONSchema7
): void {
  const properties = schema.properties as Record<string, JSONSchema7 | boolean | undefined> | undefined;
  if (!properties) return;
  for (const property of options.checker.getPropertiesOfType(options.checker.getTypeAtLocation(node))) {
    const propertySchema = properties[property.name];
    if (!propertySchema || typeof propertySchema !== "object") continue;
    const tag = readDocs(property, options.checker, options.project)
      .tags.filter(t => t.name === "default")
      .pop();
    if (!tag) continue;
    const literal = literalDefaultOf(tag.text, propertySchema);
    if (literal) {
      propertySchema.default = sortJson(literal.value);
      delete propertySchema[DEFAULT_TEMPLATE_KEYWORD];
      removeRequired(schema, property.name);
      continue;
    }
    const templated = templatedDefaultOf(tag.text, propertySchema);
    if (templated) {
      delete propertySchema.default;
      propertySchema[DEFAULT_TEMPLATE_KEYWORD] = templated.template;
      removeRequired(schema, property.name);
      continue;
    }
    // Prose or wrong-type @default is documentation only: keep it out of JSON Schema `default`.
    delete propertySchema.default;
    delete propertySchema[DEFAULT_TEMPLATE_KEYWORD];
  }
}

/**
 * Remove a property name from `schema.required`, deleting `required` when empty.
 * @param schema - the object schema
 * @param name - the property name
 */
function removeRequired(schema: JSONSchema7, name: string): void {
  if (!schema.required) return;
  const idx = schema.required.indexOf(name);
  if (idx === -1) return;
  schema.required.splice(idx, 1);
  if (schema.required.length === 0) delete schema.required;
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
