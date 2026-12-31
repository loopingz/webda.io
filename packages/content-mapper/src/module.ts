import { SchemaConverter } from "./schema/converter.ts";
/**
 * The whole `webda.module.json`, generated on the TypeScript 7.1 API.
 *
 * A port of `@webda/compiler`'s `ModuleGenerator.generate()` and its metadata
 * plugins (`metadata/*.ts`). The target is byte identity with the artefact the
 * TypeScript 6 generator writes, so key order is reproduced as carefully as
 * the values: `beans`, `deployers`, `moddas` and `models` are key-sorted with
 * the default code-unit sort (`JSONUtils.sortObject`), every other map keeps
 * insertion order, and insertion order follows the TypeScript 6 program walk.
 *
 * Discovery, reflection and the schemas are not reimplemented here — they
 * come from `module-discovery.ts` and `schema/*.ts`. What this file adds is
 * the remaining metadata (Relations, Ancestors, Subclasses, Actions, Events,
 * PrimaryKey, Plural, behaviours, commands, capabilities, Configuration) and
 * the assembly.
 *
 * The module holds no source digest: the compiler keeps it in `.webda/cache`
 * so the committed file only changes when its content does.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { ClassDeclaration, MethodDeclaration, Node, SourceFile } from "typescript/ast";
import { getJSDocTags, getTextOfJSDocComment, SyntaxKind } from "typescript/ast";
import * as is from "typescript/ast/is";
import { SymbolFlags } from "typescript/sync";
import type { Symbol as TsSymbol, Type } from "typescript/sync";
import {
  chainExtends,
  classTree,
  dependencyModel,
  type DependencyModel,
  discoverWebdaObjects,
  exportedName,
  instantiatedLinkTarget,
  polymorphicTargetTypes,
  outputTarget,
  packageOf,
  reflectAttributes,
  type DiscoveredObject,
  type DiscoveryOptions,
  type ReflectedAttribute,
  type Section
} from "./module-discovery.ts";
import { compileFlows, formatFlowError } from "./flows/compile.ts";
import { criticalMembers } from "./generators/critical.ts";
import type { CompiledFlow } from "./flows/types.ts";
import type { AnalysisContext } from "./plan.ts";
import { classPropertiesInTs6Order, ts6PropertyOrder } from "./property-order.ts";
import {
  backfillRelations,
  literalNamesOf,
  nestedRelationOf,
  relationPolicyOf,
  resolveRelation,
  type DeletePolicy,
  type RelationDependent
} from "./relations.ts";
import { generateModelSchemas } from "./schema/model.ts";
import { AttributeOwners } from "./schema/unreaddocs.ts";
import { actionNameOption, generateTopLevelSchemas } from "./schema/project.ts";
import { findParametersNode, findStaticParametersDeclaration, generateServiceSchema } from "./schema/service.ts";
import type { JSONSchema7 } from "./schema/types.ts";
import { literalOption } from "./schema/rest.ts";

/** Value of `$schema` in every generated module. */
export const WEBDA_MODULE_SCHEMA = "https://webda.io/schemas/webda.module.v4.json";

/** One `@Command` argument. */
export interface CommandArgDefinition {
  /**
   * Type
   */
  type: "string" | "number" | "boolean";
  /**
   * Whether required is enabled
   */
  required?: boolean;
  /**
   * Default
   */
  default?: string | number | boolean;
  /**
   * Alias
   */
  alias?: string;
  /**
   * Description
   */
  description?: string;
  /**
   * Deprecated
   */
  deprecated?: string;
}

/** One `@Command` / `@BuildCommand`. */
export interface CommandDefinition {
  /**
   * Description
   */
  description: string;
  /**
   * Method
   */
  method: string;
  /**
   * Args
   */
  args: Record<string, CommandArgDefinition>;
  /**
   * Requires
   */
  requires?: string[];
  /**
   * Phase
   */
  phase?: "application" | "packaging" | "resolved" | "initialized" | "repair";
  /**
   * Run the Core in debug mode for this command
   */
  debug?: boolean;
}

/** Who may reach an operation of a service, and through which transports: the options of its decorator. */
export interface OperationAccess {
  /** Permission query */
  permission?: string;
  /** Kept out of every transport: only written when true */
  hidden?: true;
  /** Second factor freshness */
  maxMfaAge?: number | string;
  /** Feature flag gating the operation */
  featureFlag?: string | true;
  /** Kept out of the REST transport */
  rest?: false;
  /** Kept out of the GraphQL transport */
  graphql?: false;
  /** Kept out of the gRPC transport */
  grpc?: false;
  /** Kept out of the MCP transport */
  mcp?: false;
  /** Options with a value only known at runtime: the access rules are not complete */
  unreadable?: string[];
}

/** A modda, bean or deployer entry. */
export interface ServiceEntry {
  /**
   * Import
   */
  Import: string;
  /**
   * Schema
   */
  Schema: JSONSchema7;
  /**
   * Configuration
   */
  Configuration?: string;
  /**
   * Capabilities
   */
  capabilities?: string[];
  /**
   * Commands
   */
  commands?: Record<string, CommandDefinition>;
  /**
   * Access rules of the operations, by method name: always there for a modda or a bean, empty without operation
   */
  operations?: Record<string, OperationAccess>;
}

/** Relations recorded for a model, in TypeScript 6 insertion order. */
export interface ModuleRelations {
  /** `onDelete`: policy applied to this model when the parent is deleted, `CASCADE` by default. */
  parent?: { attribute: string; model?: string; onDelete?: DeletePolicy };
  /** `onDelete` is omitted for the default `NONE`; `ownership` marks a `Contains`. */
  links?: { attribute: string; model?: string; type: string; onDelete?: DeletePolicy; ownership?: "CONTAINS" }[];
  /** Polymorphic references, optionally constrained to exact model identifiers. */
  polymorphicLinks?: { attribute: string; models?: string[] }[];
  /**
   * Queries
   */
  queries?: { attribute: string; model?: string; targetAttribute?: string }[];
  /**
   * Maps
   */
  maps?: {
    attribute: string;
    cascadeDelete: boolean;
    model?: string;
    targetLink: string;
    targetAttributes: string[];
  }[];
  /**
   * Behaviors
   */
  behaviors?: { attribute: string; behavior: string }[];
  /** Attributes tagged `@Index` / `@Unique`, those sharing a `name` forming one composite index. */
  indexes?: { attribute: string; unique?: boolean; name?: string }[];
  /** Models declaring this model as their parent. */
  children?: string[];
  /** Relations of other models targeting this model, with a policy other than `NONE`. */
  dependents?: RelationDependent[];
}

/** A model entry. */
export interface ModelEntry {
  /**
   * Plural
   */
  Plural: string;
  /**
   * Import
   */
  Import: string;
  /**
   * Relations
   */
  Relations: ModuleRelations;
  /**
   * Ancestors
   */
  Ancestors: string[];
  /**
   * Subclasses
   */
  Subclasses: string[];
  /**
   * Reflection
   */
  Reflection: Record<string, ReflectedAttribute>;
  /**
   * Schemas
   */
  Schemas: Record<string, JSONSchema7>;
  /**
   * Actions
   */
  Actions: Record<string, Record<string, unknown>>;
  /**
   * The access options of the actions are recorded, absent without action
   */
  ActionsAccess?: true;
  /** Operations `@Restrict` keeps out of the domain, `true` for all: only when the model or an ancestor has some. */
  Restrict?: true | string[];
  /**
   * `Restrict` holds all the restrictions of the model, those of its other ancestors are discarded: the class or an
   * ancestor of the project has `@Restrict.replace`. A reader that ignores it adds the lists, which restricts more.
   */
  RestrictReplace?: true;
  /** The class is `abstract`: the domain does not create objects of it. */
  Abstract?: true;
  /** `@Shared()` methods, only when the model declares some. */
  Shared?: Record<string, SharedMethodEntry>;
  /**
   * Events
   */
  Events: string[];
  /**
   * Primary key
   */
  PrimaryKey: string[];
  /**
   * Primary key separator
   */
  PrimaryKeySeparator?: string;
  /**
   * Identifier
   */
  Identifier: string;
  /**
   * Aliases
   */
  Aliases?: string[];
  /**
   * The attributes Webda sets on a write: the one tagged `@createdAt` on creation, the one tagged `@updatedAt`
   * on every write. Only when the model, or an ancestor, tags one.
   */
  Timestamps?: ModelTimestamps;
}

/** The date attributes of a model that Webda maintains. */
export interface ModelTimestamps {
  /** Attribute tagged `@createdAt` */
  createdAt?: string;
  /** Attribute tagged `@updatedAt` */
  updatedAt?: string;
}

/** A model method shared with the frontend SDK. */
export interface SharedMethodEntry {
  /** Static method. */
  static?: boolean;
  /** The method declaration, decorators removed, type annotations kept. */
  source: string;
  /** Identifiers used from the allowlisted modules, by module specifier. */
  imports?: Record<string, string[]>;
}

/** Modules a `@Shared` method may import from when the application sets no `sharedImports`. */
export const DEFAULT_SHARED_IMPORTS = ["@webda/utils", "@webda/ql"];

/** A behaviour entry. */
export interface BehaviorEntry {
  /**
   * Identifier
   */
  Identifier: string;
  /**
   * Import
   */
  Import: string;
  /**
   * Actions
   */
  Actions: Record<string, Record<string, unknown>>;
  /**
   * The access options of the actions are recorded, absent without action
   */
  ActionsAccess?: true;
}

/** `webda.module.json`. */
export interface WebdaModuleJson {
  /**
   * $schema
   */
  $schema: string;
  /**
   * Beans
   */
  beans: Record<string, ServiceEntry>;
  /**
   * Deployers
   */
  deployers: Record<string, ServiceEntry>;
  /**
   * Moddas
   */
  moddas: Record<string, ServiceEntry>;
  /**
   * Models
   */
  models: Record<string, ModelEntry>;
  /**
   * Schemas
   */
  schemas: Record<string, JSONSchema7>;
  /**
   * Behaviors
   */
  behaviors: Record<string, BehaviorEntry>;
  /**
   * Capabilities
   */
  capabilities?: Record<string, string>;
  /**
   * Flows compiled from the `.flow.ts` files, by flow id (`<Class>.<Method>`): present only when there is one
   */
  flows?: Record<string, CompiledFlow>;
  /**
   * The `@critical` attributes of the models and behaviors, with the classes declaring each: present only when there
   * is one. The `no-critical-read` rule of `@webda/eslint-plugin` reads it.
   */
  critical?: Record<string, string[]>;
}

/** A Webda class declared in a file that does not follow the naming convention. */
export interface NamingViolation {
  /** Absolute path of the offending source file. */
  fileName: string;
  /** Class that triggered the requirement. */
  className: string;
  /** Section it was classified into. */
  section: string;
  /** Suffix the file is required to carry. */
  expectedSuffix: string;
}

/** Options for {@link generateWebdaModule}. */
export interface ModuleOptions {
  /** Application root. */
  appPath: string;
  /** Source root; defaults to the tsconfig `rootDir`, else `<appPath>/src`. */
  rootDir?: string;
  /** Output root; defaults to the tsconfig `outDir`, else `<appPath>/lib`. */
  outDir?: string;
  /** Namespace prefix applied to unqualified names. */
  namespace?: string;
  /**
   * Top-level `capabilities`. Defaults to `webda.capabilities` from the
   * application's `package.json`.
   */
  capabilities?: Record<string, string>;
  /**
   * Modules a `@Shared` model method may import from; {@link DEFAULT_SHARED_IMPORTS}
   * by default.
   */
  sharedImports?: string[];
}

/** What {@link generateWebdaModule} returns. */
export interface ModuleResult {
  /** The module, ready to serialise. */
  module: WebdaModuleJson;
  /** Files the content mapper cannot claim; the caller decides how loud to be. */
  namingViolations: NamingViolation[];
  /**
   * Problems the TypeScript 6 generator would have thrown on — an unresolved
   * parent or query model, an unconvertible schema. Reported rather than
   * thrown so the rest of the module is still inspectable.
   */
  errors: string[];
  /**
   * Problems that do not prevent the build: a service defining a
   * `loadParameters()` nothing calls, a `_` or `__` attribute of a model
   * without `@readOnly` or `@serverOnly`. The caller logs them.
   */
  warnings: string[];
}

/** Suffixes the content mapper is registered for. */
const MAPPED_SUFFIXES = [".model.ts", ".service.ts", ".flow.ts", ".model.wts", ".service.wts", ".flow.wts"];

/** Suffix suggested for a section when a file has none of {@link MAPPED_SUFFIXES}. */
const SECTION_SUFFIX: Record<string, string> = {
  models: ".model.ts",
  moddas: ".service.ts",
  beans: ".service.ts",
  deployers: ".service.ts"
};

/**
 * Plural of an English noun, as `@webda/compiler`'s `getPlural`.
 *
 * https://www.teflcourse.net/english-grammar-corner/changing-nouns-from-singular-to-plural/
 * @param name - the singular noun
 * @returns the pluralized form
 */
export function getPlural(name: string): string {
  const isVowel = (char: string) => "aeiouy".includes(char.toLowerCase());
  if (name.endsWith("y")) {
    if (isVowel(name.charAt(name.length - 2))) return name + "s";
    return name.substring(0, name.length - 1) + "ies";
  }
  if (name.endsWith("fe")) return name.substring(0, name.length - 2) + "ves";
  if (name.endsWith("f")) return name.substring(0, name.length - 1) + "ves";
  if (name.endsWith("on")) return name.substring(0, name.length - 2) + "a";
  if (name.endsWith("is")) return name.substring(0, name.length - 2) + "es";
  if (name.endsWith("man")) return name.substring(0, name.length - 3) + "men";
  if (
    name.endsWith("s") ||
    name.endsWith("ss") ||
    name.endsWith("sh") ||
    name.endsWith("ch") ||
    name.endsWith("x") ||
    name.endsWith("z") ||
    name.endsWith("o")
  ) {
    return name + "es";
  }
  return name + "s";
}

/**
 * `JSONUtils.sortObject`: keys in default (code unit) order, entries the
 * transformer maps to a falsy value dropped.
 * @param unordered - the map
 * @param transformer - value mapper
 * @returns the sorted map
 */
export function sortObject<T, U = T>(unordered: Record<string, T>, transformer: (value: T) => U = v => v as any) {
  const sorted: Record<string, U> = {};
  for (const key of Object.keys(unordered).sort()) {
    const value = transformer(unordered[key]);
    if (!value) continue;
    sorted[key] = value;
  }
  return sorted;
}

/**
 * Text of a node, as `Node.getText()`.
 * @param ctx - analysis context
 * @param node - the node
 * @returns the source text
 */
function text(ctx: AnalysisContext, node: Node): string {
  return ctx.textOf(sourceFileOf(node), node);
}

/**
 * The source file a node belongs to.
 * @param node - the node
 * @returns its file
 */
function sourceFileOf(node: Node): SourceFile {
  const direct = (node as any).getSourceFile?.() ?? (node as any)._sourceFile;
  if (direct) return direct;
  /* v8 ignore start */
  let current: Node | undefined = node;
  while (current && current.kind !== SyntaxKind.SourceFile) current = current.parent;
  return current as SourceFile;
  /* v8 ignore stop */
}

/**
 * Decorators on a node, from its `modifiers`.
 * @param node - a class element or class
 * @returns the decorator nodes
 */
function decoratorsOf(node: Node): any[] {
  return ((node as any).modifiers ?? []).filter((modifier: Node) => modifier.kind === SyntaxKind.Decorator);
}

/**
 * Decorator name, for both `@Name` and `@Name()`, as `getDecoratorName`.
 * @param ctx - analysis context
 * @param decorator - the decorator
 * @returns the name, when the expression is an identifier or a call on one
 */
function decoratorName(ctx: AnalysisContext, decorator: any): string | undefined {
  const expression = decorator.expression;
  if (is.isCallExpression(expression) && is.isIdentifier((expression as any).expression)) {
    return text(ctx, (expression as any).expression);
  }
  if (is.isIdentifier(expression)) return text(ctx, expression);
  return undefined;
}

/**
 * Whether a method carries `@Action` or `@Operation`.
 * @param ctx - analysis context
 * @param method - the method
 * @returns true when decorated
 */
function hasOperationDecorator(ctx: AnalysisContext, method: Node): boolean {
  return decoratorsOf(method).some(decorator => {
    const name = decoratorName(ctx, decorator);
    return name === "Action" || name === "Operation";
  });
}

/**
 * Whether the options of an operation have a `permissionQuery`
 *
 * The value counts more than its type, where the option can be optional: the constants are followed to their value.
 * @param ctx - analysis context
 * @param node - the expression of the options
 * @returns true when they have it, false too when only the start of the application can tell
 */
function hasPermissionQuery(ctx: AnalysisContext, node: any): boolean {
  if (!node) return false;
  if (is.isAsExpression(node) || is.isSatisfiesExpression(node) || is.isParenthesizedExpression(node)) {
    return hasPermissionQuery(ctx, (node as any).expression);
  }
  if (is.isObjectLiteralExpression(node)) {
    return (node as any).properties.some((property: any) =>
      is.isSpreadAssignment(property)
        ? hasPermissionQuery(ctx, (property as any).expression)
        : (property.name.text ?? literalOption(property.name.expression)) === "permissionQuery"
    );
  }
  if (is.isIdentifier(node)) {
    const declaration: any = valueDeclarationOf(ctx, resolveAlias(ctx, ctx.checker.getSymbolAtLocation(node)));
    if (declaration?.initializer) return hasPermissionQuery(ctx, declaration.initializer);
  }
  const option = ctx.checker.getPropertyOfType(ctx.checker.getTypeAtLocation(node)!, "permissionQuery");
  return option !== undefined && !(option.flags & SymbolFlags.Optional);
}

/**
 * Errors for the `permissionQuery` option of `@Operation` and `@Action`: the core never checks it, so an operation that
 * has it instead of `permission` is open to every caller
 * @param ctx - analysis context
 * @returns one error per method
 */
function permissionQueryErrors(ctx: AnalysisContext): string[] {
  const errors: string[] = [];
  const classes = ctx.sourceFiles
    .filter(sf => !sf.fileName.endsWith(".spec.ts"))
    .flatMap(sf => sf.statements.filter(statement => is.isClassDeclaration(statement)));
  for (const cls of classes) {
    for (const method of cls.members.filter(member => hasOperationDecorator(ctx, member))) {
      const found = decoratorsOf(method).some(decorator => {
        const name = decoratorName(ctx, decorator);
        if (name !== "Action" && name !== "Operation") return false;
        return hasPermissionQuery(ctx, (decorator.expression as any).arguments?.[0]);
      });
      if (!found) continue;
      errors.push(
        `Operation ${cls.name?.text ?? "default"}.${text(ctx, (method as MethodDeclaration).name)}: permissionQuery is ` +
          "not supported and nothing checks it, use permission"
      );
    }
  }
  return errors;
}

/**
 * Whether a node carries the `static` keyword.
 * @param node - the node
 * @returns true when static
 */
function isStaticMember(node: Node): boolean {
  return ((node as any).modifiers ?? []).some((modifier: Node) => modifier.kind === SyntaxKind.StaticKeyword);
}

/** The declarations a `@critical` tag can be written on */
const DOCUMENTED: ((node: Node) => boolean)[] = [
  is.isPropertyDeclaration,
  is.isPropertySignatureDeclaration,
  is.isMethodDeclaration,
  is.isMethodSignatureDeclaration,
  is.isGetAccessorDeclaration,
  is.isSetAccessorDeclaration,
  is.isClassDeclaration,
  is.isInterfaceDeclaration,
  is.isTypeAliasDeclaration,
  is.isFunctionDeclaration,
  is.isVariableStatement,
  is.isEnumDeclaration
];

/**
 * The `@critical` attributes of the models and behaviors, and the tags found anywhere else: only an attribute of a
 * model or of a behavior is kept out of what is serialized.
 * @param ctx - analysis context
 * @param owners - the model and behavior classes
 * @returns the classes declaring each attribute, and one error per misplaced tag
 */
function criticalAttributesOf(
  ctx: AnalysisContext,
  owners: ClassDeclaration[]
): { critical: Record<string, string[]>; errors: string[] } {
  const critical: Record<string, string[]> = {};
  const errors: string[] = [];
  const allowed = new Set<Node>();
  for (const declaration of owners) {
    const sf: SourceFile = (declaration as any).getSourceFile();
    for (const member of criticalMembers(ctx, sf, declaration)) {
      allowed.add(member);
      (critical[member.name.text] ??= []).push(declaration.name?.text ?? "class");
    }
  }
  /**
   * Report the tags of a node and of what it holds.
   * @param sf - its file
   * @param node - the node
   */
  const visit = (sf: SourceFile, node: Node): void => {
    // What holds a documentation comment of its own: the tags of a declaration are also the ones of its parts
    const documented = DOCUMENTED.some(isKind => isKind(node));
    if (documented && !allowed.has(node) && findTag(node, "critical")) {
      const name = [(node.parent as any)?.name?.text, (node as any).name?.text].filter(Boolean).join(".");
      errors.push(
        `${sf.fileName}: @critical is on ${name || "a declaration"}: it is only for an attribute of a model or of a behavior`
      );
    }
    node.forEachChild(child => {
      visit(sf, child);
    });
  };
  for (const sf of ctx.sourceFiles) {
    if (sf.fileName.endsWith(".spec.ts") || !sf.text.includes("@critical")) continue;
    sf.statements.forEach(statement => visit(sf, statement));
  }
  for (const classes of Object.values(critical)) classes.sort();
  return { critical: sortObject(critical), errors };
}

/**
 * The attributes of a model or a behavior named like the server-managed ones of Webda 3 (`_name` read-only,
 * `__name` server-only) that do not state it: the name of an attribute means nothing, so `__name` would be sent to
 * clients and `_name` taken from them.
 *
 * Private and protected attributes are in no schema. In a behavior only `__name` is reported: a client never
 * writes the state of a behavior.
 * @param declaration - the model or behavior class
 * @param fileName - its file, for the message
 * @param model - false for a behavior
 * @returns one warning per attribute
 */
function visibilityWarnings(declaration: ClassDeclaration, fileName: string, model: boolean): string[] {
  const warnings: string[] = [];
  const className = declaration.name?.text ?? "class";
  for (const member of declaration.members) {
    const name: unknown = (member as any).name?.text;
    if (!is.isPropertyDeclaration(member) || typeof name !== "string" || !name.startsWith("_")) continue;
    const modifiers: Node[] = (member as any).modifiers ?? [];
    const has = (kind: SyntaxKind) => modifiers.some(modifier => modifier.kind === kind);
    if (has(SyntaxKind.StaticKeyword) || has(SyntaxKind.PrivateKeyword) || has(SyntaxKind.ProtectedKeyword)) {
      continue;
    }
    if (findTag(member, "serverOnly") || findTag(member, "critical") || findTag(member, "SchemaIgnore")) continue;
    if (name.startsWith("__")) {
      warnings.push(
        `${fileName}: ${className}.${name} is sent to clients, the \`__\` prefix does not make it server-only. ` +
          `Add @serverOnly to its JSDoc (\`webdac code\` does it)`
      );
    } else if (
      model &&
      !has(SyntaxKind.ReadonlyKeyword) &&
      !findTag(member, "readOnly") &&
      !findTag(member, "readonly") &&
      // Set by Webda, so not taken from a client
      !findTag(member, "createdAt") &&
      !findTag(member, "updatedAt")
    ) {
      warnings.push(
        `${fileName}: ${className}.${name} is accepted from clients, the \`_\` prefix does not make it read-only. ` +
          `Add @readOnly to its JSDoc or make it readonly (\`webdac code\` does it)`
      );
    }
  }
  return warnings;
}

/** The attributes Webda 3 maintained on every model, and the tag that has Webda 4 maintain them. */
const LEGACY_TIMESTAMPS: Record<string, [tag: keyof ModelTimestamps, when: string]> = {
  _creationDate: ["createdAt", "on creation"],
  creationDate: ["createdAt", "on creation"],
  _lastUpdate: ["updatedAt", "on every write"],
  lastUpdate: ["updatedAt", "on every write"]
};

/**
 * The attributes of a model named like the dates Webda 3 set on every model (`_creationDate`, `_lastUpdate`, and
 * the same without the prefix) that are not tagged `@createdAt` or `@updatedAt`: nothing sets them anymore.
 * @param declaration - the model class
 * @param fileName - its file, for the message
 * @returns one warning per attribute
 */
function timestampWarnings(declaration: ClassDeclaration, fileName: string): string[] {
  const warnings: string[] = [];
  for (const member of declaration.members) {
    const name: unknown = (member as any).name?.text;
    if (!is.isPropertyDeclaration(member) || typeof name !== "string" || !Object.hasOwn(LEGACY_TIMESTAMPS, name)) {
      continue;
    }
    const modifiers: Node[] = (member as any).modifiers ?? [];
    if (modifiers.some(modifier => modifier.kind === SyntaxKind.StaticKeyword)) continue;
    const [tag, when] = LEGACY_TIMESTAMPS[name];
    if (findTag(member, tag)) continue;
    warnings.push(
      `${fileName}: ${declaration.name?.text ?? "class"}.${name} is no longer set by Webda. ` +
        `Add @${tag} to its JSDoc to have it set ${when}`
    );
  }
  return warnings;
}

/**
 * The methods of a model that Webda 3 called and that nothing calls anymore, with what replaces them
 *
 * `@webda/core` has the same list, to warn when the application starts.
 */
export const FORMER_MODEL_HOOKS: Readonly<Record<string, string>> = {
  attributePermission: "getProtectedAttributes(context) for the writes and toDTO() for the reads",
  validate: "the schema, canAct(), or a listener of Create, Update and Patch that throws",
  checkAct: "canAct()",
  _onSave: "a listener of Create, or prepareCreate(context) when a client creates the object",
  _onSaved: "a listener of Created",
  _onUpdate: "a listener of Update and Patch",
  _onUpdated: "a listener of Updated and Patched",
  _onGet: "toDTO() for what a client reads, toDTOAsync() when it reads other objects; nothing is called otherwise",
  _onDelete: "a listener of Delete",
  _onDeleted: "a listener of Deleted",
  toStoredJSON: "@serverOnly for what clients must not read, or a serializer for another stored form"
};

/**
 * The methods a model declares under the name of a Webda 3 hook: they compile, and what they protected is open.
 * An operation of that name is called, it is not reported.
 * @param ctx - analysis context
 * @param declaration - the model class
 * @param fileName - its file, for the message
 * @returns one warning per method
 */
function formerHookWarnings(ctx: AnalysisContext, declaration: ClassDeclaration, fileName: string): string[] {
  const warnings: string[] = [];
  for (const member of declaration.members) {
    const { name, modifiers = [], initializer } = member as any;
    const hook: unknown = name?.text;
    if (typeof hook !== "string" || !Object.hasOwn(FORMER_MODEL_HOOKS, hook)) continue;
    const callable =
      is.isMethodDeclaration(member) ||
      (initializer && [SyntaxKind.ArrowFunction, SyntaxKind.FunctionExpression].includes(initializer.kind));
    if (!callable || modifiers.some((modifier: Node) => modifier.kind === SyntaxKind.StaticKeyword)) continue;
    if (hasOperationDecorator(ctx, member)) continue;
    warnings.push(
      `${fileName}: ${declaration.name!.text}.${hook}() is a hook of Webda 3 that is never called. ` +
        `Use ${FORMER_MODEL_HOOKS[hook]}`
    );
  }
  return warnings;
}

/**
 * The attributes of a model tagged `@createdAt` and `@updatedAt`, its own and inherited, read from its stored
 * schema.
 * @param stored - the `Stored` schema of the model
 * @returns the attributes when valid, or why they are not: a tag on two attributes, or on one that is not a Date
 */
function timestampsOf(stored: JSONSchema7 | undefined): { timestamps?: ModelTimestamps; errors: string[] } {
  const timestamps: ModelTimestamps = {};
  const errors: string[] = [];
  for (const tag of ["createdAt", "updatedAt"] as const) {
    const tagged = Object.entries(stored?.properties ?? {}).filter(([, schema]) => (schema as any)[tag] === true);
    if (tagged.length > 1) {
      errors.push(`@${tag} is on ${tagged.map(([name]) => name).join(" and ")}, a model has one`);
      continue;
    }
    for (const [name, schema] of tagged) {
      if ((schema as JSONSchema7).format !== "date-time") {
        errors.push(`@${tag} is on ${name}, which is not a Date`);
      } else {
        timestamps[tag] = name;
      }
    }
  }
  return errors.length || !Object.keys(timestamps).length ? { errors } : { timestamps, errors };
}

/**
 * The first `@tagName` JSDoc tag on a node.
 * @param node - the declaration
 * @param tagName - tag to find
 * @returns the tag
 */
function findTag(node: Node, tagName: string): any {
  /* v8 ignore start */
  try {
    return getJSDocTags(node).find(tag => tag.tagName.text === tagName);
  } catch {
    return undefined;
  }
  /* v8 ignore stop */
}

/**
 * `getTagsName`: every `Webda*` tag, valued by the first token of its payload
 * or the class name.
 * @param node - the declaration
 * @returns tag name to value
 */
function webdaTags(node: Node): Record<string, string> {
  const tags: Record<string, string> = {};
  let found: readonly any[] = [];
  /* v8 ignore start */
  try {
    found = getJSDocTags(node);
  } catch {
    found = [];
  }
  /* v8 ignore stop */
  for (const tag of found) {
    const name: string = tag.tagName.text;
    if (name.startsWith("Webda")) {
      tags[name] =
        (getTextOfJSDocComment(tag.comment) ?? "").trim().replace(/\s+/g, " ").split(" ").shift() ||
        (node as any).name?.text;
    } else if (name.startsWith("Schema")) {
      tags[name] = (getTextOfJSDocComment(tag.comment) ?? "").trim();
    }
  }
  return tags;
}

/**
 * Follow an alias to its target.
 * @param ctx - analysis context
 * @param symbol - the symbol
 * @returns the resolved symbol
 */
function resolveAlias(ctx: AnalysisContext, symbol: TsSymbol | undefined): TsSymbol | undefined {
  if (!symbol) return symbol;
  if (!(symbol.flags & SymbolFlags.Alias)) return symbol;
  /* v8 ignore start */
  try {
    return ctx.checker.getAliasedSymbol(symbol);
  } catch {
    return symbol;
  }
  /* v8 ignore stop */
}

/**
 * Resolved declaration nodes of a symbol.
 * @param ctx - analysis context
 * @param symbol - the symbol
 * @returns the declarations
 */
function declarationsOf(ctx: AnalysisContext, symbol: TsSymbol | undefined): Node[] {
  const nodes: Node[] = [];
  for (const handle of symbol?.declarations ?? []) {
    const node = handle.resolve(ctx.project);
    if (node) nodes.push(node);
  }
  return nodes;
}

/**
 * Resolved value declaration of a symbol.
 * @param ctx - analysis context
 * @param symbol - the symbol
 * @returns the declaration
 */
function valueDeclarationOf(ctx: AnalysisContext, symbol: TsSymbol | undefined): Node | undefined {
  return symbol?.valueDeclaration?.resolve(ctx.project) ?? undefined;
}

/**
 * `propertyIsKeyedBySymbol`: whether a property is declared `[key]` with
 * `key` the named `unique symbol` exported by `packageName`.
 * @param ctx - analysis context
 * @param property - the property symbol
 * @param packageName - package declaring the key
 * @param symbolName - name of the key
 * @returns true on a match
 */
function propertyIsKeyedBySymbol(
  ctx: AnalysisContext,
  property: TsSymbol,
  packageName: string,
  symbolName: string
): boolean {
  // Cheap pre-filter: symbol-keyed members are named `__@<name>@<id>`.
  if (!property.name.startsWith(`__@${symbolName}@`)) return false;
  for (const declaration of declarationsOf(ctx, property)) {
    const name = (declaration as any).name;
    if (!name || !is.isComputedPropertyName(name)) continue;
    const key = resolveAlias(ctx, ctx.checker.getSymbolAtLocation((name as any).expression));
    if (!key || key.name !== symbolName) continue;
    const keyDeclaration = valueDeclarationOf(ctx, key);
    const file = keyDeclaration ? sourceFileOf(keyDeclaration)?.fileName : undefined;
    if (file && packageOf(file) === packageName) return true;
  }
  return false;
}

/**
 * Declared (instance) type of a class.
 * @param ctx - analysis context
 * @param cls - the class declaration
 * @returns the type
 */
function declaredTypeOf(ctx: AnalysisContext, cls: ClassDeclaration): Type | undefined {
  const symbol = cls.name ? ctx.checker.getSymbolAtLocation(cls.name) : undefined;
  return symbol ? ctx.checker.getDeclaredTypeOfSymbol(symbol) : undefined;
}

/**
 * Properties of a class's instance type, inherited ones included.
 * @param ctx - analysis context
 * @param cls - the class declaration
 * @returns the property symbols
 */
function propertiesOf(ctx: AnalysisContext, cls: ClassDeclaration): readonly TsSymbol[] {
  return classPropertiesInTs6Order(ctx, cls);
}

/**
 * Names of the properties of a symbol-keyed member's type — the `Events` of
 * `[WEBDA_EVENTS]` or the declarative `Actions` of `[WEBDA_ACTIONS]`.
 *
 * The member is usually optional (`[WEBDA_EVENTS]?: ModelEvents<this>`): under
 * `strictNullChecks` its type is `ModelEvents<this> | undefined`, a union with no
 * properties of its own, so `null`/`undefined` are stripped before reading keys.
 * @param ctx - analysis context
 * @param property - the member
 * @returns property names in declaration order
 */
function memberTypeKeys(ctx: AnalysisContext, property: TsSymbol): string[] {
  const location = valueDeclarationOf(ctx, property);
  const declared = location
    ? ctx.checker.getTypeOfSymbolAtLocation(property, location)
    : ctx.checker.getTypeOfSymbol(property);
  const type = ctx.checker.getNonNullableType(declared);
  const keys: Record<string, true> = {};
  for (const member of ts6PropertyOrder(ctx, type, ctx.checker.getPropertiesOfType(type))) keys[member.name] = true;
  return Object.keys(keys);
}

/**
 * The argument of an `@Action`/`@Operation` decorator.
 * @param ctx - analysis context
 * @param method - the method
 * @returns the expression, undefined for a decorator without argument
 */
function operationOptions(ctx: AnalysisContext, method: Node): Node | undefined {
  const decorator = decoratorsOf(method).find(candidate => {
    const name = decoratorName(ctx, candidate);
    return name === "Action" || name === "Operation";
  });
  return decorator && is.isCallExpression(decorator.expression)
    ? (decorator.expression as any).arguments?.[0]
    : undefined;
}

/**
 * Read the string-literal options of an `@Action`/`@Operation` decorator.
 * @param ctx - analysis context
 * @param method - the method
 * @param onProperty - receives each `key: value` property assignment
 */
function forEachOperationOption(
  ctx: AnalysisContext,
  method: Node,
  onProperty: (key: string, initializer: any) => void
): void {
  const argument = operationOptions(ctx, method);
  if (!argument || !is.isObjectLiteralExpression(argument)) return;
  for (const property of (argument as any).properties) {
    if (!is.isPropertyAssignment(property) || (property as any).name.text === undefined) continue;
    onProperty((property as any).name.text, (property as any).initializer);
  }
}

/** Hints of a transport in the options of an operation */
const TRANSPORT_HINT = "`false` or an object of literals";

/**
 * Options of an action that decide who may call it and which transports serve it, with the values the build reads:
 * the ones they have on the operation of a service
 */
const ACTION_ACCESS: Record<string, string> = {
  hidden: "`true` or `false`",
  permission: "a string literal, not empty",
  maxMfaAge: "a string or number literal",
  featureFlag: "a string literal or `true`",
  rest: "`false` or an object",
  graphql: TRANSPORT_HINT,
  grpc: TRANSPORT_HINT,
  mcp: TRANSPORT_HINT
};

/**
 * Whether an option has literals only, so that `literalOption` reads it without leaving a part out
 * @param node - option expression
 * @returns true when it is a literal, or an object of literals
 */
function isLiteral(node: any): boolean {
  if (!is.isObjectLiteralExpression(node)) return literalOption(node) !== undefined;
  return (node as any).properties.every(
    (property: any) =>
      is.isPropertyAssignment(property) &&
      (property as any).name.text !== undefined &&
      isLiteral((property as any).initializer)
  );
}

/**
 * Read an option of {@link ACTION_ACCESS}
 * @param key - option name
 * @param initializer - option value
 * @returns the value, undefined when the build cannot read it or the option does not take it
 */
function accessOption(key: string, initializer: any): unknown {
  const value = literalOption(initializer);
  switch (key) {
    case "hidden":
      return typeof value === "boolean" ? value : undefined;
    case "permission":
      return typeof value === "string" && value.trim() ? value : undefined;
    case "maxMfaAge":
      return ["string", "number"].includes(typeof value) ? value : undefined;
    case "featureFlag":
      return value === true || (typeof value === "string" && value) ? value : undefined;
    case "rest":
      return value === false || is.isObjectLiteralExpression(initializer) ? value : undefined;
    default:
      return value === false || (is.isObjectLiteralExpression(initializer) && isLiteral(initializer))
        ? value
        : undefined;
  }
}

/**
 * Record an option of {@link ACTION_ACCESS} the build can read; {@link actionAccessErrors} reports the others
 * @param key - option name
 * @param initializer - option value
 * @param meta - action metadata to complete
 */
function readAccessOption(key: string, initializer: any, meta: Record<string, unknown>): void {
  if (!Object.hasOwn(ACTION_ACCESS, key)) return;
  const value = accessOption(key, initializer);
  if (value !== undefined) meta[key] = value;
}

/**
 * An action in an error message
 * @param ctx - analysis context
 * @param method - the method
 * @returns the class that declares it and its name
 */
function actionLabel(ctx: AnalysisContext, method: MethodDeclaration): string {
  return `${(method.parent as ClassDeclaration).name?.text ?? "default"}.${text(ctx, method.name)}`;
}

/**
 * Errors for the access options of the actions that the build cannot read: the metadata would not have them, and the
 * action would be more open than its code says
 * @param ctx - analysis context
 * @param classes - the models and the behaviors of the project
 * @returns one error per option, an inherited action once
 */
function actionAccessErrors(ctx: AnalysisContext, classes: ClassDeclaration[]): string[] {
  const errors = new Set<string>();
  const methods = classes.flatMap(cls => [...decoratedInstanceMethods(ctx, cls), ...decoratedStaticMethods(ctx, cls)]);
  for (const method of methods) {
    const action = `Action ${actionLabel(ctx, method)}`;
    const argument = operationOptions(ctx, method);
    if (!argument) continue;
    if (!is.isObjectLiteralExpression(argument)) {
      errors.add(
        `${action}: the build cannot read its options, write them as an object in the decorator, without cast`
      );
      continue;
    }
    for (const property of (argument as any).properties) {
      const key = property.name?.text;
      if (key === undefined) {
        errors.add(`${action}: the build cannot read ${text(ctx, property)}, write each option in the decorator`);
      } else if (
        Object.hasOwn(ACTION_ACCESS, key) &&
        !(is.isPropertyAssignment(property) && accessOption(key, (property as any).initializer) !== undefined)
      ) {
        errors.add(`${action}: the build cannot read the option ${key}, use ${ACTION_ACCESS[key]}`);
      }
    }
  }
  return [...errors];
}

/**
 * Decorated instance methods, via the type so inherited ones are included.
 * @param ctx - analysis context
 * @param cls - the class
 * @returns the method declarations, in property order
 */
function decoratedInstanceMethods(ctx: AnalysisContext, cls: ClassDeclaration): MethodDeclaration[] {
  const methods: MethodDeclaration[] = [];
  for (const property of propertiesOf(ctx, cls)) {
    const node = valueDeclarationOf(ctx, property);
    if (!node || node.kind !== SyntaxKind.MethodDeclaration) continue;
    if (hasOperationDecorator(ctx, node)) methods.push(node as MethodDeclaration);
  }
  return methods;
}

/**
 * Decorated static methods declared on the class itself.
 * @param ctx - analysis context
 * @param cls - the class
 * @returns the method declarations, in member order
 */
function decoratedStaticMethods(ctx: AnalysisContext, cls: ClassDeclaration): MethodDeclaration[] {
  return (cls.members ?? []).filter(
    (member): member is MethodDeclaration =>
      is.isMethodDeclaration(member) && isStaticMember(member) && hasOperationDecorator(ctx, member)
  );
}

/**
 * A model's `Actions`, as `ActionsMetadata`.
 * @param ctx - analysis context
 * @param cls - the model class
 * @returns action name to metadata
 */
export function buildModelActions(
  ctx: AnalysisContext,
  cls: ClassDeclaration
): Record<string, Record<string, unknown>> {
  let actions: Record<string, Record<string, unknown>> = {};
  // Source 1: the declarative `[WEBDA_ACTIONS]` member.
  const declared = propertiesOf(ctx, cls).find(p => propertyIsKeyedBySymbol(ctx, p, "@webda/models", "WEBDA_ACTIONS"));
  if (declared) {
    actions = {};
    for (const key of memberTypeKeys(ctx, declared)) actions[key] = {};
  }

  // Source 2: decorated methods, instance then static.
  const processMethod = (method: MethodDeclaration) => {
    const meta: Record<string, unknown> = {};
    if (isStaticMember(method)) meta.global = true;
    const methodName = text(ctx, method.name);
    let name = methodName;
    forEachOperationOption(ctx, method, (key, initializer) => {
      if ((key === "description" || key === "summary") && is.isStringLiteral(initializer)) {
        meta[key] = initializer.text;
      }
      readAccessOption(key, initializer, meta);
      if (["methods", "openapi"].includes(key)) {
        const value = literalOption(initializer);
        if (value !== undefined) meta[key] = value;
      }
      // `@Action({ name })` exposes the action under another name than the method
      if (key === "name" && is.isStringLiteral(initializer) && initializer.text) {
        name = initializer.text;
      }
    });
    if (name !== methodName) meta.handler = methodName;
    actions[name] = meta;
  };
  decoratedInstanceMethods(ctx, cls).forEach(processMethod);
  decoratedStaticMethods(ctx, cls).forEach(processMethod);
  return actions;
}

/** Operations the domain generates for every model, `MODEL_OPERATIONS` of `@webda/core`. */
const MODEL_OPERATIONS = ["create", "get", "update", "patch", "delete", "query"];

/**
 * Errors for the access options of the actions named as an operation of the domain: GraphQL and the synchronisation
 * run these operations without the definition of the action, so nothing would apply the options
 * @param ctx - analysis context
 * @param models - the models of the project
 * @returns one error per action, an inherited action once
 */
function domainAccessErrors(ctx: AnalysisContext, models: ClassDeclaration[]): string[] {
  const errors = new Set<string>();
  for (const method of models.flatMap(cls => [
    ...decoratedInstanceMethods(ctx, cls),
    ...decoratedStaticMethods(ctx, cls)
  ])) {
    const name = actionNameOption(method) || text(ctx, method.name);
    if (!MODEL_OPERATIONS.includes(name)) continue;
    const options: string[] = [];
    forEachOperationOption(ctx, method, (key, initializer) => {
      // A `rest` object is a route, not a rule
      const isRoute = key === "rest" && is.isObjectLiteralExpression(initializer);
      if (Object.hasOwn(ACTION_ACCESS, key) && !isRoute) options.push(key);
    });
    if (!options.length) continue;
    errors.add(
      `Action ${actionLabel(ctx, method)}: ${options.join(", ")} cannot apply to "${name}", an operation of the ` +
        "domain, use @Restrict or the canAct of the model"
    );
  }
  return [...errors];
}

/**
 * Which decorator of the family of `@Restrict` a decorator is
 * @param ctx - analysis context
 * @param decorator - the decorator
 * @returns "replace" for `@Restrict.replace`, undefined for another decorator
 */
function restrictKind(ctx: AnalysisContext, decorator: any): "add" | "replace" | undefined {
  if (decoratorName(ctx, decorator) === "Restrict") return "add";
  const { expression } = decorator;
  const callee = is.isCallExpression(expression) ? (expression as any).expression : expression;
  return is.isPropertyAccessExpression(callee) && text(ctx, callee).replace(/\s/g, "") === "Restrict.replace"
    ? "replace"
    : undefined;
}

/**
 * The `@Restrict` decorators of a class, those of its ancestors excluded.
 * @param ctx - analysis context
 * @param cls - the class
 * @returns true when everything is restricted, the names otherwise (undefined without decorator); whether they replace
 * the inherited ones; the arguments that are not string literals; why the decorators cannot apply together
 */
function declaredRestrictions(
  ctx: AnalysisContext,
  cls: Node
): { restrict: true | string[] | undefined; replace: boolean; unreadable: string[]; invalid?: string } {
  const decorators = decoratorsOf(cls).filter(decorator => restrictKind(ctx, decorator));
  const replaces = decorators.some(decorator => restrictKind(ctx, decorator) === "replace");
  const names: string[] = [];
  const unreadable: string[] = [];
  let everything = false;
  for (const { expression } of decorators) {
    const args: any[] = is.isCallExpression(expression) ? [...(expression as any).arguments] : [];
    everything ||= args.length === 0;
    for (const arg of args) {
      if (is.isStringLiteral(arg) || is.isNoSubstitutionTemplateLiteral(arg)) names.push(arg.text);
      else unreadable.push(text(ctx, arg));
    }
  }
  let invalid: string | undefined;
  if (replaces && decorators.length > 1) invalid = "it must be the only @Restrict of the class";
  else if (replaces && everything) invalid = "name what stays restricted";
  return {
    restrict: everything || (decorators.length ? names : undefined),
    // The build fails otherwise: nothing is discarded on doubt
    replace: replaces && !invalid && !unreadable.length,
    unreadable,
    invalid
  };
}

/**
 * A model's `Restrict`: what `@Restrict` keeps out of the domain, on the class and on its ancestors, up to the nearest
 * one with `@Restrict.replace`.
 *
 * A declaration file holds no decorator: the restrictions of a dependency's model are in its own module.
 * @param ctx - analysis context
 * @param cls - the model class
 * @returns `Restrict`: true for everything, else the names in declaration order; `RestrictReplace` when a replacement
 * was met; empty when nothing is restricted
 */
export function buildModelRestrictions(
  ctx: AnalysisContext,
  cls: ClassDeclaration
): Pick<ModelEntry, "Restrict" | "RestrictReplace"> {
  const names = new Set<string>();
  let replaced = false;
  for (const type of classTree(ctx, cls) as Type[]) {
    const declared = declarationsOf(ctx, type.getSymbol())
      .filter(declaration => is.isClassDeclaration(declaration))
      .map(declaration => declaredRestrictions(ctx, declaration));
    if (declared.some(({ restrict }) => restrict === true)) return { Restrict: true };
    declared.forEach(({ restrict }) => Array.isArray(restrict) && restrict.forEach(name => names.add(name)));
    replaced = declared.some(({ replace }) => replace);
    if (replaced) break;
  }
  if (!names.size) return {};
  return { Restrict: [...names], ...(replaced ? { RestrictReplace: true } : {}) };
}

/**
 * Check the `@Restrict` decorators of the project: an argument that cannot be read or that names nothing would
 * otherwise leave an operation exposed.
 *
 * The actions of a behavior declared by a dependency are not known here: the compiler checks them, see
 * `checkRestrictedBehaviors` of `@webda/compiler`.
 * @param ctx - analysis context
 * @param module - the module generated so far, its models and behaviors filled
 * @param models - the models of the project
 * @returns one error per problem
 */
function restrictErrors(ctx: AnalysisContext, module: WebdaModuleJson, models: ModelTarget[]): string[] {
  const errors: string[] = [];
  for (const sf of ctx.sourceFiles) {
    if (sf.fileName.endsWith(".spec.ts")) continue;
    for (const declaration of sf.statements) {
      if (!is.isClassDeclaration(declaration)) continue;
      const { restrict, unreadable, invalid } = declaredRestrictions(ctx, declaration);
      if (restrict === undefined) continue;
      const target = models.find(model => model.declaration === declaration);
      const name = target?.object.name ?? declaration.name?.text ?? "class";
      if (!chainExtends(ctx, classTree(ctx, declaration), "@webda/models", "Model")) {
        errors.push(`${sf.fileName}: @Restrict of ${name} has no effect, the class is not a model`);
        continue;
      }
      if (invalid) errors.push(`${sf.fileName}: @Restrict.replace of ${name}: ${invalid}`);
      for (const argument of unreadable) {
        errors.push(`${sf.fileName}: @Restrict of ${name}: ${argument} is not a string literal`);
      }
      if (restrict === true) continue;
      const known = [...MODEL_OPERATIONS, ...Object.keys(buildModelActions(ctx, declaration))];
      const elsewhere: string[] = [];
      for (const { attribute, behavior } of module.models[name]?.Relations.behaviors ?? []) {
        const actions = module.behaviors[behavior]?.Actions;
        if (actions) known.push(...Object.keys(actions).map(action => `${attribute}.${action}`));
        else elsewhere.push(`${attribute}.`);
      }
      for (const operation of restrict) {
        if (known.includes(operation) || elsewhere.some(prefix => operation.startsWith(prefix))) continue;
        errors.push(
          `${sf.fileName}: @Restrict of ${name}: unknown operation "${operation}", use one of ` +
            [...new Set([...known, ...elsewhere.map(prefix => `${prefix}<action>`)])].join(", ")
        );
      }
    }
  }
  return errors;
}

/** Options of {@link buildModelShared}. */
export interface SharedOptions {
  /** Namespaced model name, for the error messages. */
  modelName: string;
  /** Module specifiers a shared method may import from. */
  sharedImports: string[];
}

/**
 * Whether a method carries `@Shared`.
 * @param ctx - analysis context
 * @param method - the method
 * @returns true when decorated
 */
function hasSharedDecorator(ctx: AnalysisContext, method: Node): boolean {
  return decoratorsOf(method).some(decorator => decoratorName(ctx, decorator) === "Shared");
}

/**
 * Whether a module specifier is covered by the allowlist (`@webda/utils` covers `@webda/utils/lib/x.js`).
 * @param specifier - the imported module
 * @param allowed - the allowlist
 * @returns true when allowed
 */
function isAllowedImport(specifier: string, allowed: string[]): boolean {
  return allowed.some(module => specifier === module || specifier.startsWith(`${module}/`));
}

/**
 * The import declaration an alias symbol comes from.
 * @param ctx - analysis context
 * @param symbol - the alias symbol, unresolved
 * @returns module specifier and the import binding text, undefined when it is not an `import` declaration
 */
function importOf(ctx: AnalysisContext, symbol: TsSymbol): { module: string; binding: string } | undefined {
  for (const declaration of declarationsOf(ctx, symbol)) {
    // The import clause, whose parent holds the module specifier
    let clause: Node;
    let binding: string;
    switch (declaration.kind) {
      case SyntaxKind.ImportClause:
        clause = declaration;
        binding = `default as ${text(ctx, (declaration as any).name)}`;
        break;
      case SyntaxKind.NamespaceImport:
        clause = declaration.parent;
        binding = `* as ${text(ctx, (declaration as any).name)}`;
        break;
      case SyntaxKind.ImportSpecifier: {
        clause = declaration.parent.parent;
        const name = text(ctx, (declaration as any).name);
        const property = (declaration as any).propertyName;
        binding = property ? `${text(ctx, property)} as ${name}` : name;
        break;
      }
      default:
        // `import x = Namespace.member`, `export { x }`...: no module to check
        continue;
    }
    return { module: (clause.parent as any).moduleSpecifier.text, binding };
  }
  return undefined;
}

/**
 * A model's `Shared` methods, with their purity checked.
 *
 * A shared method's source is copied into the frontend SDK, so its body may only
 * use its parameters and locals, `this.<attribute>`, `this.<@Shared method>`,
 * `<Model>.<static @Shared method>`, the standard globals and identifiers
 * imported from the allowlisted modules. Anything else is reported as an error,
 * which fails the build.
 * @param ctx - analysis context
 * @param cls - the model class
 * @param options - model name and allowlist
 * @returns method name to metadata, and the purity errors
 */
export function buildModelShared(
  ctx: AnalysisContext,
  cls: ClassDeclaration,
  options: SharedOptions
): { methods: Record<string, SharedMethodEntry>; errors: string[] } {
  const methods: Record<string, SharedMethodEntry> = {};
  const errors: string[] = [];
  const declared = cls.members.filter(
    (member): member is MethodDeclaration => is.isMethodDeclaration(member) && hasSharedDecorator(ctx, member)
  );
  if (!declared.length) return { methods, errors };
  const classSymbol = cls.name ? resolveAlias(ctx, ctx.checker.getSymbolAtLocation(cls.name)) : undefined;
  const sf = sourceFileOf(cls);
  const appRoot = (() => {
    let folder = dirname(sf.fileName);
    while (folder.length > 1 && !existsSync(join(folder, "package.json"))) folder = dirname(folder);
    return folder;
  })();

  for (const method of declared) {
    const methodName = text(ctx, method.name);
    const label = `${options.modelName}.${methodName}`;
    const imports: Record<string, Set<string>> = {};
    const problems: string[] = [];
    const report = (problem: string) => {
      if (!problems.includes(problem)) problems.push(problem);
    };
    /**
     * Node
     * @param node - a node
     * @returns true when the node is declared inside the method (parameter, local, type parameter)
     */
    const isLocal = (node: Node): boolean =>
      sourceFileOf(node)?.fileName === sf.fileName && node.pos >= method.pos && node.end <= method.end;
    /**
     * Name
     * @param name - a member name node of `this.<name>` or `<Model>.<name>`
     * @param isStatic - static access
     */
    const checkMember = (name: Node, isStatic: boolean) => {
      const member = text(ctx, name);
      const symbol = ctx.checker.getSymbolAtLocation(name);
      const declaration = valueDeclarationOf(ctx, symbol) ?? declarationsOf(ctx, symbol)[0];
      const prefix = isStatic ? `${text(ctx, cls.name!)}.` : "this.";
      if (!declaration) {
        report(`${label} is @Shared but references '${prefix}${member}' which is not declared on the model`);
        return;
      }
      const kind = declaration.kind;
      if (kind === SyntaxKind.MethodDeclaration || kind === SyntaxKind.MethodSignature) {
        if (!hasSharedDecorator(ctx, declaration)) {
          report(`${label} is @Shared but references '${prefix}${member}()' which is not @Shared`);
        }
        return;
      }
      if (
        kind === SyntaxKind.PropertyDeclaration ||
        kind === SyntaxKind.PropertySignature ||
        kind === SyntaxKind.GetAccessor ||
        kind === SyntaxKind.SetAccessor ||
        // A parameter reached through `this.` is a parameter property: `constructor(public id: string)`
        kind === SyntaxKind.Parameter
      ) {
        return;
      }
      report(
        `${label} is @Shared but references '${prefix}${member}' which is neither an attribute nor a @Shared method`
      );
    };
    /**
     * Node
     * @param node - an identifier used as a value or a type
     */
    const checkIdentifier = (node: Node) => {
      const name = text(ctx, node);
      const symbol = ctx.checker.getSymbolAtLocation(node);
      if (!symbol) {
        report(`${label} is @Shared but references '${name}' which cannot be resolved`);
        return;
      }
      if (symbol.flags & SymbolFlags.Alias) {
        const imported = importOf(ctx, symbol);
        if (imported && isAllowedImport(imported.module, options.sharedImports)) {
          (imports[imported.module] ??= new Set()).add(imported.binding);
          return;
        }
        report(`${label} is @Shared but references '${name}' from "${imported?.module ?? "an unknown module"}"`);
        return;
      }
      if (classSymbol && symbol === classSymbol) return;
      const declarations = declarationsOf(ctx, symbol);
      if (!declarations.length) {
        // No declaration node: a global the checker synthesizes (`undefined`, `arguments`...)
        return;
      }
      if (declarations.some(isLocal)) return;
      const files = declarations.map(declaration => sourceFileOf(declaration)?.fileName).filter(Boolean) as string[];
      // The standard library: `lib.es2022.d.ts`, `lib.dom.d.ts`... shipped by typescript or its native package
      if (
        files.every(
          file => /\/lib\.[^/]+\.d\.ts$/.test(file) && /^(@typescript\/|typescript$)/.test(packageOf(file) ?? "")
        )
      ) {
        return;
      }
      const file = files[0];
      const pkg = file.includes("/node_modules/") ? packageOf(file) : undefined;
      if (pkg) {
        report(`${label} is @Shared but references '${name}' from "${pkg}"`);
      } else {
        report(
          `${label} is @Shared but references '${name}' declared in ${relative(appRoot, file).replace(/\\/g, "/")}`
        );
      }
    };
    /**
     * Node
     * @param node - current node
     */
    const visit = (node: Node): void => {
      const kind = node.kind;
      if (kind === SyntaxKind.Decorator) return;
      if (kind === SyntaxKind.SuperKeyword) {
        report(`${label} is @Shared but references 'super'`);
        return;
      }
      if (kind === SyntaxKind.PropertyAccessExpression) {
        const expression = (node as any).expression as Node;
        const name = (node as any).name as Node;
        if (expression.kind === SyntaxKind.ThisKeyword) {
          checkMember(name, false);
          return;
        }
        if (is.isIdentifier(expression) && classSymbol) {
          const symbol = resolveAlias(ctx, ctx.checker.getSymbolAtLocation(expression));
          if (symbol === classSymbol) {
            checkMember(name, true);
            return;
          }
        }
        visit(expression);
        return;
      }
      if (kind === SyntaxKind.QualifiedName) {
        visit((node as any).left);
        return;
      }
      if (is.isIdentifier(node)) {
        const parent = node.parent;
        // Declaration names and property keys are not references
        if ((parent as any).name === node && parent.kind !== SyntaxKind.ShorthandPropertyAssignment) {
          const declaring = [
            SyntaxKind.Parameter,
            SyntaxKind.VariableDeclaration,
            SyntaxKind.BindingElement,
            SyntaxKind.FunctionDeclaration,
            SyntaxKind.FunctionExpression,
            SyntaxKind.ClassDeclaration,
            SyntaxKind.ClassExpression,
            SyntaxKind.TypeParameter,
            SyntaxKind.PropertyAssignment,
            SyntaxKind.PropertyDeclaration,
            SyntaxKind.MethodDeclaration,
            SyntaxKind.GetAccessor,
            SyntaxKind.SetAccessor,
            SyntaxKind.PropertySignature,
            SyntaxKind.MethodSignature,
            SyntaxKind.EnumMember
          ];
          if (declaring.includes(parent.kind)) return;
        }
        // Labels: `outer: for (...) { break outer; }`
        if (
          parent.kind === SyntaxKind.LabeledStatement ||
          parent.kind === SyntaxKind.BreakStatement ||
          parent.kind === SyntaxKind.ContinueStatement
        )
          return;
        checkIdentifier(node);
        return;
      }
      node.forEachChild(child => {
        visit(child);
        return undefined;
      });
    };
    // Name, type parameters, parameters, return type and body: the decorators are skipped by `visit`
    method.forEachChild(child => {
      visit(child);
      return undefined;
    });

    errors.push(...problems);
    // Every method here carries `@Shared`: the source starts after the last decorator
    const start = Math.max(...decoratorsOf(method).map(decorator => decorator.end));
    const source = sf.text.slice(start, method.end).trim();
    const entry: SharedMethodEntry = isStaticMember(method) ? { static: true, source } : { source };
    const modules = Object.keys(imports).sort();
    if (modules.length) {
      entry.imports = Object.fromEntries(modules.map(module => [module, [...imports[module]].sort()]));
    }
    methods[methodName] = entry;
  }
  return { methods, errors };
}

/**
 * A model's `Events`, as `EventsMetadata`.
 * @param ctx - analysis context
 * @param cls - the model class
 * @returns event names, or undefined when the model declares no events member
 */
export function buildModelEvents(ctx: AnalysisContext, cls: ClassDeclaration): string[] | undefined {
  const events = propertiesOf(ctx, cls).find(p => propertyIsKeyedBySymbol(ctx, p, "@webda/models", "WEBDA_EVENTS"));
  return events ? memberTypeKeys(ctx, events) : undefined;
}

/**
 * A model's `PrimaryKey`, as `PrimaryKeyMetadata`.
 *
 * Two forms: a `readonly ["a", "b"]` tuple annotation, and an
 * `= ["a", "b"] as const` initialiser. A `readonly X[]` annotation — the
 * abstract `keyof this` form — records nothing, even when an initialiser
 * follows it.
 * @param ctx - analysis context
 * @param cls - the model class
 * @returns key attributes, or undefined when the model has no key member
 */
export function buildModelPrimaryKey(ctx: AnalysisContext, cls: ClassDeclaration): string[] | undefined {
  const symbol = propertiesOf(ctx, cls).find(p =>
    propertyIsKeyedBySymbol(ctx, p, "@webda/models", "WEBDA_PRIMARY_KEY")
  );
  if (!symbol) return undefined;
  const keys: string[] = [];
  const declaration: any = valueDeclarationOf(ctx, symbol);
  if (!declaration) return keys;

  const typeNode = declaration.type;
  if (typeNode && is.isTypeOperatorNode(typeNode) && (typeNode as any).operator === SyntaxKind.ReadonlyKeyword) {
    const inner = (typeNode as any).type;
    if (is.isTupleTypeNode(inner)) {
      const literals: any[] = [...(inner as any).elements].filter(is.isLiteralTypeNode);
      return literals.flatMap(element => literalNamesOf(element, node => text(ctx, node)));
    }
    if (is.isArrayTypeNode(inner)) return keys;
  }

  const initializer = declaration.initializer;
  if (initializer && is.isAsExpression(initializer)) {
    const array = (initializer as any).expression;
    if (is.isArrayLiteralExpression(array)) {
      for (const element of (array as any).elements) {
        if (is.isStringLiteral(element)) keys.push((element as any).text);
      }
    }
  }
  return keys;
}

/**
 * A model's `PrimaryKeySeparator`, from a `[WEBDA_PRIMARY_KEY_SEPARATOR] = ":"` initialiser.
 * @param ctx - analysis context
 * @param cls - the model class
 * @returns the separator, or undefined when the model declares none
 */
export function buildModelPrimaryKeySeparator(ctx: AnalysisContext, cls: ClassDeclaration): string | undefined {
  const symbol = propertiesOf(ctx, cls).find(p =>
    propertyIsKeyedBySymbol(ctx, p, "@webda/models", "WEBDA_PRIMARY_KEY_SEPARATOR")
  );
  const initializer: any = symbol ? (valueDeclarationOf(ctx, symbol) as any)?.initializer : undefined;
  return initializer && is.isStringLiteral(initializer) ? (initializer as any).text : undefined;
}

/**
 * Leading comments of a parameter, one string per comment.
 * @param ctx - analysis context
 * @param param - the parameter
 * @returns comment texts
 */
function leadingComments(ctx: AnalysisContext, param: Node): string[] {
  const trivia = ctx.triviaOf(sourceFileOf(param), param);
  return trivia.match(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g) ?? [];
}

/**
 * One `@Command` argument, as `extractParamDefinition`.
 * @param ctx - analysis context
 * @param param - the parameter declaration
 * @returns the argument definition
 */
function commandArg(ctx: AnalysisContext, param: any): CommandArgDefinition {
  let type: CommandArgDefinition["type"] = "string";
  if (param.type) {
    const typeText = text(ctx, param.type).toLowerCase().trim();
    type = typeText === "number" ? "number" : typeText === "boolean" ? "boolean" : "string";
  }
  const def: CommandArgDefinition = { type };
  if (!param.initializer && !param.questionToken) def.required = true;
  const initializer = param.initializer;
  if (initializer) {
    if (is.isStringLiteral(initializer)) def.default = (initializer as any).text;
    else if (is.isNumericLiteral(initializer)) def.default = Number((initializer as any).text);
    else if (initializer.kind === SyntaxKind.TrueKeyword) def.default = true;
    else if (initializer.kind === SyntaxKind.FalseKeyword) def.default = false;
  }

  const docs: { alias?: string; description?: string; deprecated?: string } = {};
  for (const comment of leadingComments(ctx, param)) {
    const alias = comment.match(/@alias\s+(\S+)/);
    if (alias) docs.alias = alias[1];
    const description = comment.match(/@description\s+(.+?)(?:\n|$|\*\/)/);
    if (description)
      docs.description = description[1]
        .trim()
        .replace(/\s*\*\s*/g, " ")
        .trim();
    const deprecated = comment.match(/@deprecated\s*(.*?)(?:\n|$|\*\/)/);
    if (deprecated)
      docs.deprecated =
        deprecated[1]
          .trim()
          .replace(/\s*\*\s*/g, " ")
          .trim() || "";
  }
  if (docs.alias) def.alias = docs.alias;
  if (docs.description) def.description = docs.description;
  if (docs.deprecated !== undefined) def.deprecated = docs.deprecated;
  return def;
}

/**
 * A service's `commands`, as `CommandsMetadata`: every `@Command` or
 * `@BuildCommand` method declared on the class itself.
 * @param ctx - analysis context
 * @param cls - the service class
 * @returns command name to definition
 */
export function buildCommands(ctx: AnalysisContext, cls: ClassDeclaration): Record<string, CommandDefinition> {
  const commands: Record<string, CommandDefinition> = {};
  for (const member of cls.members ?? []) {
    if (!is.isMethodDeclaration(member)) continue;
    const decorator = decoratorsOf(member).find(candidate => {
      const name = decoratorName(ctx, candidate);
      return name === "Command" || name === "BuildCommand";
    });
    if (!decorator || !is.isCallExpression(decorator.expression)) continue;

    const isBuild = decoratorName(ctx, decorator) === "BuildCommand";
    const args = (decorator.expression as any).arguments ?? [];
    let commandName: string;
    let options: any;
    if (isBuild) {
      commandName = "build";
      options = args[0];
    } else {
      if (args.length === 0 || !is.isStringLiteral(args[0])) continue;
      commandName = args[0].text;
      options = args[1];
    }

    let description = "";
    let requires: string[] | undefined;
    let phase: CommandDefinition["phase"] = isBuild ? "resolved" : undefined;
    let debug: boolean | undefined;
    if (options && is.isObjectLiteralExpression(options)) {
      for (const property of (options as any).properties) {
        if (!is.isPropertyAssignment(property) || !is.isIdentifier((property as any).name)) continue;
        const key = (property as any).name.text;
        const initializer = (property as any).initializer;
        if (key === "description" && is.isStringLiteral(initializer)) {
          description = (initializer as any).text;
        } else if (key === "requires" && is.isArrayLiteralExpression(initializer)) {
          requires = (initializer as any).elements.filter((e: Node) => is.isStringLiteral(e)).map((e: any) => e.text);
        } else if (!isBuild && key === "phase" && is.isStringLiteral(initializer)) {
          const value = (initializer as any).text;
          if (["application", "packaging", "resolved", "initialized", "repair"].includes(value)) phase = value;
        } else if (key === "debug" && initializer.kind === SyntaxKind.TrueKeyword) {
          debug = true;
        }
      }
    }

    const methodArgs: Record<string, CommandArgDefinition> = {};
    for (const param of member.parameters) methodArgs[text(ctx, param.name)] = commandArg(ctx, param);

    commands[commandName] = {
      description,
      method: text(ctx, member.name),
      args: methodArgs,
      requires,
      phase,
      ...(debug ? { debug } : {})
    };
  }
  return commands;
}

/** Options of `@Operation` that only matter for the access when they are `false`. */
const TRANSPORT_OPTIONS = ["rest", "graphql", "grpc", "mcp"];

/** Options of `@Operation` deciding who may call the operation. */
const ACCESS_OPTIONS = ["permission", "hidden", "maxMfaAge", "featureFlag"];

/**
 * The value of an option: a literal, or a constant holding a string or a number.
 * @param ctx - analysis context
 * @param initializer - the option value, undefined for a shorthand property
 * @returns the value, undefined when it is only known at runtime
 */
function constantOption(ctx: AnalysisContext, initializer: Node | undefined): any {
  if (!initializer) return undefined;
  return literalOption(initializer) ?? (ctx.checker.getTypeAtLocation(initializer) as any)?.value;
}

/**
 * The access rules in the options of an operation.
 *
 * An option that cannot be read is reported rather than ignored: without its permission, an operation is open.
 * @param ctx - analysis context
 * @param method - the decorated method
 * @returns the rules, empty when the operation has none
 */
function operationAccess(ctx: AnalysisContext, method: MethodDeclaration): OperationAccess {
  const { expression } = decoratorsOf(method).find(decorator =>
    ["Action", "Operation"].includes(decoratorName(ctx, decorator)!)
  );
  const options = is.isCallExpression(expression) ? (expression as any).arguments[0] : undefined;
  if (!options) return {};
  if (!is.isObjectLiteralExpression(options)) return { unreadable: [text(ctx, options)] };
  const access: Record<string, unknown> = {};
  const unreadable: string[] = [];
  for (const property of options.properties as Iterable<any>) {
    const key: string | undefined = property.name?.text;
    if (key === undefined) {
      unreadable.push(text(ctx, property));
      continue;
    }
    const isTransport = TRANSPORT_OPTIONS.includes(key);
    if (!isTransport && !ACCESS_OPTIONS.includes(key)) continue;
    const value = constantOption(ctx, property.initializer);
    if (value === undefined) unreadable.push(key);
    else if (isTransport ? value === false : value !== false) access[key] = value;
  }
  return { ...access, ...(unreadable.length ? { unreadable } : {}) };
}

/**
 * A service's `operations`: the access rules of every `@Operation` method, inherited ones included as for their
 * schemas.
 *
 * A method without rules has an empty entry, and a service without operation an empty record: a missing one means that
 * the module was built before they were recorded.
 * @param ctx - analysis context
 * @param cls - the service class
 * @returns method name to access rules
 */
export function buildOperations(ctx: AnalysisContext, cls: ClassDeclaration): Record<string, OperationAccess> {
  return Object.fromEntries(
    decoratedInstanceMethods(ctx, cls).map(method => [text(ctx, method.name), operationAccess(ctx, method)])
  );
}

/** Capability of the services whose `checkRequest()` accepts or refuses the requests */
const REQUEST_FILTER = "request-filter";
/** Capability of the services whose `checkRequest()` accepts the origins */
const CORS_FILTER = "cors-filter";

/** Capabilities of a class or of an interface */
interface DeclaredCapabilities {
  /** Those it has */
  names: Set<string>;
  /** Filters its own `checkRequest()` no longer is, and that its author may expect it to be */
  dropped: string[];
}

/**
 * Capabilities of a class or of an interface: the `@WebdaCapability` of the types it names, and those of its parents.
 *
 * Request and CORS filters share `checkRequest()`: a class that redefines it can answer for one only, and accepting the
 * requests is not accepting their origin. The inherited filters are then the ones it declares again, and
 * `request-filter`, never `cors-filter` along with it, when it declares none.
 * @param ctx - analysis context
 * @param declaration - the class or the interface
 * @returns the capabilities
 */
function capabilitiesOf(ctx: AnalysisContext, declaration: Node): DeclaredCapabilities {
  const declared = new Set<string>();
  const inherited = new Set<string>();
  for (const clause of (declaration as any).heritageClauses ?? []) {
    for (const expression of clause.types) {
      for (const target of declarationsOf(ctx, ctx.checker.getTypeAtLocation(expression)?.getSymbol())) {
        const parent = is.isClassDeclaration(target) || is.isClassExpression(target);
        const names = parent && clause.token === SyntaxKind.ExtendsKeyword ? inherited : declared;
        const tag = findTag(target, "WebdaCapability");
        const name = tag && (getTextOfJSDocComment(tag.comment) ?? "").trim().split(" ").shift();
        if (name) names.add(name);
        capabilitiesOf(ctx, target).names.forEach(capability => names.add(capability));
      }
    }
  }
  const dropped: string[] = [];
  /* v8 ignore next */
  const members: any[] = (declaration as any).members ?? [];
  if (members.some(member => member.name?.text === "checkRequest")) {
    if (declared.has(CORS_FILTER)) {
      if (!declared.has(REQUEST_FILTER) && inherited.delete(REQUEST_FILTER)) dropped.push(REQUEST_FILTER);
    } else if (declared.has(REQUEST_FILTER)) {
      inherited.delete(CORS_FILTER);
    } else if (inherited.has(REQUEST_FILTER) && inherited.delete(CORS_FILTER)) {
      dropped.push(CORS_FILTER);
    }
  }
  return { names: new Set([...declared, ...inherited]), dropped };
}

/**
 * A service's `capabilities`, as `CapabilitiesMetadata`: the `@WebdaCapability` of every type its class and its parent
 * classes implement, whatever the package of the parents.
 * @param ctx - analysis context
 * @param cls - the service class
 * @returns sorted capability names
 */
export function buildCapabilities(ctx: AnalysisContext, cls: ClassDeclaration): string[] {
  return [...capabilitiesOf(ctx, cls).names].sort();
}

/**
 * Whether a class, or a parent class whose source is known, registers itself as a filter.
 * @param ctx - analysis context
 * @param declaration - the class
 * @returns true if it does
 */
function registersItself(ctx: AnalysisContext, declaration: Node): boolean {
  if (/\.register(Request|CORS)Filter\(\s*this\b/.test(text(ctx, declaration))) return true;
  return ((declaration as any).heritageClauses ?? [])
    .filter((clause: any) => clause.token === SyntaxKind.ExtendsKeyword)
    .flatMap((clause: any) => declarationsOf(ctx, ctx.checker.getTypeAtLocation(clause.types[0])?.getSymbol()))
    .some((parent: Node) => registersItself(ctx, parent));
}

/**
 * Check that the `checkRequest()` of a service is registered as its author expects.
 * @param ctx - analysis context
 * @param cls - the service class
 * @param fileName - its file
 * @returns the errors, that fail the build, and the warnings
 */
function filterProblems(
  ctx: AnalysisContext,
  cls: ClassDeclaration,
  fileName: string
): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const { names, dropped } = capabilitiesOf(ctx, cls);
  const members = new Set(propertiesOf(ctx, cls).map(property => property.name));
  const redefines = `${fileName}: ${cls.name?.text} redefines checkRequest()`;
  if (dropped.includes(REQUEST_FILTER)) {
    errors.push(
      `${redefines} and only declares CORSFilter, its parent also filters the requests: ` +
        `declare \`implements RequestFilter, CORSFilter\` and answer for the \`type\` it receives`
    );
  } else if (dropped.includes(CORS_FILTER)) {
    warnings.push(
      `${redefines}: it filters the requests and no longer accepts the origins its parent accepts. ` +
        `Declare \`implements RequestFilter, CORSFilter\` if it answers for both, \`implements RequestFilter\` otherwise`
    );
  } else if (
    // The router has a checkRequest() of its own: it runs the filters
    members.has("checkRequest") &&
    !members.has("registerRequestFilter") &&
    !names.has(REQUEST_FILTER) &&
    !names.has(CORS_FILTER) &&
    !registersItself(ctx, cls)
  ) {
    warnings.push(
      `${fileName}: ${cls.name?.text} has a checkRequest() that is never called, the application will not start: ` +
        `add \`implements RequestFilter\` to filter the requests, \`implements CORSFilter\` to accept origins`
    );
  }
  return { errors, warnings };
}

/**
 * The Behavior identifier of a `@WebdaBehavior` class: the tag's first token,
 * else the namespaced class name.
 * @param cls - the class
 * @param namespace - project namespace
 * @returns the identifier, or undefined when the class is not a Behavior
 */
function behaviorIdentifier(cls: Node, namespace: string | undefined): string | undefined {
  const tag = findTag(cls, "WebdaBehavior");
  if (!tag) return undefined;
  const override = getTextOfJSDocComment(tag.comment)?.trim();
  if (override) {
    const first = override.split(/\s+/).shift();
    if (first) return first;
  }
  const className = (cls as any).name?.text ?? "";
  if (!className) return undefined;
  return completeNamespace(className, namespace);
}

/**
 * The `@WebdaAlias` names of a model: one per tag (its first token), completed with the package namespace when
 * they have no `/`, deduplicated in declaration order.
 *
 * `webdaTags` keeps one value per tag name, so the tags are read directly.
 * @param cls - the model class
 * @param namespace - project namespace
 * @returns the aliases
 */
export function buildModelAliases(cls: Node, namespace: string | undefined): string[] {
  let tags: readonly any[] = [];
  /* v8 ignore start */
  try {
    tags = getJSDocTags(cls);
  } catch {
    tags = [];
  }
  /* v8 ignore stop */
  const aliases: string[] = [];
  for (const tag of tags) {
    if (tag.tagName.text !== "WebdaAlias") continue;
    const name = (getTextOfJSDocComment(tag.comment) ?? "").trim().split(/\s+/).shift();
    if (!name) continue;
    const alias = completeNamespace(name, namespace);
    if (!aliases.includes(alias)) aliases.push(alias);
  }
  return aliases;
}

/**
 * `WebdaProject.completeNamespace`.
 * @param name - a bare or qualified name
 * @param namespace - project namespace
 * @returns the qualified name
 */
function completeNamespace(name: string, namespace: string | undefined): string {
  if (name.includes("/")) return name;
  return `${namespace ?? "Webda"}/${name}`;
}

/**
 * A Behavior's `Actions`, as `BehaviorsMetadata`.
 * @param ctx - analysis context
 * @param cls - the Behavior class
 * @param identifier - its identifier, for error messages
 * @returns action name to metadata
 * @throws on a static action or `global: true`, both of which Behaviors forbid
 */
export function buildBehaviorActions(
  ctx: AnalysisContext,
  cls: ClassDeclaration,
  identifier: string
): Record<string, Record<string, unknown>> {
  const actions: Record<string, Record<string, unknown>> = {};
  const processMethod = (method: MethodDeclaration) => {
    const methodName = text(ctx, method.name);
    if (isStaticMember(method)) {
      throw new Error(`Behavior ${identifier}: static @Action methods are not allowed (method "${methodName}").`);
    }
    const meta: Record<string, unknown> = {};
    forEachOperationOption(ctx, method, (key, initializer) => {
      if (key === "global") {
        throw new Error(`Behavior ${identifier}: @Action({ global: true }) is not allowed (method "${methodName}").`);
      }
      if (key === "methods" || key === "openapi") {
        const value = literalOption(initializer);
        if (value !== undefined) meta[key] = value;
      }
      if ((key === "description" || key === "summary") && is.isStringLiteral(initializer)) {
        meta[key] = initializer.text;
      }
      if (key !== "rest" || !is.isObjectLiteralExpression(initializer)) {
        readAccessOption(key, initializer, meta);
      } else {
        const rest: Record<string, string> = {};
        for (const restProperty of initializer.properties) {
          if (
            is.isPropertyAssignment(restProperty) &&
            is.isIdentifier((restProperty as any).name) &&
            is.isStringLiteral((restProperty as any).initializer)
          ) {
            const restKey = (restProperty as any).name.text;
            if (["route", "method", "path", "body"].includes(restKey))
              rest[restKey] = (restProperty as any).initializer.text;
          }
        }
        if (Object.keys(rest).length > 0) meta.rest = rest;
      }
    });
    actions[methodName] = meta;
  };
  decoratedInstanceMethods(ctx, cls).forEach(processMethod);
  decoratedStaticMethods(ctx, cls).forEach(processMethod);
  return actions;
}

/**
 * The Behavior identifier of an attribute's written type, when that type is a
 * `@WebdaBehavior` class — `resolveBehaviorIdentifierFromType`.
 * @param ctx - analysis context
 * @param typeRef - the attribute's type reference
 * @param namespace - project namespace
 * @returns the identifier
 */
function behaviorOfTypeReference(
  ctx: AnalysisContext,
  typeRef: any,
  namespace: string | undefined
): string | undefined {
  if (!typeRef?.typeName) return undefined;
  // `getTypeAtLocation(typeName)` answers with a symbol-less type on 7.1; the
  // type of the reference itself carries the class symbol.
  let symbol: TsSymbol | undefined;
  /* v8 ignore start */
  try {
    symbol = ctx.checker.getTypeFromTypeNode(typeRef).getSymbol();
  } catch {
    symbol = undefined;
  }
  /* v8 ignore stop */
  symbol ??= resolveAlias(ctx, ctx.checker.getSymbolAtLocation(typeRef.typeName));
  const declaration = declarationsOf(ctx, symbol).find(d => is.isClassDeclaration(d) || is.isClassExpression(d));
  if (!declaration) return undefined;
  return behaviorIdentifier(declaration, namespace);
}

/**
 * The `@Index` / `@Unique` JSDoc tag of a property: the relational stores index the attribute, uniquely with
 * `@Unique`; a payload names the composite index the attribute belongs to (`@Index byAuthorDate`).
 * @param member - the property declaration
 * @returns the index, undefined without a tag
 */
function indexTagOf(member: Node): { unique?: boolean; name?: string } | undefined {
  const unique = findTag(member, "Unique");
  const tag = unique ?? findTag(member, "Index");
  if (!tag) return undefined;
  const name = (getTextOfJSDocComment(tag.comment) ?? "").trim().split(/\s+/)[0];
  return { ...(unique ? { unique: true } : {}), ...(name ? { name } : {}) };
}

/**
 * Whether a property should be skipped entirely: `@NotEnumerable` (the bare
 * decorator only) or an `@ignore` JSDoc tag.
 * @param ctx - analysis context
 * @param member - the property declaration
 * @returns true to skip
 */
function isSkippedProperty(ctx: AnalysisContext, member: Node): boolean {
  for (const decorator of decoratorsOf(member)) {
    if (is.isIdentifier(decorator.expression) && decorator.expression.text === "NotEnumerable") return true;
  }
  return findTag(member, "ignore") !== undefined;
}

/** How many type arguments each relation type needs to be read. */
const RELATION_ARGUMENTS: Record<string, number> = {
  ModelParent: 1,
  ModelRelated: 1,
  ModelsMapped: 3,
  ModelLinksAny: 0,
  ModelLink: 0,
  ModelLinksMap: 0,
  ModelLinksArray: 0,
  ModelLinksSimpleArray: 0
};

/**
 * The relation class an attribute without a declared type is initialised with: `ModelLink` for
 * `author = new ModelLink(Author)`.
 * @param ctx - analysis context
 * @param property - the property symbol
 * @returns the name of the relation class, undefined for any other value
 */
function inferredRelationOf(ctx: AnalysisContext, property: TsSymbol): string | undefined {
  const name = ctx.checker.getTypeOfSymbol(property)?.getSymbol()?.name;
  return name !== undefined && Object.hasOwn(RELATION_ARGUMENTS, name) ? name : undefined;
}

/** A local model, in TypeScript 6 program-walk order. */
interface ModelTarget {
  /**
   * Object
   */
  object: DiscoveredObject;
  /**
   * Declaration
   */
  declaration: ClassDeclaration;
  /**
   * Type
   */
  type: Type;
  /**
   * Tags
   */
  tags: Record<string, string>;
}

/**
 * `processModels`: Relations, Ancestors and Subclasses for every local model,
 * plus the fields the plugins fill in later.
 * @param ctx - analysis context
 * @param models - local models, in program-walk order
 * @param namespace - project namespace
 * @param errors - accumulator for conditions TypeScript 6 throws on
 * @param appPath - project directory, to tell dependency models from local ones
 * @returns model entries, in walk order (sorted by the caller)
 */
function processModels(
  ctx: AnalysisContext,
  models: ModelTarget[],
  namespace: string | undefined,
  errors: string[],
  appPath: string
): Record<string, ModelEntry> {
  const byTypeId = new Map<number, string>();
  for (const model of models) byTypeId.set(model.type.id, model.object.name);
  const modelOf = (typeNode: any): string | undefined => {
    if (!typeNode) return undefined;
    /* v8 ignore start */
    try {
      return byTypeId.get(ctx.checker.getTypeFromTypeNode(typeNode).id);
    } catch {
      return undefined;
    }
    /* v8 ignore stop */
  };
  // `_user: ModelLink<T>` declared on a generic base: the model's own view of the
  // property carries the type argument its class tree bound to `T`
  const instantiatedModelOf = (property: TsSymbol, declaration: ClassDeclaration): string | undefined => {
    const target = instantiatedLinkTarget(ctx, property, declaration);
    return target && (byTypeId.get(declaredId(ctx, target)) ?? dependencyModelOf(ctx, target, appPath)?.name);
  };

  const textOf = (node: any) => text(ctx, node);

  const entries: Record<string, ModelEntry> = {};
  for (const { object, declaration } of models) {
    const name = object.name;
    const sf = sourceFileOf(declaration);
    const relations: ModuleRelations = {};
    let hasProperty = false;

    for (const property of propertiesOf(ctx, declaration)) {
      let member: any = valueDeclarationOf(ctx, property);
      if (!member) continue;
      if (is.isPropertyDeclaration(member)) {
        hasProperty = true;
      } else {
        // A property inherited from a dependency's model is read from its
        // declaration file, where relation properties are emitted as accessors.
        member = declarationFileGetter(ctx, property, member);
        if (!member) continue;
      }
      if (isSkippedProperty(ctx, member)) continue;
      const index = indexTagOf(member);
      if (index) {
        relations.indexes ??= [];
        relations.indexes.push({ attribute: property.name, ...index });
      }
      const attribute = property.name;
      const where = `${name}.${attribute}`;
      const file = relative(appPath, sourceFileOf(member).fileName).replace(/\\/g, "/");
      if (!member.type) {
        const inferred = inferredRelationOf(ctx, property);
        if (inferred) {
          errors.push(
            `${where} (${file}): its ${inferred} is not read as a relation without a type, declare it ` +
              `'${attribute}: ${inferred}<...>'`
          );
        }
        continue;
      }
      const { type: typeName, contains, relation, node: typeNode, typeArguments } = resolveRelation(ctx, member.type);
      const missing = (relation ? RELATION_ARGUMENTS[typeName] : 0) - typeArguments.length;
      if (missing > 0) {
        errors.push(
          `${where} (${file}): '${text(ctx, member.type)}' misses ${missing} type argument(s) of ${typeName}: ` +
            `the relation cannot be read`
        );
        continue;
      }
      const policyOf = (kind: "PARENT" | "CONTAINS" | "LINK"): DeletePolicy | undefined => {
        const { onDelete, error } = relationPolicyOf(member, kind, where);
        if (error) errors.push(error);
        return onDelete;
      };
      const addLink = (type: string) => {
        relations.links ??= [];
        const onDelete = policyOf(contains ? "CONTAINS" : "LINK");
        relations.links.push({
          attribute,
          model: modelOf(typeArguments[0]) ?? instantiatedModelOf(property, declaration),
          type,
          ...(onDelete ? { onDelete } : {}),
          ...(contains ? { ownership: "CONTAINS" as const } : {})
        });
      };
      switch (typeName) {
        case "ModelParent": {
          const model = modelOf(typeArguments[0]);
          if (!model) errors.push(`Cannot find parent model ${text(ctx, typeArguments[0])} for ${name}.${attribute}`);
          if (relations.parent) {
            errors.push(
              `${name} has two parents, ${relations.parent.attribute} and ${attribute}: a model has one ModelParent ` +
                `(BelongTo) at most, use ModelLink (ManyToOne) for the other`
            );
          }
          relations.parent = { attribute, model, onDelete: policyOf("PARENT") };
          break;
        }
        case "ModelRelated": {
          relations.queries ??= [];
          const model = modelOf(typeArguments[0]);
          if (!model) errors.push(`Cannot find query model ${text(ctx, typeArguments[0])} for ${name}.${attribute}`);
          const targetAttribute = typeArguments[2] ? literalNamesOf(typeArguments[2], textOf)[0] : undefined;
          relations.queries.push({
            attribute,
            model,
            ...(targetAttribute !== undefined ? { targetAttribute } : {})
          });
          break;
        }
        case "ModelsMapped": {
          relations.maps ??= [];
          const model = modelOf(typeArguments[0]);
          if (!model) errors.push(`Cannot find map model ${text(ctx, typeArguments[0])} for ${name}.${attribute}`);
          // @CascadeDelete, or its synonym @OnDelete CASCADE: deleting this model deletes the mapped models
          const mapPolicy = policyOf("LINK");
          if (mapPolicy && mapPolicy !== "CASCADE") {
            errors.push(
              `${name}.${attribute}: @OnDelete ${mapPolicy} is not allowed on a ModelsMapped, use CASCADE or NONE`
            );
          }
          const map = {
            attribute,
            cascadeDelete: mapPolicy === "CASCADE",
            model,
            targetLink: literalNamesOf(typeArguments[1], textOf)[0],
            targetAttributes: literalNamesOf(typeArguments[2], textOf)
          };
          if (!map.targetAttributes.includes("uuid")) map.targetAttributes.push("uuid");
          relations.maps.push(map);
          break;
        }
        case "ModelLinksAny": {
          const targets = polymorphicTargetTypes(ctx, property, declaration);
          const resolved = targets?.map(
            target => byTypeId.get(declaredId(ctx, target)) ?? dependencyModelOf(ctx, target, appPath)?.name
          );
          if (resolved?.some(model => !model))
            errors.push(`Cannot resolve polymorphic targets for ${name}.${attribute}`);
          relations.polymorphicLinks ??= [];
          relations.polymorphicLinks.push({
            attribute,
            ...(resolved?.length ? { models: [...new Set(resolved.filter(Boolean) as string[])].sort() } : {})
          });
          break;
        }
        case "ModelLink":
          addLink("LINK");
          break;
        case "ModelLinksMap":
          addLink("LINKS_MAP");
          break;
        case "ModelLinksArray":
          addLink("LINKS_ARRAY");
          break;
        case "ModelLinksSimpleArray":
          addLink("LINKS_SIMPLE_ARRAY");
          break;
        default: {
          const behavior = behaviorOfTypeReference(ctx, typeNode, namespace);
          const nested = behavior ? undefined : nestedRelationOf(ctx, member.type);
          if (behavior && typeNode !== member.type) {
            errors.push(
              `${where} (${file}): '${text(ctx, member.type)}' is not read as a Behavior, declare it ` +
                `'${text(ctx, typeNode)}': a Behavior is always there`
            );
          } else if (behavior) {
            relations.behaviors ??= [];
            relations.behaviors.push({ attribute, behavior });
          } else if (nested) {
            errors.push(
              `${where} (${file}): '${text(ctx, member.type)}' is not read as a relation, its values would be ` +
                `stored without link, delete policy or conversion. Declare the attribute with ${nested} alone, ` +
                `'| null' and '| undefined' apart, or tag it @ignore when it is not a relation of the model`
            );
          }
        }
      }
    }
    // TypeScript 6 records the entry from inside the property loop, so a model
    // with no property declarations at all has no entry.
    if (!hasProperty) continue;

    entries[name] = {
      Plural: "",
      Import: object.importTarget,
      Relations: relations,
      Ancestors: [],
      Subclasses: [],
      Reflection: reflectAttributes(ctx, sf, declaration),
      Schemas: {},
      Actions: {},
      Events: [],
      PrimaryKey: [],
      Identifier: name
    };
  }

  // Ancestors: the class tree mapped to local models, nearest first, without
  // the model itself and — as in TypeScript 6 — without `Webda/CoreModel`.
  for (const { object, declaration } of models) {
    const entry = entries[object.name];
    if (!entry) continue;
    entry.Ancestors = classTree(ctx, declaration)
      .map((type: Type) => {
        const local = byTypeId.get(declaredId(ctx, type));
        const inherited = local ? undefined : dependencyModelOf(ctx, type, appPath);
        if (inherited?.former) errors.push(formerModelError(object.name, inherited));
        return local ?? inherited?.name;
      })
      .filter(
        (ancestor): ancestor is string =>
          ancestor !== undefined && ancestor !== "Webda/CoreModel" && ancestor !== object.name
      );
  }
  for (const name of Object.keys(entries)) {
    const ancestors = entries[name].Ancestors;
    if (ancestors.length) entries[ancestors[0]]?.Subclasses.push(name);
  }
  // Reverse index on the targets: children and dependents
  backfillRelations(Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, entry.Relations])));
  return entries;
}

/**
 * Getter declaring a property in a declaration file.
 *
 * Declaration emit turns a relation property (`_user: ModelLink<T>`) into a
 * `get`/`set` pair; the getter's return type is the property's type.
 * @param ctx - analysis context
 * @param property - the property symbol
 * @param member - its value declaration
 * @returns the getter, or undefined outside a declaration file
 */
function declarationFileGetter(ctx: AnalysisContext, property: TsSymbol, member: Node): Node | undefined {
  if (!sourceFileOf(member)?.isDeclarationFile) return undefined;
  if (is.isGetAccessorDeclaration(member)) return member;
  for (const declaration of property.declarations ?? []) {
    const node = declaration?.resolve(ctx.project);
    if (node && is.isGetAccessorDeclaration(node)) return node;
  }
  return undefined;
}

/**
 * Framework base classes from `@webda/models`. Like `Webda/CoreModel`, they are
 * the root every model derives from, not a domain ancestor, and are not
 * recorded.
 */
const FRAMEWORK_BASE_MODELS = new Set(["Webda/Model", "Webda/UuidModel"]);

/**
 * The model a class is declared as by a dependency package.
 * @param ctx - analysis context
 * @param type - a class in a model's class tree
 * @param appPath - project directory
 * @returns the model, when the class is a dependency's domain model
 */
function dependencyModelOf(ctx: AnalysisContext, type: Type, appPath: string): DependencyModel | undefined {
  const symbol: any = (type as any).getSymbol?.() ?? (type as any).symbol;
  const declaration = valueDeclarationOf(ctx, symbol);
  const fileName = declaration ? sourceFileOf(declaration)?.fileName : undefined;
  if (!fileName || !symbol?.name) return undefined;
  const model = dependencyModel(fileName, symbol.name, appPath);
  return model && !FRAMEWORK_BASE_MODELS.has(model.name) ? model : undefined;
}

/**
 * The error of a model extending one whose package has to be built again
 * @param name - the model
 * @param inherited - the model it extends
 * @returns the message
 */
function formerModelError(name: string, inherited: DependencyModel): string {
  const { name: packageName } = manifestOf(inherited.root);
  return (
    `${name} extends ${inherited.name} of the package "${packageName}", built by a former version of the Webda ` +
    "compiler: which of its attributes are only for the server is not known. Rebuild or upgrade this package first"
  );
}

/**
 * Id of the declared type behind a (possibly instantiated) type — what
 * TypeScript 6's `getClassTree` records, as it re-reads each base through
 * `getTypeAtLocation(valueDeclaration)`.
 * @param ctx - analysis context
 * @param type - the type
 * @returns the declared type's id
 */
function declaredId(ctx: AnalysisContext, type: Type): number {
  const symbol = type.getSymbol?.();
  if (!symbol) return type.id;
  /* v8 ignore start */
  try {
    return ctx.checker.getDeclaredTypeOfSymbol(symbol).id;
  } catch {
    return type.id;
  }
  /* v8 ignore stop */
}

/**
 * Find a class declaration by file and written name.
 * @param ctx - analysis context
 * @param fileName - declaring file
 * @param className - class name
 * @returns the declaration
 */
function findClass(ctx: AnalysisContext, fileName: string, className: string): ClassDeclaration | undefined {
  const sf = ctx.program.getSourceFile(fileName);
  return sf?.statements.find(
    (statement): statement is ClassDeclaration => is.isClassDeclaration(statement) && statement.name?.text === className
  );
}

/**
 * `getJSTargetFile` without extension: the output path for a project file, or
 * `node_modules/<package>/<path>` for a dependency's declaration file.
 * @param fileName - the source file
 * @param options - discovery options
 * @returns the import path
 */
function jsTarget(fileName: string, options: DiscoveryOptions): string {
  // TypeScript file names always use "/", even on Windows
  const normalized = fileName.replace(/\\/g, "/");
  if (!normalized.startsWith(options.appPath.replace(/\\/g, "/")) || normalized.includes("/node_modules/")) {
    let folder = fileName;
    let libPath = "node_modules/";
    for (;;) {
      const parent = join(folder, "..");
      if (parent === folder || parent.length <= 2) break;
      folder = parent;
      const manifest = join(folder, "package.json");
      if (!existsSync(manifest)) continue;
      const name = JSON.parse(readFileSync(manifest, "utf8")).name;
      if (name) {
        libPath += name + "/";
        break;
      }
    }
    return (libPath + relative(folder, fileName).replace(/\\/g, "/")).replace(/\.d\.ts$/, ".js").replace(/\.js$/, "");
  }
  return outputTarget(fileName, options);
}

/**
 * The `Configuration` of a service: where its parameters class is exported.
 * @param ctx - analysis context
 * @param declaration - the service class
 * @param base - parameters base type
 * @param options - discovery options
 * @returns `path:export`, or undefined when there is no parameters type
 * @throws when the parameters class is not exported
 */
function configurationOf(
  ctx: AnalysisContext,
  declaration: ClassDeclaration,
  base: string,
  options: DiscoveryOptions
): string | undefined {
  const node =
    base === "Parameters"
      ? findStaticParametersDeclaration(declaration, ctx.checker, ctx.project)
      : findParametersNode(declaration, ctx.checker, ctx.project, base);
  if (!node) return undefined;
  const type = ctx.checker.getTypeAtLocation(node);
  const target: any = valueDeclarationOf(ctx, type.getSymbol());
  if (!target) throw new Error(`Cannot find the declaration of ${text(ctx, node)}`);
  const sf = sourceFileOf(target);
  const exportName = exportedName(ctx, sf, target);
  if (!exportName) {
    throw new Error(`Cannot find exported name for ${target.name?.text}, check that the class is exported`);
  }
  return `${jsTarget(sf.fileName, options)}:${exportName}`;
}

/**
 * Metadata for runtime configuration declared through static Parameters.
 * @param ctx - analysis context
 * @param declaration - configurable class
 * @param options - module discovery options
 * @returns configuration schema and parameter export
 */
function runtimeConfigurationOf(
  ctx: AnalysisContext,
  declaration: ClassDeclaration,
  options: DiscoveryOptions
): { Schema?: any; Configuration?: string } {
  const parameters = findStaticParametersDeclaration(declaration, ctx.checker, ctx.project);
  if (!parameters) return {};
  return {
    Schema: new SchemaConverter({ project: ctx.project, checker: ctx.checker, mode: "input" }).fromNode(parameters),
    Configuration: configurationOf(ctx, declaration, "Parameters", options)
  };
}

/**
 * Read the application's `package.json`.
 * @param appPath - application root
 * @returns the manifest, or an empty object
 */
function manifestOf(appPath: string): any {
  try {
    return JSON.parse(readFileSync(join(appPath, "package.json"), "utf8"));
  } catch {
    return {};
  }
}

/**
 * Generate the complete `webda.module.json` for a project.
 * @param ctx - analysis context over the project
 * @param options - roots, namespace and capabilities
 * @returns the module, naming violations and errors
 */
export function generateWebdaModule(ctx: AnalysisContext, options: ModuleOptions): ModuleResult {
  const compilerOptions: any = (ctx.program as any).getCompilerOptions?.() ?? {};
  const discovery: DiscoveryOptions = {
    appPath: options.appPath,
    rootDir: options.rootDir ?? compilerOptions.rootDir ?? join(options.appPath, "src"),
    outDir: options.outDir ?? compilerOptions.outDir ?? join(options.appPath, "lib"),
    namespace: options.namespace
  };
  const namespace = options.namespace;
  const errors: string[] = [];
  const warnings: string[] = [];

  // TypeScript 6 walks `program.getSourceFiles()` in program order; several
  // maps below keep that insertion order, so reproduce it.
  const fileOrder = new Map<string, number>();
  ctx.program.getSourceFileNames().forEach((fileName, index) => fileOrder.set(fileName, index));
  const walkOrder = (a: { fileName: string; pos: number }, b: { fileName: string; pos: number }) =>
    (fileOrder.get(a.fileName) ?? 0) - (fileOrder.get(b.fileName) ?? 0) || a.pos - b.pos;

  const classified = discoverWebdaObjects(ctx, { ...discovery, keepDuplicates: true })
    .map(object => ({ object, declaration: findClass(ctx, object.fileName, object.className) }))
    .filter((item): item is { object: DiscoveredObject; declaration: ClassDeclaration } => !!item.declaration)
    // A `@WebdaSchema` class is a top-level schema and nothing else: the
    // TypeScript 6 walk returns before classifying it.
    .filter(item => webdaTags(item.declaration).WebdaSchema === undefined)
    .sort((a, b) =>
      walkOrder(
        { fileName: a.object.fileName, pos: a.declaration.pos },
        { fileName: b.object.fileName, pos: b.declaration.pos }
      )
    );

  // Two classes can share a namespaced name. TypeScript 6 let the last class
  // in program order win silently, which registered one class while code
  // saved the other (`@webda/core` shipped two AuditEntry models). Keep that
  // choice so the module stays inspectable, but report it: the build fails.
  const slots = new Map<string, number>();
  const discovered: typeof classified = [];
  for (const item of classified) {
    const key = `${item.object.section}:${item.object.name}`;
    const slot = slots.get(key);
    if (slot === undefined) {
      slots.set(key, discovered.length);
      discovered.push(item);
    } else {
      const previous = discovered[slot].object;
      errors.push(
        `${item.object.name} is declared twice: ${previous.className} in ${previous.fileName} and ` +
          `${item.object.className} in ${item.object.fileName}; rename one`
      );
      discovered[slot] = item;
    }
  }

  // Naming guard, in walk order, one report per file — every classified
  // class counts, including a duplicate that loses its slot.
  const namingViolations: NamingViolation[] = [];
  for (const { object } of classified) {
    const expectedSuffix = SECTION_SUFFIX[object.section];
    if (!expectedSuffix) continue;
    if (MAPPED_SUFFIXES.some(suffix => object.fileName.endsWith(suffix))) continue;
    if (namingViolations.some(v => v.fileName === object.fileName)) continue;
    namingViolations.push({
      fileName: object.fileName,
      className: object.className,
      section: object.section,
      expectedSuffix
    });
  }

  const services: Record<Exclude<Section, "models">, Record<string, ServiceEntry>> = {
    beans: {},
    deployers: {},
    moddas: {}
  };
  const models: ModelTarget[] = [];
  for (const { object, declaration } of discovered) {
    if (object.section === "models") {
      const type = declaredTypeOf(ctx, declaration);
      if (type) models.push({ object, declaration, type, tags: webdaTags(declaration) });
      continue;
    }
    services[object.section][object.name] = { Import: object.importTarget, Schema: {} };
  }

  const module: WebdaModuleJson = {
    $schema: WEBDA_MODULE_SCHEMA,
    beans: sortObject(services.beans),
    deployers: sortObject(services.deployers),
    moddas: sortObject(services.moddas),
    models: sortObject(processModels(ctx, models, namespace, errors, options.appPath)),
    schemas: {},
    behaviors: {},
    capabilities: options.capabilities ?? manifestOf(options.appPath).webda?.capabilities
  };

  // The types of the attributes of the models and behaviors, to check their documentation
  const owners = new AttributeOwners();
  const onAttribute = (attribute: Node) => owners.add(attribute);

  // Schemas and Configuration — `WebdaSchemaResults.generateSchemas`.
  for (const { object, declaration } of discovered) {
    if (object.section === "models") {
      const entry = module.models[object.name];
      if (!entry) continue;
      warnings.push(...visibilityWarnings(declaration, object.fileName, true));
      warnings.push(...timestampWarnings(declaration, object.fileName));
      warnings.push(...formerHookWarnings(ctx, declaration, object.fileName));
      try {
        entry.Schemas = generateModelSchemas(declaration, {
          project: ctx.project,
          checker: ctx.checker,
          onAttribute
        }) as any;
        const dates = timestampsOf(entry.Schemas.Stored);
        if (dates.timestamps) entry.Timestamps = dates.timestamps;
        errors.push(...dates.errors.map(error => `${object.name}: ${error}`));
        // Specialize each property rather than mutating shared generic schema definitions.
        for (const link of entry.Relations.polymorphicLinks ?? []) {
          for (const schema of Object.values(entry.Schemas)) {
            const field: any = schema.properties?.[link.attribute];
            if (!field) continue;
            const dereference = (value: any): any =>
              value?.$ref?.startsWith("#/definitions/")
                ? (schema.definitions?.[decodeURIComponent(value.$ref.slice("#/definitions/".length))] ??
                  schema.definitions?.[value.$ref.slice("#/definitions/".length)] ??
                  value)
                : value;
            const array = dereference(field);
            const item = dereference(array.items);
            if (item?.properties?.model && link.models) {
              schema.properties![link.attribute] = {
                ...array,
                items: { ...item, properties: { ...item.properties, model: { type: "string", enum: link.models } } }
              };
            }
          }
        }
        Object.assign(entry, runtimeConfigurationOf(ctx, declaration, discovery));
      } catch (error) {
        errors.push(`${object.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
      continue;
    }
    const entry = module[object.section][object.name];
    const base = object.section === "deployers" ? "DeployerResources" : "ServiceParameters";
    if (
      declaration.members.some(
        member => is.isMethodDeclaration(member) && (member.name as any)?.text === "loadParameters"
      )
    ) {
      warnings.push(
        `${object.fileName}: ${object.className} defines loadParameters(), which is never called. ` +
          `Declare literal defaults with @default on its parameters class and compute the others in the load() of that class`
      );
    }
    /* v8 ignore start */
    try {
      const schema = generateServiceSchema(declaration, {
        project: ctx.project,
        checker: ctx.checker,
        addOpenApi: object.section !== "deployers",
        parametersBase: object.section === "deployers" ? base : undefined,
        title: declaration.name?.text ?? object.className
      });
      if (schema) entry.Schema = schema;
    } catch (error) {
      errors.push(`${object.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
    /* v8 ignore stop */
    try {
      const configuration = configurationOf(ctx, declaration, base, discovery);
      if (configuration) entry.Configuration = configuration;
    } catch (error) {
      errors.push(`${object.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  /* v8 ignore start */
  try {
    const primaryKeys = Object.fromEntries(
      models.map(({ object, declaration }) => [object.name, buildModelPrimaryKey(ctx, declaration) ?? ["uuid"]])
    );
    Object.assign(module.schemas, generateTopLevelSchemas(ctx, { ...discovery, primaryKeys }));
  } catch (error) {
    errors.push(`schemas: ${error instanceof Error ? error.message : String(error)}`);
  }
  /* v8 ignore stop */

  // Plugins, in the TypeScript 6 order: Actions, Behaviors, Capabilities,
  // Commands, Events, PrimaryKey, Plural.
  for (const { object, declaration } of models) {
    const entry = module.models[object.name];
    if (!entry) continue;
    entry.Actions = buildModelActions(ctx, declaration);
    if (Object.keys(entry.Actions).length) entry.ActionsAccess = true;
    const shared = buildModelShared(ctx, declaration, {
      modelName: object.name,
      sharedImports: options.sharedImports ?? DEFAULT_SHARED_IMPORTS
    });
    if (Object.keys(shared.methods).length) entry.Shared = shared.methods;
    errors.push(...shared.errors);
  }
  for (const { sf, declaration } of behaviorClasses(ctx)) {
    const identifier = behaviorIdentifier(declaration, namespace)!;
    const exportName = exportedName(ctx, sf, declaration)!;
    warnings.push(...visibilityWarnings(declaration, sf.fileName, false));
    try {
      new SchemaConverter({
        project: ctx.project,
        checker: ctx.checker,
        mode: "output",
        keepServerOnly: true,
        classShape: true,
        onAttribute
      }).fromNode(declaration);
    } catch {
      // Only read for its attributes: a type without schema is an error of the models holding the behavior
    }
    try {
      const actions = buildBehaviorActions(ctx, declaration, identifier);
      module.behaviors[identifier] = {
        Identifier: identifier,
        Import: `${outputTarget(sf.fileName, discovery)}:${exportName}`,
        Actions: actions,
        ...(Object.keys(actions).length ? { ActionsAccess: true } : {}),
        ...runtimeConfigurationOf(ctx, declaration, discovery)
      };
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  errors.push(
    ...actionAccessErrors(ctx, [
      ...models.map(({ declaration }) => declaration),
      ...behaviorClasses(ctx).map(({ declaration }) => declaration)
    ]),
    ...domainAccessErrors(
      ctx,
      models.map(({ declaration }) => declaration)
    )
  );
  errors.push(...restrictErrors(ctx, module, models));
  for (const { object, declaration } of models) {
    const entry = module.models[object.name];
    if (entry) Object.assign(entry, buildModelRestrictions(ctx, declaration));
  }
  for (const { object, declaration } of discovered) {
    if (object.section !== "moddas" && object.section !== "beans") continue;
    const capabilities = buildCapabilities(ctx, declaration);
    if (capabilities.length > 0) module[object.section][object.name].capabilities = capabilities;
    const problems = filterProblems(ctx, declaration, object.fileName);
    errors.push(...problems.errors);
    warnings.push(...problems.warnings);
  }
  for (const { object, declaration } of discovered) {
    if (object.section !== "moddas" && object.section !== "beans") continue;
    const commands = buildCommands(ctx, declaration);
    if (Object.keys(commands).length > 0) module[object.section][object.name].commands = commands;
    module[object.section][object.name].operations = buildOperations(ctx, declaration);
  }
  for (const { object, declaration, tags } of models) {
    const entry = module.models[object.name];
    if (!entry) continue;
    const events = buildModelEvents(ctx, declaration);
    if (events) entry.Events = events;
    const primaryKey = buildModelPrimaryKey(ctx, declaration);
    if (primaryKey) entry.PrimaryKey = primaryKey;
    const primaryKeySeparator = buildModelPrimaryKeySeparator(ctx, declaration);
    if (primaryKeySeparator) entry.PrimaryKeySeparator = primaryKeySeparator;
    entry.Plural = tags.WebdaPlural || getPlural(object.name.split("/").pop()!);
    const aliases = buildModelAliases(declaration, namespace).filter(alias => alias !== object.name);
    if (aliases.length) entry.Aliases = aliases;
    if (((declaration as any).modifiers ?? []).some((modifier: Node) => modifier.kind === SyntaxKind.AbstractKeyword)) {
      entry.Abstract = true;
    }
  }

  errors.push(...permissionQueryErrors(ctx), ...owners.unreadVisibilityErrors(options.appPath));

  const secrets = criticalAttributesOf(ctx, [
    ...models.map(({ declaration }) => declaration),
    ...behaviorClasses(ctx).map(({ declaration }) => declaration)
  ]);
  if (Object.keys(secrets.critical).length) module.critical = secrets.critical;
  errors.push(...secrets.errors);

  // Flows: a forbidden construct fails the build, as it is a diagnostic in the editor
  const flows = compileFlows(ctx);
  if (Object.keys(flows.flows).length) module.flows = flows.flows;
  errors.push(...flows.errors.map(error => formatFlowError(ctx, error)));

  // An alias naming another model would make its rows ambiguous: the build fails instead
  for (const [name, entry] of Object.entries(module.models)) {
    for (const alias of entry.Aliases ?? []) {
      if (module.models[alias]) {
        errors.push(`${name}: @WebdaAlias ${alias} is the identifier of another model`);
      }
    }
  }

  return { module, namingViolations, errors, warnings };
}

/**
 * Exported `@WebdaBehavior` classes of the project, in walk order.
 *
 * The same filter as `searchForWebdaObjects`' `allClasses` for root files:
 * not a spec, not `@WebdaSchema`, not `@WebdaIgnore`, exported.
 * @param ctx - analysis context
 * @returns the behaviour classes
 */
function behaviorClasses(ctx: AnalysisContext): { sf: SourceFile; declaration: ClassDeclaration }[] {
  const found: { sf: SourceFile; declaration: ClassDeclaration }[] = [];
  const own = new Set(ctx.sourceFiles.map(sf => sf.fileName));
  for (const fileName of ctx.program.getSourceFileNames()) {
    if (!own.has(fileName) || fileName.endsWith(".spec.ts")) continue;
    const sf = ctx.program.getSourceFile(fileName);
    if (!sf) continue;
    for (const statement of sf.statements) {
      const tags = webdaTags(statement);
      if (tags.WebdaSchema !== undefined) continue;
      if (!is.isClassDeclaration(statement) || !statement.name) continue;
      if (tags.WebdaIgnore !== undefined) continue;
      if (!findTag(statement, "WebdaBehavior")) continue;
      if (!exportedName(ctx, sf, statement)) continue;
      found.push({ sf, declaration: statement });
    }
  }
  return found;
}
