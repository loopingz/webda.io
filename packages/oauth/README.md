# @webda/oauth module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/oauth)](https://www.npmjs.com/package/@webda/oauth)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

[![npm](https://img.shields.io/npm/v/@webda/oauth)](https://www.npmjs.com/package/@webda/oauth)

OAuth 2.1 authorization server for Webda applications. It lets a third-party client (the Webda CLI, an MCP client, any
OAuth 2.1 client) act on behalf of a signed-in user with a **delegated, scoped token**: the user consents to a set of
operations, and the issued access token can only call those.

- Authorization code flow with PKCE (S256), loopback and custom-scheme redirects.
- Device authorization grant (RFC 8628) for headless machines.
- Refresh token rotation with reuse detection (and a grace for a client that lost the answer of its refresh), through the core `TokenService`.
- Client ID Metadata Documents (clients identified by an `https://` URL) and static clients.
- Remembered consent, connected-apps operations, token revocation (RFC 7009), authorization server metadata (RFC 8414).
- Built-in consent, device and result pages, replaceable by your own UI.
- One login for several applications: tokens bound to the `resources` of other applications, verified there by
  `@webda/oidc`.
- One refresh token for several resources of the application (RFC 8707 §2.2): a grant allowed several `resource`s,
  or a client configured with `resources`, mints an access token for any of them from the same family.

See the full documentation in [docs/pages/Modules/oauth/README.md](../../docs/pages/Modules/oauth/README.md).

## Minimal configuration

```jsonc
{
  "services": {
    "Authentication": { "type": "Webda/Authentication" },
    "OAuthStore": {
      "type": "Webda/MemoryStore",
      "models": [
        "Webda/User",
        "Webda/Ident",
        "Webda/RefreshToken",
        "Webda/RevokedAccess",
        "Webda/LoginAttempts",
        "Webda/OAuthCode",
        "Webda/OAuthDeviceCode",
        "Webda/OAuthGrant"
      ]
    },
    "OAuthServer": { "type": "Webda/OAuthServer", "issuer": "https://api.example.com", "loginUrl": "/auth/google" },
    "Operations": { "type": "Webda/OperationsTransport" }
  }
}
```

`issuer` is the public URL of the application: the metadata, the pages and the redirects are built from it, never
from the `Host` header. Without it the server only answers on a loopback host (development).
`loginUrl` is the application login page; it receives `?redirect=` to come back to the consent flow.
Use a shared store in production (see the documentation).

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
