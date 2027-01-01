import type { WebdaQLString } from "@webda/ql";
import { AbstractService } from "../services/iservice.js";
import type { Model, ModelClass } from "@webda/models";
import type { Service } from "../services/service.js";
import type { Store } from "../stores/store.js";
import type CryptoService from "../services/cryptoservice.service.js";
import { CustomConstructor } from "@webda/utils";
export { AbstractService };
/**
 * Registry interface augmented at build time by `.webda/session-types.d.ts`
 * (generated from `webda.config.json#session`). The qlvalidator transformer
 * resolves `OperationDefinition.permission`'s type parameter through this
 * interface — when no session is configured, `session` resolves to `unknown`
 * and the plugin emits `WQL9006` on any permission usage.
 */
export interface WebdaSessionRegistry {
  /**
   * Session
   */
  session: unknown;
}

/**
 * REST transport parameters for use with `@Operation<RestParameters>()`
 */
export interface RestParameters {
  /**
   * REST
   */
  rest?:
    | false
    | {
        method: "get" | "post" | "put" | "delete" | "patch";
        path: string;
        /** Method parameter receiving the whole JSON body. */
        body?: string;
        responses?: {
          [statusCode: string]: {
            description?: string;
            content?: {
              [mediaType: string]: any;
            };
          };
        };
      };
}

/**
 * How an operation streams: `client` takes a stream of messages, `server` produces one, `bidi` both
 */
export type OperationStreaming = "none" | "client" | "server" | "bidi";

/**
 * gRPC transport parameters for use with `@Operation<GrpcParameters>()`
 */
export interface GrpcParameters {
  /**
   * GRPC
   */
  grpc?:
    | false
    | {
        streaming?: OperationStreaming;
      };
}

/**
 * GraphQL transport parameters for use with `@Operation<GraphQLParameters>()`
 */
export interface GraphQLParameters {
  /**
   * GraphQL
   */
  graphql?:
    | false
    | {
        query?: string;
        mutation?: string;
        subscription?: string;
      };
}

/**
 * MCP transport parameters for use with `@Operation<McpParameters>()`
 */
export interface McpParameters {
  /**
   * MCP
   */
  mcp?:
    | false
    | {
        /**
         * Human-friendly tool title
         */
        title?: string;
        /**
         * Override the derived readOnlyHint
         */
        readOnly?: boolean;
        /**
         * Override the derived destructiveHint
         */
        destructive?: boolean;
      };
}

/**
 * Define an operation within webda app
 */
export interface OperationDefinition {
  /**
   * Id of the operation
   */
  id: string;
  /**
   * Schema name for operation input. Use "void" for no input.
   */
  input: string;
  /**
   * Schema name for operation output. Use "void" for no output.
   */
  output: string;
  /**
   * WebdaQL to execute on session to know if
   * operation is available to user
   */
  permission?: WebdaQLString<WebdaSessionRegistry["session"]>;
  /**
   * Require the second factor to be verified within this duration (Duration syntax: `600`, `"10m"`)
   *
   * Implies a logged session with a verified second factor: refused with `MFA_REQUIRED` (403) when the user has no
   * second factor, `MFA_STEP_UP_REQUIRED` (401, `details.maxAge` in seconds) when it was verified too long ago
   */
  maxMfaAge?: number | string;
  /**
   * Service implementing the operation
   *
   * Either service or model should be defined
   */
  service?: string;
  /**
   * Model implementing the operation
   *
   * Either service or model should be defined
   */
  model?: string;
  /**
   * Method implementing the operation
   */
  method: string;
  /**
   * Context to use for the operation
   *
   * Useful to define a specific context for the operation
   */
  context?: any;
  /**
   * Short summary of the operation
   */
  summary?: string;
  /**
   * Full description of the operation
   */
  description?: string;
  /**
   * Categorization tags for the operation
   */
  tags?: string[];
  /**
   * Mark the operation as deprecated
   */
  deprecated?: boolean;
  /**
   * Hide the operation from transport exposure
   */
  hidden?: boolean;
  /**
   * Whether this is a static (class-level) or instance method
   * Used by callOperation to determine if model instance needs to be loaded
   */
  static?: boolean;
  /**
   * REST transport hints
   *
   * Set to `false` to explicitly exclude from REST transport.
   * Provide an object to specify REST method, path, and response definitions.
   */
  rest?: RestParameters["rest"];
  /**
   * gRPC transport hints
   *
   * Set to `false` to explicitly exclude from gRPC transport.
   * Provide an object to specify streaming mode.
   */
  grpc?: GrpcParameters["grpc"];
  /**
   * GraphQL transport hints
   *
   * Set to `false` to explicitly exclude from GraphQL transport.
   * Provide an object to specify query, mutation, or subscription mappings.
   */
  graphql?: GraphQLParameters["graphql"];
  /**
   * MCP transport hints
   *
   * Set to `false` to explicitly exclude from the MCP transport.
   * Provide an object to set the tool title or override the read-only/destructive hints.
   */
  mcp?: McpParameters["mcp"];
  /**
   * Streaming mode, set by registerOperation from the schemas (`x-webda-stream`), the `generator` flag or
   * `grpc.streaming`
   */
  streaming?: OperationStreaming;
  /**
   * The method is an async generator (set by the @Operation decorator)
   */
  generator?: boolean;
  /**
   * Run the operation in a transaction of the registered participants (e.g. a SQL store with
   * `transaction: "operation"`)
   *
   * `false` opts the operation out, e.g. a long streaming read that should not hold a connection; undefined lets the
   * participants decide. A nested operation always joins the transaction of the outermost one.
   */
  transaction?: boolean;
  /**
   * Additional transport hints for future extensibility
   */
  extensions?: Record<string, unknown>;
  /**
   * Feature flag gating the operation. When the flag is off for the caller
   * the operation answers NotFound and is left out of listings.
   * `true` uses the operation id as flag name.
   */
  featureFlag?: string | true;
  /**
   * Feature flags gating the operation (from definition + pattern mappings)
   */
  featureFlags?: string[];
  /**
   * How the operation behaves when the call runs in dry mode
   * - "execute": it has no side effects, so it runs normally (default for read-only operations)
   * - "delegate": the method is called and handles dry mode itself through `useDryRun()` ("dryable")
   * - "skip": the method is NOT called; the call is validated, logged and reported (default for everything else)
   */
  dryRun?: "execute" | "delegate" | "skip";
}

/**
 * Target object of an operation, used by listeners such as the audit log
 */
export type OperationSubject = {
  /** Model identifier as known by useApplication().getModelId() */
  model: string;
  /** Primary key of the model instance */
  key: string;
};

/**
 * Result returned when an operation is skipped in dry mode
 */
export interface DryRunResult {
  /**
   * Dry run
   */
  dryRun: true;
  /**
   * Operation ID
   */
  operationId: string;
  /** Arguments resolved by resolveArguments; fields marked @Masked or secrets are masked */
  arguments: unknown[];
  /** Subject from subjectOf() when one can be found */
  subject?: OperationSubject;
}

/**
 * Record the class as a Bean
 * @param constructor - the constructor function
 */
// @Bean to declare as a Singleton service
export function Bean(constructor: Function) {
  const name = constructor.name;
  const webdaProcess = process as NodeJS.Process & { webdaBeans?: Record<string, Function> };
  webdaProcess.webdaBeans ??= {};
  webdaProcess.webdaBeans[name] = constructor;
}

/**
 * Define an operation within webda app
 */
export interface OperationDefinitionInfo extends OperationDefinition {
  /**
   * Contains the parsed `maxMfaAge`, in seconds
   */
  maxMfaAgeSeconds?: number;
}

/**
 * What a change of the configuration left behind, see `Core.updateConfiguration`
 */
export type ConfigurationUpdateResult = {
  /**
   * Names of the services that refused their new parameters, or that contradicted another service with them: they
   * keep their former ones
   */
  refused: string[];
};

/**
 * Useful interface to get the instance id
 * @deprecated
 */
export interface ICore {
  /**
   * Stop the core gracefully
   */
  stop(): Promise<void>;
  /**
   * Return if Webda is in debug mode
   */
  isDebug(): boolean;
  /**
   * Get the services
   */
  getServices(): { [key: string]: AbstractService };
  /**
   * Get the binary store
   */
  getBinaryStore(model: ModelClass | Model | string, attribute: string): AbstractService;
  /**
   * Get the locales
   */
  getLocales(): string[];
  /**
   * Get the store assigned to this model
   * @param model
   * @returns
   */
  getModelStore<T extends Model>(item: CustomConstructor<T> | T | string): AbstractService;
  /**
   * Return a service
   * @param name
   */
  getService<T extends Service = Service>(name: string): T;
  /**
   * Get the service
   */
  getService<T extends Store = Store>(name: "Registry"): T;
  /**
   * Get the service
   */
  getService<T extends CryptoService = CryptoService>(name: "CryptoService"): T;
  /**
   * Get the instance ID
   */
  getInstanceId(): string;
  /**
   * Update configuration
   * @returns the services that refused the change
   */
  updateConfiguration(newConfig: { [key: string]: any }): Promise<ConfigurationUpdateResult>;
}

/**
 * No schema was found
 */
export type NoSchemaResult = null;
/**
 * Object is valid against the schema
 */
export type SchemaValidResult = true;
/**
 * Helper to define a ServiceContrustor
 */
export interface ServiceConstructor<T extends AbstractService> {
  new (name: string, params: any): T;
}

/**
 * Represent a Binary Store
 */
export interface IBinaryStore extends AbstractService {}
/**
 * Represent a Store
 */
export interface IStore extends AbstractService {}
