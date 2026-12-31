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

<!-- webda-video:webda-oauth -->

[![Webda OAuth](https://i.ytimg.com/vi/Yj9oue04LbM/hqdefault.jpg)](https://www.youtube.com/watch?v=Yj9oue04LbM)
<!-- /webda-video -->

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

`loginUrl` is the application login page; it receives `?redirect=` to come back to the consent flow.
Use a shared store in production: the codes, the remembered consents and the refresh tokens must be seen by every
instance. The attempt limits below are kept in memory, per instance.

## Parameters

Every parameter of `Webda/OAuthServer`; the sections below describe them.

<!-- webda-parameters: oauth Webda/OAuthServer -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `accessTtl` | number | — | Access token lifetime (s); defaults to TokenService |
| `clientMetadataCacheTtl` | number | `3600` | Seconds a Client ID Metadata Document is kept before it is read again |
| `clientMetadataDocuments` | boolean | `true` | Whether client metadata documents is enabled |
| `clientMetadataHosts` | string[] | `[]` | Hosts allowed to serve Client ID Metadata Documents. Empty (default): any public host is accepted. Non-empty: only these hosts are accepted, and they bypass the private address check (so internal hosts can be listed) |
| `clientMetadataMaxRequests` | number | `20` | Documents of unknown clients read at the same time, and as many of known clients, one for each host. A client address uses at most a quarter of each, an IPv6 /56 three eighths and a /48 half |
| `clientMetadataPorts` | number[] | `[443]` | Ports a Client ID Metadata Document may be served on. Add others for development or tests only: the server sends a request to the address an anonymous caller names |
| `clientMetadataRateLimit` | number | `20` | Documents of unknown clients read per client address (IPv6 /64) in the window: twice as many for an IPv6 /56, four times for a /48 |
| `clientMetadataRateWindow` | number | `600` | Window of the metadata document rate limit (s) |
| `clientMetadataStaleTtl` | number | `86400` | How long (s) after it was read the last document of a client still answers the refreshes of its tokens while its host does not answer; 0 to refuse them. A host that answers that the document is gone ends them at once. A client with tokens is known for that time |
| `clientMetadataTimeout` | number | `5` | Client metadata timeout |
| `clientRedirectSchemes` | string[] | `["cursor","vscode","vscode-insiders"]` | Schemes without a dot accepted in the redirect URIs of the registered and metadata document clients, besides https, loopback http and the schemes named after a domain (`com.example.app`). Replaces the default list: `cursor`, `vscode` and `vscode-insiders` |
| `clients` | object | `{}` | Static clients by id. The built-in `webda-cli` client (device flow) is only enabled when listed, `{}` for its built-in definition; a `null` entry is ignored |
| `codeTtl` | number | `60` | Code TTL |
| `consentUrl` | string | — | Consent UI; defaults to the built-in page |
| `deviceCodeTtl` | number | `600` | Device code TTL |
| `devicePollInterval` | number | `5` | Device poll interval |
| `deviceUrl` | string | — | Device code entry UI; defaults to the built-in page |
| `issuer` | string | — | Public URL of the application, the issuer of the server: its metadata, its pages and the audience of its tokens are built from it, never from the `Host` header of a request. Required as soon as the server is reached on another host than a loopback one (`localhost`, `127.0.0.1`, `[::1]`), where the request origin is used when it is not set. When set, the access tokens carry it as `iss` with the RFC 9068 `at+jwt` type, so another application can verify them (see `resources`) |
| `loginUrl` | string | required | Application login page, receives `?redirect=`, and `&prompt=login` when the client asks for a new login: the page must then log in again a user who is already logged in, as the providers of `@webda/auth` do |
| `refreshTtl` | number | — | Refresh token lifetime (s); defaults to TokenService |
| `registration` | "open" \| "off" | — | Dynamic client registration (RFC 7591); defaults to `open` when a protected resource is registered, else `off` |
| `registrationIdleTtl` | number | `7776000` | Lifetime of a registered client since its last use (s) |
| `registrationRateLimit` | number | `20` | Registrations allowed per client IP in the window |
| `registrationRateWindow` | number | `3600` | Window of the registration rate limit (s) |
| `registrationRedirectPatterns` | string[] | — | Globs every redirect URI of a registration must match one of |
| `registrationUnusedTtl` | number | `86400` | Lifetime of a registered client never used (s) |
| `rememberConsent` | boolean | `true` | Whether remember consent is enabled |
| `rememberConsentTtl` | number | `7776000` | Seconds a consent is remembered, with `rememberConsent` |
| `resources` | string[] | `[]` | Protected resources served by other applications (absolute URIs, RFC 8707): accepted as a `resource` or a client `defaultResource`, never chosen by default. Their tokens are verified from the issuer keys, so they require `issuer`, an asymmetric `CryptoService` algorithm and its published JWKS (`url`) |
| `resultUrl` | string | — | Page shown at the end of the device flow; defaults to the built-in page |
| `scopesSupported` | string[] | — | Advertised scopes; defaults to the top-level operation groups |
| `url` | string | `"/oauth"` | URL |

<!-- /webda-parameters -->

## Issuer

`issuer` is the public URL of the application. The authorization server metadata
(`/.well-known/oauth-authorization-server`), the URL of the consent, device and result pages and the audience of the
tokens are built from it. They are never built from the `Host` header of a request, which the caller chooses.

Without `issuer`, the server answers the requests made to a loopback host (`localhost`, `127.0.0.1`, `[::1]`) with
the origin of the request, which is what a local development needs, and refuses the others with a `503`
(`temporarily_unavailable` on the token and device endpoints). The authorization, consent and device pages then tell the
user that the server is not configured for this address and to contact its administrator; the reason is only logged. A
warning is logged at startup. Set `issuer` in every
deployment; the access tokens then carry it as `iss` with the `at+jwt` type.

## Authorization request

### A new login: `prompt` and `max_age`

`prompt` is a list of values separated by spaces, announced as `prompt_values_supported`:

| Value                     | Effect                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `none`                    | No page is shown: a code, `login_required` or `consent_required`. Refused with another value                 |
| `login`, `select_account` | The user logs in again, whatever the age of the session, then sees the consent page: another user may log in |
| `consent`                 | The consent page is shown, whatever was remembered                                                           |

`max_age=<seconds>` asks for a login at most that old when the request starts; `max_age=0` is `prompt=login`. An unknown
or repeated value answers `invalid_request`: the client would not know that it was ignored.

For a new login the browser goes to `loginUrl` with `prompt=login` added. **Your login page must then log in a user who
is already logged in**: a page that sends them back at once changes nothing. The routes of the OAuth providers of
`@webda/auth` pass it on; Google has no way to ask for the password, it shows its account chooser. The user who chooses
another account gets the session of that account, and the consent is asked of them: the account is never added to the one
that was logged in ([linking](../../docs/pages/Security/Authentication.md#link-parameter) is asked explicitly).

The time of the login is checked again when the consent page is read and when the decision is sent:
`OAuth.Consent.Get` and `OAuth.Consent.Decide` answer `401` with the code `REAUTHENTICATION_REQUIRED` while the login is
too old. The built-in page shows a link to sign in again, and never goes there by itself, so nothing loops. Handle this
code in a consent page of your own. The times are the ones of the instances: with several, keep their clocks synchronised
(NTP), or a login made right after the request on an instance that is late is refused once.

The access tokens carry the time of the login as `auth_time` (seconds), also after a refresh. Who holds the browser can
remove `prompt` from the request: a client that relies on a recent login checks `auth_time`.

### Errors and issuer

The errors of an authorization request go to the redirect URI of the client only when it is trusted: a client of the
configuration, a loopback address, or `prompt=none` for a client that the signed-in user accepted before. For the
others, a registered client or one described by a metadata document, the server shows an error page: a link to your
domain does not lead to a site chosen by a stranger ([RFC 9700 §4.11.2](https://www.rfc-editor.org/rfc/rfc9700#section-4.11.2)).

Every authorization response, code or error, has `iss`, the `issuer` of the metadata
([RFC 9207](https://www.rfc-editor.org/rfc/rfc9207)): a client of several servers must compare it with the server it
sent the user to.

## Clients

- **Configuration** (`clients`): the only ones shown as verified. The accepted attributes are `name`, `redirect_uris`,
  `logo`, `client_uri`, `defaultScope`, `allowedScopes`, `defaultResource`, `resources`, `deviceFlow` and
  `maxSessionAge`; the application does not start with another one. `$comment`, `//` and `description` are yours, and
  what is true of every client is accepted: `"token_endpoint_auth_method": "none"`, `"response_types": ["code"]`,
  `"grant_types": ["authorization_code", "refresh_token"]`, an `id` equal to the key. Every client is public and
  protected by PKCE: there is no `client_secret`.
- **Registered** (`registration`, RFC 7591) and **metadata documents** (`clientMetadataDocuments`, the `client_id` is the
  https address of the document): the consent page says that they are not verified. `OAuth.Consent.Get` has
  `client.verified: false`, and `client.published: true` for a document, with the host that publishes it in `client.host`.
  A name without a visible letter or digit is replaced.

A registration may ask for more grants than a registered client gets, the device grant for example: the response has the
ones it got ([RFC 7591 §3.2.1](https://www.rfc-editor.org/rfc/rfc7591#section-3.2.1)).

The redirect URIs of the last two are `https`, `http` on a loopback host, or a private-use scheme named after a domain
(`com.example.app:/callback`, [RFC 8252 §7.1](https://www.rfc-editor.org/rfc/rfc8252#section-7.1)). `clientRedirectSchemes`
lists the schemes without a dot accepted too, `cursor`, `vscode` and `vscode-insiders` by default. Your list replaces it.
To accept another application, add the scheme its documentation gives:

```jsonc
"clientRedirectSchemes": ["cursor", "vscode", "vscode-insiders", "my-editor"]
```

A registration with a redirect URI that is not accepted is refused with `invalid_redirect_uri`. In a metadata document,
that redirect URI is ignored and the others are used. The text of a redirect URI must be the address a browser goes to
(`https://example.com/cb`, not `https://EXAMPLE.com/a/../cb`). The redirect URIs of the configuration are not restricted.

### Metadata documents

Anyone can make the server read a document, so:

| Parameter                   | Default | Limit                                                                                                        |
| --------------------------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `clientMetadataPorts`       | `[443]` | Ports of the documents. Add others for development and tests only                                            |
| `clientMetadataRateLimit`   | 20      | Documents of unknown clients per client address (IPv6 /64) in the window                                     |
| `clientMetadataRateWindow`  | 600     | Window (s)                                                                                                   |
| `clientMetadataMaxRequests` | 20      | Documents of unknown clients read at the same time, all addresses together; an address has a quarter of them |
| `clientMetadataHosts`       | `[]`    | Hosts of the documents, any public host when empty                                                           |

An IPv6 network is limited as a whole too: a /56 has twice the documents of an address and three eighths of the
simultaneous requests, a /48 four times and half of them. A request that finds no place waits for one, at most
`clientMetadataTimeout` seconds, then the answer is `503`.

A client is known once it received a token, for `clientMetadataStaleTtl` seconds after its document was read. The known
clients do not count above. They have as many simultaneous requests of their own, with the same shares and one at a time
for each host: a new authorization waits for its turn, a refresh uses the last document. An authorization reads its
document once, even with `clientMetadataCacheTtl: 0`. The limits are kept in memory, per instance. Behind a
reverse proxy, set the `trustedProxies` of the `HttpServer`, or every user shares one address.

These limits bound what strangers can cause, they do not stop an attack that comes from many networks: new clients may
then wait or get a `503`. List the hosts you accept in `clientMetadataHosts`, and no other document is read.

The token endpoint reads the document of a client only once the refresh token was found, and a revocation never does.
While the host of a document does not answer (network error, `5xx`, or a `4xx` other than `404` and `410`), a
**refresh** is accepted from the last document read, up to `clientMetadataStaleTtl` seconds (24 hours) after it was
read. This is safe because the refresh token is already bound to the client, and nothing of the document is used but the
fact that the client exists. A host that answers that the document is gone (`404`, `410`, or anything that is not a
valid document) ends the refreshes at once; a redirect URI that is not accepted does not. Past the delay, or on an
instance that never read the document, the answer is `503 temporarily_unavailable`: the client keeps its refresh token
for later. A new authorization always needs the document, whose redirect URIs may have changed.

## Logout

`Auth.Logout` ends the session of the browser, and only it: the clients keep their access and refresh tokens, which are
the point of `offline_access`. There is no `end_session` endpoint. To disconnect a client, the user (or your logout
page) calls `OAuth.Revoke` with a `family` of `OAuth.Sessions` or with a `clientId`; a client disconnects itself with
the revocation endpoint. To end every session and token of a user, call `revokeUser()` of the `TokenService`.

## Consent

- A consent holds until its code is exchanged only if nothing changed since: when the tokens of the user were revoked
  after the consent, or the password was changed after the login it was given with, the token endpoint answers
  `invalid_grant` for the authorization code or the approved device code. `TokenService` keeps the revocation of a
  user at least `codeTtl` and `deviceCodeTtl` seconds for that; with several applications sharing the same stores,
  the one that revokes should run the `OAuthServer` too, or have a `TokenService.accessTtl` at least as long. The
  times come from the clock of each instance: keep them synchronised (NTP).
- Only the operations a request names exactly (`Task.Get`) are ticked on the consent page. The ones it reaches through
  a wildcard (`*`, `Task.*`, `*.Get`) are listed, none ticked, with the wildcard they were requested with
  (`operations[].ids[].wildcard` for a page of your own): the user chooses.
- A remembered consent (`rememberConsent`) answers a later request without showing the page only when the code goes
  to an `https` redirect URI of the client, which only that host receives. For a loopback (`http://127.0.0.1:<port>`)
  or a private-use scheme (`myapp://`) redirect, which any program of the user's machine can receive, the page is
  shown each time with the remembered operations already allowed: one click, and `prompt=none` answers
  `consent_required` ([RFC 8252 §8.6](https://www.rfc-editor.org/rfc/rfc8252#section-8.6)). PKCE (S256) is required
  in every case.
- `hostname`, sent by the client with its request, is shown as a name the client gave itself, marked as not verified.

## Device flow

The device authorization grant is for a client that cannot open a browser on the machine of the user. It is off unless a
client of `clients` has `deviceFlow: true`, and the metadata of the server announces it only then. The built-in
`webda-cli` client is such a client, enabled by listing it:

```jsonc
"OAuthServer": {
  "type": "Webda/OAuthServer",
  "issuer": "https://api.example.com",
  "loginUrl": "/auth/google",
  "clients": {
    "webda-cli": { "allowedScopes": "Task.* offline_access" } // completes the built-in definition, {} keeps it as is
  }
}
```

A device flow client is public and has no redirect URI: the server cannot tell which program sent a request made in
its name. The flow is built so that the user decides on facts:

- The client names the scope it needs: the built-in client has no default scope, and `allowedScopes` bounds what it
  may ever get. A refresh token is issued only when `offline_access` is requested, shown and granted.
- `maxSessionAge` (30 days for the built-in client) ends a grant that long after the consent, however often its
  refresh token was exchanged: the user signs the device in again.
- The user types the code displayed by the device on the device page. The response of the device authorization
  endpoint has no `verification_uri_complete` and the page takes no code from its URL: a link cannot carry a code.
- The consent page shows the code again, the address and the time the request came from as the server saw them, and
  the `hostname` given by the device as an unverified name. Consent is never remembered for this flow.
- User codes are 8 letters of a 20 letter alphabet, valid `deviceCodeTtl` seconds (600). A browser session may fail
  5 lookups and a client address 20 per 10 minutes, a client address may start 20 device authorizations per
  10 minutes, and a device polling faster than `devicePollInterval` is slowed down.

A consent UI of your own (`consentUrl`, `deviceUrl`) gets the same facts from `OAuth.Consent.Get`: `device.userCode`,
`device.requestedFrom`, `device.requestedAt`, and `hostname`, to display as a claim.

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
