# @webda/graphql module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/graphql)](https://www.npmjs.com/package/@webda/graphql)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-graphql -->
[![Webda GraphQL](https://i.ytimg.com/vi/I7cc028ouSQ/hqdefault.jpg)](https://www.youtube.com/watch?v=I7cc028ouSQ)
<!-- /webda-video -->

## @webda/graphql

Auto-generates a fully functional GraphQL API — queries, mutations, **and subscriptions** — from your Webda domain models. Zero hand-written SDL required.

### When to use it

Add `@webda/graphql` when you want a GraphQL endpoint alongside (or instead of) the REST endpoint. It reads your model graph from `@webda/compiler`'s model manifest and builds the GraphQL schema dynamically. Subscriptions over WebSocket (`graphql-ws`) are enabled by default.

### Install

```bash
npm install @webda/graphql
```

### Configuration

Add the `GraphQLService` to your `webda.config.json`:

```json
{
  "services": {
    "GraphQLService": {
      "type": "Webda/GraphQLService",
      "url": "/graphql",
      "exposeGraphiQL": true,
      "globalSubscription": true
    }
  }
}
```

### Auto-generated operations

For every exposed model (e.g. `Post`) the service generates:

| Operation | Type | Description |
|-----------|------|-------------|
| `Post(uuid)` | Query | Fetch one by primary key |
| `Posts(query)` | Query | List / filter with a WebdaQL query (`LIMIT`, `OFFSET` included) |
| `createPost(Post: PostInput)` | Mutation | Create new instance |
| `updatePost(uuid, Post: PostInput)` | Mutation | Replace by primary key |
| `deletePost(uuid)` | Mutation | Delete by primary key |
| `PostsEvents` | Subscription | Stream events for all posts |
| `PostEvents(slug)` | Subscription | Stream events for a specific post (takes the primary key) |

Custom `@Operation()` methods on the model become additional mutations or queries automatically.

### Quick usage

```graphql
# Query all published posts
{ Posts { results { slug title status viewCount } } }

# Create a post
mutation {
  createPost(Post: {
    title: "Hello World"
    slug: "hello-world"
    content: "My first post content with enough text."
    status: "draft"
    viewCount: 0
  }) {
    slug
    title
  }
}
```

### Subscriptions (graphql-ws)

```graphql
subscription {
  PostsEvents {
    Created
    Updated
    Deleted
  }
}
```

The subscription server uses `graphql-ws` over WebSocket (same port as the HTTP server when TLS is enabled via `autoTls`).

### Model mutations are the model operations

`create<Model>`, `update<Model>` and `delete<Model>` call the operation a `DomainService` registers for the model (`<Model>.Create`, `.Update`, `.Delete`), the one REST, gRPC and MCP call. So a mutation gets the same permission checks in the same order, the same sanitization, the same validation against the model schema (`@pattern`, `@minLength`, `@maximum`, `@format`, enums...), the same events (the audit log sees it) and the same transaction. A refused input is a `BAD_USER_INPUT` error whose message is the REST one and whose `extensions.details.errors` holds the validation errors:

```json
{
  "message": "Product.Create InvalidInput: /name must match pattern \"^[A-Z][A-Za-z &]*$\"",
  "extensions": { "code": "BAD_USER_INPUT", "details": { "errors": [{ "instancePath": "/name", "keyword": "pattern" }] } }
}
```

A model no `DomainService` exposes has no such operation: its mutations are applied by the GraphQL service, with the same sanitization and the same schema validation, but without the operation events.

### Reads are the model operations too

A read is also the operation of the other transports: `Post(slug: "...")` calls `Post.Get`, `Posts(query: "...")` calls `Posts.Query`, and so does every object or list reached through a relation (the target of a link or of a parent, each element of a list of links, the query of a 1:n relation with the condition of the relation, as the nested REST route does). Each of them goes through `callOperation`: the same permission checks in the same order, `Webda.BeforeOperation`, `Webda.OperationSuccess` or `Webda.OperationFailure` once per object or list read (the audit log sees every read), the same dry-run and transaction handling.

So a document that reads a course, its teacher and its classroom is three `Get` operations. Their number is bounded by `maxOperationsPerRequest`. The objects read in the same tick for one request are still read from the store together (`groupReads`), whatever the operation reading them, as long as no `Webda.BeforeOperation` listener waits for something else in between, and no transaction participant is registered: each operation then reads in its own transaction.

Two things differ from the other transports, on purpose: a `SELECT` field list is refused, as the selection set chooses the fields, and the `total` of a list is counted only when it is selected, after the query operation.

A relation that is not set (an optional link, an object without parent) is `null`. A relation set to an object that no longer exists, or that the caller may not read, is `null` with a `NOT_FOUND` error at its path.

A model no `DomainService` exposes is read by the GraphQL service with the same permission checks, without the operation events. The subscriptions read their objects the same way: opening one is not an operation call, see [Subscriptions](../../docs/pages/Modules/graphql/Subscriptions.md).

### Reads are the model operations too

A read is also the operation of the other transports: `Post(slug: "...")` calls `Post.Get`, `Posts(query: "...")` calls `Posts.Query`, and so does every object or list reached through a relation (the target of a link or of a parent, each element of a list of links, the query of a 1:n relation with the condition of the relation, as the nested REST route does). Each of them goes through `callOperation`: the same permission checks in the same order, `Webda.BeforeOperation`, `Webda.OperationSuccess` or `Webda.OperationFailure` once per object or list read (the audit log sees every read), the same dry-run and transaction handling.

So a document that reads a course, its teacher and its classroom is three `Get` operations. Their number is bounded by `maxOperationsPerRequest`. The objects read in the same tick for one request are still read from the store together (`groupReads`), whatever the operation reading them, as long as no `Webda.BeforeOperation` listener waits for something else in between, and no transaction participant is registered: each operation then reads in its own transaction.

Two things differ from the other transports, on purpose: a `SELECT` field list is refused, as the selection set chooses the fields, and the `total` of a list is counted only when it is selected, after the query operation.

A relation that is not set (an optional link, an object without parent) is `null`. A relation set to an object that no longer exists, or that the caller may not read, is `null` with a `NOT_FOUND` error at its path.

A model no `DomainService` exposes is read by the GraphQL service with the same permission checks, without the operation events. The subscriptions read their objects the same way: opening one is not an operation call, see [Subscriptions](./Subscriptions.md).

### Input sanitization

The request is not sanitized as a whole: every **argument** is, once GraphQL has read it, so a value sent as a variable and the same value written in the document are treated the same way, over HTTP and over WebSocket.

| Argument | Sanitized |
| --- | --- |
| The input of a model mutation (`createPost(Post: ...)`, `updatePost`) | With the `@sanitize` modes of the model, like the body of the same REST operation: an attribute stores the same value on every transport |
| The arguments of an operation (service operations, model and behavior actions, subscriptions on a streamed operation) | From the operation input schema, like the body of the same REST operation |
| WebdaQL `query` and `filter` arguments | Not sanitized: the query is parsed, and its string literals are sanitized per attribute, like on the other transports (see the model documentation, Text sanitization, Queries) |
| Anything else: keys (`uuid`), the arguments of a field another service adds | As text: tags removed, `&`, `<`, `>` escaped |

The keys that reach a prototype (`__proto__`, `constructor`, `prototype`) or shadow a member of `Object.prototype` (`toString`, `valueOf`, `hasOwnProperty`...) are removed from every argument. A field added through the `Webda.GraphQL.Schema` event gets the same treatment without doing anything: no argument reaches a resolver unsanitized. A resolver that must sanitize an argument itself names it in the field `extensions` (`webdaRawArgs: ["name"]`).

The endpoint executes documents sent by `POST` (one per request, no batching) and over the WebSocket protocol; a `GET` only serves GraphiQL.

### Limits of a request

A request is refused before anything runs (`QUERY_TOO_COMPLEX`) when it is over one of the `limits` of the service. They apply to every document, over HTTP and over the WebSocket, subscriptions included:

| Limit | Default | Counts |
| --- | --- | --- |
| `requestSize` | `1048576` | Bytes of the body of a request: a larger one is answered 413 before it is parsed. A lower `requestLimit` of the server applies |
| `querySize` | `100000` | Characters of the query text |
| `depth` | `20` | Nesting of the fields, fragments followed (an inline fragment is not a level) |
| `fields` | `1000` | Fields selected, fragments expanded where they are spread |
| `aliases` | `100` | Aliased fields, fragments expanded where they are spread |
| `operations` | `10` | Operations defined in one document (one of them runs) |
| `filterSize` | `10000` | Characters of one `query` argument, written in the document or sent as a variable |
| `filtersSize` | `100000` | Characters of all the `query` arguments: one used by several fields counts for each |
| `cost` | `100000` | Estimated values of the response, all the operations of the document included: a field counts for one, plus one per 10 characters of its `query`, and what a list selects counts once per item — the `LIMIT` of its `query` (1000 without one, at most `maxOperationsPerRequest` for the query of a relation), 10 for any other list |
| `responseSize` | `10485760` | Bytes of one response or of one event of a subscription: a larger one is replaced by a `RESPONSE_TOO_LARGE` error. Checked once the result is built: `cost` is what bounds the work |
| `messageSize` | `1048576` | Bytes of one message received on the WebSocket |
| `socketOperations` | `100` | Operations one WebSocket runs at the same time: its subscriptions, and its queries and mutations still running. One more is answered a `TOO_MANY_SUBSCRIPTIONS` error and the socket stays open |
| `userOperations` | `1000` | Operations all the WebSockets of one user run at the same time, on one node |
| `addressOperations` | `1000` | Operations all the WebSockets opened without user from one address run at the same time, on one node. The address is the one the HTTP server resolves: behind a reverse proxy that is not declared as trusted, every client has the address of the proxy |
| `sockets` | `10000` | WebSockets open at the same time on one node, whoever opened them. One more is refused with a `503` before it is opened |

```json
{ "GraphQL": { "type": "Webda/GraphQLService", "limits": { "aliases": 300, "cost": 500000 } } }
```

`{ Posts { results { title comments { results { text } } } } }` is estimated at 1000 posts: write `Posts(query: "LIMIT 20")` when a query selects many fields or nests lists. A query sent as a variable is read from the variables of the request.

### Introspection

`introspection` defaults to the value of `exposeGraphiQL`: on in debug mode, off otherwise. When it is off, `__schema` and `__type` are refused for every caller and the error of an unknown field does not suggest the closest names, so the schema is only known to the clients that were given it; `__typename` still answers. Set `introspection: true` to let any client that reaches the endpoint read the schema (code generators, API explorers).

### Errors

An error reaches the client as it would over REST: the HTTP errors of the framework (`WebdaError.BadRequest`, `NotFound`, `Forbidden`... 4xx) keep their message, and anything else a resolver or a subscription throws is answered `Internal server error` (`INTERNAL_SERVER_ERROR`) and logged with the id found in `extensions.id` of the error. Throw a `WebdaError` or a `GraphQLError` for a message the client must read.

### GraphiQL

`exposeGraphiQL` defaults to `useCore().isDebug()` (`true` in debug mode, `false` otherwise). Set `exposeGraphiQL: true` to always enable the in-browser GraphiQL IDE at `/graphql` for development and introspection.

### Parameters

| Parameter | Default | Description |
|-----------|---------|-------------|
| `url` | `/graphql` | HTTP endpoint path |
| `models` | `["*"]` | Models served. A name without namespace is a model of the application; `!Name` excludes one |
| `exposeGraphiQL` | `useCore().isDebug()` | Serve the GraphiQL explorer UI |
| `exposeMe` | `true` | Expose `{ me { ... } }` query for current user |
| `globalSubscription` | `true` | Expose aggregate `AggregateSubscriptions` subscription |
| `exposeOperations` | `["*"]` | Operations served as GraphQL fields, with the patterns of the operation transports: `"*"`, `"Service.*"`, an exact id, `"!Id"` to exclude; `[]` serves none. An exclusion also removes the fields of a model (`"!Posts.Query"`, `"!Post.Get"`) |
| `introspection` | `exposeGraphiQL` | Answer `__schema` and `__type`, and suggest field names in errors ([details](#introspection)) |
| `limits` | see [Limits of a request](#limits-of-a-request) | What one request may ask for |
| `maxOperationsPerRequest` | `10` | Most operations of a query, a mutation or one event of a subscription: objects read, lists and totals queried, model mutations, `@Operation()` calls. Raise it if your clients batch more mutations in one request ([details](../../docs/pages/Modules/graphql/Subscriptions.md)) |
| `userModel` | `User` | Short name of the User model for `me` query |

### See also

- [Schema Generation](../../docs/pages/Modules/graphql/Schema-Generation.md)
- [Queries and Mutations](../../docs/pages/Modules/graphql/Queries-And-Mutations.md)
- [Subscriptions](../../docs/pages/Modules/graphql/Subscriptions.md)
- [@webda/core DomainService](../core/README.md) — base class for model-serving services

<!-- README_FOOTER -->

## Sponsors

<!--
Support this project by becoming a sponsor. Your logo will show up here with a link to your website. [Become a sponsor](mailto:sponsor@webda.io)
-->

Arize AI is a machine learning observability and model monitoring platform. It helps you visualize, monitor, and explain your machine learning models. [Learn more](https://arize.com)

[<img src="https://webda.io/img/sponsors/arize.svg" width="200">](https://arize.com)

Loopingz is a software development company that provides consulting and development services. [Learn more](https://loopingz.com)

[<img src="https://webda.io/img/sponsors/loopingz.png" width="200">](https://loopingz.com)

Tellae is an innovative consulting firm specialized in cities transportation issues. We provide our clients, both public and private, with solutions to support your strategic and operational decisions. [Learn more](https://tellae.fr)

[<img src="https://webda.io/img/sponsors/tellae.svg" width="200">](https://tellae.fr)
