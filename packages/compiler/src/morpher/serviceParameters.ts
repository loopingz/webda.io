import { ClassDeclaration, ConstructorDeclaration, MethodDeclaration, Node, SourceFile, SyntaxKind } from "ts-morph";
import { useLog } from "@webda/workout";
import { applyEdits, getHierarchy, isWebda, TextEdit } from "./helpers.js";

/**
 * Whether a class extends a parameters class of Webda, resolved or only imported
 * @param cls - class to check
 * @returns true for a parameters class
 */
function isParameters(cls: ClassDeclaration): boolean {
  const root = getHierarchy(cls).pop()!;
  if (isWebda(root)) return /Parameters$/.test(root.getName() ?? "");
  const parent = root.getExtends()?.getExpression().getText() ?? "";
  return (
    parent.endsWith("Parameters") &&
    root
      .getSourceFile()
      .getImportDeclarations()
      .filter(declaration => declaration.getModuleSpecifierValue().startsWith("@webda/"))
      .flatMap(declaration => declaration.getNamedImports())
      .some(named => (named.getAliasNode() ?? named.getNameNode()).getText() === parent)
  );
}

/**
 * Turn a constructor that forwards its only parameter to `super()` into a `load()` method
 * @param constructor - constructor of a parameters class
 * @returns the edits, or undefined when the constructor does something else
 */
function convertConstructor(constructor: ConstructorDeclaration): TextEdit[] | undefined {
  const [parameter, ...others] = constructor.getParameters();
  const statements = constructor.getStatements();
  if (!parameter || others.length || parameter.isParameterProperty() || constructor.getModifiers().length) return;
  if (statements[0]?.getText().replace(/;$/, "") !== `super(${parameter.getName()})`) return;
  const returns = constructor
    .getDescendantsOfKind(SyntaxKind.ReturnStatement)
    .some(statement => statement.getFirstAncestor(node => Node.isFunctionLikeDeclaration(node)) === constructor);
  if (returns) return;

  const type = parameter.getTypeNode()?.getText() ?? "any";
  const canDefault = !parameter.hasInitializer() && /^(any|(Deep)?Partial<.*>)$/s.test(type);
  // A parameter cannot be optional and have a default value (TS1015)
  const questionToken = canDefault ? parameter.getQuestionTokenNode() : undefined;
  const start = constructor.getStart();
  const parenthesis = constructor.getFirstChildByKindOrThrow(SyntaxKind.CloseParenToken).getEnd();
  const superCall = statements[0].getStart();
  const lastStatement = statements[statements.length - 1];
  const last = lastStatement.getTrailingCommentRanges().at(-1)?.getEnd() ?? lastStatement.getEnd();
  return [
    { start, end: start + "constructor".length, text: "load" },
    ...(questionToken ? [{ start: questionToken.getStart(), end: questionToken.getEnd(), text: "" }] : []),
    ...(canDefault ? [{ start: parameter.getEnd(), end: parameter.getEnd(), text: " = {}" }] : []),
    { start: parenthesis, end: parenthesis, text: ": this" },
    { start: superCall, end: superCall + "super".length, text: "super.load" },
    { start: last, end: last, text: `\n${statements[0].getIndentationText()}return this;` }
  ];
}

/**
 * Get the parameters class of a `loadParameters()` that only instantiates it
 * @param method - `loadParameters()` of a service
 * @returns the class and its name in the file, or undefined when the method does something else
 */
function getLoadedClass(method: MethodDeclaration): { name: string; cls: ClassDeclaration } | undefined {
  const [statement, ...others] = method.getStatements();
  if (others.length || !Node.isReturnStatement(statement)) return;
  const expression = statement.getExpression();
  if (!Node.isNewExpression(expression)) return;
  const values = expression.getArguments().map(argument => argument.getText());
  if (values.length !== 1 || values[0] !== method.getParameters()[0]?.getName()) return;
  const identifier = expression.getExpression();
  const symbol = identifier.getSymbol();
  const cls = (symbol?.getAliasedSymbol() ?? symbol)?.getDeclarations().find(Node.isClassDeclaration);
  return cls && { name: identifier.getText(), cls };
}

/**
 * Morpher module that migrates the parameters of the services.
 *
 * Webda 3 called `loadParameters()` to create them, and their constructor copied the configuration. Webda 4 never calls
 * `loadParameters()`: it creates the class given as the type argument of the service (`Service<MyParameters>`),
 * without argument, then calls its `load()`.
 *
 * A constructor or a `loadParameters()` that does more than that is reported and left alone.
 *
 * @param sourceFile - The ts-morph SourceFile to transform (modified in place)
 *
 * @example
 * ```typescript
 * // Before morpher:
 * constructor(params: any) { super(params); this.interval ??= 24; }
 * loadParameters(params: any) { return new ReminderParameters(params); }
 *
 * // After morpher:
 * load(params: any = {}): this { super.load(params); this.interval ??= 24; return this; }
 * // loadParameters() is removed
 * ```
 */
export function migrateServiceParameters(sourceFile: SourceFile): void {
  const edits: TextEdit[] = [];
  const report = (node: Node, message: string) =>
    useLog("WARN", `${sourceFile.getFilePath()}:${node.getStartLineNumber()} ${message}`);

  for (const cls of sourceFile.getClasses()) {
    const constructor = cls.getConstructors()[0];
    if (constructor && isParameters(cls)) {
      const converted = convertConstructor(constructor);
      if (converted) {
        edits.push(...converted);
      } else {
        report(
          constructor,
          `constructor of ${cls.getName()} is not migrated, Webda 4 calls it without argument: move it to load(params)`
        );
      }
    }

    const method = cls.getInstanceMethod("loadParameters");
    if (!method || !cls.getExtends()) continue;
    const loaded = getLoadedClass(method);
    if (loaded && !isParameters(loaded.cls)) continue;
    if (!loaded) {
      report(
        method,
        `loadParameters() of ${cls.getName()} is not migrated, Webda 4 does not call it: ` +
          "give the parameters class as the type argument of the service and move the rest to its load()"
      );
      continue;
    }
    const text = sourceFile.getFullText();
    const before = text.slice(0, method.getStart(true));
    const after = text.slice(method.getEnd());
    const indent = before.length - before.replace(/[ \t]*$/, "").length;
    const following = after.length - after.replace(/^[ \t]*\n([ \t]*\n)?/, "").length;
    edits.push({ start: method.getStart(true) - indent, end: method.getEnd() + following, text: "" });

    for (const call of cls.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      if (call.getExpression().getText() !== "this.loadParameters") continue;
      report(call, `this.loadParameters() is not replaced in ${cls.getName()}: use new ${loaded.name}().load()`);
    }

    if (!loaded.cls.isExported()) {
      report(method, `loadParameters() of ${cls.getName()} is migrated, export ${loaded.name} for Webda to load it`);
    }
    const initialized = getHierarchy(loaded.cls)
      .filter(parent => !isWebda(parent))
      .flatMap(parent => parent.getInstanceProperties())
      .filter(property => Node.isPropertyDeclaration(property) && property.hasInitializer())
      .map(property => property.getName());
    if (initialized.length) {
      report(
        method,
        `loadParameters() of ${cls.getName()} is migrated, the configuration now replaces the initial value ` +
          `of these parameters, it was ignored before: ${initialized.join(", ")}`
      );
    }
  }
  applyEdits(sourceFile, edits);
}
