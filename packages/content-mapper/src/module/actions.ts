import type { ClassDeclaration, MethodDeclaration, Node } from "typescript/ast";
import { getJSDocTags, getTextOfJSDocComment, SyntaxKind } from "typescript/ast";
import * as is from "typescript/ast/is";
import type { Type } from "typescript/sync";
import { chainExtends, classTree } from "../module-discovery.ts";
import type { AnalysisContext } from "../plan.ts";
import { actionNameOption } from "../schema/project.ts";
import { literalOption } from "../schema/rest.ts";
import {
  declarationsOf,
  decoratorName,
  decoratorsOf,
  findTag,
  hasOperationDecorator,
  isStaticMember,
  memberTypeKeys,
  propertiesOf,
  propertyIsKeyedBySymbol,
  text,
  valueDeclarationOf
} from "./ast.ts";
import type { ModelEntry, ModelTarget, WebdaModuleJson } from "./types.ts";

/**
 * The argument of an `@Action`/`@Operation` decorator.
 * @param ctx - analysis context
 * @param method - the method
 * @returns the expression, undefined for a decorator without argument
 */
export function operationOptions(ctx: AnalysisContext, method: Node): Node | undefined {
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
export function forEachOperationOption(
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
export const TRANSPORT_HINT = "`false` or an object of literals";

/**
 * Options of an action that decide who may call it and which transports serve it, with the values the build reads:
 * the ones they have on the operation of a service
 */
export const ACTION_ACCESS: Record<string, string> = {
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
export function isLiteral(node: any): boolean {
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
export function accessOption(key: string, initializer: any): unknown {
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
export function readAccessOption(key: string, initializer: any, meta: Record<string, unknown>): void {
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
export function actionLabel(ctx: AnalysisContext, method: MethodDeclaration): string {
  return `${(method.parent as ClassDeclaration).name?.text ?? "default"}.${text(ctx, method.name)}`;
}

/**
 * Errors for the access options of the actions that the build cannot read: the metadata would not have them, and the
 * action would be more open than its code says
 * @param ctx - analysis context
 * @param classes - the models and the behaviors of the project
 * @returns one error per option, an inherited action once
 */
export function actionAccessErrors(ctx: AnalysisContext, classes: ClassDeclaration[]): string[] {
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
export function decoratedInstanceMethods(ctx: AnalysisContext, cls: ClassDeclaration): MethodDeclaration[] {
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
export function decoratedStaticMethods(ctx: AnalysisContext, cls: ClassDeclaration): MethodDeclaration[] {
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
export const MODEL_OPERATIONS = ["create", "get", "update", "patch", "delete", "query"];

/**
 * Errors for the access options of the actions named as an operation of the domain: GraphQL and the synchronisation
 * run these operations without the definition of the action, so nothing would apply the options
 * @param ctx - analysis context
 * @param models - the models of the project
 * @returns one error per action, an inherited action once
 */
export function domainAccessErrors(ctx: AnalysisContext, models: ClassDeclaration[]): string[] {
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
export function restrictKind(ctx: AnalysisContext, decorator: any): "add" | "replace" | undefined {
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
export function declaredRestrictions(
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
export function restrictErrors(ctx: AnalysisContext, module: WebdaModuleJson, models: ModelTarget[]): string[] {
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

/**
 * The Behavior identifier of a `@WebdaBehavior` class: the tag's first token,
 * else the namespaced class name.
 * @param cls - the class
 * @param namespace - project namespace
 * @returns the identifier, or undefined when the class is not a Behavior
 */
export function behaviorIdentifier(cls: Node, namespace: string | undefined): string | undefined {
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
export function completeNamespace(name: string, namespace: string | undefined): string {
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
