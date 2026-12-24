import {
  Decorator,
  Identifier,
  MethodDeclaration,
  Node,
  ParameterDeclaration,
  SourceFile,
  SyntaxKind,
  Type
} from "ts-morph";
import { useLog } from "@webda/workout";
import { applyEdits, isWebda, TextEdit } from "./helpers.js";

/** `@webda/core` or one of its files */
const CORE = /^@webda\/core(\/|$)/;

/** Classes whose instances are the context of an operation, that Webda 4 passes itself */
const CONTEXTS = ["IOperationContext", "OperationContext"];

/** The decorator added to the methods */
const HIDDEN_OPERATION = "@Operation({ hidden: true })";

/**
 * Whether an identifier is imported from `@webda/core`
 * @param node - node to check
 * @param matches - condition on the import, false for any other declaration
 * @returns true for the import or its alias
 */
function isCoreImport(node: Node, matches: (declaration: Node) => boolean): boolean {
  return (node.getSymbol()?.getDeclarations() ?? []).some(
    declaration =>
      matches(declaration) &&
      CORE.test(declaration.getFirstAncestorByKindOrThrow(SyntaxKind.ImportDeclaration).getModuleSpecifierValue())
  );
}

/**
 * Get what a decorator refers to
 * @param decorator - decorator, called or not
 * @returns the expression without its arguments
 */
function getCallee(decorator: Decorator): Node {
  return decorator.getCallExpression()?.getExpression() ?? decorator.getExpression();
}

/**
 * Whether a decorator is one of `@webda/core`
 * @param decorator - decorator to check
 * @param name - exported name
 * @returns true for the import, its alias or its use through a namespace
 */
function isCoreDecorator(decorator: Decorator, name: string): boolean {
  const callee = getCallee(decorator);
  if (Node.isPropertyAccessExpression(callee)) {
    return callee.getName() === name && isCoreImport(callee.getExpression(), Node.isNamespaceImport);
  }
  return isCoreImport(callee, declaration => Node.isImportSpecifier(declaration) && declaration.getName() === name);
}

/**
 * Whether a decorator is the `Cron` of `@webda/core`, exported again by another file
 * @param decorator - decorator to check
 * @returns true when its import leads to Webda
 */
function isReexportedCron(decorator: Decorator): boolean {
  const callee = getCallee(decorator);
  let symbol = (Node.isPropertyAccessExpression(callee) ? callee.getNameNode() : callee).getSymbol();
  for (; symbol; symbol = symbol.isAlias() ? symbol.getImmediatelyAliasedSymbol() : undefined) {
    const isCron = symbol.getDeclarations().some(declaration => {
      if (Node.isExportSpecifier(declaration)) {
        const specifier = declaration.getExportDeclaration().getModuleSpecifierValue() ?? "";
        return declaration.getName() === "Cron" && CORE.test(specifier);
      }
      return isWebda(declaration) && symbol?.getName() === "Cron";
    });
    if (isCron) return true;
  }
  return false;
}

/**
 * Get the blanks at the beginning of the line of a node, as they are written
 * @param node - node to indent like
 * @returns the indentation
 */
function getIndentation(node: Node): string {
  return /^[ \t]*/.exec(node.getSourceFile().getFullText().slice(node.getStartLinePos()))![0];
}

/**
 * Remove the casts and the parentheses around an expression
 * @param node - expression
 * @returns the inner expression
 */
function unwrap(node: Node): Node {
  return Node.isAsExpression(node) ||
    Node.isTypeAssertion(node) ||
    Node.isSatisfiesExpression(node) ||
    Node.isParenthesizedExpression(node)
    ? unwrap(node.getExpression())
    : node;
}

/**
 * Whether an expression can only be a positional argument, since the input of Webda 4 is an object
 * @param node - expression
 * @returns true for a primitive or an array
 */
function isPositional(node: Node): boolean {
  if (Node.isArrayLiteralExpression(node) || Node.isNullLiteral(node)) return true;
  const type = node.getType();
  return (type.isUnion() ? type.getUnionTypes() : [type]).every(
    member =>
      member.isString() ||
      member.isNumber() ||
      member.isBoolean() ||
      member.isLiteral() ||
      member.isTemplateLiteral() ||
      member.isArray()
  );
}

/**
 * Whether a type is an operation context
 * @param type - type of a parameter
 * @returns true for the context classes and their subclasses
 */
function isContext(type: Type): boolean {
  // An instantiated generic, such as `WebContext`, has no base types of its own
  return (
    CONTEXTS.includes(type.getSymbol()?.getName() ?? "") ||
    (type.getTargetType() ?? type).getBaseTypes().some(isContext)
  );
}

/**
 * Get the reason why parameters without value stop the start of Webda 4, that requires them in the input
 * @param parameters - parameters of the method
 * @param given - names of the ones with a value
 * @returns the reason, undefined when they are all optional
 */
function getMissing(parameters: ParameterDeclaration[], given: string[]): string | undefined {
  const missing = parameters
    .filter(parameter => !parameter.isOptional() && !given.includes(parameter.getName()))
    .map(parameter => parameter.getName());
  if (!missing.length) return undefined;
  return `${missing.join(", ")} ${missing.length > 1 ? "are required and have" : "is required and has"} no value`;
}

/**
 * Get the edits turning the positional arguments of a `@Cron` into its input
 * @param decorator - `@Cron` decorator
 * @param method - decorated method
 * @param isOperation - whether the method is already an operation: only then can an object be a migrated input
 * @returns the edits, or the reason why there is none
 */
function nameArguments(decorator: Decorator, method: MethodDeclaration, isOperation: boolean): TextEdit[] | string {
  if (!isCoreDecorator(decorator, "Cron"))
    return "import it from @webda/core and not from a file that exports it again";
  if (!decorator.isDecoratorFactory()) return "it is not called";
  const all = decorator.getArguments();
  if (all.some(Node.isSpreadElement)) return "its arguments are spread";
  const parameters = method.getParameters().filter(parameter => parameter.getName() !== "this");
  if (parameters.some(parameter => parameter.isRestParameter())) return "the method has a rest parameter";
  if (parameters.some(parameter => !Node.isIdentifier(parameter.getNameNode()))) {
    return "the method has a destructured parameter";
  }
  const args = all.slice(2);
  if (args.length && method.getOverloads().length) return "the method has overloads";

  const names = parameters.map(parameter => parameter.getName());
  const inputs = isOperation ? parameters.filter(parameter => !isContext(parameter.getType())) : parameters;
  const values = args.map(unwrap);
  const [value] = values;
  if (isOperation && args.length === 1 && Node.isObjectLiteralExpression(value)) {
    const keys = value.getProperties().map(property => {
      if (!Node.isPropertyAssignment(property) && !Node.isShorthandPropertyAssignment(property)) return "";
      const name = property.getNameNode();
      return Node.isStringLiteral(name) ? name.getLiteralValue() : name.getText();
    });
    if (keys.every(key => names.includes(key))) return getMissing(inputs, keys) ?? [];
    return `its object does not name the parameters of the method (${names.join(", ")})`;
  }
  if (args.length > parameters.length) return "it has more arguments than the method has parameters";
  const missing = getMissing(
    inputs,
    names.filter((_, index) => index < args.length && values[index].getText() !== "undefined")
  );
  if (missing) return missing;
  if (!args.length || (args.length === 1 && value.getText() === "undefined")) return [];
  if (args.length === 1 && !isPositional(value)) {
    const subject = Node.isObjectLiteralExpression(value) ? "its object" : value.getText();
    return `${subject} can be the input or the value of ${names[0]}`;
  }
  return [
    ...args.map((arg, index) => ({
      start: arg.getStart(),
      end: arg.getStart(),
      text: `${index ? "" : "{ "}${names[index]}: `
    })),
    { start: args.at(-1)!.getEnd(), end: args.at(-1)!.getEnd(), text: " }" }
  ];
}

/**
 * Whether the name `Operation` has another meaning in a file
 * @param sourceFile - file to check
 * @returns true when something else than the import from `@webda/core` uses it
 */
function isOperationTaken(sourceFile: SourceFile): boolean {
  return sourceFile.getDescendantsOfKind(SyntaxKind.Identifier).some((identifier: Identifier) => {
    if (identifier.getText() !== "Operation" || identifier.getFirstAncestor(Node.isJSDoc)) return false;
    const parent = identifier.getParent();
    if (Node.isPropertyAccessExpression(parent) && parent.getNameNode() === identifier) return false;
    if (Node.isImportSpecifier(parent) && parent.getAliasNode() && parent.getNameNode() === identifier) return false;
    return !isCoreImport(
      identifier,
      declaration =>
        Node.isImportSpecifier(declaration) &&
        declaration.getName() === "Operation" &&
        !declaration.isTypeOnly() &&
        !declaration.getImportDeclaration().isTypeOnly()
    );
  });
}

/**
 * Get the edits importing `Operation`
 *
 * Under this name only: `webdac build` looks for it to generate the input schema.
 * @param sourceFile - file to update, that imports `@webda/core`
 * @returns the edits, none when it is already imported
 */
function importOperation(sourceFile: SourceFile): TextEdit[] {
  const imports = sourceFile.getImportDeclarations().filter(d => CORE.test(d.getModuleSpecifierValue()));
  if (imports.some(d => d.getNamedImports().some(named => named.getName() === "Operation" && !named.getAliasNode()))) {
    return [];
  }
  const target = imports.find(
    d => d.getModuleSpecifierValue() === "@webda/core" && !d.isTypeOnly() && d.getNamedImports().length
  );
  const last = target?.getNamedImports().at(-1);
  if (target && last) {
    const isMultiline = last.getStartLineNumber() !== target.getStartLineNumber();
    const separator = isMultiline ? `,\n${getIndentation(last)}` : ", ";
    return [{ start: last.getEnd(), end: last.getEnd(), text: `${separator}Operation` }];
  }
  const quote = imports[0].getModuleSpecifier().getText()[0];
  const semicolon = imports[0].getText().endsWith(";") ? ";" : "";
  const text = `\nimport { Operation } from ${quote}@webda/core${quote}${semicolon}`;
  return [{ start: imports[0].getEnd(), end: imports[0].getEnd(), text }];
}

/**
 * Morpher module that migrates the `@Cron` methods.
 *
 * Webda 3 called the method with the arguments that follow the description. Webda 4 calls an operation: the method
 * must be an `@Operation`, and the third argument of `@Cron` is an object naming its parameters.
 *
 * The operations it adds are hidden: only the scheduler called these methods, and the transports expose an operation
 * that is not hidden.
 *
 * A decorator whose arguments cannot be matched with the parameters is reported, and its method is left alone.
 *
 * @param sourceFile - The ts-morph SourceFile to transform (modified in place)
 *
 * @example
 * ```typescript
 * // Before morpher:
 * @Cron("0 3 * * *", "Nightly", true, "eu")
 * async reconcile(full: boolean, region: string) {}
 *
 * // After morpher:
 * @Operation({ hidden: true })
 * @Cron("0 3 * * *", "Nightly", { full: true, region: "eu" })
 * async reconcile(full: boolean, region: string) {}
 * ```
 */
export function migrateCron(sourceFile: SourceFile): void {
  const methods = new Map<Node, Decorator[]>();
  for (const decorator of sourceFile.getDescendantsOfKind(SyntaxKind.Decorator)) {
    if (!isCoreDecorator(decorator, "Cron") && !isReexportedCron(decorator)) continue;
    const parent = decorator.getParentOrThrow();
    methods.set(parent, [...(methods.get(parent) ?? []), decorator]);
  }
  if (!methods.size) return;

  const isTaken = isOperationTaken(sourceFile);
  const edits: TextEdit[] = [];
  const reports: { level: "INFO" | "WARN"; decorator: Decorator; message: string }[] = [];
  const skip = (decorator: Decorator, subject: string, reason: string) =>
    reports.push({ level: "WARN", decorator, message: `@Cron${subject} is not migrated: ${reason}` });

  for (const [method, decorators] of methods) {
    const [first] = decorators;
    if (!Node.isMethodDeclaration(method)) {
      skip(first, "", "it is not on a method");
      continue;
    }
    const cls = method.getParent();
    const name = `${(Node.isClassDeclaration(cls) && cls.getName()) || "class"}.${method.getName()}`;
    const subject = ` of ${name}`;
    if (method.isStatic()) {
      skip(first, subject, "Webda does not schedule a static method");
      continue;
    }
    if (!Node.isIdentifier(method.getNameNode()) && !Node.isStringLiteral(method.getNameNode())) {
      skip(first, subject, "the name of the method is private or computed");
      continue;
    }
    const operations = method.getDecorators().filter(decorator => isCoreDecorator(decorator, "Operation"));
    const isOperation = operations.length > 0;
    if (isOperation && !operations.some(decorator => getCallee(decorator).getText() === "Operation")) {
      skip(first, subject, "write its operation `@Operation`, webdac build does not find it under another name");
      continue;
    }
    if (!isOperation && isTaken) {
      skip(first, subject, "Operation is already used in this file");
      continue;
    }

    const results = decorators.map(decorator => ({ decorator, result: nameArguments(decorator, method, isOperation) }));
    const skipped = results.filter(({ result }) => typeof result === "string");
    skipped.forEach(({ decorator, result }) => skip(decorator, subject, <string>result));
    // A method is migrated as a whole: with @Operation, it would look done
    if (skipped.length) continue;

    edits.push(...results.flatMap(({ result }) => <TextEdit[]>result));
    if (!isOperation) {
      const start = first.getStart();
      edits.push({ start, end: start, text: `${HIDDEN_OPERATION}\n${getIndentation(first)}` });
      reports.push({
        level: "INFO",
        decorator: first,
        message: `${name} is now an operation, hidden from the transports`
      });
    }
  }
  if (reports.some(({ level }) => level === "INFO")) edits.push(...importOperation(sourceFile));

  for (const { level, decorator, message } of reports) {
    // The line in the migrated file
    const added = edits
      .filter(({ start }) => start < decorator.getStart())
      .map(({ text }) => text.split("\n").length - 1);
    const line = added.reduce((total, count) => total + count, decorator.getStartLineNumber());
    useLog(level, `${sourceFile.getFilePath()}:${line} ${message}`);
  }
  applyEdits(sourceFile, edits);
}
