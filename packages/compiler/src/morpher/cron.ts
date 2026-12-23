import { Decorator, Identifier, MethodDeclaration, Node, SourceFile, SyntaxKind } from "ts-morph";
import { useLog } from "@webda/workout";
import { applyEdits, TextEdit } from "./helpers.js";

/** `@webda/core` or one of its files */
const CORE = /^@webda\/core(\/|$)/;

/**
 * Whether an identifier is imported from `@webda/core`
 * @param node - node to check
 * @param matches - condition on the import
 * @returns true for the import or its alias
 */
function isCoreImport(node: Node, matches: (declaration: Node) => boolean): boolean {
  return (node.getSymbol()?.getDeclarations() ?? []).some(
    declaration =>
      matches(declaration) &&
      CORE.test(declaration.getFirstAncestorByKind(SyntaxKind.ImportDeclaration)?.getModuleSpecifierValue() ?? "")
  );
}

/**
 * Whether a decorator is one of `@webda/core`
 * @param decorator - decorator to check
 * @param name - exported name
 * @returns true for the import, its alias or its use through a namespace
 */
function isCoreDecorator(decorator: Decorator, name: string): boolean {
  const callee = decorator.getCallExpression()?.getExpression() ?? decorator.getExpression();
  if (Node.isPropertyAccessExpression(callee)) {
    return callee.getName() === name && isCoreImport(callee.getExpression(), Node.isNamespaceImport);
  }
  return isCoreImport(callee, declaration => Node.isImportSpecifier(declaration) && declaration.getName() === name);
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
 * Get the edits turning the positional arguments of a `@Cron` into its input
 * @param decorator - `@Cron` decorator
 * @param method - decorated method
 * @returns the edits, or the reason why there is none
 */
function nameArguments(decorator: Decorator, method: MethodDeclaration): TextEdit[] | string {
  if (!decorator.isDecoratorFactory()) return "it is not called";
  const all = decorator.getArguments();
  if (all.some(Node.isSpreadElement)) return "its arguments are spread";
  const parameters = method.getParameters().filter(parameter => parameter.getName() !== "this");
  if (parameters.some(parameter => parameter.isRestParameter())) return "the method has a rest parameter";
  if (parameters.some(parameter => !Node.isIdentifier(parameter.getNameNode()))) {
    return "the method has a destructured parameter";
  }
  const args = all.slice(2);
  if (!args.length) return [];
  if (args.length > parameters.length) return "it has more arguments than the method has parameters";
  if (method.getOverloads().length) return "the method has overloads";

  const names = parameters.map(parameter => parameter.getName());
  if (args.length === 1) {
    const value = unwrap(args[0]);
    if (value.getText() === "undefined") return [];
    if (Node.isObjectLiteralExpression(value)) {
      const properties = value.getProperties();
      const isNamed = properties.every(property => {
        if (!Node.isPropertyAssignment(property) && !Node.isShorthandPropertyAssignment(property)) return false;
        const name = property.getNameNode();
        return names.includes(Node.isStringLiteral(name) ? name.getLiteralValue() : name.getText());
      });
      return isNamed && (properties.length || parameters.every(parameter => parameter.isOptional()))
        ? []
        : `its object does not name the parameters of the method (${names.join(", ")})`;
    }
    if (!isPositional(value)) return `${value.getText()} can be the input or the value of ${names[0]}`;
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
 * @Operation()
 * @Cron("0 3 * * *", "Nightly", { full: true, region: "eu" })
 * async reconcile(full: boolean, region: string) {}
 * ```
 */
export function migrateCron(sourceFile: SourceFile): void {
  const methods = new Map<Node, Decorator[]>();
  for (const decorator of sourceFile.getDescendantsOfKind(SyntaxKind.Decorator)) {
    if (!isCoreDecorator(decorator, "Cron")) continue;
    const parent = decorator.getParentOrThrow();
    methods.set(parent, [...(methods.get(parent) ?? []), decorator]);
  }
  if (!methods.size) return;

  const report = (decorator: Decorator, name: string, reason: string) =>
    useLog(
      "WARN",
      `${sourceFile.getFilePath()}:${decorator.getStartLineNumber()} @Cron${name} is not migrated: ${reason}`
    );
  const isTaken = isOperationTaken(sourceFile);
  const edits: TextEdit[] = [];
  const exposed: string[] = [];

  for (const [method, decorators] of methods) {
    const [first] = decorators;
    if (!Node.isMethodDeclaration(method)) {
      report(first, "", "it is not on a method");
      continue;
    }
    const name = method.getName();
    if (method.isStatic()) {
      report(first, ` of ${name}`, "Webda does not schedule a static method");
      continue;
    }
    if (!Node.isIdentifier(method.getNameNode()) && !Node.isStringLiteral(method.getNameNode())) {
      report(first, ` of ${name}`, "the name of the method is private or computed");
      continue;
    }
    const isOperation = method.getDecorators().some(decorator => isCoreDecorator(decorator, "Operation"));
    if (!isOperation && isTaken) {
      report(first, ` of ${name}`, "Operation is already used in this file");
      continue;
    }

    const results = decorators.map(decorator => ({ decorator, result: nameArguments(decorator, method) }));
    const skipped = results.filter(({ result }) => typeof result === "string");
    skipped.forEach(({ decorator, result }) => report(decorator, ` of ${name}`, <string>result));
    // A method is migrated as a whole: with @Operation, it would look done
    if (skipped.length) continue;

    edits.push(...results.flatMap(({ result }) => <TextEdit[]>result));
    if (!isOperation) {
      const start = first.getStart();
      edits.push({ start, end: start, text: `@Operation()\n${getIndentation(first)}` });
      exposed.push(name);
    }
  }
  if (exposed.length) {
    edits.push(...importOperation(sourceFile));
    useLog(
      "WARN",
      `${sourceFile.getFilePath()} @Operation() is added to ${exposed.join(", ")}: ` +
        "the transports expose operations, set `hidden: true` on the ones to keep internal"
    );
  }
  applyEdits(sourceFile, edits);
}
