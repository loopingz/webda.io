import {
  checkModelLinks,
  checkModelParent,
  checkModelPermission,
  checkModelReparent,
  checkOperationMfa,
  checkOperationPermission,
  checkParentPresence,
  createModel,
  getAuthorizerOptions,
  getParentRelation,
  hasSchema,
  isOperationCallEnabled,
  isOperationEnabled,
  keepNestedProtected,
  listOperationAuthorizers,
  loadModelForAction,
  modelKeyInput,
  InputTimeout,
  prepareCreateInput,
  refreshSessionRoles,
  sanitizeModelInput,
  sanitizeModelText,
  scopeAuthorizer,
  scopeMatches,
  useInstanceStorage,
  useModelMetadata,
  validateOperationInput,
  WebdaError,
  waitCoreEvent,
  useRepository,
  saveWhole
} from "@webda/core";
import type { AuthorizationStep, OperationContext, OperationDefinition } from "@webda/core";
import type { ModelGraph } from "@webda/compiler";
import { useLog } from "@webda/workout";
import { GraphQLError } from "graphql";
import { randomUUID } from "node:crypto";

/**
 * Return the GraphQL error of a refused mutation
 * @returns the GraphQL error of a refused mutation
 */
function permissionDenied(): GraphQLError {
  return new GraphQLError("Permission denied", {
    extensions: {
      code: "PERMISSION_DENIED"
    }
  });
}

/**
 * Return the GraphQL error of a missing object, also used for an object the caller may not read
 * @returns the GraphQL error of a missing object, also used for an object the caller may not read
 */
export function notFound(): GraphQLError {
  return new GraphQLError("Object not found", {
    extensions: {
      code: "NOT_FOUND"
    }
  });
}

/**
 * Run a core permission check, turning its WebdaErrors into the GraphQL errors of this module
 * @param check - the core check
 * @returns what the check returns
 */
export async function asGraphQL<T>(check: () => Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (err) {
    if (WebdaError.isNotFound(err)) {
      throw notFound();
    }
    if (err instanceof WebdaError.Forbidden || err instanceof WebdaError.Unauthorized) {
      throw permissionDenied();
    }
    throw err;
  }
}

/**
 * The GraphQL error of a failed operation: NotFound → NOT_FOUND, Forbidden/Unauthorized → PERMISSION_DENIED,
 * BadRequest → BAD_USER_INPUT (with the `details` REST answers, e.g. the validation errors), like any other error
 * that is a 400 over REST; any other 4xx WebdaError keeps its message (OPERATION_REFUSED), InputTimeout → BUSY
 * and SessionUnverified → SESSION_UNVERIFIED (can pass later); everything else is logged and reported as a generic INTERNAL_SERVER_ERROR so internal details
 * never reach the client. The error carries the id it was logged with (`extensions.id`)
 * @param err - what the operation threw
 * @returns the error to report
 */
export function operationError(err: unknown): GraphQLError {
  if (err instanceof GraphQLError) {
    return err;
  }
  if (WebdaError.isNotFound(err)) {
    return notFound();
  }
  if (err instanceof WebdaError.Forbidden || err instanceof WebdaError.Unauthorized) {
    return permissionDenied();
  }
  if (err instanceof WebdaError.BadRequest) {
    return new GraphQLError(err.message, {
      extensions: { code: "BAD_USER_INPUT", ...(err.details === undefined ? {} : { details: err.details }) }
    });
  }
  if (WebdaError.isClientError(err)) {
    // The errors of the stores and of the queries (cost, scan, page token) are no WebdaError
    const code =
      err.getResponseCode() === 400 && !(err instanceof WebdaError.CodeError) ? "BAD_USER_INPUT" : "OPERATION_REFUSED";
    return new GraphQLError(err.message, { extensions: { code } });
  }
  if (err instanceof InputTimeout || err instanceof WebdaError.SessionUnverified) {
    return new GraphQLError(err.message, { extensions: { code: err.getCode() } });
  }
  const id = randomUUID();
  useLog("ERROR", `GraphQL operation failed (error ${id}):`, err);
  return new GraphQLError("Internal server error", { extensions: { code: "INTERNAL_SERVER_ERROR", id } });
}

/**
 * The error a client may read for an error of a result. What a resolver or a subscription threw that is not a
 * GraphQLError goes through {@link operationError}, as an HTTP error would over REST; the errors GraphQL itself
 * reports (syntax, validation, input coercion) are about the request, wrap no other error, and are kept
 * @param err - an error of an execution result
 * @returns the error to send
 */
export function clientError(err: GraphQLError): GraphQLError {
  const cause = err.originalError;
  if (!cause || cause instanceof GraphQLError) {
    return err;
  }
  const safe = operationError(cause);
  return new GraphQLError(safe.message, { nodes: err.nodes, path: err.path, extensions: safe.extensions });
}

/**
 * The GraphQL error of a failed model operation (`<Model>.Create`, `.Update`, `.Delete`): an existing key is a
 * CONFLICT, anything else is mapped by {@link operationError}
 * @param err - what the operation threw
 * @returns the error to report
 */
export function modelOperationError(err: unknown): GraphQLError {
  if (err instanceof WebdaError.Conflict) {
    return new GraphQLError("Object already exists", { extensions: { code: "CONFLICT" } });
  }
  return operationError(err);
}

/**
 * Validate the input of a model mutation against the model schema, like the model operation does over REST: the
 * same schema (the Input schema, required properties ignored as for `<Model>.Create` and `.Update`), the same
 * validator and the same error
 *
 * Only used when no DomainService exposes the model: otherwise the mutation calls the model operation itself.
 * @param model - model class
 * @param action - "Create" or "Update", named in the error
 * @param input - the input, its texts sanitized
 * @throws GraphQLError BAD_USER_INPUT with the validation errors in `extensions.details`
 */
export function validateModelInput(model: any, action: string, input: any): void {
  let identifier: string | undefined;
  try {
    identifier = useModelMetadata(model)?.Identifier;
  } catch {
    // Not a registered model: no schema to validate against
  }
  if (!identifier || !hasSchema(identifier)) {
    return;
  }
  try {
    validateOperationInput(`${identifier.split("/").pop()}.${action}`, `${identifier}?`, input);
  } catch (err) {
    throw operationError(err);
  }
}

/**
 * Find the operation a DomainService registered for a model CRUD method, whatever its naming (`Memo.Get`,
 * `Memos.Query`)
 * @param model - model class
 * @param method - the DomainService method of the operation
 * @returns the operation id, or undefined when not registered
 */
export function findModelOperation(model: any, method: string): string | undefined {
  const operations: Record<string, any> = useInstanceStorage().operations!;
  return Object.keys(operations).find(
    name => operations[name].method === method && operations[name].context?.model === model
  );
}

/**
 * Return the operation id GraphQL checks for a model CRUD action
 * @param model - model class
 * @param action - CRUD action ("get", "query", "create", "update", "delete")
 * @returns the registered id, or one made of the name of the class when there is none
 */
export function getModelOperationId(model: any, action: string): string {
  const name = action.charAt(0).toUpperCase() + action.slice(1);
  return findModelOperation(model, `model${name}`) ?? `${model.name}.${name}`;
}

/**
 * Enforce MFA pending guard, operation permission/MFA freshness, token scopes, and registered OperationAuthorizers
 * for a model CRUD action
 * @param model - model class
 * @param context - caller context
 * @param action - CRUD action ("get", "query", "create", "update", "delete")
 * @param input - optional input payload passed to authorizers
 * @param step - the part of the authorizers to ask, all of them by default: `access` before the input is sanitized
 * @param renewal - true to ask again for a subscription still delivering
 */
export async function enforceModelOperationPermission(
  model: any,
  context: any,
  action: string,
  input: any,
  step?: AuthorizationStep,
  renewal?: boolean
): Promise<void> {
  try {
    useInstanceStorage();
  } catch {
    return;
  }
  await enforceOperation(getModelOperationId(model, action), context, input, step, renewal);
}

/**
 * Check an operation GraphQL serves itself, as {@link enforceModelOperationPermission} does for a model: its feature
 * flag, then the caller. An operation that is not registered is still submitted to the scopes and the authorizers
 * @param primaryId - the operation id
 * @param context - caller context
 * @param input - the input handed to the authorizers
 * @param step - the part of the authorizers to ask, all of them by default
 * @param renewal - true to ask again for a subscription still delivering
 * @throws GraphQLError NOT_FOUND when disabled, PERMISSION_DENIED when refused, or the error of an authorizer
 */
export async function enforceOperation(
  primaryId: string,
  context: any,
  input: any,
  step?: AuthorizationStep,
  renewal?: boolean
): Promise<void> {
  const session = context.getSession?.();
  const op =
    useInstanceStorage().operations?.[primaryId] ??
    ({ id: primaryId, input: "void", output: "void" } as OperationDefinition);
  const opContext: OperationContext = Object.assign(Object.create(context), {
    isGlobalContext: () => false,
    getSession: () => session
  });
  // A disabled operation cannot be told apart from a missing one: checked first, and reported, like core
  // checkOperation. A renewal is not a new call
  if (!(await (renewal ? isOperationEnabled : isOperationCallEnabled)(opContext, primaryId, op))) {
    throw notFound();
  }
  try {
    await checkModelOperation(opContext, primaryId, op, input, step, renewal);
  } catch (err) {
    // A renewal is not a new call
    if (!renewal) {
      await waitCoreEvent("Webda.OperationRefused", {
        context: opContext,
        operationId: primaryId,
        error: err as Error
      });
    }
    throw err;
  }
}

/**
 * Check an enabled model operation: pending MFA, MFA freshness, permission, token scopes and authorizers
 * @param opContext - caller context
 * @param primaryId - the operation id
 * @param op - the operation
 * @param input - the input handed to the authorizers
 * @param step - the part of the authorizers to ask, all of them by default
 * @param renewal - true to ask again for a subscription still delivering
 * @throws GraphQLError PERMISSION_DENIED, or the error of an authorizer
 */
async function checkModelOperation(
  opContext: OperationContext,
  primaryId: string,
  op: OperationDefinition,
  input: any,
  step?: AuthorizationStep,
  renewal?: boolean
): Promise<void> {
  const session: any = opContext.getSession();
  if (session?.mfa === "pending") {
    throw permissionDenied();
  }
  try {
    checkOperationMfa(opContext, primaryId, op);
  } catch (err) {
    // Told apart from a refusal, as the operation tells it: the client can verify again
    throw operationError(err);
  }
  await refreshSessionRoles(opContext);
  if (
    !checkOperationPermission(opContext, primaryId, op) ||
    (session?.scopes !== undefined && !scopeMatches(session.scopes, primaryId))
  ) {
    throw permissionDenied();
  }
  const call = { input, probe: false, ...(renewal ? { renewal } : {}) };
  for (const authorizer of listOperationAuthorizers()) {
    const options = getAuthorizerOptions(authorizer, call, step);
    if (authorizer === scopeAuthorizer || !options) continue;
    if ((await authorizer(opContext, primaryId, op, options)) !== true) {
      throw permissionDenied();
    }
  }
}

/**
 * The key of an object as the operation authorizers receive it: one value per key field, under the field names, like
 * on the other transports
 * @param model - model class
 * @param key - a key of the model: scalar, key fields or string form
 * @returns the key fields, empty when `key` is not a key of the model
 */
export function keyInputOf(model: any, key: unknown): Record<string, unknown> {
  return modelKeyInput(model, key) ?? {};
}

/**
 * Whether two keys of a model address the same object, whatever their form (scalar, key fields, string form)
 * @param model - the model class
 * @param a - a key
 * @param b - another key
 * @returns true when both are the key of the same object
 */
export function sameKey(model: any, a: unknown, b: unknown): boolean {
  try {
    const repository = useRepository(model);
    return repository.getUID(a) === repository.getUID(b);
  } catch {
    return false;
  }
}

/**
 * Load an object for an action as the caller, with the core rules (the model's static `canAct`, deny by default): a
 * missing object and an object the caller may not read answer the same NOT_FOUND error; an object the caller may
 * read but not act on answers PERMISSION_DENIED
 * @param model - model class
 * @param uuid - primary key
 * @param context - request context
 * @param action - the action ("get", "update", "delete"...)
 * @returns the object
 */
export async function loadForAction(model: any, uuid: any, context: any, action: string): Promise<any> {
  await enforceModelOperationPermission(model, context, action, keyInputOf(model, uuid));
  return asGraphQL(() => loadModelForAction(model, uuid, context, action));
}

/**
 * Whether a model attribute is part of the generated GraphQL input type: a behavior attribute can only be changed
 * through the behavior's own actions. `@readOnly` and `@serverOnly` attributes are not in the input schema
 * @param attribute - attribute name
 * @param graph - relations of the model
 * @returns true when clients may send it
 */
export function isInputAttribute(attribute: string, graph?: ModelGraph): boolean {
  return !(graph?.behaviors ?? []).some(b => b.attribute === attribute);
}

/**
 * Sanitize the texts of the input of a mutation with the modes of the model
 * @param model - model class
 * @param input - client input
 * @param context - request context, whose Markdown texts share a budget
 * @returns the sanitized input
 * @throws GraphQLError BAD_USER_INPUT for an input that nests too much, or a Markdown text that takes too much to parse
 */
async function sanitizeMutationInput(model: any, input: any, context: any): Promise<any> {
  try {
    return await sanitizeModelText(model, input ?? {}, context);
  } catch (err) {
    throw operationError(err);
  }
}

/**
 * {@link checkModelLinks}, with the GraphQL error of the model operations
 * @param model - model class
 * @param input - the sanitized input
 * @param context - request context
 * @param stored - the stored object, on an update
 * @throws GraphQLError BAD_USER_INPUT when a link has no target the caller may read
 */
async function checkLinks(model: any, input: any, context: any, stored?: any): Promise<void> {
  try {
    await checkModelLinks(model, input, context, stored);
  } catch (err) {
    throw operationError(err);
  }
}

/**
 * Create mutation: the client input is sanitized like the REST create (its texts with the modes of the model,
 * `@sanitize`; behavior, `@readOnly` and `@serverOnly` attributes removed)
 * @param model - model class
 * @param input - client input
 * @param context - request context
 * @returns the created object
 * @throws GraphQLError PERMISSION_DENIED when the object refuses the create
 */
export async function createFromInput(model: any, input: any, context: any): Promise<any> {
  await enforceModelOperationPermission(model, context, "create", undefined, "access");
  // Same input rules as the REST create: sanitized, parent link kept, client uuid ignored for UuidModels
  // The texts first, with the rules of the model operations: the same stored value on every transport
  const text = await sanitizeMutationInput(model, input, context);
  const data: any = prepareCreateInput(model, text, context);
  await enforceModelOperationPermission(model, context, "create", data, "input");
  // Once the caller may create: what is validated is the sanitized input, before the attributes a client cannot
  // write are removed, like the operation input over REST
  validateModelInput(model, "Create", text);
  const object = new model();
  object.load(data);
  // The parent must exist and be readable: an unreadable parent answers like a missing one
  await asGraphQL(() => checkModelParent(model, data?.[getParentRelation(model)?.attribute ?? ""], context));
  // Let the model set its server-managed fields (e.g. the owner) from the caller, like the REST create
  await object.prepareCreate?.(context);
  // The same check as the REST create: the model's static canAct, a throwing canAct refuses
  await asGraphQL(() => checkModelPermission(object, context, "create", model));
  checkParentPresence(model, object);
  await checkLinks(model, data, context);
  try {
    // Create, never upsert: an existing key must not be overwritten
    await createModel(object);
  } catch (err) {
    if (err instanceof WebdaError.Conflict) {
      throw new GraphQLError("Object already exists", { extensions: { code: "CONFLICT" } });
    }
    throw err;
  }
  return object;
}

/**
 * Return its primary key fields (from the application metadata), `["uuid"]` when unknown
 * @param model - model class
 * @returns its primary key fields (from the application metadata), `["uuid"]` when unknown
 */
function primaryKeyFields(model: any): string[] {
  try {
    const fields = useModelMetadata(model)?.PrimaryKey;
    return fields?.length ? fields : ["uuid"];
  } catch {
    return ["uuid"];
  }
}

/**
 * Primary key of the target of a relation
 * @param reference - what the relation holds: the key itself, a relation object (`ModelLink`), or an object with the
 * key fields next to a copy of other attributes
 * @param model - model class of the target
 * @returns the key, an empty string when the reference has none
 */
export function referenceKey(reference: any, model: any): any {
  if (typeof reference !== "object" || reference === null) {
    return reference ?? "";
  }
  const fields = primaryKeyFields(model);
  if (fields.every(field => reference[field] !== undefined)) {
    return fields.length === 1
      ? reference[fields[0]]
      : Object.fromEntries(fields.map(field => [field, reference[field]]));
  }
  // `uuid` names the key of a stored copy whatever the primary key of the model
  return typeof reference.getPrimaryKey === "function" ? reference.getPrimaryKey() : (reference.uuid ?? "");
}

/**
 * Update mutation: like the REST update, the sanitized input (its texts with the modes of the model) is loaded onto
 * the stored object, so the stored behavior state is kept
 * @param model - model class
 * @param uuid - primary key
 * @param input - client input
 * @param context - request context
 * @returns the updated object
 * @throws GraphQLError PERMISSION_DENIED when the object refuses the update
 */
export async function updateFromInput(model: any, uuid: string, input: any, context: any): Promise<any> {
  await enforceModelOperationPermission(model, context, "update", undefined, "access");
  const text = await sanitizeMutationInput(model, input, context);
  input = sanitizeModelInput(model, text, context);
  // The key comes from the arguments: a body carrying another key would write over that other object
  for (const field of primaryKeyFields(model)) {
    if (input[field] !== undefined && String(input[field]) !== String(uuid)) {
      throw new GraphQLError("Primary key mismatch", { extensions: { code: "BAD_USER_INPUT" } });
    }
    delete input[field];
  }
  const object = await loadForAction(model, uuid, context, "update");
  validateModelInput(model, "Update", text);
  // Moving the object to another parent requires reading the new parent
  await asGraphQL(() => checkModelReparent(model, object, input, context));
  await checkLinks(model, input, context, object);
  // An attribute is replaced by its value: what a client cannot write below it stays
  keepNestedProtected(model, input, object);
  object.load(input);
  // A replacement of the stored object, like the REST update
  await saveWhole(object);
  return object;
}
