import {
  assertFilterOnly,
  assertVisibleFields,
  callOperation,
  CONDITIONED_QUERY,
  countModelWithPermissions,
  createOperationFilter,
  isInstanceRestricted,
  isModelRestricted,
  ModelDefinition,
  modelKeyInput,
  parseOperationQuery,
  parseSubjectKey,
  queryModelWithPermissions,
  runWithQueryBudget,
  sanitizeInput,
  sanitizeQueryLiterals,
  shareReadGroup,
  useInstanceStorage,
  WebContext,
  WebdaError,
  type OperationDefinition,
  type QueryTotal
} from "@webda/core";
import * as WebdaQL from "@webda/ql";
import { GraphQLError, GraphQLResolveInfo } from "graphql";
import {
  enforceModelOperationPermission,
  enforceOperation,
  findModelOperation as findModelOperationHelper,
  getModelOperationId,
  loadForAction,
  modelOperationError,
  notFound,
  operationError,
  referenceKey
} from "../mutations.js";
import { GraphQLOperationContext, publicCopy } from "../operations.js";
import {
  type GraphQLContextExtension,
  type ModelCrudAction,
  QUERY_TOTAL,
  type QueryResultWithTotal,
  selectsField
} from "./types.js";

/**
 * Whether the objects of a model can be read through the graph: the model has a type, and `@Restrict` leaves the
 * operation that reads them
 * @param id - the model id
 * @param operation - the operation the field stands for
 * @returns true when a field may resolve to its objects
 */
export function isReachable(this: any, id: string, operation: "get" | "query"): boolean {
  // `modelsMap` also holds the types of the query results
  const model = this.app.getModels()[id];
  return model !== undefined && this.modelsMap[id] !== undefined && this.isActionServed(model, operation);
}

/**
 * Whether GraphQL serves an action of a model: `@Restrict` leaves it, and `exposeOperations` does not exclude its
 * operation
 * @param model - the model class
 * @param action - the action
 * @returns true when the fields of the action are in the schema
 */
export function isActionServed(this: any, model: any, action: ModelCrudAction): boolean {
  if (isModelRestricted(model, action)) return false;
  return this.getExclusions().length === 0 || !this.isExcluded(getModelOperationId(model, action));
}

/**
 * Whether `exposeOperations` excludes an operation. The exclusions apply to every field, those of the models
 * included, the rest of the list only selects the fields of the other operations
 * @param operationId - the operation id
 * @returns true when no field may stand for the operation
 */
export function isExcluded(this: any, operationId: string): boolean {
  return !createOperationFilter(["*", ...this.getExclusions()])(operationId);
}

/**
 * The exclusions of `exposeOperations`
 * @returns the patterns, with their `!`
 */
export function getExclusions(this: any): string[] {
  return (this.parameters?.exposeOperations ?? []).filter((pattern: string) => pattern.startsWith("!"));
}

/**
 * Parse the `filter` argument of a links or maps field: WebdaQL evaluated on the linked objects, which may only
 * read what a client sees of them
 * @param filter - the client filter
 * @param model - the model of the linked objects, for the sanitization of the literals
 * @param context - the request context
 * @returns the validator, undefined without filter
 * @throws GraphQLError BAD_USER_INPUT for an invalid filter, one reading hidden fields, or a statement (DELETE,
 * UPDATE, SELECT field list): GraphQL selection sets choose the fields
 */
export async function parseFilter(
  this: any,
  filter?: string,
  model?: any,
  context?: object
): Promise<WebdaQL.PartialValidator | undefined> {
  if (!filter) {
    return undefined;
  }
  try {
    const validator = new WebdaQL.PartialValidator(filter);
    this.assertNoStatement(validator);
    assertVisibleFields(validator, model);
    // Evaluated on the linked objects as they are stored: its literals are sanitized like their texts were
    await sanitizeQueryLiterals(model, validator, context);
    return validator;
  } catch (err) {
    throw new GraphQLError(err instanceof WebdaError.BadRequest ? err.message : "Invalid filter", {
      extensions: { code: "BAD_USER_INPUT" }
    });
  }
}

/**
 * {@link loadModelInstance} for an element of a list (links, maps): an element the caller may not read, or that
 * no longer exists, is dropped (null) instead of failing the whole list, like a filtered query
 * @param reference - primary key, relation object or stored copy of the target
 * @param model - model class to load from
 * @param context - web context for permission checks
 * @param filter - optional WebdaQL filter to apply to the result
 * @returns the model instance, or null
 */
export async function loadListedInstance(
  this: any,
  reference: unknown,
  model: ModelDefinition<any>,
  context: WebContext,
  filter?: WebdaQL.PartialValidator
): Promise<any> {
  try {
    return await this.loadModelInstance(reference, model, context, filter);
  } catch (err) {
    if (err instanceof GraphQLError && err.extensions?.code === "NOT_FOUND") {
      return null;
    }
    throw err;
  }
}

/**
 * Sanitize the key of an object to read, once the caller is allowed to read objects of the model
 * @param model - the model class
 * @param key - the key, as received
 * @param context - the caller context
 * @returns the sanitized key
 * @throws GraphQLError PERMISSION_DENIED or NOT_FOUND when the caller is refused whatever the key
 */
export async function sanitizeKey(
  this: any,
  model: ModelDefinition<any>,
  key: unknown,
  context: WebContext
): Promise<any> {
  if (!key) return key;
  await enforceModelOperationPermission(model, context, "get", undefined, "access");
  return sanitizeInput(key);
}

/**
 * The operation a DomainService registered to read the objects of a model, if any
 * @param model - the model class
 * @param method - the DomainService method of the operation
 * @returns the operation id, undefined when no DomainService serves the model
 */
export function findReadOperation(this: any, model: any, method: "modelGet" | "modelQuery"): string | undefined {
  let registered: boolean;
  try {
    registered = useInstanceStorage().operations !== undefined;
  } catch {
    // Outside of an application
    registered = false;
  }
  return registered ? findModelOperationHelper(model, method) : undefined;
}

/**
 * Run a read as the operation a DomainService registered for it (`<Model>.Get`, `<Models>.Query`), so a read through
 * GraphQL is the read of the other transports: the same checks in the same order, the same events (audit), the
 * same dry-run and transaction handling. The fields are then resolved on what the operation returned
 * @param id - the operation id
 * @param context - the GraphQL request context
 * @param prepareInput - sets the input of the operation, once the caller may call it
 * @returns what the operation returned, as it returned it
 * @throws GraphQLError the error of the operation (NOT_FOUND, PERMISSION_DENIED, BAD_USER_INPUT), DRY_RUN when the
 *   operation is one a dry run skips (`dryRun: "skip"`)
 */
export async function callReadOperation(
  this: any,
  id: string,
  context: WebContext,
  prepareInput: (ctx: GraphQLOperationContext) => Promise<void>
): Promise<any> {
  const ctx = new GraphQLOperationContext(context, undefined);
  // The objects read for one request in the same tick are read together, whatever the operation reading them
  shareReadGroup(ctx, context);
  let result: unknown;
  let skipped = false;
  try {
    await callOperation(ctx, id, {
      prepareInput: () => prepareInput(ctx),
      takeResult: (value, { dryRun }) => {
        result = value;
        skipped = dryRun;
      }
    });
  } catch (err) {
    throw operationError(err);
  }
  if (skipped) {
    // The report of the dry run is not the object the fields are resolved on
    throw new GraphQLError(`${id} is skipped by the dry run: nothing was read`, {
      extensions: { code: "DRY_RUN", operationId: id }
    });
  }
  return result;
}

/**
 * Read an object as the caller: through the `Get` operation of its model when a DomainService registered it, with
 * the same checks on the object otherwise
 *
 * A missing object and an object the caller may not read answer the same NOT_FOUND.
 * @param model - the model class
 * @param key - the primary key: scalar, key fields or string form
 * @param context - the GraphQL request context
 * @param sanitize - true for a key sent by the client: it is sanitized once the caller may read objects of the model
 * @returns the object
 */
export async function readObject(
  this: any,
  model: ModelDefinition<any>,
  key: unknown,
  context: WebContext,
  sanitize: boolean = false
): Promise<any> {
  const id = this.findReadOperation(model, "modelGet");
  if (!id) {
    return loadForAction(model, sanitize ? await this.sanitizeKey(model, key, context) : key, context, "get");
  }
  return this.callReadOperation(id, context, async (ctx: any) => {
    const input = modelKeyInput(model, sanitize ? await sanitizeInput(key) : key);
    // A key that is not one of the model names no object
    if (!input) throw new WebdaError.NotFound("Object not found");
    ctx.setParameters(input);
  });
}

/**
 * Load the target of a `ModelLink` or of a `ModelParent`: a relation that is not set has no target
 * @param reference - what the relation holds
 * @param model - the model class of the target
 * @param context - the GraphQL request context
 * @returns the target, null when the relation is not set
 */
export async function loadLinkedInstance(
  this: any,
  reference: unknown,
  model: ModelDefinition<any>,
  context: WebContext
) {
  const key = referenceKey(reference, model);
  if (key === undefined || key === null || key === "") return null;
  return this.loadModelInstance(key, model, context);
}

/**
 * Load the target of a relation as the caller
 *
 * The object holding the relation may store a copy of attributes of the target (links with data, maps). Only the key
 * is read from it: whether the caller may read the target, and in which form, is decided on the target itself.
 * @param reference - primary key, relation object or stored copy of the target
 * @param model - model class to load from
 * @param context - web context for permission checks
 * @param filter - optional WebdaQL filter to apply to the result
 * @param sanitize - true for a key sent by the client, see {@link readObject}
 * @returns the model instance, or null if filtered out
 */
export async function loadModelInstance(
  this: any,
  reference: unknown,
  model: ModelDefinition<any>,
  context: WebContext,
  filter?: WebdaQL.PartialValidator,
  sanitize?: boolean
): Promise<any> {
  this.countOperation(context);
  const modelInstance = await this.readObject(model, referenceKey(reference, model), context, sanitize);
  return filter && !runWithQueryBudget(context, () => filter.eval(modelInstance, false)) ? null : modelInstance;
}

/**
 * Increment the operation counter and throw if the per-request limit is exceeded
 * @param context - web context holding the graphql extension with the counter
 * @param increment - number of operations to add (default 1)
 */
export function countOperation(this: any, context: WebContext, increment: number = 1) {
  const ext = context.getExtension<GraphQLContextExtension>("graphql");
  if (ext && ext.count! + increment > this.parameters.maxOperationsPerRequest) {
    throw new GraphQLError("Too many operations", {
      extensions: {
        code: "TOO_MANY_OPERATIONS"
      }
    });
  }
  if (ext) {
    ext.count! += increment;
  }
}

/**
 * Find the registered DomainService operation id for a model CRUD method, if any
 * @param model - model class
 * @param method - the DomainService method of the operation
 * @returns the operation id, or undefined when not registered
 */
export function findModelOperation(
  this: any,
  model: any,
  method: "modelCreate" | "modelUpdate" | "modelDelete"
): string | undefined {
  return findModelOperationHelper(model, method);
}

/**
 * Run a model mutation as the operation a DomainService registered for it (`<Model>.Create`, `.Update`,
 * `.Delete`), so GraphQL does exactly what the other transports do: the same permission checks in the same order,
 * the input sanitized and validated against the model schema, the same events (audit) and transaction
 *
 * @param model - model class
 * @param method - the DomainService method of the operation
 * @param context - the GraphQL request context
 * @param input - the model input, as received
 * @param key - the primary key, for an update or a delete
 * @returns the operation result, undefined when the model has no such operation
 * @throws GraphQLError the error of the operation (BAD_USER_INPUT with the validation details, NOT_FOUND,
 * PERMISSION_DENIED, CONFLICT)
 */
export async function callModelOperation(
  this: any,
  model: any,
  method: "modelCreate" | "modelUpdate" | "modelDelete",
  context: WebContext,
  input?: unknown,
  key?: unknown
): Promise<{ result: unknown } | undefined> {
  const operations: Record<string, any> = useInstanceStorage().operations!;
  const id = this.findModelOperation(model, method);
  if (!id) {
    return undefined;
  }
  this.countOperation(context);
  const ctx = new GraphQLOperationContext(context, input);
  /**
   * Set the key as a parameter of the operation, like the URL of the REST route
   */
  const prepareInput = async () => {
    if (method === "modelCreate") return;
    const fields: string[] = operations[id].context.pkFields ?? ["uuid"];
    const parsed = parseSubjectKey(fields, await sanitizeInput(key));
    ctx.setParameters(typeof parsed === "object" ? parsed : { [fields[0]]: parsed });
  };
  await ctx.init();
  try {
    await callOperation(ctx, id, { prepareInput });
  } catch (err) {
    throw modelOperationError(err);
  }
  return { result: ctx.result };
}

/**
 * Run an operation for a query or mutation field
 * @param id - operation id
 * @param op - operation
 * @param input - operation input
 * @param context - the GraphQL request context
 * @returns the field value
 */
export async function runOperation(
  this: any,
  id: string,
  op: OperationDefinition,
  input: unknown,
  context: WebContext
): Promise<unknown> {
  this.countOperation(context);
  const ctx = new GraphQLOperationContext(context, input);
  await ctx.init();
  try {
    await callOperation(ctx, id);
    if (!op.output || op.output === "void") {
      return true;
    }
    return this.modelsMap[op.output] ? ctx.result : publicCopy(ctx.result, ctx);
  } catch (err) {
    throw operationError(err);
  }
}

/**
 * Model definition of the current user, for the `Me` subscriptions
 * @param context - the caller context
 * @returns the model of the current user
 * @throws GraphQLError when the user class is not a registered model
 */
export async function getCurrentUserModel(this: any, context: WebContext): Promise<ModelDefinition<any>> {
  const user = await context.getCurrentUser();
  if (!user) {
    throw notFound();
  }
  const modelId = this.app.getModelId(user.constructor as any);
  if (!modelId) {
    throw new GraphQLError("Current user model is not registered", {
      extensions: { code: "INTERNAL_SERVER_ERROR" }
    });
  }
  if (isInstanceRestricted(user, "get", this.app.getModel(this.parameters.userModel))) {
    throw notFound();
  }
  return this.app.getModel(modelId);
}

/**
 * Read the current user as `Auth.Me`
 *
 * When a service registered the operation (the authentication service serves it as `GET /auth/me`), it is called:
 * the same checks, the same events and what its method emits. Its answer is the public entry of the user, which is
 * dropped: the fields are resolved on the user, like the ones of any object. Without the operation the caller is
 * submitted to the same checks under its id, and no operation event is emitted.
 * @param context - the GraphQL request context
 * @throws GraphQLError NOT_FOUND when disabled, PERMISSION_DENIED when refused
 */
export async function authorizeMe(this: any, context: WebContext): Promise<void> {
  if (useInstanceStorage().operations?.["Auth.Me"]) {
    await this.callReadOperation("Auth.Me", context, async () => {});
  } else {
    await enforceOperation("Auth.Me", context, undefined);
  }
}

/**
 * Query a 1:n relation (ModelRelated) as the caller: the relation condition is merged into the client query, then
 * filtered like any model query (permission query, canAct "get")
 * @param related - the ModelRelated attribute of the source object
 * @param related.getQuery - merges the relation condition into a query
 * @param model - the target model class
 * @param query - the client query
 * @param context - the caller context
 * @param info - the resolve info of the field, to count with the query when `total` is selected
 * @returns the readable related objects
 */
export async function queryRelated(
  this: any,
  related: { getQuery(query: string): string },
  model: any,
  query: string,
  context: any,
  info?: GraphQLResolveInfo
): Promise<QueryResultWithTotal> {
  const condition = related.getQuery("");
  const id = this.findReadOperation(model, "modelQuery");
  if (id) {
    const relation = { merged: related.getQuery(query), condition };
    return this.queryThroughOperation(id, model, query, context, relation, info);
  }
  await enforceModelOperationPermission(model, context, "query", undefined, "access");
  this.assertFilterQuery(query);
  await enforceModelOperationPermission(model, context, "query", { query: related.getQuery(query) });
  return this.withTotal(model, query, context, condition);
}

/**
 * Query a model through its `Query` operation, see {@link callReadOperation}
 * @param id - the operation id
 * @param model - the model class
 * @param query - the client query
 * @param context - the GraphQL request context
 * @param relation - for the objects of a relation: the query with its condition, and the condition alone
 * @param relation.merged - the client query with the condition of the relation
 * @param relation.condition - the condition of the relation: written by the server, it may read what the client
 * does not see
 * @param info - the resolve info of the field: when it selects `total`, the operation counts (its `count` input), as
 * it does for the other transports
 * @returns the readable results
 */
export async function queryThroughOperation(
  this: any,
  id: string,
  model: any,
  query: string,
  context: WebContext,
  relation?: { merged: string; condition: string },
  info?: GraphQLResolveInfo
): Promise<QueryResultWithTotal> {
  const count = info !== undefined && selectsField(info, "total");
  const res: QueryResultWithTotal = await this.callReadOperation(id, context, async (ctx: any) => {
    this.assertNoStatement(parseOperationQuery(query));
    if (relation) {
      ctx.setExtension(CONDITIONED_QUERY, { query: relation.merged, client: query, condition: relation.condition });
    }
    ctx.setParameters({ query: relation?.merged ?? query, ...(count ? { count: true } : {}) });
  });
  if (count) {
    const { total } = res as QueryResultWithTotal & { total?: QueryTotal };
    Object.defineProperty(res, QUERY_TOTAL, { value: async () => total });
    return res;
  }
  // Without the selection (a call made by code), the total is counted when it is read
  return this.attachTotal(res, model, query, context, relation?.condition);
}

/**
 * Run a root query argument: the DomainService query with the caller permissions
 * @param model - the model class
 * @param query - the client query
 * @param context - the caller context
 * @param info - the resolve info of the field, to count with the query when `total` is selected
 * @returns the readable results
 * @throws GraphQLError BAD_USER_INPUT for a statement (DELETE, UPDATE, SELECT field list)
 */
export async function queryModel(
  this: any,
  model: any,
  query: string,
  context: any,
  info?: GraphQLResolveInfo
): Promise<QueryResultWithTotal> {
  const id = this.findReadOperation(model, "modelQuery");
  if (id) {
    return this.queryThroughOperation(id, model, query, context, undefined, info);
  }
  await enforceModelOperationPermission(model, context, "query", undefined, "access");
  this.assertFilterQuery(query);
  await enforceModelOperationPermission(model, context, "query", { query });
  return this.withTotal(model, query, context);
}

/**
 * Query a model as the caller and attach the lazy total of the query, resolved by the `total` field
 * @param model - the model class
 * @param query - the client query
 * @param context - the caller context
 * @param condition - the relation condition: written by the server, it may read what the client does not see
 * @returns the readable results
 */
export async function withTotal(
  this: any,
  model: any,
  query: string,
  context: any,
  condition?: string
): Promise<QueryResultWithTotal> {
  const res: QueryResultWithTotal = await queryModelWithPermissions(model, query, context, { condition }).catch(err => {
    throw operationError(err);
  });
  return this.attachTotal(res, model, query, context, condition);
}

/**
 * Attach to a query result its lazy total, resolved by the `total` field
 * @param res - the query result
 * @param model - the model class
 * @param query - the client query
 * @param context - the caller context
 * @param condition - the relation condition
 * @returns the query result
 */
export function attachTotal(
  this: any,
  res: QueryResultWithTotal,
  model: any,
  query: string,
  context: any,
  condition?: string
): QueryResultWithTotal {
  // Not enumerable: never serialized, only reached by the field resolver
  Object.defineProperty(res, QUERY_TOTAL, {
    value: () =>
      countModelWithPermissions(model, query, context, { condition }).catch(err => {
        throw operationError(err);
      })
  });
  return res;
}

/**
 * Refuse a parsed query that is not a filter: DELETE, UPDATE, and a SELECT field list. The REST, gRPC and MCP
 * Query operations project their results on a field list; here the selection set already chooses the fields
 * @param validator - the parsed client query
 * @throws WebdaError.BadRequest for a DELETE, an UPDATE or a SELECT field list
 */
export function assertNoStatement(this: any, validator: WebdaQL.QueryValidator): void {
  if (validator.getQuery().fields !== undefined) {
    throw new WebdaError.BadRequest("SELECT field lists are not accepted by queries: use the selection set");
  }
  assertFilterOnly(validator);
}

/**
 * Refuse a query argument that is not a filter, for a model read without an operation: one that does not parse, as
 * the input of the query operation is refused, before the authorizers see it; DELETE and UPDATE, never run from
 * GraphQL; and a SELECT field list, because the selection set already chooses the fields
 * @param query - the client query
 * @throws GraphQLError BAD_USER_INPUT for a query that does not parse, a DELETE, an UPDATE or a SELECT field list
 */
export function assertFilterQuery(this: any, query: string): void {
  try {
    this.assertNoStatement(parseOperationQuery(query ?? ""));
  } catch (err) {
    throw operationError(err);
  }
}
