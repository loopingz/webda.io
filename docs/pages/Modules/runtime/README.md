---
sidebar_label: "@webda/runtime"
---

# runtime

<!-- webda-video:webda-runtime -->

[![Webda Runtime](https://i.ytimg.com/vi/mxvBtsk26qo/hqdefault.jpg)](https://www.youtube.com/watch?v=mxvBtsk26qo)
<!-- /webda-video -->

> Webda runtime service bundle — cluster coordination, proxy, invitation system, version endpoint, and core utility models bundled for use in any Webda deployment.

## When to use it

- You need a cluster-coordination service (`ClusterService`) to synchronize multiple Webda instances via pub/sub.
- You want a built-in `VersionService` endpoint (`GET /version`) that returns the current application version.
- You need an HTTP reverse proxy (`ProxyService`) to forward matching requests to an upstream service.
- You need an invitation/join-code workflow (`InvitationService`) for user onboarding.

## Install

```bash
pnpm add @webda/runtime
```

## What's inside

### Services

- `ClusterService` — Coordinates multiple Webda instances via a pub/sub channel; broadcasts invalidation events ([source](https://github.com/loopingz/webda.io/tree/main/packages/runtime/src/services/cluster.service.ts))
- `EchoService` — Serves a static result on a fixed route ([source](https://github.com/loopingz/webda.io/tree/main/packages/runtime/src/services/echo.service.ts))
- `InvitationService` — Token-based invitation/join-code system for model membership ([source](https://github.com/loopingz/webda.io/tree/main/packages/runtime/src/services/invitationservice.service.ts))
- `ProxyService` — HTTP reverse proxy that forwards requests matching a URL prefix to an upstream host ([source](https://github.com/loopingz/webda.io/tree/main/packages/runtime/src/services/proxy.service.ts))
- `VersionService` — Exposes a `/version` endpoint returning the application version as `text/plain` ([source](https://github.com/loopingz/webda.io/tree/main/packages/runtime/src/services/version.service.ts))

### Utility models and services

- `BinaryModel` — Base model with binary attachment support ([source](https://github.com/loopingz/webda.io/tree/main/packages/runtime/src/models/binarymodel.model.ts))
- `PasswordEncryptionService` — Registers the `password` encrypter for configuration secrets ([source](https://github.com/loopingz/webda.io/tree/main/packages/runtime/src/utils/password.service.ts))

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

### ProxyService connections

A proxied upgrade (WebSocket) is one connection with the client and one with the backend: when either closes, the other
is closed too. With `requireAuthentication`, both are cut when the session of the caller is over, and so is a response
that is still running (server-sent events, long download). See
[Open connections](../../Security/CookieConfiguration.md#open-connections).

## Reference

- API reference: see the auto-generated typedoc at `docs/pages/Modules/runtime/`.
- Source: [`packages/runtime`](https://github.com/loopingz/webda.io/tree/main/packages/runtime)
- Related: [`@webda/core`](https://github.com/loopingz/webda.io/tree/main/packages/core) for the base `Service` and `Store` classes; [`@webda/amqp`](https://github.com/loopingz/webda.io/tree/main/packages/amqp) or [`@webda/gcp`](https://github.com/loopingz/webda.io/tree/main/packages/gcp) as the pub/sub backend for `ClusterService`.
