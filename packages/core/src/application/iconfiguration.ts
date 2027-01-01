import type { OpenAPIV3 } from "openapi-types";
import type { ProjectInformation, WebdaModule } from "@webda/compiler";
import type { PkiEncrypterOptions } from "../services/pki.encrypter.js";
export type { PackageDescriptor, WebdaPackageDescriptor, ProjectInformation, WebdaModule } from "@webda/compiler";

/**
 * Precomputed boot metadata baked at build/package time to accelerate cold boot
 */
export interface BootCacheMeta {
  /**
   * Format version
   */
  version: number;
  /**
   * Canonical modda IDs needed at boot; other moddas remain lazy-loadable on demand
   */
  activeModdas?: string[];
  /**
   * Model relation symmetry was already verified at build/precompute time
   */
  relationsValidated?: boolean;
  /**
   * Former-compiler module compatibility was already checked at build/precompute time
   */
  formerModulesChecked?: boolean;
}

/**
 * Cached module is all modules discover plus local package including the sources list
 */
export interface CachedModule extends WebdaModule {
  /**
   * Contained dynamic information on the project
   * Statically capture on deployment
   */
  project: ProjectInformation;
  /**
   * Packages whose modules are merged here, with the dependencies that admitted each of them
   */
  modules?: LoadedModule[];
  /**
   * Precomputed boot cache metadata (active moddas, pre-validation flags)
   */
  bootCache?: BootCacheMeta;
}

/**
 * A module loaded by the application
 */
export interface LoadedModule {
  /**
   * Package name
   */
  name: string;
  /**
   * Package version
   */
  version: string;
  /**
   * Package names from the application to the module, each one declaring the next as a dependency
   */
  via: string[];
  /**
   * Set when the module is only reached through the `devDependencies` of the application
   */
  dev?: true;
}

/**
 * Section enum enumeration
 */
export enum SectionEnum {
  Moddas = "moddas",
  Deployers = "deployers",
  Beans = "beans",
  Models = "models"
}

/**
 * Type of Section
 */
export type Section = "moddas" | "deployers" | "models" | "beans";

/**
 * Static website type definition
 */
export type StaticWebsite = {
  url: string;
  path?: string;
  index?: string;
  catchAll?: boolean;
};

/**
 * Settings of the configuration secrets encryption, `parameters.configurationEncryption`
 *
 * They are never encrypted. A deployment can override them, to use other keys for example.
 */
export interface ConfigurationEncryption {
  /**
   * Encrypter used by the values written `encrypt:<value>` or `sencrypt:<value>`
   *
   * `webda config encrypt` always writes the encrypter in the encrypted value, so changing it
   * does not break the existing values.
   */
  default?: string;
  /**
   * Options of each encrypter, by encrypter name
   */
  encrypters?: {
    /**
     * Options of the `pki` encrypter
     */
    pki?: PkiEncrypterOptions;
    [name: string]: any;
  };
}

/**
 * Service group type definition
 */
export type ServiceGroup = {
  services?: any;
  parameters: any;
};

/** Runtime policies for a model and its behavior attributes, separate from persisted instance data. */
export interface ModelConfiguration {
  /**
   * Parameters
   */
  parameters?: Record<string, any>;
  /**
   * Behaviors
   */
  behaviors?: Record<string, Record<string, any>>;
}

/**
 * Unpacked configuration type definition
 */
export type UnpackedConfiguration = {
  version: 4;
  /**
   * Configuration of core
   */
  application?: {
    /**
     * Ignore beans
     *
     * If set to true, all beans are ignored
     * If set to an array, only the beans in the array are ignored
     *
     * @default false
     */
    ignoreBeans?: boolean | string[];
    /**
     * Read from the configuration service before init
     *
     * @default "ConfigurationService"
     */
    configurationService?: string;
  };
  /**
   * Services configuration
   */
  services?: Record<string, any>;
  /** Model configuration keyed by fully qualified model identifier. */
  models?: Record<string, ModelConfiguration>;
  /**
   * Global parameters
   *
   * Shared between all services if it matches the service parameters
   */
  parameters?: {
    /**
     * Origins allowed to call the API from a browser (CORS), matched on the request `Origin` header
     *
     * Exact origins, `https://*.example.com` for the subdomains, `regex:` followed by a regular expression matching
     * the whole origin, or "*" for any origin
     *
     * {@link CorsOriginFilter}
     */
    website?: string | string[];
    /**
     * Origins allowed to send a state-changing request with the credentials a browser adds by itself, without the
     * CORS headers of `website`
     *
     * {@link CorsOriginFilter}
     */
    csrfOrigins?: string | string[];
    /**
     * Serve statically a website
     */
    static?: StaticWebsite;
    /**
     * Define the api url
     */
    apiUrl?: string;
    /**
     * Define metrics
     */
    metrics?:
      | false
      | {
          labels?: { [key: string]: string };
          config?: { [key: string]: any };
          prefix?: string;
        };
    /**
     * Configuration secrets encryption: default encrypter and encrypters options
     *
     * It cannot hold encrypted values.
     */
    configurationEncryption?: ConfigurationEncryption;
    /**
     * Levels of arrays and objects a client input can nest, on every transport: beyond it, the request is refused
     * with a 400
     *
     * @default 1000
     */
    maxInputDepth?: number;
    /**
     * Characters of a Markdown text (`@sanitize markdown`) of a client input: beyond it, the request is refused with
     * a 400. The work, the memory and the time the Markdown texts of a request can take grow with it: raise it only
     * for an application that stores long documents
     *
     * @default 262144
     */
    maxMarkdownLength?: number;
    /**
     * Links a client can add to an object in one write, on every transport: beyond it, the request is refused with a
     * 400 before any target is loaded
     *
     * @default 1000
     */
    maxInputLinks?: number;
    /**
     * Milliseconds the validation of the inputs of a request against their schemas can take: beyond it, the request is
     * refused with a 503. The work it can do, whatever the speed of the server, grows with it: beyond it, the request
     * is refused with a 400
     *
     * @default 1000
     */
    maxValidationTime?: number;
    /**
     * Dry run configuration for operations
     */
    dryRun?: {
      /** Run every operation in dry mode */
      enabled?: boolean;
      /** Operation id patterns that always run dry (glob, e.g. "Billing.*", "User.Delete") */
      enforce?: string[];
      /** Operation id patterns never put in dry mode by enabled/request flags */
      exclude?: string[];
      /** Accept the per-request X-Webda-Dry-Run header */
      allowRequest?: boolean;
    };
    /**
     * Check what an operation returns against its output schema, before it is written: `warn` logs a result that does
     * not match and sends it, `error` refuses it (the caller gets a 500). Not checked by default: it costs one more
     * pass over each result
     *
     * A streamed result, and what a method writes to the context itself, are not checked.
     *
     * @default "off"
     */
    operationOutputValidation?: "off" | "warn" | "error";
    /**
     * Milliseconds each service has to stop, and each interruptable process to be cancelled, when the application
     * stops: the shutdown goes on without one that takes longer, with an error in the logs. The services stop first,
     * then the stores: lower it when your platform gives a process less than twice this time to stop. `0` waits
     * without limit
     *
     * @default 30000
     */
    stopTimeout?: number;
    /**
     * Operation ids or patterns (`"Mailer.*"`) of the modules this application may not have: a rule naming one of them
     * does not stop the start while none of these operations is registered
     */
    optionalOperations?: string[];
    /**
     * Allow any other type of parameters
     */
    [key: string]: any;
  };
  /**
   * OpenAPI override
   *
   * Should move to Router
   */
  openapi?: Partial<OpenAPIV3.Document>;
  /**
   * Include other configuration.json
   *
   * This allow you to share Store definition or parameters between different components
   * The configuration is merged with `deepmerge(...imports, local)`
   */
  $import?: string[] | string;
};

/**
 * Configuration type definition
 */
export type Configuration = UnpackedConfiguration & {
  /**
   * Cached modules to avoid scanning node_modules
   * This is used by packagers
   */
  cachedModules?: CachedModule;
  /**
   * Parameters will be set
   */
  parameters: UnpackedConfiguration["parameters"];
  /**
   * Packaged marker written by `webda package --config-only`: the configuration has its deployment
   * applied and its modules cached, the CLI loads it without the deployment files nor a modules scan
   */
  $packaged?: PackagedInformation;
};

/**
 * Description of a packaged application, in `.webda/packaged.json` or inline as `$packaged`
 */
export interface PackagedInformation {
  /**
   * Deployment applied on the configuration, empty when none was selected
   */
  deployment: string;
  /**
   * Packaged application
   */
  package: {
    name: string;
    version: string;
  };
  /**
   * Git information baked when packaging
   */
  git?: GitInformation;
}

/**
 * Return the gather information from the repository
 */
export interface GitInformation {
  /**
   * Current commit reference
   *
   * `git rev-parse HEAD`
   */
  commit: string;
  /**
   * Current branch
   *
   * `git symbolic-ref --short HEAD`
   */
  branch: string;
  /**
   * Current commit short reference
   *
   * `git rev-parse --short HEAD`
   */
  short: string;
  /**
   * Current tag name that match the package version
   */
  tag: string;
  /**
   * Return all tags that point to the current HEAD
   *
   * `git tag --points-at HEAD`
   */
  tags: string[];
  /**
   * Current version as return by package.json with auto snapshot
   *
   * If the version return by package is not in the current `tags`, the version is
   * incremented to the next patch version with a +{date}
   *
   * Example:
   *
   * with package.json version = "1.1.0" name = "mypackage"
   * if a tag "v1.1.0" or "mypackage@1.1.0" then version = "1.1.0"
   * else version = "1.1.1+20201110163014178"
   */
  version: string;
}
