import { ImportSpecifier, Node, SourceFile, SyntaxKind } from "ts-morph";
import { useLog } from "@webda/workout";

/**
 * Morpher module that removes the `@Expose()` decorators without options.
 *
 * The decorator does not exist in Webda 4: a `DomainService` exposes every model
 * its `models` parameter includes, all of them by default. A decorator without
 * options has therefore nothing left to say.
 *
 * A decorator with options is reported and left alone. Its `restrict` option kept
 * operations out of the API, and removing it would expose them.
 *
 * @param sourceFile - The ts-morph SourceFile to transform (modified in place)
 *
 * @example
 * ```typescript
 * // Before morpher:
 * @Expose()
 * export class Task extends CoreModel {}
 *
 * // After morpher:
 * export class Task extends CoreModel {}
 * ```
 */
export function removeExpose(sourceFile: SourceFile): void {
  const getSpecifiers = () =>
    sourceFile
      .getImportDeclarations()
      .filter(declaration => declaration.getModuleSpecifierValue() === "@webda/core")
      .flatMap(declaration => declaration.getNamedImports())
      .filter(named => named.getName() === "Expose");
  const getLocalName = (named: ImportSpecifier) => (named.getAliasNode() ?? named.getNameNode()).getText();

  const names = getSpecifiers().map(getLocalName);
  const ranges: [number, number][] = [];
  for (const cls of sourceFile.getClasses()) {
    for (const decorator of cls.getDecorators().filter(d => names.includes(d.getName()))) {
      const options = decorator.getArguments().map(argument => argument.getText().replace(/\s+/g, " "));
      if (options.length) {
        useLog(
          "WARN",
          `${sourceFile.getFilePath()}:${decorator.getStartLineNumber()} @Expose of ${cls.getName()} is not removed, ` +
            `Webda 4 ignores its options. Enforce them in canAct() or in the DomainService: ${options.join(", ")}`
        );
      } else {
        ranges.push([decorator.getStart(), decorator.getEnd()]);
      }
    }
  }
  if (!ranges.length) return;

  // The blanks that follow go too, for the JSDoc to stay next to the class
  sourceFile.replaceWithText(
    ranges.reduceRight(
      (text, [start, end]) => text.slice(0, start) + text.slice(end).trimStart(),
      sourceFile.getFullText()
    )
  );
  for (const name of names) {
    const used = sourceFile
      .getDescendantsOfKind(SyntaxKind.Identifier)
      .some(identifier => identifier.getText() === name && !Node.isImportSpecifier(identifier.getParent()));
    const specifier = getSpecifiers().find(named => getLocalName(named) === name);
    if (used || !specifier) continue;
    const declaration = specifier.getImportDeclaration();
    if (declaration.getNamedImports().length > 1 || declaration.getDefaultImport()) {
      specifier.remove();
    } else {
      declaration.remove();
    }
  }
}
