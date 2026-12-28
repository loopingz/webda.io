---
sidebar_label: "@webda/oauth"
---

# oauth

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

See the full documentation in [docs/pages/Modules/oauth/README.md](https://github.com/loopingz/webda.io/tree/main/docs/pages/Modules/oauth/README.md).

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

The device authorization grant is for a client that cannot open a browser on the machine of the user. It is off
unless a client of `clients` has `deviceFlow: true`. The built-in `webda-cli` client is such a client, enabled by
listing it:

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
