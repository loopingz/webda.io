import { SourceFile, ts } from "ts-morph";

/**
 * Replace all packages according to the constant replacePackages
 * @param sourceFile - the source file to update
 * @param replacePackages - map of package import replacements
 */
export function updateImports(sourceFile: SourceFile, replacePackages: { [key: string]: string }) {
  const moveImports: Record<string, Record<string, string>> = {};
  // Flat the replacePackage into moveImports
  for (const i in replacePackages) {
    const [pkg, replace = "*"] = i.split(":");
    moveImports[pkg] ??= {};
    if (replace.includes(",")) {
      replace.split(",").forEach(r => {
        moveImports[pkg][r] = replacePackages[i] + ":" + r;
      });
    } else {
      moveImports[pkg][replace] = replacePackages[i];
    }
  }
  // Check for each moved import now
  for (const pkg in moveImports) {
    const importDeclarations = sourceFile
      .getImportDeclarations()
      .filter(declaration => declaration.getModuleSpecifierValue() === pkg);
    const replacements = moveImports[pkg];
    // Update each import declaration
    importDeclarations.forEach(importDeclaration => {
      let moved = false;
      for (const i in replacements) {
        if (i === "*") {
          // The whole module has been renamed
          importDeclaration.setModuleSpecifier(replacements[i]);
          continue;
        }
        // If import is not there yet
        const original = importDeclaration.getNamedImports().find(n => n.getName() === i);
        if (!original) {
          continue;
        }
        // Rename within the module
        const [newPkg, namedImport] = replacements[i].split(":");

        if (newPkg == pkg) {
          // Check if the identifier exists already
          const existingGlobalIdentifier = sourceFile
            .getDescendantsOfKind(ts.SyntaxKind.Identifier)
            .find(identifier => {
              // Check if the identifier is a named import with the same name
              const importSpecifier = identifier.getParentIfKind(ts.SyntaxKind.ImportSpecifier);
              return importSpecifier !== undefined && importSpecifier.getName() === namedImport;
            });
          if (existingGlobalIdentifier) {
            original.setName(namedImport).setAlias(i);
          } else {
            // Use the renameAlias so it update all references
            original.renameAlias(namedImport);
            // Set the name to the alias
            original.setName(namedImport);
            // Remove the alias
            original.removeAlias();
          }
        } else {
          const named = {
            name: namedImport,
            alias: original.getAliasNode()?.getText(),
            isTypeOnly: original.isTypeOnly() || importDeclaration.isTypeOnly()
          };
          original.remove();
          moved = true;
          // Move to another module
          const newDeclaration =
            sourceFile.getImportDeclaration(
              d =>
                d.getModuleSpecifierValue() === newPkg &&
                !d.isTypeOnly() &&
                (namedImport.startsWith("*") || !d.getNamespaceImport())
            ) ||
            sourceFile.addImportDeclaration({
              moduleSpecifier: newPkg,
              namedImports: namedImport.startsWith("*") ? undefined : [named],
              namespaceImport: namedImport.startsWith("*") ? namedImport.substring(1) : undefined
            });
          if (namedImport.startsWith("*")) {
            if (newDeclaration.getNamespaceImport() === undefined) {
              newDeclaration.setNamespaceImport(namedImport.substring(1));
            }
          } else if (
            !newDeclaration
              .getNamedImports()
              .find(n => n.getName() === namedImport && n.getAliasNode()?.getText() === named.alias)
          ) {
            newDeclaration.addNamedImport(named);
          }
        }
      }
      // Remove the import once everything it named has moved; a side-effect
      // or default import never named anything and stays
      if (
        moved &&
        !importDeclaration.getDefaultImport() &&
        !importDeclaration.getNamespaceImport() &&
        importDeclaration.getNamedImports().length === 0
      ) {
        importDeclaration.remove();
      }
    });
  }
}
