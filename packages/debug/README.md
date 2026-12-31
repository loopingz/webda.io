# @webda/debug module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/debug)](https://www.npmjs.com/package/@webda/debug)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-debug -->

[![Webda Debug](https://i.ytimg.com/vi/cF5Qd0jb1To/hqdefault.jpg)](https://www.youtube.com/watch?v=cF5Qd0jb1To)
<!-- /webda-video -->

> Development debug server for Webda — live request log, real-time WebSocket event feed, log buffer, and an introspection API to inspect models, routes, services, and operations while `webda debug` is running.

## When to use it

- You are running `webda debug` locally and want a dashboard that shows incoming HTTP requests, live logs, and application structure in real time.
- You need programmatic access to the Webda application's routes, models, services, and operations via an HTTP introspection API during development.
- You want structured request tracing (method, URL, status, duration) without adding production observability overhead.

## Install

```bash
pnpm add @webda/debug
```

## Configuration

Configure the service in a deployment used for development, `deployments/Local.json` for example: with `@webda/debug` in
the `devDependencies`, `webda package` refuses a packaged configuration that contains it.

```json title="deployments/Local.json"
{
  "services": {
    "debugService": {
      "type": "Webda/DebugService"
    }
  }
}
```

`webda debug` starts the debug server on port **18181** by default (`--port`), next to the application server (`--servePort`, 18080). Both listen on `127.0.0.1`; `--bind 0.0.0.0` opens the application server, for a container. No additional parameters are required for basic use — the service auto-wires to core events on `resolve()`.

Declaring the service captures nothing and opens no port: requests and logs are only kept, and the API only served,
while `webda debug` runs. Keep the service in the configuration you develop with rather than in the one you deploy
when you can.

**What it keeps and serves is filtered.** Request and response headers, URLs, bodies and errors, the application
logs, the configuration of `/api/config` and of `/api/services` go through the
[redaction filter of `@webda/workout`](../workout#redaction-of-logged-data):
passwords, tokens, cookies, card numbers and the like are replaced by a marker. Set the `redaction` parameter of the
service to add keys and patterns for the requests and the configuration. The application logs are filtered before the
service reads them, with the [filter of the loggers](../../docs/pages/Modules/core/Logging.md#redaction):
its options are the `redaction` parameter of a logger service. It is a safety net, not a guarantee: the dashboard still shows the data of your
application, treat its session token as a credential.

**Not in production.** With `NODE_ENV=production`, `webda debug` refuses to start. `NODE_ENV` is the only thing it can
read: a deployment that does not set it is not protected, so set it, and do not run `webda debug` there. If you really need it there, set
`"allowInProduction": true` on the service: the start is then logged as an error on every run.

| Parameter              | Default | Meaning                                                                     |
| ---------------------- | ------- | --------------------------------------------------------------------------- |
| `captureRequests`      | `true`  | keep headers and bodies of the requests, not only their status and duration |
| `captureBodyLimit`     | `65536` | bytes kept of a text body                                                   |
| `captureBinaryPreview` | `4`     | bytes shown of a binary body                                                |
| `redaction`            |         | options of the redaction filter applied to what is captured and served      |
| `allowInProduction`    | `false` | let the debug server start with `NODE_ENV=production`                       |

## Usage

```typescript
// Typically you don't instantiate DebugService directly.
// It is auto-registered when you run:
//   webda debug
//
// The service exposes:
//   GET  http://localhost:18181/         → Serves the bundled debug web UI (with `webda debug --web --local`)
//   GET  http://localhost:18181/api/...  → Introspection endpoints (session token required):
//     /api/routes     — registered routes
//     /api/models     — model definitions
//     /api/services   — active services
//     /api/operations — registered operations
//     /api/config     — resolved configuration, without its secrets
//   WS   ws://localhost:18181/ws         → Live event push (requests + logs)
```

## Reference

- API reference: [webda.io/typedoc/debug](https://webda.io/typedoc/debug/)
- Source: [`packages/debug`](https://github.com/loopingz/webda.io/tree/main/packages/debug)
- Related: [`@webda/otel`](../otel) for production-grade OpenTelemetry tracing; [`@webda/workout`](../workout) for the logging system whose output this service buffers.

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
