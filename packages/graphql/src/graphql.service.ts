import {
  Application,
  CoreModel,
  DomainService,
  DomainServiceParameters,
  ModelDefinition,
  Route,
  WebContext,
  WebdaError,
  useApplication,
  useCore,
  useCoreEvents,
  refreshSessionRoles,
  checkLiveSession,
  toSocketClose,
  watchSession,
  whileSessionLives,
  useModelMetadata,
  useRepository,
  isModelActionAllowed,
  queryModelWithPermissions,
  renewQueryBudget,
  runWithQueryBudget,
  countModelWithPermissions,
  type QueryTotal,
  getServerOnlyAttributes,
  assertVisibleFields,
  assertFilterOnly,
  sanitizeInput,
  sanitizeQueryLiterals,
  renewMarkdownBudget,
  callOperation,
  CONDITIONED_QUERY,
  shareReadGroup,
  parseSubjectKey,
  parseOperationQuery,
  modelKeyInput,
  createOperationFilter,
  operationPatternMatches,
  getExposureRules,
  checkModelRestrictions,
  isInstanceRestricted,
  isModelRestricted,
  useInstanceStorage,
  runWithInstanceStorage,
  emitCoreEvent,
  runWithContext,
  useRouter,
  type CheckedOperation,
  type OperationDefinition,
  type OperationRule
} from "@webda/core";
import type { ModelGraph } from "@webda/compiler";
import * as WebdaQL from "@webda/ql";
import { EventIterator, MergedIterator } from "@webda/runtime";
import type { TransformCaseType } from "@webda/utils";
import {
  type ExecutionResult,
  FieldNode,
  GraphQLBoolean,
  GraphQLError,
  GraphQLFieldConfig,
  GraphQLFieldConfigArgumentMap,
  GraphQLFieldConfigMap,
  GraphQLInputObjectType,
  GraphQLInputType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLNullableInputType,
  GraphQLObjectType,
  GraphQLOutputType,
  GraphQLResolveInfo,
  GraphQLSchema,
  GraphQLString,
  GraphQLType,
  GraphQLUnionType,
  type SelectionSetNode,
  ThunkObjMap,
  printSchema
} from "graphql";
import { Handler, OperationContext, createHandler } from "graphql-http";
import { CloseCode, Server as GraphQLWSServer, makeServer } from "graphql-ws";
import type { IncomingMessage } from "http";
import { JSONSchema7, JSONSchema7Definition, JSONSchema7TypeName } from "json-schema";
import { nextTick } from "process";
import { Duplex, EventEmitter } from "stream";
import { WebSocketServer, type WebSocket } from "ws";
import { AnyScalarType } from "./types/any.js";
import { DateScalar } from "./types/date.js";
import { GraphQLLong } from "./types/long.js";
import { graphQLNames, restoreInputKeys, WEBDA_KEY } from "./names.js";
import { RAW_ARGS, sanitizeFieldArguments } from "./sanitize.js";
import { DEFAULT_LIMITS, type GraphQLLimits, exceedsSize, limitError, prepareRequest } from "./limits.js";
import {
  clientError,
  enforceModelOperationPermission,
  enforceOperation,
  findModelOperation,
  getModelOperationId,
  isInputAttribute,
  keyInputOf,
  loadForAction,
  modelOperationError,
  notFound,
  operationError,
  referenceKey,
  sameKey
} from "./mutations.js";
import {
  GRAPHQL_NAME,
  GraphQLOperationContext,
  type GraphQLPlacement,
  graphqlPlacement,
  operationTypeName,
  publicCopy,
  publicCopyAsync
} from "./operations.js";
import { convertObjectFields, publicEvent, publicField } from "./public.js";

/**
 * Whether a field of the answer of a resolver is selected, directly or through a fragment
 * @param info - the resolve info of the field being resolved
 * @param name - the name of the field looked for
 * @returns true when the selection set names it
 */
export function selectsField(info: Pick<GraphQLResolveInfo, "fieldNodes" | "fragments">, name: string): boolean {
  // The document is validated: a field of an object type has a selection, and a spread names a known fragment
  const visit = (set: SelectionSetNode): boolean =>
    set.selections.some(node => {
      if (node.kind === "Field") return node.name.value === name;
      return visit(node.kind === "InlineFragment" ? node.selectionSet : info.fragments[node.name.value].selectionSet);
    });
  return info.fieldNodes.some(node => visit(node.selectionSet as SelectionSetNode));
}

/**
 * Key of the lazy total of a query result: the `total` field calls it only when it is selected
 */
const QUERY_TOTAL = Symbol("webda.graphql.total");

/**
 * A query result whose `total` field can be resolved
 */
type QueryResultWithTotal = {
  results: any[];
  continuationToken?: string;
  [QUERY_TOTAL]?: () => Promise<QueryTotal | undefined>;
};

/** The actions of a model that the model schema serves */
const MODEL_CRUD_ACTIONS = ["get", "query", "create", "update", "delete"] as const;
/** One of the actions of a model that the model schema serves */
type ModelCrudAction = (typeof MODEL_CRUD_ACTIONS)[number];

/**
 * The fields the schema gives to the CRUD of a model, as `generateSchema()` named them
 */
export interface GraphQLModelFields {
  /** GraphQL type of the model (its input type is `<type>Input`) */
  type: string;
  /** Query field reading one object, absent when `get` is restricted (`@Restrict`) */
  get?: string;
  /** Argument of `get` holding the primary key */
  key: string;
  /** Query field querying the objects, absent when `query` is restricted (`@Restrict`) */
  query?: string;
  /** Mutation creating an object, absent when the model defines its own `create` action */
  create?: string;
  /** Mutation updating an object (merge), absent when the model defines its own `update` action */
  update?: string;
  /** Mutation deleting an object, absent when the model defines its own `delete` action */
  delete?: string;
}

/**
 * Payload of the repository events (Created, Updated, Deleted...) the subscriptions listen to
 */
interface RepositoryEvent {
  /** Primary key of the object */
  object_id: string;
  /** The object, when the event carries it */
  object?: CoreModel;
  /** Emitter of the event */
  emitterId?: string;
}

/**
 * Make event listeners run as the subscriber: an event is emitted in the context of whoever changed the object
 *
 * The roles of the subscriber are the ones it has when the event comes, not when it connected. The events start in the
 * order they come; one that waits for the roles only delays the next ones of the same listeners.
 * @param context - the subscriber context
 * @param listeners - the listeners, by event
 * @returns the listeners to register
 */
function listenAs(
  context: WebContext,
  listeners: Record<string, (evt: any) => unknown>
): Record<string, (evt: any) => unknown> {
  let turn: Promise<unknown> = Promise.resolve();
  return Object.fromEntries(
    Object.entries(listeners).map(([event, listener]) => [
      event,
      evt => {
        const authorized = turn.then(() => runWithContext(context, () => refreshSessionRoles(context)));
        turn = authorized.catch(() => undefined);
        return authorized.then(
          () => runWithContext(context, () => listener(evt)),
          // The session is over: the socket is being closed
          () => undefined
        );
      }
    ])
  );
}

/**
 * Last segment of an identifier (`Webda/User` gives `User`)
 * @param id - the identifier
 * @returns the part after the last `/`
 */
function lastSegment(id: string): string {
  return id.substring(id.lastIndexOf("/") + 1);
}

/**
 * Resolver of a subscription field whose events are its value, not an object holding it under the field name
 * @param source - the event
 * @returns the event
 */
const wholeSource = (source: unknown): unknown => source;

/**
 * A subscription field as a field of the `Aggregate` type, whose source holds the last value of every selected
 * subscription: the field only sees its own
 * @param name - the field name
 * @param field - the subscription field
 * @returns the field config
 */
function aggregateField(name: string, field: GraphQLFieldConfig<any, any>): GraphQLFieldConfig<any, any> {
  const { resolve } = field;
  return {
    ...field,
    resolve: (source, args, context, info) =>
      resolve && resolve !== wholeSource ? resolve({ [name]: source[name] }, args, context, info) : source[name]
  };
}

const GraphIQL = `
<!doctype html>
<html lang="en">
  <head>
    <title>GraphiQL</title>
    <style>
      body {
        height: 100%;
        margin: 0;
        width: 100%;
        overflow: hidden;
      }

      #graphiql {
        height: 100vh;
      }
    </style>
    <!--
      This GraphiQL example depends on Promise and fetch, which are available in
      modern browsers, but can be "polyfilled" for older browsers.
      GraphiQL itself depends on React DOM.
      If you do not want to rely on a CDN, you can host these files locally or
      include them directly in your favored resource bundler.
    -->
    <script
      crossorigin
      src="https://unpkg.com/react@18/umd/react.development.js"
    ></script>
    <script
      crossorigin
      src="https://unpkg.com/react-dom@18/umd/react-dom.development.js"
    ></script>
    <!--
      These two files can be found in the npm module, however you may wish to
      copy them directly into your environment, or perhaps include them in your
      favored resource bundler.
     -->
    <script
      src="https://unpkg.com/graphiql/graphiql.min.js"
      type="application/javascript"
    ></script>
    <link rel="stylesheet" href="https://unpkg.com/graphiql/graphiql.min.css" />
    <!-- 
      These are imports for the GraphIQL Explorer plugin.
     -->
    <script
      src="https://unpkg.com/@graphiql/plugin-explorer/dist/index.umd.js"
      crossorigin
    ></script>
    <script
      src="https://unpkg.com/graphql-ws/umd/graphql-ws.min.js"
      type="application/javascript"
    ></script>
    <link
      rel="stylesheet"
      href="https://unpkg.com/@graphiql/plugin-explorer/dist/style.css"
    />
  </head>

  <body>
    <div id="graphiql">Loading...</div>
    <script>
      const root = ReactDOM.createRoot(document.getElementById('graphiql'));
      const fetcher = GraphiQL.createFetcher({
        url: '{{URL}}',
        subscriptionUrl: '{{WSURL}}',
        headers: { 'X-GraphiQL-Schema': 'true' },
      });
      const explorerPlugin = GraphiQLPluginExplorer.explorerPlugin();
      root.render(
        React.createElement(GraphiQL, {
          fetcher,
          defaultEditorToolsVisibility: true,
          plugins: [explorerPlugin],
        }),
      );
    </script>
  </body>
</html>
`;

/**
 * Graph QL context extension interface
 */
export interface GraphQLContextExtension {
  /**
   * Get the current count of operation for this request
   */
  count?: number;
}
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

/** Messages of a WebSocket waiting for their turn above which it is not read */
const MAX_WAITING_MESSAGES = 100;

/**
 * What graphql-ws keeps of a WebSocket: its operations still running, the one being started included
 */
type SocketOperations = { subscriptions: Record<string, unknown>; extra?: unknown };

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
    if (prop?.type) {
      if (prop.type === "array" && typeof prop.items === "object" && !Array.isArray(prop.items) && prop.items.$ref) {
        prop.items = this.getJsonSchemaDefinition(prop.items, definitions);
      }
      return prop;
    }
    while (prop && prop.$ref) {
      prop = <JSONSchema7>definitions[decodeURIComponent(prop.$ref.replace("#/definitions/", ""))];
    }
    return prop || { type: "null" };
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
    this.namedTypes ??= new Map();
    const known = this.namedTypes.get(name);
    if (known) {
      if (known.shape !== shape) {
        throw new Error(
          `GraphQL type ${name} is generated for two different schemas (${known.shape} / ${shape}): give one of them another title`
        );
      }
      return known.type as T;
    }
    const type = create();
    this.namedTypes.set(name, { type, shape });
    return type;
  }

  /**
   * Reserve a type name for a type built later (its entry gets the type once built)
   * @param name - type name
   * @param shape - identity of the reserving type
   * @throws Error when the name is already taken by another shape
   */
  reserveName(name: string, shape: string): void {
    this.namedTypes ??= new Map();
    const known = this.namedTypes.get(name);
    if (known && known.shape !== shape) {
      throw new Error(
        `GraphQL type ${name} is generated for two different schemas (${known.shape} / ${shape}): give one of them another title`
      );
    }
    this.namedTypes.set(name, known || { type: undefined, shape });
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
    // `type: ["string", "null"]`: the nullable form of one type (GraphQL fields are nullable already)
    if (Array.isArray(schema?.type)) {
      const types = (schema.type as JSONSchema7TypeName[]).filter(t => t !== "null");
      if (types.length === 0) {
        return undefined;
      }
      if (types.length > 1) {
        return { type: AnyScalarType, description: schema.description };
      }
      return this.getGraphQLSchemaFromSchema({ ...schema, type: types[0] }, defaultName, input);
    }
    // A type the converter does not know maps to the Object scalar, like a missing type
    let type: GraphQLType = AnyScalarType;
    if (!schema || !schema.type) {
      type = AnyScalarType;
    } else if (schema.type === "string") {
      if (schema.format === "date-time") {
        type = DateScalar;
      } else {
        type = GraphQLString;
      }
    } else if (schema.type === "boolean") {
      type = GraphQLBoolean;
    } else if (schema.type === "array") {
      type = new GraphQLList(
        this.getGraphQLSchemaFromSchema(schema.items as JSONSchema7, schema.title || defaultName, input)?.type ||
          GraphQLString
      );
    } else if (schema.type === "integer" || schema.type === "number") {
      // Use long to handle 2^52
      type = GraphQLLong;
    } else if (schema.type === "null") {
      return undefined;
    } else if (schema.type === "object") {
      const fields: ThunkObjMap<any> = {};
      const properties = schema.properties;
      // Map does not fit well with graphql
      if (!properties) {
        return { type: AnyScalarType, description: "Map" };
      }
      // `@serverOnly` attributes are not in the schema, at any depth
      const names = this.graphQLNames(Object.keys(properties), schema.title || defaultName);
      for (const [i, field] of names) {
        const res = this.getGraphQLSchemaFromSchema(
          this.getJsonSchemaDefinition(<JSONSchema7>properties[i], schema.definitions),
          `${schema.title || defaultName}_${field}`,
          input
        );
        if (!res) continue;
        fields[field] = this.renamedField(res, i, field, input);
      }
      if (Object.keys(fields).length === 0) {
        this.log("DEBUG", "Return map for", defaultName, "because no fields");
        return { type: AnyScalarType, description: "Map" };
      }
      // A titled input type gets its own name: the output type of the same title already uses the title
      const name = schema.title ? (input ? `${schema.title}Input` : schema.title) : defaultName;
      type = this.namedType(
        name,
        `${input ? "input" : "output"}:${Object.keys(fields)
          .sort()
          .map(k => `${k}:${fields[k].type}`)
          .join(",")}`,
        () => (input ? new GraphQLInputObjectType({ fields, name }) : new GraphQLObjectType({ fields, name }))
      );
    }
    return { type, description: schema.description };
  }

  /**
   * GraphQL names of the properties of a type, see {@link graphQLNames}: a JSON key that is not a GraphQL name
   * (`available-balance`) is exposed as `availableBalance`, unless that name is taken (logged, left out)
   * @param keys - the property keys
   * @param type - the type holding them, for the log
   * @returns the GraphQL name of each key exposed
   */
  protected graphQLNames(keys: string[], type: string): Map<string, string> {
    return graphQLNames(keys, (key, name) =>
      // The real property (or the first key renamed so) keeps the name: this key stays REST only
      this.log("INFO", `Property '${key}' of ${type} is left out of GraphQL: its name '${name}' is already used`)
    );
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
    if (key === name) return config;
    return {
      ...config,
      extensions: { ...config.extensions, [WEBDA_KEY]: key },
      ...(input ? {} : { resolve: (source: any) => source?.[key] })
    };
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
    const name = `${type.name}QueryResult`;
    this.modelsMap[name] ??= new GraphQLObjectType({
      fields: {
        results: {
          type: new GraphQLList(type)
        },
        continuationToken: {
          type: GraphQLString
        },
        total: {
          type: this.getGraphQLQueryTotal(),
          description: "Total of the query, when the model allows it: with relation gte, the total is at least value",
          resolve: async (source: QueryResultWithTotal, _args, context: WebContext) => {
            const count = source?.[QUERY_TOTAL];
            if (!count) return null;
            this.countOperation(context);
            return (await count()) ?? null;
          }
        }
      },
      name
    });
    return this.modelsMap[name];
  }

  /**
   * Get or create the GraphQL type of a query total
   * @returns the `QueryTotal` type: `{ value: Int!, relation: String! }`
   */
  getGraphQLQueryTotal(): GraphQLObjectType {
    this.queryTotalType ??= new GraphQLObjectType({
      name: "QueryTotal",
      fields: {
        value: { type: new GraphQLNonNull(GraphQLInt) },
        relation: { type: new GraphQLNonNull(GraphQLString), description: "eq: exact total, gte: at least value" }
      }
    });
    return this.queryTotalType;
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
    const fields: GraphQLFieldConfigMap<any, any> = {};
    const skipFields: string[] = [];
    const attributeFilter =
      (skip = false) =>
      (info: { model: string; attribute: string }) => {
        if (serverOnly.includes(info.attribute)) {
          skipFields.push(info.attribute);
          return false;
        }
        // A relation read through the graph needs the operation it stands for: get, or query for a ModelRelated
        const exposed = this.isReachable(info.model, skip ? "query" : "get");
        if (!exposed && skip) {
          skipFields.push(info.attribute);
          this.log("INFO", `Skipping field ${info.attribute} as model ${info.model} is not exposed`);
        }
        return exposed;
      };
    if (webdaGraph && !input) {
      // In graphql parent should not be displayed
      const parent = webdaGraph.parent;
      // A parent that is not exposed stays the key its schema describes, like a link
      if (parent && !serverOnly.includes(parent.attribute) && this.isReachable(parent.model, "get")) {
        fields[parent.attribute] = {
          type: this.modelsMap[parent.model],
          resolve: async (source, _args, context) =>
            this.loadLinkedInstance(source[parent.attribute], this.app.getModel(parent.model), context)
        };
      }
      // Links should probably not be displayed
      (webdaGraph.links || []).filter(attributeFilter()).forEach(link => {
        if (link.type === "LINK") {
          fields[link.attribute] = {
            type: this.modelsMap[link.model],
            resolve: async (source, _, context) =>
              this.loadLinkedInstance(source[link.attribute], this.app.getModel(link.model), context)
          };
        } else {
          fields[link.attribute] = {
            type: new GraphQLList(this.modelsMap[link.model]),
            args: {
              filter: {
                type: GraphQLString
              }
            },
            // WebdaQL: parsed, its literals sanitized per attribute by parseFilter
            extensions: { [RAW_ARGS]: ["filter"] },
            resolve: async (source, args, context) => {
              const src = link.type === "LINKS_MAP" ? Object.values(source[link.attribute]) : source[link.attribute];
              const filter = await this.parseFilter(args.filter, this.app.getModel(link.model), context);
              return (
                await Promise.all(
                  ((src || []) as (string | { uuid: string })[]).map(i =>
                    this.loadListedInstance(i, this.app.getModel(link.model), context, filter)
                  )
                )
              ).filter(i => i !== null);
            }
          };
        }
      });
      for (const link of webdaGraph.polymorphicLinks ?? []) {
        if (serverOnly.includes(link.attribute)) continue;
        const targets = (link.models ?? Object.keys(this.modelsMap)).filter(id => this.isReachable(id, "get")).sort();
        const name = `${defaultName}_${link.attribute}`;
        const union = targets.length
          ? this.namedType(
              `${name}_Target`,
              `polymorphic targets ${targets.join(",")}`,
              () =>
                new GraphQLUnionType({
                  name: `${name}_Target`,
                  types: () => targets.map(id => this.modelsMap[id]),
                  resolveType: object => {
                    const id = this.app.getModelId(object);
                    if (id && targets.includes(id)) return this.modelsMap[id].name;
                    // A repository may return a subclass of the stored reference's declared target.
                    const base = targets.find(id => object instanceof this.app.getModel(id));
                    return base ? this.modelsMap[base].name : undefined;
                  }
                })
            )
          : undefined;
        const array = this.getJsonSchemaDefinition(
          schema.properties?.[link.attribute] as JSONSchema7,
          schema.definitions
        );
        const item = this.getJsonSchemaDefinition(array?.items as JSONSchema7, schema.definitions);
        const wrapper = this.namedType(
          `${name}_Reference`,
          `polymorphic reference ${defaultName}.${link.attribute}`,
          () =>
            new GraphQLObjectType({
              name: `${name}_Reference`,
              fields: () => ({
                ...this.getGraphQLFieldsFromSchema({ ...item, definitions: schema.definitions }, `${name}_Data`),
                model: { type: new GraphQLNonNull(GraphQLString) },
                key: { type: new GraphQLNonNull(AnyScalarType) },
                ...(union
                  ? {
                      target: {
                        type: union,
                        resolve: async (reference, _args, context) => {
                          this.countOperation(context);
                          if (!targets.includes(reference.model))
                            throw operationError(new WebdaError.NotFound("Object not found"));
                          return this.readObject(this.app.getModel(reference.model), reference.key, context);
                        }
                      }
                    }
                  : {})
              })
            })
        );
        fields[link.attribute] = {
          type: new GraphQLList(wrapper),
          resolve: source => {
            const value = source[link.attribute];
            return typeof value?.toJSON === "function" ? value.toJSON() : (value ?? []);
          }
        };
      }
      (webdaGraph.maps || []).filter(attributeFilter()).forEach(map => {
        fields[map.attribute] = {
          type: new GraphQLList(this.modelsMap[map.model]),
          args: {
            filter: {
              type: GraphQLString
            }
          },
          // WebdaQL: parsed, its literals sanitized per attribute by parseFilter
          extensions: { [RAW_ARGS]: ["filter"] },
          resolve: async (source, args, context) => {
            const modelDefinition = this.app.getModel(map.model);
            const filter = await this.parseFilter(args.filter, modelDefinition, context);
            return (
              await Promise.all(
                ((source[map.attribute] || []) as { uuid: string }[]).map(i =>
                  this.loadListedInstance(i, modelDefinition, context, filter)
                )
              )
            ).filter(i => i !== null);
          }
        };
      });
      (webdaGraph.queries || []).filter(attributeFilter(true)).forEach(query => {
        fields[query.attribute] = {
          type: this.getGraphQLQueryResult(this.modelsMap[query.model]),
          args: {
            query: {
              type: GraphQLString
            }
          },
          // WebdaQL: parsed, its literals sanitized per attribute by the query
          extensions: { [RAW_ARGS]: ["query"] },
          resolve: async (source, args, context, info) => {
            this.countOperation(context);
            const res = await this.queryRelated(
              source[query.attribute],
              this.app.getModel(query.model),
              args.query || "",
              context,
              info
            );
            this.countOperation(context, res.results.length);
            return res;
          }
        };
      });
    }
    const relations = new Set(Object.keys(fields));
    // `@serverOnly` attributes are not in the schema: never part of an output or input type
    const properties = schema.properties ?? {};
    const names = this.graphQLNames(Object.keys(properties), defaultName);
    for (const [i, field] of names) {
      // Was initiated by the known graph; inputs never carry read-only or behavior attributes
      if (
        fields[field] ||
        skipFields.includes(i) ||
        (input && ((<JSONSchema7>properties[i]).readOnly || !isInputAttribute(i, webdaGraph)))
      ) {
        continue;
      }
      const prop: any = this.getGraphQLSchemaFromSchema(
        this.getJsonSchemaDefinition(<JSONSchema7>properties[i], schema.definitions),
        `${defaultName}_${field}`,
        input
      );
      if (!prop) {
        continue;
      }

      fields[field] = this.renamedField(prop, i, field, input);
    }
    if (!input) {
      for (const field of Object.keys(fields)) {
        fields[field] = publicField(fields[field], relations.has(field) ? field : undefined);
      }
    }
    return fields;
  }

  /**
   * Whether the objects of a model can be read through the graph: the model has a type, and `@Restrict` leaves the
   * operation that reads them
   * @param id - the model id
   * @param operation - the operation the field stands for
   * @returns true when a field may resolve to its objects
   */
  protected isReachable(id: string, operation: "get" | "query"): boolean {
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
  protected isActionServed(model: any, action: ModelCrudAction): boolean {
    if (isModelRestricted(model, action)) return false;
    return this.getExclusions().length === 0 || !this.isExcluded(getModelOperationId(model, action));
  }

  /**
   * Whether `exposeOperations` excludes an operation. The exclusions apply to every field, those of the models
   * included, the rest of the list only selects the fields of the other operations
   * @param operationId - the operation id
   * @returns true when no field may stand for the operation
   */
  protected isExcluded(operationId: string): boolean {
    return !createOperationFilter(["*", ...this.getExclusions()])(operationId);
  }

  /**
   * The exclusions of `exposeOperations`
   * @returns the patterns, with their `!`
   */
  protected getExclusions(): string[] {
    return (this.parameters?.exposeOperations ?? []).filter(pattern => pattern.startsWith("!"));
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
  async loadListedInstance(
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
  protected async sanitizeKey(model: ModelDefinition<any>, key: unknown, context: WebContext): Promise<any> {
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
  protected findReadOperation(model: any, method: "modelGet" | "modelQuery"): string | undefined {
    let registered: boolean;
    try {
      registered = useInstanceStorage().operations !== undefined;
    } catch {
      // Outside of an application
      registered = false;
    }
    return registered ? findModelOperation(model, method) : undefined;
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
  protected async readObject(
    model: ModelDefinition<any>,
    key: unknown,
    context: WebContext,
    sanitize: boolean = false
  ): Promise<any> {
    const id = this.findReadOperation(model, "modelGet");
    if (!id) {
      return loadForAction(model, sanitize ? await this.sanitizeKey(model, key, context) : key, context, "get");
    }
    return this.callReadOperation(id, context, async ctx => {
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
  protected async loadLinkedInstance(reference: unknown, model: ModelDefinition<any>, context: WebContext) {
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
  async loadModelInstance(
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
  countOperation(context: WebContext, increment: number = 1) {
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
    const rootFields: GraphQLFieldConfigMap<any, any> = {};
    const mutations: GraphQLFieldConfigMap<any, any> = {};
    const subscriptions: GraphQLFieldConfigMap<any, any> = {};
    const models = this.app.getModels();
    this.modelsMap = {};
    this.queryTotalType = undefined;
    this.namedTypes = new Map();
    this.operationPlacements = {};
    this.modelFields = {};
    checkModelRestrictions(Object.values(models));
    // First pass: reserve every exposed model name (and its Input) before any type is built, so a nested
    // titled type of the same name fails whatever the model order
    const exposed: { i: string; model: any; metadata: any; schema: any; name: string }[] = [];
    for (const i in models) {
      const model = models[i];
      const metadata = useModelMetadata(model);
      if (!metadata) continue;
      // Only expose the "final" version of each model — mirrors the REST
      // transport's behavior so that an app-specific override (e.g.
      // WebdaSample/User) shadows a framework-provided one (Webda/User)
      // instead of both being registered under the same GraphQL type name.
      if (!this.ownsItsName(metadata.Identifier)) continue;
      if (!this.parameters.isIncluded(metadata.Identifier)) continue;
      // Authentication state models (Ident, RefreshToken and subclasses) are internal unless explicitly listed
      if (!this.isExposable(model, metadata.Identifier)) continue;
      const schema = this.app.getSchema(i);
      if (!schema) continue;
      const name = (metadata.ShortName || lastSegment(i)).replace("/", "_");
      this.reserveName(name, `model ${i}`);
      this.reserveName(`${name}Input`, `model input ${i}`);
      exposed.push({ i, model, metadata, schema, name });
    }
    for (const { i, model, metadata, schema, name } of exposed) {
      this.log("INFO", "Add GraphQL type", name);
      const modelGraph = metadata.Relations;
      this.modelsMap[i] = new GraphQLObjectType({
        fields: () => this.getGraphQLFieldsFromSchema(schema, name, modelGraph, false, getServerOnlyAttributes(model)),
        name
      });
      const input = new GraphQLInputObjectType({
        fields: this.getGraphQLFieldsFromSchema(
          schema,
          name + "Input",
          modelGraph,
          true,
          getServerOnlyAttributes(model)
        ),
        name: name + "Input"
      });
      // Fill the names reserved by the first pass
      this.namedTypes.set(name, { type: this.modelsMap[i], shape: `model ${i}` });
      this.namedTypes.set(`${name}Input`, { type: input, shape: `model input ${i}` });
      const actionsName = Object.keys(metadata.Actions);
      if (
        !actionsName.includes("create") &&
        this.findModelOperation(model, "modelCreate") &&
        this.isActionServed(model, "create")
      ) {
        mutations[`create${name}`] = {
          type: this.modelsMap[i],
          args: {
            [name]: { type: input }
          },
          // Sanitized with the modes of the model by the model operation
          extensions: { [RAW_ARGS]: [name] },
          resolve: async (_, args, context) => {
            this.log("INFO", "Create", name, context.getCurrentUserId());
            const data = restoreInputKeys(input, args[name]);
            return (await this.callModelOperation(model, "modelCreate", context, data))!.result;
          }
        };
      }
      const keyFields: string[] = metadata.PrimaryKey?.length ? metadata.PrimaryKey : ["uuid"];
      const uuidField = keyFields[0];
      // One argument per key field: a composite key is never read from a single joined string
      const keyArgs = Object.fromEntries(
        keyFields.map(field => [
          field,
          { type: keyFields.length > 1 ? new GraphQLNonNull(GraphQLString) : GraphQLString }
        ])
      );
      const keyOf = (args: Record<string, any>) =>
        keyFields.length > 1 ? Object.fromEntries(keyFields.map(field => [field, args[field]])) : args[uuidField];
      // An update or a delete takes the key as the query does, one argument per field (`slug`, or `post` and `tag`),
      // or as `uuid`, its canonical form whatever the model
      const namedKey = !keyFields.includes("uuid");
      const mutationKeyArgs = {
        uuid: { type: GraphQLString },
        ...(namedKey ? Object.fromEntries(keyFields.map(field => [field, { type: GraphQLString }])) : {})
      };
      const mutationKey = (args: Record<string, any>) => {
        if (!namedKey || args.uuid === undefined || args.uuid === null) return namedKey ? keyOf(args) : args.uuid;
        const given = keyFields.filter(field => args[field] !== undefined && args[field] !== null);
        const parsed: any = given.length ? parseSubjectKey(keyFields, args.uuid) : undefined;
        const key = keyFields.length > 1 ? parsed : { [uuidField]: parsed };
        if (given.some(field => key?.[field] !== args[field])) {
          throw new WebdaError.BadRequest("'uuid' and the key fields are not the same key");
        }
        return args.uuid;
      };
      if (
        !actionsName.includes("update") &&
        this.findModelOperation(model, "modelUpdate") &&
        this.isActionServed(model, "update")
      ) {
        mutations[`update${name}`] = {
          type: this.modelsMap[i],
          args: {
            [name]: { type: input },
            ...mutationKeyArgs
          },
          // Sanitized with the modes of the model by the model operation
          extensions: { [RAW_ARGS]: [name, ...Object.keys(mutationKeyArgs)] },
          resolve: async (_, args, context) => {
            const data = restoreInputKeys(input, args[name]);
            return (await this.callModelOperation(model, "modelUpdate", context, data, mutationKey(args)))!.result;
          }
        };
      }
      // check for actions
      if (
        !actionsName.includes("delete") &&
        this.findModelOperation(model, "modelDelete") &&
        this.isActionServed(model, "delete")
      ) {
        mutations[`delete${name}`] = {
          type: new GraphQLObjectType({ name: `delete${name}`, fields: { success: { type: GraphQLBoolean } } }),
          args: mutationKeyArgs,
          // Sanitized by the model operation, once the caller may call it
          extensions: { [RAW_ARGS]: Object.keys(mutationKeyArgs) },
          resolve: async (_, args, context) => {
            await this.callModelOperation(model, "modelDelete", context, undefined, mutationKey(args));
            return {
              success: true
            };
          }
        };
      }
      // The subscriptions of an object need the operation reading it, those of the collection the query
      const readable = this.isActionServed(model, "get");
      const queryable = this.isActionServed(model, "query");
      // Retrieval
      const plural = this.transformName(lastSegment(metadata.Plural));
      if (queryable) {
        rootFields[plural] = {
          type: this.getGraphQLQueryResult(this.modelsMap[i]),
          args: {
            query: {
              type: GraphQLString,
              defaultValue: ""
            }
          },
          // WebdaQL: parsed, its literals sanitized per attribute by the query
          extensions: { [RAW_ARGS]: ["query"] },
          resolve: async (_, args, context, info) => {
            this.countOperation(context);
            // Same permission filtering as the DomainService query operation
            return await this.queryModel(model, args.query || "", context, info);
          },
          subscribe: async (_source, args, context) => {
            this.log("DEBUG", "Subscription called on", args);
            return this.registerAsyncIteratorQuery(model, plural, args.query || "", context);
          }
        };
      }
      this.modelFields[i] = {
        type: name,
        ...(readable ? { get: this.transformName(lastSegment(i)) } : {}),
        key: uuidField,
        ...(queryable ? { query: plural } : {}),
        ...(mutations[`create${name}`] ? { create: `create${name}` } : {}),
        ...(mutations[`update${name}`] ? { update: `update${name}` } : {}),
        ...(mutations[`delete${name}`] ? { delete: `delete${name}` } : {})
      };
      if (readable) {
        /**
         * Subscription for a specific object
         */
        subscriptions[this.transformName(lastSegment(i))] = {
          type: this.modelsMap[i],
          args: keyArgs,
          // Sanitized by sanitizeKey
          extensions: { [RAW_ARGS]: keyFields },
          subscribe: async (_source, args, context) =>
            // The payload is keyed by the field name: the default resolver reads it from there
            this.registerAsyncIterator(model, keyOf(args), context, this.transformName(lastSegment(i)), true)
        };
      }
      const events = metadata.Events || [];
      const modelEvents: string[] = events;
      const instanceEvents: string[] = events;
      if (queryable && modelEvents.length) {
        const eventTypes: GraphQLFieldConfigMap<unknown, unknown> = {};
        modelEvents.forEach(e => {
          eventTypes[e] = {
            type: AnyScalarType
          };
        });
        eventTypes["latestEventTime"] = { type: GraphQLLong };
        /**
         * Subscription for all events on a class of objects
         */
        subscriptions[plural + "Events"] = {
          type: new GraphQLObjectType({ fields: eventTypes, name: plural + "Events" }),
          subscribe: async (_source, args, context, info) => {
            const subscribedEvents = this.getSubscribedEvents(info);
            this.log("DEBUG", "Subscription called on", model, args[uuidField], subscribedEvents);
            return this.registerAsyncEventIterator(model, null, subscribedEvents, context, plural + "Events");
          }
        };
      }
      if (readable && instanceEvents.length) {
        const eventTypes: GraphQLFieldConfigMap<unknown, unknown> = {};
        instanceEvents.forEach(e => {
          eventTypes[e] = { type: AnyScalarType };
        });
        eventTypes["latestEventTime"] = { type: GraphQLLong };
        /**
         * Subscription for event on a specific object
         */
        subscriptions[this.transformName(lastSegment(i)) + "Events"] = {
          type: new GraphQLObjectType({ fields: eventTypes, name: this.transformName(lastSegment(i)) + "Events2" }),
          args: keyArgs,
          // Sanitized by sanitizeKey
          extensions: { [RAW_ARGS]: keyFields },
          subscribe: async (_source, args, context, info) => {
            const subscribedEvents = this.getSubscribedEvents(info);
            return this.registerAsyncEventIterator(
              model,
              keyOf(args),
              subscribedEvents,
              context,
              this.transformName(lastSegment(i)) + "Events",
              true
            );
          }
        };
      }
      if (readable) {
        /**
         * Query for a specific object
         */
        rootFields[this.transformName(lastSegment(i))] = {
          type: this.modelsMap[i],
          args: keyArgs,
          // Sanitized by sanitizeKey
          extensions: { [RAW_ARGS]: keyFields },
          resolve: async (_source, args, context, _info) => {
            this.countOperation(context);
            return this.loadModelInstance(keyOf(args) || "", model, context, undefined, true);
          }
        };
      }
    }
    // Expose the current user under me
    if (this.parameters.exposeMe && !this.isExcluded("Auth.Me")) {
      const userGraph = this.app.completeNamespace(this.parameters.userModel);
      const model = this.app.getModel(this.parameters.userModel);
      const userMetadata = useModelMetadata(model);
      if (this.modelsMap[userGraph] && userMetadata && !isModelRestricted(model, "get")) {
        rootFields[this.transformName("Me")] = {
          type: this.modelsMap[userGraph],
          resolve: async (_, _args, context: WebContext) => {
            this.countOperation(context);
            const user = await context.getCurrentUser();
            // Without user there is nothing to read
            if (user) await this.authorizeMe(context);
            if (isInstanceRestricted(user, "get", model)) throw notFound();
            return user;
          }
        };
        // The subscriptions follow the operation reading the user
        if (this.isActionServed(model, "get")) {
          subscriptions["Me"] = {
            type: this.modelsMap[userGraph],
            subscribe: async (_source, _args, context) => {
              if (!context.getCurrentUserId()) {
                throw new GraphQLError("Permission denied", {
                  extensions: {
                    code: "PERMISSION_DENIED"
                  }
                });
              }
              const userModelDef = await this.getCurrentUserModel(context);
              return this.registerAsyncIterator(userModelDef, context.getCurrentUserId(), context, "Me");
            }
          };
          const userEvents = userMetadata.Events || [];
          const instanceEvents: string[] = userEvents;
          if (instanceEvents.length) {
            const eventTypes: GraphQLFieldConfigMap<unknown, unknown> = {};
            instanceEvents.forEach(e => {
              eventTypes[e] = { type: AnyScalarType };
            });
            subscriptions["MeEvents"] = {
              type: new GraphQLObjectType({ fields: eventTypes, name: "MeEvents" }),
              subscribe: async (_source, args, context, info) => {
                if (!context.getCurrentUserId()) {
                  throw new GraphQLError("Permission denied", {
                    extensions: {
                      code: "PERMISSION_DENIED"
                    }
                  });
                }
                const subscribedEvents = info.fieldNodes[0]
                  .selectionSet!.selections.filter(node => node.kind === "Field")
                  .map(n => (<FieldNode>n).name.value);
                const userModelDef = await this.getCurrentUserModel(context);
                return this.registerAsyncEventIterator(
                  userModelDef,
                  context.getCurrentUserId(),
                  subscribedEvents,
                  context,
                  "MeEvents"
                );
              }
            };
          }
        }
      } else {
        this.log("WARN", "Cannot expose me, user model is not exposed or get is restricted or type is not unavailable");
      }
    }

    const services = useCore().getServices();
    for (const i in services) {
      if ((services[i] as any)?.getClientEvents === undefined) {
        continue;
      }

      const events: string[] = (services[i] as any)?.getClientEvents() || [];
      if (events.length === 0) {
        continue;
      }
      const fields: GraphQLFieldConfigMap<unknown, unknown> = {};
      events.forEach(e => {
        fields[e] = { type: AnyScalarType };
      });
      const id = `${i}Events`;
      subscriptions[id] = {
        type: new GraphQLObjectType({
          fields,
          name: id
        }),
        subscribe: async (_source, args, context, info) => {
          const fieldsMap: Record<string, (evt: unknown) => unknown> = {};
          const authorized = (event: string) => (services[i] as any)?.authorizeClientEvent?.(event, context) !== false;
          await refreshSessionRoles(context);
          (info.fieldNodes[0].selectionSet?.selections || [])
            .filter(node => node.kind === "Field")
            .map(n => (<FieldNode>n).name.value)
            .filter(authorized)
            .forEach(
              n =>
                (fieldsMap[n] = evt =>
                  evt === undefined || !authorized(n)
                    ? undefined
                    : this.eventPayload(`${id}.${n}`, () => publicCopyAsync(evt, context)))
            );
          return new EventIterator(services[i], listenAs(context, fieldsMap), id, {}).iterate();
        }
      };
    }

    // Copy the rootFields that can be subscribed, without resolver
    for (const i in rootFields) {
      if (rootFields[i].subscribe) subscriptions[i] ??= { ...rootFields[i], resolve: undefined };
    }
    // Operations (service operations, model and behaviour actions) next to the model schema; added after the copy
    // above on purpose: a query operation is not a subscription
    this.addOperationFields(rootFields, mutations, subscriptions);
    if (this.parameters.globalSubscription) {
      // Create global type based on all previous subscriptions
      subscriptions["Aggregate"] = {
        type: new GraphQLObjectType({
          fields: () =>
            Object.fromEntries(
              Object.entries(subscriptions).map(([name, field]) => [name, aggregateField(name, field)])
            ),
          name: "AggregateSubscriptions"
        }),
        subscribe: async (_source, args2, context, info) => {
          const iterators: Record<string, unknown> = {};
          const opened = new Map<string, () => unknown>();
          for (const field of (info.fieldNodes[0].selectionSet?.selections || []).filter(
            node => node.kind === "Field"
          )) {
            const name = (<FieldNode>field).name.value;
            // A field without a subscription (`__typename`) has nothing to merge. The subscription is taken from the
            // schema, not from the field definitions: it sanitizes its arguments
            const subscribe = this.schema.getSubscriptionType()!.getFields()[name]?.subscribe;
            if (!subscribe) continue;
            // The events are merged by field name: there is one subscription per field
            if (opened.has(name)) {
              throw new GraphQLError(`Aggregate cannot select ${name} more than once`, {
                extensions: { code: "BAD_USER_INPUT" }
              });
            }
            const args: Record<string, unknown> = {};
            (<FieldNode>field).arguments?.forEach(arg => {
              // Literal values only: a list, an object, a variable or null has no `value`
              args[arg.name.value] = "value" in arg.value ? arg.value.value : undefined;
            });
            opened.set(name, () =>
              subscribe(_source, args, context, <any>{
                fieldNodes: [field] // Abusing a bit the builder currently
              })
            );
          }
          // Refused before any subscription is opened
          this.countOperation(context, opened.size);
          await Promise.all(
            [...opened].map(async ([name, open]) => {
              iterators[name] = await open();
            })
          );
          return MergedIterator.iterate({
            Aggregate: MergedIterator.iterate(iterators, true, data => {
              return Object.values(data).pop();
            })
          });
        }
      };
    }
    this.schema = this.getGraphQLSchema(rootFields, mutations, subscriptions);
    // Regenerated after init (operations registered later): serve the new schema
    if (this.handler) this.createHandlers();
  }

  /**
   * Find the registered DomainService operation id for a model CRUD method, if any
   * @param model - model class
   * @param method - the DomainService method of the operation
   * @returns the operation id, or undefined when not registered
   */
  protected findModelOperation(model: any, method: "modelCreate" | "modelUpdate" | "modelDelete"): string | undefined {
    return findModelOperation(model, method);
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
    const exposed = createOperationFilter(this.parameters.exposeOperations);
    const targets = { query: rootFields, mutation: mutations, subscription: subscriptions };
    const owners = new Map<string, string>();
    const operations = useInstanceStorage().operations ?? {};
    for (const id of Object.keys(operations).sort()) {
      const op = operations[id];
      if (!exposed(id)) continue;
      const placement = graphqlPlacement(id, op);
      if (!placement) continue;
      const target = targets[placement.kind];
      const key = `${placement.kind}.${placement.name}`;
      if (placement.kind === "subscription" && placement.name === "Aggregate" && this.parameters.globalSubscription) {
        throw new Error(
          `GraphQL subscription field Aggregate of operation ${id} is already defined by the global Aggregate subscription (globalSubscription): rename it with @Operation({ graphql: { subscription: "…" } })`
        );
      }
      if (target[placement.name]) {
        throw new Error(
          `GraphQL ${placement.kind} field ${placement.name} of operation ${id} is already defined by ${owners.get(key) ?? "the model schema"}: rename it with @Operation({ graphql: { ${placement.kind}: "…" } })`
        );
      }
      owners.set(key, `operation ${id}`);
      this.operationPlacements[id] = placement;
      const base = operationTypeName(id);
      const { args, toInput } = this.operationArgs(op, base);
      const type = this.operationOutputType(op, base);
      const description = op.description || op.summary;
      // The arguments are the operation input: sanitized by callOperation from the operation input schema, like the
      // body of the same operation over REST
      const extensions = { [RAW_ARGS]: Object.keys(args) };
      target[placement.name] =
        placement.kind === "subscription"
          ? {
              type,
              args,
              description,
              extensions,
              subscribe: async (_source, fieldArgs, context) =>
                this.subscribeOperation(id, op, toInput(fieldArgs), context),
              resolve: wholeSource
            }
          : {
              type,
              args,
              description,
              extensions,
              resolve: async (_source, fieldArgs, context) => this.runOperation(id, op, toInput(fieldArgs), context)
            };
      this.log("INFO", `Add GraphQL ${placement.kind}`, placement.name, "for operation", id);
    }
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
    const schema = op.input && op.input !== "void" ? (this.app.getSchema(op.input) as JSONSchema7) : undefined;
    if (!schema) {
      return { args: {}, toInput: () => undefined };
    }
    const resolved = this.getJsonSchemaDefinition(schema, schema.definitions);
    const properties = resolved.properties ?? {};
    const names = Object.keys(properties);
    if (resolved.type === "object" && names.length > 0 && names.every(name => GRAPHQL_NAME.test(name))) {
      const required = new Set(resolved.required ?? []);
      const args: GraphQLFieldConfigArgumentMap = {};
      for (const name of names) {
        const converted = this.getGraphQLSchemaFromSchema(
          this.getJsonSchemaDefinition(properties[name] as JSONSchema7, resolved.definitions ?? schema.definitions),
          `${base}Input_${name}`,
          true
        );
        // A property the converter cannot map still is an argument: the Object scalar takes anything
        const type = (converted?.type ?? AnyScalarType) as GraphQLNullableInputType;
        args[name] = {
          type: required.has(name) ? new GraphQLNonNull(type) : type,
          description: converted?.description
        };
      }
      return {
        args,
        toInput: fieldArgs =>
          Object.fromEntries(
            Object.entries(fieldArgs).map(([k, v]) => [k, args[k] ? restoreInputKeys(args[k].type, v) : v])
          )
      };
    }
    const converted = this.getGraphQLSchemaFromSchema(resolved, `${base}Input`, true);
    const type = (converted?.type ?? AnyScalarType) as GraphQLInputType;
    return {
      args: { input: { type } },
      toInput: fieldArgs => restoreInputKeys(type, fieldArgs.input)
    };
  }

  /**
   * GraphQL type of an operation result
   * @param op - operation
   * @param base - type name prefix
   * @returns the model type for a model output, Boolean for void, else the converted output schema
   */
  operationOutputType(op: OperationDefinition, base: string): GraphQLOutputType {
    if (!op.output || op.output === "void") {
      return GraphQLBoolean;
    }
    if (this.modelsMap[op.output]) {
      return this.modelsMap[op.output];
    }
    const schema = this.app.getSchema(op.output) as JSONSchema7;
    const converted =
      schema &&
      this.getGraphQLSchemaFromSchema(this.getJsonSchemaDefinition(schema, schema.definitions), `${base}Output`);
    return (converted?.type ?? AnyScalarType) as GraphQLOutputType;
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
    this.countOperation(context);
    const ctx = new GraphQLOperationContext(context, input, this.modelsMap[op.output] ? chunk => chunk : publicCopy);
    await ctx.init();
    // One call, as for a query: the checks, their events and the method. What refuses it before its method gave its
    // stream (a feature flag, the caller, the input, the object it runs on) is the error of the subscription, what
    // fails afterwards ends the stream
    let started = false;
    let refused = false;
    let refusal: unknown;
    await new Promise<void>(resolve => {
      ctx.onStreaming = () => {
        started = true;
        resolve();
      };
      whileSessionLives(ctx, () => callOperation(ctx, id)).then(
        () => {
          ctx.finish();
          resolve();
        },
        err => {
          if (started) return ctx.fail(err);
          refused = true;
          refusal = err;
          resolve();
        }
      );
    });
    if (refused) {
      throw operationError(refusal);
    }
    return ctx.chunks();
  }

  /**
   * Model definition of the current user, for the `Me` subscriptions
   * @param context - the caller context
   * @returns the model of the current user
   * @throws GraphQLError when the user class is not a registered model
   */
  protected async getCurrentUserModel(context: WebContext): Promise<ModelDefinition<any>> {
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
  protected async authorizeMe(context: WebContext): Promise<void> {
    if (useInstanceStorage().operations?.["Auth.Me"]) {
      await this.callReadOperation("Auth.Me", context, async () => {});
    } else {
      await enforceOperation("Auth.Me", context, undefined);
    }
  }

  /**
   * Extract the list of event names from the GraphQL selection set (excluding latestEventTime)
   * @param info - GraphQL resolve info containing field selections
   * @returns array of event name strings the client subscribed to
   */
  getSubscribedEvents(info: GraphQLResolveInfo) {
    return (info.fieldNodes[0].selectionSet?.selections || [])
      .filter(node => node.kind === "Field" && node.name.value !== "latestEventTime")
      .map(n => (<FieldNode>n).name.value);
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
  protected async queryThroughOperation(
    id: string,
    model: any,
    query: string,
    context: WebContext,
    relation?: { merged: string; condition: string },
    info?: GraphQLResolveInfo
  ): Promise<QueryResultWithTotal> {
    const count = info !== undefined && selectsField(info, "total");
    const res: QueryResultWithTotal = await this.callReadOperation(id, context, async ctx => {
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
  async queryModel(model: any, query: string, context: any, info?: GraphQLResolveInfo): Promise<QueryResultWithTotal> {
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
  protected async withTotal(
    model: any,
    query: string,
    context: any,
    condition?: string
  ): Promise<QueryResultWithTotal> {
    const res: QueryResultWithTotal = await queryModelWithPermissions(model, query, context, { condition }).catch(
      err => {
        throw operationError(err);
      }
    );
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
  protected attachTotal(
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
  protected assertNoStatement(validator: WebdaQL.QueryValidator): void {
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
  assertFilterQuery(query: string): void {
    try {
      this.assertNoStatement(parseOperationQuery(query ?? ""));
    } catch (err) {
      throw operationError(err);
    }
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
    const read = values.next.bind(values);
    const renew = async (): Promise<IteratorResult<any>> => {
      const result = await read();
      if (result.done) return result;
      try {
        await runWithContext(context, () =>
          enforceModelOperationPermission(model, context, action, input, undefined, true)
        );
        return result;
      } catch (err) {
        this.log("DEBUG", `GraphQL subscription ${field} ended: no longer authorized`, err);
        await values.return(undefined);
        return { done: false, value: { [field]: null } };
      }
    };
    // The first value was read when the subscription was authorized
    let next = () => {
      next = renew;
      return read();
    };
    return Object.assign(values, { next: () => next() });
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
    // Results are always filtered with the subscriber permissions (permission query and canAct "get")
    const runQuery = () => queryModelWithPermissions(model, query, context);
    const id = this.findReadOperation(model, "modelQuery");
    let result: QueryResultWithTotal;
    if (id) {
      // Subscribing is one call of the query operation: checked and reported as on the other transports. The pages
      // delivered after it are not new calls: the caller is asked again (whileAuthorized), nothing is reported
      result = await this.queryThroughOperation(id, model, query, context);
    } else {
      await enforceModelOperationPermission(model, context, "query", undefined, "access");
      this.assertFilterQuery(query);
      await enforceModelOperationPermission(model, context, "query", { query });
      result = await runQuery();
    }
    // The subscription outlives the request: each event is its own unit of work
    const rerunQuery = () => {
      renewQueryBudget(context);
      renewMarkdownBudget(context);
      return runQuery();
    };
    // Evaluated on the created objects as they are stored: its literals are sanitized like the page query ones
    const queryInfo = new WebdaQL.QueryValidator(query);
    await sanitizeQueryLiterals(model, queryInfo, context);
    const updatedCallback = async (evt: RepositoryEvent) => {
      this.log("TRACE", "Event from", evt.emitterId, evt.object_id);
      if (!result.results.find(e => String(evt.object_id) === e.getUUID())) return;
      // We rely on the cache of the store to get the full object
      // We let the other listeners finish before returning the object
      await new Promise(resolve => nextTick(resolve));
      result.results = await Promise.all(
        result.results.map(r => (r.getUUID() === String(evt.object_id) ? model.ref(evt.object_id).get() : r))
      );
      // The update may have removed the subscriber's access to the object
      const allowed = await Promise.all(
        result.results.map(r => isModelActionAllowed(r, context, "get", model, "query"))
      );
      result.results = result.results.filter((_r, i) => allowed[i]);
      return {
        continuationToken: result.continuationToken,
        results: result.results
      };
    };
    const events = {
      Updated: updatedCallback,
      // Deleted is different as we need to return null
      Deleted: async (evt: RepositoryEvent) => {
        if (!result.results.find(e => String(evt.object_id) === e.getUUID())) return;
        result = await rerunQuery();
        return result;
      },
      Created: async (evt: RepositoryEvent) => {
        // If object match the query and is not in the result and can be read by the user
        if (
          queryInfo.eval(evt.object) &&
          !queryInfo.getOffset() &&
          (await isModelActionAllowed(evt.object, context, "get", model, "query"))
        ) {
          // Should check with the order by of the query to see if we need to recompute
          result = await rerunQuery();
          return result;
        }
        return;
      },
      Patched: updatedCallback,
      PartialUpdated: updatedCallback
    };
    // Listen on the model's repository typed events (Created/Updated/...) instead
    // of the legacy Store.* events.
    const iterator = new EventIterator(
      useRepository(model as any) as unknown as EventEmitter,
      listenAs(context, events),
      plural,
      result,
      // Each value is the whole page: a subscriber slower than the changes skips to the latest
      { latest: true }
    );
    return this.whileAuthorized(iterator.iterate(), plural, model, "query", { query }, context);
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
    const updatedCallback = async (evt: RepositoryEvent) => {
      this.log("INFO", "Event from", evt.emitterId, evt.object_id);
      if (!sameKey(model, evt.object_id, uuid)) return;
      // We rely on the cache of the store to get the full object
      // We let the other listeners finish before returning the object
      await new Promise(resolve => nextTick(resolve));
      let updated: any;
      try {
        updated = await model.ref(evt.object_id).get();
      } catch {
        // Gone between the event and the read
      }
      // The update may have removed the subscriber's access: report it like a deletion (a throwing canAct refuses)
      return updated && (await isModelActionAllowed(updated, context, "get", model)) ? updated : null;
    };
    const events = {
      Updated: updatedCallback,
      // Deleted is different as we need to return null
      Deleted: (evt: RepositoryEvent) => {
        if (!sameKey(model, evt.object_id, uuid)) return;
        return null;
      },
      Patched: updatedCallback,
      PartialUpdated: updatedCallback
    };
    // Subscribing is one read of the object, through its `Get` operation when it has one: a refused read answers like
    // a missing object. The values delivered after it are not new calls
    const modelInstance = await this.readObject(model, uuid, context, sanitize);
    // The events name the object by its stored key: the caller is authorized, the key it sent can be sanitized
    if (sanitize) uuid = await sanitizeInput(uuid);
    // Listen on the model's repository typed events instead of legacy Store.* events.
    const field = identifier || useModelMetadata(model as any)?.Identifier;
    const iterator = new EventIterator(
      useRepository(model as any) as any,
      listenAs(context, events),
      field,
      modelInstance,
      // Each value is the whole object: a subscriber slower than the changes skips to the latest
      { latest: true }
    );
    return this.whileAuthorized(iterator.iterate(), field, model, "get", keyInputOf(model, uuid), context);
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
    const authorized = (event: string) =>
      (useCore().getModelStore(model as any) as any)?.authorizeClientEvent?.(event, context) !== false;
    let readable = Promise.resolve(true);
    const updatedCallback = (eventName: string) => async (evt: RepositoryEvent) => {
      if (!authorized(eventName)) return;
      // A class-wide subscription (uuid null) receives the events of every object of the model
      if (uuid !== null && !sameKey(model, evt.object_id, uuid)) return;
      // Only the events of objects the subscriber can read: an object that is gone or unreadable is skipped. The deletion
      // of the object subscribed to is sent to who could still read it
      if (uuid === null || eventName !== "Deleted") {
        readable = this.isEventReadable(evt, model, context, uuid === null ? "query" : undefined);
      }
      if (!(await readable)) return;
      return this.eventPayload(`${identifier}.${eventName}`, async () => ({
        latestEventTime: Date.now(),
        [eventName]: await publicEvent(evt, model, context)
      }));
    };
    const eventsMap: Record<string, (evt: RepositoryEvent) => Promise<unknown>> = {};
    if (uuid !== null) {
      // Listening to an object requires reading it: a refused read answers like a missing object
      await this.readObject(model, uuid, context, sanitize);
      if (sanitize) uuid = await sanitizeInput(uuid);
    } else {
      // The events hold the objects of the class: listening to them requires querying them
      await enforceModelOperationPermission(model, context, "query", { query: "" });
    }
    events.filter(authorized).forEach(e => (eventsMap[e] = updatedCallback(e)));

    // Ensure we have the permission to listen to the object
    if (Object.keys(eventsMap).length === 0) {
      throw new GraphQLError("Permission denied", {
        extensions: {
          code: "PERMISSION_DENIED"
        }
      });
    }
    // Source events from the model's repository; authorization above still
    // consults the store via authorizeClientEvent.
    // The first value only tells that the subscription is open: every event field of it is null
    const iterator = new EventIterator(
      useRepository(model as any) as any,
      listenAs(context, eventsMap),
      identifier,
      {}
    );
    const [action, input] =
      uuid === null ? (["query", { query: "" }] as const) : (["get", keyInputOf(model, uuid)] as const);
    return this.whileAuthorized(iterator.iterate(), identifier, model, action, input, context);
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
    // The raw data of a write is not enough to decide: the stored object is
    let object = evt.object instanceof (model as any) ? evt.object : undefined;
    if (!object) {
      try {
        object = await model.ref(evt.object_id).get();
      } catch {
        return false;
      }
    }
    return !!object && (await isModelActionAllowed(object, context, "get", model, operation));
  }

  /**
   * Build the payload of an event for a subscriber; an event whose models have no public form (their `toDTO()` throws
   * or rejects) is logged and not sent
   * @param name - the event, for the log
   * @param build - builds the payload
   * @returns the payload, undefined when there is nothing to send
   */
  protected async eventPayload<P>(name: string, build: () => Promise<P>): Promise<P | undefined> {
    try {
      return await build();
    } catch (err) {
      this.log("ERROR", `GraphQL event ${name} dropped`, err);
      return undefined;
    }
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
    const waiting: string[] = [];
    const next = () => {
      if (socket.readyState !== socket.OPEN) {
        waiting.length = 0;
        return;
      }
      handle(waiting[0]);
      waiting.shift();
      if (waiting.length) setImmediate(next);
      else if (socket.isPaused) socket.resume();
    };
    return data => {
      if (waiting.push(data) === 1) setImmediate(next);
      if (waiting.length === MAX_WAITING_MESSAGES) socket.pause();
    };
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
    try {
      // wait for the the operation to complete
      // - if init message, waits for connect
      // - if query/mutation, waits for result
      // - if subscription, waits for complete
      // The socket events fire outside the instance storage: re-enter it for the resolvers
      await runWithInstanceStorage(storage, () => cb(data));
    } catch (err) {
      if (err instanceof WebdaError.SessionEnded || err instanceof WebdaError.SessionUnverified) {
        const { code, reason } = toSocketClose(err);
        socket.close(code, reason);
        return;
      }
      // all errors that could be thrown during the execution of operations will be caught here
      this.log("ERROR", "GraphQL websocket message failed", err);
      // A close reason is limited to 123 bytes and must not leak internal details
      socket.close(CloseCode.InternalServerError, "Internal server error");
    }
  }

  /**
   * Handle a WebSocket message in the context of the request that opened the socket, like an HTTP request
   * @param caller - the context of the upgrade request
   * @param run - handles the message
   * @returns what the handler returns
   * @throws WebdaError.Forbidden without context: outside of one, the resolvers would run as the application itself
   */
  protected async runAsCaller<R>(caller: WebContext | undefined, run: () => Promise<R>): Promise<R> {
    if (!caller) {
      throw new WebdaError.Forbidden("WebSocket without caller context");
    }
    return runWithContext(caller, run);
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
    // Emit Webda.GraphQL.Schema to allow other services to contribute
    (this as any).emit("Webda.GraphQL.Schema", {
      rootFields,
      mutations,
      subscription
    });
    // Every resolver, the ones other services contributed included, receives sanitized arguments
    return sanitizeFieldArguments(
      convertObjectFields(
        new GraphQLSchema({
          query: new GraphQLObjectType({
            name: "Query",
            fields: rootFields
          }),
          types: Object.values(this.modelsMap),
          subscription:
            Object.keys({ ...subscription }).length > 0
              ? new GraphQLObjectType({ fields: { ...subscription }, name: "Subscription" })
              : null,
          mutation:
            Object.keys(mutations).length > 0 ? new GraphQLObjectType({ fields: mutations, name: "Mutations" }) : null
        })
      )
    );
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
    const counter: GraphQLContextExtension = { count: 0 };
    const getExtension = (name: string) => (name === "graphql" ? counter : context.getExtension(name));
    return new Proxy(context, {
      get: (target, property, receiver) =>
        property === "getExtension" ? getExtension : Reflect.get(target, property, receiver)
    });
  }

  /**
   * Refuse the operation a WebSocket starts when the socket, or the sockets of its user, already run too many: each
   * subscription keeps listeners, and checks every event of its model again. The sockets opened without user are added
   * up per address
   * @param socket - the socket, as graphql-ws knows it: the operation being started is already one of its own
   * @returns the error to answer, undefined to run the operation
   */
  protected refuseSocketOperation(socket: SocketOperations): GraphQLError[] | undefined {
    const { socketOperations, userOperations, addressOperations } = this.parameters.limits;
    const running = (one: SocketOperations) => Object.keys(one.subscriptions).length;
    if (running(socket) > socketOperations) {
      return [
        limitError(`A WebSocket runs at most ${socketOperations} operations at the same time`, "TOO_MANY_SUBSCRIPTIONS")
      ];
    }
    const context = (socket.extra as { context?: WebContext } | undefined)?.context;
    const user = context?.getCurrentUserId();
    // Without user, the sockets of an address are added up: an anonymous caller opens as many sockets as it wants
    const owner = user ? `user:${user}` : `address:${context?.getHttpContext()?.getClientIp() ?? ""}`;
    const limit = user ? userOperations : addressOperations;
    const sockets = this.userSockets.get(owner) ?? new Set();
    this.userSockets.set(owner, sockets.add(socket));
    this.socketUsers.set(socket, (this.socketUsers.get(socket) ?? new Set<string>()).add(owner));
    let total = 0;
    for (const one of sockets) total += running(one);
    if (total > limit) {
      return [
        limitError(
          `The WebSockets ${user ? "of a user" : "opened without user from an address"} run at most ${limit} operations at the same time`,
          "TOO_MANY_SUBSCRIPTIONS"
        )
      ];
    }
    return undefined;
  }

  /**
   * Forget a closed WebSocket
   * @param socket - the socket, as graphql-ws knows it
   */
  protected forgetSocket(socket: SocketOperations): void {
    for (const user of this.socketUsers.get(socket) ?? []) {
      const sockets = this.userSockets.get(user)!;
      sockets.delete(socket);
      if (sockets.size === 0) this.userSockets.delete(user);
    }
    this.socketUsers.delete(socket);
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
