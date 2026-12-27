# Cookies

The session of a browser is a signed JWT stored in a cookie by the `SessionManager` service
(`Webda/CookieSessionManager`). By default the cookie is set with these options:

```
{
    path: "/",
    httpOnly: true,
    secure: ctx.getHttpContext().getProtocol() == "https:",
    maxAge: 86400 * 7,
    sameSite: "lax"
}
```

- `Secure` is set when the request is HTTPS (behind a proxy listed in `trustedProxies`: when it forwards `X-Forwarded-Proto: https`), unless `secure`
  is configured. Over plain HTTP the cookie is sent without it, so that a local server works.
- `HttpOnly` and `SameSite=Lax` are always set unless configured otherwise. `sameSite: "none"` needs HTTPS: browsers
  drop such a cookie without `Secure`.
- No `Domain` is sent: the browser keeps the cookie for the exact host. `domain: true` sends the request host name,
  a string sends that domain, and both open the cookie to its subdomains.

## Lifetime of a session

| Parameter       | Default | Meaning                                                                                  |
| --------------- | ------- | ---------------------------------------------------------------------------------------- |
| `cookie.maxAge` | `7d`    | Idle lifetime: the session ends that long after the last response that carried it.       |
| `maxLifetime`   | `30d`   | Longest life of an authenticated session, counted from its login, whatever its activity. |

Both accept seconds or a duration (`"12h"`, `"30d"`).

The lifetime is enforced by the server: the JWT of the cookie carries an `exp` claim and the cookie the matching
`Max-Age`. Each response signs the session again for `cookie.maxAge`, shortened when `maxLifetime` ends sooner, so a
session in use slides forward and an authenticated one ends at most `maxLifetime` after the login: the user logs in
again. A copy of a cookie that is not used expires with its own `exp`: it is not extended by the copies that are.

## Ending a session

A stateless cookie cannot be deleted from the server, so the sessions that must end are recorded in the denylist of
the `TokenService` (the `RevokedAccess` model, the one that revokes access tokens) and checked when a session is
loaded:

- An authenticated session carries a random identifier (`sid`), new at each `session.login()` and each verified
  second factor. When a response replaces or logs out the session it loaded (logout, another login, a second factor),
  the identifier it loaded is revoked: the previous cookie is no longer accepted.
- A revocation of the user (`TokenService.revokeUser`: password change or recovery, a second factor enabled, "log out
  everywhere") ends every session that last proved its login or its second factor before it.
- A revoked refresh token family ends the cookie session that shares it.
- A session older than the last password change of its user is anonymous.

Cost per request carrying an authenticated cookie: up to three denylist lookups, each answered from memory for
`revocationCacheTtl` seconds (default 10) after one store read, and the read of the user that checks the password
change. Across instances: the denylist is in the store, so every instance sees a revocation; the instance that made
it applies it at once, another one at most `revocationCacheTtl` seconds later. Entries are kept as long as a session
could still be presented (`cookie.maxAge`) and swept afterwards. With `revocationCheck: false` on the `TokenService`
nothing is looked up: a session then only ends with its expiry or a password change.

## Session model

When the session manager is given a session model, the cookie only names a record that holds the session and its
expiry. The same rules apply: the record is ignored after its expiry, it is checked against the denylist, and a
login, a verified second factor or a logout deletes the record and continues under a new identifier, so an
identifier known before the login is never the one of the authenticated session.

## Override default configuration

You can redefine the SessionManager service. And then set your parameters.

```
{
    "services": {
        "SessionManager": {
            "type": "Webda/CookieSessionManager",
            "maxLifetime": "30d",
            "cookie": {
                "path": "/",
                "domain": "localhost",
                "httpOnly": true,
                "maxAge": "7d",
                ...
            }
        }
    }
}
```

You can find the options here: [Cookie library](https://www.npmjs.com/package/cookie)
