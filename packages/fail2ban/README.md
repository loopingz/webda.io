# @webda/fail2ban module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/fail2ban)](https://www.npmjs.com/package/@webda/fail2ban)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

Fail2Ban abuse detection, IP/user rate-limiting and banning, and abstracted CAPTCHA validation for Webda.

## Features

- **Fail2BanService (`Webda/Fail2BanService`)**:
  - Registers an `OperationAuthorizer` and listens to `Webda.OperationSuccess`, `Webda.OperationFailure`, `Webda.Result` and the authentication failures other services report, across REST, GraphQL, gRPC, MCP, WebSocket, and CLI.
  - Analyzes API abuse **per IP** (per network for IPv6), **per user**, **per IP+user**, or **per custom key** (`setKeyExtractor`).
  - Supports authentication-failure rules (`authenticationFailure`), operation-level rules (`operations`, `errorCodes`, `statusCodes`, `countAllRequests`) and path-level rules (`paths`, `methods`, `statusCodes`).
  - Extensible via `registerAnalyzer(analyzer)` or subclassing.
  - IPv4 and IPv6 exact & CIDR allowlists (`allowIps`), user allowlists (`allowUsers`), `ignoreOperations`, and `ignorePaths`.
  - Pluggable storage (`Fail2BanStorage`), defaulting to a bounded in-memory one (`CacheFail2BanStorage`).
  - Operators list and lift the bans with operations of the server or with commands, see [Operators](#operators).
  - A banned caller is refused before the input of the operation is read, unless a CAPTCHA can lift the ban: the token may be in the input, which is then validated first. A rule with `countAllRequests` counts a call once, whatever refuses it (permission, MFA, authorizer, `canAct`) or if it runs, but neither a call with an invalid input nor one stopped by a ban. The strike is recorded before the refusal is answered; a refusal waits at most one second for a slow storage.

- **CaptchaService (`Webda/CaptchaService`)**:
  - Built-in providers for **Google reCAPTCHA** (v2/v3 with `minScore` & `expectedAction`), **Cloudflare Turnstile**, and **hCaptcha**.
  - Supports custom HTTP endpoints (`verifyUrl`) or programmatic `registerProvider(name, provider)`.
  - Extracts tokens from `x-captcha-token` header, request body (`captchaToken`, `g-recaptcha-response`, `cf-turnstile-response`, `h-captcha-response`), or query parameter.
  - Integrates with `Fail2BanService` for `action: "captcha"` challenges and `requireCaptchaPaths`.
  - `minScore` (0.0 to 1.0, no default) requires a score: when it is set, an answer of the provider that carries no
    `score` is refused with the error code `missing-score`, like a score under it. Set it only with a provider that
    gives scores (reCAPTCHA v3); the service does not start with `minScore` and `provider: "cloudflare"`, whose answers
    never carry one. Without `minScore`, `google` and a custom `verifyUrl` provider refuse a score under `0.5` and
    accept an answer without score (reCAPTCHA v2).

## Configuration Example (`webda.config.jsonc`)

```jsonc
{
  "services": {
    "CaptchaService": {
      "type": "Webda/CaptchaService",
      "provider": "cloudflare", // "google" | "cloudflare" | "hcaptcha" | custom
      // Not interpolated: a `${...}` placeholder would be sent as the secret. Commit it encrypted
      // (webda config encrypt), or load it from a configuration source
      "secret": "encrypt:pki:<captcha secret>",
      "siteKey": "0x4AAAAAAA..."
    },
    "Fail2Ban": {
      "type": "Webda/Fail2BanService",
      "allowIps": ["127.0.0.1", "10.0.0.0/8"],
      "requireCaptchaOperations": ["^Auth\\.Register$"],
      "rules": [
        {
          "id": "auth-bruteforce",
          "scope": "ip",
          "match": { "authenticationFailure": true },
          "maxAttempts": 5,
          "windowMs": 60000,
          "banDurationMs": 900000,
          "action": "captcha"
        }
      ]
    }
  }
}
```

## Parameters

`Webda/Fail2BanService`:

<!-- webda-parameters: fail2ban Webda/Fail2BanService -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `allowIps` | string[] | `[]` | IP addresses or CIDR ranges, IPv4 or IPv6, exempt from Fail2Ban (e.g. `["127.0.0.1", "10.0.0.0/8", "fd00::/8"]`) |
| `allowUsers` | string[] | `[]` | Authenticated user IDs exempt from Fail2Ban |
| `authenticationFailureEvents` | string[] | `["Authentication.LoginFailed","Authentication.MfaFailed"]` | Events of the other services that report an authentication failure: their `context` is counted by the rules with `match.authenticationFailure` |
| `banStorage` | "memory" \| "store" | `"memory"` | Where the bans and the strikes are kept: in the memory of each process, for an application with one instance (with N instances, a client has N times more attempts), or in the stores of the `Webda/Fail2BanEntry` and `Webda/Fail2BanCounter` models, shared by the instances and the commands. The rules that also count requests that did not fail (`countAllRequests`) always count in memory |
| `captchaService` | string | — | Optional name of the `CaptchaService` bean to use (auto-injected by default) |
| `enabled` | boolean | `true` | Enable or disable Fail2Ban enforcement |
| `ignoreOperations` | string[] | `[]` | Regular expressions of operation IDs ignored by Fail2Ban (e.g. `["^Health\\\\."]`) |
| `ignorePaths` | string[] | `[]` | Regular expressions of request paths ignored by Fail2Ban (e.g. `["^/health$"]`) |
| `ipv6PrefixLength` | number | `64` | Length of the IPv6 prefix counted and banned as one client, between 16 and 128. `128` tracks each address |
| `maxCacheEntries` | number | `50000` | Maximum number of counters, and of bans, kept by the default in-memory storage. Over it, the least recently written one is dropped |
| `maxCaptchaFailures` | number | `5` | Number of refused CAPTCHA tokens after which a `captcha` ban is no longer liftable until it expires. Tokens being checked count too |
| `operatorPermission` | string | — | WebdaQL query on the session of the callers allowed to list and lift the bans of the running server with the `ListBans` and `Unban` operations. Unset, these operations do not exist |
| `requireCaptchaOperations` | string[] | `[]` | Regular expressions of operation IDs that always require a valid CAPTCHA token |
| `requireCaptchaPaths` | string[] | `[]` | Regular expressions of request paths that always require a valid CAPTCHA token |
| `rules` | object[] | — | Abuse detection and rate-limiting rules |

<!-- /webda-parameters -->

`Webda/CaptchaService`:

<!-- webda-parameters: fail2ban Webda/CaptchaService -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `expectedAction` | string | — | Expected action name when validating action-bound tokens |
| `format` | "form" \| "json" | — | Request format for custom HTTP providers (`"form"` or `"json"`) |
| `maxTokenLength` | number | `10000` | Longest token sent to the provider, in characters. A longer one is refused without calling it |
| `minScore` | number | — | Minimum score (0.0 - 1.0) the answer of the provider must carry, for a score provider such as Google reCAPTCHA v3. When set, an answer without a score is refused (error code `missing-score`), so do not set it with a provider that gives none (reCAPTCHA v2, hCaptcha without scores); it is refused at start with `cloudflare`, whose answers never carry one. |
| `provider` | string | `"google"` | Active CAPTCHA provider (`"google"`, `"cloudflare"`, `"hcaptcha"`, or a custom registered name) |
| `secret` | string | — | Server-side secret key for the configured provider |
| `siteKey` | string | — | Client-side site key (advertised in challenge responses and sent to providers like hCaptcha) |
| `timeoutMs` | number | `5000` | Verification HTTP timeout in milliseconds |
| `tokenBodyFields` | string[] | `["captchaToken","g-recaptcha-response","cf-turnstile-response","h-captcha-response"]` | JSON/form body field names checked for the CAPTCHA token |
| `tokenHeader` | string | `"x-captcha-token"` | HTTP header checked for the CAPTCHA token |
| `tokenQueryParam` | string | — | Optional query parameter name checked for the CAPTCHA token |
| `verifyUrl` | string | — | Override verification URL (useful for custom providers, proxies, or testing) |

<!-- /webda-parameters -->

## Default rule and authentication failures

Without `rules`, one rule applies: `auth-bruteforce` bans an address for 15 minutes after 10 authentication
failures in a minute. A rule with `match.authenticationFailure` does not look at a path or a status: it counts the
failures the authentication code reports, so a wrong password counts the same on REST, the operations transport,
GraphQL, gRPC and MCP, and under any route prefix.

```jsonc
{
  "id": "auth-bruteforce",
  "scope": "ip",
  "match": { "authenticationFailure": true },
  "maxAttempts": 10,
  "windowMs": 60000,
  "banDurationMs": 900000,
  "action": "captcha"
}
```

- A failure is reported by an event of another service that carries the `context` of the call. The names are in
  `authenticationFailureEvents`, by default `Authentication.LoginFailed` and `Authentication.MfaFailed` of
  `@webda/auth`. Add the events of your own services there.
- Code that refuses a credential without an event (an API key, a signature, a recovery token) calls
  `fail2ban.reportAuthenticationFailure(context)`.
- `methods`, `paths` and `operations` narrow such a rule; `statusCodes`, `errorCodes` and `countAllRequests` do not
  apply to it. A `401` or `403` alone is not counted: most of them are a missing login or a refused permission.
- The caller is counted, never the account that was tried: a rule with the `user` scope only counts a caller that
  is already logged in, so nobody can lock an account from elsewhere.
- Only the login and the second factor of `@webda/auth` send these events: a refused Hawk signature or a wrong current
  password in a password change is not counted unless your code reports it.
- Calls that are already running when the ban is set go on: a burst of parallel logins can pass once per ban.
- A rule on `paths`, `requireCaptchaPaths` and `ignorePaths` are tested on the path that was sent, on the path the
  router matched its routes with (`//auth/register` runs the route `/auth/register`, the prefix of the routes
  removed) and on the target of a route alias. They only see HTTP requests: the same operation called through
  GraphQL, gRPC, MCP or a WebSocket has another path or none. Prefer `authenticationFailure`, `operations` and
  `requireCaptchaOperations`, that cover every transport; the service logs a warning at start when
  `requireCaptchaPaths` is set.

## Client address

The address is the one the `HttpServer` resolved with its `trustedProxies` rule (`getClientIp()`): `X-Forwarded-For`
is never read here. gRPC calls and MCP tool calls carry it too. A call without a client address (a command, a job)
is neither counted nor refused by an `ip` rule. Behind a proxy that is not in `trustedProxies`, every caller has the
address of the proxy: configure it before enabling this service.

IPv6 clients are counted and banned by network, `ipv6PrefixLength` bits long (default `64`, what one subscriber
usually gets): the key is `ip:2001:db8:1:2::/64`. `webda fail2ban ban --key ip:2001:db8:1:2::1` bans that network. Set
`128` to track each address. Clients behind an IPv4 translator (`64:ff9b::/96`) are counted by their IPv4 address.
`allowIps` takes IPv4 and IPv6 addresses and CIDR ranges; an entry that is neither is ignored with a warning.

## Shared addresses

Everybody behind one NAT or one proxy has the same address, and a browser sends the requests a page of another site
makes it send. A rule on something a third party can cause therefore lets it get other people banned:

- the default ban has the `captcha` action: with a `CaptchaService` the people behind the address lift it by solving
  the challenge; without one it is a plain ban until it expires;
- requests for unknown paths are no longer counted by default. The former rule is exported as
  `NOT_FOUND_SCAN_RULE` (`404-scan`): add it to `rules` for an API that browsers do not call;
- a banned caller is answered `429` before the input is read. Only a CAPTCHA token calls the provider, and after
  `maxCaptchaFailures` (default `5`) refused ones the ban can no longer be lifted by a token until it expires, for
  everybody behind the address. The attempts are reserved before the provider is called and given back when it accepts
  the token: parallel tokens do not exceed the limit, and one more is refused while the others are checked. On a
  permanent ban they are counted for 30 days.
- a token that is not a string or is longer than `maxTokenLength` of the `CaptchaService` (default `10000`) counts as a
  refused one, and is not sent to the provider;
- a provider that gives no verdict (unreachable, timeout, `429`, `5xx`) uses no attempt. The call is refused, and the
  other tokens of the same client are refused for two seconds without calling the provider. The pause applies to all
  the banned callers of the instance after failures of three distinct clients in a row, so one client cannot close the
  CAPTCHA for the others; any verdict ends it. A custom provider reports a failure by throwing, or with the error code
  `network-error`, `timeout` or `internal-error`.

## Storage

Counters and bans are in the memory of each process by default. At most `maxCacheEntries` counters and as many bans are
kept, and expired ones are removed once a minute. Over the limit, the counter written the longest ago, or the ban that
expires first, is dropped (a permanent ban only when there is no other): a flood of new addresses can push out older
ones, so size it for the traffic you expect.

**Memory is for an application with one instance.** With N instances, each one counts alone: a client gets up to N times
`maxAttempts` failures and `maxCaptchaFailures` tokens, and a ban only holds on the instance that set it.

With several instances, or to act on the bans from the command line, keep both in a store:

```jsonc
"Fail2Ban": { "type": "Webda/Fail2BanService", "banStorage": "store" },
"BanStore": { "type": "Webda/MongoStore", "models": ["Webda/Fail2BanEntry", "Webda/Fail2BanCounter"] } // any persistent store
```

- A ban set by one instance then applies to all, and survives a restart. Without a persistent store for
  `Webda/Fail2BanEntry` and `Webda/Fail2BanCounter` they stay in memory, and the service warns when it starts.
- The failures and the CAPTCHA tokens of all the instances add up, with the atomic increments of the store: one write for
  each failure. The store keeps at most `maxCacheEntries` counters (the same value on every instance); a key whose place is
  taken by another one is counted by each instance until that one expires. The places are chosen with the keys of the
  `CryptoService`: the instances must share them.
- **Nothing is written for a request that did not fail.** The rules that also count those (`countAllRequests`, or
  `operations` and `paths` without `errorCodes` or `statusCodes` of 400 and more) count in the memory of each instance:
  divide their `maxAttempts` by the number of instances.
- While the store refuses to count, each instance counts alone.
- `setStorage()` takes another storage; its `increment` must be atomic.
- Each operation reads the store for the keys of its caller (address, user, both).
- **When the store fails, the guarded operations are closed**: every call that has a client address or a user is refused,
  logins included, since nothing tells whether the caller is banned. The whole API then depends on this store: give it
  the availability of the one that holds your users, or keep the bans in memory. `ignoreOperations`, `ignorePaths`,
  `allowIps` and `allowUsers` do not read it.

## Operators

|                                                  | `banStorage: "memory"`    | `banStorage: "store"` |
| ------------------------------------------------ | ------------------------- | --------------------- |
| `Fail2Ban.ListBans`, `Fail2Ban.Unban` operations | the instance that answers | all instances         |
| `webda fail2ban status`, `ban`, `unban`          | refused, exit code `1`    | all instances         |

The operations take the name of the service and exist only when `operatorPermission` is set, a
WebdaQL query on the session. They are served by the transports as any other:

```jsonc
"Fail2Ban": { "type": "Webda/Fail2BanService", "operatorPermission": "roles CONTAINS 'admin'" }
```

`ListBans` answers `{ "bans": [...] }`, and `Unban` takes the `key` of a ban (`ip:203.0.113.5`, `user:alice`). In
memory with several instances, call it on each one. An operator behind a banned address is refused too: add the
network of the operators to `allowIps`, or use a command.

The commands run in their own process, so they cannot reach bans kept in the memory of a server: they say so and exit
with `1`. With a store:

```bash
webda fail2ban status
webda fail2ban ban --key ip:203.0.113.5 --durationMs 3600000 --reason abuse
webda fail2ban unban --key ip:203.0.113.5
```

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
