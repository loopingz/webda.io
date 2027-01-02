import { CoreModel, refreshSessionRoles, runWithContext, WebContext, type QueryTotal } from "@webda/core";
import { type GraphQLFieldConfig, type GraphQLResolveInfo, type SelectionSetNode } from "graphql";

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
export const QUERY_TOTAL = Symbol("webda.graphql.total");

/**
 * A query result whose `total` field can be resolved
 */
export type QueryResultWithTotal = {
  results: any[];
  continuationToken?: string;
  [QUERY_TOTAL]?: () => Promise<QueryTotal | undefined>;
};

/** The actions of a model that the model schema serves */
export const MODEL_CRUD_ACTIONS = ["get", "query", "create", "update", "delete"] as const;
/** One of the actions of a model that the model schema serves */
export type ModelCrudAction = (typeof MODEL_CRUD_ACTIONS)[number];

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
export interface RepositoryEvent {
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
export function listenAs(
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
export function lastSegment(id: string): string {
  return id.substring(id.lastIndexOf("/") + 1);
}

/**
 * Resolver of a subscription field whose events are its value, not an object holding it under the field name
 * @param source - the event
 * @returns the event
 */
export const wholeSource = (source: unknown): unknown => source;

/**
 * A subscription field as a field of the `Aggregate` type, whose source holds the last value of every selected
 * subscription: the field only sees its own
 * @param name - the field name
 * @param field - the subscription field
 * @returns the field config
 */
export function aggregateField(name: string, field: GraphQLFieldConfig<any, any>): GraphQLFieldConfig<any, any> {
  const { resolve } = field;
  return {
    ...field,
    resolve: (source, args, context, info) =>
      resolve && resolve !== wholeSource ? resolve({ [name]: source[name] }, args, context, info) : source[name]
  };
}

export const GraphIQL = `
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

/** Messages of a WebSocket waiting for their turn above which it is not read */
export const MAX_WAITING_MESSAGES = 100;

/**
 * What graphql-ws keeps of a WebSocket: its operations still running, the one being started included
 */
export type SocketOperations = { subscriptions: Record<string, unknown>; extra?: unknown };
