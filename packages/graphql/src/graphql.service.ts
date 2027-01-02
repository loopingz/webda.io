import {
  Application,
  checkLiveSession,
  DomainService,
  DomainServiceParameters,
  ModelDefinition,
  operationPatternMatches,
  renewMarkdownBudget,
  renewQueryBudget,
  Route,
  runWithContext,
  runWithInstanceStorage,
  WebContext,
  WebdaError,
  useApplication,
  useCore,
  useCoreEvents,
  useInstanceStorage,
  toSocketClose,
  watchSession,
  getExposureRules,
  emitCoreEvent,
  useRouter,
  type CheckedOperation,
  type OperationDefinition,
  type OperationRule
} from "@webda/core";
import type { ModelGraph } from "@webda/compiler";
import * as WebdaQL from "@webda/ql";
import type { TransformCaseType } from "@webda/utils";
import {
  type ExecutionResult,
  GraphQLError,
  GraphQLFieldConfig,
  GraphQLFieldConfigArgumentMap,
  GraphQLFieldConfigMap,
  GraphQLObjectType,
  GraphQLOutputType,
  GraphQLResolveInfo,
  GraphQLSchema,
  GraphQLType,
  ThunkObjMap,
  printSchema
} from "graphql";
import { Handler, OperationContext, createHandler } from "graphql-http";
import { Server as GraphQLWSServer, makeServer } from "graphql-ws";
import type { IncomingMessage } from "http";
import { JSONSchema7, JSONSchema7Definition } from "json-schema";
import { Duplex } from "stream";
import { WebSocketServer, type WebSocket } from "ws";
import { DEFAULT_LIMITS, type GraphQLLimits, exceedsSize, limitError, prepareRequest } from "./limits.js";
import { clientError, getModelOperationId } from "./mutations.js";
import { GraphQLOperationContext, type GraphQLPlacement } from "./operations.js";
import {
  GraphIQL,
  type GraphQLContextExtension,
  type GraphQLModelFields,
  MODEL_CRUD_ACTIONS,
  type ModelCrudAction,
  type QueryResultWithTotal,
  type RepositoryEvent,
  type SocketOperations
} from "./service/types.js";
import * as schemaMod from "./service/schema.js";
import * as resolversMod from "./service/resolvers.js";
import * as subscriptionsMod from "./service/subscriptions.js";

export { selectsField, type GraphQLContextExtension, type GraphQLModelFields } from "./service/types.js";

/**
 * Parameters for the GraphQL service
 */
export class GraphQLParameters extends DomainServiceParameters {
  /**
   * URL for the GraphQL endpoint
   * @default "/graphql"
   */
  url: string;
  /**
   * Max number of requests allowed within a graphql query or mutation, or for one event of a subscription: objects
   * read, lists and totals queried, model mutations, `@Operation()` calls. Raise it to batch more mutations in one
   * request. The fields of the `Aggregate` subscription are limited to the same number
   *
   * @default 10
   */
  maxOperationsPerRequest: number;
  /**
   * User model to expose
   * @default "User"
   */
  userModel: string;
  /**
   * Expose current user in the context with me
   * @default true
   */
  exposeMe: boolean;
  /**
   * Expose the schema
   */
  exposeGraphiQL?: boolean;
  /**
   * Expose a aggregation of all available subscriptions
   * @default true
   */
  globalSubscription?: boolean;
  /**
   * Operations exposed as GraphQL fields next to the model schema, with the operation transports' patterns:
   * `"*"`, `"Service.*"`, an exact id, `"!Id"` to exclude; `[]` exposes no operation.
   * An exclusion also removes the fields of a model: `"!Posts.Query"` its list and the subscriptions on it, `"!Post.Get"`
   * the reads of an object and the relations to it. The inclusions do not select them
   * @default ["*"]
   */
  exposeOperations: string[];
  /**
   * Answer introspection queries (`__schema`, `__type`) and name the closest fields in the error of an unknown
   * one. Without it the schema is only known to who holds it
   * @default the value of `exposeGraphiQL`: true in debug mode only
   */
  introspection?: boolean;
  /**
   * What one request may ask for: a request over a limit is refused before it runs
   * @default {}
   */
  limits: GraphQLLimits;
  /**
   * Case of the names of the models in the fields of the schema
   * @default "PascalCase"
   */
  declare nameTransfomer?: TransformCaseType;

  /**
   * Load parameters with defaults
   * @param params - raw configuration values
   * @returns this for chaining
   */
  load(params: any = {}): this {
    super.load({ ...params, nameTransfomer: params.nameTransfomer || "PascalCase" });
    this.limits = { ...DEFAULT_LIMITS, ...params.limits };
    return this;
  }
}

/**
 * Implement a GraphQL service
 *
 * It will expose all your exposed models as GraphQL types
 * Dynamically generate the schema
 *
 * @WebdaModda
 */
export class GraphQLService<T extends GraphQLParameters = GraphQLParameters> extends DomainService<T> {
  /**
   * Its `models` chooses the content of its schema, not what the other transports serve
   */
  static ownExclusions = true;
  /**
   * Schema
   */
  schema: GraphQLSchema;
  /**
   * Handler
   */
  handler?: Handler;
  /**
   * Models map
   */
  modelsMap: { [key: string]: GraphQLObjectType };
  /**
   * Type of the `total` field of the query results (reset by generateSchema)
   */
  protected queryTotalType?: GraphQLObjectType;
  /**
   * Generated named types, by name: a name is generated once per shape (reset by generateSchema)
   */
  namedTypes: Map<string, { type?: GraphQLType; shape: string }> = new Map();
  /**
   * Application instance
   */
  app: Application;
  /**
   * Wss
   */
  wss: WebSocketServer;
  /**
   * The upgrades being checked: not yet in the clients of the server
   */
  protected pendingUpgrades = 0;
  /**
   * WS handler
   */
  wsHandler: GraphQLWSServer;
  /**
   * Model listeners
   */
  modelListeners: any;
  /**
   * Where `generateSchema()` exposed each operation, by operation id (the model CRUD excepted, see `modelFields`)
   */
  operationPlacements: Record<string, GraphQLPlacement> = {};
  /**
   * The CRUD fields `generateSchema()` gave to each exposed model, by model id
   */
  modelFields: Record<string, GraphQLModelFields> = {};
  /**
   * The WebSockets running operations for each user (`user:<id>`, see `limits.userOperations`), and for each address
   * the ones opened without user (`address:<address>`, see `limits.addressOperations`)
   */
  protected userSockets: Map<string, Set<SocketOperations>>;
  /**
   * The users, or the address, a WebSocket ran operations for
   */
  protected socketUsers: WeakMap<SocketOperations, Set<string>>;
  /**
   * Parameters with their defaults (the core builds a service configuration through this, not loadParameters)
   * @param params - raw partial configuration
   * @returns initialized GraphQLParameters
   */
  static createConfiguration(params: any = {}): GraphQLParameters {
    return new GraphQLParameters().load(params);
  }

  /**
   * Resolve a JSON Schema property by following $ref pointers
   * @param prop - JSON Schema property that may contain $ref
   * @param definitions - schema definitions map for resolving references
   * @returns the resolved JSON Schema (or a null type if unresolvable)
   */
  getJsonSchemaDefinition(prop: JSONSchema7, definitions: Record<string, JSONSchema7Definition> = {}): JSONSchema7 {
    return schemaMod.getJsonSchemaDefinition.call(this, prop, definitions);
  }

  /**
   * One GraphQL type per name: reuse the type already generated for this name and shape
   * @param name - type name
   * @param shape - what makes two types of this name the same (kind and field names)
   * @param create - builds the type the first time
   * @returns the type
   * @throws Error when the name was generated for another shape
   */
  namedType<T extends GraphQLType>(name: string, shape: string, create: () => T): T {
    return schemaMod.namedType.call(this, name, shape, create) as T;
  }

  /**
   * Reserve a type name for a type built later (its entry gets the type once built)
   * @param name - type name
   * @param shape - identity of the reserving type
   * @throws Error when the name is already taken by another shape
   */
  reserveName(name: string, shape: string): void {
    schemaMod.reserveName.call(this, name, shape);
  }

  /**
   * Convert a JSON Schema to a GraphQL type definition
   * @param schema - JSON Schema to convert
   * @param defaultName - fallback name for anonymous types
   * @param input - if true, generate GraphQLInputObjectType instead of GraphQLObjectType
   * @returns object with the GraphQL type and optional description, or undefined for null types
   */
  getGraphQLSchemaFromSchema(
    schema: JSONSchema7,
    defaultName: string,
    input?: boolean
  ): { type: GraphQLType; description?: string } | undefined {
    return schemaMod.getGraphQLSchemaFromSchema.call(this, schema, defaultName, input);
  }

  /**
   * GraphQL names of the properties of a type, see {@link graphQLNames}: a JSON key that is not a GraphQL name
   * (`available-balance`) is exposed as `availableBalance`, unless that name is taken (logged, left out)
   * @param keys - the property keys
   * @param type - the type holding them, for the log
   * @returns the GraphQL name of each key exposed
   */
  protected graphQLNames(keys: string[], type: string): Map<string, string> {
    return schemaMod.graphQLNames.call(this, keys, type);
  }

  /**
   * A field renamed from its JSON key reads that key (output), and carries it to be put back on inputs
   * ({@link restoreInputKeys})
   * @param config - the field config
   * @param key - the JSON key
   * @param name - the GraphQL name
   * @param input - an input type field
   * @returns the field config
   */
  protected renamedField(config: any, key: string, name: string, input?: boolean): any {
    return schemaMod.renamedField.call(this, config, key, name, input);
  }

  /**
   * Get or create a GraphQL query result wrapper type with results array, continuationToken and total
   *
   * `total` is resolved only when selected: the count query runs only then. It is null when the model does not allow
   * a total (see `countModelWithPermissions`).
   * @param type - GraphQL object type to wrap in a query result
   * @returns GraphQL object type with results, continuationToken and total fields
   */
  getGraphQLQueryResult(type: GraphQLObjectType): GraphQLObjectType {
    return schemaMod.getGraphQLQueryResult.call(this, type);
  }

  /**
   * Get or create the GraphQL type of a query total
   * @returns the `QueryTotal` type: `{ value: Int!, relation: String! }`
   */
  getGraphQLQueryTotal(): GraphQLObjectType {
    return schemaMod.getGraphQLQueryTotal.call(this);
  }

  /**
   * Build GraphQL field definitions from a JSON Schema, enriching with relation resolvers from the model graph
   * @param schema - JSON Schema describing the model properties
   * @param defaultName - fallback name for generated types
   * @param webdaGraph - model relation graph (links, maps, queries, parent)
   * @param input - if true, generate input types (skip readonly fields, skip relation resolvers)
   * @param serverOnly - `@serverOnly` attributes of the model: they get no field, even as a relation of the graph
   * @returns map of field names to GraphQL field configs
   */
  getGraphQLFieldsFromSchema(
    schema: JSONSchema7,
    defaultName: string,
    webdaGraph?: ModelGraph,
    input?: boolean,
    serverOnly: string[] = []
  ): any {
    return schemaMod.getGraphQLFieldsFromSchema.call(this, schema, defaultName, webdaGraph, input, serverOnly);
  }

  /**
   * Whether the objects of a model can be read through the graph: the model has a type, and `@Restrict` leaves the
   * operation that reads them
   * @param id - the model id
   * @param operation - the operation the field stands for
   * @returns true when a field may resolve to its objects
   */
  protected isReachable(id: string, operation: "get" | "query"): boolean {
    return resolversMod.isReachable.call(this, id, operation);
  }

  /**
   * Whether GraphQL serves an action of a model: `@Restrict` leaves it, and `exposeOperations` does not exclude its
   * operation
   * @param model - the model class
   * @param action - the action
   * @returns true when the fields of the action are in the schema
   */
  protected isActionServed(model: any, action: ModelCrudAction): boolean {
    return resolversMod.isActionServed.call(this, model, action);
  }

  /**
   * Whether `exposeOperations` excludes an operation. The exclusions apply to every field, those of the models
   * included, the rest of the list only selects the fields of the other operations
   * @param operationId - the operation id
   * @returns true when no field may stand for the operation
   */
  protected isExcluded(operationId: string): boolean {
    return resolversMod.isExcluded.call(this, operationId);
  }

  /**
   * The exclusions of `exposeOperations`
   * @returns the patterns, with their `!`
   */
  protected getExclusions(): string[] {
    return resolversMod.getExclusions.call(this);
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
  async parseFilter(filter?: string, model?: any, context?: object): Promise<WebdaQL.PartialValidator | undefined> {
    return resolversMod.parseFilter.call(this, filter, model, context);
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
  async loadListedInstance(
    reference: unknown,
    model: ModelDefinition<any>,
    context: WebContext,
    filter?: WebdaQL.PartialValidator
  ): Promise<any> {
    return resolversMod.loadListedInstance.call(this, reference, model, context, filter);
  }

  /**
   * Sanitize the key of an object to read, once the caller is allowed to read objects of the model
   * @param model - the model class
   * @param key - the key, as received
   * @param context - the caller context
   * @returns the sanitized key
   * @throws GraphQLError PERMISSION_DENIED or NOT_FOUND when the caller is refused whatever the key
   */
  protected async sanitizeKey(model: ModelDefinition<any>, key: unknown, context: WebContext): Promise<any> {
    return resolversMod.sanitizeKey.call(this, model, key, context);
  }

  /**
   * The operation a DomainService registered to read the objects of a model, if any
   * @param model - the model class
   * @param method - the DomainService method of the operation
   * @returns the operation id, undefined when no DomainService serves the model
   */
  protected findReadOperation(model: any, method: "modelGet" | "modelQuery"): string | undefined {
    return resolversMod.findReadOperation.call(this, model, method);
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
  protected async callReadOperation(
    id: string,
    context: WebContext,
    prepareInput: (ctx: GraphQLOperationContext) => Promise<void>
  ): Promise<any> {
    return resolversMod.callReadOperation.call(this, id, context, prepareInput);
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
  protected async readObject(
    model: ModelDefinition<any>,
    key: unknown,
    context: WebContext,
    sanitize: boolean = false
  ): Promise<any> {
    return resolversMod.readObject.call(this, model, key, context, sanitize);
  }

  /**
   * Load the target of a `ModelLink` or of a `ModelParent`: a relation that is not set has no target
   * @param reference - what the relation holds
   * @param model - the model class of the target
   * @param context - the GraphQL request context
   * @returns the target, null when the relation is not set
   */
  protected async loadLinkedInstance(reference: unknown, model: ModelDefinition<any>, context: WebContext) {
    return resolversMod.loadLinkedInstance.call(this, reference, model, context);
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
  async loadModelInstance(
    reference: unknown,
    model: ModelDefinition<any>,
    context: WebContext,
    filter?: WebdaQL.PartialValidator,
    sanitize?: boolean
  ): Promise<any> {
    return resolversMod.loadModelInstance.call(this, reference, model, context, filter, sanitize);
  }

  /**
   * Increment the operation counter and throw if the per-request limit is exceeded
   * @param context - web context holding the graphql extension with the counter
   * @param increment - number of operations to add (default 1)
   */
  countOperation(context: WebContext, increment: number = 1) {
    resolversMod.countOperation.call(this, context, increment);
  }

  /**
   * Set up WebSocket server for GraphQL subscriptions and register upgrade handler
   * @returns this instance for chaining
   */
  resolve() {
    super.resolve();
    // Set-up ws server
    const wss = (this.wss = new WebSocketServer({ noServer: true }));
    // Read by the server at each upgrade
    this.parameters.with(({ limits }) => {
      wss.options.maxPayload = limits.messageSize;
    });
    // The HTTP server events fire outside the instance storage: re-enter it
    const storage = useInstanceStorage();
    useCoreEvents("Webda.Init.Http" as any, (http: any) => {
      http.on("upgrade", (req: IncomingMessage & { webdaContext?: WebContext }, socket: Duplex, head: Buffer) => {
        runWithInstanceStorage(storage, () => {
          if (req.url !== this.parameters.url) return;
          // Before anything is read of the request: an open socket keeps memory and a session watcher, whoever opened it.
          // The upgrades still being checked count: they are sockets a moment later
          if (this.wss.clients.size + this.pendingUpgrades >= this.parameters.limits.sockets) {
            socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
            return;
          }
          this.pendingUpgrades++;
          (async () => {
            const httpServer: any = Object.values(useCore().getServices()).find(
              s => (s as any)?.server === http && typeof (s as any).getContextFromRequest === "function"
            );
            const context: WebContext = (req.webdaContext ??= await (
              httpServer ?? <any>useCore()
            ).getContextFromRequest(req));
            await context.init();
            // Same checks as a normal request: Webda.Request listeners and the router request filters
            const allowed = await runWithContext(context, async () => {
              try {
                emitCoreEvent("Webda.Request", { context });
              } catch {
                // listener error
              }
              return useRouter().checkRequest(context);
            });
            if (!allowed) {
              socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
              return;
            }
            this.wss.handleUpgrade(req, socket, head, ws => {
              this.wss.emit("connection", ws, req);
            });
          })()
            .catch(err => {
              this.log("ERROR", "GraphQL WebSocket upgrade failed", err);
              socket.destroy();
            })
            .finally(() => this.pendingUpgrades--);
        });
      });
    });

    return this;
  }

  /**
   * Generate GraphQL schema
   */
  generateSchema() {
    schemaMod.generateSchema.call(this);
  }

  /**
   * Find the registered DomainService operation id for a model CRUD method, if any
   * @param model - model class
   * @param method - the DomainService method of the operation
   * @returns the operation id, or undefined when not registered
   */
  protected findModelOperation(model: any, method: "modelCreate" | "modelUpdate" | "modelDelete"): string | undefined {
    return resolversMod.findModelOperation.call(this, model, method);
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
  async callModelOperation(
    model: any,
    method: "modelCreate" | "modelUpdate" | "modelDelete",
    context: WebContext,
    input?: unknown,
    key?: unknown
  ): Promise<{ result: unknown } | undefined> {
    return resolversMod.callModelOperation.call(this, model, method, context, input, key);
  }

  /**
   * Expose the registered operations, except the model CRUD the model schema already serves: read-only ones as
   * queries, the others as mutations, server-streaming ones as subscriptions
   * @param rootFields - query fields
   * @param mutations - mutation fields
   * @param subscriptions - subscription fields
   * @throws Error when a field name is already defined
   */
  addOperationFields(
    rootFields: GraphQLFieldConfigMap<any, any>,
    mutations: GraphQLFieldConfigMap<any, any>,
    subscriptions: GraphQLFieldConfigMap<any, any>
  ): void {
    schemaMod.addOperationFields.call(this, rootFields, mutations, subscriptions);
  }

  /**
   * GraphQL arguments of an operation: one per input schema property, or a single `input` argument
   * @param op - operation
   * @param base - type name prefix
   * @returns the arguments and how to turn them back into the operation input
   */
  operationArgs(
    op: OperationDefinition,
    base: string
  ): { args: GraphQLFieldConfigArgumentMap; toInput: (args: Record<string, unknown>) => unknown } {
    return schemaMod.operationArgs.call(this, op, base);
  }

  /**
   * GraphQL type of an operation result
   * @param op - operation
   * @param base - type name prefix
   * @returns the model type for a model output, Boolean for void, else the converted output schema
   */
  operationOutputType(op: OperationDefinition, base: string): GraphQLOutputType {
    return schemaMod.operationOutputType.call(this, op, base);
  }

  /**
   * Run an operation for a query or mutation field
   * @param id - operation id
   * @param op - operation
   * @param input - operation input
   * @param context - the GraphQL request context
   * @returns the field value
   */
  async runOperation(id: string, op: OperationDefinition, input: unknown, context: WebContext): Promise<unknown> {
    return resolversMod.runOperation.call(this, id, op, input, context);
  }

  /**
   * Start a server-streaming operation for a subscription field
   * @param id - operation id
   * @param op - operation
   * @param input - operation input
   * @param context - the GraphQL request context
   * @returns the chunks; leaving the subscription cancels the operation
   */
  async subscribeOperation(
    id: string,
    op: OperationDefinition,
    input: unknown,
    context: WebContext
  ): Promise<AsyncIterableIterator<unknown>> {
    return subscriptionsMod.subscribeOperation.call(this, id, op, input, context);
  }

  /**
   * Model definition of the current user, for the `Me` subscriptions
   * @param context - the caller context
   * @returns the model of the current user
   * @throws GraphQLError when the user class is not a registered model
   */
  protected async getCurrentUserModel(context: WebContext): Promise<ModelDefinition<any>> {
    return resolversMod.getCurrentUserModel.call(this, context);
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
  protected async authorizeMe(context: WebContext): Promise<void> {
    await resolversMod.authorizeMe.call(this, context);
  }

  /**
   * Extract the list of event names from the GraphQL selection set (excluding latestEventTime)
   * @param info - GraphQL resolve info containing field selections
   * @returns array of event name strings the client subscribed to
   */
  getSubscribedEvents(info: GraphQLResolveInfo) {
    return subscriptionsMod.getSubscribedEvents.call(this, info);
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
  async queryRelated(
    related: { getQuery(query: string): string },
    model: any,
    query: string,
    context: any,
    info?: GraphQLResolveInfo
  ): Promise<QueryResultWithTotal> {
    return resolversMod.queryRelated.call(this, related, model, query, context, info);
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
  protected async queryThroughOperation(
    id: string,
    model: any,
    query: string,
    context: WebContext,
    relation?: { merged: string; condition: string },
    info?: GraphQLResolveInfo
  ): Promise<QueryResultWithTotal> {
    return resolversMod.queryThroughOperation.call(this, id, model, query, context, relation, info);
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
  async queryModel(model: any, query: string, context: any, info?: GraphQLResolveInfo): Promise<QueryResultWithTotal> {
    return resolversMod.queryModel.call(this, model, query, context, info);
  }

  /**
   * Query a model as the caller and attach the lazy total of the query, resolved by the `total` field
   * @param model - the model class
   * @param query - the client query
   * @param context - the caller context
   * @param condition - the relation condition: written by the server, it may read what the client does not see
   * @returns the readable results
   */
  protected async withTotal(
    model: any,
    query: string,
    context: any,
    condition?: string
  ): Promise<QueryResultWithTotal> {
    return resolversMod.withTotal.call(this, model, query, context, condition);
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
  protected attachTotal(
    res: QueryResultWithTotal,
    model: any,
    query: string,
    context: any,
    condition?: string
  ): QueryResultWithTotal {
    return resolversMod.attachTotal.call(this, res, model, query, context, condition);
  }

  /**
   * Refuse a parsed query that is not a filter: DELETE, UPDATE, and a SELECT field list. The REST, gRPC and MCP
   * Query operations project their results on a field list; here the selection set already chooses the fields
   * @param validator - the parsed client query
   * @throws WebdaError.BadRequest for a DELETE, an UPDATE or a SELECT field list
   */
  protected assertNoStatement(validator: WebdaQL.QueryValidator): void {
    resolversMod.assertNoStatement.call(this, validator);
  }

  /**
   * Refuse a query argument that is not a filter, for a model read without an operation: one that does not parse, as
   * the input of the query operation is refused, before the authorizers see it; DELETE and UPDATE, never run from
   * GraphQL; and a SELECT field list, because the selection set already chooses the fields
   * @param query - the client query
   * @throws GraphQLError BAD_USER_INPUT for a query that does not parse, a DELETE, an UPDATE or a SELECT field list
   */
  assertFilterQuery(query: string): void {
    resolversMod.assertFilterQuery.call(this, query);
  }

  /**
   * Deliver the values of a model subscription as long as its caller may call the operation it stands for: once
   * refused, the field becomes null and the subscription ends
   * @param values - the values, keyed by the subscription field
   * @param field - the subscription field
   * @param model - the model class
   * @param action - the action of the operation ("get" or "query")
   * @param input - the input the subscription was authorized with
   * @param context - the subscriber context
   * @returns the values, then null for a subscriber who lost the right
   */
  protected whileAuthorized(
    values: AsyncGenerator<any>,
    field: string,
    model: any,
    action: "get" | "query",
    input: any,
    context: any
  ): AsyncGenerator<any> {
    return subscriptionsMod.whileAuthorized.call(this, values, field, model, action, input, context);
  }

  /**
   * Create an async iterator that streams query results, updating when store events occur
   * @param model - model class to query
   * @param plural - plural name used as the iterator prefix key
   * @param query - WebdaQL query string
   * @param context - web context for permission checks
   * @returns async iterator yielding updated query results on store changes
   */
  async registerAsyncIteratorQuery(
    model: ModelDefinition<any>,
    plural: string,
    query: string,
    context: any
  ): Promise<AsyncIterator<any>> {
    return subscriptionsMod.registerAsyncIteratorQuery.call(this, model, plural, query, context);
  }

  /**
   * Create an async iterator that streams a single model instance, updating on store events
   * @param model - model class the instance belongs to
   * @param uuid - UUID of the specific instance to watch
   * @param context - web context for permission checks
   * @param identifier - optional key used as the iterator prefix (defaults to model identifier)
   * @param sanitize - true for a key sent by the client: it is sanitized once the caller may read objects of the model
   * @returns async iterator yielding the updated model on each store change
   */
  async registerAsyncIterator(
    model: ModelDefinition<any>,
    uuid: any,
    context: any,
    identifier?: string,
    sanitize: boolean = false
  ): Promise<AsyncIterator<any>> {
    return subscriptionsMod.registerAsyncIterator.call(this, model, uuid, context, identifier, sanitize);
  }

  /**
   * Create an async iterator for raw model events (not full objects), filtered by event name and UUID
   * @param model - model class to listen on
   * @param uuid - UUID to filter events for, or null for all instances
   * @param events - list of event names the client wants to receive
   * @param context - web context for authorization checks
   * @param identifier - key used as the iterator prefix
   * @param sanitize - true for a key sent by the client: it is sanitized once the caller may read objects of the model
   * @returns async iterator yielding event payloads with latestEventTime
   */
  async registerAsyncEventIterator(
    model: ModelDefinition<any>,
    uuid: any,
    events: string[],
    context: any,
    identifier: string,
    sanitize: boolean = false
  ): Promise<AsyncIterator<any>> {
    return subscriptionsMod.registerAsyncEventIterator.call(this, model, uuid, events, context, identifier, sanitize);
  }

  /**
   * Whether the subscriber can read the object of an event
   * @param evt - the event
   * @param model - the model class
   * @param context - the subscriber context
   * @param operation - "query" for the events of a class
   * @returns false when the object is gone or unreadable
   */
  protected async isEventReadable(
    evt: RepositoryEvent,
    model: ModelDefinition<any>,
    context: any,
    operation?: "query"
  ): Promise<boolean> {
    return subscriptionsMod.isEventReadable.call(this, evt, model, context, operation);
  }

  /**
   * Build the payload of an event for a subscriber; an event whose models have no public form (their `toDTO()` throws
   * or rejects) is logged and not sent
   * @param name - the event, for the log
   * @param build - builds the payload
   * @returns the payload, undefined when there is nothing to send
   */
  protected async eventPayload<P>(name: string, build: () => Promise<P>): Promise<P | undefined> {
    return subscriptionsMod.eventPayload.call(this, name, build) as Promise<P | undefined>;
  }

  /**
   * Start the messages of a socket one per turn of the event loop, so that many heavy ones leave room for the other
   * clients between them
   * @param socket - the WebSocket, not read while too many messages wait
   * @param handle - starts a message, without waiting for its end: a subscription lasts
   * @returns the function to call with each message
   */
  protected messageQueue(
    socket: Pick<WebSocket, "readyState" | "OPEN" | "isPaused" | "pause" | "resume">,
    handle: (data: string) => unknown
  ): (data: string) => void {
    return subscriptionsMod.messageQueue.call(this, socket, handle);
  }

  /**
   * Hand a WebSocket message to graphql-ws; a failure is logged and closes the socket without leaking details
   * @param socket - the WebSocket
   * @param cb - the graphql-ws message handler
   * @param data - the message
   * @param storage - the instance storage to re-enter for the resolvers
   * @returns a promise settled once the message is handled
   */
  async handleSocketMessage(
    socket: Pick<WebSocket, "close">,
    cb: (data: string) => Promise<void>,
    data: string,
    storage: ReturnType<typeof useInstanceStorage>
  ): Promise<void> {
    await subscriptionsMod.handleSocketMessage.call(this, socket, cb, data, storage);
  }

  /**
   * Handle a WebSocket message in the context of the request that opened the socket, like an HTTP request
   * @param caller - the context of the upgrade request
   * @param run - handles the message
   * @returns what the handler returns
   * @throws WebdaError.Forbidden without context: outside of one, the resolvers would run as the application itself
   */
  protected async runAsCaller<R>(caller: WebContext | undefined, run: () => Promise<R>): Promise<R> {
    return subscriptionsMod.runAsCaller.call(this, caller, run) as Promise<R>;
  }

  /**
   * Assemble the final GraphQLSchema from root query fields, mutations, and subscriptions
   * @param rootFields - top-level query fields
   * @param mutations - mutation fields
   * @param subscription - subscription fields
   * @returns the constructed GraphQLSchema
   */
  getGraphQLSchema(
    rootFields: ThunkObjMap<GraphQLFieldConfig<any, any, any>>,
    mutations: ThunkObjMap<GraphQLFieldConfig<any, any, any>> = {},
    subscription: ThunkObjMap<GraphQLFieldConfig<any, any, any>> = {}
  ): GraphQLSchema {
    return schemaMod.getGraphQLSchema.call(this, rootFields, mutations, subscription);
  }

  /**
   * @override
   */
  getOperationRules(): OperationRule[] {
    const served = new Set([...this.getServedModelOperations(), ...Object.keys(this.operationPlacements)]);
    return getExposureRules(`The exposeOperations of ${this.getName()}`, this.parameters.exposeOperations, id =>
      served.has(id)
    );
  }

  /**
   * Return the operations of the models that have fields in the schema
   * @returns the operation ids
   */
  protected getServedModelOperations(): string[] {
    return this.getCheckedOperations()
      .filter(({ previousId }) => previousId)
      .map(({ id }) => id);
  }

  /**
   * Warn about the inclusions of `exposeOperations` that name operations of the models: they do not hide the other ones,
   * as they would in the `operations` of a transport
   */
  protected warnModelInclusions(): void {
    const served = this.getServedModelOperations();
    for (const pattern of this.parameters.exposeOperations) {
      if (pattern === "*" || !served.some(id => operationPatternMatches(id, pattern))) continue;
      this.log(
        "WARN",
        `exposeOperations includes ${pattern}, but the inclusions do not select the operations of the models: ` +
          "the others are served too. Choose the models with `models`, or exclude operations"
      );
    }
  }

  /**
   * The operations of the exposed models, even when no DomainService registered them, and `Auth.Me`. Those GraphQL
   * serves were checked with the name of the class
   * @override
   */
  getCheckedOperations(): CheckedOperation[] {
    const checked: CheckedOperation[] = this.parameters.exposeMe ? [{ id: "Auth.Me" }] : [];
    for (const i of Object.keys(this.modelFields)) {
      const model = this.app.getModel(i);
      for (const action of MODEL_CRUD_ACTIONS) {
        const id = getModelOperationId(model, action);
        if (this.modelFields[i][action]) {
          checked.push({ id, previousId: `${model.name}.${action.charAt(0).toUpperCase() + action.slice(1)}` });
        } else if (this.isExcluded(id)) {
          checked.push({ id });
        }
      }
    }
    return checked;
  }

  /**
   * Whether the GraphiQL page and the schema are served: in debug mode when the parameter is not set
   * @returns true to serve them
   */
  protected isGraphiQLExposed(): boolean {
    return this.parameters.exposeGraphiQL ?? useCore().isDebug();
  }

  /**
   * Whether a client may introspect the schema: when GraphiQL is served, unless the parameter is set
   * @returns true to answer introspection queries
   */
  protected isIntrospectionAllowed(): boolean {
    return this.parameters.introspection ?? this.isGraphiQLExposed();
  }

  /**
   * @override
   */
  async init(): Promise<this> {
    await super.init();
    this.app = useApplication();
    // Generate GraphQL schema and its HTTP and WebSocket handlers
    this.generateSchema();
    this.warnModelInclusions();
    this.createHandlers();
    const storage = useInstanceStorage();
    this.wss.on("connection", async (socket, request: IncomingMessage & { webdaContext?: WebContext }) => {
      // A malformed message closes the socket: without a listener it would stop the process
      socket.on("error", err => this.log("DEBUG", "WebSocket error", err));
      const caller = request.webdaContext;
      // a new socket opened, let graphql-ws take over
      const closed = this.wsHandler.opened(
        {
          protocol: socket.protocol, // will be validated
          send: data =>
            new Promise<void>((resolve, reject) => {
              socket.send(data, err => (err ? reject(err) : resolve()));
            }), // control your data flow by timing the promise resolve
          close: (code, reason) => socket.close(code, reason), // there are protocol standard closures
          onMessage: cb => {
            const receive = this.messageQueue(socket, data =>
              this.handleSocketMessage(socket, text => this.runAsCaller(caller, () => cb(text)), data, storage)
            );
            socket.on("message", event => receive(event.toString()));
          }
        },
        // pass values to the `extra` field in the context
        <any>{ socket, request, context: caller }
      );
      this.log("INFO", "Socket once closed");
      const stop = caller
        ? watchSession(caller, error => {
            const { code, reason } = toSocketClose(error);
            socket.close(code, reason);
            // The subscriptions end now, whenever the client answers
            void Promise.allSettled([closed(code, reason)]);
          })
        : undefined;
      // notify server that the socket closed
      socket.once("close", (code, reason) => {
        this.log("INFO", "Socket closed - clean up Iterators");
        stop?.();
        closed(code, reason.toString());
      });
    });
    return this;
  }

  /**
   * The context of one operation of a WebSocket: the context of the socket, shared by all its operations, with its own
   * operation counter (`maxOperationsPerRequest`)
   * @param context - the context of the socket
   * @returns the context to run the operation with
   */
  protected socketOperationContext(context: WebContext): WebContext {
    return subscriptionsMod.socketOperationContext.call(this, context);
  }

  /**
   * Refuse the operation a WebSocket starts when the socket, or the sockets of its user, already run too many: each
   * subscription keeps listeners, and checks every event of its model again. The sockets opened without user are added
   * up per address
   * @param socket - the socket, as graphql-ws knows it: the operation being started is already one of its own
   * @returns the error to answer, undefined to run the operation
   */
  protected refuseSocketOperation(socket: SocketOperations): GraphQLError[] | undefined {
    return subscriptionsMod.refuseSocketOperation.call(this, socket);
  }

  /**
   * Forget a closed WebSocket
   * @param socket - the socket, as graphql-ws knows it
   */
  protected forgetSocket(socket: SocketOperations): void {
    subscriptionsMod.forgetSocket.call(this, socket);
  }

  /**
   * Create the HTTP and WebSocket handlers serving the current schema
   */
  protected createHandlers(): void {
    // Kept when the schema is generated again: the sockets stay open
    this.userSockets ??= new Map();
    this.socketUsers ??= new WeakMap();
    const prepare = (request: { query?: unknown; variables?: unknown; operationName?: unknown }) =>
      prepareRequest(this.schema, request, {
        limits: this.parameters.limits,
        introspection: this.isIntrospectionAllowed(),
        relationPage: this.parameters.maxOperationsPerRequest
      });
    this.handler = createHandler({
      schema: this.schema,
      context: (req: any, _) => {
        return <OperationContext>req.context;
      },
      onSubscribe: (_req, params) => prepare(params),
      onOperation: (_req, _args, result) => this.clientResult(result as ExecutionResult)
    });

    // Opening a subscription, then each of its events, is a request of its own: it gets the whole budget
    const resetCounter = (_req: unknown, _id: string, _payload: unknown, args: { contextValue?: unknown }) => {
      const context = args.contextValue as Partial<WebContext>;
      const operation = context.getExtension?.<GraphQLContextExtension>("graphql");
      if (operation) operation.count = 0;
      renewQueryBudget(context);
      renewMarkdownBudget(context);
    };
    // Define the mechanism to handle the websocket
    this.wsHandler = makeServer({
      schema: this.schema,
      // Called once per operation
      context: async req => {
        const context = (req.extra as { context?: WebContext } | undefined)?.context;
        if (context) await checkLiveSession(context);
        return context ? this.socketOperationContext(context) : {};
      },
      onSubscribe: (socket, _id, payload) => this.refuseSocketOperation(socket) ?? prepare(payload),
      onClose: socket => this.forgetSocket(socket),
      onOperation: resetCounter,
      onNext: (req, id, payload, args, result) => {
        resetCounter(req, id, payload, args);
        return this.clientResult(result as ExecutionResult);
      },
      onError: (_ctx, _id, _payload, errors) => errors.map(clientError)
    });
  }

  /**
   * What a client receives for a result: its errors as a client may read them, and nothing but an error when it is
   * larger than `limits.responseSize`
   * @param result - the result of an execution, or one event of a subscription
   * @returns the result to send
   */
  protected clientResult(result: ExecutionResult): ExecutionResult {
    const sent = result.errors ? { ...result, errors: result.errors.map(clientError) } : result;
    if (exceedsSize(sent, this.parameters.limits.responseSize)) {
      return {
        errors: [
          limitError(
            `The response is larger than the limit of ${this.parameters.limits.responseSize} bytes`,
            "RESPONSE_TOO_LARGE"
          )
        ]
      };
    }
    return sent;
  }

  /**
   * Check whether a model should be handled by this service (always returns true)
   * @param model - model class to check
   * @param name - display name of the model
   * @param context - request context
   * @returns true if the model should be processed
   */
  handleModel(model: ModelDefinition<any>, name: string, context: any): boolean {
    //throw new Error("Method not implemented.");
    return true;
  }

  /**
   * The schema in the GraphQL schema language, the input of the client generators
   * @returns the schema
   */
  schemaText(): string {
    return printSchema(this.schema);
  }

  /**
   * Serve the GraphQL schema as text or the GraphiQL IDE as HTML
   * @param ctx - incoming web context
   */
  @Route(".", ["GET"], { hidden: true })
  async schemaRoute(ctx: WebContext<any>) {
    const httpContext = ctx.getHttpContext();
    if (!this.isGraphiQLExposed()) {
      throw new WebdaError.NotFound("GraphiQL not exposed");
    }
    if (httpContext.getHeader("X-GraphiQL-Schema") === "true") {
      ctx.writeHead(200, { "Content-Type": "application/graphql" });
      ctx.write(this.schemaText());
    } else {
      ctx.writeHead(200, { "Content-Type": "text/html" });
      const escapeJsSingleQuoted = (val: string) =>
        JSON.stringify(val).slice(1, -1).replace(/'/g, "\\'").replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
      const rawUrl = httpContext.getAbsoluteUrl();
      const safeUrl = escapeJsSingleQuoted(rawUrl);
      const safeWsUrl = escapeJsSingleQuoted(rawUrl.replace(/^http/, "ws"));
      ctx.write(GraphIQL.replace("{{URL}}", () => safeUrl).replace("{{WSURL}}", () => safeWsUrl));
    }
  }

  /**
   * Read a GraphQL request as the client sent it
   *
   * It is not sanitized here: sanitizing the document would change its literals before they are parsed, and the
   * variables are not all texts of the same kind. Every argument is sanitized once graphql-js has coerced it (see
   * `sanitizeFieldArguments`), a model input with the modes of its model, an operation input from its schema.
   * @param ctx - incoming web context
   * @returns the parsed body, undefined when there is none or it is not JSON
   * @throws HttpError 413 when it is larger than `limits.requestSize`
   */
  protected async readRequest(ctx: WebContext<any>): Promise<any> {
    try {
      const { requestSize } = this.parameters.limits;
      const refuse = () => {
        throw new WebdaError.HttpError("Request oversized", 413);
      };
      if (Number(ctx.getHttpContext().getUniqueHeader("content-length")) > requestSize) refuse();
      // Without a limit of its own: a lower `requestLimit` of the server applies
      const body = await ctx.getRawInputAsString();
      if (Buffer.byteLength(body) > requestSize) refuse();
      return JSON.parse(body);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      return undefined;
    }
  }

  /**
   * Handle POST requests to the GraphQL endpoint
   * @param ctx - incoming web context with the GraphQL query body
   */
  @Route(".", ["POST"], {
    post: {
      summary: "GraphQL endpoint",
      requestBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                query: { type: "string" },
                variables: { type: "object" }
              }
            }
          }
        }
      }
    }
  })
  async endpoint(ctx: WebContext<any>) {
    const httpContext = ctx.getHttpContext();
    ctx.setExtension("graphql", { count: 0 });
    if (!this.handler) {
      throw new Error("GraphQL service is not initialized");
    }
    const [body, init] = await this.handler({
      url: httpContext.getUrl(),
      method: httpContext.getMethod(),
      headers: httpContext.getHeaders(),
      body: await this.readRequest(ctx),
      raw: ctx,
      context: ctx
    });
    ctx.writeHead(init.status, init.headers);
    ctx.write(body);
  }
}
