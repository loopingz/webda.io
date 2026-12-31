# @webda/mcp module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/mcp)](https://www.npmjs.com/package/@webda/mcp)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-mcp -->

[![Webda MCP](https://i.ytimg.com/vi/axSTtgNuApQ/hqdefault.jpg)](https://www.youtube.com/watch?v=axSTtgNuApQ)
<!-- /webda-video -->

> Model Context Protocol transport for Webda — exposes registered operations as MCP tools and models as MCP resources, over Streamable HTTP and stdio.

## When to use it

- You want AI assistants (Claude Code, Claude Desktop, any MCP client) to call your Webda operations as tools.
- You want models readable as MCP resources through `webda://{Model}/{pk...}` URIs.
- You want the same permissions as your REST API: each caller only sees and runs what their session allows.

### What it exposes

- **Tools**: every non-hidden operation, the tool name being the operation id (for example `Post.Get`, `Posts.Query`, `User.Login`).
- **Partial query results**: a Query tool takes a WebdaQL filter, or `SELECT title, status WHERE ...` to get only those fields plus the primary key. A field list keeps tool results small.
- **Resources**: models with a `{Model}.Get` operation, as `webda://{Model}/{pk...}` resource templates (for example `webda://Post/{slug}`).
- **Progress**: `AsyncGenerator` operations stream their chunks as MCP progress notifications.
- **Truncated outputs**: tool outputs larger than `maxOutputBytes` are truncated with a notice and returned with `isError: true`. An `AsyncGenerator` operation is stopped as soon as its chunks pass the limit: the client gets what was read until then, and the notice says that the operation failed. The progress messages count too: they stop once they would pass the limit.

## Install

```bash
pnpm add @webda/mcp
```

## Configuration

```jsonc
{
  "services": {
    "mcp": {
      "type": "Webda/McpService",
      "url": "/mcp", // HTTP endpoint; false disables HTTP (stdio only)
      "operations": ["*", "!User.Delete"], // standard OperationsTransport filter
      "resources": { "models": ["*"] }, // false disables resources; model ids or "*"
      "sessionTimeout": 1800, // seconds of inactivity before an MCP session is evicted
      "allowedOrigins": [], // extra Origin values accepted besides the request host
      "allowedHosts": ["localhost", "127.0.0.1", "::1"], // Host header hostnames accepted (any port); "*" disables the check
      "maxSessions": 1000, // cap on open MCP HTTP sessions; at the cap the least recently used one is closed
      "maxOutputBytes": 1048576 // larger tool/resource outputs are truncated with a notice, streaming operations stopped
      // "serverName": "my-app", // defaults to the application package name
      // "serverVersion": "1.0.0", // defaults to the application package version
      // "stdio": { "user": "<userId>" }, // default --user for `webda mcp`
      // "authenticator": "myAuthenticator", // service implementing McpAuthenticator; default uses the Webda session
      // "listOutOfScopeTools": false, // list the tools an OAuth token scope does not cover
      // "forwardHeaders": ["x-example-key"] // request headers the operations see through getHttpContext()
    }
  }
}
```

| Parameter             | Type                            | Default                             | Description                                                                                                                                                 |
| --------------------- | ------------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`                 | string \| false                 | `"/mcp"`                            | HTTP endpoint; `false` disables HTTP (stdio only)                                                                                                           |
| `operations`          | string[]                        | `["*"]`                             | Operation filter, with `!` for exclusions                                                                                                                   |
| `resources`           | `{ models: string[] }` \| false | `{ "models": ["*"] }`               | Models exposed as resources; `false` disables resources                                                                                                     |
| `sessionTimeout`      | number                          | `1800`                              | Seconds of inactivity before an MCP session is evicted                                                                                                      |
| `allowedOrigins`      | string[]                        | `[]`                                | Extra `Origin` values accepted besides the request host                                                                                                     |
| `allowedHosts`        | string[]                        | `["localhost", "127.0.0.1", "::1"]` | Hostnames accepted on the `Host` header (any port); `"*"` disables the check                                                                                |
| `maxSessions`         | number                          | `1000`                              | Cap on open HTTP sessions; at the cap a new `initialize` closes the least recently used session, whose next request gets `404` (clients then re-initialize) |
| `maxOutputBytes`      | number                          | `1048576`                           | Larger tool/resource outputs are truncated with a notice; a streaming operation is stopped                                                                  |
| `maxSessionCalls`     | number                          | `16`                                | Operations (tool calls and resource reads) running at the same time for one MCP session (see [Running calls](#running-calls))                               |
| `maxCallerCalls`      | number                          | `25`                                | Operations running at the same time for one user, whatever its sessions, or for the anonymous callers of one network                                        |
| `maxAnonymousCalls`   | number                          | `100`                               | Operations running at the same time for all the anonymous callers together                                                                                  |
| `abandonDelay`        | number                          | `30`                                | Seconds before a stopped operation that still runs leaves its place to the other callers, and that a client has to read each 64 KB of its answer            |
| `serverName`          | string                          | application package name            | Server name announced to clients                                                                                                                            |
| `serverVersion`       | string                          | application package version         | Server version announced to clients                                                                                                                         |
| `stdio.user`          | string                          | none                                | Default `--user` for `webda mcp`                                                                                                                            |
| `authenticator`       | string                          | none                                | Name of a service implementing `McpAuthenticator`; the default uses the Webda session                                                                       |
| `listOutOfScopeTools` | boolean                         | `false`                             | With `McpOAuthAuthenticator`, also list the tools the token scope does not cover (see [OAuth](#oauth))                                                      |
| `forwardHeaders`      | string[]                        | `[]`                                | Request headers passed to the operations a tool call or resource read runs (see [Request headers](#request-headers)); never `authorization` or `cookie`     |

> **Remote deployments must set `allowedHosts`.** The Host header is checked on every HTTP request as DNS-rebinding protection: unless your public hostname(s) are listed (or the value is `"*"`), every request gets `403 Host not allowed`.
>
> **Behind a reverse proxy**, the hostname checked is the `X-Forwarded-Host` header when present, otherwise `Host`. `X-Forwarded-*` headers are only accepted from proxies listed in the HttpServer `trustedProxies` parameter (anything else gets `400` from the HttpServer). A proxy that rewrites `Host` without a trusted `X-Forwarded-Host` gets `403` unless the rewritten hostname is in `allowedHosts`.

## Usage

```bash
# stdio: Claude launches the application and acts as the given user
claude mcp add blog -- webda mcp --user <userId>

# HTTP: register the endpoint of a running application
claude mcp add --transport http blog http://localhost:18080/mcp
```

Use `https://` when the HttpServer serves TLS. With `autoTls` (as in the [blog sample](https://github.com/loopingz/webda.io/tree/main/sample-apps/blog-system/README.md#mcp)) the certificate is self-signed: start the MCP client with `NODE_EXTRA_CA_CERTS=<app>/.webda/dev-tls/cert.pem` so it trusts it.

`webda mcp` keeps stdout for protocol frames: from the moment the command starts, log lines and any other stdout output go to stderr, whatever `--log-stream` says. Lines logged while the application boots (before the command starts) follow `--log-stream`; its default (`auto`) already sends them to stderr because MCP clients pipe stdout.

### Who is the HTTP caller?

The default `SessionAuthenticator` uses Webda's cookie session. MCP clients (Claude Code, the SDK HTTP transports) do not keep cookies, so **HTTP callers are anonymous in practice**: they see and run only the operations anonymous users may call. To act as a user, use stdio (`webda mcp --user <userId>`), use [OAuth](#oauth) so MCP clients act as the consenting user, or plug a custom authenticator service:

```typescript
import { Service, Session, WebContext, WebdaError } from "@webda/core";
import type { McpAuthenticator } from "@webda/mcp";

// Your own key lookup (a model query, a secret store...)
declare function lookupUserForKey(key: string): Promise<string | undefined>;

/**
 * Resolve MCP callers from an API key header
 */
export class ApiKeyAuthenticator extends Service implements McpAuthenticator {
  async authenticate(ctx: WebContext): Promise<Session> {
    const key = ctx.getHttpContext().getUniqueHeader("x-api-key");
    const session = new Session();
    if (key === undefined) {
      return session; // anonymous
    }
    const userId = await lookupUserForKey(key);
    if (!userId) {
      throw new WebdaError.Unauthorized("Invalid API key");
    }
    session.login(userId, userId);
    return session;
  }
}
```

```jsonc
{
  "services": {
    "apiKeys": { "type": "MyApp/ApiKeyAuthenticator" },
    "mcp": { "type": "Webda/McpService", "authenticator": "apiKeys" }
  }
}
```

### OAuth

`McpOAuthAuthenticator` makes the MCP endpoint an OAuth 2.1 protected resource (RFC 9728) for tokens issued by
[`@webda/oauth`](../oauth/README.md). MCP clients discover the authorization server, register themselves, send the user
through consent and then call with a scoped bearer token bound to this endpoint. Step-by-step client setup:
[Connecting agents](../../docs/pages/Modules/mcp/ConnectingAgents.md).

```jsonc
{
  "services": {
    "McpOAuthAuthenticator": {
      "type": "Webda/McpOAuthAuthenticator",
      "publicUrl": "https://api.example.com"
    },
    "Mcp": { "type": "Webda/McpService", "authenticator": "McpOAuthAuthenticator" }
  }
}
```

| Parameter (authenticator) | Default                                 | Description                                                            |
| ------------------------- | --------------------------------------- | ---------------------------------------------------------------------- |
| `publicUrl`               | none (request host, development only)   | Public origin of the application, including any external path prefix   |
| `authorizationServers`    | `publicUrl` or the request origin       | Authorization servers advertised in the metadata                       |
| `resourceMetadataPath`    | `/.well-known/oauth-protected-resource` | Path of the protected resource metadata                                |
| `scopesSupported`         | `*`, `<Group>.*`, `offline_access`      | Scopes advertised in the metadata, like the Webda authorization server |

**Audience binding.** The resource is `publicUrl` + the `McpService` `url` (`https://api.example.com/mcp` above). It
is registered with the `OAuthServer`, advertised in the metadata, and every token must carry it as audience (RFC 8707):
an application token (`aud` `webda-access`) or a token issued for another resource is refused with `401` and
`WWW-Authenticate: Bearer error="invalid_token", resource_metadata="…"`, so the client signs in again.

- `publicUrl` must be the URL **clients use**, including any path prefix added in front of the application (an API
  Gateway stage such as `https://abc.execute-api.eu-west-1.amazonaws.com/prod`, a reverse proxy mount point...).
- Without `publicUrl` the resource is derived from the request `Host` (or a trusted `X-Forwarded-Host`) and a warning
  is logged at startup. The audience check then follows whatever host the request names: it is **not a security
  boundary**, use it for development only.
- The metadata is served at `/.well-known/oauth-protected-resource` (`resourceMetadataPath`), with the RFC 9728
  path-suffixed form when several MCP endpoints share the authenticator.
- Without a token the endpoint answers `401` with `WWW-Authenticate: Bearer resource_metadata="…"`, which starts the
  client sign-in.

**Scope.** The token scope limits the tools a client sees and calls, on top of the user's own permissions:

- Tools outside the token scope are hidden from `tools/list` by default. Calling one anyway answers HTTP `403` with
  `WWW-Authenticate: Bearer error="insufficient_scope", scope="<granted scope> <operation>", resource_metadata="…"`
  and the JSON-RPC error `-32001` (`insufficient_scope`, the same `scope` in `data`). A client re-authorizes with that
  scope: the consent screen shows the operations already granted as "(already allowed)" and the new grant adds to them.
  In a JSON-RPC batch the error is carried in the body (HTTP `200`).
- `listOutOfScopeTools: true` on the `McpService` also lists the tools the user may call but the token scope does not
  cover, so an agent can discover them and step up when it needs one. Default `false`.
- Tools the user cannot call because of **permissions** are never listed and answer `Unknown tool`, as for a tool that
  does not exist; so do the `OAuth.*` operations, which are never delegated.
  Such a call is still reported as a refused call of the operation (`Webda.OperationRefused`, then
  `Webda.OperationFailure` with a `403`): the audit records it, as on the other transports. A tool disabled by a
  feature flag is not reported.

### Request headers

An operation run over MCP sees a reduced HTTP request: `useContext().getHttpContext()` has the host and path of
the MCP request and the client address the `HttpServer` resolved (`getClientIp()`, so the rules that count or
match an address apply as on REST), and none of its headers. When an operation needs a per-request credential
besides the bearer token (a client-held key that unlocks server-side secrets for this request only, a scoped grant),
list its header in `forwardHeaders`: the `HttpContext` then carries **only** those headers, so
`getUniqueHeader("x-example-key")` works as on REST. Over stdio there is no HTTP request.

- `authorization` and `cookie` are never forwarded, even when listed.
- Values come from the HTTP request that carried the `tools/call` (or resource read), never from an earlier request of
  the same MCP session: a request without the header gives the operation none.
- Over stdio nothing is forwarded.

### Multiple instances

MCP HTTP sessions live in the memory of the instance that created them. When running several instances behind a load balancer, route each client to the same instance (sticky sessions on the `Mcp-Session-Id` header or the client address); a request reaching another instance gets `404 Session not found`.

Control how an operation appears to MCP clients:

```typescript
import { Operation, OperationContext, Service } from "@webda/core";

export class PostService extends Service {
  // Not exposed as a tool
  @Operation({ mcp: false })
  async internalCleanup() {}

  // Exposed with a title and explicit hints
  @Operation({ mcp: { title: "Delete a post", readOnly: false, destructive: true } })
  async deletePost(ctx: OperationContext) {}
}
```

## Running calls

A call over `maxSessionCalls`, `maxCallerCalls` or `maxAnonymousCalls` is refused, not queued: the tool result is an error starting with `TOO_MANY_REQUESTS`, a resource read a JSON-RPC error. `maxCallerCalls` counts the anonymous callers by network, an IPv4 address or an IPv6 `/64`, so that one of them does not take every place; an IPv6 `/48` has twice as many. Behind a reverse proxy, list it in the HttpServer `trustedProxies` parameter: otherwise all the clients have its address, and share these places. A warning in the log, once a minute at most, names the network that is refused.

A call counts until its operation is over and its answer delivered. The answer is written as fast as the client reads it; a client that does not read 64 KB in `abandonDelay` seconds is disconnected. Plan about seven times `maxOutputBytes` of memory for each place.

A streaming operation is stopped, and its `finally` blocks run, when:

- its output passes `maxOutputBytes`;
- the client cancels the call, closes the MCP session, or closes the connection waiting for the answer. The last one is not a cancellation for the MCP specification, but the sessions of this module cannot be resumed (it configures no event store): the answer could not be delivered anymore, so the call is stopped at once.

An operation that was stopped has failed: its transaction is rolled back and `Webda.OperationFailure` is emitted. The client of an output that was cut is told not to count on its changes: a store without transactions keeps what was written before.

It stops at its next `yield`. What it streamed is dropped at once when nobody waits for it. If it still runs `abandonDelay` seconds later, a warning names it in the log and the other callers get its place, but it counts in `maxCallerCalls` until its end: a caller cannot leave more and more of them behind. One that waits for something else can listen to the `signal` of its context, also aborted at the end of the session, to stop sooner:

```typescript fragment
import { on } from "node:events";

async *watch() {
  // Only an MCP call has a signal
  const { signal } = useContext<McpOperationContext>();
  for await (const [event] of on(this.events, "change", { signal })) yield event;
}
```

An operation that is not a generator runs to its end, and counts in the same way when its client leaves.

## Security

- Permissions apply per caller: an operation is run with the caller's session and `tools/list` is filtered to what that caller may call.
- A tool call that streams and the notifications of an MCP session end when the session or the token of the caller does, and the call also ends when the caller loses the right to call the tool, see [Open connections](../../docs/pages/Security/CookieConfiguration.md#open-connections).
- HTTP sessions are random ids bound to the user who created them; another user presenting the id is rejected with `403`.
- Every HTTP request is checked against `allowedHosts` and `Origin` (request host plus `allowedOrigins`) to prevent DNS rebinding.
- Open sessions are capped by `maxSessions`; at the cap the least recently used session is closed rather than refusing new ones, so nobody can lock the endpoint by opening sessions.
- Running operations are capped per session, per user or anonymous network, and for all anonymous callers (see [Running calls](#running-calls)); known users do not use the places of the anonymous callers.
- With the default authenticator, HTTP callers are anonymous in practice (see [Who is the HTTP caller?](#who-is-the-http-caller)).
- `webda mcp` over stdio trusts whoever launches it: that process acts with the permissions of `--user` (or anonymous permissions without it).
- With `McpOAuthAuthenticator`, callers present an OAuth bearer token whose scope limits the tools they see and call (see [OAuth](#oauth)).
- Operations see request headers only when listed in `forwardHeaders`, per request, never `authorization` or `cookie` (see [Request headers](#request-headers)).

## Reference

- Source: [`packages/mcp`](https://github.com/loopingz/webda.io/tree/main/packages/mcp)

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
