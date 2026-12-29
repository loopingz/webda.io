import { Node, SourceFile, SyntaxKind } from "ts-morph";

/**
 * Get the `get` of a read through a reference
 * @param initializer - initializer of a variable
 * @returns the name node of `get` in `await <model>.ref(<key>).get()`, undefined for anything else
 */
function getRead(initializer: Node | undefined): Node | undefined {
  let node = initializer;
  while (
    node &&
    (Node.isParenthesizedExpression(node) || Node.isAsExpression(node) || Node.isNonNullExpression(node))
  ) {
    node = node.getExpression();
  }
  if (!Node.isAwaitExpression(node)) return undefined;
  const call = node.getExpression();
  if (!Node.isCallExpression(call) || call.getArguments().length > 0) return undefined;
  const access = call.getExpression();
  if (!Node.isPropertyAccessExpression(access) || access.getName() !== "get") return undefined;
  const ref = access.getExpression();
  if (!Node.isCallExpression(ref)) return undefined;
  const reference = ref.getExpression();
  if (!Node.isPropertyAccessExpression(reference) || reference.getName() !== "ref") return undefined;
  return access.getNameNode();
}

/**
 * Morpher module that reads a model with `getForUpdate()` where the function that reads it saves it.
 *
 * Webda 4 reads a model read-only: `save()` is refused on what `get()` returned. The module covers the plain case, a
 * variable initialized with `await <model>.ref(<key>).get()` and saved with `<variable>.save()` in the same function.
 * Anything else is left alone: a model read by a query, kept in a property, or saved by another function does not
 * compile anymore, and is settled by hand with `getForUpdate()` or `forUpdate()`.
 *
 * @param sourceFile - The ts-morph SourceFile to transform (modified in place)
 *
 * @example
 * ```typescript
 * // Before morpher:
 * const task = await Task.ref(uuid).get();
 * task.done = true;
 * await task.save();
 *
 * // After morpher:
 * const task = await Task.ref(uuid).getForUpdate();
 * task.done = true;
 * await task.save();
 * ```
 */
export function readForUpdate(sourceFile: SourceFile): void {
  const reads = sourceFile.getDescendantsOfKind(SyntaxKind.VariableDeclaration).flatMap(declaration => {
    const name = declaration.getNameNode();
    const get = getRead(declaration.getInitializer());
    if (!get || !Node.isIdentifier(name)) return [];
    const scope =
      declaration.getFirstAncestor(
        ancestor => Node.isFunctionLikeDeclaration(ancestor) || Node.isFunctionExpression(ancestor)
      ) ?? sourceFile;
    const symbol = name.getSymbol();
    const saved = scope.getDescendantsOfKind(SyntaxKind.CallExpression).some(call => {
      const access = call.getExpression();
      if (!Node.isPropertyAccessExpression(access) || access.getName() !== "save") return false;
      const receiver = access.getExpression();
      return Node.isIdentifier(receiver) && receiver.getText() === name.getText() && receiver.getSymbol() === symbol;
    });
    return saved ? [get] : [];
  });
  reads.forEach(get => get.replaceWithText("getForUpdate"));
}
