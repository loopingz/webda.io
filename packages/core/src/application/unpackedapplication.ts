import { checkServiceDeclarations, getDeploymentFile, loadDeployment } from "./deployment.js";
import { WorkerOutput } from "@webda/workout";
import { deepmerge } from "deepmerge-ts";
import { mergeConfigurations } from "./configurationmerge.js";
import * as fs from "fs";
import { Application, resolveModuleFile } from "./application.js";
import {
  type BootCacheOptions,
  type BootCacheSnapshot,
  BOOT_CACHE_VERSION,
  collectBootCacheInputs,
  computeBootCacheFingerprint,
  createBootCacheMeta,
  fromBootCachePath,
  loadBootCache,
  removeMachineRegistryKey,
  saveBootCache,
  toBootCachePath
} from "./bootcache.js";
import {
  type CachedModule,
  type Configuration,
  type GitInformation,
  type ProjectInformation,
  SectionEnum,
  type UnpackedConfiguration,
  type WebdaModule
} from "./iconfiguration.js";
import {
  checkModuleContent,
  type DeclaredModules,
  FileUtils,
  findDeclaredModules,
  getImportablePackages,
  type MergedModules,
  mergeModuleSources,
  ModuleConflictError,
  moduleDependsOn,
  type ModuleSource,
  WEBDA_MODULE_FILE,
  WEBDA_MODULE_SCHEMA_URL
} from "@webda/utils";
import * as WebdaError from "../errors/errors.js";
import { getMachineId } from "../core/hooks.js";
import { join, resolve, relative, dirname } from "path";
import { ProcessCache } from "../cache/cache.js";

/**
 * Empty git information
 */
export const EmptyGitInformation: GitInformation = {
  branch: "",
  commit: "",
  short: "",
  tag: "",
  tags: [],
  version: ""
};

/**
 * An unpacked application load dynamically all webda.module.json
 * And load also all the package description
 *
 * The normal Application is designed to load all this information from
 * the cachedModule to avoid any unecessary action within a production environment
 */
export class UnpackedApplication extends Application {
  /**
   * Modules the application declares, once resolved
   */
  protected declaredModules: DeclaredModules;
  /**
   * The webda.module.json merged in the cached modules
   */
  protected moduleFiles: string[];
  /**
   * Active precomputed boot cache snapshot when loaded from `.webda/boot-cache.json`
   */
  protected loadedBootCache?: BootCacheSnapshot;

  /** Create a new UnpackedApplication
   * @param file - file path or partial configuration
   * @param logger - the logger instance
   */
  constructor(file: string | Partial<UnpackedConfiguration>, logger?: WorkerOutput) {
    super(
      typeof file === "string"
        ? file
        : {
            version: 4,
            application: {},
            services: {},
            parameters: {},
            ...file
          },
      logger
    );
    if (typeof file !== "string") {
      this.baseConfiguration = this.completeConfiguration(this.baseConfiguration);
    }
  }

  /**
   * Ensure default configuration after load
   * @returns the result
   */
  async load() {
    await super.load();
    // Ensuring default configuration after loadModule as we do auto-type guess and needs the Modda
    // We only do it in UnpackedApplication as Application should be optimized for startup
    // Application should have a webda.config.json optimized by the builder
    // webda config > webda.config.json
    if (!this.loadedBootCache) {
      this.ensureDefaultConfiguration(this.baseConfiguration);
    }
    return this;
  }

  /**
   * Whether this application booted from a fresh precomputed `.webda/boot-cache.json` snapshot
   * @returns true when loaded from BootCache
   */
  isBootCached(): boolean {
    return this.loadedBootCache !== undefined;
  }

  /**
   * Do not apply the deployment again when it is already baked into the loaded BootCache snapshot: only read it
   * @override
   */
  protected override applyCurrentDeployment(): void {
    if (!this.loadedBootCache) {
      super.applyCurrentDeployment();
      return;
    }
    // Its units and resources are not part of the configuration: the commands of the deployment read them
    if (this.currentDeployment) {
      this.deploymentFile = getDeploymentFile(this.applicationPath, this.currentDeployment);
      this.deployment = loadDeployment(this.applicationPath, this.currentDeployment);
    }
  }

  /**
   * Precompute and persist `.webda/boot-cache.json` for the current application and deployment so subsequent
   * cold boots skip module discovery, merging, and unused-modda imports.
   *
   * @param options - optional extra moddas or custom cache file path
   * @returns the persisted snapshot
   */
  async buildBootCache(options: BootCacheOptions = {}): Promise<BootCacheSnapshot> {
    await this.load();
    const deployment = this.currentDeployment ?? "";
    const configuration: Configuration = JSON.parse(JSON.stringify(this.baseConfiguration));
    // The cache can be built on a machine and loaded on others, in an image for example
    const machineRegistryKey = removeMachineRegistryKey(configuration) !== undefined;
    const meta = createBootCacheMeta(configuration, configuration.cachedModules, options);
    configuration.cachedModules!.bootCache = meta;
    const inputs = collectBootCacheInputs(
      this.applicationPath,
      this.configurationFile,
      configuration,
      this.deploymentFile,
      this.moduleFiles ?? []
    );
    const fingerprint = computeBootCacheFingerprint(this.applicationPath, inputs, deployment)!;
    const snapshot: BootCacheSnapshot = {
      version: BOOT_CACHE_VERSION,
      fingerprint,
      deployment,
      inputs,
      moduleFiles: (this.moduleFiles ?? []).map(file => toBootCachePath(this.applicationPath, file)),
      ...(machineRegistryKey ? { machineRegistryKey } : {}),
      meta,
      configuration
    };
    saveBootCache(this.applicationPath, snapshot, options.cacheFile);
    return snapshot;
  }

  /**
   * Ensure default parameters are set on our application
   * Creating the default services if they do not exist
   *
   * Might want to have only this in unpackaged application as Application should
   * have a perfectly valid configuration
   * @param configuration - the configuration
   */
  ensureDefaultConfiguration(configuration: Configuration) {
    configuration.services ??= {};
    configuration.parameters ??= {};
    configuration.parameters.apiUrl ??= "http://localhost:18080";
    configuration.parameters.metrics ??= {};
    if (configuration.parameters.metrics) {
      configuration.parameters.metrics.labels ??= {};
      configuration.parameters.metrics.config ??= {};
      configuration.parameters.metrics.prefix ??= "";
    }

    configuration.services["Router"] ??= {
      type: "Webda/Router"
    };

    // Registry by default
    configuration.services["Registry"] ??= {
      type: "Webda/MemoryStore",
      persistence: {
        path: ".registry",
        key: getMachineId()
      }
    };

    // CryptoService by default
    configuration.services["CryptoService"] ??= {
      type: "Webda/CryptoService"
    };

    // TokenService by default
    configuration.services["TokenService"] ??= {
      type: "Webda/TokenService"
    };

    // By default use CookieSessionManager
    // TODO Should not be added here as it is only for HTTP
    configuration.services["SessionManager"] ??= {
      type: "Webda/CookieSessionManager"
    };

    // Ensure type is set to default
    for (const serviceName in configuration.services) {
      if (configuration.services[serviceName].type !== undefined) {
        continue;
      }
      if (this.moddas[this.completeNamespace(serviceName)]) {
        configuration.services[serviceName].type = this.completeNamespace(serviceName);
        continue;
      }
      if (!serviceName.includes("/") && this.moddas[`Webda/${serviceName}`]) {
        configuration.services[serviceName].type = `Webda/${serviceName}`;
      }
    }
  }

  /**
   * Load full configuration
   *
   * webda.config.json and complete the cachedModule
   *
   * @param file - the file path
   * @returns the result
   */
  async loadConfiguration(file: string): Promise<void> {
    if (file && !this.baseConfiguration) {
      const cached = loadBootCache(this.applicationPath, this.currentDeployment ?? "");
      if (cached) {
        this.loadedBootCache = cached;
        this.baseConfiguration = cached.configuration;
        this.baseConfiguration.cachedModules!.bootCache = cached.meta;
        this.moduleFiles = cached.moduleFiles.map(moduleFile => fromBootCachePath(this.applicationPath, moduleFile));
        if (cached.machineRegistryKey) {
          this.baseConfiguration.services!.Registry.persistence.key = getMachineId();
        }
        this.log("DEBUG", `Loaded precomputed BootCache (${cached.meta.activeModdas?.length ?? 0} active moddas)`);
        return;
      }
    }
    if (!file && this.baseConfiguration) {
      this.baseConfiguration = this.completeConfiguration(this.baseConfiguration);
    } else if (!fs.existsSync(file)) {
      this.baseConfiguration = this.completeConfiguration({ version: 4, parameters: {} });
    } else {
      this.baseConfiguration = this.completeConfiguration(FileUtils.load(file));
    }
    // If cachedModules is defined we do not recompute
    if (!this.baseConfiguration.cachedModules) {
      this.baseConfiguration.cachedModules = {
        project: this.loadProjectInformation(),
        beans: {},
        deployers: {},
        models: {},
        schemas: {},
        moddas: {}
      };
      this.log("DEBUG", "Merging modules into configuration");
      await this.mergeModules(this.baseConfiguration);
    }
  }

  /**
   * Add Moddas, Models and Deployers definitions
   * It also add the project metadata
   *
   * @param configuration - the configuration
   * @returns the result
   */
  completeConfiguration(configuration: Configuration): Configuration {
    checkServiceDeclarations(configuration.services, this.configurationFile || "the configuration");
    // Only one level of includes is permitted
    const imports = configuration.$import || [];
    const effectiveImports = [];
    for (const importFile of imports) {
      if (!fs.existsSync(this.getPath(importFile))) {
        this.log("WARN", `Cannot import configuration '${importFile}'`);
        continue;
      }
      effectiveImports.push(importFile);
      const includeConfiguration = FileUtils.load(this.getPath(importFile));
      checkServiceDeclarations(includeConfiguration.services, importFile);
      if (includeConfiguration.$import?.length || includeConfiguration.imports?.length) {
        this.log("WARN", `Imported configuration '${importFile}' has nested imports that will be skipped`);
      }
      configuration = mergeConfigurations(includeConfiguration, configuration);
    }
    configuration.$import = effectiveImports;
    // Ensure default values
    return configuration;
  }

  /**
   * Get empty git information
   * @param _name - the name to use
   * @param _version - the version string
   * @returns empty git information
   */
  getGitInformation(_name?: string, _version?: string): GitInformation {
    return {
      branch: "",
      commit: "",
      short: "",
      tag: "",
      tags: [],
      version: ""
    };
  }

  /**
   * Check package.json
   * @returns the result
   */
  loadProjectInformation(): ProjectInformation {
    const info: ProjectInformation = {
      deployment: {
        name: ""
      },
      package: {
        name: "",
        version: ""
      },
      git: EmptyGitInformation,
      webda: {}
    };
    let packageJson = join(this.applicationPath, "package.json");
    if (fs.existsSync(packageJson)) {
      info.package = FileUtils.load(packageJson);
    }
    info.git = this.getGitInformation(info.package?.name, info.package?.version);
    info.webda = info.package.webda || {};
    let parent = join(this.applicationPath, "..");
    do {
      packageJson = join(parent, "package.json");
      if (fs.existsSync(packageJson)) {
        const currentInfo = FileUtils.load(packageJson);
        if (currentInfo.workspaces) {
          this.log("DEBUG", "Application is running within a workspace");
          // Replace any relative path by absolute one
          for (const i in currentInfo.webda) {
            if (typeof currentInfo.webda[i] === "string" && currentInfo.webda[i].startsWith("./")) {
              currentInfo.webda[i] = join(resolve(parent), currentInfo.webda[i].substr(2));
            }
          }
          info.webda = deepmerge(currentInfo.webda || {}, info.webda);
          info.webda.workspaces = {
            packages: currentInfo.workspaces,
            parent: currentInfo,
            path: resolve(parent)
          };
          break;
        }
      }
      parent = resolve(join(parent, ".."));
    } while (parent !== resolve(join(parent, "..")));
    // Check modules

    return info;
  }

  /**
   * Search the node_modules structure for webda.module.json files
   *
   * The modules found are not loaded: the search only tells which installed package declares a type the application
   * uses without declaring the package, see {@link checkConfiguration}.
   *
   * @param path - the path
   * @returns the result
   */
  @ProcessCache()
  static async findModulesFiles<T>(this: T, path: string): Promise<string[]> {
    if (!path.endsWith("node_modules") || !fs.existsSync(path)) {
      return [];
    }
    // Track visited directories (by realpath) to prevent infinite loops
    // caused by pnpm's symlink structure where workspace packages
    // reference each other through nested node_modules
    const visited = new Set<string>();

    const scanNodeModules = async (nmPath: string): Promise<string[]> => {
      const realNmPath = await fs.promises.realpath(nmPath).catch(() => nmPath);
      if (visited.has(realNmPath)) {
        return [];
      }
      visited.add(realNmPath);

      /* v8 ignore start */
      if (!fs.existsSync(nmPath)) {
        return [];
      }
      /* v8 ignore stop */

      const files = new Set<string>();
      const checkFolder = async (filepath: string) => {
        if (fs.existsSync(join(filepath, "webda.module.json"))) {
          files.add(join(filepath, "webda.module.json"));
        }
        if (fs.existsSync(join(filepath, "node_modules"))) {
          (await scanNodeModules(join(filepath, "node_modules"))).forEach(f => files.add(f));
        }
      };
      const recursiveSearch = async (dirpath: string, depth: number = 0) => {
        await Promise.all(
          (await fs.promises.readdir(dirpath, { withFileTypes: true })).map(async file => {
            if (file.name.startsWith(".")) {
              return;
            }
            const filepath = join(dirpath, file.name);
            if (file.isDirectory() && file.name.startsWith("@") && depth === 0) {
              // One recursion
              await recursiveSearch(filepath, depth + 1);
            } else if (file.isDirectory()) {
              await checkFolder(filepath);
            } else if (file.isSymbolicLink()) {
              // We want to follow symbolic links w/o increasing depth
              let realPath;
              try {
                // realpathSync will throw if the symlink is broken
                realPath = await fs.promises.realpath(filepath);
              } catch (err) {
                return;
              }
              await checkFolder(realPath);
            }
          })
        );
      };
      await recursiveSearch(nmPath, 0);
      return [...files];
    };

    // The search runs in parallel: sort so the modules are merged in the same order on every run
    return (await scanNodeModules(path)).sort();
  }

  /**
   * Modules the application declares, see {@link findDeclaredModules}
   *
   * The development dependencies of the application are admitted: they are only installed in a development tree, and
   * a packaged application leaves them out, see {@link getProductionModules}.
   * @returns the application package and its modules
   */
  getDeclaredModules(): DeclaredModules {
    return (this.declaredModules ??= findDeclaredModules(this.applicationPath, { dev: true }));
  }

  /**
   * Real path of the module of the application
   * @returns the path, undefined when the application has no module
   */
  protected getApplicationModuleFile(): string | undefined {
    const file = this.getPath(WEBDA_MODULE_FILE);
    return fs.existsSync(file) ? fs.realpathSync.native(file) : undefined;
  }

  /**
   * List the webda.module.json to load: the one of the application, then the ones of the packages it declares
   *
   * @param _module - the cached module being built
   * @returns the list of results
   */
  async findModules(_module?: CachedModule): Promise<string[]> {
    const files = this.getDeclaredModules()
      .modules.map(module => module.file)
      .filter(file => this.filterModule(file));
    const currentModule = this.getApplicationModuleFile();
    if (currentModule) {
      files.unshift(currentModule);
    }
    this.log("TRACE", "Found modules", files, "for", this.getPath());
    return files;
  }

  /**
   * Refuse some of the declared modules
   * @param _filename - the filename
   * @returns true if the condition is met
   */
  filterModule(_filename: string): boolean {
    return true;
  }

  /**
   * Load a webda.module.json file
   * Resolve the linked file to current application
   *
   * @param moduleFile to load
   * @returns the result
   * @throws CodeError INVALID_MODULE if the module is malformed or names a file outside of its package and of the
   * dependencies it declares
   */
  loadWebdaModule(moduleFile: string): WebdaModule {
    const module = FileUtils.load(moduleFile);
    if (module?.$schema !== WEBDA_MODULE_SCHEMA_URL) {
      this.log("WARN", `Module '${moduleFile}' is not a v4 format, skipping module`);
      return {
        models: {},
        schemas: {},
        beans: {},
        deployers: {},
        moddas: {}
      };
    }
    const application = moduleFile === this.getApplicationModuleFile();
    const problems = checkModuleContent(
      module,
      getImportablePackages(
        application ? this.getDeclaredModules().application.folder : dirname(moduleFile),
        application
      )
    );
    if (problems.length) {
      throw new WebdaError.CodeError("INVALID_MODULE", `Module '${moduleFile}' is refused: ${problems.join("; ")}`);
    }
    Object.values(SectionEnum).forEach(section => {
      // Do not keep Beans from other modules
      if (!application && section === SectionEnum.Beans) {
        delete module[section];
        return;
      }
      for (const key in module[section]) {
        // Relative to the application, the files of a dependency looked up like Node does
        const rebase = (info: string) => relative(this.getPath(), resolveModuleFile(dirname(moduleFile), info));
        module[section][key].Import = rebase(module[section][key].Import);
        if (module[section][key].Configuration) {
          module[section][key].Configuration = rebase(module[section][key].Configuration);
        }
      }
    });
    return module;
  }

  /**
   * Merge all modules into one cached module, their code is imported by {@link load}
   *
   * @param configuration - the configuration
   * @returns the result
   */
  async mergeModules(configuration: Configuration) {
    this.moduleFiles = await this.findModules(configuration.cachedModules!);
    return this.mergeModuleFiles(configuration.cachedModules!, this.moduleFiles);
  }

  /**
   * Merge modules into a cached module: a type has one owner, see {@link mergeModuleSources}
   *
   * @param module - the cached module to complete
   * @param files - the webda.module.json to merge, the one of the application first
   * @returns the cached module
   * @throws CodeError MODULE_CONFLICT if two packages declare the same type
   */
  protected mergeModuleFiles(module: CachedModule, files: string[]): CachedModule {
    const declared = this.getDeclaredModules();
    const byFile = new Map(declared.modules.map(info => [info.file, info]));
    const appModule = this.getApplicationModuleFile();
    const sources: ModuleSource[] = files.map(file => ({
      name: file === appModule ? declared.application.name : (byFile.get(file)?.name ?? file),
      folder: byFile.get(file)?.folder ?? dirname(file),
      via: byFile.get(file)?.via,
      application: file === appModule,
      module: this.loadWebdaModule(file)
    }));
    // The entries of the application have the namespace of the build, the package.json may not tell it
    const namespace = (sources.find(source => source.application)?.module as { namespace?: string })?.namespace;
    if (namespace) {
      module.project.webda = { ...module.project.webda, namespace };
    }
    let merged: MergedModules;
    try {
      merged = mergeModuleSources(sources, {
        overrides: declared.application.overrides,
        dependsOn: (from, to) => moduleDependsOn(declared.modules, from, to)
      });
    } catch (err) {
      /* v8 ignore next 3 -- mergeModuleSources only throws a conflict */
      if (!(err instanceof ModuleConflictError)) {
        throw err;
      }
      throw new WebdaError.CodeError("MODULE_CONFLICT", err.message);
    }
    for (const { section, name, from } of merged.overrides) {
      this.log("INFO", `The application replaces '${name}' (${section}) of the package '${from}'`);
    }
    for (const { name, from, owner, identical } of merged.ignored) {
      this.log(
        identical ? "DEBUG" : "WARN",
        `The schema '${name}' written by '${from.join("', '")}' is ignored: the definition of '${owner}' is used`
      );
    }
    // `behaviors` and `flows` live outside SectionEnum: the classes of the first are not loaded by the application,
    // the second are registered by @webda/workflow
    Object.assign(module, merged.module);
    module.modules = files.flatMap(file => {
      const info = byFile.get(file);
      if (!info) return [];
      const { name, version, via, dev } = info;
      return [{ name, version, via, ...(dev ? { dev } : {}) }];
    });
    this.log("DEBUG", "Merged modules", module);
    return module;
  }

  /**
   * Modules to package with the application: without the ones of its development dependencies, which a production
   * install does not have
   *
   * @override
   * @param services - the services packaged
   * @throws CodeError MODULE_NOT_PACKAGED when a service has a type of a development dependency
   */
  getProductionModules(services: Configuration["services"] = {}): CachedModule {
    const cached = this.baseConfiguration.cachedModules!;
    const development = this.getDeclaredModules().modules.filter(
      info => info.dev && this.moduleFiles?.includes(info.file)
    );
    if (!development.length) {
      return cached;
    }
    const files = new Set(development.map(info => info.file));
    const production = this.mergeModuleFiles(
      { project: cached.project, beans: {}, deployers: {}, models: {}, schemas: {}, moddas: {} },
      this.moduleFiles!.filter(file => !files.has(file))
    );
    const missing = this.getMissingTypes(services, production);
    for (const { name, file, via } of development) {
      const { moddas = {} } = FileUtils.load(file);
      const type = [...missing.keys()].find(candidate => Object.hasOwn(moddas, candidate));
      if (type) {
        throw new WebdaError.CodeError(
          "MODULE_NOT_PACKAGED",
          `Service '${missing.get(type)}' has the type '${type}' of the package '${name}', a development dependency ` +
            `(${via.join(" > ")}) that is not packaged: move "${via[1]}" to the dependencies in the package.json of ` +
            `${via[0]}, or configure the service only in a deployment that is not packaged`
        );
      }
    }
    return production;
  }

  /**
   * Names a short or complete type can stand for
   * @param type - the type
   * @returns the complete names
   */
  protected getTypeCandidates(type: string): string[] {
    return type.includes("/") ? [type] : [this.completeNamespace(type), `Webda/${type}`];
  }

  /**
   * Types of the services that the modules do not have
   * @param services - the configured services
   * @param modules - the modules
   * @returns the complete types with the service using each one
   */
  protected getMissingTypes(services: Configuration["services"], modules: CachedModule): Map<string, string> {
    const missing = new Map<string, string>();
    for (const [service, definition] of Object.entries<any>(services ?? {})) {
      const candidates = this.getTypeCandidates(typeof definition?.type === "string" ? definition.type : service);
      if (!candidates.some(candidate => modules.moddas?.[candidate] || modules.beans?.[candidate])) {
        candidates.forEach(candidate => missing.set(candidate, service));
      }
    }
    return missing;
  }

  /**
   * Check the services and the models of the stores come from the modules of declared dependencies
   *
   * The modules of every installed package used to be loaded: the messages name the dependency to add. A model is
   * only reported, a store can name one that the application registers itself.
   * @override
   * @throws CodeError MODULE_NOT_DECLARED naming the package to declare
   */
  protected async checkConfiguration(): Promise<void> {
    // The modules of a cached configuration were not searched, and a boot cache was checked when it was built
    if (!this.moduleFiles || this.loadedBootCache) {
      return;
    }
    const { services, cachedModules } = this.baseConfiguration;
    const missing = this.getMissingTypes(services, cachedModules!);
    const models = new Map<string, string>();
    for (const [service, definition] of Object.entries<any>(services ?? {})) {
      for (const model of [definition?.models, definition?.model, definition?.additionalModels].flat()) {
        const candidates = typeof model === "string" ? this.getTypeCandidates(model) : [];
        if (!candidates.some(candidate => cachedModules!.models?.[candidate])) {
          candidates.forEach(candidate => models.set(candidate, service));
        }
      }
    }
    if (!missing.size && !models.size) {
      return;
    }
    const { name: application } = this.getDeclaredModules().application;
    for (const [name, module] of await this.findUndeclaredModules()) {
      const reason = (kind: string, type: string) =>
        `the ${kind} '${type}' of the package '${name}', which is installed but is not a dependency ${application} ` +
        `declares: only the modules of declared dependencies are loaded, add "${name}" to the dependencies in the ` +
        `package.json of ${application}`;
      const type = [...missing.keys()].find(candidate => Object.hasOwn(module.moddas ?? {}, candidate));
      if (type) {
        throw new WebdaError.CodeError(
          "MODULE_NOT_DECLARED",
          `Service '${missing.get(type)}' has ${reason("type", type)}`
        );
      }
      for (const [model, service] of models) {
        if (Object.hasOwn(module.models ?? {}, model)) {
          this.log("WARN", `Service '${service}' uses ${reason("model", model)}`);
        }
      }
    }
  }

  /**
   * Read the modules of the installed packages that are not loaded
   * @returns the package names with their webda.module.json
   */
  protected async findUndeclaredModules(): Promise<[string, Record<string, any>][]> {
    const seen = new Set(this.moduleFiles);
    const modules: [string, Record<string, any>][] = [];
    const folders = [fs.realpathSync.native(this.applicationPath)];
    while (dirname(folders[0]) !== folders[0]) {
      folders.unshift(dirname(folders[0]));
    }
    for (const folder of folders.reverse()) {
      for (const file of await UnpackedApplication.findModulesFiles(join(folder, "node_modules"))) {
        const real = fs.realpathSync.native(file);
        if (seen.has(real)) {
          continue;
        }
        seen.add(real);
        try {
          const { name } = FileUtils.load(join(dirname(real), "package.json"));
          const module = FileUtils.load(real);
          if (name) {
            modules.push([name, module]);
          }
        } catch {
          // Not a module that can be declared
        }
      }
    }
    return modules;
  }
}
