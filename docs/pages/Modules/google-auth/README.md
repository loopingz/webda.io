---
sidebar_label: "@webda/google-auth"
---

# google-auth

<!-- webda-video:webda-google-auth -->

[![Webda Google Auth](https://i.ytimg.com/vi/niItiNBpBvM/hqdefault.jpg)](https://www.youtube.com/watch?v=niItiNBpBvM)
<!-- /webda-video -->

> "Sign in with Google" (OpenID Connect) provider for [`@webda/auth`](https://github.com/loopingz/webda.io/tree/main/packages/auth): adds `GET /auth/google`, its callback
> and the `Auth.Google.Token` operation; logins go through the `Authentication` service (linking, registration,
> sessions, tokens).

## When to use it

- You want users to sign in with their Google account, in the browser or from a mobile/desktop client holding a
  Google ID token.
- You want to restrict logins to a Google Workspace domain (`hostedDomain`).
- You need an offline Google refresh token (`access_type: "offline"`; stored in the ident tokens).

## Install

```bash
pnpm add @webda/auth @webda/google-auth
```

## Configuration

`GoogleAuthentication` is a provider service next to `Authentication` (see the
[Authentication guide](https://docs.webda.io/Security/Authentication)):

```jsonc
{
  "services": {
    "Authentication": { "type": "Webda/Authentication" },
    "google": {
      "type": "Webda/GoogleAuthentication",
      "client_id": "1234-web.apps.googleusercontent.com",
      // Values are not interpolated: commit the secret encrypted (webda config encrypt). Name the encrypter
      // (local, pki, gcp, azure...) unless parameters.configurationEncryption.default is set
      "client_secret": "encrypt:local:<client secret>",
      // Register exactly this url in the Google Cloud console; set it explicitly behind a proxy
      "redirect_uri": "https://api.example.com/auth/google/callback",
      "redirects": {
        "success": "https://app.example.com/", // default "/"
        "failure": "https://app.example.com/login" // required, receives ?reason=CODE
      },
      // Allowed targets of GET /auth/google?redirect=... (same origin, this path or below)
      "authorized_uris": ["https://app.example.com/"],
      "audiences": ["1234-ios.apps.googleusercontent.com"], // other client ids accepted by Auth.Google.Token
      "hostedDomain": "example.com" // optional: Google Workspace accounts of this domain only
    }
  }
}
```

| Parameter                                       | Default                          | Description                                                                                     |
| ----------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------- |
| `client_id`, `client_secret`                    | required                         | OAuth client of type "Web application"                                                          |
| `url`                                           | `/auth/google`                   | Prefix of the login and callback routes                                                         |
| `redirect_uri`                                  | required outside a loopback host | Callback url sent to Google                                                                     |
| `redirects.success` / `redirects.failure`       | `/` / required                   | Where the callback redirects                                                                    |
| `authorized_uris`                               | `[]`                             | Allowed `redirect` parameters (absolute urls)                                                   |
| `scope`                                         | `["openid", "email", "profile"]` | Requested scopes (`openid` is needed for the ID token)                                          |
| `access_type`                                   | `"online"`                       | `"offline"` also returns a refresh token                                                        |
| `audiences`                                     | `[]`                             | Extra client ids accepted by `Auth.Google.Token`                                                |
| `hostedDomain`                                  | -                                | Required `hd` claim; refused with `EMAIL_DOMAIN_NOT_ALLOWED`                                    |
| `auth_options`                                  | -                                | Extra authorization url parameters (`prompt`, `login_hint`...); cannot override the flow fields |
| `allowedEmailDomains`, `trustEmailVerification` | -                                | Per-provider email policy of `@webda/auth`                                                      |

## Usage

- Browser: link to `GET /auth/google?redirect=https://app.example.com/after`. The flow uses PKCE and an OpenID nonce,
  kept in a short-lived encrypted `webda_oauth_google` cookie (so it also works with a `SameSite=Strict` session
  cookie). After the Google consent the callback logs the user in and redirects to `redirect` (or
  `redirects.success`), adding `?mfa=required` when the user still has to pass MFA. Failures redirect to
  `redirects.failure?reason=CODE` (`STATE_MISMATCH`, `PROVIDER_ERROR`, `TOKEN_INVALID`, `ACCOUNT_EXISTS`,
  `EMAIL_DOMAIN_NOT_ALLOWED`, ...).
- Other clients: `POST /auth/google/token` (`Auth.Google.Token`) with a JSON body `{ "token": "<Google ID token>" }`
  or the v3 body `{ "tokens": { "id_token": "...", "access_token": "...", ... } }` returns the `@webda/auth` result
  (`{ status: "ok", accessToken, refreshToken, ... }`). Only ID tokens are verified; access tokens alone are refused.
- To add the Google identity to the logged user: `GET /auth/google?link=1`, or `"link": true` in the body of
  `Auth.Google.Token`. Without it, a login replaces the session.

The Google identity is the ID token `sub`; the email is only treated as verified when `email_verified` is `true` and
Google manages the address: `@gmail.com`, or the domain of the Workspace account (`hd`). With another address, an
existing account is not opened (`ACCOUNT_EXISTS`: log in, then link), and `allowedEmailDomains` refuses the login.
Google credentials are stored encrypted on the ident (`await ident.tokens.get()`) and published after each login:

```typescript fragment
useService("google").on("GoogleAuth.Tokens", async ({ tokens, context }) => {
  // tokens.access_token, tokens.refresh_token (access_type "offline")
});
```

## Reference

- Source: [`packages/google-auth`](https://github.com/loopingz/webda.io/tree/main/packages/google-auth)
- Related: [`@webda/auth`](https://github.com/loopingz/webda.io/tree/main/packages/auth) (`OAuthProvider` base class, `Authentication` service).
