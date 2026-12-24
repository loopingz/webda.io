import { ClassDeclaration, Decorator, ImportSpecifier, Node, Project, SourceFile, SyntaxKind } from "ts-morph";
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
  /** Exposed, but Webda 3 gave it no route: see {@link hasRoute} */
  unreachable?: boolean;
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
  /** Something was reported that a person has to settle */
  incomplete: boolean;
  /** Models exposed without a route in Webda 3, restricted by this module */
  unreachable: number;
};

/**
 * Options of the module
 */
export type ExposeOptions = {
  /**
   * Restrict the models without decorator where the module cannot tell whether they were migrated: a project without
   * any `@Expose` nor `@Restrict`, or with both
   */
  restrictAll?: boolean;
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
 * Whether an import is one of `@webda/core`, or of one of its files
 * @param specifier - the module specifier
 * @returns true for `@webda/core`
 */
function isCore(specifier: string): boolean {
  return specifier === "@webda/core" || specifier.startsWith("@webda/core/");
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
    .filter(declaration => isCore(declaration.getModuleSpecifierValue()))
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
 * Ways to write an export of `@webda/core` in a file
 * @param sourceFile - the file
 * @param name - the exported name
 * @returns the names, qualified by their namespace for `import * as`
 */
function coreNames(sourceFile: SourceFile, name: string): string[] {
  const namespaces = sourceFile
    .getImportDeclarations()
    .filter(declaration => isCore(declaration.getModuleSpecifierValue()))
    .flatMap(declaration => declaration.getNamespaceImport()?.getText() ?? []);
  return [...coreImports(sourceFile, name).map(localName), ...namespaces.map(namespace => `${namespace}.${name}`)];
}

/**
 * Decorators of a class imported from `@webda/core`
 * @param declaration - the class
 * @param name - the exported name of the decorator
 * @returns the decorators
 */
function coreDecorators(declaration: ClassDeclaration, name: string): Decorator[] {
  const names = coreNames(declaration.getSourceFile(), name);
  return declaration.getDecorators().filter(decorator => names.includes(decorator.getFullName()));
}

/**
 * Whether a file uses an export of `@webda/core`
 * @param sourceFile - the file
 * @param name - the exported name
 * @returns true when it is imported, or read from the namespace
 */
function usesCore(sourceFile: SourceFile, name: string): boolean {
  if (coreImports(sourceFile, name).length) return true;
  const names = coreNames(sourceFile, name);
  return (
    names.length > 0 &&
    sourceFile
      .getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)
      .some(expression => names.includes(expression.getText()))
  );
}

/**
 * Report something on a class, at the position of a node (the class by default)
 */
type Report = (declaration: ClassDeclaration, message: string, node?: Node) => void;

/**
 * The two kinds of reports: `unreachable` tells a model that loses what Webda 3 served without a route, `fail` what is
 * left to a person and keeps the run from succeeding
 */
type Reports = { unreachable: Report; fail: Report };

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
 * What a class is: a model, something else, or a class whose base cannot be resolved
 */
type ClassKind = "model" | "other" | "unresolved";

/**
 * The classes a class extends: the ones its `extends` names, those given to a mixin included, and the ones it resolves to
 * @param declaration - the class
 * @returns the names, with their declaration when it is found
 */
function baseClasses(declaration: ClassDeclaration): { name: string; declaration?: ClassDeclaration }[] {
  const heritage = declaration.getExtends()?.getExpression();
  if (!heritage) return [];
  const identifiers = Node.isIdentifier(heritage) ? [heritage] : heritage.getDescendantsOfKind(SyntaxKind.Identifier);
  const classOf = (declarations: Node[] = []) => declarations.find(node => Node.isClassDeclaration(node));
  const named = identifiers.map(identifier => {
    const symbol = identifier.getSymbol();
    const found = classOf((symbol?.getAliasedSymbol() ?? symbol)?.getDeclarations());
    return { name: found?.getName() ?? identifier.getText(), declaration: found };
  });
  // A mixin kept in a variable names no class
  const resolved = declaration
    .getType()
    .getBaseTypes()
    .flatMap(type => (type.isIntersection() ? type.getIntersectionTypes() : [type]))
    .flatMap(type => classOf(type.getSymbol()?.getDeclarations()) ?? [])
    .map(found => ({ name: found.getName() ?? "", declaration: found }));
  return [...named, ...resolved];
}

/**
 * Tell the models apart: tagged `@WebdaModel`, or extending a model of Webda or of the project
 * @param declaration - the class
 * @returns what it is
 */
function classKind(declaration: ClassDeclaration): ClassKind {
  if (hasTag(declaration, "WebdaModel")) return "model";
  const heritage = declaration.getExtends()?.getExpression();
  if (!heritage) return "other";
  const kinds = baseClasses(declaration).map(({ name, declaration: base }): ClassKind => {
    // A class of the project is what it extends, whatever its name
    const own = base && !base.getSourceFile().isDeclarationFile();
    if (!own && (name.endsWith("Model") || FRAMEWORK_MODELS.includes(name))) return "model";
    return base ? classKind(base) : "other";
  });
  if (kinds.includes("model")) return "model";
  return kinds.includes("unresolved") || heritage.getType().isAny() ? "unresolved" : "other";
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
    const parent = baseClasses(declaration)
      .map(candidate => candidate.declaration)
      .find(candidate => candidate && isProjectFile(candidate.getSourceFile()) && classKind(candidate) === "model");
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
      if (classKind(declaration) === "model" || coreDecorators(declaration, "Expose").length) add(declaration);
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
 * @param hide - a model without decorator was not exposed
 * @returns the exposure, and why its own `@Expose` cannot be translated
 */
function readExposure(node: ModelNode, hide: boolean): { exposure: Exposure; reason?: string } {
  const { declaration, decorators, parent } = node;
  if (declaration.getStaticProperty("Expose")) {
    return { exposure: "unknown", reason: "static Expose is not read by Webda 4" };
  }
  if (decorators.length) {
    if (classKind(declaration) === "unresolved") {
      const base = declaration.getExtends()!.getExpression().getText();
      return {
        exposure: "unknown",
        reason: `what it extends (${base}) cannot be resolved: a ModelParent or a restriction it inherits would be missed`
      };
    }
    const options = decorators.length > 1 ? { reason: "it is there twice" } : readExpose(decorators[0]);
    return Array.isArray(options) ? { exposure: options } : { exposure: "unknown", ...options };
  }
  if (declaration.getDecorators().some(decorator => decorator.getName() === "Expose")) {
    return { exposure: "unknown", reason: "it is not imported from @webda/core" };
  }
  // Partly migrated: hidden by a bare @Restrict, or left exposed
  const restrict = coreDecorators(declaration, "Restrict");
  if (restrict.length) return { exposure: restrict.some(decorator => decorator.getArguments().length) ? [] : "hidden" };
  return { exposure: parent?.exposure ?? (hide ? "hidden" : []) };
}

/**
 * Whether a model was a root of the domain by the option of its `@Expose`, or of the one it inherits
 * @param node - the model
 * @returns true or false, undefined when the options cannot be read
 */
function isRoot(node: ModelNode): boolean | undefined {
  const [decorator] = node.decorators;
  if (!decorator) return node.parent ? isRoot(node.parent) : node.exposure === "unknown" ? undefined : false;
  const [options] = decorator.getArguments();
  if (!options) return false;
  if (!Node.isObjectLiteralExpression(options)) return undefined;
  const root = options.getProperties().find(option => propertyName(option) === "root");
  if (root) {
    const value = Node.isPropertyAssignment(root) ? root.getInitializer() : undefined;
    return Node.isTrueLiteral(value) || (Node.isFalseLiteral(value) ? false : undefined);
  }
  return options.getProperties().every(option => propertyName(option) !== undefined) ? false : undefined;
}

/**
 * The `ModelParent` attributes of a model, those of its ancestors included
 * @param declaration - the class
 * @returns the class each one names, undefined when it is not found
 */
function parentRelations(
  declaration: ClassDeclaration
): { attribute: string; name: string; target?: ClassDeclaration }[] {
  const own = declaration.getProperties().flatMap(property => {
    const type = property.getTypeNode();
    if (property.isStatic() || !Node.isTypeReference(type)) return [];
    if (type.getTypeName().getText().split(".").pop() !== "ModelParent") return [];
    const argument = type.getTypeArguments()[0];
    const symbol = Node.isTypeReference(argument) ? argument.getTypeName().getSymbol() : undefined;
    const declarations = (symbol?.getAliasedSymbol() ?? symbol)?.getDeclarations() ?? [];
    return [
      {
        attribute: property.getName(),
        name: argument?.getText() ?? "?",
        target: declarations.find(node => Node.isClassDeclaration(node))
      }
    ];
  });
  const bases = new Set(baseClasses(declaration).flatMap(({ declaration: base }) => base ?? []));
  const inherited = [...bases].flatMap(parentRelations).filter(({ attribute }) => !declaration.getProperty(attribute));
  return [...own, ...inherited];
}

/**
 * The class a model extends, among those the compiler registers
 * @param node - the model
 * @returns the nearest one, undefined when there is none in the project
 */
function registeredParent(node: ModelNode): ModelNode | undefined {
  let parent = node.parent;
  while (parent && !isRegistered(parent.declaration)) parent = parent.parent;
  return parent;
}

/**
 * Whether Webda 3 gave a route to a model: it walked from the roots to the exposed models nested under them, and stopped
 * at the first one that was not exposed. A subclass of a nested model was not listed under the parent it inherits
 * @param node - the model
 * @param nodes - the models of the project
 * @param seen - the models already met, a loop of parents has no root
 * @returns true or false, undefined when it cannot be told
 */
function hasRoute(node: ModelNode, nodes: ModelNode[], seen: ModelNode[] = []): boolean | undefined {
  if (node.exposure === "hidden" || seen.includes(node)) return false;
  const root = isRoot(node);
  if (root) return true;
  if (classKind(node.declaration) === "unresolved") return undefined;
  const relations = parentRelations(node.declaration);
  if (!relations.length) return true;
  const base = registeredParent(node);
  if (base && parentRelations(base.declaration).length) return root === false ? false : undefined;
  const routes = relations.map(({ target }) => {
    if (!target) return undefined;
    const parent = nodes.find(candidate => candidate.declaration === target);
    if (parent) return isRegistered(target) ? hasRoute(parent, nodes, [...seen, node]) : false;
    // The packages of Webda 3 exposed none of their models
    return /\/node_modules\/@webda\//.test(target.getSourceFile().getFilePath()) ? false : undefined;
  });
  if (routes.every(route => route === true)) return true;
  // Without a readable `root`, the model may have been one
  return root === false && routes.every(route => route === false) ? false : undefined;
}

/**
 * Whether the compiler registers a class as a model: exported, not `@WebdaIgnore`, not in a `*.spec.ts`. Nothing exposes
 * the others
 * @param declaration - the class
 * @returns true when it is registered
 */
function isRegistered(declaration: ClassDeclaration): boolean {
  return (
    declaration.isExported() &&
    !hasTag(declaration, "WebdaIgnore") &&
    !declaration.getSourceFile().getBaseName().endsWith(".spec.ts")
  );
}

/**
 * Whether Webda 3 exposed something of a model or of one of its subclasses
 * @param node - the model
 * @returns true when hiding it would hide them
 */
function hasExposedChild(node: ModelNode): boolean {
  return node.children.some(
    child =>
      (child.exposure !== "hidden" && !child.unreachable && isRegistered(child.declaration)) || hasExposedChild(child)
  );
}

/**
 * What a model that Webda 3 exposed without a route loses with a bare `@Restrict`, and how to choose otherwise
 * @param node - the model
 * @returns the message
 */
function describeUnreachable(node: ModelNode): string {
  const { declaration } = node;
  const name = classKey(declaration);
  const base = registeredParent(node);
  const nested = base && parentRelations(base.declaration).length > 0;
  let exposed = base;
  while (exposed?.exposure === "hidden") exposed = registeredParent(exposed);
  const cause = nested
    ? `it extends ${classKey(base.declaration)}, which has a ModelParent`
    : `its parent ${parentRelations(declaration)
        .map(relation => relation.name)
        .join(", ")} had none`;
  const alternative = node.exposure.length
    ? `replace it with @Restrict(${(node.exposure as string[]).map(operation => `"${operation}"`).join(", ")})`
    : "remove the @Restrict";
  return (
    `${name} is exposed, but Webda 3 gave it no REST route as ${cause}: it is restricted, which also removes what Webda 3 ` +
    `did serve for it: its GraphQL get and query fields, mutations and subscriptions (with @webda/graphql), its ` +
    `operations by id` +
    (exposed ? `, and its objects through the operations of ${classKey(exposed.declaration)}` : "") +
    `. If the application uses them, ${alternative}: this also adds REST routes that Webda 3 did not have, protected by ` +
    `canAct only`
  );
}

/**
 * Decide what to do on a model, its parent already decided
 * @param node - the model
 * @param reason - why its own `@Expose` cannot be translated
 * @param hide - hide the models Webda 3 did not expose
 * @param reports - reports on a class
 */
function decide(node: ModelNode, reason: string | undefined, hide: boolean, reports: Reports): void {
  const { fail } = reports;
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
    fail(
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
  if (existing.length && decorators.length) {
    fail(declaration, `${name} has both @Expose and @Restrict: remove @Expose`, decorators[0]);
    return;
  }
  if (exposure === "hidden" || node.unreachable) {
    if (node.unreachable && isRegistered(declaration)) reports.unreachable(declaration, describeUnreachable(node));
    if (decorators.length) node.plan = { remove: true };
    if (existing.length || inherited === "all" || !isRegistered(declaration)) return;
    if (!hide && !node.unreachable) return;
    if (!hasExposedChild(node)) {
      node.plan.restrict = [];
      node.restricted = "all";
      return;
    }
    node.plan.restrict = [UNDECIDED];
    fail(
      declaration,
      `${name} was not reachable but its subclasses are: a @Restrict would hide them too. The one written on it fails ` +
        `the build until you decide. First keep the class out another way: tag it @WebdaIgnore if it is never stored ` +
        `nor referenced, or exclude it in the models parameter of the DomainService ("!<namespace>/${name}"). Only then ` +
        `delete the @Restrict: deleting it without that exposes ${name}`
    );
    return;
  }
  if (!decorators.length) return;
  const looser =
    inherited === "all" || inherited === "unknown" || inherited.some(operation => !exposure.includes(operation));
  if (looser) {
    node.restricted = "unknown";
    fail(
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
 * Whether the types of `@webda/core` are missing: a model could not be told from another class
 * @param files - the files of the project
 * @returns the file of an import that is not resolved, undefined when they are there
 */
function findUnresolvedCore(files: SourceFile[]): SourceFile | undefined {
  const imports = files
    .flatMap(file => file.getImportDeclarations())
    .filter(declaration => isCore(declaration.getModuleSpecifierValue()));
  const main = imports.filter(declaration => declaration.getModuleSpecifierValue() === "@webda/core");
  const missing = imports.filter(declaration => !declaration.getModuleSpecifierSourceFile());
  // A file of the package may be gone from the installed version: its classes are reported one by one
  const unresolved = main.length || missing.length < imports.length ? main.filter(d => missing.includes(d)) : missing;
  return unresolved[0]?.getSourceFile();
}

/**
 * Report the classes that may be models: their base cannot be resolved
 * @param files - the files of the project
 * @param fail - reports on a class
 */
function reportUnresolvedClasses(files: SourceFile[], fail: Report): void {
  for (const declaration of files.flatMap(file => file.getClasses())) {
    if (
      !isRegistered(declaration) ||
      hasTag(declaration, "WebdaModda") ||
      ["Expose", "Restrict"].some(name => coreDecorators(declaration, name).length) ||
      classKind(declaration) !== "unresolved"
    ) {
      continue;
    }
    fail(
      declaration,
      `${classKey(declaration)} extends ${declaration.getExtends()!.getExpression().getText()}, which cannot be resolved: ` +
        `if it is a model, Webda 4 exposes it. Install the types of its base and run the module again, or add @Restrict`
    );
  }
}

/**
 * Whether a model without decorator inherits one, which already says what is exposed of it
 * @param node - the model
 * @returns true when it is itself decorated, or one of its ancestors
 */
function isDecorated(node: ModelNode): boolean {
  return (
    ["Expose", "Restrict"].some(name => coreDecorators(node.declaration, name).length > 0) ||
    node.declaration.getStaticProperty("Expose") !== undefined ||
    (node.parent !== undefined && isDecorated(node.parent))
  );
}

/**
 * Decide what to do on the classes of the files of a project that were not read yet
 * @param project - the project, these files unchanged by this module
 * @param state - what is known of the project, updated
 * @param options - the options of the module
 */
function analyse(project: Project, state: State, options: ExposeOptions): void {
  const files = project.getSourceFiles().filter(isProjectFile);
  const added = files.map(file => file.getFilePath() as string).filter(path => !state.plans.has(path));
  added.forEach(path => state.plans.set(path, new Map()));
  const failProject = (message: string) => {
    state.incomplete = true;
    useLog("ERROR", message);
  };
  const unresolved = findUnresolvedCore(files);
  if (unresolved) {
    failProject(
      `${unresolved.getFilePath()}: the types of @webda/core cannot be resolved, the expose module cannot tell the ` +
        `models from the other classes and changes nothing. Install the dependencies of the project and run it again`
    );
    return;
  }
  const report =
    (level: "WARN" | "ERROR"): Report =>
    (declaration, message, node = declaration) => {
      const path = declaration.getSourceFile().getFilePath();
      if (!added.includes(path)) return;
      state.incomplete ||= level === "ERROR";
      useLog(level, `${path}:${node.getStartLineNumber()} ${message}`);
    };
  const warn = report("WARN");
  const reports: Reports = {
    unreachable: (declaration, message) => {
      if (added.includes(declaration.getSourceFile().getFilePath())) state.unreachable++;
      warn(declaration, message);
    },
    fail: report("ERROR")
  };
  reportUnresolvedClasses(files, reports.fail);

  const nodes = collectModels(project);
  const usesRestrict = files.some(file => usesCore(file, "Restrict"));
  const usesExpose =
    files.some(file => usesCore(file, "Expose")) || nodes.some(node => node.declaration.getStaticProperty("Expose"));
  if (!usesExpose && !state.hide) {
    if (usesRestrict) {
      useLog("INFO", "No @Expose is left in the project: it is already migrated, the expose module changes nothing");
      return;
    }
    if (!nodes.some(node => isRegistered(node.declaration))) return;
    if (!options.restrictAll) {
      failProject(
        "The project has neither @Expose nor @Restrict: Webda 4 exposes all its models, and the expose module cannot tell " +
          "whether Webda 3 did. If the project is not migrated yet, run the module with --restrict-all to restrict them " +
          "all. If they are all meant to be exposed there is nothing to do: leave this module out of the next runs"
      );
      return;
    }
  }
  // With both, the project is partly migrated: a model without decorator may be one that was exposed
  state.hide ||= !usesRestrict || options.restrictAll === true;
  const keyOf = (node: ModelNode) => `${node.declaration.getSourceFile().getFilePath()}#${classKey(node.declaration)}`;
  const reasons = new Map<ModelNode, string | undefined>();
  for (const node of nodes) {
    const { exposure, reason } = readExposure(node, state.hide);
    node.exposure = state.exposures.get(keyOf(node)) ?? exposure;
    state.exposures.set(keyOf(node), node.exposure);
    reasons.set(node, reason);
  }
  for (const node of nodes) {
    if (node.exposure === "hidden" || node.exposure === "unknown") continue;
    // Once migrated, a model without @Expose is what a person or the first run made of it
    if (!node.decorators.length && (!state.hide || coreDecorators(node.declaration, "Restrict").length)) continue;
    const route = hasRoute(node, nodes);
    node.unreachable = route === false;
    if (route === undefined && !reasons.get(node)) {
      reasons.set(node, "it cannot be told whether Webda 3 gave a route to its ModelParent, and so to it");
    }
  }
  for (const node of nodes) decide(node, reasons.get(node), state.hide, reports);
  if (!state.hide) {
    for (const node of nodes.filter(
      node => isRegistered(node.declaration) && !isDecorated(node) && !node.plan.restrict && !reasons.get(node)
    )) {
      reports.fail(
        node.declaration,
        `${classKey(node.declaration)} has neither @Expose nor @Restrict while the project has both: it is left exposed. ` +
          `Add @Restrict if Webda 3 did not expose it, or run the module with --restrict-all to restrict all these models`
      );
    }
  }
  const kept = nodes.some(node => node.decorators.length && !node.plan.remove);
  if (kept && !usesRestrict && !nodes.some(node => node.plan.restrict)) {
    // Without any @Restrict left behind, the next run would take the models migrated by this one for hidden ones
    failProject("No @Expose is removed until those reported are migrated");
    return;
  }
  for (const { declaration, plan } of nodes) {
    const path = declaration.getSourceFile().getFilePath();
    if (added.includes(path) && (plan.remove || plan.restrict)) state.plans.get(path)!.set(classKey(declaration), plan);
  }
}

/**
 * Whether the module left something to settle in a project, that can leave a model exposed or the build failing
 * @param project - the project
 * @returns true when it reported an error
 */
export function isExposeIncomplete(project: Project): boolean {
  return projects.get(project)?.incomplete === true;
}

/**
 * Summary of the models that lose what Webda 3 served without a route, to end the run with: each one was reported among
 * the other messages
 * @param project - the project
 * @returns the message, undefined when there is none
 */
export function summarizeExpose(project: Project): string | undefined {
  const count = projects.get(project)?.unreachable;
  if (!count) return undefined;
  return (
    `${count} exposed model(s) without a REST route in Webda 3 are now restricted: GraphQL, the operations by id and the ` +
    `operations of their parent class no longer serve them. Review each "gave it no REST route" warning above`
  );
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
    if (missing && declaration.getModuleSpecifierValue() === "@webda/core") {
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
 * - a model without `@Expose`, its own or inherited, gets `@Restrict`, and so does one that had no route: nested under a
 *   model without route, or extending a nested model.
 *
 * What cannot be translated is reported and left in place, so the build fails until it is migrated: removing it would
 * expose the operations it kept out. The run is then incomplete, see {@link isExposeIncomplete}.
 *
 * @param sourceFile - The ts-morph SourceFile to transform (modified in place)
 * @param options - The options of the module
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
export function migrateExpose(sourceFile: SourceFile, options: ExposeOptions = {}): void {
  if (!isProjectFile(sourceFile)) return;
  const project = sourceFile.getProject();
  const path = sourceFile.getFilePath();
  const state: State = projects.get(project) ?? {
    plans: new Map(),
    exposures: new Map(),
    hide: false,
    incomplete: false,
    unreachable: 0
  };
  projects.set(project, state);
  // First file of the project, or one added since
  if (!state.plans.has(path)) analyse(project, state, options);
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
