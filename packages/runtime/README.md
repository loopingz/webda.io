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

<!-- webda-video:webda-runtime -->

[![Webda Runtime](https://i.ytimg.com/vi/mxvBtsk26qo/hqdefault.jpg)](https://www.youtube.com/watch?v=mxvBtsk26qo)
<!-- /webda-video -->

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

- `ClusterService` — Coordinates multiple Webda instances via a pub/sub channel; forwards the events that services and models list in `getClientEvents()` (static on a model) ([source](https://github.com/loopingz/webda.io/tree/main/packages/runtime/src/services/cluster.service.ts))
- `EchoService` — Serves a static result on a fixed route ([source](https://github.com/loopingz/webda.io/tree/main/packages/runtime/src/services/echo.service.ts))
- `InvitationService` — Invite users on an object, by uuid or by an address they have to prove ([source](https://github.com/loopingz/webda.io/tree/main/packages/runtime/src/services/invitationservice.service.ts))
- `ProxyService` — HTTP reverse proxy that forwards requests matching a URL prefix to an upstream host ([source](https://github.com/loopingz/webda.io/tree/main/packages/runtime/src/services/proxy.service.ts))
- `VersionService` — Exposes a `/version` endpoint returning the application version as `text/plain` ([source](https://github.com/loopingz/webda.io/tree/main/packages/runtime/src/services/version.service.ts))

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
- Once a pub/sub that reports it (PostgreSQL, socket) is connected again, the instance announces itself and emits `ClusterService.MessagesMissed`: events of the others may be lost. A service that keeps something they keep up to date listens to it and reads it again. A service that has `getClusterEvents()` overrides `clusterEventsMissed()`: the `IAMService` reads the policies again. During the interruption, the `/ready` endpoint of the service still answers 200, with `"degraded": true`, and the `pubsub_connected` metric is 0: every instance is interrupted at the same time, and each one still serves. The `healthPath` of the `HttpServer` has the same `"degraded": true`.

The parameters of `Webda/ClusterService`:

<!-- webda-parameters: runtime Webda/ClusterService -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `acceptUnsigned` | boolean | `false` | Accept the messages without signature, and send messages that the instances that do not sign can read |
| `keepAlive` | number | `30000` | Milliseconds between two keep alive messages of this instance |
| `maxMembers` | number | `1000` | Other members known at most: the next ones are not listed, their events are still handled |
| `messageWindow` | number | `30000` | Milliseconds between the time of a message and the clock of the instance that receives it, before or after: a message outside is refused. It covers the difference between the clocks and the delay of the pub/sub |
| `pubsub` | string | `"PubSub"` | Name of the pub/sub service the instances exchange their messages on |
| `ttl` | number | — | Milliseconds after its last keep alive a member is removed from the members (defaults to twice `keepAlive`) |
| `unsyncCodeAlert` | boolean | — | Warn when a message names a service, a model or an event this instance does not have: once when not set, at each message with `true`, never with `false` |

<!-- /webda-parameters -->

### Utility models and services

- `BinaryModel` — Base model that keeps its `data` in a binary, uploaded by every write before the object is stored; the data is replaced as a whole ([source](https://github.com/loopingz/webda.io/tree/main/packages/runtime/src/models/binarymodel.model.ts))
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

### ProxyService

`ProxyService` forwards the HTTP requests and the WebSocket upgrades made under its `url` to `backend`.

| Parameter               | Default | Meaning                                                                                         |
| ----------------------- | ------- | ----------------------------------------------------------------------------------------------- |
| `url`                   |         | URL prefix to expose                                                                            |
| `backend`               |         | URL to proxy to; its path is the base path of every proxied request                             |
| `requireAuthentication` | `false` | Refuse the callers without a user (401)                                                         |
| `proxyHeaders`          | `true`  | Add the `X-Forwarded-*` and `X-Rewrite-URL` headers                                             |
| `forwardCredentials`    | `false` | Forward `Authorization` and `Cookie`, and let the backend set the session cookie                |
| `timeout`               | `30000` | Milliseconds the backend has to send its response headers or to accept an upgrade (0: no limit) |

#### Paths

The path and the query string of the request, after `url`, are appended as received to the path of `backend`. The
scheme, host, port and credentials of the backend request only come from `backend`. A request whose path has a `.`
or `..` segment gets a 400 and is not forwarded, whatever its encoding (`%2e`, an encoded `/` or `\`, several
encodings, `..;x`), and so does a path with a backslash, whitespace, `#`, a `%` that does not start an escape (send
`%25`), a control character or an overlong UTF-8 sequence, encoded or not, or more than four levels of encoding. The check applies at every level, so a path whose text is itself
such a sequence (`%25u0041`) or that is encoded in Latin-1 (`%C0`) is refused too: encode paths in UTF-8.

#### Authorization

A proxied request passes the request filters of the router, then `authorize(ctx)`: by default it refuses the callers
without a user when `requireAuthentication` is set. Override `authorize` to add your own controls; it applies to HTTP
requests and to WebSocket upgrades.

#### WebSocket

A WebSocket upgrade under `url` is proxied when the application is served by `HttpServer`. It goes through the same
checks as an HTTP request, including the origin check of the router for a caller authenticated by its session cookie,
and is refused with the same status (400, 401, 403). When the backend refuses the upgrade its answer is relayed; when
it fails or does not accept within `timeout` the client gets a 502 or a 504. Once the connection is established it has
no timeout, and each side is closed when the other one closes or ends its side.

An upgrade goes to the service whose route matches the URL, as an HTTP request does: a more specific route another
service declares under `url` is not proxied. The aliases of the router do not apply to upgrades. An upgrade no proxy
serves gets a 404 when nothing else listens for upgrades on the server, and is left to the other listeners otherwise.
An upgrade to another protocol than WebSocket gets a 400; a request that only offers HTTP/2 (`Upgrade: h2c`) is
answered by `HttpServer` as any other request.

#### Request headers

The proxy forwards the client request headers with their keys lowercased, so the headers it sets itself
(`x-forwarded-*`, `host`, and the extra headers a subclass passes to `rawProxy`) replace any client header of the
same name. It never forwards hop-by-hop headers (`connection`, `keep-alive`, `proxy-authorization`, `te`,
`trailer`, `upgrade`, ... and the headers listed in `Connection`). `Host` is the host of the backend.

The proxy frames the body itself, whatever the client or a subclass sets: `Content-Length` when the length is known (a
body of another length is not a complete request for the backend), `Transfer-Encoding: chunked` otherwise, none of them
without a body. `HttpServer` only gives a body to `POST`, `PUT`, `PATCH` and `DELETE` requests: the one of another
request is not forwarded. A body with another transfer coding than `chunked` gets a 501. `Expect` is not forwarded, the
server has answered it already.

Header names are compared as a CGI-like backend reads them, `X_Real_IP` as `X-Real-IP`: a spelling with `_` (or another
separator) of a header the proxy sets or removes is never forwarded.

The client address is appended to `X-Forwarded-For`. `X-Forwarded-Host`, `-Proto` and `-Port` describe the request
received, or repeat the values of an upstream proxy: `HttpServer` refuses these four headers with a 400 when the client
is not one of its `trustedProxies`. The other headers of this kind are never forwarded, even from a trusted proxy:
`Forwarded`, `X-Forwarded`, `X-Real-IP`, `X-Original-*`, any other `X-Forwarded-*`, and `X-Rewrite-URL`, which the proxy sets itself.
A subclass can add them in `getRequestHeaders`. A header specific to a provider (such as a CDN client address) is
forwarded as received: the backend must not trust it unless the upstream proxy always sets it.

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

#### Response

The status, the headers and the body of the backend are sent to the client, except:

- the `Access-Control-*` headers: CORS is decided by this application;
- the headers of the backend connection: hop-by-hop headers, those listed in `Connection`, `Transfer-Encoding`;
- a `Set-Cookie` of the session cookie of this application, unless `forwardCredentials` is set. The other cookies of
  the backend are set on the domain of the application. A `Set-Cookie` without a name is dropped the same way, as a
  browser can send it back as the session cookie.

The proxy does not follow redirects and does not rewrite `Location`: a redirect of the backend is sent to the client
as is. The `Cache-Control: private` header of the framework is sent beside the `Cache-Control` of the backend. The
backend shares the origin of the application for a browser: proxy only to a backend you would serve pages from.

#### Failures and limits

The client gets a 502 when the backend cannot be reached or answers with an invalid response, and a 504 when it does
not send its response headers within `timeout`. A response the backend interrupts is interrupted for the client. When
the client leaves, the backend request is cancelled. These failures are passed to `onError`, which logs them.

The request body is streamed to the backend, not buffered: the `requestLimit` of `HttpServer` does not apply to it.
Limit the size of the uploads on the backend.

#### Metrics

`proxy_request_total`, `proxy_request_errors` and `proxy_request_in_flight` are labelled with the method, the status
code, `handler` (the `url` of the proxy, or the service name without one) and `host` (the origin of the backend). The
proxied path and its query string are never a label.

### ProxyService connections

A proxied upgrade (WebSocket) is one connection with the client and one with the backend: when either closes, the other
is closed too. With `requireAuthentication`, both are cut when the session of the caller is over, and so is a response
that is still running (server-sent events, long download). See
[Open connections](../../docs/pages/Security/CookieConfiguration.md#open-connections).

### EchoService

`Webda/EchoService` answers a fixed content on `GET <url>`: a `robots.txt`, a verification file, a static JSON
document. A `result` that is not a string is sent as JSON.

```json
{
  "services": {
    "Robots": {
      "type": "Webda/EchoService",
      "url": "/robots.txt",
      "mime": "text/plain",
      "result": "User-agent: *\nDisallow: /"
    }
  }
}
```

<!-- webda-parameters: runtime Webda/EchoService -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `mime` | string | — | Mime of the result |
| `result` | any | required | result to write on the url |
| `url` | string | required | Url to expose the service |

<!-- /webda-parameters -->

### PasswordEncryptionService

`Webda/PasswordEncryptionService` has no parameter. Installing `@webda/runtime` is enough to use the `password`
[encrypter](../../docs/pages/Security/ConfigurationSecrets.md#encrypters) of the configuration secrets
(`encrypt:password:<value>`): the password is read from `WEBDA_CONFIG_PASSWORD`, or asked once on the terminal.

## Reference

- API reference: [webda.io/typedoc/runtime](https://webda.io/typedoc/runtime/)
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
