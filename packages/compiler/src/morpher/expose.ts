import {
  ClassDeclaration,
  Decorator,
  Expression,
  ImportSpecifier,
  Node,
  Project,
  SourceFile,
  SyntaxKind
} from "ts-morph";
import { useLog } from "@webda/workout";

/**
 * `restrict` keys of the Webda 3 `@Expose`, and the `@Restrict` names covering the same operations
 *
 * `restrict.update` closed `PUT` and `PATCH`, which are two operations in Webda 4.
 */
const RESTRICTIONS: Record<string, string[]> = {
  create: ["create"],
  get: ["get"],
  update: ["update", "patch"],
  delete: ["delete"],
  query: ["query"]
};

/**
 * Models of the Webda 3 packages whose name does not end with `Model`
 */
const FRAMEWORK_MODELS = [
  "ApiKey",
  "AsyncAction",
  "AsyncOperationAction",
  "AsyncWebdaAction",
  "Deployment",
  "Ident",
  "ImageUser",
  "SimpleUser",
  "User"
];

/**
 * Argument of the `@Restrict` written on a class that would be exposed and that nothing else stops: not an operation,
 * it fails the build and the start until someone decides
 */
const UNDECIDED = "TODO: decide what Webda 4 exposes of this class";

/**
 * What a class lets through: nothing, everything but the listed operations, or something this module cannot read
 */
type Exposure = "hidden" | "unknown" | string[];

/**
 * What to do on a class
 */
type Plan = {
  /** Remove its `@Expose` */
  remove?: boolean;
  /** Arguments of the `@Restrict` to write, none for a bare one */
  restrict?: string[];
};

/**
 * A model of the project, as Webda 3 saw it
 */
type ModelNode = {
  declaration: ClassDeclaration;
  parent?: ModelNode;
  children: ModelNode[];
  decorators: Decorator[];
  /** Exposure in Webda 3 */
  exposure: Exposure;
  /** What its `@Restrict` keeps out in Webda 4, its ancestors included */
  restricted: "all" | "unknown" | string[];
  plan: Plan;
};

/**
 * What is known of a project
 */
type State = {
  /**
   * Plans still to apply, by file then by class: computed on the whole project before the first file changes, as a
   * class without decorator means "not exposed" only while the others still have theirs
   */
  plans: Map<string, Map<string, Plan>>;
  /** What Webda 3 exposed of the classes already read: their file may have changed since */
  exposures: Map<string, Exposure>;
  /** Hide the models without `@Expose`: the project was not migrated when it was first read */
  hide: boolean;
};

/**
 * State of the projects being migrated
 */
const projects = new WeakMap<Project, State>();

/**
 * Name of a class in its file
 * @param declaration - the class
 * @returns its name
 */
function classKey(declaration: ClassDeclaration): string {
  return declaration.getName() ?? "default";
}

/**
 * Named imports of `@webda/core`
 * @param sourceFile - the file
 * @param name - the exported name
 * @returns the import specifiers
 */
function coreImports(sourceFile: SourceFile, name: string): ImportSpecifier[] {
  return sourceFile
    .getImportDeclarations()
    .filter(declaration => declaration.getModuleSpecifierValue() === "@webda/core")
    .flatMap(declaration => declaration.getNamedImports())
    .filter(named => named.getName() === name);
}

/**
 * Name an import has in its file
 * @param named - the import
 * @returns the alias, or the exported name
 */
function localName(named: ImportSpecifier): string {
  return (named.getAliasNode() ?? named.getNameNode()).getText();
}

/**
 * Decorators of a class imported from `@webda/core`
 * @param declaration - the class
 * @param name - the exported name of the decorator
 * @returns the decorators
 */
function coreDecorators(declaration: ClassDeclaration, name: string): Decorator[] {
  const names = coreImports(declaration.getSourceFile(), name).map(localName);
  return declaration.getDecorators().filter(decorator => names.includes(decorator.getName()));
}

/**
 * Report something on a class, at the position of a node (the class by default)
 */
type Warn = (declaration: ClassDeclaration, message: string, node?: Node) => void;

/**
 * Read the options of an `@Expose`
 * @param decorator - the decorator
 * @returns the operations it restricts, or why it cannot be translated
 */
function readExpose(decorator: Decorator): string[] | { reason: string } {
  const args = decorator.getArguments();
  if (!args.length) return [];
  if (args.length > 1 || !Node.isObjectLiteralExpression(args[0]))
    return { reason: "its options are not an object literal" };
  const restricted: string[] = [];
  for (const option of args[0].getProperties()) {
    const name = propertyName(option);
    const restrict = Node.isPropertyAssignment(option) ? option.getInitializer() : undefined;
    if (name !== "restrict") return { reason: `${name ?? option.getText()} has no equivalent` };
    if (!Node.isObjectLiteralExpression(restrict)) return { reason: "restrict is not an object literal" };
    for (const operation of restrict.getProperties()) {
      const key = propertyName(operation);
      const value = Node.isPropertyAssignment(operation) ? operation.getInitializer() : undefined;
      if (key === undefined || !Object.hasOwn(RESTRICTIONS, key)) {
        return { reason: key ? `restrict.${key} is not an operation` : "restrict has a spread or a computed key" };
      }
      if (Node.isTrueLiteral(value)) restricted.push(...RESTRICTIONS[key]);
      else if (!Node.isFalseLiteral(value)) return { reason: `restrict.${key} is not true or false` };
    }
  }
  return [...new Set(restricted)];
}

/**
 * Name of a property of an object literal
 * @param property - the property
 * @returns the name, undefined for a spread or a computed one
 */
function propertyName(property: Node): string | undefined {
  if (!Node.isPropertyAssignment(property) && !Node.isShorthandPropertyAssignment(property)) return undefined;
  const name = property.getNameNode();
  if (Node.isIdentifier(name)) return name.getText();
  return Node.isStringLiteral(name) ? name.getLiteralValue() : undefined;
}

/**
 * The classes an `extends` names: the class, or the ones given to a mixin
 * @param heritage - the expression after `extends`
 * @returns the names, with their declaration when it is found
 */
function heritageClasses(heritage: Expression): { name: string; declaration?: ClassDeclaration }[] {
  const identifiers = Node.isIdentifier(heritage) ? [heritage] : heritage.getDescendantsOfKind(SyntaxKind.Identifier);
  return identifiers.map(identifier => {
    const symbol = identifier.getSymbol();
    const declarations = (symbol?.getAliasedSymbol() ?? symbol)?.getDeclarations() ?? [];
    return { name: identifier.getText(), declaration: declarations.find(node => Node.isClassDeclaration(node)) };
  });
}

/**
 * Whether a class is a model: tagged `@WebdaModel`, or extending a model of Webda or of the project
 * @param declaration - the class
 * @returns true for a model
 */
function isModel(declaration: ClassDeclaration): boolean {
  if (hasTag(declaration, "WebdaModel")) return true;
  const heritage = declaration.getExtends()?.getExpression();
  if (!heritage) return false;
  return heritageClasses(heritage).some(parent => {
    // A class of the project is what it extends, whatever its name
    if (parent.declaration && !parent.declaration.getSourceFile().isDeclarationFile())
      return isModel(parent.declaration);
    return (
      parent.name.endsWith("Model") ||
      FRAMEWORK_MODELS.includes(parent.name) ||
      (parent.declaration !== undefined && isModel(parent.declaration))
    );
  });
}

/**
 * Whether the JSDoc of a class has a tag
 * @param declaration - the class
 * @param name - the tag
 * @returns true when it is there
 */
function hasTag(declaration: ClassDeclaration, name: string): boolean {
  return declaration.getJsDocs().some(doc => doc.getTags().some(tag => tag.getTagName() === name));
}

/**
 * The models of a project, parents before children
 * @param project - the project
 * @returns the models
 */
function collectModels(project: Project): ModelNode[] {
  const nodes = new Map<ClassDeclaration, ModelNode>();
  const add = (declaration: ClassDeclaration): ModelNode => {
    let node = nodes.get(declaration);
    if (node) return node;
    const heritage = declaration.getExtends()?.getExpression();
    const parent = (heritage ? heritageClasses(heritage) : [])
      .map(candidate => candidate.declaration)
      .find(candidate => candidate && isProjectFile(candidate.getSourceFile()) && isModel(candidate));
    const parentNode = parent && add(parent);
    node = {
      declaration,
      parent: parentNode,
      children: [],
      decorators: coreDecorators(declaration, "Expose"),
      exposure: "hidden",
      restricted: [],
      plan: {}
    };
    parentNode?.children.push(node);
    nodes.set(declaration, node);
    return node;
  };
  for (const sourceFile of project.getSourceFiles().filter(isProjectFile)) {
    for (const declaration of sourceFile.getClasses()) {
      if (isModel(declaration) || coreDecorators(declaration, "Expose").length) add(declaration);
    }
  }
  return [...nodes.values()];
}

/**
 * Whether a file belongs to the application, not to a dependency
 * @param sourceFile - the file
 * @returns true for the application
 */
function isProjectFile(sourceFile: SourceFile): boolean {
  return !sourceFile.isInNodeModules() && !sourceFile.isDeclarationFile();
}

/**
 * What Webda 3 exposed of a model: its own `@Expose`, else the one it inherits, else nothing
 * @param node - the model, its parent already read
 * @returns the exposure, and why its own `@Expose` cannot be translated
 */
function readExposure(node: ModelNode): { exposure: Exposure; reason?: string } {
  if (node.declaration.getStaticProperty("Expose")) {
    return { exposure: "unknown", reason: "static Expose is not read by Webda 4" };
  }
  if (!node.decorators.length) return { exposure: node.parent?.exposure ?? "hidden" };
  const options = node.decorators.length > 1 ? { reason: "it is there twice" } : readExpose(node.decorators[0]);
  return Array.isArray(options) ? { exposure: options } : { exposure: "unknown", ...options };
}

/**
 * Whether the compiler registers a class as a model: exported, not `@WebdaIgnore`, not in a test. Nothing exposes the
 * others
 * @param declaration - the class
 * @returns true when it is registered
 */
function isRegistered(declaration: ClassDeclaration): boolean {
  return (
    declaration.isExported() &&
    !hasTag(declaration, "WebdaIgnore") &&
    !/\.(spec|test)\.[mc]?tsx?$/.test(declaration.getSourceFile().getBaseName())
  );
}

/**
 * Whether Webda 3 exposed something of a model or of one of its subclasses
 * @param node - the model
 * @returns true when hiding it would hide them
 */
function hasExposedChild(node: ModelNode): boolean {
  return node.children.some(
    child => (child.exposure !== "hidden" && isRegistered(child.declaration)) || hasExposedChild(child)
  );
}

/**
 * Decide what to do on a model, its parent already decided
 * @param node - the model
 * @param reason - why its own `@Expose` cannot be translated
 * @param hide - hide the models Webda 3 did not expose
 * @param warn - reports on a class
 */
function decide(node: ModelNode, reason: string | undefined, hide: boolean, warn: Warn): void {
  const { declaration, exposure, decorators } = node;
  const name = classKey(declaration);
  const inherited = node.parent?.restricted ?? [];
  node.restricted = inherited;
  const existing = coreDecorators(declaration, "Restrict");
  if (existing.length) {
    // Already migrated
    const args = existing.flatMap(decorator => decorator.getArguments());
    const names = args.flatMap(arg => (Node.isStringLiteral(arg) ? [arg.getLiteralValue()] : []));
    node.restricted =
      !args.length || inherited === "all" ? "all" : [...(Array.isArray(inherited) ? inherited : []), ...names];
  }
  if (reason) {
    node.restricted = "unknown";
    const options = decorators.map(decorator => decorator.getText().replace(/\s+/g, " ")).join(" ");
    warn(
      declaration,
      `@Expose of ${name} is not migrated, ${reason}. Replace it with @Restrict, naming the operations to keep out` +
        (options ? `: ${options}` : ""),
      decorators[0]
    );
    // Without a decorator to leave in place, nothing would fail the build
    if (!decorators.length && !existing.length) node.plan = { restrict: [UNDECIDED] };
    return;
  }
  if (exposure === "unknown") {
    // Inherited: reported on the parent
    node.restricted = "unknown";
    return;
  }
  if (exposure === "hidden") {
    if (!hide || existing.length || inherited === "all" || !isRegistered(declaration)) return;
    if (!hasExposedChild(node)) {
      node.plan = { restrict: [] };
      node.restricted = "all";
      return;
    }
    node.plan = { restrict: [UNDECIDED] };
    warn(
      declaration,
      `${name} was not exposed but its subclasses are: a @Restrict would hide them too. The one written on it fails the ` +
        `build: remove it, then tag the class @WebdaIgnore if it is never stored nor referenced, or exclude it in the ` +
        `models parameter of the DomainService ("!<namespace>/${name}")`
    );
    return;
  }
  if (!decorators.length) return;
  if (existing.length) {
    warn(declaration, `${name} has both @Expose and @Restrict: remove @Expose`, decorators[0]);
    return;
  }
  const looser =
    inherited === "all" || inherited === "unknown" || inherited.some(operation => !exposure.includes(operation));
  if (looser) {
    node.restricted = "unknown";
    warn(
      declaration,
      `@Expose of ${name} is not migrated, its parent ${classKey(node.parent!.declaration)} is more restricted and ` +
        `@Restrict is inherited. Move the @Restrict of the parent to its other subclasses`,
      decorators[0]
    );
    return;
  }
  node.plan = { remove: true, ...(exposure.length ? { restrict: exposure } : {}) };
  node.restricted = exposure;
}

/**
 * Report the exposed children of a model Webda 3 did not expose: they had no REST route
 * @param nodes - the models
 * @param warn - reports on a class
 */
function reportUnreachableChildren(nodes: ModelNode[], warn: Warn): void {
  for (const { declaration, exposure } of nodes) {
    if (exposure === "hidden") continue;
    for (const property of declaration.getProperties()) {
      const type = property.getTypeNode();
      if (!Node.isTypeReference(type) || type.getTypeName().getText() !== "ModelParent") continue;
      const target = type.getTypeArguments()[0];
      const symbol = Node.isTypeReference(target) ? target.getTypeName().getSymbol() : undefined;
      const parents = (symbol?.getAliasedSymbol() ?? symbol)?.getDeclarations() ?? [];
      if (!nodes.some(node => node.exposure === "hidden" && parents.includes(node.declaration))) continue;
      warn(
        declaration,
        `${classKey(declaration)} is exposed and its parent was not: Webda 3 gave it no REST route, Webda 4 does. Add ` +
          `@Restrict if it must not be reachable`,
        property
      );
    }
  }
}

/**
 * Decide what to do on the classes of the files of a project that were not read yet
 * @param project - the project, these files unchanged by this module
 * @param state - what is known of the project, updated
 */
function analyse(project: Project, state: State): void {
  const files = project.getSourceFiles().filter(isProjectFile);
  const added = files.map(file => file.getFilePath() as string).filter(path => !state.plans.has(path));
  added.forEach(path => state.plans.set(path, new Map()));
  const uses = (name: string) => files.some(file => coreImports(file, name).length > 0);
  const nodes = collectModels(project);
  const keyOf = (node: ModelNode) => `${node.declaration.getSourceFile().getFilePath()}#${classKey(node.declaration)}`;
  const warn: Warn = (declaration, message, node = declaration) => {
    const path = declaration.getSourceFile().getFilePath();
    if (added.includes(path)) useLog("WARN", `${path}:${node.getStartLineNumber()} ${message}`);
  };
  if (!uses("Expose") && !state.hide) {
    if (nodes.length && !uses("Restrict")) {
      useLog(
        "WARN",
        "No @Expose in the project: Webda 4 exposes every model. If this is a Webda 3 application, add @Restrict to " +
          "the models to keep out"
      );
    }
    return;
  }
  // With both, the project is partly migrated: a class without decorator is an exposed one
  state.hide ||= !uses("Restrict");
  const reasons = new Map<ModelNode, string | undefined>();
  for (const node of nodes) {
    const { exposure, reason } = readExposure(node);
    node.exposure = state.exposures.get(keyOf(node)) ?? exposure;
    state.exposures.set(keyOf(node), node.exposure);
    reasons.set(node, reason);
  }
  for (const node of nodes) decide(node, reasons.get(node), state.hide, warn);
  if (state.hide) {
    reportUnreachableChildren(nodes, warn);
    const kept = nodes.some(node => node.decorators.length && !node.plan.remove);
    if (kept && !uses("Restrict") && !nodes.some(node => node.plan.restrict)) {
      // Without any @Restrict left behind, the next run would take the models migrated by this one for hidden ones
      useLog("WARN", "No @Expose is removed until those reported are migrated");
      return;
    }
  } else {
    useLog("WARN", "The project has both @Expose and @Restrict: the models without decorator are left exposed");
  }
  for (const { declaration, plan } of nodes) {
    const path = declaration.getSourceFile().getFilePath();
    if (added.includes(path) && (plan.remove || plan.restrict)) state.plans.get(path)!.set(classKey(declaration), plan);
  }
}

/**
 * The name `@Restrict` has or gets in a file
 * @param sourceFile - the file
 * @returns the imported name, else one that is free
 */
function restrictName(sourceFile: SourceFile): string {
  const [imported] = coreImports(sourceFile, "Restrict");
  if (imported) return localName(imported);
  const taken = sourceFile
    .getDescendantsOfKind(SyntaxKind.Identifier)
    .some(identifier => identifier.getText() === "Restrict" && !identifier.getFirstAncestor(Node.isJSDoc));
  return taken ? "WebdaRestrict" : "Restrict";
}

/**
 * Import `Restrict` and remove the `Expose` imports nothing uses anymore
 * @param sourceFile - the file
 * @param name - the name `@Restrict` is written with, undefined when it is not
 */
function updateImports(sourceFile: SourceFile, name: string | undefined): void {
  let missing = name !== undefined && !coreImports(sourceFile, "Restrict").length;
  const structure = { name: "Restrict", ...(name !== "Restrict" ? { alias: name } : {}) };
  for (const local of coreImports(sourceFile, "Expose").map(localName)) {
    const used = sourceFile
      .getDescendantsOfKind(SyntaxKind.Identifier)
      .some(identifier => identifier.getText() === local && !Node.isImportSpecifier(identifier.getParent()));
    const specifier = coreImports(sourceFile, "Expose").find(named => localName(named) === local);
    if (used || !specifier) continue;
    const declaration = specifier.getImportDeclaration();
    if (missing) {
      specifier.replaceWithText(structure.alias ? `Restrict as ${structure.alias}` : "Restrict");
      missing = false;
    } else if (declaration.getNamedImports().length > 1 || declaration.getDefaultImport()) {
      specifier.remove();
    } else {
      declaration.remove();
    }
  }
  if (!missing) return;
  const existing = sourceFile
    .getImportDeclarations()
    .find(
      declaration =>
        declaration.getModuleSpecifierValue() === "@webda/core" &&
        !declaration.isTypeOnly() &&
        declaration.getNamedImports().length > 0
    );
  if (existing) {
    existing.addNamedImport(structure);
  } else {
    sourceFile.addImportDeclaration({ moduleSpecifier: "@webda/core", namedImports: [structure] });
  }
}

/**
 * Morpher module that replaces the `@Expose` of Webda 3 with the `@Restrict` of Webda 4.
 *
 * Webda 3 exposed the models that had the decorator, Webda 4 exposes every model except what `@Restrict` keeps out.
 * What each class exposed is kept:
 * - `@Expose()` has nothing left to say and is removed;
 * - `@Expose({ restrict: { create: true } })` becomes `@Restrict("create")`;
 * - a model without `@Expose`, its own or inherited, gets `@Restrict`.
 *
 * What cannot be translated is reported and left in place, so the build fails until it is migrated: removing it would
 * expose the operations it kept out.
 *
 * @param sourceFile - The ts-morph SourceFile to transform (modified in place)
 *
 * @example
 * ```typescript
 * // Before morpher:
 * @Expose({ restrict: { update: true } })
 * export class Task extends CoreModel {}
 * export class Secret extends CoreModel {}
 *
 * // After morpher:
 * @Restrict("update", "patch")
 * export class Task extends CoreModel {}
 * @Restrict
 * export class Secret extends CoreModel {}
 * ```
 */
export function migrateExpose(sourceFile: SourceFile): void {
  if (!isProjectFile(sourceFile)) return;
  const project = sourceFile.getProject();
  const path = sourceFile.getFilePath();
  const state: State = projects.get(project) ?? { plans: new Map(), exposures: new Map(), hide: false };
  projects.set(project, state);
  // First file of the project, or one added since
  if (!state.plans.has(path)) analyse(project, state);
  const classes = state.plans.get(path);
  // Applied once: the plan is the one of the file before the change
  state.plans.set(path, new Map());
  if (!classes?.size) return;

  const name = [...classes.values()].some(plan => plan.restrict) ? restrictName(sourceFile) : undefined;
  let text = sourceFile.getFullText();
  for (const declaration of sourceFile.getClasses().reverse()) {
    const plan = classes.get(classKey(declaration));
    if (!plan) continue;
    const restrict =
      plan.restrict &&
      `@${name}${plan.restrict.length ? `(${plan.restrict.map(op => JSON.stringify(op)).join(", ")})` : ""}`;
    const [decorator] = plan.remove ? coreDecorators(declaration, "Expose") : [];
    if (decorator) {
      const [start, end] = [decorator.getStart(), decorator.getEnd()];
      // Without a replacement, the blanks that follow go too, for the JSDoc to stay next to the class
      text = text.slice(0, start) + (restrict ? restrict + text.slice(end) : text.slice(end).trimStart());
    } else {
      const start = declaration.getStart();
      const indent = /[ \t]*$/.exec(text.slice(0, start))![0];
      text = `${text.slice(0, start)}${restrict}\n${indent}${text.slice(start)}`;
    }
  }
  sourceFile.replaceWithText(text);
  updateImports(sourceFile, name);
}
