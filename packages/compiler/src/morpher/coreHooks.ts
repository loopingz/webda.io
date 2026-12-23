import { CallExpression, Identifier, Node, SourceFile, SyntaxKind } from "ts-morph";
import { useLog } from "@webda/workout";
import { applyEdits, isWebda, TextEdit } from "./helpers.js";

/**
 * Replacement of each method of the Webda 3 core
 */
const METHODS: Record<string, { hook: string; text?: string }> = {
  getApplication: { hook: "useApplication" },
  getGlobalParams: { hook: "useCore", text: "useCore().getParameters" },
  getLogger: { hook: "useLogger" },
  getService: { hook: "useDynamicService" },
  getServices: { hook: "useCore", text: "useCore().getServices" },
  isDebug: { hook: "useCore", text: "useCore().isDebug" },
  log: { hook: "useCore", text: "useCore().log" }
};

/** Services of the framework, that `useService` types from their name */
const TYPED_SERVICES = ["CryptoService", "SessionManager", "TokenService"];

/** An edit, and the hook to import for it */
type Edit = TextEdit & { hook: string };

/**
 * Whether an identifier is the `Core` class imported from `@webda/core`
 * @param node - node to check
 * @returns true for the import or its alias
 */
function isCore(node: Node): boolean {
  if (!Node.isIdentifier(node)) return false;
  return (node.getSymbol()?.getDeclarations() ?? []).some(
    declaration =>
      Node.isImportSpecifier(declaration) &&
      declaration.getName() === "Core" &&
      declaration.getImportDeclaration().getModuleSpecifierValue() === "@webda/core"
  );
}

/**
 * Get how a call reaches the core
 * @param call - call to check
 * @returns undefined when it does not, otherwise the reason not to replace it, if any
 */
function getCoreAccess(call: CallExpression): { blocker?: string } | undefined {
  const access = call.getExpression();
  if (!Node.isPropertyAccessExpression(access) || call.getArguments().length > 0) return undefined;
  const receiver = access.getExpression();
  if (access.getName() === "get" && isCore(receiver)) return {};
  if (access.getName() !== "getWebda") return undefined;

  const type = receiver.getType().getNonNullableType().getApparentType();
  const declarations = type.getProperty("getWebda")?.getDeclarations() ?? [];
  if (declarations.some(declaration => !isWebda(declaration))) return undefined;
  if (access.hasQuestionDotToken()) return { blocker: "the receiver is optional" };
  let cls = type.getSymbol()?.getDeclarations().find(Node.isClassDeclaration);
  while (cls && !isWebda(cls)) {
    cls = cls.getBaseClass();
  }
  if (!cls) return { blocker: "the receiver is not a known Webda class" };
  // The receiver is dropped: it must do nothing else
  let root: Node = receiver;
  while (Node.isPropertyAccessExpression(root) || Node.isNonNullExpression(root)) {
    root = root.getExpression();
  }
  return Node.isIdentifier(root) || Node.isThisExpression(root)
    ? {}
    : { blocker: "the receiver may have a side effect" };
}

/**
 * Get the edit replacing one use of the core
 * @param call - `Core.get()` or `getWebda()` call
 * @returns the edit, or the reason why there is none
 */
function getEdit(call: CallExpression): Edit | string {
  const access = call.getParent();
  if (!Node.isPropertyAccessExpression(access) || access.getExpression() !== call) {
    return "the core itself is used, see useCore()";
  }
  if (access.hasQuestionDotToken()) return "the core may be undefined, where useCore() throws without an instance";
  const name = access.getName();
  const parent = access.getParent();
  const method = Object.hasOwn(METHODS, name) ? METHODS[name] : undefined;
  if (!method || !Node.isCallExpression(parent) || parent.getExpression() !== access) {
    return `${name}() has no equivalent hook with the same behavior`;
  }
  if (parent.hasQuestionDotToken()) return `${name} is called optionally`;
  if (/\/[/*]/.test(access.getText())) return "a comment would be lost";

  const edit = { start: access.getStart(), end: access.getEnd(), hook: method.hook, text: method.text ?? method.hook };
  const [argument] = parent.getArguments();
  const literal = Node.isStringLiteral(argument) ? argument.getLiteralValue() : undefined;
  if (name === "getLogger" && literal === undefined) return "getLogger() names the logger differently for an object";
  if (name === "getService") {
    if (literal === "Registry") return "the Registry service is not a key/value store anymore, see useRegistry()";
    if (literal && TYPED_SERVICES.includes(literal) && parent.getTypeArguments().length === 0) {
      return { ...edit, hook: "useService", text: "useService" };
    }
  }
  return edit;
}

/**
 * Whether a name of a hook has another meaning in a file
 * @param sourceFile - file to check
 * @param hook - name to import
 * @returns true when something else than the import from `@webda/core` uses it
 */
function isTaken(sourceFile: SourceFile, hook: string): boolean {
  return sourceFile.getDescendantsOfKind(SyntaxKind.Identifier).some(identifier => {
    if (identifier.getText() !== hook) return false;
    const parent = identifier.getParent();
    if (Node.isPropertyAccessExpression(parent) && parent.getNameNode() === identifier) return false;
    const declarations = identifier.getSymbol()?.getDeclarations() ?? [];
    return !declarations.some(
      declaration =>
        Node.isImportSpecifier(declaration) &&
        declaration.getName() === hook &&
        declaration.getImportDeclaration().getModuleSpecifierValue() === "@webda/core"
    );
  });
}

/**
 * Import the hooks, and drop the import of `Core` when nothing uses it anymore
 * @param sourceFile - file to update
 * @param hooks - hooks to import
 */
function updateCoreImports(sourceFile: SourceFile, hooks: string[]): void {
  const getImports = () =>
    sourceFile.getImportDeclarations().filter(d => d.getModuleSpecifierValue() === "@webda/core");
  let target = getImports().find(d => !d.isTypeOnly() && !d.getNamespaceImport());
  const known = target?.getNamedImports().map(named => named.getText()) ?? [];
  const missing = hooks.filter(hook => !known.includes(hook)).sort();
  if (target) {
    target.addNamedImports(missing);
  } else {
    const last = getImports().at(-1);
    const structure = { moduleSpecifier: "@webda/core", namedImports: missing };
    target = last
      ? sourceFile.insertImportDeclaration(last.getChildIndex() + 1, structure)
      : sourceFile.addImportDeclaration(structure);
  }

  const core = getImports()
    .flatMap(d => d.getNamedImports())
    .find(named => named.getName() === "Core");
  if (!core) return;
  const name: Node = core.getAliasNode() ?? core.getNameNode();
  const used = sourceFile
    .getDescendantsOfKind(SyntaxKind.Identifier)
    .some((identifier: Identifier) => identifier.getText() === name.getText() && identifier.getParent() !== core);
  if (!used) core.remove();
}

/**
 * Morpher module that replaces `Core.get()` and `getWebda()` by the hooks of
 * `@webda/core`.
 *
 * Webda 4 has no static `Core.get()`, and its contexts and services no
 * `getWebda()`: all of them returned the running core, that `useCore()` returns.
 *
 * Only the methods with the same behavior are replaced. The others are reported
 * and left alone: the core used as a value, an optional chain (`useCore()` throws
 * when no instance is running) and `getRegistry()`, whose `get()` now throws for
 * an unknown key.
 *
 * @param sourceFile - The ts-morph SourceFile to transform (modified in place)
 *
 * @example
 * ```typescript
 * // Before morpher:
 * Core.get().log("INFO", "Sending");
 * context.getWebda().getService<Queue>("MyQueue");
 *
 * // After morpher:
 * useCore().log("INFO", "Sending");
 * useDynamicService<Queue>("MyQueue");
 * ```
 */
export function useCoreHooks(sourceFile: SourceFile): void {
  const edits: Edit[] = [];
  for (const call of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const access = getCoreAccess(call);
    if (!access) continue;
    let edit: Edit | string = access.blocker ?? getEdit(call);
    if (typeof edit !== "string" && isTaken(sourceFile, edit.hook)) edit = `${edit.hook} is already used in this file`;
    if (typeof edit === "string") {
      const text = call.getText().replace(/\s+/g, "");
      useLog("WARN", `${sourceFile.getFilePath()}:${call.getEndLineNumber()} ${text} is not replaced: ${edit}`);
    } else {
      edits.push(edit);
    }
  }
  if (!edits.length) return;

  applyEdits(sourceFile, edits);
  updateCoreImports(sourceFile, [...new Set(edits.map(({ hook }) => hook))]);
}
