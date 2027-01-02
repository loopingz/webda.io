import type { ClassDeclaration, MethodDeclaration, Node } from "typescript/ast";
import { getTextOfJSDocComment, SyntaxKind } from "typescript/ast";
import * as is from "typescript/ast/is";
import type { AnalysisContext } from "../plan.ts";
import { literalOption } from "../schema/rest.ts";
import { declarationsOf, decoratorName, decoratorsOf, findTag, propertiesOf, sourceFileOf, text } from "./ast.ts";
import { decoratedInstanceMethods } from "./actions.ts";
import type { CommandArgDefinition, CommandDefinition, OperationAccess } from "./types.ts";

/**
 * Leading comments of a parameter, one string per comment.
 * @param ctx - analysis context
 * @param param - the parameter
 * @returns comment texts
 */
export function leadingComments(ctx: AnalysisContext, param: Node): string[] {
  const trivia = ctx.triviaOf(sourceFileOf(param), param);
  return trivia.match(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g) ?? [];
}

/**
 * One `@Command` argument, as `extractParamDefinition`.
 * @param ctx - analysis context
 * @param param - the parameter declaration
 * @returns the argument definition
 */
export function commandArg(ctx: AnalysisContext, param: any): CommandArgDefinition {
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
export const TRANSPORT_OPTIONS = ["rest", "graphql", "grpc", "mcp"];

/** Options of `@Operation` deciding who may call the operation. */
export const ACCESS_OPTIONS = ["permission", "hidden", "maxMfaAge", "featureFlag"];

/**
 * The value of an option: a literal, or a constant holding a string or a number.
 * @param ctx - analysis context
 * @param initializer - the option value, undefined for a shorthand property
 * @returns the value, undefined when it is only known at runtime
 */
export function constantOption(ctx: AnalysisContext, initializer: Node | undefined): any {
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
export function operationAccess(ctx: AnalysisContext, method: MethodDeclaration): OperationAccess {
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
export const REQUEST_FILTER = "request-filter";
/** Capability of the services whose `checkRequest()` accepts the origins */
export const CORS_FILTER = "cors-filter";

/** Capabilities of a class or of an interface */
export interface DeclaredCapabilities {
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
export function capabilitiesOf(ctx: AnalysisContext, declaration: Node): DeclaredCapabilities {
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
export function registersItself(ctx: AnalysisContext, declaration: Node): boolean {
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
export function filterProblems(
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
