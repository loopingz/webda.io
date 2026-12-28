# @webda/runtime module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/runtime)](https://www.npmjs.com/package/@webda/runtime)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

> Webda runtime service bundle — cluster coordination, proxy, invitation system, version endpoint, and core utility models bundled for use in any Webda deployment.

## When to use it

- You need a cluster-coordination service (`ClusterService`) to synchronize multiple Webda instances via pub/sub.
- You want a built-in `VersionService` endpoint (`GET /version`) that returns the current application version.
- You need an HTTP reverse proxy (`ProxyService`) to forward matching requests to an upstream service.
- You need an invitation workflow (`InvitationService`) for user onboarding.

## Install

```bash
pnpm add @webda/runtime
```

## What's inside

### Services

- `ClusterService` — Coordinates multiple Webda instances via a pub/sub channel; forwards the events that services and models list in `getClientEvents()` (static on a model) ([source](./src/services/cluster.service.ts))
- `EchoService` — Serves a static result on a fixed route ([source](./src/services/echo.service.ts))
- `InvitationService` — Invite users on an object, by uuid or by an address they have to prove ([source](./src/services/invitationservice.service.ts))
- `ProxyService` — HTTP reverse proxy that forwards requests matching a URL prefix to an upstream host ([source](./src/services/proxy.service.ts))
- `VersionService` — Exposes a `/version` endpoint returning the application version as `text/plain` ([source](./src/services/version.service.ts))

What `ClusterService` shares between the instances:

- Every message is signed with the [`CryptoService`](https://webda.io/docs/Concepts/Services/CryptoService): the instances must share its keys, as they do with a shared Registry or `keysFile`. A message without a valid signature is ignored, before anything of it is read, and gets no answer. A key that was replaced is accepted as long as the `CryptoService` accepts it.
- The signature does not hide the content: whoever can read the channel sees the events. Restrict it to the instances of the application.
- A running instance handles a message once, and only when its time is within `messageWindow` (30 seconds by default) of the clock of the instance that receives it: the clocks can differ by 30 seconds, less the delay of the pub/sub. Synchronize them (NTP). A message delivered later is lost, and a warning names the instance that sent it.
- What was received is not remembered across a restart: a message captured less than `messageWindow` before can then be handled once more. Above 50,000 messages in this window, some are refused, with a warning.
- Only the store events and the events listed in `getClientEvents()` are accepted; the others are ignored and reported as unsynchronized code.
- At most `maxMembers` other members (1000 by default) are listed; the events of the next ones are still handled.
- A model event carries the whole stored object, `@serverOnly` attributes included.
- A member is a process: its id is new at each start, also for two processes of one host or two containers of one image. An instance that stopped is listed until `ttl`. `GoogleCloudPubSub` names its subscription after the id of the machine: give a different `WEBDA_MACHINE_ID` to the processes that share one, or each message reaches only one of them.
- When the pub/sub fails, the error is logged and the instance goes on; the messages that could not be sent are lost.
- Once a pub/sub that reports it (PostgreSQL, socket) is connected again, the instance announces itself and emits `ClusterService.MessagesMissed`: events of the others may be lost. A service that keeps something they keep up to date listens to it and reads it again. During the interruption, the `/ready` endpoint of the service still answers 200, with `"degraded": true`, and the `pubsub_connected` metric is 0: every instance is interrupted at the same time, and each one still serves.

### Utility models and services

- `BinaryModel` — Base model that keeps its `data` in a binary, uploaded by every write before the object is stored; the data is replaced as a whole ([source](./src/models/binarymodel.model.ts))
- `PasswordEncryptionService` — Registers the `password` encrypter for configuration secrets ([source](./src/utils/password.service.ts))

## Quick config example

```json
{
  "services": {
    "versionService": {
      "type": "VersionService",
      "url": "/version"
    },
    "proxy": {
      "type": "ProxyService",
      "url": "/legacy",
      "backend": "http://old-service:8080"
    }
  }
}
```

### ProxyService headers

The proxy forwards the client request headers with their keys lowercased, so the headers it sets itself
(`x-forwarded-*`, `host`, and the extra headers a subclass passes to `rawProxy`) replace any client header of the
same name. It never forwards hop-by-hop headers (`connection`, `keep-alive`, `proxy-authorization`, `te`,
`trailer`, `upgrade`, ... and the headers listed in `Connection`).

The client `Authorization` and `Cookie` headers are not forwarded either: they carry the caller's credentials for
this application. Set `forwardCredentials: true` only when the backend must receive them and is trusted with them:

```json
{
  "type": "ProxyService",
  "url": "/legacy",
  "backend": "http://old-service:8080",
  "forwardCredentials": true
}
```

## Reference

- API reference: see the auto-generated typedoc at `docs/pages/Modules/runtime/`.
- Source: [`packages/runtime`](https://github.com/loopingz/webda.io/tree/main/packages/runtime)
- Related: [`@webda/core`](../core) for the base `Service` and `Store` classes; [`@webda/amqp`](../amqp) or [`@webda/gcp`](../gcp) as the pub/sub backend for `ClusterService`.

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
