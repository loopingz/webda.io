import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, posix, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseImportDescriptor } from "./esm.js";

/**
 * Name of the file a Webda module ships at the root of its package
 */
export const WEBDA_MODULE_FILE = "webda.module.json";

/**
 * `$schema` of a `webda.module.json` in the current format
 */
export const WEBDA_MODULE_SCHEMA_URL = "https://webda.io/schemas/webda.module.v4.json";

/**
 * Sections of a `package.json` that admit a Webda module at run time, for the application and for every module
 */
export const MODULE_DEPENDENCY_SECTIONS = ["dependencies", "optionalDependencies", "peerDependencies"] as const;

/**
 * A Webda module the application is allowed to load
 */
export interface DeclaredModule {
  /**
   * Package name
   */
  name: string;
  /**
   * Package version
   */
  version: string;
  /**
   * Real folder of the package
   */
  folder: string;
  /**
   * Real path of its `webda.module.json`
   */
  file: string;
  /**
   * Package names from the application to this module, each one declaring the next as a dependency
   */
  via: string[];
  /**
   * `package.json` section of the last declaration of {@link via}
   */
  section: string;
  /**
   * Whether the module is only reached through a `devDependencies` entry of the application
   */
  dev: boolean;
  /**
   * Real folders of the modules this one declares as dependencies
   */
  requires: string[];
}

/**
 * The modules an application declares, see {@link findDeclaredModules}
 */
export interface DeclaredModules {
  /**
   * Package the application folder belongs to
   */
  application: {
    /**
     * Its name, `the application` without a `package.json`
     */
    name: string;
    /**
     * Real folder of its `package.json`, undefined when there is none
     */
    folder?: string;
    /**
     * Types of its dependencies the application replaces: `webda.overrides` of its `package.json`
     */
    overrides: string[];
  };
  /**
   * Admitted modules, the closest to the application first then by name
   */
  modules: DeclaredModule[];
}

/**
 * Options of {@link findDeclaredModules}
 */
export interface DeclaredModulesOptions {
  /**
   * Also admit the `devDependencies` of the application
   *
   * They are installed in a development tree only. The `devDependencies` of a module are never followed.
   */
  dev?: boolean;
}

/**
 * Read a `package.json`
 * @param folder - the package folder
 * @returns its content, undefined when it is missing or not an object
 */
function readManifest(folder: string): Record<string, any> | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8").replace(/^\uFEFF/, ""));
    return manifest && typeof manifest === "object" && !Array.isArray(manifest) ? manifest : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Locate a package the way Node resolves a bare import: `node_modules/<name>` in the folder, then in each parent
 *
 * Not `require.resolve`: it needs the package to export `./package.json` and also searches `NODE_PATH`.
 * @param name - the package name
 * @param from - folder of the package requiring it
 * @returns the real folder of the package, undefined when it is not installed
 */
export function findPackageFolder(name: string, from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) {
      return realpathSync.native(candidate);
    }
    if (dirname(dir) === dir) {
      return undefined;
    }
  }
}

/**
 * Name of a package, with its scope: a single folder of `node_modules`
 */
const PACKAGE_NAME = /^(?:@[^/\\.][^/\\]*\/)?[^/\\.@][^/\\]*$/;

/**
 * Names a manifest declares in the given sections, without the ones that are not a package name (`.`, `../folder`)
 * @param manifest - the `package.json` content
 * @param sections - the sections to read
 * @returns each name with the first section declaring it, sorted by name
 */
function declaredNames(manifest: Record<string, any>, sections: readonly string[]): [string, string][] {
  const names = new Map<string, string>();
  for (const section of sections) {
    const entries = manifest[section];
    if (!entries || typeof entries !== "object") {
      continue;
    }
    for (const name of Object.keys(entries)) {
      if (PACKAGE_NAME.test(name) && !names.has(name)) {
        names.set(name, section);
      }
    }
  }
  return [...names.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
}

/**
 * List the Webda modules an application declares
 *
 * A module is admitted when its package is a dependency declared by the `package.json` of the application
 * (`dependencies`, `optionalDependencies`, `peerDependencies`, and `devDependencies` with `dev`), or by the
 * `package.json` of a module already admitted (never its `devDependencies`). Each declaration is resolved like Node
 * does from the folder of the package declaring it, so hoisted, nested, linked and workspace installs give the same
 * answer. A package that is not a Webda module is not followed: a module behind it has to be declared by the
 * application. A version of a package installed several times is one module.
 *
 * Only `package.json` files are read: no code is imported.
 * @param appPath - folder of the application
 * @param options - whether the development dependencies of the application are admitted
 * @returns the application package and its modules
 */
export function findDeclaredModules(appPath: string, options: DeclaredModulesOptions = {}): DeclaredModules {
  const appFolder = existsSync(appPath) ? realpathSync.native(appPath) : undefined;
  let folder = appFolder;
  let manifest: Record<string, any> | undefined;
  while (folder && !(manifest = readManifest(folder)) && dirname(folder) !== folder) {
    folder = dirname(folder);
  }
  const overrides = manifest?.webda?.overrides;
  const application = {
    name: manifest?.name || "the application",
    folder: manifest ? folder : undefined,
    overrides: Array.isArray(overrides) ? overrides.filter(name => typeof name === "string") : []
  };
  const modules = new Map<string, DeclaredModule>();
  const copies = new Map<string, DeclaredModule>();
  if (!manifest || !appFolder) {
    return { application, modules: [] };
  }
  /** A declaration to resolve: the folder of the package declaring it and the module it is, if any */
  type Pending = { name: string; section: string; from: string; via: string[]; requiredBy?: DeclaredModule };
  const walk = (queue: Pending[], dev: boolean) => {
    while (queue.length) {
      const { name, section, from, via, requiredBy } = queue.shift()!;
      const real = findPackageFolder(name, from);
      if (!real || real === folder || !existsSync(join(real, WEBDA_MODULE_FILE))) {
        continue;
      }
      const description = readManifest(real) ?? {};
      // pnpm installs one version several times when its peer dependencies differ: the first copy found is loaded
      const copy = description.version ? `${name}@${description.version}` : real;
      const known = modules.get(real) ?? copies.get(copy);
      requiredBy?.requires.push(known?.folder ?? real);
      if (known) {
        continue;
      }
      const module: DeclaredModule = {
        name: description.name || name,
        version: description.version || "",
        folder: real,
        file: join(real, WEBDA_MODULE_FILE),
        via: [...via, name],
        section,
        dev,
        requires: []
      };
      modules.set(real, module);
      copies.set(copy, module);
      queue.push(
        ...declaredNames(description, MODULE_DEPENDENCY_SECTIONS).map(([dependency, dependencySection]) => ({
          name: dependency,
          section: dependencySection,
          from: real,
          via: module.via,
          requiredBy: module
        }))
      );
    }
  };
  const first = (sections: readonly string[]) =>
    declaredNames(manifest, sections).map(([name, section]) => ({
      name,
      section,
      from: appFolder,
      via: [application.name]
    }));
  walk(first(MODULE_DEPENDENCY_SECTIONS), false);
  if (options.dev) {
    walk(first(["devDependencies"]), true);
  }
  return { application, modules: [...modules.values()] };
}

/**
 * Whether a module reaches another one through the dependencies the modules declare
 * @param modules - the admitted modules
 * @param from - real folder of the depending module
 * @param to - real folder of the module it may depend on
 * @returns true when `to` is a direct or indirect declared dependency of `from`
 */
export function moduleDependsOn(modules: DeclaredModule[], from: string, to: string): boolean {
  const byFolder = new Map(modules.map(module => [module.folder, module]));
  const seen = new Set<string>();
  const pending = [from];
  while (pending.length) {
    const current = pending.pop()!;
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);
    for (const next of byFolder.get(current)?.requires ?? []) {
      if (next === to) {
        return true;
      }
      pending.push(next);
    }
  }
  return false;
}

/**
 * Sections of a `webda.module.json` where a name belongs to the single package declaring it
 */
export const MODULE_OWNED_SECTIONS = ["moddas", "deployers", "models", "beans", "behaviors", "flows"] as const;

/**
 * A `webda.module.json` to merge with the others of an application
 */
export interface ModuleSource {
  /**
   * Package name, for the messages
   */
  name: string;
  /**
   * Real folder of the package, undefined for the application
   */
  folder?: string;
  /**
   * Package names from the application to it, for the messages
   */
  via?: string[];
  /**
   * Whether it is the module of the application itself
   */
  application?: boolean;
  /**
   * Content of the `webda.module.json`
   */
  module: Record<string, any>;
}

/**
 * A type the application replaces, see {@link mergeModuleSources}
 */
export interface ModuleOverride {
  /**
   * Section of the type
   */
  section: string;
  /**
   * Name of the type
   */
  name: string;
  /**
   * Package whose definition is replaced
   */
  from: string;
}

/**
 * Copies of a schema that are not used, see {@link mergeModuleSources}
 */
export interface IgnoredSchema {
  /**
   * Name of the schema
   */
  name: string;
  /**
   * Packages whose copy is ignored
   */
  from: string[];
  /**
   * Package whose definition of the type is used
   */
  owner: string;
  /**
   * Whether these copies accept the same values as the definition used: they only differ in their annotations
   */
  identical: boolean;
}

/**
 * Result of {@link mergeModuleSources}
 */
export interface MergedModules {
  /**
   * The merged sections
   */
  module: Record<string, Record<string, any>>;
  /**
   * Name of the package each definition comes from, by section then name
   */
  owners: Record<string, Record<string, string>>;
  /**
   * Definitions of a dependency replaced by the application
   */
  overrides: ModuleOverride[];
  /**
   * Copies of a schema that are not used
   */
  ignored: IgnoredSchema[];
}

/**
 * Two packages declare the same type
 */
export class ModuleConflictError extends Error {
  /**
   * Build the error
   * @param section - section of the type
   * @param type - name of the type
   * @param packages - the two packages declaring it
   * @param message - the message, naming both packages
   */
  constructor(
    readonly section: string,
    readonly type: string,
    readonly packages: [string, string],
    message: string
  ) {
    super(message);
    this.name = "ModuleConflictError";
  }
}

/**
 * Order sources so that a result never depends on the order the modules were found in
 * @param a - a source
 * @param b - another source
 * @returns the application first, then by name and folder
 */
function compareSources(a: ModuleSource, b: ModuleSource): number {
  const key = (source: ModuleSource) => `${source.application ? 0 : 1}\0${source.name}\0${source.folder}`;
  return key(a) < key(b) ? -1 : 1;
}

/**
 * Name of one entry of a section, for the messages
 * @param section - the section
 * @returns its singular
 */
function kindOf(section: string): string {
  return section === "capabilities" ? "capability" : section.substring(0, section.length - 1);
}

/**
 * Build the error of two packages declaring the same name
 * @param name - the name
 * @param first - a package with the section where it declares the name, the application if it is one of them
 * @param second - the other package
 * @param type - the type of the second package the name is under, when it is not the name itself
 * @returns the error
 */
function conflictOf(
  name: string,
  first: [ModuleSource, string],
  second: [ModuleSource, string],
  type: string = name
): ModuleConflictError {
  const [[a, section], [b, otherSection]] = [first, second];
  const path = (source: ModuleSource) => source.via?.join(" > ") ?? source.folder!;
  const kind = kindOf(section);
  let message: string;
  if (a.name === b.name && !a.application && !b.application) {
    message =
      `The ${kind} '${name}' is declared by two packages named '${a.name}', reached through '${path(a)}' and ` +
      `'${path(b)}': keep a single version of the package in the application and its modules`;
  } else {
    if (type !== name) {
      message = `The ${kind} '${name}' of the package '${a.name}' is under the ${kindOf(otherSection)} '${type}' of the package '${b.name}'`;
    } else if (section !== otherSection) {
      message = `The name '${name}' is declared by the packages '${a.name}' (${kind}) and '${b.name}' (${kindOf(otherSection)})`;
    } else {
      message = `The ${kind} '${name}' is declared by the packages '${a.name}' and '${b.name}'`;
    }
    message += ": a package cannot redefine what another package declares. ";
    if (a.application) {
      message += `To replace it with the definition of the application, add '${name}' to "webda.overrides" in its package.json`;
    } else if (section === "schemas") {
      message += "Both have a type of this name: rename one of them, or remove one of the packages";
    } else if (section === "capabilities") {
      message += `Choose its service type in "webda.capabilities" in the package.json of the application`;
    } else {
      message += "Remove one of them from the dependencies";
    }
  }
  return new ModuleConflictError(section, name, [a.name, b.name], message);
}

/**
 * Package of the framework: the schemas it writes in its namespace are its own, even without a declared type
 */
const CORE_PACKAGE = "@webda/core";

/**
 * Keywords of a JSON schema that do not change the values it accepts
 */
const ANNOTATIONS = ["description", "title", "examples", "$comment"];

/**
 * Keywords of a JSON schema whose value has names chosen by the author, each with a schema
 */
const NAMED_SCHEMAS = ["properties", "patternProperties", "definitions", "$defs", "dependentSchemas"];

/**
 * Copy a JSON schema without its annotations
 * @param schema - the schema, or the value of one of its keywords
 * @returns the copy
 */
function withoutAnnotations(schema: any): any {
  if (Array.isArray(schema)) {
    return schema.map(withoutAnnotations);
  }
  if (!schema || typeof schema !== "object") {
    return schema;
  }
  return Object.fromEntries(
    Object.entries<any>(schema)
      .filter(([keyword]) => !ANNOTATIONS.includes(keyword))
      .map(([keyword, value]) => {
        if (["const", "enum", "default"].includes(keyword)) {
          return [keyword, value];
        }
        if (NAMED_SCHEMAS.includes(keyword) && value && typeof value === "object") {
          return [
            keyword,
            Object.fromEntries(Object.entries(value).map(([name, item]) => [name, withoutAnnotations(item)]))
          ];
        }
        return [keyword, withoutAnnotations(value)];
      })
  );
}

/**
 * Whether two JSON schemas are the same but for their annotations and the order of their keys
 * @param a - a schema
 * @param b - another schema
 * @returns true when they are
 */
function sameSchema(a: any, b: any): boolean {
  return isDeepStrictEqual(withoutAnnotations(a), withoutAnnotations(b));
}

/**
 * Names a dotted name is under, the longest first: itself, then without its last segments
 * @param name - the name (`Webda/User.login.input`)
 * @returns the names (`Webda/User.login.input`, `Webda/User.login`, `Webda/User`)
 */
function enclosingNames(name: string): string[] {
  const segments = name.split(".");
  return segments.map((_, i) => segments.slice(0, segments.length - i).join("."));
}

/**
 * Merge the module of an application with the modules it declares, each type keeping a single owner
 *
 * The result does not depend on the order of the sources.
 *
 * - the owner of a type is the package declaring it as a modda, deployer, model, bean, behavior or flow. A name has
 *   one owner across all these sections, and what is under it (`Webda/User.login`) belongs to it: a second package
 *   declaring it is refused. Beans are only read from the application. The schemas that `@webda/core` writes in the
 *   `Webda` namespace are owned by it too.
 * - the application replaces a definition of a dependency only for the names in `overrides`: it then owns the name and what
 *   is under it.
 * - a schema counts only when the owner of its type writes it, the other ones are ignored. The schema of an operation
 *   (`Users.login.input`) belongs to the packages declaring a type of this short name (`Webda/Users`).
 * - the schema of a type nobody owns never conflicts: it is the one of the application, or of the package the others
 *   depend on, or of the first package by name.
 * - a capability default is decided by the package depending on the others, and first by the application.
 * @param sources - the module of the application, if any, and its modules
 * @param options - names the application replaces, and whether a source depends on another one
 * @param options.overrides - names the application is allowed to replace
 * @param options.dependsOn - whether the package of the first folder depends on the package of the second one
 * @returns the merged sections, their owners, the overrides applied and the schemas ignored
 * @throws ModuleConflictError when two packages declare the same name
 */
export function mergeModuleSources(
  sources: ModuleSource[],
  options: { overrides?: string[]; dependsOn?: (from: string, to: string) => boolean } = {}
): MergedModules {
  const allowed = new Set(options.overrides ?? []);
  const result: MergedModules = { module: {}, owners: {}, overrides: [], ignored: [] };
  const ordered = [...sources].sort(compareSources);
  const keep = (section: string, name: string, source: ModuleSource) => {
    result.module[section][name] = source.module[section][name];
    result.owners[section][name] = source.name;
  };
  // Sources writing each name of a section, the application first
  const definitionsOf = (section: string): Map<string, ModuleSource[]> => {
    result.module[section] = {};
    result.owners[section] = {};
    const definitions = new Map<string, ModuleSource[]>();
    for (const source of ordered) {
      const entries = source.module?.[section];
      if (!entries || typeof entries !== "object" || (section === "beans" && !source.application)) {
        continue;
      }
      for (const name of Object.keys(entries)) {
        definitions.set(name, [...(definitions.get(name) ?? []), source]);
      }
    }
    return definitions;
  };

  // Every declaration of a type, with the first section where a package has it
  const claims = new Map<string, Map<ModuleSource, string>>();
  const owned = MODULE_OWNED_SECTIONS.map(section => [section, definitionsOf(section)] as const);
  for (const [section, definitions] of owned) {
    for (const [name, writers] of definitions) {
      const claim = claims.get(name) ?? new Map<ModuleSource, string>();
      writers.filter(source => !claim.has(source)).forEach(source => claim.set(source, section));
      claims.set(name, claim);
    }
  }
  const schemas = definitionsOf("schemas");
  const declared = new Set(claims.keys());
  for (const [name, writers] of schemas) {
    const core = writers.find(source => source.name === CORE_PACKAGE);
    // A schema under a declared type follows the owner of the type
    const under = enclosingNames(name).slice(1);
    if (core && name.startsWith("Webda/") && !under.some(type => declared.has(type))) {
      const claim = claims.get(name) ?? new Map<ModuleSource, string>();
      claims.set(name, claim.has(core) ? claim : claim.set(core, "schemas"));
    }
  }
  const application = ordered.find(source => source.application);
  const owners = new Map<string, ModuleSource>();
  const shortOwners = new Map<string, Set<ModuleSource>>();
  for (const [name, claim] of claims) {
    const declarations = [...claim].sort(([a], [b]) => compareSources(a, b));
    const names = enclosingNames(name);
    // The name, or a type it is under, that the application replaces
    const replaced = names.findIndex(type => application && allowed.has(type) && claims.get(type)?.has(application));
    if (declarations.length > 1 && replaced < 0) {
      throw conflictOf(name, declarations[0], declarations[1]);
    }
    for (const type of names.slice(1, replaced < 0 ? undefined : replaced + 1)) {
      const enclosing = claims.get(type);
      const other = enclosing && declarations.find(([source]) => !enclosing.has(source));
      if (other) {
        throw conflictOf(name, other, [...enclosing].sort(([a], [b]) => compareSources(a, b))[0], type);
      }
    }
    const owner = replaced < 0 ? declarations[0][0] : application!;
    owners.set(name, owner);
    if (declared.has(name)) {
      const short = name.substring(name.lastIndexOf("/") + 1);
      shortOwners.set(short, (shortOwners.get(short) ?? new Set()).add(owner));
    }
  }
  for (const [section, definitions] of owned) {
    for (const [name, writers] of definitions) {
      const owner = owners.get(name)!;
      for (const source of writers) {
        if (source === owner) {
          keep(section, name, source);
        } else {
          result.overrides.push({ section, name, from: source.name });
        }
      }
    }
  }

  // The application depends on each of its modules, none of them depends on it
  const dependsOn = (from: ModuleSource, to: ModuleSource) =>
    !to.application && (from.application || (options.dependsOn?.(from.folder!, to.folder!) ?? false));
  // The writers no other one takes precedence over: two that depend on each other are equal
  const deciding = (writers: ModuleSource[], precedes: (a: ModuleSource, b: ModuleSource) => boolean) =>
    writers.filter(source => !writers.some(other => precedes(other, source)));
  const refuseDifferent = (section: string, name: string, [first, ...others]: ModuleSource[]) => {
    const other = others.find(source => !sameSchema(source.module[section][name], first.module[section][name]));
    if (other) {
      throw conflictOf(name, [first, section], [other, section]);
    }
  };

  for (const [name, writers] of schemas) {
    const names = enclosingNames(name);
    if (writers[0].application && names.some(type => allowed.has(type))) {
      keep("schemas", name, writers[0]);
      writers.slice(1).forEach(({ name: from }) => result.overrides.push({ section: "schemas", name, from }));
      continue;
    }
    const type = names.find(candidate => owners.has(candidate));
    const typeOwners = type
      ? [owners.get(type)!]
      : [...(shortOwners.get(names.find(candidate => shortOwners.has(candidate)) ?? "") ?? [])];
    const legitimate = typeOwners.length ? writers.filter(source => typeOwners.includes(source)) : writers;
    // An application declaring the type, or writing the schema of a type nobody owns, decides
    const candidates = legitimate[0]?.application
      ? [legitimate[0]]
      : deciding(legitimate, (a, b) => dependsOn(b, a) && !dependsOn(a, b));
    const kept: ModuleSource | undefined = candidates[0];
    if (kept) {
      if (typeOwners.length) {
        refuseDifferent("schemas", name, candidates);
      }
      keep("schemas", name, kept);
    }
    // Without a schema of its own, the owner has the one of the definition of the type
    const { models, moddas, beans } = (kept ?? typeOwners[0]).module;
    const reference =
      kept?.module.schemas[name] ?? models?.[name]?.Schemas?.Input ?? (moddas?.[name] ?? beans?.[name])?.Schema;
    const ignored = writers.filter(source => source !== kept);
    for (const identical of [false, true]) {
      const from = ignored
        .filter(source => sameSchema(source.module.schemas[name], reference) === identical)
        .map(source => source.name);
      if (from.length) {
        result.ignored.push({ name, from, owner: (kept ?? typeOwners[0]).name, identical });
      }
    }
  }
  for (const [name, writers] of definitionsOf("capabilities")) {
    const candidates = deciding(writers, (a, b) => dependsOn(a, b) && !dependsOn(b, a));
    refuseDifferent("capabilities", name, candidates);
    keep("capabilities", name, candidates[0]);
  }
  return result;
}

/**
 * Sections of a `webda.module.json` whose definitions name the files to import
 */
const MODULE_IMPORT_SECTIONS = ["moddas", "deployers", "models", "beans", "behaviors"] as const;

/**
 * Check a file a `webda.module.json` asks to import
 *
 * It is a path relative to the package and inside it, or `node_modules/<dependency>/<path>` for a file of a
 * dependency the package declares, which is how the compiler writes the classes a package takes from another one.
 *
 * The check reads the path, not the disk: it does not follow the symbolic links of the package.
 * @param descriptor - the `path:export` descriptor
 * @param dependencies - names of the packages the module may import from
 * @returns why the descriptor is refused, undefined when it is accepted
 */
export function checkModuleImport(descriptor: unknown, dependencies: ReadonlySet<string>): string | undefined {
  if (typeof descriptor !== "string" || !descriptor) {
    return "is not a path";
  }
  const { file } = parseImportDescriptor(descriptor);
  if (posix.isAbsolute(file) || win32.isAbsolute(file) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(file)) {
    return "is not relative to the package";
  }
  const segments = file.split(/[\\/]/);
  if (segments.includes("..")) {
    return "leaves the package folder";
  }
  // Some file systems ignore the case
  const index = segments.map(segment => segment.toLowerCase()).lastIndexOf("node_modules");
  if (index < 0) {
    return undefined;
  }
  const scoped = segments[index + 1]?.startsWith("@");
  const name = segments.slice(index + 1, index + (scoped ? 3 : 2)).join("/");
  if (index !== 0 || !dependencies.has(name)) {
    return `is a file of '${name}', which the package does not declare as a dependency`;
  }
  return undefined;
}

/**
 * Names of the packages a module can take files from: its own and the dependencies it declares
 * @param folder - folder of the package, undefined without `package.json`
 * @param application - whether it is the application, whose development dependencies count too
 * @returns the names
 */
export function getImportablePackages(folder: string | undefined, application: boolean = false): Set<string> {
  const manifest = (folder && readManifest(folder)) || {};
  const sections = [...MODULE_DEPENDENCY_SECTIONS, ...(application ? ["devDependencies"] : [])];
  return new Set(declaredNames(manifest, sections).map(([name]) => name)).add(manifest.name);
}

/**
 * Check the content of a `webda.module.json` before it is merged
 * @param module - the parsed file
 * @param dependencies - names of the packages the module may import from, its own included
 * @returns the problems found, empty when the module is valid
 */
export function checkModuleContent(module: unknown, dependencies: ReadonlySet<string>): string[] {
  if (!module || typeof module !== "object" || Array.isArray(module)) {
    return ["is not an object"];
  }
  const problems: string[] = [];
  for (const section of [...MODULE_OWNED_SECTIONS, "schemas", "capabilities"]) {
    const entries = (module as Record<string, any>)[section];
    if (entries === undefined) {
      continue;
    }
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
      problems.push(`'${section}' is not an object`);
      continue;
    }
    for (const [name, definition] of Object.entries<any>(entries)) {
      // Assigned to an object, it would add inherited entries that are not checked here
      if (name === "__proto__") {
        problems.push(`${section} '${name}' is not a valid name`);
        continue;
      }
      if (section === "capabilities") {
        if (typeof definition !== "string") {
          problems.push(`capabilities '${name}' is not a service type`);
        }
        continue;
      }
      if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
        problems.push(`${section} '${name}' is not an object`);
        continue;
      }
      if (!(MODULE_IMPORT_SECTIONS as readonly string[]).includes(section)) {
        continue;
      }
      for (const field of ["Import", "Configuration"]) {
        // Only the Import of a class to load is mandatory
        const optional = field === "Configuration" || section === "behaviors";
        if (optional && (definition[field] === undefined || definition[field] === null || definition[field] === "")) {
          continue;
        }
        const problem = checkModuleImport(definition[field], dependencies);
        if (problem) {
          problems.push(`${section} '${name}': ${field} '${definition[field]}' ${problem}`);
        }
      }
    }
  }
  return problems;
}
