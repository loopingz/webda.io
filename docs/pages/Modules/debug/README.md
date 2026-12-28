---
sidebar_label: "@webda/debug"
---

# debug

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
[redaction filter of `@webda/workout`](https://github.com/loopingz/webda.io/tree/main/packages/workout#redaction-of-logged-data):
passwords, tokens, cookies, card numbers and the like are replaced by a marker. Set the `redaction` parameter of the
service to add keys and patterns for the requests and the configuration. The application logs are filtered before the
service reads them, with the [filter of the loggers](https://github.com/loopingz/webda.io/blob/main/docs/pages/Modules/core/Logging.md#redaction):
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

- API reference: see the auto-generated typedoc at `docs/pages/Modules/debug/`.
- Source: [`packages/debug`](https://github.com/loopingz/webda.io/tree/main/packages/debug)
- Related: [`@webda/otel`](https://github.com/loopingz/webda.io/tree/main/packages/otel) for production-grade OpenTelemetry tracing; [`@webda/workout`](https://github.com/loopingz/webda.io/tree/main/packages/workout) for the logging system whose output this service buffers.
