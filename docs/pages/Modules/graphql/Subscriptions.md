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
before connecting again. See [Open connections](../../Security/CookieConfiguration.md#open-connections).

A subscription on a streamed `@Operation()` is one call of the operation, authorized when it starts, as on the other
transports.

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

The other keys of an event are sent as they are: do not put in a custom event a value its subscribers may not see. An event whose `toDTO()` throws is logged and not sent.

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
// From Post model
export class PostEvents<T extends Post> {
  Publish: { post: T };
}

export class Post extends Model {
  [WEBDA_EVENTS]: ModelEvents<this> & PostEvents<this>;

  @Operation()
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
