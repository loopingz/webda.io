# @webda/hawk module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/hawk)](https://www.npmjs.com/package/@webda/hawk)

[![GitHub Discussions](https://img.shields.io/github/discussions/loopingz/webda.io)](https://github.com/loopingz/webda.io/discussions)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-hawk -->

[![Webda Hawk](https://i.ytimg.com/vi/syD3JKt0LDc/hqdefault.jpg)](https://www.youtube.com/watch?v=syD3JKt0LDc)
<!-- /webda-video -->

> Hawk HTTP authentication for Webda — HMAC-signed request authentication using API keys stored in a Webda Store, with optional session-bound dynamic keys.

## When to use it

- You need server-to-server or machine-to-machine authentication via HMAC-signed HTTP requests (the [Hawk protocol](https://github.com/mozilla/hawk#readme)).
- You want to manage API keys as first-class Webda models with full CRUD, revocation, and audit trail support.
- You need an alternative to Bearer tokens that also covers request integrity (method + URL included in the signature).

## Install

```bash
pnpm add @webda/hawk
```

## Configuration

```json
{
  "services": {
    "hawk": {
      "type": "Webda/Hawk",
      "keyModel": "Webda/ApiKey"
    },
    "apiKeyStore": {
      "type": "MemoryStore",
      "models": ["Webda/ApiKey"]
    }
  }
}
```

| Parameter           | Type     | Default  | Required | Description                                                                        |
| ------------------- | -------- | -------- | -------- | ---------------------------------------------------------------------------------- |
| `keyModel`          | string   | —        | No       | Fully qualified model name for API key lookup (must extend `ApiKey`)               |
| `dynamicSessionKey` | string   | —        | No       | Session attribute to read a per-session HMAC key from                              |
| `redirectUrl`       | string   | —        | No       | URL to redirect to after successful key exchange                                   |
| `redirectUris`      | string[] | `[]`     | No       | Whitelist of allowed redirect URIs for CSRF protection                             |
| `timestampSkewSec`  | number   | `60`     | No       | Permitted clock skew of the request timestamps, in seconds, on each side           |
| `nonceCacheSize`    | number   | `100000` | No       | Maximum number of nonces remembered in memory to reject replayed requests          |
| `nonceModel`        | string   | —        | No       | Model storing the nonces (`Webda/HawkNonce`), to reject a replay on every instance |
| `maxKeysPerOwner`   | number   | `20`     | No       | Most API keys one owner can have, `0` for no limit                                 |

### Request integrity and replays

- A request with a body must sign its payload (`hash` attribute of the Authorization header, e.g. the `payload` option of
  `Hawk.client.header`): a body without hash, or whose hash does not match, is rejected with `403`. A request without
  body may omit the hash.
- A nonce is accepted once per key within the clock skew window: a replayed Authorization header is rejected with `403`.
  By default the nonces are kept in memory, per instance: behind a load balancer, a request replayed on another
  instance within the window is not detected, nor after a restart. Set `nonceModel` to `Webda/HawkNonce` and map that
  model to a store shared by the instances: a request is then accepted once by all of them. It writes one record per
  request, removed after the window, and refuses the requests while the store fails.
- The key is read on each request: a replaced secret or a deleted key is refused at once. The allowed origins of the
  keys are read again after 10 seconds at most.
- An entry of `origins` is an origin as browsers send it (`https://app.example.com`), compared exactly, or a regular
  expression prefixed with `regexp://` (`regexp://https://.*\.example\.com`). An entry of `permissions` is a regular
  expression. Both must match the whole origin or URL. The prefix is not the one of the `website` parameter of the
  application, which is `regex:` (see [CORS](../../docs/pages/Security/CORS.md#the-website-parameter)).
- The patterns are written by the owner of the key and tested against what any caller sends, so they are evaluated in
  a time proportional to the value, whatever they repeat: `(\d{1,3}\.){3}\d{1,3}` and `([a-z0-9-]+\.)*example\.com`
  are fine. In exchange a pattern has at most 512 characters, no backreference (`\1`), lookahead, lookbehind nor word
  boundary (`\b`), and its bounded repetitions are limited (`.{0,512}` four times is too large). A key has at most 16
  origins and 16 patterns per method, and an owner at most `maxKeysPerOwner` keys. A URL longer than 2048 characters
  or an origin longer than 512 matches no pattern, and a test is given up, without a match, after a million steps on
  a URL (3 ms) and 50 000 on an origin (0.2 ms): only a pattern that keeps hundreds of its states in play at each
  character needs that many, such as `([a-z]*){600}`.
- A key is checked when it is written: a pattern that is refused, an entry of `origins` that is not an origin, an
  unknown method in `permissions`, or an entry of `whitelist` that is not an address nor a subnet answers `400` with
  the reason, and nothing is stored. A pattern stored before this check, and refused now, matches nothing and is
  reported once in the logs.
- An entry of `whitelist` is an IPv4 or IPv6 address, or a subnet (`10.0.0.0/8`, `2001:db8::/32`).
- The origins of the keys never get `Access-Control-Allow-Credentials`: a page of one of them calls the API with the
  key, without the cookies of its visitor. A signed request of such a page that carries a cookie or a client
  certificate is refused (`403`) when it can change something (any method but `GET` and `HEAD`), unless its origin
  is also in `website` or `csrfOrigins`.
- The `Server-Authorization` response header always carries the payload hash, an empty body included: verify it with
  `Hawk.client.authenticate(res, credentials, artifacts, { payload, required: true })`.

## Usage

```typescript fragment
// 1. Create an API key for a client
import { ApiKey } from "@webda/hawk";
import { Bean, Service } from "@webda/core";
import { randomBytes } from "node:crypto";

@Bean
export class ApiKeyManager extends Service {
  async issueKey(name: string): Promise<ApiKey> {
    // The key id is its uuid, algorithm defaults to sha256
    // (a key created through the REST API gets a generated secret)
    return ApiKey.create({ name, __secret: randomBytes(48).toString("base64") });
  }
}

// 2. Sign a request on the client side (e.g. using the hawk npm package)
import * as Hawk from "hawk";

const { header } = Hawk.client.header("https://api.example.com/orders", "GET", {
  credentials: { id: apiKeyId, key: apiKeySecret, algorithm: "sha256" }
});
// A request with a body signs it too:
// Hawk.client.header(url, "POST", { credentials, payload: body, contentType: "application/json" })
// Send the Authorization: Hawk ... header

// 3. HawkService automatically validates incoming requests as a RequestFilter
// before other route handlers run — no additional middleware needed.
```

## Reference

- API reference: [webda.io/typedoc/hawk](https://webda.io/typedoc/hawk/)
- Source: [`packages/hawk`](https://github.com/loopingz/webda.io/tree/main/packages/hawk)
- Related: [`@webda/core`](../core) for `RequestFilter`; [`@webda/async`](../async) for pairing Hawk-authenticated job callbacks.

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
