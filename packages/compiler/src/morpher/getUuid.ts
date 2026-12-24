import { ClassDeclaration, Identifier, Node, SourceFile, SyntaxKind, Type } from "ts-morph";
import { useLog } from "@webda/workout";
import { createSubclassLookup, getHierarchy, isWebda } from "./helpers.js";

/** Methods an application overrides to compute the uuid of a model: Webda 4 calls neither */
const UUID_HOOKS = ["getUuid", "getUuidField"];

/**
 * Get the hook a class declares to compute its uuid
 * @param cls - class to check
 * @returns the name of the hook
 */
function getOwnHook(cls: ClassDeclaration): string | undefined {
  return UUID_HOOKS.find(name => cls.getMethod(name) ?? cls.getProperty(name));
}

/** Find a subclass computing its own uuid */
const findCustomSubclass = createSubclassLookup(cls => getOwnHook(cls) !== undefined);

/**
 * Get the reason not to replace a call
 * @param type - type of the receiver, without null and undefined
 * @returns the reason, an empty string when the receiver is not a model at all, undefined when the call can be replaced
 */
function getBlocker(type: Type): string | undefined {
  const receiver = type.getApparentType();
  const cls = receiver.getSymbol()?.getDeclarations().find(Node.isClassDeclaration);
  const hierarchy = cls ? getHierarchy(cls) : [];
  const own = receiver.getProperty("getUuid")?.getDeclarations() ?? [];
  if (own.some(declaration => !isWebda(declaration)) && !hierarchy.some(isWebda)) return "";

  // Webda 4 typings declare getUUID on Model, Webda 3 ones getUuid on CoreModel
  const isModel =
    receiver.getProperty("getUUID")?.getDeclarations().some(isWebda) ||
    hierarchy.some(parent => isWebda(parent) && parent.getName() === "CoreModel");
  if (!cls || !isModel) return "the receiver is not a known model";

  const custom = hierarchy.find(parent => !isWebda(parent) && getOwnHook(parent));
  if (custom) return `${custom.getName()} declares its own ${getOwnHook(custom)}(), which Webda 4 does not call`;
  const subclass = findCustomSubclass(cls);
  if (subclass) {
    return `${subclass}, a subclass of ${cls.getName()}, declares its own getUuid() or getUuidField(), which Webda 4 does not call`;
  }
  return undefined;
}

/** Operators comparing two values */
const EQUALITY = ["==", "===", "!=", "!=="];

/** Array methods whose callback returns a condition */
const PREDICATE_METHODS = ["every", "filter", "find", "findIndex", "findLast", "findLastIndex", "some"];

/**
 * Get the function a node is the result of
 * @param node - expression
 * @returns the function, undefined when the node is not returned
 */
function getReturningFunction(node: Node): Node | undefined {
  const parent = node.getParent();
  if (Node.isArrowFunction(parent) && parent.getBody() === node) return parent;
  if (!Node.isReturnStatement(parent)) return undefined;
  return parent.getFirstAncestor(
    ancestor => Node.isFunctionLikeDeclaration(ancestor) || Node.isFunctionExpression(ancestor)
  );
}

/**
 * Whether an array is filtered to remove its missing values
 * @param array - expression of the array
 * @returns true for `.filter(Boolean)`, or a callback checking its parameter
 */
function isCompacted(array: Node): boolean {
  const access = array.getParent();
  if (!Node.isPropertyAccessExpression(access) || access.getName() !== "filter") return false;
  const call = access.getParent();
  if (!Node.isCallExpression(call) || call.getExpression() !== access) return false;
  const [filter] = call.getArguments();
  if (filter?.getText() === "Boolean") return true;
  if (!Node.isArrowFunction(filter) && !Node.isFunctionExpression(filter)) return false;
  const name = filter.getParameters()[0]?.getNameNode();
  return Node.isIdentifier(name) && isUseChecked(filter, name);
}

/**
 * Whether a scope checks that a variable has a value
 * @param scope - node to search
 * @param name - declaration of the variable
 * @returns true when one of its uses is a check
 */
function isUseChecked(scope: Node, name: Identifier): boolean {
  const symbol = name.getSymbol();
  return scope
    .getDescendantsOfKind(SyntaxKind.Identifier)
    .some(use => use !== name && use.getText() === name.getText() && use.getSymbol() === symbol && isChecked(use));
}

/**
 * Whether the code around a value expects that it can be missing
 * @param node - expression of the value
 * @returns true for a condition, the left side of a fallback, or a comparison with undefined or null
 */
function isChecked(node: Node): boolean {
  const parent = node.getParent();
  if (
    Node.isParenthesizedExpression(parent) ||
    Node.isAsExpression(parent) ||
    Node.isNonNullExpression(parent) ||
    Node.isSatisfiesExpression(parent)
  ) {
    return isChecked(parent);
  }
  if (Node.isIfStatement(parent) || Node.isWhileStatement(parent) || Node.isDoStatement(parent)) {
    return parent.getExpression() === node;
  }
  if (Node.isForStatement(parent)) return parent.getCondition() === node;
  if (Node.isPrefixUnaryExpression(parent)) return parent.getOperatorToken() === SyntaxKind.ExclamationToken;
  if (Node.isTypeOfExpression(parent)) return true;
  if (Node.isConditionalExpression(parent)) return parent.getCondition() === node || isChecked(parent);
  if (Node.isBinaryExpression(parent)) {
    const operator = parent.getOperatorToken().getText();
    if (["||", "&&", "??"].includes(operator)) return parent.getLeft() === node || isChecked(parent);
    const other = parent.getLeft() === node ? parent.getRight() : parent.getLeft();
    return EQUALITY.includes(operator) && ["undefined", "null"].includes(other.getText());
  }
  if (Node.isPropertyAccessExpression(parent) || Node.isElementAccessExpression(parent)) {
    return parent.getExpression() === node && parent.hasQuestionDotToken();
  }
  if (Node.isCallExpression(parent)) return parent.getExpression().getText() === "Boolean";
  if (Node.isArrayLiteralExpression(parent)) return isCompacted(parent);
  if (Node.isVariableDeclaration(parent)) {
    const name = parent.getNameNode();
    const scope = parent.getVariableStatement()?.getParent();
    return Node.isIdentifier(name) && scope !== undefined && isUseChecked(scope, name);
  }

  const callback = getReturningFunction(node);
  const call = callback?.getParent();
  if (!Node.isCallExpression(call) || call.getArguments()[0] !== callback) return false;
  const method = call.getExpression();
  if (!Node.isPropertyAccessExpression(method)) return false;
  return PREDICATE_METHODS.includes(method.getName()) || (method.getName() === "map" && isCompacted(call));
}

/**
 * Morpher module that replaces the `getUuid()` calls on a model by `getUUID()`.
 *
 * Webda 4 computes the uuid from the primary key (`WEBDA_PRIMARY_KEY`) and never
 * calls a `getUuid()` or a static `getUuidField()` that the application declares.
 * The two accessors only return the same value for a model that declares neither,
 * so a call is reported and left alone when the class of the receiver, one of its
 * parents or one of its subclasses declares one of them: move its key to
 * `WEBDA_PRIMARY_KEY`, then run the module again. A receiver whose type is not a
 * model, such as a relation, is reported too.
 *
 * `getUuid()` returned undefined for an object without uuid. A model of Webda 4
 * gets one on creation, so a call whose result is checked is reported as well: the
 * check would never fail.
 *
 * @param sourceFile - The ts-morph SourceFile to transform (modified in place)
 *
 * @example
 * ```typescript
 * // Before morpher:
 * tasks.map(task => task.getUuid());
 *
 * // After morpher:
 * tasks.map(task => task.getUUID());
 * ```
 */
export function replaceGetUuid(sourceFile: SourceFile): void {
  // Decide with the types of the untouched file, then write
  const replacements = sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression).flatMap(call => {
    const access = call.getExpression();
    if (!Node.isPropertyAccessExpression(access) || access.getName() !== "getUuid") return [];
    if (call.getArguments().length > 0) return [];

    const type = access.getExpression().getType().getNonNullableType();
    const blockers = Node.isSuperExpression(access.getExpression())
      ? ["super is only used to compute another uuid"]
      : (type.isUnion() ? type.getUnionTypes() : [type]).map(member => getBlocker(member));
    const isSameUuid = blockers.every(blocker => blocker === undefined);
    if (isSameUuid && !isChecked(call)) return [access.getNameNode()];

    if (!blockers.every(blocker => blocker === "")) {
      const reason = isSameUuid
        ? "the code expects no uuid in some cases, where getUUID() returns one or throws"
        : (blockers.find(blocker => blocker) ?? "a possible receiver is not a model");
      useLog("WARN", `${sourceFile.getFilePath()}:${call.getEndLineNumber()} getUuid() is not replaced: ${reason}`);
    }
    return [];
  });
  replacements.forEach(name => name.replaceWithText("getUUID"));
}
