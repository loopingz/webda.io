import { STATUS_CODES } from "node:http";
import { Node, SourceFile, SyntaxKind } from "ts-morph";
import { useLog } from "@webda/workout";

/** Errors of `WebdaError` that carry their own status */
const ERRORS: { [status: number]: string } = {
  400: "BadRequest",
  401: "Unauthorized",
  403: "Forbidden",
  404: "NotFound",
  409: "Conflict",
  410: "Gone",
  412: "PreconditionFailed",
  415: "UnsupportedMediaType",
  429: "TooManyRequests",
  501: "NotImplemented",
  503: "ServiceUnavailable"
};

/**
 * Remove the parentheses around an expression
 * @param node - expression
 * @returns the expression inside
 */
function unwrap(node: Node): Node {
  return Node.isParenthesizedExpression(node) ? unwrap(node.getExpression()) : node;
}

/**
 * Get the error to throw for a status
 * @param status - HTTP status
 * @param namespace - name `WebdaError` has in the file
 * @returns the expression, undefined when the status is not an error
 */
function getError(status: number, namespace: string): string | undefined {
  if (!Number.isInteger(status) || status < 400 || status > 599) return undefined;
  const message = JSON.stringify(STATUS_CODES[status] ?? "Error");
  return ERRORS[status]
    ? `new ${namespace}.${ERRORS[status]}(${message})`
    : `new ${namespace}.HttpError(${message}, ${status})`;
}

/**
 * Get the name `WebdaError` has, or can have, in a file
 * @param sourceFile - file to check
 * @returns the name and whether it is already imported, undefined when the name means something else
 */
function getNamespace(sourceFile: SourceFile): { name: string; imported: boolean } | undefined {
  const specifier = sourceFile
    .getImportDeclarations()
    .filter(d => d.getModuleSpecifierValue() === "@webda/core" && !d.isTypeOnly())
    .flatMap(d => d.getNamedImports())
    .find(named => named.getName() === "WebdaError" && !named.isTypeOnly());
  if (specifier) return { name: (specifier.getAliasNode() ?? specifier.getNameNode()).getText(), imported: true };
  const taken = sourceFile.getDescendantsOfKind(SyntaxKind.Identifier).some(identifier => {
    const parent = identifier.getParent();
    return (
      identifier.getText() === "WebdaError" &&
      !(Node.isPropertyAccessExpression(parent) && parent.getNameNode() === identifier)
    );
  });
  return taken ? undefined : { name: "WebdaError", imported: false };
}

/**
 * Import `WebdaError` from `@webda/core`
 * @param sourceFile - file to update
 */
function importWebdaError(sourceFile: SourceFile): void {
  const imports = sourceFile.getImportDeclarations().filter(d => d.getModuleSpecifierValue() === "@webda/core");
  const target = imports.find(d => !d.isTypeOnly() && !d.getNamespaceImport());
  if (target) {
    target.addNamedImport("WebdaError");
    return;
  }
  const structure = { moduleSpecifier: "@webda/core", namedImports: ["WebdaError"] };
  const last = imports.at(-1);
  if (last) sourceFile.insertImportDeclaration(last.getChildIndex() + 1, structure);
  else sourceFile.addImportDeclaration(structure);
}

/**
 * Whether an expression is a variable of a `catch` compared with a status, or with the `number` type
 * @param node - comparison
 * @returns true when the code expects a caught error to be a status
 */
function isStatusCheck(node: Node): boolean {
  if (!Node.isBinaryExpression(node) || !/^[!=]==?$/.test(node.getOperatorToken().getText())) return false;
  const sides = [unwrap(node.getLeft()), unwrap(node.getRight())];
  const caught = (side: Node) =>
    Node.isIdentifier(side) &&
    (side
      .getSymbol()
      ?.getDeclarations()
      .some(d => Node.isCatchClause(d.getParent())) ??
      false);
  return sides.some(
    (side, index) =>
      (Node.isNumericLiteral(sides[1 - index]) && caught(side)) ||
      (sides[1 - index].getText().slice(1, -1) === "number" &&
        Node.isTypeOfExpression(side) &&
        caught(unwrap(side.getExpression())))
  );
}

/**
 * Morpher module that replaces a thrown HTTP status by an error of `WebdaError`.
 *
 * Webda 3 answered with the status an operation threw (`throw 404`). Webda 4 answers with the status of a
 * `WebdaError.HttpError`, and with a 500 for anything else.
 *
 * A status that is not an error (`throw 204`, `throw 302`), a thrown expression whose type is a number, and a
 * `catch` that compares its error with a status are reported and left alone.
 *
 * @param sourceFile - The ts-morph SourceFile to transform (modified in place)
 *
 * @example
 * ```typescript
 * // Before morpher:
 * throw 404;
 * throw 418;
 *
 * // After morpher:
 * throw new WebdaError.NotFound("Not Found");
 * throw new WebdaError.HttpError("I'm a Teapot", 418);
 * ```
 */
export function replaceThrownStatus(sourceFile: SourceFile): void {
  const warn = (node: Node, message: string) =>
    useLog("WARN", `${sourceFile.getFilePath()}:${node.getStartLineNumber()} ${message}`);
  const namespace = getNamespace(sourceFile);
  const replacements: [Node, string][] = [];

  for (const statement of sourceFile.getDescendantsOfKind(SyntaxKind.ThrowStatement)) {
    const thrown = unwrap(statement.getExpression());
    if (!Node.isNumericLiteral(thrown)) {
      const type = thrown.getType();
      if (type.isNumber() || type.isNumberLiteral()) {
        warn(statement, `throw ${thrown.getText()} is not replaced: throw a WebdaError.HttpError with this status`);
      }
      continue;
    }
    const error = getError(thrown.getLiteralValue(), namespace?.name ?? "WebdaError");
    if (!error) {
      warn(statement, `throw ${thrown.getText()} is not replaced: it is not an error status, set it on the context`);
    } else if (!namespace) {
      warn(statement, `throw ${thrown.getText()} is not replaced: WebdaError is another value in this file`);
    } else {
      replacements.push([statement.getExpression(), error]);
    }
  }

  for (const check of sourceFile.getDescendantsOfKind(SyntaxKind.BinaryExpression).filter(isStatusCheck)) {
    warn(check, `${check.getText()} expects a thrown status: Webda 4 throws errors, see WebdaError.isHttpError()`);
  }

  if (!replacements.length) return;
  replacements.forEach(([node, error]) => node.replaceWithText(error));
  if (!namespace!.imported) importWebdaError(sourceFile);
}
