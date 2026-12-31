# @webda/grpc module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/grpc)](https://www.npmjs.com/package/@webda/grpc)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-grpc -->

[![Webda gRPC](https://i.ytimg.com/vi/7U8lNqhHHcY/hqdefault.jpg)](https://www.youtube.com/watch?v=7U8lNqhHHcY)
<!-- /webda-video -->

> gRPC transport for Webda — exposes registered operations as gRPC services over HTTP/2, with auto-generated `.proto` files from the operation registry.

## When to use it

- You want to expose Webda operations to gRPC clients (mobile apps, microservices, inter-service calls) alongside the existing REST API.
- You are running the multi-protocol dev server (`webda debug`) and need gRPC on the same TLS port as REST and GraphQL.
- You need a generated `.proto` file that stays in sync with your operation registry automatically on every `webdac build`.

## Install

```bash
pnpm add @webda/grpc
```

## Configuration

```json
{
  "services": {
    "HttpServerH2c": {
      "type": "Webda/HttpServer",
      "port": 50051,
      "h2c": true
    },
    "grpc": {
      "type": "Webda/GrpcService",
      "protoFile": ".webda/app.proto",
      "packageName": "webda"
    }
  }
}
```

| Parameter                   | Type   | Default              | Required | Description                                                                                                                        |
| --------------------------- | ------ | -------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `protoFile`                 | string | `".webda/app.proto"` | No       | Path where the generated `.proto` file is written and loaded from                                                                  |
| `packageName`               | string | `"webda"`            | No       | Protobuf package name used in the generated `.proto`                                                                               |
| `operations` | string[] | `["*"]` | No | Operations served, with wildcards and exclusions: `["*", "!User.Delete"]` |
| `maxQueuedMessages`         | number | `1000`               | No       | Most unconsumed messages a client or bidirectional call may queue; above it the call fails with `RESOURCE_EXHAUSTED`               |
| `maxQueuedBytes`            | number | `16777216`           | No       | Most bytes of unconsumed messages a client or bidirectional call may queue; above it the call fails with `RESOURCE_EXHAUSTED`      |
| `requestTimeout`            | number | `60000`              | No       | Milliseconds a unary or server-streaming call has to send its request message; `0` disables                                        |
| `streamIdleTimeout`         | number | `60000`              | No       | Milliseconds without a message before the client of a stream is pinged; `0` never checks                                           |
| `maxCallDuration`           | number | `3600000`            | No       | Longest a unary call may last, in milliseconds; a shorter `grpc-timeout` of the client applies; `0` for no limit                   |
| `maxStreamDuration`         | number | `0`                  | No       | Longest a streaming call may last, in milliseconds; `0` for no limit                                                               |
| `maxConcurrentCalls`        | number | `10000`              | No       | Calls in progress, all clients included, above which the clients that hold the most are refused; twice this number is never passed |
| `maxCallsPerClient`         | number | `1000`               | No       | Most calls of one client in progress, streams included; `0` for no limit                                                           |
| `maxStreamsPerClient`       | number | `500`                | No       | Most streaming calls of one client in progress; `0` for no limit                                                                   |
| `maxConnectionsPerClient`   | number | `100`                | No       | Connections of one client above which its oldest ones without a call are closed; `0` for no limit                                  |
| `maxAbandonedRuns`          | number | `1000`               | No       | Runs that go on after their call, above which the clients that left the most are refused                                           |
| `maxAbandonedRunsPerClient` | number | `100`                | No       | Most runs one client may leave behind; `0` for no limit                                                                            |
| `abandonedRunTimeout`       | number | `600000`             | No       | Milliseconds an abandoned run is counted; after it a warning names its operation                                                   |
| `answeredStreamTimeout`     | number | `10000`              | No       | Milliseconds the client of an answered call has to end its HTTP/2 stream before its connection is closed                           |

## Usage

```typescript fragment
// 1. Annotate operations in your model/service:
import { Operation } from "@webda/core";

export class PostService extends Service {
  // The parameters are the input message, the return type the output message: the build reads them
  @Operation()
  async createPost(title: string, content: string): Promise<Post> {
    return Post.create({ title, content });
  }
}

// 2. Build to generate the .proto file:
//    webdac build
//    → writes .webda/app.proto

// 3. Start the server (gRPC requires HTTP/2 — configure an HttpServer with h2c: true for plaintext,
//    or autoTls: true for TLS + ALPN):
//    webda serve
//    → gRPC requests with content-type: application/grpc are routed to GrpcService

// 4. Call from a gRPC client (example using grpcurl against the h2c port 50051):
//    grpcurl -plaintext -d '{"title":"Hello"}' localhost:50051 webda.PostService/CreatePost
```

## Operations left out

An operation with `@Operation({ hidden: true })` (no transport serves it) or `@Operation({ grpc: false })` is not in the
generated `.proto` file. It is not served either when `protoFile` names it, a file written by hand or generated before
the option was set: the call fails like the call of a method that does not exist.

When a service of the application cannot be created, the others are served without it, as on the other transports. A
warning names it at the start, and its methods answer `UNIMPLEMENTED`.

## Generated messages

`webdac build` writes one message per schema the operations use. A model gets two:

- `<Model>`, from its output schema: what `Get`, `Create`, `Update`, `Patch` and `Query` return, with the
  fields the server sets (creation date, binaries...).
- `<Model>Input`, from its input schema: what `Create`, `Update` and `Patch` accept.

```proto
service TaskService {
  rpc Create(TaskInput) returns (Task);
  rpc Get(TaskPrimaryKey) returns (Task);
}
```

- A link to another model (`ModelLink`, the owner of an `OwnerModel`...) is a `string`: its key.
- A field is in a message when it is in the schema the message comes from: mark it `@readOnly` to keep it
  out of `<Model>Input`.
- A union with a single scalar type among its members (`string | null`) is that scalar. Any other union, and
  an object without declared properties, is a `google.protobuf.Struct`: the operation gets, and returns, the JSON object
  it stands for.

### Fields that are not set

Every field but a list is `optional`, the required ones included: an operation tells a field that is not set from one set
to `""`, `0` or `false`, as over REST.

- `Patch` changes the fields that are set and keeps the others. Setting `""`, `0` or `false` empties
  the field. `Update` does the same.
- A required field that is not set is refused with `INVALID_ARGUMENT`.
- Nothing distinguishes an empty list from one that is not set: `Patch` and `Update` keep the stored list, and the stored
  map for an empty `Struct`. See [Empty a list or a map](#empty-a-list-or-a-map).
- An operation or a nested object that requires a list gets an empty one when it is not set.
- `null` cannot be sent, except in a `Struct`.

A client generated from an older `.proto` file, where the required fields were not `optional`, keeps working: the numbers
and the encoding of the fields are the same. Most generated clients do not send such a field when its value is `""`, `0` or
`false`, so the server takes it as not set: `Patch` and `Update` keep the stored value, and an operation that requires it
refuses the call. Generate the client again to send these values.

An attribute `name` next to an attribute `_name` is the exception: it is not `optional`, so that `@grpc/proto-loader` can load
the generated file. `protoc` refuses this file, with or without `optional`, as both names have the same JSON form: rename one
of the attributes to generate clients with it.

### Empty a list or a map

The requests of `Update` and `Patch` have an `optional google.protobuf.FieldMask update_mask`. A list or a map that it
names and that the request leaves empty is emptied:

```js
client.Patch({ uuid, update_mask: { paths: ["tags"] } }, callback);
```

- A path is the name of the attribute as in the `.proto` file, or goes down to it through nested objects: `note.links`,
  with `note` in the request. No path goes through a list. A client that takes the mask in its JSON form (`grpcurl`) turns
  `myList` into `my_list`, which is refused.
- The other fields do not need the mask: every field that is set is written, named or not, and a value wins over the mask.
- The mask grants nothing. An attribute that the caller cannot write (`@readOnly`, `getProtectedAttributes()`) is ignored,
  as its value is. A path that is not an attribute of the request, or that is neither set nor a list or a map, is refused
  with `INVALID_ARGUMENT`. The result is validated like any input.
- `Create` takes the same message, when it has the same input: a list that the mask names is stored empty instead of absent.
- Its number is 536870911, the last one of protobuf, that no attribute can reach. A model with an attribute `update_mask` or
  `updateMask` keeps it: the mask is then named `update_mask_2`, with the same number.

The gRPC client of `@webda/sdk` sets the mask itself.

## Partial query results

A Query RPC takes a WebdaQL filter, or `SELECT title, status WHERE ...` to get only those fields plus the primary
key (see [Field selection](../../docs/pages/Modules/ql/Statements.md#field-selection)). The message types do
not change: a field that is not selected is not set, and most clients read it as its default value (`""`, `0`, `false`).
Read only the fields you selected.

## Streaming

All four modes (unary, server, client and bidirectional streams) are live: messages are sent as the generator yields,
and input messages reach the operation as they are received. Request metadata is readable through
`useContext().getHttpContext()`. See [Operations](../../docs/pages/Concepts/Operations.md#streaming-operations) for the
signatures, and for the same `async *connect(frames)` served as a WebSocket by the REST transport.

Messages are the JSON-equivalent objects of the operation: a chunk that is not an object is sent as `{ value }` and
a model is sent as its `toDTO()`, without its `@serverOnly` attributes. A compressed message ends the call with `UNIMPLEMENTED`, a message over
4 MiB (`GRPC_MAX_MESSAGE_SIZE`) with `RESOURCE_EXHAUSTED`, one that cannot be decoded with `INVALID_ARGUMENT`, and a request that ends in the middle of a message with
`INTERNAL`: an incomplete message is never handed to the operation. When
the client cancels, the generator's `return()` is called so its `finally` runs; an operation that throws
`OperationCancelledError` while the client is still connected ends with `CANCELLED`. A server that had no time to parse a
Markdown text answers `UNAVAILABLE`: the message is valid, send it again later.

## Deadlines and limits

A call ends with `DEADLINE_EXCEEDED` when:

- a unary or server-streaming call has not sent its request message after `requestTimeout` (1 minute);
- a unary call lasts longer than `maxCallDuration` (1 hour), or a streaming call longer than `maxStreamDuration` (no
  limit by default);
- the `grpc-timeout` the client sent is over, when it is shorter;
- the client is gone: after `streamIdleTimeout` (1 minute) without a message in either direction, the server pings the
  client of a stream. The stream goes on, silent or not, as long as the client answers; HTTP/2 clients do it by
  themselves.

Every limit is counted per client, so that one client only uses up its own share. A client is the authenticated user of
the call, or without one its address: an IPv4 address, or the /48 network of an IPv6 one. The calls whose session is not
loaded yet are counted apart, by address: an anonymous caller takes nothing from the users behind the same address.

| One client may hold                                     | Default | Then                    |
| ------------------------------------------------------- | ------- | ----------------------- |
| `maxCallsPerClient` calls in progress, streams included | 1000    | its calls are refused   |
| `maxStreamsPerClient` streams, silent ones included     | 500     | its streams are refused |
| `maxAbandonedRunsPerClient` abandoned runs              | 100     | its calls are refused   |

A refused call fails with `RESOURCE_EXHAUSTED`. `0` removes the limit of a client.

A new connection is never refused. It counts for the first user logged on it, or for its address as long as it carried no
call of a logged user. When a client opens more than `maxConnectionsPerClient` (100) of them, its oldest connections
without a call in progress are closed: gRPC clients reconnect at their next call.

`maxConcurrentCalls` (10 000) is the total for all clients. Once it is reached, the clients that hold the most are
refused: the ones that hold an equal part of it, or more. The others are served, up to twice this number, which the memory
of the server must hold. If anybody can register, limit the registrations, as each account has its own share. One
connection may hold `maxConcurrentStreams` calls (250, a parameter of the `HttpServer`): a client is told the limit and
queues its calls above it.

When a call is cancelled or expires, its place is free at once and its context is cancelled: the generator's `finally`
runs when it resumes. An operation that goes on without looking at its context, or waits for something that does not
come, is an abandoned run, counted against the client that left it and never against the operation. Above
`maxAbandonedRuns` (1000) in total, the clients that left the most are refused and the ones that left none never are.
After `abandonedRunTimeout` (10 minutes) a run is not counted anymore and a warning names its operation: the code still
runs, so fix the operation it names to watch `context.isCancelled`. A call cancelled above the limit of its client keeps
its place until its run ends, or for the same time.

The client of an answered call has `answeredStreamTimeout` (10 seconds) to end its HTTP/2 stream, which gRPC clients do at
once. After it the connection is closed: at once when it has no other call, otherwise when they are answered, or after
three times this delay. When more than `maxConcurrentCalls` answered streams are open in total, the client that keeps the
most loses its connection that has the most.

### Behind a proxy or a load balancer

Without `trustedProxies`, the anonymous callers behind a proxy have the address of the proxy and share the limits of one
client. The metadata a proxy adds is refused too (see below). Give the addresses of the proxy to the `HttpServer`, and
have it send `x-forwarded-for`:

```json
{
  "HttpServer": { "type": "Webda/HttpServer", "h2c": true, "trustedProxies": ["10.0.0.0/8"] },
  "Grpc": { "type": "Webda/GrpcService", "maxCallsPerClient": 2000, "maxStreamsPerClient": 1000 }
}
```

The address is then the one of the client, and the connections of the proxy are not limited. List only the addresses of
your proxies: a trusted peer chooses the address its calls are counted under. Many anonymous users behind one address you
do not control (an office, a mobile operator) still share its limits: authenticate them, or raise the `PerClient`
parameters. The same goes for a load balancer that forwards TCP only, as it sends no header: its logged users have their
own limits, its anonymous callers share one.

## Client address, host and scheme

The context of a call (`useContext().getHttpContext()`) is built by the rule of the `HttpServer` that received it:
the client address is the peer of the connection, the scheme is `https` on a TLS port and `http` otherwise. The
`x-forwarded-for`, `x-forwarded-host`, `x-forwarded-proto` and `x-forwarded-port` metadata are only read when the peer
is one of the `trustedProxies` of the `HttpServer`; from any other peer the call is refused with `PERMISSION_DENIED`,
as the same request is refused with a 400 over HTTP.

## Reference

- API reference: [webda.io/typedoc/grpc](https://webda.io/typedoc/grpc/)
- Source: [`packages/grpc`](https://github.com/loopingz/webda.io/tree/main/packages/grpc)
- Related: [`@webda/graphql`](../graphql) for the GraphQL transport; [`@webda/core`](../core) for the `OperationsTransport` base class and operation registration.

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
