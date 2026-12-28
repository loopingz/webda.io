import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, posix, win32 } from "node:path";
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
    const manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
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
 * Names a manifest declares in the given sections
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
      if (!names.has(name)) {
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
}

/**
 * Two packages declare the same type
 */
export class ModuleConflictError extends Error {
  /**
   * Build the message naming both packages
   * @param section - section of the type
   * @param type - name of the type
   * @param packages - the two packages declaring it
   * @param application - whether one of them is the application
   * @param folders - their folders, given when it is one package installed in two versions
   */
  constructor(
    readonly section: string,
    readonly type: string,
    readonly packages: [string, string],
    application: boolean,
    folders?: [string, string]
  ) {
    const kind = section === "capabilities" ? "capability" : section.substring(0, section.length - 1);
    super(
      folders
        ? `The ${kind} '${type}' is declared by two versions of the package '${packages[0]}', in '${folders[0]}' and ` +
            `'${folders[1]}': align the versions the application and its modules depend on`
        : `The ${kind} '${type}' is declared by the packages '${packages[0]}' and '${packages[1]}': a package cannot ` +
            "redefine what another package declares. " +
            (application
              ? `To replace it with the definition of the application, add '${type}' to "webda.overrides" in its package.json`
              : "Remove one of them from the dependencies")
    );
    this.name = "ModuleConflictError";
  }
}

/**
 * Merge the module of an application with the modules it declares, each name keeping a single owner
 *
 * - a modda, deployer, model, bean, behavior or flow is declared by one package: a second declaration is refused.
 *   Beans are only read from the application.
 * - a schema is written again by the packages using the type of another one: the copy of the package the others
 *   depend on is kept. Two packages that do not depend on each other cannot declare different schemas of one name.
 * - a capability default follows the opposite order: the package depending on the other one decides, and the
 *   application decides over its dependencies.
 * - the application replaces a definition of a dependency only for the names in `overrides`.
 * @param sources - the module of the application, if any, then its modules
 * @param options - names the application replaces, and whether a source depends on another one
 * @param options.overrides - names the application is allowed to replace
 * @param options.dependsOn - whether the package of the first folder depends on the package of the second one
 * @returns the merged sections, their owners and the overrides applied
 * @throws ModuleConflictError when two packages declare the same name
 */
export function mergeModuleSources(
  sources: ModuleSource[],
  options: { overrides?: string[]; dependsOn?: (from: string, to: string) => boolean } = {}
): MergedModules {
  const allowed = new Set(options.overrides ?? []);
  const module: MergedModules["module"] = {};
  const owners: MergedModules["owners"] = {};
  const overrides: ModuleOverride[] = [];
  const sourceOf: Record<string, Map<string, ModuleSource>> = {};
  // The application depends on each of its modules, none of them depends on it
  const dependsOn = (from: ModuleSource, to: ModuleSource) =>
    !to.application && (from.application || (options.dependsOn?.(from.folder!, to.folder!) ?? false));
  const set = (section: string, name: string, source: ModuleSource) => {
    module[section][name] = source.module[section][name];
    owners[section][name] = source.name;
    sourceOf[section].set(name, source);
  };
  for (const section of [...MODULE_OWNED_SECTIONS, "schemas", "capabilities"]) {
    module[section] = {};
    owners[section] = {};
    sourceOf[section] = new Map();
    for (const source of sources) {
      const entries = source.module?.[section];
      if (!entries || typeof entries !== "object" || (section === "beans" && !source.application)) {
        continue;
      }
      for (const name of Object.keys(entries)) {
        const current = sourceOf[section].get(name);
        if (!current) {
          set(section, name, source);
          continue;
        }
        const application = current.application ? current : source.application ? source : undefined;
        const other = application === current ? source : current;
        if (application && allowed.has(name)) {
          overrides.push({ section, name, from: other.name });
          set(section, name, application);
          continue;
        }
        const shared = section === "schemas" || section === "capabilities";
        if (shared && JSON.stringify(module[section][name]) === JSON.stringify(entries[name])) {
          continue;
        }
        // The copy to keep: of the package the other depends on for a schema, of the depending one for a capability
        const [base, dependent] = dependsOn(source, current) ? [current, source] : [source, current];
        if (!shared || !dependsOn(dependent, base)) {
          throw new ModuleConflictError(
            section,
            name,
            [current.name, source.name],
            !!application,
            !application && current.name === source.name ? [current.folder!, source.folder!] : undefined
          );
        }
        const kept = section === "schemas" ? base : dependent;
        if (kept !== current) {
          set(section, name, kept);
        }
      }
    }
  }
  return { module, owners, overrides };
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
  const index = segments.lastIndexOf("node_modules");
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
