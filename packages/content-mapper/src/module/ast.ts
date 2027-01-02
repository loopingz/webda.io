import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ClassDeclaration, MethodDeclaration, Node, SourceFile } from "typescript/ast";
import { getJSDocTags, getTextOfJSDocComment, SyntaxKind } from "typescript/ast";
import * as is from "typescript/ast/is";
import { SymbolFlags } from "typescript/sync";
import type { Symbol as TsSymbol, Type } from "typescript/sync";
import { criticalMembers } from "../generators/critical.ts";
import { packageOf } from "../module-discovery.ts";
import type { AnalysisContext } from "../plan.ts";
import { classPropertiesInTs6Order, ts6PropertyOrder } from "../property-order.ts";
import { literalOption } from "../schema/rest.ts";
import type { JSONSchema7 } from "../schema/types.ts";
import type { ModelTimestamps } from "./types.ts";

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
export function text(ctx: AnalysisContext, node: Node): string {
  return ctx.textOf(sourceFileOf(node), node);
}

/**
 * The source file a node belongs to.
 * @param node - the node
 * @returns its file
 */
export function sourceFileOf(node: Node): SourceFile {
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
export function decoratorsOf(node: Node): any[] {
  return ((node as any).modifiers ?? []).filter((modifier: Node) => modifier.kind === SyntaxKind.Decorator);
}

/**
 * Decorator name, for both `@Name` and `@Name()`, as `getDecoratorName`.
 * @param ctx - analysis context
 * @param decorator - the decorator
 * @returns the name, when the expression is an identifier or a call on one
 */
export function decoratorName(ctx: AnalysisContext, decorator: any): string | undefined {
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
export function hasOperationDecorator(ctx: AnalysisContext, method: Node): boolean {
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
export function hasPermissionQuery(ctx: AnalysisContext, node: any): boolean {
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
export function permissionQueryErrors(ctx: AnalysisContext): string[] {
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
export function isStaticMember(node: Node): boolean {
  return ((node as any).modifiers ?? []).some((modifier: Node) => modifier.kind === SyntaxKind.StaticKeyword);
}

/** The declarations a `@critical` tag can be written on */
export const DOCUMENTED: ((node: Node) => boolean)[] = [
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
export function criticalAttributesOf(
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
export function visibilityWarnings(declaration: ClassDeclaration, fileName: string, model: boolean): string[] {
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
export const LEGACY_TIMESTAMPS: Record<string, [tag: keyof ModelTimestamps, when: string]> = {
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
export function timestampWarnings(declaration: ClassDeclaration, fileName: string): string[] {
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
export function formerHookWarnings(ctx: AnalysisContext, declaration: ClassDeclaration, fileName: string): string[] {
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
export function timestampsOf(stored: JSONSchema7 | undefined): { timestamps?: ModelTimestamps; errors: string[] } {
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
export function findTag(node: Node, tagName: string): any {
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
export function webdaTags(node: Node): Record<string, string> {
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
export function resolveAlias(ctx: AnalysisContext, symbol: TsSymbol | undefined): TsSymbol | undefined {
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
export function declarationsOf(ctx: AnalysisContext, symbol: TsSymbol | undefined): Node[] {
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
export function valueDeclarationOf(ctx: AnalysisContext, symbol: TsSymbol | undefined): Node | undefined {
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
export function propertyIsKeyedBySymbol(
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
export function declaredTypeOf(ctx: AnalysisContext, cls: ClassDeclaration): Type | undefined {
  const symbol = cls.name ? ctx.checker.getSymbolAtLocation(cls.name) : undefined;
  return symbol ? ctx.checker.getDeclaredTypeOfSymbol(symbol) : undefined;
}

/**
 * Properties of a class's instance type, inherited ones included.
 * @param ctx - analysis context
 * @param cls - the class declaration
 * @returns the property symbols
 */
export function propertiesOf(ctx: AnalysisContext, cls: ClassDeclaration): readonly TsSymbol[] {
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
export function memberTypeKeys(ctx: AnalysisContext, property: TsSymbol): string[] {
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
 * Read the application's `package.json`.
 * @param appPath - application root
 * @returns the manifest, or an empty object
 */
export function manifestOf(appPath: string): any {
  try {
    return JSON.parse(readFileSync(join(appPath, "package.json"), "utf8"));
  } catch {
    return {};
  }
}
