---
sidebar_position: 4
sidebar_label: Subscriptions
---

# GraphQL Subscriptions

`@webda/graphql` supports **real-time subscriptions** over WebSocket using the `graphql-ws` protocol. Subscriptions are generated automatically for each model and deliver store lifecycle events (Create, Update, Delete, Patch) to connected clients.

## Transport: graphql-ws

The subscription server uses [`graphql-ws`](https://github.com/enisdenjo/graphql-ws) — the modern, actively maintained WebSocket subprotocol for GraphQL subscriptions. It runs on the same port as the HTTP/HTTPS server.

WebSocket connection URL:

- TLS: `wss://localhost:18080/graphql`
- Plain: `ws://localhost:18080/graphql`

## Configuration

Subscriptions are enabled by default. Control them via:

```json
{
  "services": {
    "GraphQLService": {
      "type": "Webda/GraphQLService",
      "globalSubscription": true
    }
  }
}
```

| Parameter            | Default | Description                                                                                         |
| -------------------- | ------- | --------------------------------------------------------------------------------------------------- |
| `globalSubscription` | `true`  | Expose `Aggregate` (type `AggregateSubscriptions`) — a single subscription combining all the others |

The limit of operations of a request (`maxOperationsPerRequest`, 10 by default) applies over HTTP and over the WebSocket: to each query or mutation, and to each event of a subscription. What exceeds the limit fails with `TOO_MANY_OPERATIONS`. These count for one each, before they run:

- an object read, two for one read by its key at the root (`Post(slug: "...") { ... }`);
- a root list queried (`Posts(query: "") { ... }`), and its `total` when it is selected;
- a relation query, which then also counts its results;
- a `create`, `update` or `delete` mutation of a model, allowed or refused;
- an `@Operation()` called.

A WebSocket also runs a bounded number of operations at the same time: 100 by default (`limits.socketOperations`), 1000 for all the sockets of one user on a node (`limits.userOperations`), and 1000 for all the sockets opened without user from one address (`limits.addressOperations`). A node opens at most 10000 sockets (`limits.sockets`): one more is refused with a `503`, and a client retries later. Each subscription keeps its listeners and checks every event of its model again, so a client that opens one more is answered a `TOO_MANY_SUBSCRIPTIONS` error for it: the socket and its other subscriptions go on. Complete a subscription to open another one.

A subscriber that reads slower than the events come does not make the server keep them all. A subscription on an object or on a list sends states: the subscriber skips to the latest one. An events subscription sends each event: once 1000 of them wait for the subscriber, it ends with an error (`OPERATION_REFUSED`, "Too many events are waiting to be read"), and the client subscribes again.

The limit also bounds the mutations: an application that batches more than 10 of them in one request must raise `maxOperationsPerRequest` in the parameters of the GraphQL service. So must one that reads a relation filling the limit exactly: the query now costs one more than its results, so a relation of 10 objects takes 11, in addition to the object or the list that holds it.

## Auto-generated subscriptions

For each model (e.g. `Post`), the service generates:

| Subscription               | Description                                             |
| -------------------------- | ------------------------------------------------------- |
| `Post(slug: String)`       | The Post, sent again when it changes                    |
| `Posts(query: String)`     | The results of a WQL query, refreshed when Posts change |
| `PostsEvents`              | Events for all Post instances                           |
| `PostEvents(slug: String)` | Events for a specific Post by primary key               |

And with `globalSubscription: true`:

| Subscription | Description                                                        |
| ------------ | ------------------------------------------------------------------ |
| `Aggregate`  | Combined stream of the other subscriptions, selected as its fields |

## Authorization

A subscription is authorized like the operation it stands for: its feature flag, its `permission`, the scopes of the token,
the MFA and the [authorizers](../../Concepts/Operations.md).

| Subscription                           | Operation                                        |
| -------------------------------------- | ------------------------------------------------ |
| `Posts`, `PostsEvents`                 | the query operation of the model (`Posts.Query`) |
| `Post`, `PostEvents`, `Me`, `MeEvents` | the read operation of the model (`Post.Get`)     |

`canAct` also applies to the object of each value and of each event: the events of an object that became unreadable are not
sent, and its deletion is only sent to a subscriber who could still read it. An events subscription also needs `authorizeClientEvent(event, context)` of the
store of the model, which refuses by default. The events of a service only depend on its own `authorizeClientEvent`.

The operation is asked again each time the subscription delivers, with the session of the WebSocket. Once refused, the field is
`null` and the subscription ends. The authorizers receive `renewal: true` then: a call is counted once, when the
subscription opens. An event that `authorizeClientEvent` refuses is skipped.

The [roles](../models/Permissions.md) of the subscriber are read again from its user before an event is handled: a role removed
from the user stops the next event, within the 10 seconds the roles are reused.

The session is the one of the request that opened the WebSocket. It is checked again by each operation and each event, and
periodically: once it is revoked or expired, the socket closes with `4401` and `Session ended`. Refresh the token or log in
before connecting again, as the [client below](#renew-the-token) does. See
[Open connections](../../Security/CookieConfiguration.md#open-connections).

A subscription on a streamed `@Operation()` is one call of the operation, as on the other transports: it is authorized when
it starts, then periodically, and ends with an error once the subscriber lost the right to call it.

## Event types

An events subscription has one field per event of the model (its `WEBDA_EVENTS`: `Created`, `Updated`, `Patched`, `Deleted`, …), plus `latestEventTime: Long`. Each event field is the `Object` JSON scalar carrying the event payload (`{ object_id, object }` for `Created`, `{ object_id }` for `Deleted`, …), so it has no sub-selection.

### What a payload contains

The models of a payload are sent as their `toDTO()`, built as the subscriber. The raw data of a write (`patch`, `partial_update`, and an `object` or `previous` that is not a model instance) is not a model, so it depends on what the model and its subclasses may hide:

| The model, or one of its subclasses | `patch`, plain `object` and `previous`                               | `partial_update` |
| ----------------------------------- | -------------------------------------------------------------------- | ---------------- |
| hides nothing                       | sent                                                                 | sent             |
| has `@serverOnly` attributes        | the declared attributes, without the `@serverOnly` ones at any depth | left out         |
| overrides `toDTO()` or `toJSON()`   | left out                                                             | left out         |

The declared attributes are those of the `Output` schema of the model and its subclasses. A write that names an attribute by its path (`setAttribute(key, "profile.city", ...)`) is not one of them: its `patch` is empty, read the value from `object`.

The other keys of an event are sent as they are: do not put in a custom event a value its subscribers may not see. A [`toDTOAsync()`](../../Concepts/Models/Models.md#todtoasync) is awaited before the event is sent, so two events fired together may reach a subscriber in another order. An event whose `toDTO()` throws, or whose `toDTOAsync()` rejects, is logged and not sent.

Select the events you want in your subscription query:

```graphql
subscription {
  PostsEvents {
    Created
    Updated
    Deleted
  }
}
```

## Subscribing to a specific object

```graphql
subscription {
  Post(slug: "hello-world") {
    slug
    title
    status
    viewCount
  }
}
```

## Aggregate subscription

With `globalSubscription: true`, a single subscription delivers events from all models:

```graphql
subscription {
  Aggregate {
    PostsEvents {
      Created
    }
    Users(query: "") {
      results {
        uuid
        username
      }
    }
  }
}
```

Each field opens one subscription: the same field cannot be selected twice, even with an alias (`BAD_USER_INPUT`), and an `Aggregate` of more than `maxOperationsPerRequest` fields is refused before any of them is opened (`TOO_MANY_OPERATIONS`).

## Custom model events

Models can define custom events (beyond the standard lifecycle events) using `WEBDA_EVENTS`. Custom events also flow through subscriptions:

```typescript
import { Model, ModelEvents, WEBDA_EVENTS, WEBDA_PRIMARY_KEY } from "@webda/models";
import { Action } from "@webda/core";

// From Post model
export class PostEvents<T extends Post> {
  Publish: { post: T };
}

export class Post extends Model {
  [WEBDA_PRIMARY_KEY] = ["slug"] as const;
  [WEBDA_EVENTS]: ModelEvents<this> & PostEvents<this>;
  slug: string;

  @Action()
  async publish(destination: "linkedin" | "twitter"): Promise<string> {
    // ...
    return `${destination}_${this.slug}`;
  }
}
```

Custom events appear as additional fields in the subscription payload when the model emits them.

## Client example

Using `graphql-ws` in a browser or Node.js client:

```typescript
import { createClient } from "graphql-ws";
import WebSocket from "ws";

const client = createClient({
  url: "wss://localhost:18080/graphql",
  webSocketImpl: WebSocket // only needed in Node.js
});

// Subscribe to all Post events
const unsubscribe = client.subscribe(
  {
    query: `
      subscription {
        PostsEvents {
          Created
          Updated
          Deleted
        }
      }
    `
  },
  {
    next: data => console.log("Event:", JSON.stringify(data, null, 2)),
    error: err => console.error("Error:", err),
    complete: () => console.log("Subscription closed")
  }
);

// Later: unsubscribe()
```

### Renew the token

The client above stops for good when its access token expires: the server closes the socket with `4401`, and `graphql-ws`
does not connect again by itself. A client that stays longer than its token reads a new one at each connection and
subscribes again:

```typescript
import type { FormattedExecutionResult } from "graphql";
import { type Client, createClient, type SubscribePayload } from "graphql-ws";
import WebSocket from "ws";

/** The session of the socket is over: its token expired or was revoked */
const SESSION_ENDED = 4401;

/** How to connect */
export interface RenewingClientOptions {
  /** Address of the GraphQL endpoint */
  url: string;
  /**
   * Give the access token of the next connection
   *
   * `renew` is true after the server ended the previous one: use the refresh token, even if the access token looks
   * valid. Throw when that fails: the user has to log in again, and the subscriptions get the error.
   */
  getToken: (renew: boolean) => Promise<string>;
  /**
   * Longest random delay (ms) before the first try: the clients of a server that restarted connect together, so their
   * tokens expire together. It doubles after each try that failed, up to a minute
   */
  maxDelay?: number;
}

/** What a subscription calls */
export interface Handlers<T> {
  /** A value */
  next: (result: FormattedExecutionResult<T>) => void;
  /** Subscribed, for the first time or again: what happened before was not sent, read it */
  subscribed: () => void;
  /** The subscription is over: the user has to log in, or the server refused it */
  error: (error: unknown) => void;
}

/** A client that reads its token at each connection */
export class RenewingClient {
  /** Opens the connections */
  private readonly client: Client;
  /** Token of the current connection, shared by its subscriptions */
  private token?: Promise<string>;
  /** Whether the server ended the previous session */
  private renew = false;

  /**
   * Nothing is opened before the first subscription
   * @param options - how to connect
   */
  constructor(private readonly options: RenewingClientOptions) {
    let authorization: string;
    this.client = createClient({
      url: async () => {
        authorization = `Bearer ${await this.token}`;
        return options.url;
      },
      // A browser cannot set this header: it uses the session cookie, and `getToken` renews the cookie
      webSocketImpl: class extends WebSocket {
        /** @override */
        constructor(address: string, protocols: string[]) {
          super(address, protocols, { headers: { authorization } });
        }
      },
      // `subscribe` below tries again, with a new token
      retryAttempts: 0
    });
    this.client.on("closed", event => {
      this.token = undefined;
      this.renew = (event as { code?: number }).code === SESSION_ENDED;
    });
  }

  /**
   * Subscribe, over as many connections as needed
   * @param payload - the GraphQL subscription
   * @param handlers - what to call
   * @returns a function that ends the subscription
   */
  subscribe<T = Record<string, unknown>>(payload: SubscribePayload, handlers: Handlers<T>): () => void {
    const { getToken, maxDelay = 5000 } = this.options;
    let stopped = false;
    let subscribed = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    let unsubscribe = () => {};
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      unsubscribe();
    };
    const fail = (error: unknown) => {
      if (stopped) return;
      stop();
      handlers.error(error);
    };
    const start = async () => {
      try {
        // Read here: `graphql-ws` would wait forever for an address that cannot be given
        await (this.token ??= getToken(this.renew));
      } catch (error) {
        this.token = undefined;
        fail(error);
        return;
      }
      if (stopped) return;
      unsubscribe = this.client.subscribe<T, Record<string, unknown>>(payload, {
        next: result => {
          failures = 0;
          handlers.next(result);
          // The first value of a subscription tells that the server listens
          if (!subscribed) {
            subscribed = true;
            handlers.subscribed();
          }
        },
        complete: stop,
        error: error => {
          // GraphQL errors: the server refused the subscription
          if (Array.isArray(error)) return fail(error);
          if (stopped) return;
          // The connection is over: 4401, 1013 when the server cannot check the session, network
          subscribed = false;
          timer = setTimeout(start, Math.random() * Math.min(60000, maxDelay * 2 ** failures++));
        }
      });
    };
    void start();
    return stop;
  }

  /**
   * Close the connection
   * @returns once it is closed
   */
  dispose(): void | Promise<void> {
    return this.client.dispose();
  }
}
```

```typescript fragment
const client = new RenewingClient({ url: "wss://localhost:18080/graphql", getToken });

const readPosts = async () => {
  // A query of the application: replace what is shown by the answer
};

const stop = client.subscribe(
  { query: "subscription { PostsEvents { Created Updated Deleted } }" },
  {
    next: ({ data }) => console.log("Event:", data),
    subscribed: readPosts,
    error: () => console.log("Log in again")
  }
);
```

An events subscription sends a first value without event as soon as it is open: `subscribed` is called with
this first value, so nothing is lost between the list that is read and the events that follow.

**What can be missed.** The server keeps nothing for a client that is not connected: whatever happens between the end of
a connection and the new subscription is not sent again. It lasts the random delay, the renewal of the token and the
connection, longer after `1013` or a network failure.

| Subscription                                                  | After it is opened again                                                                                                                      |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| An object (`Post`, `Me`), the result of a query (`Posts`)     | The current value is sent first: nothing to do. Only the values in between are missed                                                         |
| The events (`PostsEvents`, `PostEvents`, `MeEvents`, service) | Every event in between is missed: `Created`, `Updated`, `Deleted` and your own. In `subscribed`, read the objects again with a query          |
| A streamed `@Operation()`                                     | The operation is called again from the start: give it an argument, such as the last identifier received, if it must continue where it stopped |

Compare the whole list, not only the recently changed objects: a deleted object is in no answer. An event that comes
while the list is read may already be in it: apply the events by key. An event that leaves no trace in the objects (your
own events) cannot be read again: store it in a model if no client may miss it.

## Implementation notes

- The WebSocket server is created by `GraphQLService` using the `ws` package and attached to the same Node.js HTTP server as the REST handler.
- Each subscription uses an `EventIterator` or `MergedIterator` (from `@webda/runtime`) to bridge Webda's EventEmitter-based store events to the async iterator protocol required by `graphql-ws`.
- Every message of the socket, and every event a subscription handles, runs in the context of the request that opened the socket: `useContext()` is the subscriber, as over HTTP.
- Per-object subscriptions filter events by primary key server-side, so clients only receive events for the requested object.

## Verify

```bash
# Start the blog-system dev server (requires TLS on port 18080)
cd sample-apps/blog-system
pnpm run debug
```

Then in a separate terminal, use a WebSocket client (e.g. `wscat` or a browser GraphiQL subscription tab):

```bash
# Using wscat (npm install -g wscat)
wscat --connect wss://localhost:18080/graphql --no-check \
      --subprotocol graphql-transport-ws

# Send connection init:
# {"type":"connection_init","payload":{}}

# Subscribe:
# {"id":"1","type":"subscribe","payload":{"query":"subscription { PostsEvents { Created } }"}}
```

> **Note**: The verify command requires the blog-system server to be running. The `--no-check` flag bypasses self-signed TLS certificate validation in development. The server responds with `{"type":"connection_ack"}` on successful connection.

## See also

- [Schema Generation](./Schema-Generation.md) — how models become GraphQL types
- [Queries and Mutations](./Queries-And-Mutations.md) — CRUD operations
- [@webda/models Lifecycle](../models/Lifecycle.md) — model events that drive subscriptions
- [@webda/runtime](../runtime/README.md) — `EventIterator` and `MergedIterator` internals
