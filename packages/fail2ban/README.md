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
  - CLI commands: `webda fail2ban status`, `webda fail2ban ban`, `webda fail2ban unban`.

- **CaptchaService (`Webda/CaptchaService`)**:
  - Built-in providers for **Google reCAPTCHA** (v2/v3 with `minScore` & `expectedAction`), **Cloudflare Turnstile**, and **hCaptcha**.
  - Supports custom HTTP endpoints (`verifyUrl`) or programmatic `registerProvider(name, provider)`.
  - Extracts tokens from `x-captcha-token` header, request body (`captchaToken`, `g-recaptcha-response`, `cf-turnstile-response`, `h-captcha-response`), or query parameter.
  - Integrates with `Fail2BanService` for `action: "captcha"` challenges and `requireCaptchaPaths`.

## Configuration Example (`webda.config.jsonc`)

```jsonc
{
  "services": {
    "CaptchaService": {
      "type": "Webda/CaptchaService",
      "provider": "cloudflare", // "google" | "cloudflare" | "hcaptcha" | custom
      "secret": "${secrets.CAPTCHA_SECRET}",
      "siteKey": "0x4AAAAAAA..."
    },
    "Fail2Ban": {
      "type": "Webda/Fail2BanService",
      "allowIps": ["127.0.0.1", "10.0.0.0/8"],
      "requireCaptchaPaths": ["^/auth/register$"],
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
- A rule on `paths` matches the path the server received, prefix included, and only on HTTP: prefer
  `authenticationFailure` or `operations`.

## Client address

The address is the one the `HttpServer` resolved with its `trustedProxies` rule (`getClientIp()`): `X-Forwarded-For`
is never read here. gRPC calls and MCP tool calls carry it too. A call without a client address (a command, a job)
is neither counted nor refused by an `ip` rule. Behind a proxy that is not in `trustedProxies`, every caller has the
address of the proxy: configure it before enabling this service.

IPv6 clients are counted and banned by network, `ipv6PrefixLength` bits long (default `64`, what one subscriber
usually gets): the key is `ip:2001:db8:1:2::/64`. `webda fail2ban ban ip:2001:db8:1:2::1` bans that network. Set
`128` to track each address. `allowIps` takes IPv4 and IPv6 addresses and CIDR ranges; an entry that is neither is
ignored with a warning.

## Shared addresses

Everybody behind one NAT or one proxy has the same address, and a browser sends the requests a page of another site
makes it send. A rule on something a third party can cause therefore lets it get other people banned:

- the default ban has the `captcha` action: with a `CaptchaService` the people behind the address lift it by solving
  the challenge; without one it is a plain ban until it expires;
- requests for unknown paths are no longer counted by default. The former rule is exported as
  `NOT_FOUND_SCAN_RULE` (`404-scan`): add it to `rules` for an API that browsers do not call;
- a banned caller is answered `429` before the input is read and without anything being counted or stored. A
  refused CAPTCHA token is the only thing that calls the provider, and after `maxCaptchaFailures` (default `5`) of
  them the ban can no longer be lifted until it expires.

## Storage

The default storage is in memory and per process: with several instances each one counts on its own, so use
`setStorage()` with a shared one. It keeps at most `maxCacheEntries` counters and as many bans. Expired ones are
removed once a minute; over the limit, the one written the longest ago is dropped, so a flood of new addresses can
push out older counters and bans: size it for the traffic you expect.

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
