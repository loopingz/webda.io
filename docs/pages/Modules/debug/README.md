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

`webda debug` starts the debug server on port **18181** by default (`--port`), next to the application server (`--servePort`, 18080). No additional parameters are required for basic use — the service auto-wires to core events on `resolve()`.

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
//     /api/config     — resolved configuration
//   WS   ws://localhost:18181/ws         → Live event push (requests + logs)
```

## Reference

- API reference: see the auto-generated typedoc at `docs/pages/Modules/debug/`.
- Source: [`packages/debug`](https://github.com/loopingz/webda.io/tree/main/packages/debug)
- Related: [`@webda/otel`](https://github.com/loopingz/webda.io/tree/main/packages/otel) for production-grade OpenTelemetry tracing; [`@webda/workout`](https://github.com/loopingz/webda.io/tree/main/packages/workout) for the logging system whose output this service buffers.
