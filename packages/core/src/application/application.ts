import { WorkerLogLevel, WorkerOutput, useWorkerOutput } from "@webda/workout";
import type {
  CachedModule,
  Configuration,
  GitInformation,
  LoadedModule,
  PackageDescriptor,
  ProjectInformation,
  Section,
  UnpackedConfiguration,
  WebdaModule,
  WebdaPackageDescriptor
} from "./iconfiguration.js";
import type { Modda } from "../services/iservice.js";
import type { ModelDefinition } from "../models/types.js";
import { setLogContext } from "../loggers/hooks.js";
import { FileUtils, parseImportDescriptor, State, toImportSpecifier } from "@webda/utils";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve, dirname, isAbsolute } from "node:path";
import * as WebdaError from "../errors/errors.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { extractSchemaDefaults, registerParametersDefaults } from "./parameters.js";
import { isModelClass, type Model, type ModelClass, type Storable } from "@webda/models";
import { JSONSchema7 } from "json-schema";
import { InstanceCache } from "../cache/cache.js";
import type { Service } from "../services/service.js";
import { ModelMetadata } from "@webda/compiler";
import {
  applyDeployment,
  checkServiceDeclarations,
  getDeploymentFile,
  loadDeployment,
  type Deployment
} from "./deployment.js";
import type { BehaviorMetadata, ServiceMetadata } from "@webda/compiler";
import { installModelTypes } from "./model-types.js";
import { checkRelations, logDiagnostic } from "./relations-check.js";
import { computeActiveModdas, resolveModdaId } from "./bootcache.js";

/**
 * Define a static member that only belongs to `target`
 *
 * Static members are inherited by subclasses, so a factory installed on a modda would be used
 * by any subclass of it. The accessor returns `value` for `target` and `fallback` for any
 * subclass, and lets a subclass assign its own value.
 * @param target - the class owning the member
 * @param property - the static member name
 * @param value - the value for `target`
 * @param fallback - the value for subclasses of `target`
 */
function defineOwnStatic(target: any, property: string, value: any, fallback: any) {
  Object.defineProperty(target, property, {
    configurable: true,
    enumerable: false,
    /**
     * Perform get
     * @returns the result
     */
    get() {
      return this === target ? value : fallback;
    },
    /**
     * Perform set
     * @param newValue - the new value
     */
    set(newValue: any) {
      Object.defineProperty(this, property, { value: newValue, writable: true, configurable: true, enumerable: true });
    }
  });
}

/**
 * Install `filterParameters` and `createConfiguration` on a modda or bean class
 *
 * `createConfiguration` gives the literal (`default`) and templated (`x-webda-default`) defaults from `schema` to the
 * parameters object before its `load()`: `Parameters.load()` sets the parameters that are not configured to them, so
 * an override only has to compute defaults that depend on external state.
 *
 * Both are bound to `target`: a subclass that is not registered itself would otherwise inherit them and
 * have its own parameters filtered out by the parent schema. Such a subclass gets the parent configuration
 * class and its defaults, without filtering.
 * @param target - the modda or bean class
 * @param configurationClass - the parameters class to instantiate
 * @param schema - the parameters JSON schema, used to filter the parameters and supply defaults
 */
export function installConfigurationFactories(
  target: any,
  configurationClass: new () => ServiceParameters = ServiceParameters,
  schema?: JSONSchema7
) {
  const filterParameters = (params: any = {}) => {
    if (!schema?.properties) {
      return params;
    }
    const filteredParams: any = {};
    for (const field of Object.keys(schema.properties)) {
      if (params[field] !== undefined) {
        filteredParams[field] = params[field];
      }
    }
    return filteredParams;
  };
  const { defaults, templates } = extractSchemaDefaults(schema);
  // The base class is shared by every service without parameters of its own
  if (configurationClass !== ServiceParameters) registerParametersDefaults(configurationClass, schema);
  // A parameters class that does not extend Parameters handles its defaults itself
  const withDefaults = (parameters: ServiceParameters) => parameters.setDefaults?.(defaults, templates) ?? parameters;
  defineOwnStatic(target, "filterParameters", filterParameters, (params: any = {}) => params);
  // What the configuration of the service is checked against: a subclass without schema of its own is not checked
  defineOwnStatic(target, "parametersSchema", schema, undefined);
  defineOwnStatic(
    target,
    "createConfiguration",
    (params: any = {}) => withDefaults(new configurationClass()).load(filterParameters(params)),
    // A subclass has the parameters of its parent, so their defaults too
    (params: any = {}) => withDefaults(new configurationClass()).load(params)
  );
}

/**
 * Path of a file referenced by a webda.module.json
 *
 * The compiler writes a dependency's file as `node_modules/<package>/<path>`, relative to the module folder. The
 * dependency is not always nested in it: pnpm (and Bazel rules_js) install it as a sibling of the package, so it
 * is looked up like Node does, in the `node_modules` of the module folder then of each parent folder.
 *
 * An absolute path is kept: on Windows, the relative path to a dependency on another drive is its absolute path.
 * @param moduleFolder - the folder of the webda.module.json
 * @param info - the `path:export` descriptor
 * @returns the descriptor joined to the folder holding the file (to the module folder when not found)
 */
export function resolveModuleFile(moduleFolder: string, info: string): string {
  if (isAbsolute(info)) {
    return info;
  }
  const target = join(moduleFolder, info);
  if (!/^node_modules[\\/]/.test(info)) {
    return target;
  }
  const { file } = parseImportDescriptor(info);
  let folder = moduleFolder;
  while (!existsSync(join(folder, file)) && !existsSync(join(folder, file + ".js"))) {
    const up = dirname(folder);
    if (up === folder) {
      return target;
    }
    folder = up;
  }
  return join(folder, info);
}

/**
 * Name of the package a file is in
 * @param file - the path of the file
 * @returns the name in the closest `package.json` that has one, undefined when there is none
 */
function packageNameOf(file: string): string | undefined {
  for (let folder = dirname(file), last = ""; folder !== last; last = folder, folder = dirname(folder)) {
    const manifest = join(folder, "package.json");
    const name = existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).name;
    if (name) {
      return name;
    }
  }
  return undefined;
}

/**
 * Application state type definition
 */
export type ApplicationState = "initial" | "loading" | "ready";

// We should not be able to set initial from outside
const ApplicationState: typeof State<Exclude<ApplicationState, "initial">> = State;

/**
 * Map a Webda Application
 *
 * It allows to:
 *  - Analyse imported modules
 *  - Scan code for Modda and generate the webda.config.json
 *  - Compile and Watch
 *  - Migrate from old configuration
 *  - List deployments
 *
 *
 * @category CoreFeatures
 */
export class Application {
  /**
   * Get Application root path
   */
  readonly applicationPath: string;
  /**
   * Base configuration loaded from webda.config.json
   */
  protected baseConfiguration: Configuration;
  /**
   * Current deployment
   *
   * Defaults to the `WEBDA_DEPLOYMENT` environment variable
   */
  protected currentDeployment?: string = process.env.WEBDA_DEPLOYMENT || undefined;
  /**
   * Definition of the current deployment, once loaded
   */
  protected deployment: Deployment;

  /**
   * Contains definitions of current application
   */
  protected appModule: WebdaModule = {
    moddas: {},
    models: {},
    schemas: {}
  };

  /**
   * Deployers type registry
   */
  protected deployers: { [key: string]: any } = {};

  /**
   * Modules built by a former compiler that were already reported
   */
  private readonly formerModules = new Set<string>();

  /**
   * Moddas registry
   */
  protected moddas: { [key: string]: Modda } = {};

  /**
   * Models type registry
   */
  protected models: { [key: string /* LongId */]: ModelDefinition } = {};

  /**
   * Beans registry
   */
  protected beans: { [key: string]: Modda } = {};

  /**
   * The classes imported from the entries of the modules, see {@link isModuleClass}
   */
  protected moduleClasses = new WeakSet<object>();

  /**
   * Behaviors registry
   *
   * Populated by `loadModule` from the top-level `behaviors` map of every
   * loaded `webda.module.json`. Each entry holds the metadata blob emitted by
   * the compiler so downstream consumers (DomainService, REST transport, etc.)
   * can introspect the Behavior's declared actions and shape.
   *
   * The Behavior class itself is NOT loaded at runtime: the per-model
   * `__hydrateBehaviors` method emitted at compile time by
   * `@webda/content-mapper` holds a static import to the class, so the runtime
   * never needs to look it up by identifier.
   */
  protected behaviors: { [key: string]: { metadata: BehaviorMetadata } } = {};

  /**
   * Class Logger
   */
  protected logger: WorkerOutput;

  /**
   * Detect if running as workspace
   */
  protected workspacesPath: string = "";

  /**
   * Configuration file
   */
  readonly configurationFile: string;
  /**
   * Current deployment file
   */
  deploymentFile: string;

  /**
   * Create a new Application
   * @param file - file path or unpacked configuration to load from
   * @param logger - the logger instance
   */
  constructor(file: string | UnpackedConfiguration, logger?: WorkerOutput) {
    // Default to the global output, where the console loggers (CLI, Lambda) are attached
    this.logger = logger || useWorkerOutput();
    setLogContext(this.logger);
    // If configuration is a programmatic object (usually for tests)
    if (typeof file !== "string") {
      this.baseConfiguration = { parameters: {}, ...file };
      // Still want to ensure default configuration
      this.applicationPath = process.cwd();
      return;
    }
    if (!existsSync(file)) {
      throw new WebdaError.CodeError(
        "NO_WEBDA_FOLDER",
        `Not a webda application folder or webda.config.(ya?ml|jsonc?) file: unexisting ${file}`
      );
    }
    // Check if file is a file or folder
    if (lstatSync(file).isDirectory()) {
      file = FileUtils.getConfigurationFile(join(file, "webda.config"));
    }
    this.configurationFile = file;
    this.applicationPath = resolve(dirname(file));
  }

  /**
   * Run the application
   * @returns the result
   */
  async run() {
    return Application._runner(this);
  }

  /**
   * Pluggable runner — set by runner.ts to avoid circular dependency with Core.
   * @internal
   */
  static _runner: (app: Application) => Promise<void>;

  /**
   * Read the configuration and the modules metadata, without importing any code nor applying the deployment
   *
   * Optional: {@link load} does it when needed.
   */
  @InstanceCache()
  async prepare(): Promise<void> {
    await this.loadConfiguration(this.configurationFile);
  }

  /**
   * Import all required modules
   * @returns the result
   */
  @ApplicationState({ start: "loading", end: "ready" })
  @InstanceCache()
  async load(): Promise<this> {
    await this.prepare();
    this.applyCurrentDeployment();
    await this.checkConfiguration();
    for (const { name, version, via, dev } of this.getLoadedModules()) {
      this.log(
        "DEBUG",
        `Module ${name}@${version} loaded through ${via.join(" > ")}${dev ? " (development dependency)" : ""}`
      );
    }
    await this.loadModule(this.baseConfiguration.cachedModules);
    return this;
  }

  /**
   * Modules of the application, with the dependencies that admitted each of them
   *
   * A packaged application lists the modules it was built with.
   * @returns the modules, the closest to the application first
   */
  getLoadedModules(): LoadedModule[] {
    return this.baseConfiguration?.cachedModules?.modules ?? [];
  }

  /**
   * Check the configuration once the deployment is applied, before any code is imported
   *
   * A packaged application was checked when it was built.
   */
  protected async checkConfiguration(): Promise<void> {}

  /**
   * Modules to package with the application: without the ones of its development dependencies
   * @param _services - the services packaged, their types must come from these modules
   * @returns the cached modules
   */
  getProductionModules(_services?: Configuration["services"]): CachedModule | undefined {
    return this.baseConfiguration.cachedModules;
  }

  /**
   * Select the deployment to apply on the configuration
   *
   * Must be called before {@link load}
   *
   * @param name - deployment name, a `deployments/<name>` file of the application
   * @returns this
   */
  setCurrentDeployment(name: string): this {
    this.currentDeployment = name;
    return this;
  }

  /**
   * Get the definition of the current deployment
   *
   * It includes the `units` and `resources` that are not part of the application configuration
   *
   * @returns the deployment or undefined if no deployment is selected
   */
  getDeployment(): Deployment | undefined {
    return this.deployment;
  }

  /**
   * Apply the current deployment parameters and services on the configuration
   *
   * A packaged application already contains its deployment: the file is only required
   * when the deployment differs from the packaged one
   */
  protected applyCurrentDeployment(): void {
    const name = this.currentDeployment;
    if (!name) {
      return;
    }
    const project = this.baseConfiguration.cachedModules?.project;
    const packaged = project?.deployment?.name === name;
    if (packaged && !existsSync(join(this.applicationPath, "deployments"))) {
      return;
    }
    this.deploymentFile = getDeploymentFile(this.applicationPath, name);
    this.deployment = loadDeployment(this.applicationPath, name);
    applyDeployment(this.baseConfiguration, this.deployment);
    if (project) {
      project.deployment = { ...project.deployment, name };
    }
  }

  /**
   * Allow subclass to implement migration
   *
   * @param file - the file path
   * @returns the result
   */
  async loadConfiguration(file: string): Promise<void> {
    // Check if file is a file or folder
    if (file && !existsSync(file)) {
      throw new WebdaError.CodeError(
        "NO_WEBDA_FOLDER",
        `Not a webda application folder or webda.config.jsonc or webda.config.json file: ${file}`
      );
    }
    try {
      this.baseConfiguration ??= file ? FileUtils.load(file) : {};
      if (this.baseConfiguration.version !== 4) {
        this.log("ERROR", "Your configuration file should use version 4, see https://docs.webda.io/");
      }
    } catch (err: any) {
      // The message of a JSON error quotes the file, which can hold secrets
      const reason = err.message.startsWith("Invalid YAML") ? ` (${err.message})` : "";
      throw new WebdaError.CodeError("INVALID_WEBDA_CONFIG", `Cannot parse JSON of: ${file}${reason}`);
    }
    checkServiceDeclarations(this.baseConfiguration.services, file || "the configuration");
  }

  /**
   * Get a schema from a type
   *
   * Schema should be precomputed in the default app
   * @param type - the type to look up
   * @returns the result
   */
  getSchema(type: string): JSONSchema7 | undefined {
    // "?" suffix means optional input — return the same schema without required fields
    if (type.endsWith("?")) {
      const base = this.getSchema(type.slice(0, -1));
      if (!base) return undefined;
      const copy = { ...base };
      delete copy.required;
      return copy;
    }
    const cm = this.baseConfiguration.cachedModules!;
    return (
      cm.schemas![type] || cm.models?.[type]?.Schemas?.Input || cm.moddas?.[type]?.Schema || cm.beans?.[type]?.Schema
    );
  }

  /**
   * Get schemas
   * @returns the result
   */
  getSchemas(): { [key: string]: JSONSchema7 } {
    return this.baseConfiguration.cachedModules!.schemas!;
  }

  /**
   * Check if application has cached modules
   *
   * When deployed the application contains cachedModules in the `webda.config.json`
   * It allows to avoid the search for `webda.module.json` inside node_modules and
   * take the schema from the cached modules also
   * @returns true if the condition is met
   */
  isCached(): boolean {
    return true;
  }

  /**
   * Retrieve specific webda conf from package.json
   *
   * In case of workspaces the object is combined
   * @returns the result
   */
  getPackageWebda(): WebdaPackageDescriptor {
    return (
      this.baseConfiguration?.cachedModules?.project?.webda || {
        namespace: "Webda"
      }
    );
  }
  /**
   * Retrieve content of package.json
   * @returns the result
   */
  getPackageDescription(): PackageDescriptor {
    return this.baseConfiguration.cachedModules?.project?.package || {};
  }

  /**
   * Log information
   *
   * @param level to log for
   * @param args anything to display same as console.log
   */
  log(level: WorkerLogLevel, ...args: any[]) {
    this.logger?.log(level, ...args);
  }

  /**
   * Get current logger
   * @returns the result
   */
  getWorkerOutput() {
    return this.logger;
  }

  /**
   * Return the current app path
   *
   * @param subpath to append to
   * @returns the result string
   */
  getPath(subpath?: string): string {
    if (subpath && subpath !== "") {
      if (isAbsolute(subpath)) {
        return subpath;
      }
      return join(this.applicationPath, subpath);
    }
    return this.applicationPath;
  }

  /**
   * Add a new service
   *
   * @param name - the name to use
   * @param service - the service instance
   * @returns this for chaining
   */
  addModda(name: string, service: Modda): this {
    this.log("TRACE", "Registering service", name);
    this.moddas[name] = service;
    return this;
  }

  /**
   * Check whether it has Webda object
   * @param section - the section name
   * @param name - the name to use
   * @param caseSensitive - whether matching is case sensitive
   * @returns true if the condition is met
   */
  hasWebdaObject(section: Section, name: string): boolean {
    return this[section][this.resolveWebdaObjectName(section, name)] !== undefined;
  }

  /**
   * Resolve the registry key of a Webda object
   *
   * A name without namespace is completed with the application namespace,
   * then with the `Webda` namespace if the application does not define it:
   * `Hawk` resolves to `MyApp/Hawk` when it exists, `Webda/Hawk` otherwise.
   *
   * Every lookup of a type (service creation, module metadata) goes through
   * this method so a short type always designates the same object.
   * @param section - the section name
   * @param name - the name to resolve
   * @returns the key in the section registry, which may not exist
   */
  resolveWebdaObjectName(section: Section, name: string): string {
    const objectName = this.completeNamespace(name);
    this.log("TRACE", `Search for ${section} ${objectName}`);
    if (!this[section][objectName] && !name.includes("/")) {
      return `Webda/${name}`;
    }
    return objectName;
  }

  /**
   * Get the module metadata (capabilities, schema, ...) of a service type
   *
   * The type is resolved as {@link getModda} does, so a service declared with a
   * short type (`Hawk`) gets the metadata of the class it is created from (`Webda/Hawk`).
   * @param type - the service type, short or namespaced
   * @returns the metadata from the moddas or beans section, undefined if unknown
   */
  getModdaMetadata(type: string): ServiceMetadata | undefined {
    if (!type) {
      return undefined;
    }
    const modules = this.getModules();
    for (const section of ["moddas", "beans"] as const) {
      const metadata = modules?.[section]?.[this.resolveWebdaObjectName(section, type)];
      if (metadata) {
        return metadata;
      }
    }
    return undefined;
  }

  /**
   * Return true if `model` is the one that wins when consumers look up the
   * short name in the current namespace. Used by transports (REST, GraphQL,
   * gRPC) so only one model gets exposed at a given URL / type when the app
   * overrides a framework-provided class — e.g. WebdaSample/User shadowing
   * Webda/User at `/users`.
   *
   * A model is "final" when either:
   *  - it is the one resolved by `completeNamespace(shortName)`, or
   *  - no other model exists with the same short name in the current namespace.
   * @param model - the fully-qualified model identifier (e.g. "Webda/User")
   * @returns true when `model` should be treated as the canonical version
   */
  isFinalModel(model: string): boolean {
    if (!this.models[model]) {
      return false;
    }
    const name = model.split("/").pop();
    const resolved = this.completeNamespace(name);
    // Only a model that the current namespace resolves to is exposed. If the
    // app defines its own version (e.g. WebdaSample/User shadowing Webda/User)
    // just that one wins; otherwise the framework-provided model stays internal.
    return resolved === model;
  }

  /**
   * Get the model of the application that has the short name of another one, and hides it from the transports
   * @param model - the fully-qualified model identifier (e.g. "Webda/User")
   * @returns its identifier (e.g. "WebdaSample/User"), undefined when no other model has the name
   */
  getReplacingModel(model: string): string | undefined {
    const resolved = this.completeNamespace(model.split("/").pop());
    return resolved !== model && this.models[resolved] ? resolved : undefined;
  }

  /**
   * Get the Webda object
   * @param section - the section name
   * @param name - the name to use
   * @returns the result
   */
  getWebdaObject(section: Section, name: string) {
    const objectName = this.resolveWebdaObjectName(section, name);
    if (!this[section][objectName]) {
      if (Object.keys(this[section]).includes(objectName)) {
        throw Error(`Null ${section.substring(0, section.length - 1)} ${objectName}`);
      }
      throw Error(
        `Undefined ${section.substring(0, section.length - 1)} ${objectName} (${Object.keys(this[section]).join(", ")})`
      );
    }
    return this[section][objectName];
  }

  /**
   * Get a service based on name
   *
   * @param name - the name to use
   * @returns the result
   */
  getModda(name: string): Modda {
    try {
      return this.getWebdaObject("moddas", name);
    } catch (err) {
      // Beans can be configured as regular services
      try {
        return this.getWebdaObject("beans", name);
      } catch {
        throw err;
      }
    }
  }

  /**
   * Return all services of the application
   * @returns the result
   */
  getModdas(): { [key: string]: Modda } {
    return this.moddas;
  }

  /**
   * Retrieve the model implementation
   *
   * @param name model to retrieve
   * @returns the result
   */
  getModel<T extends Model = Model>(name: string): ModelDefinition<T> {
    return this.getWebdaObject("models", name);
  }

  /**
   * Get all models definitions
   * @returns the result
   */
  getModels(): {
    [key: string]: ModelDefinition<any>;
  } {
    return this.models;
  }

  /**
   * Return the metadata blob (Identifier, Actions, etc.) for a Behavior
   * loaded from `webda.module.json`.
   *
   * @param identifier - fully qualified Behavior id (e.g. `Webda/MFA`)
   * @returns the metadata, or undefined if no Behavior with that id is registered
   */
  getBehaviorMetadata(identifier: string): BehaviorMetadata | undefined {
    return this.behaviors[identifier]?.metadata;
  }

  /**
   * Return all loaded Behaviors keyed by identifier.
   *
   * Each entry exposes the original metadata blob emitted by the compiler.
   * @returns the result
   */
  getBehaviors(): { [key: string]: { metadata: BehaviorMetadata } } {
    return this.behaviors;
  }

  /**
   * Return the model name for a object
   * @param object - the target object
   * @returns the result
   */
  getModelFromInstance(object: Storable): string | undefined {
    return Object.keys(this.models).find(k => this.models[k] === object.constructor);
  }

  /**
   * Return the model name for a object
   * @param object - the target object
   * @param model - the model to use
   * @returns the result
   */
  getModelFromConstructor(model: ModelClass): string | undefined {
    return Object.keys(this.models).find(k => (this.models[k] as unknown) === model);
  }

  /**
   * Get the model name from a model or a constructor
   *
   * @param model - the model to use
   * @paramn full if true always include the namespace, default is false e.g Webda/
   * @returns longId for a model
   */
  getModelId(model: ModelClass | Storable): string | undefined {
    if (isModelClass(model)) {
      return this.getModelFromConstructor(model as ModelClass);
    }
    return this.getModelFromInstance(model as Storable);
  }

  /**
   * Return all deployers
   * @returns the result
   */
  getDeployers(): { [key: string]: Modda } {
    return this.deployers;
  }

  /**
   * Add a new model
   * The stored type resolver is rebuilt.
   *
   * @param name - the name to use
   * @param model - the model to use
   * @param dynamic class is dynamic so recompute the hierarchy
   * @param metadata - the model metadata
   * @returns this for chaining
   */
  addModel(
    name: string,
    model: any,
    metadata: ModelMetadata = {
      Identifier: name,
      Ancestors: [],
      Subclasses: [],
      Relations: {},
      PrimaryKey: ["id"],
      Events: [],
      Schemas: {},
      Actions: {},
      Import: "",
      Plural: name + "s",
      Reflection: {}
    }
  ): this {
    name = this.completeNamespace(name);
    this.log("TRACE", "Registering model", name);
    if (!model) {
      this.log("ERROR", "Model is undefined", name);
      return this;
    }
    this.models[name] = model;
    if (metadata) {
      model.Metadata = Object.freeze({ Aliases: [], ...metadata });
    }
    // Stored types resolve against the new model map
    installModelTypes(this);
    return this;
  }

  /* SERIALIZATION */
  /**
   * Deserialize operation
   * @param this - the constructor
   * @param json - the JSON data
   * @returns the result
   */
  static deserialize<T extends Application>(this: new (...args: any[]) => T, json: any): T {
    const instance = new this();
    instance.baseConfiguration = json.baseConfiguration;
    instance.currentDeployment = json.currentDeployment;
    instance.appModule = json.appModule;
    return instance;
  }

  /**
   * Serialize the application state to a plain object
   * @returns the result
   */
  toJSON() {
    return {
      baseConfiguration: this.baseConfiguration,
      currentDeployment: this.currentDeployment,
      appModule: this.appModule
    };
  }

  /**
   * Return webda current version
   *
   * @returns package version
   * @since 0.4.0
   */
  getWebdaVersion(): string {
    return JSON.parse(readFileSync(__dirname + "/../../package.json").toString()).version;
  }

  /**
   * Retrieve Git Repository information
   *
   * {@link GitInformation} for more details on how the information is gathered
   * @param _packageName - the package name
   * @param _version - the version string
   * @returns the git information
   */
  getGitInformation(_packageName?: string, _version?: string): GitInformation | undefined {
    return this.baseConfiguration?.cachedModules?.project?.git;
  }

  /**
   * Retrieve the project information
   * @returns the result
   */
  getProjectInfo(): ProjectInformation | undefined {
    return this.baseConfiguration?.cachedModules?.project;
  }

  /**
   * Get current deployment name
   * @returns the result string
   */
  getCurrentDeployment(): string | undefined {
    return this.baseConfiguration?.cachedModules?.project?.deployment?.name ?? this.currentDeployment;
  }

  /**
   * Return all application modules merged as one
   *
   * Used when deployed
   * @returns the result
   */
  getModules(): CachedModule {
    return this.baseConfiguration.cachedModules!;
  }

  /**
   * Get application configuration
   * @param _deployment - the deployment name
   * @returns the result
   */
  getConfiguration(_deployment?: string): Configuration {
    return this.baseConfiguration;
  }

  /**
   * Return current Configuration of the Application
   *
   * Same as calling
   *
   * ```js
   * getConfiguration(this.currentDeployment);
   * ```
   * @returns the result
   */
  getCurrentConfiguration(): Configuration {
    return this.getConfiguration();
  }

  /**
   * Import a file
   *
   * If the `default` is set take this or use old format
   *
   * @param info - the information object
   * @param withExport - whether to include exports
   * @returns the result
   */
  protected async importFile(info: string, withExport: boolean = true): Promise<any> {
    if (info.startsWith(".")) {
      info = this.getPath(info);
    }
    try {
      this.log("TRACE", "Load file", info);
      // eslint-disable-next-line prefer-const
      let { file: importFilename, exportName: importName } = parseImportDescriptor(info);
      if (!importFilename.endsWith(".js") && !importFilename.endsWith(".ts")) {
        importFilename += ".js";
      }
      const importedFile = await import(toImportSpecifier(importFilename));
      if (!withExport) {
        return;
      }
      const importObject = importedFile[importName];
      if (!importObject) {
        this.log("WARN", `Module ${importFilename} does not have export named ${importName}`);
      }
      return importObject;
    } catch (err: any) {
      this.log("ERROR", "Cannot resolve require", info, err.message);
    }
  }

  /**
   * Load local module
   */
  async loadLocalModule() {
    const moduleFile = join(process.cwd(), "webda.module.json");
    if (existsSync(moduleFile)) {
      await this.loadModule(FileUtils.load(moduleFile), process.cwd());
    }
  }

  /**
   * Get implementations of a class
   * @param object - the target object
   * @returns the result
   */
  getImplementations<T extends Service>(object: T): { [key: string]: Modda<T> } {
    const res: any = {};
    for (const key in this.moddas) {
      if (this.moddas[key] && object instanceof this.moddas[key]) {
        res[key] = this.moddas[key];
      }
    }
    return res;
  }

  /**
   * Path of a file referenced by a module, see {@link resolveModuleFile}
   * @param parent - the module folder
   * @param info - the `path:export` descriptor of the module
   * @returns the descriptor with the path resolved
   */
  protected getModuleFilePath(parent: string, info: string): string {
    return resolveModuleFile(parent, info);
  }

  /**
   * Import a single modda, model, or bean entry and install parameter factories when applicable
   * @param section - section name
   * @param key - canonical object id
   * @param entry - module descriptor entry
   * @param entry.Import - module import descriptor
   * @param entry.Configuration - optional configuration parameters import descriptor
   * @param entry.Schema - optional JSON schema for configuration parameters
   * @param parent - module root directory
   */
  protected async loadSectionEntry(
    section: Section,
    key: string,
    entry: { Import: string; Configuration?: string; Schema?: JSONSchema7 },
    parent: string
  ): Promise<void> {
    const importPath = this.getModuleFilePath(parent, entry.Import);
    // One added before the module is loaded (a test class) is kept
    if (!this[section][key]) {
      this[section][key] = await this.importFile(importPath);
      if (!this[section][key]) {
        this.log("ERROR", `Cannot load ${section.substring(0, section.length - 1)} ${key} from ${importPath}`);
        return;
      }
      this.moduleClasses.add(this[section][key]);
    }
    if (section === "beans" || section === "moddas") {
      // Load the parameters automatically
      const configurationPath = entry.Configuration ? this.getModuleFilePath(parent, entry.Configuration) : undefined;
      const configurationClass = configurationPath ? await this.importFile(configurationPath) : ServiceParameters;
      if (!configurationClass) {
        this.log(
          "ERROR",
          `Cannot load configuration for ${section.substring(0, section.length - 1)} ${key} from ${configurationPath}`
        );
        // Without its parameters, the service would run with none of their defaults nor their checks
        delete this[section][key];
        return;
      }
      installConfigurationFactories(this[section][key], configurationClass, entry.Schema);
    }
  }

  /**
   * Tell whether a class is the one a module entry imports: the one the compiler read, whatever name it is exported
   * under (`default`, an alias)
   * @param clazz - a service or model class
   * @returns false for a class given to the application without its module, a test class for example
   */
  isModuleClass(clazz: unknown): boolean {
    return typeof clazz === "function" && this.moduleClasses.has(clazz);
  }

  /**
   * Lazily import a modda that was skipped by {@link BootCacheMeta.activeModdas} at cold boot
   * @param name - short or canonical modda name
   * @returns the loaded modda constructor, or undefined if unknown
   */
  async ensureModda(name: string): Promise<Modda | undefined> {
    const canonical = this.resolveWebdaObjectName("moddas", name);
    if (this.moddas[canonical]) {
      return this.moddas[canonical];
    }
    const moddas = this.baseConfiguration.cachedModules?.moddas;
    const target = moddas ? resolveModdaId(name, this.getNamespace(), moddas) : undefined;
    if (!target) {
      return undefined;
    }
    await this.loadSectionEntry("moddas", target, moddas![target], this.applicationPath);
    return this.moddas[target];
  }

  /**
   * Import the moddas the configuration names now and a boot cache skipped: for what adds services to the
   * configuration once the application is loaded, as the command line does for the service of a command
   */
  async ensureConfiguredModdas(): Promise<void> {
    const modules = this.baseConfiguration.cachedModules;
    if (!modules?.bootCache?.activeModdas) {
      return;
    }
    await Promise.all(computeActiveModdas(this.baseConfiguration, modules).map(type => this.ensureModda(type)));
  }

  /**
   * Load the module,
   *
   * @protected
   * @ignore Useless for documentation
   */
  async loadModule(module?: WebdaModule, parent: string = this.applicationPath) {
    if (!module) {
      return;
    }
    const info: Omit<CachedModule, "project"> = module;
    const bootCache = info.bootCache;
    // The configuration can name more types than when the list was computed (a packager adds its server, the file
    // is edited): what it uses now is loaded whatever the list says
    const activeModdas = bootCache?.activeModdas
      ? new Set([
          ...bootCache.activeModdas,
          ...computeActiveModdas(this.baseConfiguration, {
            ...this.baseConfiguration.cachedModules,
            ...info
          } as CachedModule)
        ])
      : undefined;
    const sectionLoader = async (section: Section, parallel: boolean) => {
      const keys: string[] = [];
      const entries = info[section];
      for (const key in entries) {
        if (section === "moddas" && activeModdas && !activeModdas.has(key)) {
          continue;
        }
        keys.push(key);
      }
      if (parallel) {
        await Promise.all(keys.map(key => this.loadSectionEntry(section, key, entries![key], parent)));
      } else {
        for (const key of keys) {
          await this.loadSectionEntry(section, key, entries![key], parent);
        }
      }
    };
    // The ones of `ignoreBeans` too: a service of the configuration can have their type
    if (this.baseConfiguration?.cachedModules) {
      this.baseConfiguration.cachedModules.beans ??= {};
      for (const key in info.beans) {
        this.baseConfiguration.cachedModules.beans[key] = info.beans[key];
      }
    }
    // Behaviors are registered by metadata only — the runtime never imports
    // the Behavior class. The per-model `__hydrateBehaviors(rawData)` method
    // emitted at compile time by `@webda/content-mapper` holds the static
    // imports needed to coerce raw values into Behavior instances, so the
    // application registry just needs to retain the metadata blob (action
    // shapes, identifier, etc.) for `DomainService` operation registration
    // and the REST transport routing.
    if (info.behaviors) {
      for (const id in info.behaviors) {
        this.behaviors[id] ??= { metadata: info.behaviors[id] };
      }
    }

    // Load models sequentially first so services/moddas that statically import models never race on ESM evaluation
    await sectionLoader("models", false);
    await Promise.all([sectionLoader("moddas", true), sectionLoader("beans", true)]);
    // Set metadata on models - need to be done after all models are loaded
    this.setModelMetadata(info.models);
    if (!bootCache?.formerModulesChecked) {
      this.warnFormerModules(info.models, parent);
    }
    if (!bootCache?.relationsValidated) {
      this.checkRelations();
    }
  }

  /**
   * Warn about the modules built by a former compiler, once each
   *
   * It did not see the `@serverOnly` attributes of the classes of another package: the packages may be up to date while
   * the module of the application still lets them out. The marker of the output schema tells which compiler wrote it.
   * @param models - the models of the module, or of all of them once merged
   * @param parent - the module folder
   */
  protected warnFormerModules(models: WebdaModule["models"], parent: string) {
    for (const [id, { Import, Schemas }] of Object.entries(models ?? {})) {
      if (!(Schemas?.Output as any)?.$webda?.startsWith("toDto$")) {
        continue;
      }
      // Without package.json (a bundle), the namespace of the module
      const name = packageNameOf(resolve(this.getModuleFilePath(parent, Import))) ?? id.split("/")[0];
      if (this.formerModules.has(name)) {
        continue;
      }
      this.formerModules.add(name);
      this.log(
        "WARN",
        `Module '${name}' was built by a former version of the Webda compiler: @serverOnly attributes that its models ` +
          "hold from another package may be sent to clients, and clients cannot filter its models. " +
          "Upgrade this module if it is a dependency, then rebuild the application"
      );
    }
  }

  /**
   * Set object Metadata
   * Need to be done after all models are loaded to resolve Ancestors and Subclasses
   * @param info - the information object
   */
  protected setModelMetadata(info: { [key: string]: ModelMetadata }) {
    // Might want to move this to specific methods
    for (const m in this.models) {
      if (!this.models[m]) {
        continue;
      }
      // Register serializer under the full model identifier so app-specific
      // classes (e.g. WebdaSample/User) don't collide with framework ones that
      // share the same JS constructor name (Webda/User).
      this.models[m].registerSerializer(true, m);
      this.models[m].Metadata = Object.freeze({
        ...info[m],
        // Generated only when the model declares @WebdaAlias
        Aliases: info[m].Aliases ?? [],
        // Runtime: resolve strings to model classes for backward compat
        // ModelMetadata types these as string[] but core resolves them to classes
        Ancestors: info[m].Ancestors.map(s => this.models[s]) as any,
        Subclasses: info[m].Subclasses.map(s => this.models[s]) as any
      });
    }
    // Stored types (Webda 3 short, lower-case and aliased forms) resolve against the loaded models
    installModelTypes(this);
  }

  /**
   * Validate symmetry of model relations
   */
  protected checkRelations(): void {
    const diagnostics = checkRelations(this.models, {
      /* v8 ignore next */
      isFinalModel: (id: string) => this.isFinalModel(id),
      deferStoreCheck: true
    });
    for (const d of diagnostics) {
      logDiagnostic(d);
    }
  }

  /**
   * Return the full name including namespace
   *
   * In Webda the ServiceType include namespace `Webda/Store` or `Webda/Test`
   * This method will make sure the namespace is present, adding it if no '/'
   * is found in the name
   *
   * @param name - the name to use
   * @returns the result string
   */
  completeNamespace(name: string = ""): string {
    // Do not add a namespace if already present
    if (name.includes("/")) {
      return name;
    }
    return `${this.getNamespace()}/${name}`;
  }

  /**
   * Return current namespace
   * @returns the result string
   */
  getNamespace(): string {
    return this.baseConfiguration?.cachedModules?.project?.webda?.namespace || "Webda";
  }
}
