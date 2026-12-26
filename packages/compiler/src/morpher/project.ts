import { ClassDeclaration, Project, SyntaxKind, ts } from "ts-morph";
import { useLog } from "@webda/workout";
import { dirname, join } from "node:path/posix";
import { getHierarchy } from "./helpers.js";
import { replacePackages, TEST_CLASSES } from "./importMap.js";

/** Modules the imports are moved to */
const TARGETS = new Set(Object.values(replacePackages).map(target => target.split(":")[0]));

/**
 * Add the tests that the tsconfig excludes to the project, so that they are migrated too
 * @param project - project to migrate
 * @returns the path of the other files that its `exclude` leaves out
 */
export function addExcludedSpecs(project: Project): string[] {
  const { configFilePath, outDir, declarationDir } = project.getCompilerOptions();
  if (typeof configFilePath !== "string") return [];
  // What the tsconfig includes, without its own exclusions
  const exclude = ["**/node_modules", outDir, declarationDir].filter(path => path !== undefined);
  const { config } = ts.readConfigFile(configFilePath, ts.sys.readFile);
  const excluded = ts
    .parseJsonConfigFileContent({ ...config, exclude }, ts.sys, dirname(configFilePath), undefined, configFilePath)
    .fileNames.filter(path => !/\.d\.[cm]?ts$/.test(path) && !project.getSourceFile(path));
  const isSpec = (path: string) => /\.spec\.[cm]?tsx?$/.test(path);
  project.addSourceFilesAtPaths(excluded.filter(isSpec));
  return excluded.filter(path => !isSpec(path));
}

/**
 * Report what the imports of a migrated project still need: the packages to install, and the deep imports without file
 * @param project - the migrated project
 */
export function reportImports(project: Project): void {
  const packages = new Set<string>();
  const unresolved = new Map<string, string[]>();
  for (const sourceFile of project.getSourceFiles().filter(file => !file.isInNodeModules())) {
    const path = sourceFile.getFilePath();
    const specifiers = new Set(sourceFile.getImportStringLiterals().map(literal => literal.getLiteralValue()));
    for (const specifier of specifiers) {
      const [, name, deep] = /^(@webda\/[^/]+)(\/lib\/)?/.exec(specifier) ?? [];
      if (!name) continue;
      packages.add(name);
      if (!deep || TARGETS.has(specifier) || resolves(project, specifier, path)) continue;
      unresolved.set(specifier, [...(unresolved.get(specifier) ?? []), path]);
    }
  }
  for (const [specifier, files] of unresolved) {
    useLog("WARN", `${specifier} does not resolve, import from the index of the package: ${files.join(", ")}`);
  }
  const declared = getDependencies(project);
  const missing = [...packages].filter(name => declared && !declared.has(name)).sort();
  if (missing.length) {
    useLog("WARN", `Add the packages now imported to package.json: ${missing.join(", ")}`);
  }
}

/**
 * Whether a class extends one of the test classes of Webda, directly or not
 * @param cls - class to check
 * @returns true when it, or a parent, extends a class imported from their module
 */
function isWebdaTest(cls: ClassDeclaration): boolean {
  return getHierarchy(cls).some(parent => {
    const base = parent.getExtends()?.getExpression().getText();
    return parent
      .getSourceFile()
      .getImportDeclarations()
      .filter(declaration => declaration.getModuleSpecifierValue() === TEST_CLASSES)
      .flatMap(declaration => declaration.getNamedImports())
      .some(named => (named.getAliasNode() ?? named.getNameNode()).getText() === base);
  });
}

/**
 * Report the hooks of the Webda 3 test classes: Webda 4 never calls them, and the tests can pass without them
 * @param project - the migrated project
 */
export function reportTestHooks(project: Project): void {
  for (const sourceFile of project.getSourceFiles().filter(file => !file.isInNodeModules())) {
    for (const cls of sourceFile.getDescendantsOfKind(SyntaxKind.ClassDeclaration)) {
      const hooks = ["before", "after"].filter(name => cls.getInstanceMethod(name));
      if (!hooks.length || !isWebdaTest(cls)) continue;
      const renames = hooks.map(name => `${name}() to ${name}Each()`).join(" and ");
      useLog(
        "WARN",
        `${sourceFile.getFilePath()}: ${cls.getName() ?? "an anonymous class"} has hooks that Webda 4 does not call, rename ${renames}, super calls included`
      );
    }
  }
}

/**
 * Whether a module resolves with the installed packages
 * @param project - project importing it
 * @param specifier - the module specifier
 * @param path - the file importing it
 * @returns true when it has a file
 */
function resolves(project: Project, specifier: string, path: string): boolean {
  const { resolvedModule } = ts.resolveModuleName(
    specifier,
    path,
    project.getCompilerOptions(),
    project.getModuleResolutionHost()
  );
  return resolvedModule !== undefined;
}

/**
 * The packages the application declares, itself included
 * @param project - project of the application
 * @returns the names, undefined without `package.json` next to the tsconfig
 */
function getDependencies(project: Project): Set<string> | undefined {
  const { configFilePath } = project.getCompilerOptions();
  const path = typeof configFilePath === "string" && join(dirname(configFilePath), "package.json");
  const content = path && ts.sys.readFile(path);
  if (!content) return undefined;
  const { name, dependencies, devDependencies, peerDependencies, optionalDependencies } = JSON.parse(content);
  return new Set([
    name,
    ...Object.keys({ ...dependencies, ...devDependencies, ...peerDependencies, ...optionalDependencies })
  ]);
}
