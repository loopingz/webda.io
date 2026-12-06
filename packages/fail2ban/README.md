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
  - Registers an `OperationAuthorizer` and listens to `Webda.OperationSuccess`, `Webda.OperationFailure`, and `Webda.Result` (for HTTP 404 scanning) across REST, GraphQL, gRPC, MCP, WebSocket, and CLI.
  - Analyzes API abuse **per IP**, **per user**, **per IP+user**, or **per custom key** (`setKeyExtractor`).
  - Supports operation-level rules (`operations`, `errorCodes`, `statusCodes`, `countAllRequests`) and path-level rules (`paths`, `methods`, `statusCodes`).
  - Extensible via `registerAnalyzer(analyzer)` or subclassing.
  - IPv4 exact & CIDR allowlists (`allowIps`), user allowlists (`allowUsers`), `ignoreOperations`, and `ignorePaths`.
  - Pluggable storage (`Fail2BanStorage`), defaulting to `@webda/cache` (`CacheFail2BanStorage`).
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
          "match": { "methods": ["POST"], "paths": ["^/auth/"], "statusCodes": [401, 403] },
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
