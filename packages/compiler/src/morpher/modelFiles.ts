import {
  ClassDeclaration,
  Node,
  NoSubstitutionTemplateLiteral,
  Project,
  SourceFile,
  StringLiteral,
  SyntaxKind
} from "ts-morph";
import { useLog } from "@webda/workout";
import { dirname, join, relative } from "node:path/posix";

/**
 * Model classes of the Webda packages an application can extend, Webda 3 names
 * included: those no longer resolve once the dependencies are updated.
 */
const MODEL_CLASSES = new Set([
  "AclModel",
  "AsyncAction",
  "AsyncOperationAction",
  "AsyncWebdaAction",
  "CoreModel",
  "Ident",
  "Model",
  "OwnerModel",
  "RawModel",
  "RoleModel",
  "SimpleUser",
  "User",
  "UuidModel"
]);

/** Files the content mapper already claims, and files that never declare an application model */
const SKIPPED_FILES = /\.(model|service|flow|spec|d)\.[cm]?tsx?$/;

/** Path of each evaluated file, to its new path when it has to be renamed */
type RenamePlan = Map<string, string | undefined>;

const plans = new WeakMap<Project, RenamePlan>();

/**
 * Whether a class derives from a Webda model
 * @param cls - class to check
 * @param visited - classes already walked
 * @returns true when a parent is a Webda model
 */
function extendsModel(cls: ClassDeclaration, visited: Set<ClassDeclaration> = new Set()): boolean {
  if (visited.has(cls)) return false;
  visited.add(cls);
  const expression = cls.getExtends()?.getExpression();
  if (!expression) return false;

  const identifier = Node.isPropertyAccessExpression(expression) ? expression.getExpression() : expression;
  const importDeclaration = identifier
    .getSymbol()
    ?.getDeclarations()
    .map(declaration => declaration.getFirstAncestorByKind(SyntaxKind.ImportDeclaration))
    .find(declaration => declaration !== undefined);
  if (importDeclaration?.getModuleSpecifierValue().startsWith("@webda/")) {
    const specifier = importDeclaration
      .getNamedImports()
      .find(named => (named.getAliasNode() ?? named.getNameNode()).getText() === identifier.getText());
    const name = Node.isPropertyAccessExpression(expression)
      ? expression.getName()
      : (specifier?.getName() ?? identifier.getText());
    if (MODEL_CLASSES.has(name)) return true;
  }

  const symbol = expression.getSymbol();
  const parent = (symbol?.getAliasedSymbol() ?? symbol)?.getDeclarations().find(Node.isClassDeclaration);
  if (!parent) return false;
  if (parent.getSourceFile().getFilePath().includes("/@webda/") && MODEL_CLASSES.has(parent.getName() ?? "")) {
    return true;
  }
  return extendsModel(parent, visited);
}

/**
 * Whether a class is exported, by its own modifier or by a later statement
 * @param cls - class to check
 * @returns true when another file can import it
 */
function isExported(cls: ClassDeclaration): boolean {
  return (
    cls.isExported() ||
    cls
      .getSourceFile()
      .getExportDeclarations()
      .some(
        declaration =>
          !declaration.hasModuleSpecifier() &&
          declaration.getNamedExports().some(named => named.getName() === cls.getName())
      )
  );
}

/**
 * Whether a file without a mapped suffix declares a model, as `webdac build` classifies them
 * @param sourceFile - file to check
 * @returns true when one of its exported classes is a model
 */
function declaresModel(sourceFile: SourceFile): boolean {
  if (SKIPPED_FILES.test(sourceFile.getFilePath())) return false;
  return sourceFile.getClasses().some(cls => {
    const tags = cls.getJsDocs().flatMap(doc => doc.getTags().map(tag => tag.getTagName()));
    if (tags.includes("WebdaIgnore") || !isExported(cls)) return false;
    return tags.includes("WebdaModel") || extendsModel(cls);
  });
}

/**
 * Directory of the application: the one of its tsconfig
 * @param project - project to migrate
 * @returns the directory, undefined for a project without tsconfig
 */
function getRoot(project: Project): string | undefined {
  const { configFilePath } = project.getCompilerOptions();
  return typeof configFilePath === "string" ? dirname(configFilePath) : undefined;
}

/**
 * Whether a path belongs to the application. ts-morph also loads the files the
 * application imports from elsewhere, whose other importers are unknown.
 * @param project - project to migrate
 * @param path - path to check
 * @returns true under the tsconfig directory, or when there is no tsconfig
 */
function isInApplication(project: Project, path: string): boolean {
  const root = getRoot(project);
  return root === undefined || path.startsWith(`${root}/`);
}

/**
 * New path of a file, reporting the model files that need a manual rename
 * @param sourceFile - file to check
 * @returns the new path, undefined when the file keeps its name
 */
function computeTarget(sourceFile: SourceFile): string | undefined {
  const path = sourceFile.getFilePath();
  if (!isInApplication(sourceFile.getProject(), path) || !declaresModel(sourceFile)) return undefined;
  if (!path.endsWith(".ts")) {
    useLog("WARN", `${path} declares a model: only a '.ts' file can be renamed to '.model.ts'`);
    return undefined;
  }
  if (sourceFile.getBaseName() === "index.ts") {
    useLog("WARN", `${path} declares a model: move it to its own '.model.ts' file, importers rely on the index name`);
    return undefined;
  }
  const target = path.replace(/\.ts$/, ".model.ts");
  if (sourceFile.getProject().getSourceFile(target) || sourceFile.getProject().getFileSystem().fileExistsSync(target)) {
    useLog("WARN", `${path} declares a model: cannot rename it, ${target} already exists`);
    return undefined;
  }
  return target;
}

/**
 * Get the string literal of every module specifier of a file: static, dynamic
 * and type imports, re-exports, `require` and module augmentations
 * @param sourceFile - file to read
 * @returns the relative specifiers
 */
function getRelativeSpecifiers(sourceFile: SourceFile): (StringLiteral | NoSubstitutionTemplateLiteral)[] {
  return [
    ...sourceFile.getDescendantsOfKind(SyntaxKind.StringLiteral),
    ...sourceFile.getDescendantsOfKind(SyntaxKind.NoSubstitutionTemplateLiteral)
  ].filter(literal => {
    if (!/^\.\.?\//.test(literal.getLiteralValue())) return false;
    const parent = literal.getParent();
    if (Node.isCallExpression(parent)) {
      const callee = parent.getExpression();
      return callee.getKind() === SyntaxKind.ImportKeyword || callee.getText() === "require";
    }
    return (
      Node.isImportDeclaration(parent) ||
      Node.isExportDeclaration(parent) ||
      Node.isExternalModuleReference(parent) ||
      Node.isModuleDeclaration(parent) ||
      Node.isImportTypeNode(parent?.getParent())
    );
  });
}

/**
 * Report an imported model that is outside the application: it keeps its name
 * @param project - project to migrate
 * @param path - path of the imported file
 */
function reportOutsideModel(project: Project, path: string): void {
  const loaded = project.getSourceFile(path);
  const sourceFile = loaded ?? project.addSourceFileAtPathIfExists(path);
  if (!sourceFile) return;
  if (declaresModel(sourceFile)) {
    useLog("WARN", `${path} declares a model outside the application: it is not renamed, nor are its imports updated`);
  }
  if (!loaded) sourceFile.forget();
}

/**
 * Point the relative specifiers of a file to the new name of the model files.
 * Quotes and extension stay as written.
 * @param sourceFile - file to update
 * @param plan - renames of the project
 */
function updateSpecifiers(sourceFile: SourceFile, plan: RenamePlan): void {
  const project = sourceFile.getProject();
  for (const literal of getRelativeSpecifiers(sourceFile)) {
    const [, stem, extension = ""] = /^(.*?)(\.[jt]s)?$/.exec(literal.getLiteralValue())!;
    const path = join(dirname(sourceFile.getFilePath()), `${stem}.ts`);
    if (!plan.has(path)) {
      plan.set(path, undefined);
      if (!isInApplication(project, path)) reportOutsideModel(project, path);
    }
    if (plan.get(path)) {
      literal.setLiteralValue(`${stem}.model${extension}`);
    }
  }
}

/**
 * Load the files the tsconfig excludes, usually the tests: they import models too
 * @param project - project to complete
 * @returns the files added to the project
 */
function addExcludedFiles(project: Project): SourceFile[] {
  const { outDir } = project.getCompilerOptions();
  const root = getRoot(project);
  if (root === undefined) return [];
  const known = new Set(project.getSourceFiles());
  return project
    .addSourceFilesAtPaths([
      `${root}/**/*.{ts,tsx,mts,cts}`,
      `!${root}/**/node_modules/**`,
      `!${root}/**/*.d.ts`,
      ...(outDir ? [`!${join(root, relative(root, outDir))}/**`] : [])
    ])
    .filter(sourceFile => !known.has(sourceFile));
}

/**
 * Get the renames of a project. The first call decides all of them, then
 * updates every importer, before any file moves.
 * @param project - project to migrate
 * @returns the renames
 */
function getPlan(project: Project): RenamePlan {
  let plan = plans.get(project);
  if (!plan) {
    plan = new Map();
    plans.set(project, plan);
    for (const sourceFile of project.getSourceFiles().filter(f => isInApplication(project, f.getFilePath()))) {
      plan.set(sourceFile.getFilePath(), computeTarget(sourceFile));
    }
    for (const sourceFile of addExcludedFiles(project)) {
      // Not compiled, so never a model for `webdac build`
      plan.set(sourceFile.getFilePath(), undefined);
    }
    for (const sourceFile of project.getSourceFiles()) {
      updateSpecifiers(sourceFile, plan);
    }
  }
  return plan;
}

/**
 * Morpher module that renames the files declaring a model to `*.model.ts` and
 * updates the relative imports pointing to them.
 *
 * `webdac build` generates the code of a model from its file name, and rejects
 * a model declared in any other file. A file is renamed when it exports a class
 * tagged `@WebdaModel` or deriving from a Webda model.
 *
 * Files that need a decision are reported and left alone: `index.ts`, whose
 * name importers rely on, a `.tsx` file, a target that already exists, or a
 * model outside the directory of the tsconfig.
 *
 * @param sourceFile - The ts-morph SourceFile to transform (modified in place)
 *
 * @example
 * ```typescript
 * // Before morpher, src/task.ts and src/service.ts:
 * export class Task extends CoreModel {}
 * import { Task } from "./task";
 *
 * // After morpher, src/task.model.ts and src/service.ts:
 * export class Task extends CoreModel {}
 * import { Task } from "./task.model";
 * ```
 */
export function renameModelFiles(sourceFile: SourceFile): void {
  const plan = getPlan(sourceFile.getProject());
  const path = sourceFile.getFilePath();
  if (!plan.has(path)) {
    plan.set(path, computeTarget(sourceFile));
  }
  updateSpecifiers(sourceFile, plan);
  const target = plan.get(path);
  if (target) {
    sourceFile.move(target);
  }
}
