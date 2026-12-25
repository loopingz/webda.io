import type { ModelMetadata } from "@webda/compiler";
import type { Model, ModelClass } from "@webda/models";
import type { OmitByTypeRecursive } from "@webda/utils";
import type { IContextAware } from "../contexts/icontext.js";
import type { GraphQLParameters, GrpcParameters, McpParameters } from "../core/icore.js";

/**
 * Add the @webda/core metadata on models
 */
export type ModelDefinition<T extends Model = Model> = ModelClass<T> & { Metadata: ModelMetadata };

/**
 * Expose parameters for the model
 *
 * @deprecated Options of the `@Expose` decorator of Webda 3, which does not exist anymore: use `@Restrict`
 */
export interface ExposeParameters {
  /**
   * If model have parent but you still want it to be exposed as root
   * in domain-like service: DomainService, GraphQL
   *
   * It would create alias for the model in the root too
   */
  root?: boolean;
  /**
   * You can select to not expose some methods like create, update, delete, get, query
   */
  restrict: {
    /**
     * Create a new object
     */
    create?: boolean;
    /**
     * Update an existing object
     *
     * Includes PUT and PATCH
     */
    update?: boolean;
    /**
     * Query the object
     */
    query?: boolean;
    /**
     * Get a single object
     */
    get?: boolean;
    /**
     * Delete an object
     */
    delete?: boolean;
  };
}

/**
 * Reference to a user model
 */
export interface IUser extends Model {
  /**
   * Get the user email
   */
  getEmail(): string | undefined;
}

/**
 * Define a object that can define permission on attribute level
 *
 * @deprecated No framework path calls `attributePermission` anymore: it is a leftover of the v3 attribute proxy.
 * Per-field write rules go through the client input sanitization: the static `getProtectedAttributes(context?)`
 * of the model (per caller when it reads the context), `@readOnly` and `@serverOnly`; per-field read rules through
 * `toDTO()`. See the Permissions documentation ("Client input" and "Per-caller field rules").
 */
export interface IAttributeLevelPermissionModel extends IContextAware {
  /**
   * Perform attribute permission
   */
  attributePermission(attribute: string | symbol, value: any, action: "READ" | "WRITE"): any;
}

/**
 * Define an Action on a model
 *
 * It is basically a method designed to be called by the API or external
 * systems
 */
export interface ModelAction {
  /**
   * REST
   */
  rest?: false | { path?: string; route?: string; method?: string; body?: string };
  /**
   * Method for the route
   *
   * By default ["PUT"]
   */
  methods?: string[];
  /**
   * Define if the action is global or per object
   *
   * The method that implement the action must be called
   * `_${actionName}`
   */
  global?: boolean;
  /**
   * Additional openapi info
   */
  openapi?: any;
  /**
   * Method of the action
   */
  method?: string;
  /**
   * Name of the method implementing the action, when the action is exposed
   * under another name with `@Action({ name })`
   */
  handler?: string;
  /**
   * Keep the action out of every transport, see `OperationDefinition.hidden`
   */
  hidden?: boolean;
  /**
   * Permission query on the session, checked before the `canAct` of the model
   */
  permission?: string;
  /**
   * Require the second factor to be verified within this duration, see `OperationDefinition.maxMfaAge`
   */
  maxMfaAge?: number | string;
  /**
   * Feature flag gating the action, see `OperationDefinition.featureFlag`
   */
  featureFlag?: string | true;
  /**
   * GraphQL transport hints, `false` to leave the action out of it
   */
  graphql?: GraphQLParameters["graphql"];
  /**
   * gRPC transport hints, `false` to leave the action out of it
   */
  grpc?: GrpcParameters["grpc"];
  /**
   * MCP transport hints, `false` to leave the action out of it
   */
  mcp?: McpParameters["mcp"];
}

/**
 * Define an export of actions from Model
 */
export type ModelActions = {
  [key: string]: ModelAction;
};

/**
 * Raw model without methods
 *
 * This is used to represent a model without methods and stripping out the helper methods
 */
export type RawModel<T extends object> = Partial<
  OmitByTypeRecursive<Omit<T, "__dirty" | "Events" | "__type" | "__types" | "_new" | "context">, Function>
>;

export type { ModelGraphBinaryDefinition } from "@webda/compiler";
