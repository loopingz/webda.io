import { operationIdSegment, TransformCase, TransformCaseType } from "@webda/utils";
import { Service } from "./service.js";
import { Application } from "../application/application.js";
import type { ModelAction } from "../models/types.js";
import type { IOperationContext } from "../contexts/icontext.js";
import { MFA, useLoginMfa } from "../models/mfa.model.js";
import { useBehaviorParameters } from "../application/modelconfiguration.js";
import { OperationContext } from "../contexts/operationcontext.js";
import { getModelSanitizeModes, isUnsafeKey, sanitizeInput } from "../contexts/sanitize.js";
import { forUpdate, saveWhole, UnknownStoredTypeError, UuidModel, type Model, type ModelClass } from "@webda/models";
import { runAsSystem, runWithContext, useContext } from "../contexts/execution.js";

import * as WebdaError from "../errors/errors.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { useApplication } from "../application/hooks.js";
import { useCore, useModelMetadata } from "../core/hooks.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import {
  ARGUMENTS_KEYWORD,
  registerOperation,
  reportMissingInputSchema,
  splitKeyArguments
} from "../core/operations.js";
import { hasSchema, registerSchema } from "../schemas/hooks.js";
import { bindRestInput } from "../rest/binding.js";
import {
  checkModelLinks,
  checkModelParent,
  checkModelPermission,
  checkModelReparent,
  checkParentPresence,
  checkStaticModelPermission,
  CONDITIONED_QUERY,
  type ConditionedQuery,
  createModel,
  getInstanceRuleBelowStatic,
  getInstanceRuleSkippedBySuper,
  getPropertyRule,
  getParentRelation,
  hasModelPermissionCheck,
  hasStaticPermissionCheck,
  isParentPath,
  isUnderParents,
  NOT_FOUND_MESSAGE,
  QUERY_DESCRIPTION,
  QUERY_RESULTS_DESCRIPTION,
  QUERY_TOTAL_SCHEMA,
  queryModelWithPermissions,
  ROUTE_PARENTS,
  type RouteParents
} from "../models/permissions.js";
import {
  checkModelRestrictions,
  isInstanceRestricted,
  isModelRestricted,
  MODEL_OPERATIONS
} from "../models/restrict.js";
import { ActionAccessResolver } from "../models/actionaccess.js";
import {
  getReadOnlyAttributes,
  getServerOnlyAttributes,
  keepNestedProtected,
  removeRedeclaredServerOnly
} from "../models/visibility.js";

/**
 * Remove from client input the attributes a client cannot write, before it reaches a model (REST, gRPC, MCP and
 * GraphQL). The HTML sanitization of the texts is done before, by the operation input (`context.getInput()`) or by
 * {@link sanitizeModelText}:
 * - the attributes the model marks `@readOnly` are removed: they are server-managed;
 * - the attributes the model marks `@serverOnly` are removed, and at any depth the ones a parent class marks in an
 *   attribute the model declares again;
 * - Behavior-typed attributes (Metadata.Relations.behaviors) are removed: behavior state can only be changed through
 *   the behavior's own actions;
 * - `Contains` relations are removed: deleting the owner deletes what they list, so only server code writes them;
 * - `ModelsMapped` attributes are removed: the Mapper writes them from the objects they copy;
 * - the attributes a former version stored under another name (static `getLegacyAttributes()`) are removed;
 * - the attributes of the model's static `getProtectedAttributes(context)` are removed: the caller context is
 *   passed, so a model can protect an attribute from some callers only (per-caller field write rules, see the
 *   Permissions documentation).
 *
 * The name of an attribute means nothing: a `_` or `__` prefix does not protect it.
 * @param model - the model class
 * @param input - the client input
 * @param context - the caller context, handed to `getProtectedAttributes(context)`
 * @returns the sanitized input
 */
export function sanitizeModelInput<T = any>(model: ModelClass<any>, input: T, context?: IOperationContext): T {
  const out: any = copyClientInput(input);
  if (!out || typeof out !== "object" || Array.isArray(out)) {
    return out;
  }
  removeRedeclaredServerOnly(model, out);
  const relations = useModelMetadata(model)?.Relations;
  const removed = new Set<string>([
    ...getReadOnlyAttributes(model),
    ...getServerOnlyAttributes(model),
    ...(relations?.behaviors ?? []).map(rel => rel.attribute),
    ...(relations?.links ?? []).filter(link => link.ownership === "CONTAINS").map(link => link.attribute),
    // Copies of other objects, written by the Mapper from what these objects hold
    ...(relations?.maps ?? []).map(map => map.attribute),
    // Mapped to their new name when a stored record is loaded, whatever the subclass protects
    ...((model as any).getLegacyAttributes?.() ?? []),
    // Server-managed attributes (e.g. the owner of an OwnerModel) are never taken from client input
    ...getProtectedAttributes(model, context)
  ]);
  // Object.fromEntries defines own properties: no client-chosen key is ever written or deleted dynamically
  return Object.fromEntries(Object.entries(out).filter(([key]) => !removed.has(key))) as T;
}

/**
 * Sanitize the texts of client input bound to a model, the way an operation on this model does: every string is
 * HTML-sanitized, except the attributes the model gives another mode (`@sanitize none`, `html` or `markdown`)
 *
 * For an entry point that receives model data outside the input of a model operation (a sync push, a batch
 * import...), so a model stores the same text on every transport. It only deals with the texts: follow it with
 * {@link sanitizeModelInput} to remove the attributes a client cannot write.
 * @param model - the model class
 * @param input - the client input, as received (not sanitized yet); it is not modified
 * @param context - the context of the request, whose Markdown texts share a budget (default the current one)
 * @returns a copy of the input, its texts sanitized
 * @throws MarkdownTooComplex when a Markdown text takes too much to parse, naming its attribute
 */
export async function sanitizeModelText<T = any>(model: ModelClass<any>, input: T, context?: object): Promise<T> {
  return sanitizeInput(input, { modes: getModelSanitizeModes(model) }, context);
}

/**
 * Client input of a create (REST, gRPC, MCP and GraphQL): {@link sanitizeModelInput}, plus
 * - the parent link (`ModelParent` attribute, from the nested URL or the input) is kept even when `@readOnly`, unless
 *   protected: the caller must then check the parent ({@link checkModelParent});
 * - a client `uuid` is dropped for `UuidModel`s: the key is always generated, so a create can neither target an
 *   existing object nor reveal that a uuid exists. Natural-key models keep the client key (an existing key is a 409).
 * @param model - the model class
 * @param input - the raw client input
 * @param context - the caller context, handed to `getProtectedAttributes(context)`
 * @returns the input to load in the new object
 */
export function prepareCreateInput<T = any>(model: ModelClass<any>, input: T, context?: IOperationContext): T {
  const parent = getParentRelation(model);
  const parentId =
    parent && !getProtectedAttributes(model, context).includes(parent.attribute)
      ? (input as any)?.[parent.attribute]
      : undefined;
  const out: any = sanitizeModelInput(model, input, context);
  if (!out || typeof out !== "object" || Array.isArray(out)) {
    return out;
  }
  if (parent && parentId !== undefined && parentId !== null && parentId !== "") {
    out[parent.attribute] = parentId;
  }
  if ((model as any)?.prototype instanceof UuidModel) {
    delete out.uuid;
  }
  return out;
}

/**
 * Attributes a model refuses from client input, declared by its optional static `getProtectedAttributes(context?)`
 *
 * The caller context is passed when the input comes from a client (REST, gRPC, MCP, GraphQL, offline sync), so the
 * list can depend on who asks: a model with per-caller rules protects the attribute unless the context proves the
 * caller may write it (an absent context is an unknown caller, not a privileged one).
 * @param model - the model class
 * @param context - the caller context, undefined when unknown
 * @returns the attribute names
 */
export function getProtectedAttributes(model: any, context?: IOperationContext): string[] {
  return typeof model?.getProtectedAttributes === "function" ? (model.getProtectedAttributes(context) ?? []) : [];
}

/**
 * Deep copy of client input without the keys that reach a prototype (`__proto__`, `constructor`, `prototype`) or
 * shadow a member of `Object.prototype` (`toString`, `valueOf`, `hasOwnProperty`...), at any depth: see
 * {@link isUnsafeKey}
 * @param input - the client input
 * @returns the copy (non plain-object/array values are returned as is)
 */
export function copyClientInput<T = any>(input: T): T {
  if (Array.isArray(input)) {
    return input.map(i => copyClientInput(i)) as any;
  }
  if (input && typeof input === "object" && Object.getPrototypeOf(input) === Object.prototype) {
    // Object.fromEntries defines own properties: no dynamic assignment can reach a prototype
    return Object.fromEntries(
      Object.entries(input)
        .filter(([k]) => !isUnsafeKey(k))
        .map(([k, v]) => [k, copyClientInput(v)])
    ) as any;
  }
  return input;
}

/**
 * Models that hold authentication state: never exposed by a DomainService (REST, GraphQL, operations), nor any of
 * their subclasses, unless explicitly listed in its `models` parameter
 */
export const INTERNAL_MODELS: readonly string[] = [
  "Webda/Ident",
  "Webda/RefreshToken",
  "Webda/RevokedAccess",
  // Owned by @webda/auth
  "Webda/LoginAttempts",
  // Owned by @webda/oauth
  "Webda/OAuthCode",
  "Webda/OAuthDeviceCode",
  "Webda/OAuthGrant",
  "Webda/OAuthRegisteredClient",
  // Owned by @webda/hawk
  "Webda/HawkNonce"
];

/**
 * Base classes of the framework: never exposed by a DomainService unless listed by name in its `models` parameter.
 * Their subclasses are the models of the applications, they are not concerned.
 */
export const BASE_MODELS: readonly string[] = [
  "Webda/Model",
  "Webda/UuidModel",
  "Webda/CoreModel",
  "Webda/AbstractOwnerModel",
  "Webda/OwnerModel",
  "Webda/RoleModel",
  "Webda/RegistryEntry",
  "Webda/SessionModel",
  "Webda/AuditEntry"
];

/**
 * The class of the behavior of an attribute, taken from the generated hydration of the model: the application only
 * has the metadata of the behaviors
 * @param model - the model class
 * @param attribute - the behavior attribute
 * @returns the class, undefined when the model does not hydrate the attribute without data
 */
function behaviorClass(model: any, attribute: string): any {
  try {
    const holder = Object.create(model.prototype);
    holder.__hydrateBehaviors?.();
    const clazz = holder[attribute]?.constructor;
    // Written by hand, it can return a plain object: that is not the class with the decorators
    return clazz === Object || clazz === Array ? undefined : clazz;
  } catch {
    // A hydration written by hand can need the data of an object
    return undefined;
  }
}

/**
 * Tell whether the class of a behavior is the one the compiler read
 *
 * The application does not import the classes of the behaviors, so only the name its module entry exports can tell:
 * a class exported as `default` or under an alias is not recognised, and a missing schema of its is only logged.
 * @param source - the `Import` of the metadata, `<file>:<export>`
 * @param clazz - the class the model hydrates
 * @returns false for a class given to the application without its module, a test class for example
 */
function isCompiledBehavior(source: string | undefined, clazz: any): boolean {
  return !!clazz?.name && source?.endsWith(`:${clazz.name}`) === true;
}

/**
 * Check whether internal model
 * @param model - a model class
 * @returns true when the model is, or descends from, one of {@link INTERNAL_MODELS}
 */
export function isInternalModel(model: any): boolean {
  for (let clazz = model; clazz && clazz !== Function.prototype; clazz = Object.getPrototypeOf(clazz)) {
    if (INTERNAL_MODELS.includes(clazz.Metadata?.Identifier)) {
      return true;
    }
  }
  return false;
}

/** Parameters for DomainService, controlling model exposure, URL naming, and query methods */
/**
 * Naming mode for model operation IDs in DomainService
 *
 * - `"mixed"`: singular for item operations (`User.Create`, `User.Get`, ...) and plural for `Query` (`Users.Query`)
 * - `"singular"`: always use singular model name (`User.Query`, `User.Create`, ...)
 * - `"plural"`: always use plural model name (`Users.Query`, `Users.Create`, ...)
 */
export type OperationNamingMode = "mixed" | "singular" | "plural";

/**
 * Whether a name of a `models` parameter is the one of a model: a name without namespace is the model of the
 * application, else the one of the framework
 * @param name - the name, without `!`
 * @param identifier - the identifier of the model
 * @returns true when it is
 */
function isNameOf(name: string, identifier: string): boolean {
  return (
    name === identifier ||
    (!name.includes("/") &&
      identifier.endsWith(`/${name}`) &&
      useApplication<Application>().resolveWebdaObjectName("models", name) === identifier)
  );
}

/**
 * Whether a `models` parameter excludes a model
 * @param models - the parameter
 * @param identifier - the identifier of the model
 * @returns true when it does
 */
function excludesModel(models: string[] | undefined, identifier: string): boolean {
  return !!models?.some(entry => entry.startsWith("!") && isNameOf(entry.substring(1), identifier));
}

/**
 * Configuration parameters for DomainService
 */
export class DomainServiceParameters extends ServiceParameters {
  /**
   * Expose objects as operations too
   *
   * @default true
   */
  operations?: boolean;
  /**
   * Naming mode for model operation IDs
   *
   * @default "mixed"
   */
  operationNaming?: OperationNamingMode;
  /**
   * Transform the name of the model to be used in the URL
   *
   * @see https://blog.boot.dev/clean-code/casings-in-coding/#:~:text=%F0%9F%94%97%20Camel%20Case,Go
   * @default camelCase
   */
  nameTransfomer?: TransformCaseType;
  /**
   * Method used for query objects
   *
   * @default "PUT"
   */
  queryMethod?: "PUT" | "GET";
  /**
   * List of models to include
   *
   * A name without namespace is the model of the application, else the one of the framework (`Webda/`). A model of the
   * framework is only served by an application with its own namespace when it is listed by name
   *
   * If model is prefixed with a ! it will be excluded. A list of exclusions only means every other model
   *
   * An exclusion of a `DomainService` holds for the other ones too, `GraphQLService` included, unless they list the model
   * by name. An exclusion of a `GraphQLService` only holds for its own schema
   *
   * What a model declares with `@Restrict` stays out, even for a model listed here
   *
   * @default ["*"]
   */
  models?: string[];

  /**
   * Is a model is included in the service
   * @param model - the model to use
   * @returns the result
   */
  isIncluded(model: string) {
    if (this.isExcluded(model)) {
      return false;
    }
    const models = this.models!;
    // Only exclusions: a wildcard is implied
    return models.every(i => i.startsWith("!")) || models.includes("*") || models.some(name => isNameOf(name, model));
  }

  /**
   * Is a model explicitly listed (not through the wildcard) in `models`
   * @param model - the model identifier
   * @returns the result
   */
  isExplicitlyIncluded(model: string) {
    return !this.isExcluded(model) && this.models!.some(name => isNameOf(name, model));
  }

  /**
   * Is a model excluded from the service
   * @param model - the model to use
   * @returns the result
   */
  isExcluded(model: string) {
    return excludesModel(this.models, model);
  }
}

/**
 * Domain service events type definition
 */
export type DomainServiceEvents = {
  "Store.WebNotFound": { context: OperationContext; uuid: string };
};
/**
 * Domain Service expose all the models as Operations
 *
 * Every model its `models` parameter includes is exposed, except what `@Restrict` keeps out of the domain
 *
 * Children models Exposed should be under the first ModelRelated targetting them or the segment endpoint of Expose
 *
 * Other relations (ModelLinks, ModelParent) should only display their information but not be exposed
 * ModelRelated should be ignored
 *
 * @WebdaModda
 */
export class DomainService<
  T extends DomainServiceParameters = DomainServiceParameters,
  E extends DomainServiceEvents = DomainServiceEvents
> extends Service<T, E> {
  /**
   * Application instance
   */
  app: Application;
  /**
   * Models left out because of the exclusion of another DomainService, already reported
   */
  private excludedElsewhere = new Set<string>();
  /**
   * Whether the exclusions of `models` only hold for the service itself: true for a service bound to one transport,
   * whose list chooses what this transport shows
   */
  static ownExclusions = false;
  /**
   * Schemas
   */
  static schemas = {
    uuidRequest: {
      type: "object",
      properties: {
        uuid: {
          type: "string"
        }
      },
      required: ["uuid"]
    },
    searchRequest: {
      type: "object",
      properties: {
        // WebdaQL: parsed, never rendered. Its literals are sanitized per attribute (sanitizeQueryLiterals)
        query: {
          type: "string",
          description: QUERY_DESCRIPTION,
          "x-webda-sanitize": "none",
          "x-webda-query": true
        },
        count: {
          type: "boolean"
        }
      }
    }
  };

  /**
   * Return the model name for this service
   * @param name - the name to use
   * @returns the result string
   *
   * @see https://blog.boot.dev/clean-code/casings-in-coding/#:~:text=%F0%9F%94%97%20Camel%20Case,Go
   */
  transformName(name: string): string {
    return TransformCase(name, this.parameters.nameTransfomer!);
  }

  /**
   * The parents in the URL of the nested route that called the operation, for its first use only: the object the
   * operation is about is loaded first, the others it loads have nothing to do with the URL
   * @param context - the operation context
   * @returns the keys of the parents, the outermost first; empty on a route or a transport without parents
   */
  protected takeRouteParents(context: OperationContext): string[] {
    const route = context.getExtension<RouteParents>(ROUTE_PARENTS);
    if (!route || route.operationContext !== context.getExtension("operationContext")) {
      return [];
    }
    context.setExtension(ROUTE_PARENTS, undefined);
    return route.ids;
  }

  /**
   * Retrieve a model instance by uuid, throwing NotFound if missing, deleted, or not under the parents of the URL
   * @param model - the model class to query
   * @param uuid - the primary key
   * @returns the model instance as it was read: an operation that changes it asks its editable form
   */
  private async loadModel(model: ModelClass<Model>, uuid: string | Record<string, any>): Promise<Model> {
    const context = useContext<OperationContext>();
    const parents = this.takeRouteParents(context);
    let object: Model | undefined;
    try {
      object = (await model.ref(uuid as any).get()) as unknown as Model;
    } catch (err) {
      // A key no repository accepts is refused as such
      if (WebdaError.isInvalidKey(err)) {
        throw err;
      }
      // Repository may throw when the object does not exist
      if (err instanceof UnknownStoredTypeError) {
        this.log("ERROR", err.message);
      }
    }
    if (object === undefined || object.isDeleted() || !(await isUnderParents(model, object, parents))) {
      await this.emit("Store.WebNotFound", {
        context,
        uuid: typeof uuid === "string" ? uuid : JSON.stringify(uuid)
      });
      throw new WebdaError.NotFound(NOT_FOUND_MESSAGE);
    }
    return object;
  }

  /**
   * {@link checkModelPermission}, emitting `Store.WebNotFound` when the refusal looks like a missing object, exactly
   * like {@link loadModel} does for a missing key
   * @param object - the model instance
   * @param context - the caller context
   * @param action - the action
   * @param model - the model class (the static `canAct` asked)
   * @param operation - the operation `@Restrict` names, when it is not the action
   */
  protected async checkPermission(
    object: Model,
    context: OperationContext,
    action: string,
    model?: ModelClass<Model>,
    operation: string = action
  ): Promise<void> {
    try {
      await checkModelPermission(object, context, action, model, operation);
    } catch (err) {
      if (WebdaError.isNotFound(err)) {
        const uuid: any = object.getPrimaryKey?.();
        await this.emit("Store.WebNotFound", {
          context,
          uuid: typeof uuid === "string" ? uuid : JSON.stringify(uuid)
        });
      }
      throw err;
    }
  }

  /**
   * The model input of a create, update or patch: always the full request body
   *
   * The CRUD methods take no argument: resolveArguments spreads the model schema's properties into positional args, so
   * the first one is only the value of the first property, which may itself be an object or an array (#911).
   *
   * An empty body (undefined) is accepted as "no fields"; any other body that is not a plain object (array, string,
   * number, boolean or null) is refused.
   *
   * This is the body `callOperation` validated against the operation input schema and handed to the authorizers:
   * HTML-sanitized, except for the attributes the model tags `@sanitize none`, `html` or `markdown`. Do not override
   * this method to read the raw body (`context.getInput({ raw: true })`): the model would then receive values that
   * were never validated. Tag the attributes instead.
   * @param context - the operation context
   * @returns the request body
   * @throws BadRequest when the body is not an object
   */
  protected async getModelInput(context: OperationContext): Promise<any> {
    const input = await context.getInput();
    if (input !== undefined && (typeof input !== "object" || input === null || Array.isArray(input))) {
      throw new WebdaError.BadRequest("Model input must be an object");
    }
    return input;
  }

  /**
   * Create a model operation implementation
   *
   * The model data is the request body ({@link getModelInput})
   * @returns the created model instance
   */
  async modelCreate(): Promise<Model> {
    const context = useContext<OperationContext>();
    const object = await this.authorizeCreate(context);
    // Create, never upsert: an existing key is a 409, not an overwrite
    return runWithContext(context, () => createModel(object));
  }

  /**
   * Build the object of a create from the client input and check that the caller may create it
   * @param context - the caller context
   * @returns the object, not saved
   */
  protected async authorizeCreate(context: OperationContext): Promise<Model> {
    const { model } = context.getExtension<{ model: ModelClass<Model> }>("operationContext");
    const parents = this.takeRouteParents(context);
    const parentAttribute = getParentRelation(model)?.attribute ?? "";
    let body = await this.getModelInput(context);
    if (parents.length) {
      body = { ...body, [parentAttribute]: parents.at(-1) };
    }
    const input = prepareCreateInput(model, body, context);
    return runWithContext(context, async () => {
      // Instantiate the model from raw input, load data, then save
      const object = new (model as any)() as Model;
      (object as any).load(input);
      // The parent link (nested URL or input) must point to a parent the caller may read
      await this.checkParent(model, input?.[parentAttribute], context, parents);
      // Let the model set its server-managed fields (e.g. the owner) from the caller
      await (object as any).prepareCreate?.(context);
      await this.checkPermission(object, context, "create", model);
      checkParentPresence(model, object);
      await checkModelLinks(model, input, context);
      return object;
    });
  }

  /**
   * {@link checkModelParent}, emitting `Store.WebNotFound` when the parent is missing, unreadable or not under the
   * other parents of the URL, like any missing object
   * @param model - the child model class
   * @param parentId - the parent primary key
   * @param context - the caller context
   * @param parents - the parents in the URL of a nested route, the outermost first
   */
  protected async checkParent(
    model: ModelClass<Model>,
    parentId: any,
    context: OperationContext,
    parents: string[] = []
  ): Promise<void> {
    await this.reportMissingParent(parentId, context, async () => {
      if (!(await isParentPath(model, parents))) {
        throw new WebdaError.NotFound(NOT_FOUND_MESSAGE);
      }
      await checkModelParent(model, parentId, context);
    });
  }

  /**
   * Run a check on a parent, emitting `Store.WebNotFound` when it answers that the parent does not exist
   * @param parentId - the parent primary key
   * @param context - the caller context
   * @param check - the check
   */
  private async reportMissingParent(
    parentId: any,
    context: OperationContext,
    check: () => Promise<void>
  ): Promise<void> {
    try {
      await check();
    } catch (err) {
      if (WebdaError.isNotFound(err)) {
        await this.emit("Store.WebNotFound", {
          context,
          uuid: typeof parentId === "string" ? parentId : JSON.stringify(parentId)
        });
      }
      throw err;
    }
  }

  /**
   * Resolve the primary key of an update or patch: the URL parameters win over the body, and a body carrying another
   * key is refused, so an update can never be redirected to another object
   * @param input - the sanitized input, its primary-key fields are removed
   * @param pkFields - the primary-key fields
   * @param params - the URL parameters
   * @returns the primary key
   * @throws BadRequest when the body key differs from the URL key
   */
  protected resolveUpdateKey(input: any, pkFields: string[] | undefined, params: Record<string, any>): any {
    const fields = pkFields?.length ? pkFields : ["uuid"];
    const key: Record<string, unknown> = {};
    for (const f of fields) {
      const fromUrl = params[f];
      const fromBody = input?.[f];
      if (fromUrl !== undefined && fromBody !== undefined && String(fromUrl) !== String(fromBody)) {
        throw new WebdaError.BadRequest("Primary key mismatch");
      }
      key[f] = fromUrl ?? fromBody;
      if (input && typeof input === "object") {
        delete input[f];
      }
    }
    return fields.length === 1 ? key[fields[0]] : key;
  }

  /**
   * {@link checkModelReparent}, emitting `Store.WebNotFound` when the new parent is missing or unreadable
   * @param model - the model class
   * @param object - the stored object
   * @param input - the sanitized input
   * @param context - the caller context
   */
  protected async checkReparent(model: ModelClass<Model>, object: Model, input: any, context: OperationContext) {
    await this.reportMissingParent(input?.[getParentRelation(model)?.attribute ?? ""], context, () =>
      checkModelReparent(model, object, input, context)
    );
  }

  /**
   * Update a model operation implementation
   *
   * The update data is the request body ({@link getModelInput}). The object is written whole.
   * @returns the updated model instance
   */
  async modelUpdate(): Promise<Model> {
    const { object, input } = await this.authorizeUpdate(useContext<OperationContext>(), "update");
    object["load"](input);
    await saveWhole(object);
    return object;
  }

  /**
   * Load the object of an update or patch and check that the caller may write the input on it
   * @param context - the caller context
   * @param operation - the operation: both ask the model for `update`, `@Restrict` tells them apart
   * @returns the stored object, unchanged, and the sanitized input
   */
  protected async authorizeUpdate(
    context: OperationContext,
    operation: "update" | "patch"
  ): Promise<{ object: Model; input: any }> {
    const { model, pkFields } = context.getExtension<{
      model: ModelClass<Model>;
      pkFields?: string[];
    }>("operationContext");
    const input = sanitizeModelInput(model, await this.getModelInput(context), context);
    // Resolve the PK from the URL params (or the body) using the model's actual PK fields;
    // fall back to "uuid" for legacy operations without pkFields in the context.
    const pk = this.resolveUpdateKey(input, pkFields, context.getParameters() ?? {});
    const object = await this.loadModel(model, pk);
    // Check on the stored object, before any client input is applied
    await this.checkPermission(object, context, "update", model, operation);
    await this.checkReparent(model, object, input, context);
    await checkModelLinks(model, input, context, object);
    // An attribute is replaced by its value: what a client cannot write below it stays
    keepNestedProtected(model, input, object);
    return { object, input };
  }

  /**
   * Get a model operation implementation
   * @param key - the primary key, one argument per key field
   * @returns the model instance
   */
  async modelGet(...key: string[]): Promise<Model> {
    const context = useContext<OperationContext>();
    const { model, pkFields = ["uuid"] } = context.getExtension<{ model: ModelClass<Model>; pkFields?: string[] }>(
      "operationContext"
    );
    const object = await this.loadModel(model, splitKeyArguments(pkFields, key).key);
    await this.checkPermission(object, context, "get", model);
    return object;
  }

  /**
   * Delete a model operation implementation
   * @param key - the primary key, one argument per key field
   */
  async modelDelete(...key: string[]): Promise<void> {
    const object = await this.authorizeDelete(useContext<OperationContext>(), key);
    // Object can decide to not delete but mark as deleted
    await object.delete();
  }

  /**
   * Load the object of a delete and check that the caller may delete it
   * @param context - the caller context
   * @param key - the primary key, one argument per key field
   * @returns the object
   */
  protected async authorizeDelete(context: OperationContext, key: any[]): Promise<Model> {
    const { model, pkFields = ["uuid"] } = context.getExtension<{ model: ModelClass<Model>; pkFields?: string[] }>(
      "operationContext"
    );
    const object = await this.loadModel(model, splitKeyArguments(pkFields, key).key);
    await this.checkPermission(object, context, "delete", model);
    return object;
  }

  /**
   * Check a call the dry mode does not execute like the real one: the object is loaded, the model and its relations
   * are asked, nothing is written
   * @param method - the method of the operation
   * @param args - its arguments
   * @throws what the real call answers to a caller it refuses
   */
  async authorizeDryRun(method: string, args: any[]): Promise<void> {
    const context = useContext<OperationContext>();
    switch (method) {
      case "modelCreate":
        await this.authorizeCreate(context);
        break;
      case "modelUpdate":
      case "modelPatch":
        await this.authorizeUpdate(context, method === "modelPatch" ? "patch" : "update");
        break;
      case "modelDelete":
        await this.authorizeDelete(context, args);
        break;
      case "modelAction":
        await this.authorizeAction(context, args);
        break;
      case "modelBehaviorAction":
        await this.authorizeBehaviorAction(context, args);
        break;
    }
  }

  /**
   * Query models
   *
   * With a field list (`SELECT title, owner.name WHERE ...`) each result only holds the selected fields and the
   * primary key, see {@link queryModelWithPermissions}.
   * @param query - the query string: a WebdaQL filter, optionally with a SELECT field list
   * @param count - also return the total of the query (`total`), when the model allows it
   * @returns the query results
   */
  async modelQuery(query: string, count?: boolean): Promise<any> {
    const context = useContext<OperationContext>();
    const { model } = context.getExtension<{ model: ModelClass }>("operationContext");
    // Set by the transport, never by the client: the parent of a nested route
    const conditioned = context.getExtension<ConditionedQuery>(CONDITIONED_QUERY);
    const { client, condition } =
      conditioned && conditioned.query === query ? conditioned : { client: query, condition: undefined };
    if (query !== undefined && query !== null && typeof query !== "string") {
      throw new WebdaError.BadRequest("Query must be a string");
    }
    return runWithContext(context, () =>
      queryModelWithPermissions(model, client, context, { count: count === true, condition })
    );
  }

  /**
   * Patch a model
   *
   * The partial update data is the request body ({@link getModelInput}): each attribute it holds is written, and
   * nothing else of the object. An attribute is replaced by its value: a client does not name a nested path.
   * @returns the patched model instance
   * @throws BadRequest when a key of the body is a path
   */
  async modelPatch(): Promise<Model> {
    const { object, input } = await this.authorizeUpdate(useContext<OperationContext>(), "patch");
    // The input schema describes attributes: a path would write inside one without being checked against it
    if (Object.keys(input).some(key => key.includes("."))) {
      throw new WebdaError.BadRequest("A patch names attributes, not paths");
    }
    await object.patch(input);
    return object;
  }

  /**
   * Whether an action has an input schema, so it receives its parameters rather than the context
   * @param model - the model class
   * @param action - the action
   * @param action.name - the action name
   * @returns true when `<model>.<action>.input` exists
   */
  protected hasActionInput(model: ModelClass<Model>, action: { name: string }): boolean {
    return !!this.actionInput(`${useModelMetadata(model)?.Identifier}`, action.name);
  }

  /**
   * The `.input` schema of an action, when it describes its parameters
   *
   * A module built before `x-webda-context` expanded an `OperationContext` parameter into the schema: such an
   * action is treated as taking the context only, as before.
   * @param modelKey - model identifier
   * @param name - action name
   * @returns the input schema, undefined when the action takes no input or has an old-style schema
   */
  protected actionInput(modelKey: string, name: string): any {
    const input: any = useApplication().getSchema(`${modelKey}.${name}.input`);
    if (!input || input[ARGUMENTS_KEYWORD]) {
      return input;
    }
    // The expanded OperationContext carries its internal fields
    const expanded = Object.values<any>(input.properties ?? {}).some(
      property => property?.properties?._promises !== undefined
    );
    if (expanded) {
      this.log("WARN", `${modelKey}.${name}.input expands an OperationContext: rebuild the module with webdac`);
      return undefined;
    }
    return input;
  }

  /**
   * Action on a model
   *
   * An instance action receives the primary key fields first (to load the object), then its parameters; a static action its
   * parameters. Actions without an input schema receive the context.
   * @param args - arguments forwarded to the action method
   * @returns the action result
   */
  async modelAction(...args: any[]): Promise<any> {
    const context = useContext<OperationContext>();
    const { model, action, pkFields, object } = await this.authorizeAction(context, args);
    // The action can be exposed under another name than its method
    const handler = action.handler || action.name;
    if (object) {
      // An action may change the object and save it: it runs on its editable form
      const editable = forUpdate(object) as Record<string, any>;
      // With an input schema the arguments follow the uuid (the context included where a parameter asks for it)
      return this.hasActionInput(model, action)
        ? editable[handler](...args.slice(pkFields.length))
        : editable[handler](context);
    }
    // With an input schema the arguments are resolved from it (`callOperation`), the context included where a
    // parameter asks for it; without one the body is passed, sanitized like model input (`__`, `_`, protected
    // and read-only attributes removed); no body: the context
    const modelRecord = model as unknown as Record<string, any>;
    if (this.hasActionInput(model, action)) {
      return modelRecord[handler](...args);
    }
    const resolved = args.length > 0 && !(args[0] instanceof OperationContext);
    return modelRecord[handler](
      ...(resolved ? [sanitizeModelInput(model, args[0], context), ...args.slice(1)] : [context])
    );
  }

  /**
   * Check that the caller may call an action, on the object it names for an instance action
   * @param context - the caller context
   * @param args - the arguments of the operation, the key fields first for an instance action
   * @returns the action, and the object of an instance action
   */
  protected async authorizeAction(
    context: OperationContext,
    args: any[]
  ): Promise<{
    model: ModelClass<Model>;
    action: ModelAction & { name: string };
    pkFields: string[];
    object?: Model;
  }> {
    const {
      model,
      action,
      pkFields = ["uuid"]
    } = context.getExtension<{
      model: ModelClass<Model>;
      action: ModelAction & { name: string };
      pkFields?: string[];
    }>("operationContext");
    if (action.global) {
      // Static action: the model's static canAct is asked without object
      await checkStaticModelPermission(model, context, action.name);
      return { model, action, pkFields };
    }
    // The key fields precede the declared action arguments
    const uuid = splitKeyArguments(pkFields, args).key;
    // A missing object and an object the caller cannot read answer the same NotFound
    const object = await this.loadModel(model, uuid);
    await this.checkPermission(object, context, action.name, model);
    return { model, action, pkFields, object };
  }

  /**
   * Register the input schema of an instance action operation: the primary key and action parameters
   *
   * The key fields come first in `x-webda-arguments`: `modelAction` loads the object with them and passes the rest
   * to the action method.
   * @param modelKey - model identifier
   * @param name - action name
   * @param input - the action `.input` schema (its parameters)
   * @param pkFields - implicit primary key fields
   * @param requireKey - whether the caller must supply the parent key (login MFA uses the session)
   * @returns the registered schema name, `<modelKey>.<name>.request`
   * @throws Error when an action parameter conflicts with a primary key field
   */
  protected actionRequestSchema(
    modelKey: string,
    name: string,
    input: any,
    pkFields: string[] = ["uuid"],
    requireKey = true
  ): string {
    const conflict = pkFields.find(field => input.properties?.[field] !== undefined);
    if (conflict) {
      // The uuid identifies the object: a parameter with the same name would receive it, or break the schema
      throw new Error(
        `${modelKey}.${name}: parameter "${conflict}" conflicts with the object primary key, rename the action parameter`
      );
    }
    const schemaName = `${modelKey}.${name}.request`;
    const request: any = {
      ...input,
      type: "object",
      properties: { ...Object.fromEntries(pkFields.map(field => [field, { type: "string" }])), ...input.properties },
      required: [...(requireKey ? pkFields : []), ...(input.required ?? [])],
      [ARGUMENTS_KEYWORD]: [...pkFields, ...(input[ARGUMENTS_KEYWORD] ?? Object.keys(input.properties ?? {}))]
    };
    registerSchema(schemaName, request, true);
    // Always register in the app schema map (the global registry is process-wide) so getSchema() finds it
    useApplication().getSchemas()[schemaName] = request;
    return schemaName;
  }

  /**
   * The other DomainService excluding a model by name (`"!<identifier>"` in its `models` parameter) for every service:
   * the ones with {@link DomainService.ownExclusions} are not asked
   *
   * The services are resolved one after the other: the configuration tells what the ones not created yet exclude.
   * @param identifier - model identifier
   * @returns the name of the service, undefined when none excludes the model
   */
  protected getExcludingService(identifier: string): string | undefined {
    const core = useCore();
    const configuration = core.getConfiguration();
    const services = core.getServices();
    return [...new Set([...Object.keys(services), ...Object.keys(configuration)])].find(name => {
      if (name === this.getName()) {
        return false;
      }
      const service = services[name];
      const type: any = service?.constructor ?? core["moddas"][name];
      if ((type !== DomainService && !(type?.prototype instanceof DomainService)) || type.ownExclusions) {
        return false;
      }
      return service
        ? (service as DomainService).parameters.isExcluded(identifier)
        : excludesModel(configuration[name].models, identifier);
    });
  }

  /**
   * Whether a model has its short name for itself: the ones of the framework are left out of an application with its
   * own namespace, unless listed by name in the `models` parameter and not replaced by a model of the application
   * @param identifier - model identifier
   * @returns true when it can be exposed under its short name
   */
  protected ownsItsName(identifier: string): boolean {
    return (
      this.app.isFinalModel(identifier) ||
      (this.parameters.isExplicitlyIncluded(identifier) && this.app.getReplacingModel(identifier) === undefined)
    );
  }

  /**
   * Warn about the names of the `models` parameter that have no effect: an exclusion that matches nothing leaves the
   * model exposed
   */
  protected checkModelNames(): void {
    const app = useApplication<Application>();
    const models = app.getModels();
    const known = new Set(Object.keys(models).filter(id => models[id]));
    for (const id of [...known]) {
      known.add(useModelMetadata(models[id])?.Identifier ?? id);
    }
    for (const entry of this.parameters.models!) {
      const excluded = entry.startsWith("!");
      const name = excluded ? entry.substring(1) : entry;
      if (entry === "*") continue;
      const identifier = app.resolveWebdaObjectName("models", name);
      const replacing = app.getReplacingModel(identifier);
      const effect = excluded ? "it excludes nothing" : "it exposes nothing";
      if (!known.has(identifier)) {
        const short = name.split("/").pop()!.toLowerCase();
        const similar = [...known].filter(id => id.split("/").pop()!.toLowerCase() === short).sort();
        this.log(
          "WARN",
          `'${entry}' in the models of ${this.getName()} matches no model, ${effect}${similar.length ? `. Did you mean ${similar.join(" or ")}?` : ""}`
        );
      } else if (replacing) {
        this.log(
          "WARN",
          `'${entry}' in the models of ${this.getName()} is replaced by ${replacing} in this application, ${effect}: name ${replacing} instead`
        );
      }
    }
  }

  /**
   * Whether a model may be exposed: models of {@link INTERNAL_MODELS} and their subclasses, those of
   * {@link BASE_MODELS} and the ones another DomainService excludes need an explicit listing in the `models` parameter,
   * and a model `@Restrict` leaves nothing of is never exposed
   * @param model - model class
   * @param identifier - model identifier
   * @returns true when the model may be exposed
   */
  isExposable(model: any, identifier: string): boolean {
    if (isModelRestricted(model)) {
      if (this.parameters.isExplicitlyIncluded(identifier)) {
        this.log("WARN", `${identifier} is listed in models but its @Restrict keeps it out of the domain`);
      }
      return false;
    }
    if (this.parameters.isExplicitlyIncluded(identifier)) {
      return true;
    }
    if (isInternalModel(model) || BASE_MODELS.includes(identifier)) {
      return false;
    }
    const excluding = this.getExcludingService(identifier);
    if (excluding && !this.excludedElsewhere.has(identifier)) {
      this.excludedElsewhere.add(identifier);
      this.log(
        "WARN",
        `${identifier} is not exposed by ${this.getName()}: ${excluding} excludes it, list it by name in the models of ${this.getName()} to expose it`
      );
    }
    return !excluding;
  }

  /**
   * Warn when a model has the name of another exposed model: they share their operations and their routes
   * @param modelKey - the model
   * @param names - its short identifier and its plural
   * @param exposed - the model exposed under each name, completed with this one
   * @param models - the models of the application
   */
  protected checkExposedNames(
    modelKey: string,
    names: string[],
    exposed: Map<string, string>,
    models: Record<string, any>
  ): void {
    const shared = names.find(name => {
      const other = exposed.get(name);
      return other && models[other] !== models[modelKey];
    });
    if (shared) {
      this.log(
        "WARN",
        `Models ${exposed.get(shared)} and ${modelKey} are both exposed as '${shared}': one replaces ` +
          "the operations and the routes of the other, change the Identifier or the Plural of one of them"
      );
    }
    names.filter(name => !exposed.has(name)).forEach(name => exposed.set(name, modelKey));
  }

  /**
   * Add operations for all exposed models
   * @returns the result
   */
  initOperations(): void {
    super.initOperations();
    this.checkModelNames();

    if (!this.parameters.operations) {
      return;
    }

    const app = (this.app = <Application>(<any>useApplication()));

    // Add default schemas - used for operation parameters validation
    const appSchemas = app.getSchemas();
    for (const [name, schema] of Object.entries<any>(DomainService.schemas)) {
      if (!hasSchema(name)) {
        registerSchema(name, schema);
      }
      // Register schemas in application schema registry so that
      // resolveArguments can find them for typed parameter extraction.
      appSchemas[name] ??= schema;
    }

    const models = app.getModels();
    checkModelRestrictions(Object.values(models));
    const exposed = new Map<string, string>();
    for (const modelKey in models) {
      const model = models[modelKey];
      if (!model) {
        continue;
      }
      const Metadata = useModelMetadata(model);
      if (!Metadata) {
        continue;
      }
      // Skip if not exposed or not included
      if (!this.parameters.isIncluded(Metadata.Identifier)) {
        continue;
      }

      // Overlap object are hidden by design
      if (!this.ownsItsName(Metadata.Identifier)) {
        continue;
      }
      // Authentication state models (and subclasses) are internal unless explicitly listed
      if (!this.isExposable(model, Metadata.Identifier)) {
        continue;
      }
      if (!hasModelPermissionCheck(model)) {
        this.log(
          "WARN",
          `${Metadata.Identifier} is exposed but denies every request: define static canAct (or the instance canAct)`
        );
      } else if (!hasStaticPermissionCheck(model)) {
        // Instance form only: static actions are asked without object, so the base static refuses them all
        const statics = Object.keys(Metadata.Actions).filter(
          name => Metadata.Actions[name]?.global && !isModelRestricted(model, name)
        );
        if (statics.length) {
          this.log(
            "WARN",
            `${Metadata.Identifier} defines only the instance canAct: its static actions (${statics.join(", ")}) are always refused, define static canAct`
          );
        }
      }
      const below = getInstanceRuleBelowStatic(model);
      if (below) {
        this.log(
          "WARN",
          `${Metadata.Identifier}: the instance canAct of ${below.instance.name} is under the static canAct of ${below.static.name}, an action needs both to allow it. To decide alone, write the rule as static canAct(context, action, object) in ${below.instance.name}`
        );
      }
      const skipped = getInstanceRuleSkippedBySuper(model);
      if (skipped) {
        this.log(
          "WARN",
          `${Metadata.Identifier}: super.canAct in the static canAct of ${skipped.static.name} is the one of ${skipped.super.name}, the instance canAct of ${skipped.instance.name} may not be asked. Call object.canAct(context, action) to ask it`
        );
      }
      const property = hasStaticPermissionCheck(model) && getPropertyRule(model);
      if (property) {
        this.log(
          "WARN",
          `${Metadata.Identifier}: the instance canAct of ${property.name} seems to be a property, an action needs both this one and the static canAct to allow it. As a method, it is not asked when a static canAct is below it or in the same class: move its rule there first`
        );
      }
      const shortId = Metadata.Identifier.split("/").pop()!;
      const plural = Metadata.Plural;
      this.checkExposedNames(modelKey, [shortId, plural], exposed, models);
      const naming = this.parameters.operationNaming ?? "mixed";
      const itemModelName = naming === "plural" ? plural : shortId;
      const queryModelName = naming === "singular" ? shortId : plural;
      // A model compiled without schema (an abstract class, a model of a test) takes and answers anything
      const modelSchema = app.getSchema(modelKey) ? modelKey : "void";
      const modelInput = modelSchema === "void" ? "void" : modelSchema + "?";
      if (modelSchema === "void") {
        this.log(
          "WARN",
          `${modelKey} has no schema: its operations do not validate their input, build the application`
        );
      }
      const actionsName = Object.keys(Metadata.Actions);
      // Generated operations an action replaces or `@Restrict` keeps out of the domain, and the creation of an
      // abstract class
      const isGenerated = (name: string) =>
        !actionsName.includes(name) &&
        !isModelRestricted(model, name) &&
        !(name === "create" && Metadata.Abstract === true);

      // Build primary key schema for this model
      const pkSchemaName = `${modelKey}.primaryKey`;
      const pkFields = Metadata.PrimaryKey || ["uuid"];
      const pkSchema: any = { type: "object", properties: {}, required: pkFields };
      for (const field of pkFields) {
        pkSchema.properties[field] = { type: "string" };
      }
      if (!hasSchema(pkSchemaName)) {
        registerSchema(pkSchemaName, pkSchema);
      }
      // Always register in the app schema map (the global registry is process-wide) so getSchema() finds it
      appSchemas[pkSchemaName] ??= pkSchema;

      // Build query result schema for this model
      const queryResultSchemaName = `${modelKey}.queryResult`;
      const queryResultSchema: any = {
        type: "object",
        properties: {
          continuationToken: { type: "string" },
          results: {
            type: "array",
            description: QUERY_RESULTS_DESCRIPTION,
            items: { $ref: `#/definitions/${modelKey}` }
          },
          total: structuredClone(QUERY_TOTAL_SCHEMA)
        }
      };
      if (!hasSchema(queryResultSchemaName)) {
        registerSchema(queryResultSchemaName, queryResultSchema);
      }
      appSchemas[queryResultSchemaName] ??= queryResultSchema;

      // URL path segments for the model's primary key (e.g. "{slug}" or
      // "{follower}/{following}"). Named after the real PK fields so the router
      // exposes them in context.getParameters() under matching names, which is
      // what the pkSchema validation and modelGet/Update/Delete expect.
      const pkPath = pkFields.map(f => `{${String(f)}}`).join("/");

      // CRUD operations
      ["create", "update"].filter(isGenerated).forEach(k => {
        k = k.substring(0, 1).toUpperCase() + k.substring(1);
        const id = `${itemModelName}.${k}`;
        registerOperation(id, {
          service: this.getName(),
          method: k === "Create" ? "modelCreate" : "modelUpdate",
          input: modelInput,
          output: modelSchema,
          summary: k === "Create" ? `Create a new ${shortId}` : `Update a ${shortId}`,
          tags: [shortId],
          rest: { method: k === "Create" ? "post" : "put", path: k === "Create" ? "" : pkPath },
          context: {
            model,
            pkFields
          }
        });
      });
      ["delete", "get"].filter(isGenerated).forEach(k => {
        k = k.substring(0, 1).toUpperCase() + k.substring(1);
        const id = `${itemModelName}.${k}`;
        registerOperation(id, {
          service: this.getName(),
          method: `model${k}`,
          input: pkSchemaName,
          output: k === "Get" ? modelSchema : "void",
          summary: `${k === "Delete" ? "Delete" : "Retrieve"} a ${shortId}`,
          tags: [shortId],
          rest: { method: k === "Delete" ? "delete" : "get", path: pkPath },
          context: {
            model,
            pkFields
          }
        });
      });
      if (isGenerated("query")) {
        const id = `${queryModelName}.Query`;
        registerOperation(id, {
          service: this.getName(),
          method: "modelQuery",
          input: "searchRequest",
          output: queryResultSchemaName,
          summary: `Query ${plural}`,
          tags: [shortId],
          rest: { method: this.parameters.queryMethod!.toLowerCase() as "put" | "get", path: "" },
          context: {
            model
          }
        });
      }
      // Add patch
      if (!actionsName.includes("update") && !isModelRestricted(model, "patch")) {
        const id = `${itemModelName}.Patch`;
        registerOperation(id, {
          service: this.getName(),
          method: "modelPatch",
          input: modelInput,
          output: modelSchema,
          summary: `Patch a ${shortId}`,
          tags: [shortId],
          rest: { method: "patch", path: pkPath },
          context: {
            model,
            pkFields
          }
        });
      }
      // Add all operations for Actions
      const actions = Metadata.Actions;
      const access = new ActionAccessResolver(shortId, model, Metadata.ActionsAccess === true);
      MODEL_OPERATIONS.filter(k => actionsName.includes(k) && !isModelRestricted(model, k)).forEach(name =>
        access.checkDomainOperation(name, actions[name])
      );
      Object.keys(actions)
        .filter(k => !["create", "update", "delete", "get", "query"].includes(k) && !isModelRestricted(model, k))
        .forEach(name => {
          const id = `${itemModelName}.${name.substring(0, 1).toUpperCase() + name.substring(1)}`;
          const info: any = {
            service: this.getName(),
            method: `modelAction`,
            id
          };
          // An instance action with parameters receives them after the object uuid; without schema: the context
          const actionInput = this.actionInput(modelKey, name);
          if (!app.getSchema(`${modelKey}.${name}.input`)) {
            reportMissingInputSchema(
              id,
              actions[name].global ? (model as any)[name] : model.prototype?.[name],
              `${modelKey}.${name}.input`,
              app.isModuleClass(model)
            );
          }
          info.input = actions[name].global
            ? actionInput
              ? `${modelKey}.${name}.input`
              : "void"
            : actionInput
              ? this.actionRequestSchema(modelKey, name, actionInput, pkFields)
              : pkSchemaName;
          // Only compiled for an action that returns something
          info.output = app.getSchema(`${modelKey}.${name}.output`) ? `${modelKey}.${name}.output` : "void";
          info.context = {
            model,
            pkFields,
            action: { ...actions[name], name }
          };
          info.summary =
            actions[name].summary ?? `${name.substring(0, 1).toUpperCase() + name.substring(1)} on ${shortId}`;
          info.description = actions[name].description;
          info.tags = [shortId];
          const options = access.resolve(name, actions[name]);
          Object.assign(info, options);
          const hint = options.rest || {};
          const method = (hint.method || actions[name].methods?.[0] || actions[name].method || "PUT").toLowerCase();
          let path = hint.path ?? (actions[name].global ? name : `${pkPath}/${name}`);
          if (!actions[name].global && hint.path !== undefined) {
            const missing = pkFields.filter(field => !path.includes(`{${field}}`));
            if (missing.length) path = missing.map(field => `{${field}}`).join("/") + "/" + path;
          }
          info.context.restPath = path;
          info.rest = options.rest !== false && {
            method,
            path: bindRestInput(path, method, app.getSchema(info.input), hint.body).path,
            ...(hint.body ? { body: hint.body } : {})
          };
          registerOperation(id, info);
        });

      this.reportActionAccess(access);

      this.addBehaviorOperations(model as any, Metadata, itemModelName);
    }
  }

  /**
   * Register one operation per declared action on every Behavior attribute of
   * the model. Operation ids follow the `<Model>.<Attribute>.<Action>` shape
   * so transports can discover them with the same lookup logic used for
   * model-level operations.
   *
   * `<Attribute>` is the {@link operationIdSegment} of the attribute name; the
   * REST path and the dispatch context keep the real name.
   *
   * The actual dispatch is deferred to `modelBehaviorAction`. This method
   * only wires the registry entries — it does not invoke behaviors.
   *
   * @param model - the model class owning the behavior attribute
   * @param Metadata - the model metadata blob (with Relations.behaviors)
   * @param name - the model's short identifier (e.g. "User")
   */
  addBehaviorOperations(model: ModelClass<Model>, Metadata: any, name: string) {
    const app = useApplication<Application>();
    const pkFields: string[] = Metadata.PrimaryKey?.length ? Metadata.PrimaryKey : ["uuid"];
    const pkPath = pkFields.map(field => `{${field}}`).join("/");
    const segments = new Map<string, string>();
    (Metadata.Relations?.behaviors || []).forEach((behaviorRel: { attribute: string; behavior: string }) => {
      const behaviorMeta = app.getBehaviorMetadata(behaviorRel.behavior);
      if (!behaviorMeta) {
        return;
      }
      // The id keeps only the letters of the attribute (`_outputs` gives `Outputs`): two attributes can give the same
      const attributeCap = operationIdSegment(behaviorRel.attribute);
      if (segments.has(attributeCap)) {
        throw new Error(
          `${name}: behavior attributes "${segments.get(attributeCap)}" and "${behaviorRel.attribute}" both give the operation id ${name}.${attributeCap}, rename one of them`
        );
      }
      segments.set(attributeCap, behaviorRel.attribute);
      const access = new ActionAccessResolver(
        `${name}.${behaviorRel.attribute}`,
        behaviorClass(model, behaviorRel.attribute),
        behaviorMeta.ActionsAccess === true
      );
      Object.keys(behaviorMeta.Actions || {}).forEach(actionName => {
        if (isModelRestricted(model, `${behaviorRel.attribute}.${actionName}`)) {
          return;
        }
        const actionCap = actionName.substring(0, 1).toUpperCase() + actionName.substring(1);
        const id = `${name}.${attributeCap}.${actionCap}`;
        const inputSchema = `${behaviorRel.behavior}.${actionName}.input`;
        const outputSchema = `${behaviorRel.behavior}.${actionName}.output`;
        const actionMeta = (behaviorMeta.Actions || {})[actionName] || {};
        const options = access.resolve(actionName, actionMeta);
        const restHint = options.rest || {};
        const route = restHint.path ?? restHint.route;
        const method = (restHint.method ?? actionMeta.methods?.[0] ?? "PUT").toLowerCase() as
          "get" | "post" | "put" | "delete" | "patch";
        let path: string;
        if (route === "." || route?.startsWith(".{?")) {
          // The bare attribute path, with the query parameters the action declares
          path = `${pkPath}/${behaviorRel.attribute}${route.slice(1)}`;
        } else if (route !== undefined && route !== "") {
          path = `${pkPath}/${behaviorRel.attribute}/${route}`;
        } else {
          path = `${pkPath}/${behaviorRel.attribute}.${actionName}`;
        }
        let input: any = hasSchema(inputSchema) ? app.getSchema(inputSchema) : undefined;
        if (!input) {
          const clazz = behaviorClass(model, behaviorRel.attribute);
          reportMissingInputSchema(
            id,
            clazz?.prototype?.[actionName],
            inputSchema,
            isCompiledBehavior(behaviorMeta.Import, clazz)
          );
        }
        // Older hand-written behavior schemas included the implicit parent uuid themselves.
        if (input?.properties?.uuid && pkFields.length === 1 && pkFields[0] === "uuid") {
          input = {
            ...input,
            properties: { ...input.properties },
            required: input.required?.filter((p: string) => p !== "uuid")
          };
          delete input.properties.uuid;
          if (input[ARGUMENTS_KEYWORD])
            input[ARGUMENTS_KEYWORD] = input[ARGUMENTS_KEYWORD].filter((p: string) => p !== "uuid");
        }
        const requestSchema = this.actionRequestSchema(
          `${Metadata.Identifier}.${behaviorRel.attribute}`,
          actionName,
          input ?? { type: "object", properties: {} },
          pkFields,
          behaviorRel.behavior !== "Webda/MFA" ||
            useBehaviorParameters(model, behaviorRel.attribute, MFA).purpose !== "login"
        );
        registerOperation(id, {
          service: this.getName(),
          method: "modelBehaviorAction",
          input: requestSchema,
          output: hasSchema(outputSchema) ? outputSchema : "void",
          summary: `${actionCap} on ${name}.${behaviorRel.attribute}`,
          tags: [name],
          ...options,
          rest: options.rest !== false && {
            method,
            path: bindRestInput(path, method, app.getSchema(requestSchema), restHint.body).path,
            ...(restHint.body ? { body: restHint.body } : {})
          },
          context: {
            model,
            pkFields,
            restPath: path,
            attribute: behaviorRel.attribute,
            behavior: behaviorRel.behavior,
            action: actionName
          }
        });
      });
      this.reportActionAccess(access);
    });
  }

  /**
   * Warn once about the module of a class that misses the access options of its actions
   * @param access - the options of the class
   */
  private reportActionAccess(access: ActionAccessResolver): void {
    const message = access.report();
    if (message) this.log("WARN", message);
  }

  /**
   * Load the parent by its resolved key, check the dotted behavior permission, and forward the typed arguments.
   * Login MFA keeps its own pending-session lifecycle checks.
   * @param args - parent key fields followed by method parameters in declaration order
   * @returns the behavior method's return value
   */
  async modelBehaviorAction(...args: any[]): Promise<any> {
    const { behavior, action, parameters } = await this.authorizeBehaviorAction(useContext<OperationContext>(), args);
    return behavior[action](...parameters);
  }

  /**
   * Load the parent of a behavior action and check that the caller may call the action on it
   * @param context - the caller context
   * @param args - parent key fields followed by method parameters in declaration order
   * @returns the behavior, the method to call and its parameters
   */
  protected async authorizeBehaviorAction(
    context: OperationContext,
    args: any[]
  ): Promise<{ behavior: any; action: string; parameters: any[] }> {
    const {
      model,
      attribute,
      action,
      pkFields = ["uuid"]
    } = context.getExtension<{
      model: ModelClass<Model>;
      attribute: string;
      action: string;
      pkFields?: string[];
    }>("operationContext");

    // Registered requests put the key fields first. Keep accepting direct/legacy calls that carry only the
    // method arguments and supply the parent uuid through the context.
    const operationId = context.getExtension<string>("operation");
    const opInput = operationId ? useInstanceStorage().operations?.[operationId]?.input : undefined;
    const inputSchema = typeof opInput === "string" ? useApplication().getSchema(opInput) : undefined;
    const propNames = inputSchema?.properties ? Object.keys(inputSchema.properties) : [];
    const hasKeyArguments = pkFields.every((field, index) => propNames[index] === field);
    const passArgs = hasKeyArguments ? args.slice(pkFields.length) : args;

    // Every transport carries the key in the registered request; legacy direct calls may put it in parameters.
    let uuid: any = pkFields.length === 1 ? context.getParameters()[pkFields[0]] : undefined;
    if (uuid === undefined) {
      uuid = hasKeyArguments
        ? pkFields.length === 1
          ? args[0]
          : Object.fromEntries(pkFields.map((field, i) => [field, args[i]]))
        : (await context.getInput().catch(() => undefined))?.uuid;
    }
    // A missing parent and a parent the caller cannot read answer the same NotFound
    const loginMfa = useLoginMfa(useModelMetadata(model).Identifier, attribute);
    let instance: any;
    if (loginMfa) {
      // Pending sessions may access only their own configured login attribute. Its lifecycle checks the action.
      const session = context.getSession();
      const userId = session.userId;
      if (!userId || (uuid !== undefined && uuid !== userId)) {
        throw new WebdaError.Unauthorized("Own login MFA required");
      }
      instance = await runAsSystem(() => model.ref(userId).get());
      if (
        isInstanceRestricted(instance, `${attribute}.${action}`, model) ||
        !(await isUnderParents(model, instance, this.takeRouteParents(context)))
      ) {
        throw new WebdaError.NotFound(NOT_FOUND_MESSAGE);
      }
    } else {
      instance = await this.loadModel(model, uuid);
      await this.checkPermission(instance, context, `${attribute}.${action}`, model);
    }

    // Read through the editable form: a save of the model by the behavior writes what the behavior changed
    const behaviorInstance = forUpdate(instance)[attribute];
    if (!behaviorInstance || typeof behaviorInstance[action] !== "function") {
      throw new WebdaError.NotFound(`Behavior method ${attribute}.${action} not found`);
    }

    return { behavior: behaviorInstance, action, parameters: passArgs };
  }
}
