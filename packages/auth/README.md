# @webda/auth module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/auth)](https://www.npmjs.com/package/@webda/auth)

[![GitHub Discussions](https://img.shields.io/github/discussions/loopingz/webda.io)](https://github.com/loopingz/webda.io/discussions)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

Authentication for Webda: login providers, account linking, access/refresh tokens, email + password with verification
and recovery, and v3 data compatibility.

## Install

```bash
pnpm add @webda/auth
```

## Minimal configuration

```jsonc
{
  "services": {
    "Authentication": { "type": "Webda/Authentication" },
    "emailAuth": {
      "type": "Webda/EmailPasswordProvider",
      "mailer": "Mailer",
      "baseUrl": "https://api.example.com",
      // Required: the application does not start without them. Pages of your front end, which the emailed
      // links and the failed logins land on
      "redirects": {
        "failure": "https://app.example.com/login",
        "recover": "https://app.example.com/reset-password",
        "verified": "https://app.example.com/verified",
        "register": "https://app.example.com/register"
      }
    },
    "db": {
      "type": "MemoryStore",
      "models": ["Webda/User", "Webda/Ident", "Webda/RefreshToken", "Webda/LoginAttempts"]
    }
  }
}
```

## Parameters

`Webda/Authentication`, the logic that the providers share:

<!-- webda-parameters: auth Webda/Authentication -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `compatibility` | object | `{"v3":false}` | v3 data compatibility |
| `identModel` | string | `"Webda/Ident"` | Ident model |
| `linking` | "never" \| "verified" \| "always" | `"verified"` | Linking policy |
| `reauthMaxAge` | number | `300` | Age (s) of the login that may still add an identity or an address to the account, or abandon it: an older session logs in again first. 0 to accept any session |
| `registration` | boolean | `true` | Allow automatic registration of new users |
| `userModel` | string | `"Webda/User"` | User model |

<!-- /webda-parameters -->

`Webda/EmailPasswordProvider`, the login with an email and a password:

<!-- webda-parameters: auth Webda/EmailPasswordProvider -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `allowedEmailDomains` | string[] | — | Only these email domains may use this provider (see ProviderEmailPolicy) |
| `baseUrl` | string | — | Public address of the API root (e.g. "https://api.example.com", with the API prefix when there is one): emailed links are `<baseUrl><url>/...`. Required to send any mail: a link is never built from the request |
| `deviceCookie` | object | `{"maxAge":7776000,"name":"webda-device","sameSite":"lax"}` | Cookie that recognizes a browser that already logged in to an account: its failed logins have their own count. Set `sameSite` to "none" when the pages are on another site than the API, as for the session cookie |
| `hashing` | object | `{"algorithm":"scrypt","concurrency":2,"cost":15,"parallelization":3,"queue":32}` | Algorithm and cost of the password hashes and how many are computed or wait at once (process-wide, like the password policy) |
| `mailer` | string | `"Mailer"` | Mailer service name |
| `password` | object | `{"policy":".{8,}"}` | Password rules |
| `redirects` | object | `{}` | Browser redirects for emailed links (no defaults: init() refuses a missing required one). `failure` and `recover` are always required, `verified` and `register` unless `verification` is "none". `recover` receives the recovery link as `?token=...` (the page then calls Auth.Password.Recover). `confirm` (default `failure`) receives a verification link opened without the matching session, with `?reason=LOGIN_REQUIRED&token=...`: log in then call Auth.Email.Verify with the token |
| `throttle` | object | `{"delay":1000,"failedBeforeDelay":3,"lockout":900000,"resendDelay":14400000}` | Throttling |
| `trustEmailVerification` | string[] \| boolean | — | Whether the verification of the email is believed (see ProviderEmailPolicy) |
| `url` | string | `"/auth/email"` | Path of the routes of this provider, relative to the API root |
| `verification` | "before" \| "after" \| "none" | `"before"` | Verification mode |

<!-- /webda-parameters -->

`Webda/CertificateProvider`, the login with a client certificate:

<!-- webda-parameters: auth Webda/CertificateProvider -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `allowedIssuers` | string[] | — | Only certificates of these issuers are accepted, undefined accepts every issuer trusted by the TLS layer: the SHA-256 fingerprint of a CA of the chain, an alias of `authorities`, or a name, common ("ca") or distinguished ("O=Webda, CN=ca"). |
| `allowedSubjects` | string[] | — | Only certificates whose whole subject distinguished name ("O=Webda, CN=alice") matches one of these regular expressions are accepted, undefined accepts every subject. A pattern is anchored at both ends: write "O=Webda, .*" for every subject of an organization, ".*, CN=alice" for a name in any of them. Inside a value, a comma reads "\\\\2C" and an equals sign "\\\\3D": ", " always separates two attributes |
| `authorities` | object | — | CAs of the client certificates: an alias, and the PEM file(s) of the CA. A certificate belongs to the alias whose CA signed it, directly or through intermediates, and the alias is a part of its ident uid when `identityField` is a name. Several files under an alias are the same CA, during its renewal for instance. The empty alias adds nothing to the uid: it keeps the idents linked before. |
| `autoRegister` | boolean | `false` | Register a user on the first request of an unknown certificate; otherwise the certificate has to be linked to a logged user with `Auth.Certificate.Link` |
| `cacheTtl` | number | `5000` | How long a certificate resolved to a user is remembered, in milliseconds (0 disables the cache) |
| `identityField` | "fingerprint256" \| "subject.CN" \| "san.email" \| "san.uri" | `"fingerprint256"` | Certificate field used as ident uid: the SHA-256 fingerprint pins one certificate, the other fields survive a certificate renewal. With several CAs, these need `authorities`: two CAs can give the same name to two persons |
| `mode` | "login" \| "factor" | `"login"` | `factor` only adds `mtls` to a session already authenticated as the certificate's linked user. |
| `roles` | object | — | Roles of the certificate sessions by subject attribute: `{ "OU=admins": ["admin"] }` gives the role admin to certificates having an OU admins |

<!-- /webda-parameters -->

`Webda/TotpService`, the second factor of an authenticator application:

<!-- webda-parameters: auth Webda/TotpService -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `algorithm` | "sha1" \| "sha256" \| "sha512" | `"sha1"` | HMAC hash algorithm (default "sha1") |
| `digits` | 6 \| 8 | — | Number of digits (default 6) |
| `issuer` | string | — | Application name / issuer shown in authenticator apps (defaults to application name) |
| `period` | number | — | Time step in seconds (default 30) |
| `recoveryCodes` | number | — | Number of recovery codes generated (default 10, 0 disables recovery codes) |
| `throttle` | object | — | Throttle config for failed attempts |
| `window` | number | — | Accepted drift window in time steps (default 1) |

<!-- /webda-parameters -->

`Webda/SmsMfaService`, the second factor of a code sent by SMS:

<!-- webda-parameters: auth Webda/SmsMfaService -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `app` | string | — | Application name in the message (defaults to the application package name) |
| `digits` | number | — | Number of digits of a code |
| `message` | string | `"{code} is your {app} verification code"` | Message template, `{code}` and `{app}` are replaced |
| `recoveryCodes` | number | — | Number of recovery codes generated (default 10, 0 disables recovery codes) |
| `resendDelay` | string \| number | `"60s"` | Minimum delay between two codes sent to the same factor: seconds or a duration string such as "60s" |
| `sender` | string | `"SmsSender"` | Name of the `SmsSender` service delivering the codes |
| `throttle` | object | — | Throttle config for failed attempts |
| `ttl` | string \| number | `"5m"` | Lifetime of a code: seconds or a duration string such as "5m" |

<!-- /webda-parameters -->

## Documentation

- [Authentication](../../docs/pages/Security/Authentication.md)
- [v3 to v4 migration](../../docs/pages/Migration/Authentication-v3-to-v4.md)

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
