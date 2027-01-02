# Authentication

<!-- webda-video:webda-auth -->

[![Webda Auth](https://i.ytimg.com/vi/JCDOtp-yYhE/hqdefault.jpg)](https://www.youtube.com/watch?v=JCDOtp-yYhE)
<!-- /webda-video -->

`@webda/auth` provides login, registration, account linking, password recovery and token issuing for Webda applications.
It replaces the v3 `Authentication` service (see the [v3 to v4 migration guide](../Migration/Authentication-v3-to-v4.md)).

## Overview

The `Authentication` service holds the shared logic. Each login method is a separate **provider** service. A provider
proves an identity and hands a `ResolvedIdentity` to `Authentication.complete`:

```
 EmailPasswordProvider ─┐
 GoogleAuthentication ───┤ (OAuthProvider)
 your own provider ──────┴─> ResolvedIdentity ──> Authentication.complete()
                                                   │
                                                   ├─ apply provider email policy (allowedEmailDomains, trustEmailVerification)
                                                   ├─ find the Ident (provider, providerUid)
                                                   ├─ link / adopt / register the User (linking policy)
                                                   ├─ session.login() + MFA state
                                                   └─ TokenService.issue() ──> { accessToken, refreshToken, expiresIn }
```

Any service exposing `providerName` and `getPublicInfo()` is discovered as a provider; two providers with the same name
are refused at startup. `Authentication.complete()` (and `applyPolicy()`) refuse an identity whose `provider` is not
the name of a registered provider with `BAD_REQUEST` (400): a made-up name would escape the email policy of the
provider it impersonates.

## Installation

```bash
pnpm add @webda/auth
```

## Configuration

```jsonc
{
  "services": {
    "Authentication": {
      "type": "Webda/Authentication",
      "userModel": "Webda/User", // default
      "identModel": "Webda/Ident", // default
      "linking": "verified", // "never" | "verified" | "always", default "verified"
      "reauthMaxAge": 300, // age (s) of the login that may still add an identity or an address, 0 for any session
      "registration": true, // default true: allow automatic registration
      "compatibility": { "v3": true } // default { "v3": true }
    },
    "emailAuth": {
      "type": "Webda/EmailPasswordProvider",
      "mailer": "Mailer", // default
      "verification": "before", // "before" | "after" | "none", default "before"
      "password": {
        "policy": ".{8,}", // regexp, default ".{8,}"
        "verifier": "myVerifier" // optional service name, replaces the regexp
      },
      "throttle": {
        "resendDelay": 14400000, // ms between two emails to the same address (4h)
        "failedBeforeDelay": 3, // failed logins of one address on one account before a delay
        "delay": 1000, // first delay in ms, doubled by each further failure
        "lockout": 900000, // longest delay in ms (15 min)
        "accountFailedBeforeDelay": 30, // failures on one account from unknown addresses (default 10 x failedBeforeDelay)
        "sourceFailedBeforeDelay": 30, // failures of one address on all accounts (default 10 x failedBeforeDelay)
        "networkFailedBeforeDelay": 300, // the same for an IPv6 /48 network (default 10 x sourceFailedBeforeDelay)
        "slots": 100000, // records counting the failed logins per email, same value on every instance
        "registrationsBeforeDelay": 30 // registrations of one address (default 10 x failedBeforeDelay)
      },
      "hashing": {
        "algorithm": "scrypt", // "bcrypt" while instances that only know bcrypt still run
        "cost": 15, // log2 of the scrypt work factor (32 MiB per hash)
        "concurrency": 2, // hashes computed at once, keep it below UV_THREADPOOL_SIZE (default 4)
        "parallelization": 3, // scrypt p: multiplies the time, not the memory
        "queue": 32, // hashes waiting; one more answers 503 PASSWORD_BUSY
        "perNetwork": 8 // hashes one network may have waiting (default queue / 4)
      },
      "deviceCookie": {
        // recognizes a browser that logged in; set sameSite to "none" like the session cookie for a cross-site API
        "name": "webda-device",
        "maxAge": 7776000, // seconds (90 days)
        "sameSite": "lax"
      },
      // Pages of YOUR front-end (example values, there are no defaults). init() fails naming a missing key:
      // failure and recover are always required, verified and register unless verification is "none"
      "redirects": {
        "verified": "https://app.example.com/email-verified", // GET verify link success
        "failure": "https://app.example.com/link-failed", // any GET link failure, receives ?reason=CODE
        "register": "https://app.example.com/register", // GET register link, receives ?token=...&email=...
        "recover": "https://app.example.com/reset-password", // GET recovery link, receives ?token=...
        "confirm": "https://app.example.com/login" // optional: verify link without the matching session (default: failure)
      },
      // path of the provider routes, default "/auth/email"
      "url": "/auth/email",
      // public address of the API root (with the API prefix if any): emailed links are <baseUrl><url>/...
      // required as soon as a mailer is configured
      "baseUrl": "https://api.example.com",
      "allowedEmailDomains": ["example.com"], // optional
      "trustEmailVerification": true // optional, boolean | string[]
    }
  }
}
```

`verification` modes:

- `before`: registration is a two step flow; a register link is emailed and the account is created when the link is used
- `after`: the account is created immediately, the email is unverified until the user verifies it
- `none`: the account is created immediately and no verification mail is sent

With `after` and `none` an account holds its address without having proved it: see
[Proven addresses](#proven-addresses) for what that account can and cannot keep.

`registration: false` closes registration for every provider: `Auth.Email.Register` answers `REGISTRATION_DISABLED`
like a first login through any other provider. With the default `true`, any identity a configured provider accepts
creates an account: restrict the provider (`allowedEmailDomains`, the hosted domain of Google, the accepted
certificate authorities) or set `registration: false` when accounts are created another way.

### Per-provider email policy

Any provider (it reads its own service parameters) may set:

- `trustEmailVerification`: whether the provider's "email verified" claim is believed. `true` (default) believes it,
  `false` never, a `string[]` only for those domains. A distrusted claim is treated as unverified. Keep `true` only for a
  provider that checks the mailbox itself: a claim that is believed proves the address of an account. An address that
  was only proven by such a claim, without its own `verifiedAt`, follows the current setting; the others keep theirs.
- `allowedEmailDomains`: only these domains may log in (case-insensitive, exact domain match, no wildcard, `[]` refuses
  everyone). The email must be **verified and trusted**; otherwise login fails with `EMAIL_DOMAIN_NOT_ALLOWED`. As a
  consequence, under an allow-list email/password registration in `after` or `none` mode is refused (the new email is
  unverified): use `before`.

An email is exactly one address, read by `parseEmailAddress` of `@webda/core` (also behind `Ident.normalizeEmail`).
Registration and verification answer `INVALID_EMAIL` (400) to anything else: a display name, a list separated by commas,
semicolons or spaces, angle brackets, a quoted local part, an address literal, a control character, an encoded word, a
local part over 64 bytes or an address over 254 characters. Letters and digits of any script are accepted
(`jösé@example.com`): mailing such an address needs an SMTP server with `SMTPUTF8`. An email of another provider that is
not one address is dropped, and the user signs in without an email. Login and recovery look for the stored ident under
the value given, then under its normalised form; a recovery is only mailed to a stored email that is one address. The
address is stored trimmed and lower-cased, with its domain
in ASCII (IDNA) form, and the domains of `allowedEmailDomains` and `trustEmailVerification` are compared in that form.

## Store mapping

Users, idents and refresh tokens are regular models; map them to a store like any other model:

```jsonc
{
  "services": {
    "db": {
      "type": "MemoryStore",
      "models": ["Webda/User", "Webda/Ident", "Webda/RefreshToken", "Webda/RevokedAccess", "Webda/LoginAttempts"]
    }
  }
}
```

A model mapped to no store falls back to the application registry store. That is acceptable for a single instance
only: **multi-instance deployments must map `Webda/RefreshToken` (and the user and ident models) to a shared store**,
otherwise a refresh token issued by one instance is unknown to the others and revocation does not reach them.
Likewise map **`Webda/RevokedAccess`**, the denylist of revoked token families and users (see
[`@webda/oauth`](../Modules/oauth/README.md)): on a per-instance store a revocation stays local to the
instance that performed it. Other instances notice a shared revocation within `TokenService.revocationCacheTtl`
seconds (default 10).
**`Webda/LoginAttempts`** holds the failed logins ([Login throttling](#login-throttling)): on a per-instance store, N
instances let N times more passwords be tried. The email provider warns at startup when the idents are in a shared
store and this model is not.

`Webda/Ident` and `Webda/RefreshToken`, and any application subclass of them (for example a custom `identModel`), are
never exposed by the `DomainService` (REST, GraphQL, model operations): their fields (`_user`, `verifiedAt`,
`_loginAttempts`, ...) would allow an account takeover. Only an explicit listing in the DomainService `models` parameter
exposes them; the `"*"` wildcard does not.

There is no `LegacyIdent` model: v3 ident records stored under the `"<uid>_<provider>"` key are read through the
`Webda/Ident` model (see [compatibility](../Migration/Authentication-v3-to-v4.md)). Ident keys are
`"<providerUid>:<provider>"`; emails are normalised (trimmed, lowercased).

## Operations

All operations are exposed through the REST API with the path shown (relative to the API root) and as operations by id.

| Operation id                   | REST                                  | Inputs                                    | Result / notes                                                                                                                                         |
| ------------------------------ | ------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Auth.Providers`               | `GET auth/providers`                  | -                                         | list of `{ name, type, startUrl? }`                                                                                                                    |
| `Auth.Me`                      | `GET auth/me`                         | -                                         | public entry of the user, 404 when not logged in                                                                                                       |
| `Auth.Logout`                  | `POST auth/logout`                    | -                                         | revokes the refresh family and the cookie session, clears the session; also abandons pending MFA                                                       |
| `Auth.LogoutAll`               | `POST auth/logout/all`                | -                                         | logout everywhere: revokes every refresh token, access token and cookie session of the user                                                            |
| `Auth.Refresh`                 | `POST auth/refresh`                   | `refreshToken`                            | `{ accessToken, refreshToken, expiresIn }`                                                                                                             |
| `Auth.Idents`                  | `GET auth/idents`                     | -                                         | `[{ provider, providerUid, email?, verifiedAt?, lastUsedAt? }]`; upgrades v3 idents first                                                              |
| `Auth.Unlink`                  | `POST auth/idents/unlink`             | `provider`, `providerUid`, `abandon?`     | 409 `LAST_LOGIN_METHOD` if no usable login method would remain (see below)                                                                             |
| `Auth.Email.Login`             | `POST auth/email/login`               | `email`, `password`                       | `{ status: "ok", user, accessToken, ... }` or `{ status: "mfa_required", methods }`                                                                    |
| `Auth.Email.Register`          | `POST auth/email/register`            | `email`, `password`, `token?`, `profile?` | `{ status: "verification_sent" }` (no token: mode `before`, or address held unproven) or the login result                                              |
| `Auth.Email.StartVerification` | `POST auth/email/verification`        | `email`                                   | 204. Logged out: never reveals whether the email exists                                                                                                |
| `Auth.Email.Verify`            | `POST auth/email/verify`              | `token`                                   | `{ status: "verified", identities, secondFactors }`, see [below](#account-access). Needs a session of the user named by the token, with a recent login |
| `Auth.Email.Primary`           | `POST auth/email/primary`             | `email`                                   | 204: makes a verified email of the logged user their `User.email`; 412 for any other address                                                           |
| (GET link)                     | `GET auth/email/verify?token=...`     | `token`                                   | 302 redirect, see below                                                                                                                                |
| (GET link)                     | `GET auth/email/recover?token=...`    | `token`                                   | 302 to `redirects.recover?token=...` (token not consumed), invalid: `redirects.failure?reason=`                                                        |
| `Auth.Password.StartRecovery`  | `POST auth/password/recovery`         | `email`                                   | always 204 (never reveals accounts)                                                                                                                    |
| `Auth.Password.Recover`        | `POST auth/password/recover`          | `token`, `password`                       | sets the password, marks the email verified, ends all sessions (see below); does not log in                                                            |
| `Auth.Password.Change`         | `POST auth/password/change`           | `current`, `next`, `escrow?`              | requires login; ends the other sessions (see below); emits `Authentication.PasswordUpdate`                                                             |
| `Auth.<Provider>.Token`        | `POST auth/<provider>/token`          | `token?`, `tokens?`, `link?`              | OAuth providers, e.g. `Auth.Google.Token`: the login result (see [OAuth providers](#oauth-providers))                                                  |
| (GET link)                     | `GET <url>?redirect=...`              | `redirect?`, `link?`                      | OAuth providers: 302 to the provider, see [OAuth providers](#oauth-providers)                                                                          |
| (GET link)                     | `GET <url>/callback`                  | `code`, `state`                           | OAuth providers: 302 to the login target or `redirects.failure?reason=`                                                                                |
| `User.Mfa.Enroll`              | `POST users/{uuid}/mfa.enroll`        | `method`, `input?`                        | `{ secret, uri }`: start TOTP enrollment (URI formatted for authenticator QR code)                                                                     |
| `User.Mfa.Challenge`           | `POST users/{uuid}/mfa.challenge`     | `method`                                  | `{ phone, expiresIn }`: send a code (SMS), also allowed on a pending session; phone masked                                                             |
| `User.Mfa.Confirm`             | `POST users/{uuid}/mfa.confirm`       | `method`, `code`                          | `{ recoveryCodes, ...tokens }`: confirm factor, issue recovery codes, re-issue the caller's tokens                                                     |
| `User.Mfa.Verify`              | `POST users/{uuid}/mfa.verify`        | `code`, `method?`                         | verify TOTP code on pending session, issue access/refresh tokens                                                                                       |
| `User.Mfa.Disable`             | `POST users/{uuid}/mfa.disable`       | `method`, `code`                          | disable TOTP method (requires current TOTP code or recovery code)                                                                                      |
| `User.Mfa.Recover`             | `POST users/{uuid}/mfa.recover`       | `code`                                    | login with a single-use recovery code on pending session                                                                                               |
| `User.Mfa.RecoveryCodes`       | `POST users/{uuid}/mfa.recoveryCodes` | `code`                                    | `{ recoveryCodes }`: regenerate recovery codes (requires factor code or recovery code)                                                                 |

`Auth.Unlink` with `abandon: true` accepts to remove the last one in the case described in
[two accounts](#two-accounts).

`Auth.Unlink` only counts the **usable** remaining login methods: idents of other providers, plus email idents when
the user has a password (without one an email ident allows neither login nor recovery). It also refuses to remove the
last email ident of a user with a password.

The CLI command `webda auth migrate` is described in the [migration guide](../Migration/Authentication-v3-to-v4.md).

### Email verification

Verification requires a **logged-in session matching the token's user**: a link opened by someone else, or by a
logged-out browser, cannot verify anything.

- `GET auth/email/verify?token=...` with the matching session: verifies, redirects to `redirects.verified`
- with a register token: redirects to `redirects.register`
- verify token without a matching session: no state change, redirects to `redirects.confirm` (default
  `redirects.failure`) with `?reason=LOGIN_REQUIRED&token=...`. Log in, then call `Auth.Email.Verify` with the token
- `Auth.Email.Register` in `before` mode without a token answers `{ status: "verification_sent" }` and sends the
  register link like a logged-out `Auth.Email.StartVerification`: in the background, at most once per
  `throttle.resendDelay` per address (further calls are silently ignored), never for a verified email
- the recovery mails have their own count too: a register link asked by anybody never delays them. The next one is sent
  after `throttle.resendDelay` or the hour the link lives, whichever is shorter
- with `registration: false`, a logged-out `Auth.Email.StartVerification` answers the same and sends nothing

- `Auth.Email.StartVerification` while logged in emails a link for the current account; the ident only becomes yours
  when `Auth.Email.Verify` is called by that same session. It is refused (`IDENT_LINKED_ELSEWHERE`) for an address
  another user verified. These mails have their own `throttle.resendDelay` count: they never delay a register link

### Proven addresses

An email address is an identity only once proven: by a link received at that address (verification, registration or
recovery link), or by a provider that asserts it as verified and is trusted for it. An email ident with a
`verifiedAt` is proven; `Auth.Idents` shows it.

With `verification: "after"` or `"none"` an account is created before any proof and **holds** its address. Four rules
follow, whatever the configuration:

- **An account that never proved anything does not lose its address, password or data through a login or a
  registration**: it may be the account of the real owner.
- **Whoever receives the mails of its address takes such an account over with a password recovery.**
- **The first proof of its address without a session of the account ends what was added before**: a recovery, or a
  registration that comes back with its link. The person who receives the mails may not be the one who opened the account,
  even with the right password: somebody else may have opened it with a password its owner uses elsewhere.
- **What is added from a session of the account removes nothing**: linking a provider, whatever address it gives,
  verifying the address of the account, or proving another one. An address not proven yet stays. It needs a login of less than `reauthMaxAge` seconds
  (parameter of `Authentication`, 300 by default, 0 for any session), otherwise `REAUTHENTICATION_REQUIRED` (401): log in
  again, with any identity of the account. A provider link ends in the session that asked for it (`STATE_MISMATCH`). A verification link
  opened with an older session changes nothing: it redirects to `redirects.confirm` with
  `?reason=REAUTHENTICATION_REQUIRED&token=...`, log in then call `Auth.Email.Verify` with the token.

<a id="account-access"></a>**Show what the account has when the address is verified.** `Auth.Email.Verify` answers with its
`identities` (`provider`, `providerUid`, `email`, `verifiedAt`) and `secondFactors`. `redirects.verified` only receives
how many there are (`&identities=2&secondFactors=1`), since the address of a page ends up in histories and logs: the page reads the identities with `Auth.Idents`. Only the answer of `Auth.Email.Verify` lists the second factors. Ask the user to remove what they did not add (`Auth.Unlink`, `User.Mfa.Disable`) and, if
there is something, to choose a new password and to end the other sessions (`Auth.LogoutAll`): somebody else opened or
used the account.

<a id="stale-address"></a>An account can so have a proven identity **and** an address never proven. That address still logs
in with the password, which only the owner of the account knows, but receiving its mails gives no access to the account:
no recovery, no reset, no session. Verified from a session of the account, it becomes proven and nothing else changes.
Whoever else proves it (register link, provider that vouches for it, verification from another account) takes the address,
and nothing else: the account keeps its proven identities, and its owner is told at a proven address with the mail
`EMAIL_ADDRESS_REMOVED`, since the password alone may not log in any more. A recovery asked for such an address sends the
register link (with a `redirects.register` page): it leads to a new account.

| Who                                                                                                          | Does what                                                                                      | Result                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| anyone                                                                                                       | `Auth.Email.Register`, free address                                                            | `before`: register link; `after`/`none`: account holding the address                                                                                                           |
| anyone                                                                                                       | `Auth.Email.Register`, address held unproven, no token                                         | register link (`verification_sent`) whose mail says that an account exists; `ACCOUNT_EXISTS` when no link can be sent (see below)                                              |
| receiver of the register link                                                                                | `Auth.Email.Register` with the token, free address                                             | new account owning the proven address                                                                                                                                          |
| receiver of the register link                                                                                | `Auth.Email.Register` with the token, address held unproven                                    | the password is the one of that account: it is [reset](#reset-account), becomes proven and is logged in; otherwise `ACCOUNT_UNVERIFIED`, nothing changes: recover the password |
| anyone                                                                                                       | `Auth.Email.Register`, proven address                                                          | `ACCOUNT_EXISTS`, with or without token                                                                                                                                        |
| holder, logged in                                                                                            | `Auth.Email.StartVerification` then `Auth.Email.Verify`, address of the account or another one | the address is proven for the holder, nothing removed                                                                                                                          |
| anyone, logged out                                                                                           | verification link                                                                              | nothing changes, `LOGIN_REQUIRED`: log in first                                                                                                                                |
| another logged user                                                                                          | `Auth.Email.StartVerification` then `Auth.Email.Verify`                                        | held unproven: `ACCOUNT_UNVERIFIED`, recover that account; proven: `IDENT_LINKED_ELSEWHERE`                                                                                    |
| receiver of the recovery link                                                                                | `Auth.Password.Recover`, proven address, or another identity of the account vouches for it     | new password, sessions ended, identities and keys kept                                                                                                                         |
| receiver of the recovery link                                                                                | `Auth.Password.Recover`, address held unproven                                                 | the account is [reset](#reset-account) to that address and the new password                                                                                                    |
| anyone with a provider identity                                                                              | login, provider vouches for an address held unproven                                           | a separate account without `User.email`, and `unverifiedAccount: true` in the result; the other account does not change                                                        |
| receiver of the mails of an address never proven, on an account that has a [proven identity](#stale-address) | register link, provider that vouches for it, or verification from another account              | the address goes to their account, the account it was on keeps the rest                                                                                                        |
| receiver of the mails of an address never proven, on an account that has a [proven identity](#stale-address) | recovery                                                                                       | the mail has the register link, for an account of their own; nothing is sent when registration is closed                                                                       |
| anyone with a provider identity                                                                              | login, provider does not vouch for the address                                                 | a separate account without `User.email`; an address held unproven never links, whatever `linking`                                                                              |
| logged user                                                                                                  | links a provider identity (OAuth flow, certificate)                                            | linked, nothing removed; the address of the account becomes proven when the provider vouches for the same; `IDENT_LINKED_ELSEWHERE` when it belongs to another user            |
| logged user                                                                                                  | `Auth.Unlink`                                                                                  | removed unless it is the last login method (see [two accounts](#two-accounts)); a removed main email falls back on another verified one                                        |
| logged user                                                                                                  | `Auth.Email.Primary`                                                                           | `User.email` becomes one of their verified addresses                                                                                                                           |
| logged user                                                                                                  | writes `email` on their user (`PATCH`, `PUT`)                                                  | ignored: the attribute is read-only                                                                                                                                            |

<a id="two-accounts"></a>**Two accounts for one person.** There is no account merge. Somebody who registered with a
password, never verified the address, then logged in with a provider has two accounts. To keep the first one:

1. logged in with the provider, call `Auth.Unlink` with `provider`, `providerUid` and `abandon: true`. It is accepted for
   the last login method only when the address the provider vouches for belongs to another account that has a password or
   a provider identity, and within `reauthMaxAge` of the login, second factor included (401 otherwise). The account that is
   left stays stored, with its data and nobody can log in to it: copy what matters before. Its sessions end;
2. log in to the first account with its password, or recover it;
3. link the provider to it, like any other (`link=1`, see [linking](#link-parameter)).

To keep the second one, nothing has to be done: the first one keeps the address until somebody recovers it.

**An unverified account exists.** `unverifiedAccount: true` is in the result of a login whose provider vouches for the
address (`?unverifiedAccount=true` on the success redirect of an OAuth login): propose to recover the password of that
account. It is never told to a login whose provider does not vouch for the address. The mails sent for a held address
carry the replacement `accountExists: true`, and their link opens `redirects.register` with `&accountExists=true&reset=true`: ask there for the password of that account, and offer the recovery. `otherAccount: true` (`&otherAccount=true`) instead means
that the address is on an account that has a proven identity: say that going on opens a new account and takes the address
away from the other one, and that its owner should rather log in to it and verify the address.

<a id="reset-account"></a>**Reset account.** At the first proof, by a recovery or a register link, of the address of an account that had proven
nothing, nothing added before is kept, except the password (the new one after a recovery): every other ident, unproven too, is deleted
(`Authentication.Unlinked` for each), the second factors and recovery codes are removed, the encryption keys are archived,
`User.email` is the proven address, every session and token ends (`Authentication.SessionsRevoked`), then
`Authentication.AccountReset` is emitted. It happens once: what is added after the proof
stays.

- Say it: the answer of `Auth.Email.Register` has `accountReset: { unlinked, mfaRemoved, keysArchived }` when something was
  removed.
- **Propose a new password when `accountReset` is returned**: somebody else who knows the current one can still log in,
  and link an identity that a later recovery keeps.
- `redirects.recover` and `redirects.register` receive `&reset=true`: warn the user, before they type a password, that the second factors, encryption keys and other identities of the account will be removed.
- The archived keys are not served by any operation. `Authentication.AccountReset` has `keysArchived: true`: tell the
  user. If your application can establish that they set the keys up themselves, `user.keys.restoreArchive()` then
  `user.save()` brings them back, while no new keys were set up.
- The credentials other modules attach to a user are not removed: on `Authentication.AccountReset`, delete the `ApiKey`
  of `@webda/hawk` and the remembered `OAuthGrant` of `@webda/oauth` that belong to `userId`, and whatever a previous
  holder may have written in your application.

A register link for a held address needs a mailer and the `redirects.register` page. With `verification: "none"`
and without them, `Auth.Email.Register` answers `ACCOUNT_EXISTS` for a held address and recovery is the way to prove
it.

`User.email` is read-only for clients. It is set at registration (email provider: the registered address; other
providers: only an address the provider vouches for) and changed by `Auth.Email.Primary`. To change their email a
user verifies the new address (`Auth.Email.StartVerification`, `Auth.Email.Verify`), makes it the main one
(`Auth.Email.Primary`), then may remove the old one (`Auth.Unlink`).

### Recovery link

The recovery mail links to `GET <url>/recover?token=...`. A valid token is redirected, unconsumed, to
`redirects.recover?token=...`: that page asks for the new password and calls `Auth.Password.Recover` with the token.
An invalid or expired token is redirected to `redirects.failure?reason=TOKEN_INVALID` (or `TOKEN_EXPIRED`).

Emailed links carry their token in the query string: serve the `confirm`, `register` and `recover` pages with
`Referrer-Policy: no-referrer` (or `same-origin`) so the token does not leak to third-party resources they load.

### Login throttling

Attempts are counted **before** the password is checked, so parallel guesses cannot all be checked. Nothing locks an
account: after a number of free attempts, a delay is asked between two attempts. It starts at `delay` (1 s), doubles
with each further failure and never exceeds `lockout` (15 min). An attempt made too early answers `THROTTLED` (429)
without checking the password, and does not extend the delay. When the delay ends, one attempt is checked.

A failed login is counted several times:

| Count                                                                     | Free attempts                              | Kept in                            |
| ------------------------------------------------------------------------- | ------------------------------------------ | ---------------------------------- |
| One address on one account                                                | `failedBeforeDelay` (3)                    | the store of `Webda/LoginAttempts` |
| One IPv6 /48 network on one account                                       | a third of `accountFailedBeforeDelay` (10) | the store of `Webda/LoginAttempts` |
| All the addresses that never logged in to the account                     | `accountFailedBeforeDelay` (30)            | the store of `Webda/LoginAttempts` |
| One browser that already logged in to the account, instead of the others  | `failedBeforeDelay` (3)                    | the store of `Webda/LoginAttempts` |
| One address on all the accounts it never logged in to                     | `sourceFailedBeforeDelay` (30)             | the memory of the process          |
| One IPv6 /48 network on all the accounts its addresses never logged in to | `networkFailedBeforeDelay` (300)           | the memory of the process          |

- **A browser that already logged in is not kept out by others**, even behind an address shared with them. A login or a
  registration with a password sets a signed cookie (`webda-device`, `HttpOnly`) for this account: the attempts sent with
  it only have their own count. It logs nobody in, and is no longer recognized once the password changes.
- The last 8 addresses that logged in to an account, registered it or recovered it are remembered on the user
  (`__knownSources`, as digests keyed with the keys of the application). Without the cookie, only the first count
  applies to them: somebody failing from the same address on the same account still delays the owner there.
- **One network cannot delay an account for the others.** An IPv4 address or an IPv6 /48 network only adds a third of
  `accountFailedBeforeDelay` to the count of an account, until a success clears it. After that it is left to its own delays.
- What remains is an attack from many networks: three or more reach the limit of an account together. A browser or an
  address that never logged in to this account then waits, up to `lockout`, and may lose its turn to another one. The
  known browsers and addresses are not concerned, and a password recovery is the way out: it clears the count and makes
  the address known. Ban the networks
  upstream (`@webda/fail2ban`, a firewall).
- **Registrations are counted too**: past `registrationsBeforeDelay` (30) from one address, or 10 times more from one
  IPv6 /48 network, `Auth.Email.Register` answers `THROTTLED`.
- **An unknown email answers like an existing one**: it is counted in the same store, by the same operations, and a
  password hash is computed too. An address that used up its attempts on an email is refused before anybody looks for an
  account; the other attempts make the same reads and writes whether there is one or not.
- **The store of the counts is bounded.** There are at most `throttle.slots` (100,000) records of `Webda/LoginAttempts`.
  An email is always counted in the same one, chosen by a keyed digest, and shares its limits with the other emails that
  fall there, whether they have an account or not. A failure is one conditional write, a success two, a refused attempt only
  a read. The default suits about 300,000 failed logins a day on different emails: with more, raise `slots`, or the
  emails that share a record start to delay each other.
  A record is removed a day or more after its last attempt. It holds no email and no address, only keyed digests.
- An address is an IPv4 address, or the /64 network of an IPv6 address. Behind a reverse proxy, set the `trustedProxies`
  of the `HttpServer`: otherwise all the clients share the address of the proxy, and its count.
- **With several instances**, map `Webda/LoginAttempts` to the store they share: the limits of an account are then the same
  whatever their number. In memory, which suits an application with one instance, each instance gives the attempts
  above, and a restart forgets them. The counts of one address or network **over all the accounts**, and the ones of the
  registrations, always stay in memory, so that a failure is one write: N instances allow N times more of them. We
  recommend [`@webda/fail2ban`](../Modules/fail2ban/README.md) with `banStorage: "store"`, which bans an address on all of
  them. Feed it with `Authentication.LoginFailed`, not with the 429 answers of `Auth.Email.Login`: those are also given
  to an address that did nothing, when others filled the count of the account.
- Synchronize the clocks of the instances (NTP): a delay started by one that is ahead lasts longer by the difference.
- **When the store of the counts does not answer, every login by email fails**: nothing is checked without being counted.
- A success from an address that was not known, or a successful `Auth.Password.Recover`, clears the count of the account.
- `Authentication.LoginFailed` is emitted with `throttled: true` for an attempt refused because of the failures of the
  same address. An attempt refused because of the failures of others emits nothing: its address did nothing.

`User.Password.Change` and `Auth.Password.Change` count the checks of the current password on the user
(`_passwordAttempts`, `_lastPasswordAttemptAt`), with `failedBeforeDelay`, `delay` and `lockout`. A model of yours that
holds a `Password` declares both attributes, as `User` does. The second factors have [their own count](#storage-and-security-model).
Recovery and verification tokens are signed: they cannot be guessed, and their attempts are not counted.

`Auth.Email.Register` refuses any email someone proved (`ACCOUNT_EXISTS`).

### Password hashes

Passwords are hashed with scrypt (`node:crypto`), in the thread pool of Node.js: a login does not block the other
requests. The defaults, `cost: 15` with `parallelization: 3`, are one of the settings the
[OWASP password storage recommendations](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
give as equivalent; the others are 17 with 1, 16 with 2, 14 with 5 and 13 with 10. A hash needs 2^`cost` KiB of memory:
32 MiB for 15, 128 MiB for 17, times `hashing.concurrency`.

`hashing.concurrency` hashes are computed at once and `hashing.queue` wait for their turn: with a hash of 200 ms, a full
queue of 32 is about 3 seconds. The capacity is shared between networks (an IPv4 address or an IPv6 /48), right passwords
included: their hashes are computed in turn, one network uses at most half of the `concurrency` and has at most
`hashing.perNetwork` hashes waiting, so a client that asks for many only delays its own network. When the queue is full,
the network with the most places loses one to a newcomer. Without a place, the operation answers `PASSWORD_BUSY` (503)
and the attempt is held against nobody. An attack from more than `hashing.queue` networks at once can still fill the
queue: known browsers and addresses then keep their place over unknown ones.

Behind a proxy that is not in `trustedProxies`, every client is on the network of the proxy: they share half of the
capacity.

The bcrypt hashes of the earlier versions are still verified. A hash made with another algorithm, `cost` or
`parallelization` is replaced at the next successful login; the sessions of the user stay valid. Until then, an account
with a bcrypt hash does not take exactly the same time to answer as an unknown email.

A version of the application that only knows bcrypt refuses the passwords hashed with scrypt. Set `hashing.algorithm` to
`"bcrypt"` while you may still go back to such a version, see the
[migration guide](../Migration/Migration.md#password-checks).

The hashing options are process-wide, like the [password policy](#password-policy).

A password has at most 1024 bytes in UTF-8: a longer one is refused when set (`400`, `PASSWORD_POLICY`) before the
policy reads it, and never matches at a login, for an account that exists or not. No hash is computed for it, so
megabytes sent as a password cost nothing. With `hashing.algorithm: "bcrypt"`, a new password has at most 72 bytes:
bcrypt ignores what follows.

## OAuth providers

`OAuthProvider` (exported by `@webda/auth`) is the base of the OAuth 2.0 / OpenID Connect providers;
[`@webda/google-auth`](../Modules/google-auth/README.md) provides `GoogleAuthentication` (provider name `google`). A
provider is a service of its own next to `Authentication`:

```jsonc
{
  "services": {
    "Authentication": { "type": "Webda/Authentication" },
    "google": {
      "type": "Webda/GoogleAuthentication",
      "client_id": "1234-web.apps.googleusercontent.com",
      // Not interpolated: "${GOOGLE_CLIENT_SECRET}" would be sent to Google as the secret. Commit it encrypted
      // (webda config encrypt) or load it from a configuration source, see Configuration Secrets
      "client_secret": "encrypt:pki:<client secret>",
      "url": "/auth/google", // default "/auth/<provider>"
      "redirect_uri": "https://api.example.com/auth/google/callback", // required outside a local development
      "redirects": {
        "success": "https://app.example.com/", // default "/"
        "failure": "https://app.example.com/login" // required, receives ?reason=CODE
      },
      "authorized_uris": ["https://app.example.com/"], // allowed ?redirect= targets, default []
      "scope": ["openid", "email", "profile"], // Google default
      "access_type": "online", // Google: "offline" also returns a refresh token
      "audiences": ["1234-ios.apps.googleusercontent.com"], // Google: extra client ids for Auth.Google.Token
      "hostedDomain": "example.com", // Google: only Workspace accounts of this domain
      "allowedEmailDomains": ["example.com"], // optional per-provider email policy
      "trustEmailVerification": true
    }
  }
}
```

`init()` refuses to start without `client_id`, `client_secret` (unless the provider is a public client),
`redirects.failure` or an `Authentication` service, and with a relative `authorized_uris` entry.

`redirect_uri` is the public address of the callback, as registered at the provider. Without it the provider logs a
warning at startup and only starts the logins requested on a loopback host (`localhost`, `127.0.0.1`, `[::1]`), with
the callback on that host; any other login gets a `503` page telling the user that the server is not configured
for this address and to contact its administrator, and the reason is logged. The callback is never built
from the `Host` header of a request, which the caller chooses.

**Browser flow**

The `__Secure-` prefix of the cookie below stops a page served over http, not another host of your domain served over https:
that host can plant a pending login of its own, and log an anonymous visitor in to its account. Do not give a host of the domain
of the API to somebody you do not trust.

1. `GET <url>?redirect=<target>` (and [`link=1`](#link-parameter) to add the identity to the logged user) creates a random `state` (256 bits), a PKCE code verifier (the S256 challenge goes to
   the provider) and an OpenID `nonce`, and keeps them with the target and the `redirect_uri` in a dedicated cookie
   `webda_oauth_<provider>`, `__Secure-webda_oauth_<provider>` when it is `Secure`: encrypted with the CryptoService, `HttpOnly`, `SameSite=Lax`, `Secure` when the request
   or the `redirect_uri` is https, valid 10 minutes, with `Path` set to the path of the `redirect_uri` (so it includes
   any deployment prefix, such as an API Gateway stage or a path-stripping proxy; the callback must be served by the
   same host as the login). Nothing is written in the session, so the flow works whatever the session cookie
   `sameSite` (including `strict`). `redirect` is optional; when present it must be an absolute http(s) url with the
   **same origin** as an `authorized_uris` entry and a path equal to or below that entry's path
   (`https://app.example.com/after` allows `/after` and `/after/x`, not `/afterwards`); a path containing an encoded
   slash or backslash (`%2f`, `%5c`) or longer than 1024 characters is refused. Anything else redirects to `redirects.failure?reason=REDIRECT_NOT_ALLOWED`
   without starting a login. `&prompt=login` asks the provider for a new login (`OAuthServer` sends it): Google shows its
   account chooser, it has no way to ask for the password. As for any login, another account gets its own session.
2. `GET <url>/callback?code=...&state=...` reads and clears that cookie (single use), compares the state in constant
   time, exchanges the code with the PKCE verifier and the `redirect_uri` of step 1 (an OpenID provider also checks
   the ID token `nonce`), and hands the identity to `Authentication.complete()`. It never answers an error: it
   redirects to the stored target (or `redirects.success`), with `mfa=required` added when the user must still pass
   MFA, or to `redirects.failure?reason=<CODE>`. Both routes answer `Cache-Control: no-store`.

| Reason                                            | Cause                                                                      |
| ------------------------------------------------- | -------------------------------------------------------------------------- |
| `REDIRECT_NOT_ALLOWED`                            | the login `redirect` does not match `authorized_uris`                      |
| `STATE_MISMATCH`                                  | no pending login cookie, or a wrong, missing, expired, tampered state      |
| `LOGIN_REQUIRED`                                  | `link` without a logged session                                            |
| `LINK_NOT_ALLOWED`                                | `link` in a request that comes from another site                           |
| `PROVIDER_ERROR`                                  | the provider answered with `error` or without code                         |
| `TOKEN_INVALID`                                   | the code exchange or the ID token verification (audience, nonce...) failed |
| `ACCOUNT_EXISTS`, `EMAIL_DOMAIN_NOT_ALLOWED`, ... | refused by `Authentication.complete()` (linking, email policy, ...)        |
| `OAUTH_ERROR`                                     | unexpected failure (logged as a reason code, no detail in the url)         |

<a id="link-parameter"></a>**Linking**: a login never adds an identity to the account of the session, it **replaces the session**. To add
the identity to the logged user, the client asks for it: `GET <url>?link=1` (or `true`), or `"link": true` in the body of
the token operation. The user must have logged in recently (`reauthMaxAge`), an identity of another user is refused with
`IDENT_LINKED_ELSEWHERE`, and a request that the browser marks as coming from another site (`Sec-Fetch-Site: cross-site`)
is refused: link from a page of the same site as the API. When the browser does not send this header, the `Origin` or the
`Referer` must be the API or one of the `authorized_uris`; without any of them, only the token operation links, since a browser
adds an `Origin` to a JSON request. For a user with a second factor that the session has not
verified, the answer is the one of a login (`mfa=required`), and the identity is linked once that factor is verified. The
callback must receive the session cookie: with `sameSite: "strict"` the browser flow cannot link (`STATE_MISMATCH`), use
the token operation. The owner is told of each new identity, see [Mail templates](#mail-templates).

**Token operation**: `Auth.<Provider>.Token` (`POST auth/<provider>/token`) is for clients that obtained a token from
the provider themselves (mobile, desktop, Google One Tap). The body is JSON, `{ "token": "..." }` or the v3 form
`{ "tokens": { "id_token": "...", "access_token": "...", ... } }` (only `id_token`, `access_token`, `refresh_token`,
`expiry_date`, `token_type` and `scope`, as strings or numbers of at most 4096 characters, are kept); any other `Content-Type` is refused with
`UNSUPPORTED_MEDIA_TYPE` (415), so a cross-site form or `text/plain` POST cannot use a victim's cookies. It returns
the login result like `Auth.Email.Login`; an unverifiable token is `TOKEN_INVALID`. Without `"link": true`, it replaces
the session of a logged user.
`Auth.Google.Token` only accepts **Google ID tokens** (`token`, or `tokens.id_token`) whose audience is `client_id`
or one of `audiences` (never access tokens, whose audience cannot be checked).

**Provider tokens** are stored on the ident as `ident.tokens`, an `EncryptedField` (see below): only a ciphertext is
written, read them with `await ident.tokens.get()`. When they cannot be encrypted, as during an outage of the
Registry, the login succeeds without storing them: a warning is logged, the ident keeps the tokens it had, if any, and
the next login stores the new ones. They are not part of the `Authentication.Login` /
`Authentication.Register` events; a provider publishes them with its own event.

**Google identities**: the ident is `<sub>:google`; the email is verified only when the ID token claim
`email_verified` is `true` **and** Google manages the address: it ends with `@gmail.com`, or its domain is the `hd` claim
(Google Workspace). A Google account opened with any other address proved it once, and the address may have another owner
since: it never claims the email ident nor opens an existing account (`ACCOUNT_EXISTS`: log in, then
[link](#link-parameter)). The profile keeps `name`, `picture`, `locale`, `hd`. With `hostedDomain`, an ID token
without that `hd` claim is refused with `EMAIL_DOMAIN_NOT_ALLOWED`. ID tokens are verified by one `OAuth2Client` per
service, so Google's certificates are fetched once and cached; a token for another audience or issuer is refused without
any request, a request to Google has 3 seconds to answer (three attempts at most), and a failure to get the certificates
is remembered for 10 seconds. After a successful login the service emits
`GoogleAuth.Tokens` with `{ tokens, context }`: the credentials of the code exchange, or the `tokens` (`{ id_token }`
for a bare token) sent to `Auth.Google.Token`, where only the ID token is verified.

```typescript
import { useService } from "@webda/core";

useService("google").on("GoogleAuth.Tokens", async ({ tokens, context }) => {
  // tokens.access_token, tokens.refresh_token (access_type "offline")
});
```

**Writing a provider**: extend `OAuthProvider` and implement `providerName`,
`getAuthorizationUrl({ state, redirectUri, scope, codeChallenge, codeChallengeMethod, nonce, prompt })` (`prompt` is
`"login"` when a new login is asked: pass it to the provider),
`handleCallback({ code, redirectUri, codeVerifier, nonce })` (an OpenID provider must check the ID token `nonce`) and
`handleToken({ token, tokens })`, both returning a `ResolvedIdentity`. The base class forces `identity.provider` to
`providerName` (a provider cannot assert another provider's identity) and defaults `amr` to `["oauth"]`; override
`requiresClientSecret()` for public clients and `onAuthenticated()` to react to a login. Errors that are not
`HttpError`s become `TOKEN_INVALID` for the operation and `OAUTH_ERROR` for the callback; log errors with
`safeErrorReason(err)`, never their message (libraries put tokens in them).

### Encrypted fields

`EncryptedField<T>` (`@webda/core`, behavior `Webda/Encrypted`) stores a value encrypted at rest with the
CryptoService: `await field.set(value)`, `await field.get()`, `field.clear()`, `field.isSet()`. Only `__ciphertext`
is stored ([critical](../Concepts/Models/Models.md#critical-attributes): never in an API output, nor in the JSON form of the model): the JSON value encrypted with AES-256-GCM under a key derived from
the current symmetric key, so tampering is detected, and bound to the model, the key of the record and the
attribute: a ciphertext copied into another record or attribute does not decrypt. Values encrypted before a key rotation still decrypt
while the old key is in the CryptoService registry; a value read with an old key is encrypted again with the current
one (and replaced in the store, when the field is an attribute of a stored model that still holds the value read; a
value of a previous version or bound to a former name of the model stays as it is),
and `webda crypto reencrypt` does it for the
values nobody reads, see [key rotation](../Concepts/Services/CryptoService.md#rotation). Declare it like any behavior: `secret: EncryptedField<MyType>;`.
**Every instance must share the CryptoService keys** (the `Registry` store): an instance without the key cannot
decrypt. When the Registry is in the same database as the encrypted data, read the keys from a secret file with
the CryptoService `keysFile` parameter, so a database dump does not contain them (see
[CryptoService](../Concepts/Services/CryptoService.md#keys-file)).

## Client certificates

`CertificateProvider` (`Webda/CertificateProvider`, provider `certificate`) authenticates requests presenting a
verified TLS client certificate, terminated by the `HttpServer` or by a trusted reverse proxy: each request gets a
stateless session with `amr: ["mtls"]` by default. With `mode: "factor"`, it adds `mtls` only to an existing session
for the certificate's linked user, for that request. See [Client certificates (mTLS)](./ClientCertificate.md).

## Tokens

- **Access token**: a JWT (audience `webda-access`) valid `accessTtl` seconds (default 900). Send it as
  `Authorization: Bearer <token>`; the scheme is case-insensitive. An invalid Bearer token means anonymous: there is no
  fallback to the session cookie.
- **Refresh token**: opaque, valid `refreshTtl` seconds (default 2592000, 30 days), stored as a SHA-256 hash. Each
  `Auth.Refresh` rotates it. Presenting an already used token revokes the whole token family (reuse detection), with
  one grace: within `refreshGrace` seconds of the rotation (default 86400), while the token it was exchanged for was
  never used, the replay is rotated once more and that unused replacement is retired. A client that lost the answer
  of its refresh (laptop asleep, connection dropped) keeps its session this way; a retired token presented later (two
  holders) revokes the family. `refreshGrace: 0` restores strict detection. Before the grace, within
  `refreshReuseInterval` seconds of the rotation (default 10), the rotated token gets another valid token of the
  family and nothing is retired or revoked: refreshes racing with the same token, such as several instances of a
  client sharing stored credentials, all keep a working session. `refreshReuseInterval: 0` makes a race a reuse. `TokenService.issue()` refuses a session
  whose MFA is pending, and the MFA state is persisted with the refresh token.
- `Auth.Logout` revokes the family; access tokens already issued remain valid until they expire.

### Sessions and password changes

A login stamps `session.authAt` (and the access token carries it as the `authAt` claim). When the session manager loads
a cookie session or a Bearer token carrying `authAt`, it reads the user (one read per request, through the user
resolver registered by `Authentication`) and treats the session as **anonymous** when `user.password.changedAt` is
later than `authAt`. A failing read also yields an anonymous session, for that request only. So:

- `Auth.Password.Recover` revokes every refresh token of the user and ends all of its cookie sessions and access tokens
  (`Authentication.SessionsRevoked` is emitted).
- `Auth.Password.Change` does the same for every other session; the calling cookie session is re-stamped and stays
  logged in. A Bearer caller must log in again (its refresh token is revoked too).

<a id="deleted-users"></a>**The access of a user ends with its object.** Deleting a user (`user.delete()`, `ref.delete()`, the REST or GraphQL
deletion) deletes its idents, revokes its refresh tokens and ends its sessions. Whatever is left (a user deleted by a query,
directly in the database, or by a process without the `Authentication` service) gives no access either: a cookie session,
an access token, a refresh token or a client certificate is refused when its user existed and is gone. So are an OAuth code
or a device code not exchanged yet, an asynchronous action, a workflow running as that user and a Hawk `ApiKey` it owns. A session records
at the login that its user has an object (`session.hadUser`), so an application that logs in users without an object
(`session.login()` in custom code) is not concerned. `deleteMany` emits no event: delete the idents too, or their
providers and addresses cannot register again. A user store that cannot be read is not a deleted user: a refresh fails
and can be tried again with the same token.

A user with [end-to-end encryption keys](../Concepts/Models/SealedFields.md) and a password escrow must send the
escrow of the new password as `escrow` (built by `KeyVault.createPasswordEscrow` of `@webda/sealed-client`): the
change is refused with 412 without it, and the escrow is stored with the new password hash in the same write. A user
whose keys have no password escrow may send one to create it; `escrow` without keys is a 400. When another request
changes the keys at the same moment, a revoked device or a new keyring for example, the change is refused with 409 and
nothing is written.

`session.login()` stamps `authAt`, so a session logged by custom code is checked too. A session whose login time is unknown
(created before this check existed) is checked from its next response (`firstSeenAt`), and is not a recent login.

**Only a login or the current password renews `authAt`.** A refresh token and an OAuth code carry the time of the login
they come from, a second factor changes `mfaAt` only, and a client certificate, a workflow or the configured user of an
MCP server have none. What needs a recent login (`reauthMaxAge`: linking an identity, enrolling a second factor, managing
the encryption keys) therefore asks a mobile or single page client to log in again after a while, refreshed or not.
Refresh tokens issued before the upgrade have no login time: they still refresh, and count as an old login. Code that
rebuilds a session from a stored credential sets `session.authAt` to the time of the real login after `session.login()`, or deletes it. An OAuth client asks for a new login with `prompt=login` or `max_age`, see [the authorization request](../Modules/oauth/README.md#authorization-request).

### Lifetime and end of a cookie session

A cookie session expires on the server: 7 days after its last use (`cookie.maxAge` of the session manager) and at
most 30 days after the login (`maxLifetime`). It ends before that, on every instance, when:

- the user logs out (`Auth.Logout`), or logs in again or verifies a second factor in the same browser: the session
  continues under a new identifier and the previous cookie is refused;
- the user logs out everywhere (`Auth.LogoutAll`), changes or recovers the password, or confirms a second factor:
  every other session of the user ends. The session that confirmed the factor, or changed the password with
  `Auth.Password.Change`, goes on; after the `User.Password.Change` action of the model, the caller logs in again too.

A logout that cannot be recorded clears the cookie of the browser but answers a 5xx error: the caller knows that the
session may still be valid on the server, and can try again with `Auth.LogoutAll` after a new login.

See [Cookies](./CookieConfiguration.md) for the parameters, what a check costs and how it behaves across instances.

## Multi-Factor Authentication (MFA / TOTP)

`@webda/auth` provides second-factor authentication built on top of RFC 6238 Time-based One-Time Passwords (TOTP),
one-time codes sent by SMS (see [SMS second factor](#sms-second-factor)) and single-use recovery codes, with an
extensible `SecondFactorService` base class for other factors (e.g. WebAuthn).

The factors and recovery codes live in the `Webda/MFA` behavior of `@webda/core`. Each attribute has its own
operations, secrets and recovery codes. `purpose: "login"` selects the User attribute used for login. The inherited `User.mfa` attribute has that purpose
by default. Other attributes on the same User, or on other models, provide independent verification.
An attribute can enable several methods (e.g. `totp` and `sms`); its verification accepts any enabled method unless
restricted by the `method` input.

### Configuration

Add `Webda/TotpService` and expose the User model through a `Webda/DomainService` (or a transport that includes it).
Configure each attribute under `models.<Model>.behaviors.<attribute>`, independently of the factor provider:

```jsonc
{
  "models": {
    "Webda/User": {
      "behaviors": {
        "mfa": { "purpose": "login", "methods": ["totp"], "reauthMaxAge": 300, "recoveryCodes": 10 }
        // Declare paymentMfa: MFA on your User subclass before configuring it.
        // "paymentMfa": { "purpose": "step-up", "methods": ["totp"], "verificationMaxAge": 60, "recoveryCodes": 0 }
      }
    }
  },
  "services": {
    "Authentication": { "type": "Webda/Authentication" },
    "DomainService": { "type": "Webda/DomainService", "models": ["Webda/User"] },
    "totp": {
      "type": "Webda/TotpService",
      "issuer": "MyApplication", // name shown in authenticator apps (default: package name or "Webda")
      "algorithm": "sha1", // "sha1" | "sha256" | "sha512" (default "sha1")
      "digits": 6, // 6 | 8 (default 6)
      "period": 30, // time step in seconds (default 30)
      "window": 1, // accepted drift window in time steps (default 1)
      "recoveryCodes": 10, // provider default; the behavior attribute can override it
      "throttle": {
        "failedBeforeDelay": 5, // failed verifications before a delay (the strictest enabled method applies)
        "delay": 1000, // first delay in ms, doubled by each further failure
        "lockout": 900000 // longest delay in ms (15 min)
      }
    }
  }
}
```

### Storage and Security Model

- **Secret encryption at rest**: The Base32 TOTP secret is stored inside `user.mfa.totp`, an `EncryptedField<TotpSecret>`
  (`Webda/Encrypted`), encrypted using `CryptoService` symmetric encryption. The plaintext secret is never serialized in
  JSON outputs or API responses.
- **Single-use step enforcement**: `totpLastStep` records the accepted time step. Replaying an identical or earlier time-step
  code is rejected immediately to prevent replay attacks.
- **Recovery codes**: Generated in human-friendly `xxxx-xxxx-xxxx-xxxx` format, 80 random bits each. Plaintext codes are
  displayed to the user only once upon enrollment confirmation (or regeneration). Each is stored in
  `user.mfa.__recoveryCodes` as a digest with a salt of its own (`$rc1$<salt>$<HMAC-SHA256>`): whoever reads the stored
  values cannot find a code by trying them all. Verification uses constant-time comparison (`crypto.timingSafeEqual`)
  and deletes the code immediately upon use. The codes issued by an earlier version (`xxxxx-xxxxx`, 40 bits, stored as
  a plain SHA-256) are still accepted, so nobody is locked out, but they stay as weak as they were for whoever reads
  the stored values: they are replaced when the user generates new codes (`mfa.recoveryCodes`).
- **A code is used once**: of several requests sending the same code at the same moment, one succeeds and the others are
  refused like for a wrong code. Enrolling, or asking for a new code, while another request changes the factors answers 409.
- **Recovery codes cover every factor**: they are issued with the first enabled factor. Confirming another factor keeps
  them and answers `recoveryCodes: []`; disabling the last factor drops them.
- **Brute-force protection**: Failed attempts are atomically counted in `_mfaAttempts` and `_lastMfaAttemptAt` on the
  model holding the behavior (`countAttempt`). Every operation that checks a code shares this counter: verify, recover,
  confirm, disable and recovery-codes, whatever the method. Past the strictest `failedBeforeDelay` of the
  enabled methods, a delay is asked between two attempts, whatever the method (`THROTTLED`, 429): it starts at `delay` and
  doubles up to `lockout`. A successful check clears the counter.
- **A verified session has its own counter**: the attempts of a session that already verified a second factor are counted
  in `_mfaVerifiedAttempts` and `_lastMfaVerifiedAttemptAt`. Someone who only has the password cannot lock the owner out
  of the sessions he already verified; a new login of the owner still shares the first counter.

### Authentication Flow

1. **Enrollment**:
   - `POST users/{uuid}/mfa.enroll` with `{ method: "totp" }` requires an active logged-in session (`REAUTHENTICATION_REQUIRED` if the login is older than `reauthMaxAge`).
   - Returns `{ secret, uri }` where `uri` is a standard `otpauth://totp/...` URI ready for QR code rendering.
2. **Confirmation**:
   - `POST users/{uuid}/mfa.confirm` with `{ method: "totp", code: "123456" }`.
   - On success, marks TOTP enabled, issues recovery codes (first factor only), revokes every refresh token family of the user, and upgrades the current session to `mfa: "verified"`.
   - Returns `{ recoveryCodes: ["...", ...], accessToken, refreshToken, expiresIn }`: the tokens replace the caller's revoked ones.
3. **Login Gate**:
   - When MFA is enabled, primary logins (e.g. `Auth.Email.Login`, `Auth.<Provider>.Token`, OAuth callbacks) answer:
     `{ status: "mfa_required", methods: ["totp"] }`
   - The session enters a pending state (`session.mfa = "pending"`). No access or refresh tokens are issued.
4. **Verification**:
   - `POST users/{uuid}/mfa.verify` with `{ code: "123456" }`.
   - On success, marks `session.mfa = "verified"`, stamps `session.mfaAt`, appends `"totp"` to `session.amr` (`["pwd", "totp"]`), issues access/refresh tokens, and returns `{ status: "ok", accessToken, refreshToken, ... }`.
   - On an already logged session it is a step-up, see [MFA freshness / step-up](#mfa-freshness--step-up).
5. **Recovery**:
   - If the user lost their authenticator, `POST users/{uuid}/mfa.recover` with `{ code: "xxxxx-xxxxx" }`.
   - Consumes the recovery code, sets `session.amr = ["pwd", "recovery"]`, issues tokens, and completes login.
6. **Disabling & Regeneration**:
   - `POST users/{uuid}/mfa.disable` with `{ method: "totp", code: "..." }` disables TOTP (requires valid code or recovery code).
   - `POST users/{uuid}/mfa.recoveryCodes` with `{ code: "..." }` regenerates a fresh set of recovery codes.

### SMS second factor

`Webda/SmsMfaService` sends one-time codes by SMS (`method: "sms"`). It only implements the factor hooks: throttling,
lock-out, recovery codes, session upgrade and events are the shared `MFA` behavior and `Authentication` logic described
above. Messages go through a pluggable `SmsSender` service (`send(to, message)`, interface exported by `@webda/core`):

- `Webda/DebugSmsSender` (`@webda/core`) keeps the last 100 messages in memory (`sent`) and logs them: tests and local
  development. It refuses to start with `NODE_ENV=production` (so does `Webda/DebugMailer`): the codes would reach the
  logs and nobody. A deployment that must send nothing sets its parameter `allowProduction`.
- `Webda/SnsSmsSender` (`@webda/aws`) publishes transactional SMS with Amazon SNS, see [SnsSmsSender](../Modules/aws/SnsSmsSender.md).
- Other providers only need a service implementing `SmsSender`.

```jsonc
{
  "services": {
    "SmsSender": { "type": "Webda/SnsSmsSender", "region": "us-east-1" }, // or "Webda/DebugSmsSender"
    "sms": {
      "type": "Webda/SmsMfaService",
      "sender": "SmsSender", // name of the SmsSender service (default "SmsSender")
      "digits": 6, // code length, 4 to 10 (default 6)
      "ttl": "5m", // code lifetime (default "5m")
      "resendDelay": "60s", // minimum delay between two codes of a factor (default "60s")
      "message": "{code} is your {app} verification code", // template (default)
      "app": "MyApplication", // {app} value (default: package name or "Webda")
      "throttle": { "failedBeforeDelay": 5, "lockout": 900000 }
    }
  }
}
```

Flow, with the operations of the attribute (`User.Mfa.*` for login):

1. **Enroll**: `User.Mfa.Enroll` with `{ method: "sms", input: { phone: "+1 555 010 0089" } }`. The phone is normalised to
   E.164 (separators removed, the `+` country code is required, otherwise `INVALID_PHONE`), stored pending, and a first
   code is sent. Answers `{ phone: "+1********89", expiresIn: 300 }`. Enrolling again before confirming replaces the phone.
2. **Confirm**: `User.Mfa.Confirm` with `{ method: "sms", code }`. This is the phone verification: on success the factor
   is enabled and, when the owner model declares a `phoneVerifiedAt` attribute, it is set (no core schema change).
3. **Login**: the primary login answers `{ status: "mfa_required", methods: ["sms"] }`. The pending session calls
   `User.Mfa.Challenge` with `{ method: "sms" }` to receive a code, then `User.Mfa.Verify` with `{ method: "sms", code }`.
   A pending session can only challenge a confirmed factor. A logged session can challenge too (step-up, disable,
   recovery codes regeneration, resending a code during enrollment).

Every new code replaces the previous one. `Challenge` (and a new `Enroll`) before `resendDelay` answers `THROTTLED`
(429) without sending anything. The code is sent once the factor is written: of the requests received together, one
sends an SMS and the others answer `409` without sending. A failing sender error is returned to the caller, and the
former code and its date are written back: the next request is not delayed.

Security notes:

- SMS is a weak factor (SIM swap, SS7 interception, phishing relays): do not recommend it as the only second factor,
  offer TOTP alongside it (`methods: ["totp", "sms"]`) and keep recovery codes.
- The phone is never output: it is stored in the encrypted factor data (`EncryptedField`, `CryptoService`) and answered
  masked. Logs of `DebugSmsSender` contain the phone and the code: it does not start in production unless
  `allowProduction` is set.
- Codes come from `crypto.randomInt`. Only an HMAC of the code, with a key of the `CryptoService`, is stored inside the
  encrypted factor data: it covers the user, the phone and the challenge. Codes are compared in constant time, expire
  after `ttl` and are single use (cleared on success).
- Wrong codes count in the same `_mfaAttempts` as TOTP; `resendDelay` limits the SMS sent per factor.

### Extending SecondFactorService

Custom MFA factors (WebAuthn, email codes...) can be implemented by extending `SecondFactorService<P>`. The service is
the `SecondFactorProvider` of its method, registered on resolve: the `MFA` behavior of every model uses it. The owner is
a user or any object holding the behavior.

```typescript fragment
export class EmailCodeService extends SecondFactorService<EmailCodeParameters> {
  readonly method = "email";

  async startEnrollment(mfa: MFA, owner: any, input?: any): Promise<any> {
    // Store the factor data in mfa.getFactor("email").data; the caller saves the owner.
    // Give the sending of the first code to mfa.sendOnceWritten(send, undo): it runs once the owner is saved
  }

  // Optional: methods delivering codes implement challenge, exposed as <Model>.<Attribute>.Challenge
  async challenge(mfa: MFA, owner: any): Promise<any> {
    // Store a new code and call mfa.sendOnceWritten(send, undo); the caller saves the owner, then sends
  }

  async check(mfa: MFA, code: string): Promise<boolean> {
    // Validate the code
  }
}
```

A provider never sends a code itself: requests received together would each send one, whatever delay the provider
checks, since each of them read the factor before any wrote it. `mfa.sendOnceWritten(send, undo)` sends once the owner
is saved, which succeeds for one of them only; `undo` restores the factor data when `send` fails, and is saved too.

The `MFA` behavior handles throttling, recovery codes, saving the owner and public actions. Factor services register
providers by `method`; they do not register `Auth.*` operations. The Authentication service applies reauthentication,
event emission, session upgrade and token revocation to its configured login attribute. Recovery codes belong to
one attribute and can be regenerated with any of that attribute's enabled factors.

### Pending MFA sessions

When the user has MFA enabled, a login is only complete when the provider's `amr` contains a primary factor (`pwd` or
`oauth`, exported as `PRIMARY_FACTORS`) **and** one of the user's enabled MFA methods (for example `totp`). Any other
`amr` leaves the session pending and answers `{ status: "mfa_required", methods }`.

A session whose MFA is pending is not logged in: `ctx.getCurrentUserId()` and `ctx.getCurrentUser()` return
`undefined`, so permission checks (`canAct`) treat it as anonymous. An operation `permission`, the `readPermission` of the
audit, the conditions of the feature flags and those of IAM see an empty session. Code that needs the pending user reads
`ctx.getSession().userId`.

`TokenService` parameters: `accessTtl`, `refreshTtl`.

### MFA on other models

Any model can hold the behavior to protect itself, e.g. a vault whose sensitive operations need a second factor. It
declares the behavior and the attempts counters:

```typescript
import { UuidModel } from "@webda/models";
import { MFA } from "@webda/core";

export class Vault extends UuidModel {
  mfa: MFA;
  _mfaAttempts: number = 0;
  _lastMfaAttemptAt?: number;
}
```

The domain service exposes the behavior actions of every such model, allowed by its `canAct(context, "mfa.<action>")`:

| Operation                 | REST                                   | Input             | Output                                           |
| ------------------------- | -------------------------------------- | ----------------- | ------------------------------------------------ |
| `Vault.Mfa.Enroll`        | `POST vaults/{uuid}/mfa.enroll`        | `method`          | the factor enrollment data (TOTP: `secret, uri`) |
| `Vault.Mfa.Challenge`     | `POST vaults/{uuid}/mfa.challenge`     | `method`          | the challenge data (SMS: `phone, expiresIn`)     |
| `Vault.Mfa.Confirm`       | `POST vaults/{uuid}/mfa.confirm`       | `method`, `code`  | `{ recoveryCodes }` (first factor only)          |
| `Vault.Mfa.Verify`        | `POST vaults/{uuid}/mfa.verify`        | `code`, `method?` | `{ method, proof, expiresIn }`                   |
| `Vault.Mfa.Disable`       | `POST vaults/{uuid}/mfa.disable`       | `method`, `code`  | -                                                |
| `Vault.Mfa.RecoveryCodes` | `POST vaults/{uuid}/mfa.recoveryCodes` | `code`            | `{ recoveryCodes }`                              |

`Verify` checks the code against the given method, or every enabled method then the recovery codes (`method:
"recovery"` for a recovery code only). It answers a step-up proof signed by `CryptoService`, valid 5 minutes, bound to
the object and to the caller. The operation that needs the second factor checks it:

```typescript fragment
const method = await verifyMfaProof(input.proof, vault, "mfa"); // the method that verified, undefined when not valid
if (!method) throw new WebdaError.Forbidden("Second factor required");
```

The attribute argument is required: a proof for `mfa` cannot authorize an operation requiring `paymentMfa`.
A fourth argument requires a more recent proof (`verifyMfaProof(proof, vault, "mfa", 60)`, in seconds).

### Multiple MFA attributes and session status

For a User with `mfa: MFA` and `paymentMfa: MFA`, the operations are `User.Mfa.*` and `User.PaymentMfa.*`.
Policies can restrict allowed `methods`, override `recoveryCodes` (0 disables them), set the proof lifetime with
`verificationMaxAge` (seconds), and set login enrollment `reauthMaxAge` (seconds; 0 disables the limit).

Both attributes can use `method: "totp"` with separate secrets and recovery codes. Only the attribute configured with
`purpose: "login"` completes a pending login. More than one login attribute is a configuration error. Pending sessions can access only their own login attribute;
all other behavior actions retain the model's normal read and action permission checks.

Successful `Confirm`, `Verify` and `Recover` actions record their server-derived operation name in the session:

```typescript fragment
session.mfaVerifications = {
  "User.Mfa.Verify": { method: "totp", verifiedAt: 1720000000000, owner: "Webda/User/user-123" },
  "User.PaymentMfa.Verify": { method: "totp", verifiedAt: 1720000005000, owner: "Webda/User/user-123" }
};
```

Sensitive operations must check their required operation entry, owner and age (`verifiedAt` is milliseconds).
Each entry records the latest owner verified through that operation; it never authorizes a different object.
A failed verification does not create or refresh an entry. Disabling a factor clears this attribute's entries for
that owner. Login and logout clear previous verification entries. Cookies and issued access/refresh tokens preserve
entries, and token refresh preserves their original timestamps. A bearer request's session changes alone do not
replace its token: use the returned scoped proof for object step-up, or issue a new token from the updated session
(the login attribute does it, see [MFA freshness / step-up](#mfa-freshness--step-up)).

For example, a recent payment verification can be required with:

```typescript fragment
const verified = ctx.getSession().mfaVerifications?.["User.PaymentMfa.Verify"];
if (!verified || verified.owner !== `Webda/User/${user.getUUID()}` || Date.now() - verified.verifiedAt > 60000) {
  throw new WebdaError.Forbidden("Recent payment MFA required");
}
```

### MFA freshness / step-up

The session records when its second factor was verified: `session.mfaAt` (ms), carried by cookies, by the `mfaAt`
access token claim and by the refresh token. It is a proof time, not a token time: `Auth.Refresh` never advances it, so
a session verified once stays "verified" for the refresh family lifetime but grows older. It is stamped when:

- a pending login completes with the login attribute `Verify` or `Recover`;
- a provider login already carries one of the user's MFA methods in its `amr`;
- the login attribute `Confirm` enables a factor;
- a logged session verifies the login attribute again (step-up).

`session.mfaAge()` answers the milliseconds since that verification, `Infinity` when it never was (sessions and tokens
issued before `mfaAt` existed are therefore never fresh).

A sensitive operation requires a recent second factor with `maxMfaAge` (a `Duration`: seconds or `"10m"`), on
`@Operation` as on model and behavior `@Action` (use a string or number literal: the compiler reads it):

```ts fragment
@Operation({ id: "Account.Delete", maxMfaAge: "10m", rest: { method: "delete", path: "account" } })
async deleteAccount() {}
```

It is checked after the `permission` query, before the operation authorizers, for every transport (REST, GraphQL, gRPC,
MCP) and by `canCallOperation()` listings, which answer `false` when refused:

| Session                                | Refusal                                                 |
| -------------------------------------- | ------------------------------------------------------- |
| anonymous, or second factor pending    | `UNAUTHORIZED` (401)                                    |
| logged, no second factor (`mfa: none`) | `MFA_REQUIRED` (403): `maxMfaAge` makes MFA mandatory   |
| verified more than `maxMfaAge` ago     | `MFA_STEP_UP_REQUIRED` (401), `details: { maxAge }` (s) |

On `MFA_STEP_UP_REQUIRED` the client prompts for a code, calls `User.Mfa.Verify` (or `User.Mfa.Recover`) on its logged
session, then retries. The step-up keeps the login (`authAt`, ident, refresh family), stamps `mfaAt`, emits
`Authentication.MfaVerified` with `stepUp: true` and answers `{ status: "ok", stepUp: true, user, method, proof }`:

- a Bearer session also receives new `accessToken` / `refreshToken` in its **same refresh family**, carrying the new
  `mfaAt`; the previous tokens keep the old one;
- a cookie session is saved with the request, no token is issued;
- a delegated OAuth token (issued to a client) is not re-issued: it keeps its client restrictions.

`maxMfaAge` reads the session only (no I/O). Since WebdaQL has `NOW()`, a permission query can express the same
freshness (`permission: "mfa = 'verified' AND mfaAt > NOW('-10m')"`), but it refuses with a plain 403: `maxMfaAge`
gives clients the dedicated `MFA_STEP_UP_REQUIRED` answer and the `maxAge` to request.

## Linking policy

`linking` decides what happens when a login (without [`link`](#link-parameter)) presents an email that an existing account owns. Only
a **verified** email ident counts as an owner, under every policy; an account that holds the address unverified is
neither linked nor changed, the login gets a separate account (see [Proven addresses](#proven-addresses)).

| Policy     | Provider asserts the email as verified (and trusted) | Provider does not assert verification                   |
| ---------- | ---------------------------------------------------- | ------------------------------------------------------- |
| `never`    | `ACCOUNT_EXISTS` (log in, then link)                 | `ACCOUNT_EXISTS`                                        |
| `verified` | linked to the owning account                         | `ACCOUNT_EXISTS`                                        |
| `always`   | linked                                               | linked (accepted risk: the provider is trusted blindly) |

Other rules:

- A logged-in user who links an ident that belongs to another user gets `IDENT_LINKED_ELSEWHERE`.
- When the account has a second factor, the identity is linked once the login has verified it: until then the ident is
  stored without owner. The owner is told by mail.
- If the provider hands a user (`identity.user`) that differs from the ident's owner: `ACCOUNT_EXISTS`.
- An existing ident with no owner is adopted by the resolved, current or newly registered user.
- The additional `email` ident is only created when the provider asserts (trusted) verification and no other account has
  the address. A later login through the same identity verifies the address of its own account if it is not yet.
- `User.email` of a user registered by a provider is only set when the provider asserts (trusted) verification and no
  other account has the address.
- With `registration: false` a new user is refused with `REGISTRATION_DISABLED`.

## Events

Listen on the `Authentication` service. All payloads include `context`.

| Event                            | Payload                                                                                                                                                                                  |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Authentication.Register`        | `user`, `data`, `identId`, `identity`                                                                                                                                                    |
| `Authentication.Login`           | `userId`, `user`, `identId`, `ident`, `provider`, `identity`                                                                                                                             |
| `Authentication.LoginFailed`     | `user` (undefined for an unknown email, or when refused before looking for it), `throttled` (true when refused without checking the password, see [Login throttling](#login-throttling)) |
| `Authentication.Logout`          | `everywhere` (true for `Auth.LogoutAll`)                                                                                                                                                 |
| `Authentication.GetMe`           | `user`                                                                                                                                                                                   |
| `Authentication.PasswordCreate`  | `user`, `password` (`user.password.fingerprint()`: it changes with the password and is not its hash)                                                                                     |
| `Authentication.PasswordUpdate`  | `user`, `password` (`user.password.fingerprint()`: it changes with the password and is not its hash)                                                                                     |
| `Authentication.Linked`          | `user`, `ident`                                                                                                                                                                          |
| `Authentication.Unlinked`        | `user`, `ident` (projection: `uuid`, `provider`, `providerUid`, `email`, `verifiedAt`, `lastUsedAt`, `userId`; no provider tokens nor profile)                                           |
| `Authentication.SessionsRevoked` | `user`, `userId`, `reason` (`"recovery"`, `"verification"`: first proof of the address, `"abandon"`): everything `userId` authenticated before now must end                              |
| `Authentication.AccountReset`    | `user`, `userId`, `unlinked`, `mfaRemoved`, `keysArchived`: first proof of the address of an account that had proven nothing, see [Reset account](#reset-account)                        |
| `Authentication.MfaEnabled`      | `user`, `userId`, `method`                                                                                                                                                               |
| `Authentication.MfaDisabled`     | `user`, `userId`, `method`                                                                                                                                                               |
| `Authentication.MfaVerified`     | `user`, `userId`, `method`, `stepUp` (true when a logged session verified again)                                                                                                         |
| `Authentication.MfaFailed`       | `user`, `userId`, `method`                                                                                                                                                               |

The `identity` of `Authentication.Register` and `Authentication.Login` never carries the provider `tokens` (see
[OAuth providers](#oauth-providers)). `Authentication.Register` is emitted before the new user is saved: it can still
change it. `Authentication.LoginFailed`
carries `{ context, user, throttled }` only (`user` is undefined for an unknown email).

`Authentication.SessionsRevoked` is emitted after the refresh and access tokens of the user are revoked and the
password stamp that ends the cookie sessions is written. A session store that keeps its own state listens to it to
end the sessions of `userId` created before the event.

## Errors

| Code                        | HTTP | Meaning                                                                                                                                                                             |
| --------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACCOUNT_EXISTS`            | 409  | An account owns this email, log in to link                                                                                                                                          |
| `ACCOUNT_UNVERIFIED`        | 409  | An account that never verified this email exists, recover its password                                                                                                              |
| `REAUTHENTICATION_REQUIRED` | 401  | The login of the session is too old to add an identity or an address, enroll a second factor, use the encryption keys or abandon the account: log in again, a refresh is not enough |
| `IDENT_LINKED_ELSEWHERE`    | 409  | The ident belongs to another user                                                                                                                                                   |
| `IDENT_CONFLICT`            | 409  | A v3 ident upgrades onto a key another user holds                                                                                                                                   |
| `LAST_LOGIN_METHOD`         | 409  | The last login method cannot be removed                                                                                                                                             |
| `INVALID_CREDENTIALS`       | 403  | Wrong email or password                                                                                                                                                             |
| `REGISTRATION_DISABLED`     | 403  | Automatic registration is off                                                                                                                                                       |
| `EMAIL_DOMAIN_NOT_ALLOWED`  | 403  | The provider policy refuses this email (domain, or not verified)                                                                                                                    |
| `TOKEN_INVALID`             | 403  | Malformed, wrong purpose, revoked or reused token                                                                                                                                   |
| `TOKEN_EXPIRED`             | 410  | Expired emailed token                                                                                                                                                               |
| `THROTTLED`                 | 429  | Too many attempts, or a mail was sent too recently                                                                                                                                  |
| `PASSWORD_BUSY`             | 503  | Too many password hashes are waiting, retry later                                                                                                                                   |
| `INVALID_MFA_CODE`          | 401  | Invalid, replayed, or unrecognised MFA verification or recovery code                                                                                                                |
| `MFA_NOT_ENABLED`           | 400  | MFA (or specific method) is not enabled for the user                                                                                                                                |
| `MFA_ALREADY_ENABLED`       | 409  | Factor method is already enabled for the user                                                                                                                                       |
| `MFA_NOT_PENDING`           | 401  | Session is neither logged in nor pending second factor verification                                                                                                                 |
| `MFA_REQUIRED`              | 403  | The operation has `maxMfaAge` and the user has no second factor                                                                                                                     |
| `MFA_STEP_UP_REQUIRED`      | 401  | Second factor older than `maxMfaAge`, `details.maxAge` in seconds                                                                                                                   |
| `INVALID_PHONE`             | 400  | The SMS enrollment phone is not an E.164 number (`+` country code)                                                                                                                  |
| `PASSWORD_POLICY`           | 400  | The password does not satisfy the policy                                                                                                                                            |
| `INVALID_IDENT`             | 400  | Malformed ident                                                                                                                                                                     |
| `UNSUPPORTED_MEDIA_TYPE`    | 415  | `Auth.<Provider>.Token` called without a JSON body                                                                                                                                  |
| `BAD_REQUEST`               | 400  | `complete()` called for a provider name that is not registered                                                                                                                      |

Importable from `@webda/auth` (`AccountExists`, `Throttled`, `InvalidMfaCode`, `MfaNotEnabled`, ...).

## Password policy

`password.policy` is a regular expression (default `.{8,}`). For anything else, write a service with a
`validate(password, user?)` method returning (a promise of) a boolean, and reference its name in `password.verifier`:

```typescript fragment
@Bean
export class MyVerifier extends Service {
  async validate(password: string, user?: User): Promise<boolean> {
    return password.length >= 12 && !password.includes(user?.email ?? "\0");
  }
}
```

The policy is process-wide: with several `EmailPasswordProvider` instances, the last one resolved wins.

## Mail templates

The provider sends through the configured `Mailer` with these templates and replacements `{ url, token, to, accountExists, otherAccount }`:

- `EMAIL_REGISTER`: registration and verification links. When `accountExists` is true, write that an account already
  exists for the address and that its password can be recovered: the link does not create another one. When
  `otherAccount` is true, write that the link opens a new account and takes the address away from the other one
- `EMAIL_ADDRESS_REMOVED`: **new**, replacements `{ to, email }`, sent to a proven address of an account: `email` was
  proven by somebody else and does not log in to this account any more. Without this template the mail is not sent (logged)
- `EMAIL_IDENTITY_LINKED`: **new**, replacements `{ to, provider, email }`, sent to the owner of an account for each
  identity added to it (`email` is the one the provider gives, if any): write that this identity now logs in to the
  account, and how to remove it. It goes to the main address when it is proven, else to another proven one, else to the
  main one. Without this template the mail is not sent (logged)
- `EMAIL_RECOVERY`: password recovery link

`url` is the full link (`<baseUrl><url>/verify?token=...` or `<baseUrl><url>/recover?token=...`), `token` the raw
token, `to` the address.

The links are built from the `baseUrl` parameter only, never from the request that triggers the mail (its `Host`
header is chosen by the caller). `baseUrl` is the public address of the API root, with the API prefix when there is
one (`https://api.example.com`, `https://example.com/api`): an http(s) url without credentials, query or fragment.
The provider refuses to start with a mailer and without `baseUrl`. Without a mailer (`verification: "none"`) and
without `baseUrl`, no mail is sent: `Auth.Password.StartRecovery` answers 204 and does nothing.

Emailed tokens are purpose-scoped JWTs (audience `webda-email`): register and verify 24 h, recover 1 h. A register
token is bound to its address and stops working once the address has an owner; a verify token is bound to its address
and user and only works in a session of that user; a recover token is bound to its user and to the password it
replaces, so it works once.

## Known limitations

- Access tokens stay valid until expiry after logout or refresh-family revocation (default 15 minutes); a password
  change does end them (see above).
- `Auth.<Provider>.Token` accepts a valid provider token until it expires: a client must protect the tokens it
  obtains (there is no server nonce on this operation).
- The attempts on an email without account are counted in the memory of each instance, those on an account in the store:
  with several instances, a client that spreads many attempts over them can tell one from the other.
- `Auth.Email.Register` answers `ACCOUNT_EXISTS` for a verified email, and `verification_sent` in `after` mode for an
  address an account holds unverified, so it can be used to enumerate accounts.
- The first proof keeps the password of the account when it is the one its owner gave: somebody else who knows it can
  still log in with it. Second factors set up after the proof, or a password used nowhere else, are the answer.
- Two accounts of one person are not merged, see [two accounts](#two-accounts).
- With `verification: "none"` and no mailer nothing can prove an address: the first registration keeps it.
- When somebody opened an account with the address and password of another person, that person who logs in with the
  password and verifies the address keeps what the first one added: identities, second factors and open sessions. The
  answer [shows it](#account-access). A recovery or a register link does not have that limit.
- Linking an identity asks for a recent login, not for a new one: the owner is told by mail (`EMAIL_IDENTITY_LINKED`). It cannot tell a session that somebody else just opened in the browser of the user (a shared computer, a login
  request sent by another site): show whose account it is on
  the page that links. **The check of the origin of the requests is needed for this**: it refuses a login or a registration
  posted by another site, logged in or not (see "Requests sent by another site" in [CORS](CORS.md)). Do not deploy these
  flows on a version without it.
