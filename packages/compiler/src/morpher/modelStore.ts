import { CallExpression, ClassDeclaration, Node, SourceFile, SyntaxKind } from "ts-morph";
import { useLog } from "@webda/workout";
import { applyEdits, createSubclassLookup, getHierarchy, isWebda, TextEdit } from "./helpers.js";

/** Why the other methods of a Webda 3 store need a decision */
const DIFFERENCES: Record<string, string> = {
  conditionalPatch: "it returned false when the condition failed, where ref(uuid).patch() throws",
  create: "it overwrote an existing object, where create() throws",
  get: "it returned undefined for an unknown uuid, where ref(uuid).get() throws",
  queryAll: "collect the objects of iterate()"
};

/**
 * Get the classes of the application among a class and its parents
 * @param cls - class to start from
 * @returns the classes, undefined when it does not derive from a class of Webda
 */
function getApplicationClasses(cls: ClassDeclaration): ClassDeclaration[] | undefined {
  const hierarchy = getHierarchy(cls);
  const index = hierarchy.findIndex(isWebda);
  return index < 0 ? undefined : hierarchy.slice(0, index);
}

/** Static members that change what a query returns, to the function finding a subclass that declares them */
const SUBCLASS_LOOKUPS = ["getPermissionQuery", "store", "query", "iterate"].map(
  name => [name, createSubclassLookup(cls => cls.getStaticMember(name) !== undefined)] as const
);

/**
 * Get the reason not to replace a call whose receiver can be a subclass of its type
 * @param receiver - expression before `.store()`
 * @param cls - class of the receiver
 * @param method - method called on the store
 * @returns the reason, undefined when there is none
 */
function getSubclassBlocker(receiver: Node, cls: ClassDeclaration, method: string): string | undefined {
  const symbol = Node.isIdentifier(receiver) ? receiver.getSymbol() : undefined;
  // The name of the class: never a subclass
  if ((symbol?.getAliasedSymbol() ?? symbol)?.getDeclarations().some(Node.isClassDeclaration)) return undefined;
  for (const [name, find] of SUBCLASS_LOOKUPS) {
    const subclass = name === "query" || name === "iterate" ? name === method && find(cls) : find(cls);
    if (subclass) return `${subclass}, a subclass of ${cls.getName()}, declares its own static ${name}()`;
  }
  return undefined;
}

/**
 * Get the parts of a query
 * @param node - expression of the query
 * @returns the text of the known parts, undefined for the others
 */
function getQueryParts(node: Node): (string | undefined)[] {
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) return [node.getLiteralValue()];
  if (Node.isTemplateExpression(node)) {
    return [
      node.getHead().getLiteralText(),
      ...node
        .getTemplateSpans()
        .flatMap(span => [...getQueryParts(span.getExpression()), span.getLiteral().getLiteralText()])
    ];
  }
  if (Node.isBinaryExpression(node) && node.getOperatorToken().getKind() === SyntaxKind.PlusToken) {
    return [...getQueryParts(node.getLeft()), ...getQueryParts(node.getRight())];
  }
  if (Node.isIdentifier(node)) {
    const declaration = node.getSymbol()?.getDeclarations().find(Node.isVariableDeclaration);
    const isConst = declaration?.getVariableStatement()?.getDeclarationKind() === "const";
    const initializer = declaration?.getInitializer();
    // Declared before its use: a constant cannot refer to itself
    if (isConst && initializer && declaration.getSourceFile() === node.getSourceFile()) {
      return declaration.getEnd() < node.getStart() ? getQueryParts(initializer) : [undefined];
    }
  }
  return [undefined];
}

/**
 * Get the reason not to replace a query because of its text
 * @param query - expression of the query
 * @returns the reason, undefined when there is none
 */
function getQueryBlocker(query: Node): string | undefined {
  const parts = getQueryParts(query);
  if (parts.some(part => part !== undefined && /\b__types?\b/.test(part))) {
    return "the query filters on the stored type, that the model already adds and Webda 4 stores differently";
  }
  let text = "";
  for (const part of parts) {
    // An unknown part is only a value inside quotes, or after an operator
    const quoted = /["']/.test(text.replace(/"[^"]*"|'[^']*'/g, ""));
    if (part === undefined && !quoted && !/([=<>[]|\b(LIKE|CONTAINS|LIMIT|OFFSET))\s*$/i.test(text)) {
      return "a part of the query is not known, it may filter on the stored type";
    }
    text += part ?? "?";
  }
  return undefined;
}

/**
 * Get the edits replacing the use of the store of a model
 * @param call - `Model.store()` call
 * @returns the edits, the reason why there is none, or undefined when the call is not on a model
 */
function getEdits(call: CallExpression): TextEdit[] | string | undefined {
  const access = call.getExpression();
  if (!Node.isPropertyAccessExpression(access) || access.getName() !== "store") return undefined;
  if (call.getArguments().length > 0) return undefined;
  const receiver = access.getExpression();
  const type = receiver.getType();
  if (type.isAny()) return "the receiver is not typed";
  const cls = type.getSymbol()?.getDeclarations().find(Node.isClassDeclaration);
  const classes = cls && getApplicationClasses(cls);
  if (!classes || classes.some(parent => parent.getStaticMethod("store"))) return undefined;

  const method = call.getParent();
  const use = method?.getParent();
  if (!Node.isPropertyAccessExpression(method) || method.getExpression() !== call) {
    return "a store has no data method anymore, use the model or useRepository()";
  }
  const name = method.getName();
  if (name !== "query" && name !== "iterate") {
    return DIFFERENCES[name] ?? `${name}() has no equivalent with the same behavior`;
  }
  if (!Node.isCallExpression(use) || use.getExpression() !== method) return `${name} is not called`;
  if (use.hasQuestionDotToken() || method.hasQuestionDotToken()) return `${name} is called optionally`;
  const args = use.getArguments();
  if (args.length > 1 || args.some(Node.isSpreadElement)) {
    return "the context filtered the objects by permission, where the second argument is now the query parameters";
  }
  const restricted = classes.find(parent => parent.getStaticMember("getPermissionQuery"));
  if (restricted) {
    return `${restricted.getName()} declares getPermissionQuery(), that the store applied even without a context`;
  }
  const custom = classes.find(parent => parent.getStaticMember(name));
  if (custom) return `${custom.getName()} declares its own static ${name}()`;
  const subclass = getSubclassBlocker(receiver, cls, name);
  if (subclass) return subclass;
  const unreadable = args.length > 0 && getQueryBlocker(args[0]);
  if (unreadable) return unreadable;
  if (/\/[/*]/.test(method.getText().slice(receiver.getText().length))) return "a comment would be lost";

  const edits = [{ start: receiver.getEnd(), end: method.getEnd(), text: `.${name}` }];
  if (args.length === 0) {
    edits.push({ start: use.getEnd() - 1, end: use.getEnd() - 1, text: `""` });
  }
  return edits;
}

/**
 * Morpher module that replaces the `store()` of a model by the static methods of
 * the model.
 *
 * A model of Webda 4 has no `store()`, and a store no data method. Only `query()`
 * and `iterate()` behave the same on the model, and only without a permission: a
 * Webda 3 store applied the `getPermissionQuery()` of its model and filtered with
 * the context it received, the model methods do neither. Every other use is
 * reported and left alone, as are a query whose text is not known, and a receiver
 * that can be a subclass changing the result.
 *
 * @param sourceFile - The ts-morph SourceFile to transform (modified in place)
 *
 * @example
 * ```typescript
 * // Before morpher:
 * await Task.store().query("status = 'open'");
 *
 * // After morpher:
 * await Task.query("status = 'open'");
 * ```
 */
export function replaceModelStore(sourceFile: SourceFile): void {
  const edits: TextEdit[] = [];
  for (const call of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const result = getEdits(call);
    if (typeof result === "string") {
      const parent = call.getParent();
      const text = Node.isPropertyAccessExpression(parent) ? parent.getText() : call.getText();
      useLog(
        "WARN",
        `${sourceFile.getFilePath()}:${call.getEndLineNumber()} ${text.replace(/\s+/g, "")} is not replaced: ${result}`
      );
    } else if (result) {
      edits.push(...result);
    }
  }
  applyEdits(sourceFile, edits);
}
