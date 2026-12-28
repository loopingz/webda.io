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

| Parameter            | Type   | Default              | Required | Description                                                                                                                   |
| -------------------- | ------ | -------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `protoFile`          | string | `".webda/app.proto"` | No       | Path where the generated `.proto` file is written and loaded from                                                             |
| `packageName`        | string | `"webda"`            | No       | Protobuf package name used in the generated `.proto`                                                                          |
| `maxQueuedMessages`  | number | `1000`               | No       | Most unconsumed messages a client or bidirectional call may queue; above it the call fails with `RESOURCE_EXHAUSTED`          |
| `maxQueuedBytes`     | number | `16777216`           | No       | Most bytes of unconsumed messages a client or bidirectional call may queue; above it the call fails with `RESOURCE_EXHAUSTED` |
| `requestTimeout`     | number | `60000`              | No       | Milliseconds a unary or server-streaming call has to send its request message; `0` disables                                   |
| `streamIdleTimeout`  | number | `300000`             | No       | Milliseconds a streaming call may stay without a message received or sent; `0` disables                                       |
| `maxCallDuration`    | number | `3600000`            | No       | Longest a call may last, in milliseconds; a shorter `grpc-timeout` of the client applies; `0` only applies the client's       |
| `maxConcurrentCalls` | number | `10000`              | No       | Most calls served at the same time on all connections; above it a call fails with `RESOURCE_EXHAUSTED`                        |

## Usage

```typescript
// 1. Annotate operations in your model/service:
import { Operation } from "@webda/core";

export class PostService extends Service {
  @Operation({ input: "CreatePostInput", output: "Post" })
  async createPost(ctx: OperationContext<CreatePostInput>): Promise<Post> {
    const body = await ctx.getInput();
    return new Post(body).save();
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
  an object without declared properties, is a `google.protobuf.Struct`.

## Partial query results

A Query RPC takes a WebdaQL filter, or `SELECT title, status WHERE ...` to get only those fields plus the primary
key (see [Field selection](../../docs/pages/Modules/ql/Statements.md#field-selection)). The message types do
not change: a field that is not selected is not sent, so a required (non-`optional`) proto3 field decodes as its
default value (`""`, `0`, `false`). Read only the fields you selected.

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
`OperationCancelledError` while the client is still connected ends with `CANCELLED`.

## Deadlines and limits

A call never waits forever. It ends with `DEADLINE_EXCEEDED` when:

- a unary or server-streaming call has not sent its request message after `requestTimeout` (1 minute);
- a streaming call has neither received nor sent a message for `streamIdleTimeout` (5 minutes): a stream that is
  legitimately silent for longer needs a higher value, or an application-level heartbeat;
- it lasts longer than `maxCallDuration` (1 hour), or than the `grpc-timeout` the client sent when it is shorter.

The operation is cancelled as when the client leaves: the context is cancelled and the generator's `finally` runs when
it resumes. The HTTP/2 stream of an answered call stays open until the client ends its side: it only counts in the
streams of its connection.

`maxConcurrentCalls` (10 000) bounds the calls in progress on the whole service; above it a call is refused with
`RESOURCE_EXHAUSTED`. One connection may hold `maxConcurrentStreams` calls (250, a parameter of the `HttpServer`): a
client is told the limit and queues its calls above it.

## Client address, host and scheme

The context of a call (`useContext().getHttpContext()`) is built by the rule of the `HttpServer` that received it:
the client address is the peer of the connection, the scheme is `https` on a TLS port and `http` otherwise. The
`x-forwarded-for`, `x-forwarded-host`, `x-forwarded-proto` and `x-forwarded-port` metadata are only read when the peer
is one of the `trustedProxies` of the `HttpServer`; from any other peer the call is refused with `PERMISSION_DENIED`,
as the same request is refused with a 400 over HTTP.

## Reference

- API reference: see the auto-generated typedoc at `docs/pages/Modules/grpc/`.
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
