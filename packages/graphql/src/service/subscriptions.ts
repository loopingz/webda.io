import {
  callOperation,
  isModelActionAllowed,
  ModelDefinition,
  queryModelWithPermissions,
  renewMarkdownBudget,
  renewQueryBudget,
  runWithContext,
  runWithInstanceStorage,
  sanitizeInput,
  sanitizeQueryLiterals,
  toSocketClose,
  useCore,
  useInstanceStorage,
  useModelMetadata,
  useRepository,
  WebContext,
  WebdaError,
  whileSessionLives,
  type OperationDefinition
} from "@webda/core";
import * as WebdaQL from "@webda/ql";
import { EventIterator } from "@webda/runtime";
import { FieldNode, GraphQLError, GraphQLResolveInfo } from "graphql";
import { CloseCode } from "graphql-ws";
import { nextTick } from "process";
import { EventEmitter } from "stream";
import { type WebSocket } from "ws";
import { limitError } from "../limits.js";
import { enforceModelOperationPermission, keyInputOf, operationError, sameKey } from "../mutations.js";
import { GraphQLOperationContext, publicCopy } from "../operations.js";
import { publicEvent } from "../public.js";
import {
  type GraphQLContextExtension,
  listenAs,
  MAX_WAITING_MESSAGES,
  type QueryResultWithTotal,
  type RepositoryEvent,
  type SocketOperations
} from "./types.js";

/**
 * Start a server-streaming operation for a subscription field
 * @param id - operation id
 * @param op - operation
 * @param input - operation input
 * @param context - the GraphQL request context
 * @returns the chunks; leaving the subscription cancels the operation
 */
export async function subscribeOperation(
  this: any,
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
 * Extract the list of event names from the GraphQL selection set (excluding latestEventTime)
 * @param info - GraphQL resolve info containing field selections
 * @returns array of event name strings the client subscribed to
 */
export function getSubscribedEvents(this: any, info: GraphQLResolveInfo) {
  return (info.fieldNodes[0].selectionSet?.selections || [])
    .filter(node => node.kind === "Field" && node.name.value !== "latestEventTime")
    .map(n => (<FieldNode>n).name.value);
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
export function whileAuthorized(
  this: any,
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
export async function registerAsyncIteratorQuery(
  this: any,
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
      result.results.map((r: any) => (r.getUUID() === String(evt.object_id) ? model.ref(evt.object_id).get() : r))
    );
    // The update may have removed the subscriber's access to the object
    const allowed = await Promise.all(
      result.results.map((r: any) => isModelActionAllowed(r, context, "get", model, "query"))
    );
    result.results = result.results.filter((_r: any, i: number) => allowed[i]);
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
export async function registerAsyncIterator(
  this: any,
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
export async function registerAsyncEventIterator(
  this: any,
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
  const iterator = new EventIterator(useRepository(model as any) as any, listenAs(context, eventsMap), identifier, {});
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
export async function isEventReadable(
  this: any,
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
export async function eventPayload<P>(this: any, name: string, build: () => Promise<P>): Promise<P | undefined> {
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
export function messageQueue(
  this: any,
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
export async function handleSocketMessage(
  this: any,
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
export async function runAsCaller<R>(this: any, caller: WebContext | undefined, run: () => Promise<R>): Promise<R> {
  if (!caller) {
    throw new WebdaError.Forbidden("WebSocket without caller context");
  }
  return runWithContext(caller, run);
}

/**
 * The context of one operation of a WebSocket: the context of the socket, shared by all its operations, with its own
 * operation counter (`maxOperationsPerRequest`)
 * @param context - the context of the socket
 * @returns the context to run the operation with
 */
export function socketOperationContext(this: any, context: WebContext): WebContext {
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
export function refuseSocketOperation(this: any, socket: SocketOperations): GraphQLError[] | undefined {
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
export function forgetSocket(this: any, socket: SocketOperations): void {
  for (const user of this.socketUsers.get(socket) ?? []) {
    const sockets = this.userSockets.get(user)!;
    sockets.delete(socket);
    if (sockets.size === 0) this.userSockets.delete(user);
  }
  this.socketUsers.delete(socket);
}
