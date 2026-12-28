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

| Parameter       | Default                    | Meaning                                                                                  |
| --------------- | -------------------------- | ---------------------------------------------------------------------------------------- |
| `cookie.maxAge` | `7d`                       | Idle lifetime: the session ends that long after its cookie was last written.             |
| `renewAfter`    | a tenth of `cookie.maxAge` | Age from which a response renews the cookie of a session that did not change.            |
| `maxLifetime`   | `30d`                      | Longest life of an authenticated session, counted from its login, whatever its activity. |

They accept seconds or a duration (`"12h"`, `"30d"`).

The lifetime is enforced by the server: the JWT of the cookie carries an `exp` claim and the cookie the matching
`Max-Age`. A response writes the cookie when the request changed the session, or when the cookie is older than
`renewAfter`; the others set no session cookie, and an anonymous visitor whose session holds nothing gets none. Each
time, the session is signed for `cookie.maxAge`, shortened when `maxLifetime` ends sooner, so a session in use slides
forward and an authenticated one ends at most `maxLifetime` after the login: the user logs in again. With the
defaults a session therefore ends between 6.3 and 7 days after its last use. `renewAfter` must stay below
`cookie.maxAge`, otherwise a session in use ends too. A copy of a cookie that is not used expires with its own
`exp`: it is not extended by the copies that are.

## Ending a session

A stateless cookie cannot be deleted from the server, so the sessions that must end are recorded in the denylist of
the `TokenService` (the `RevokedAccess` model, the one that revokes access tokens) and checked when a session is
loaded:

- An authenticated session carries a random identifier (`sid`), new at each `session.login()` and each verified
  second factor. When a response replaces or logs out the session it loaded (logout, another login, a second factor),
  the identifier it loaded is revoked: the previous cookie is no longer accepted. A cookie signed by an earlier
  version has no identifier: one is derived from its content.
- A revocation of the user (`TokenService.revokeUser`: password change or recovery, a second factor enabled, "log out
  everywhere") ends every session that last proved its login or its second factor before it.
- A revoked refresh token family ends the cookie session that shares it.
- A session older than the last password change of its user is anonymous.

Cost per request carrying an authenticated cookie: up to three denylist lookups, each answered from memory for
`revocationCacheTtl` seconds (default 10) after one store read, and the read of the user that checks the password
change. Across instances: the denylist is in the store, so every instance sees a revocation; the instance that made
it applies it at once, another one at most `revocationCacheTtl` seconds later. Entries are kept as long as a session
can live (`maxLifetime`, or `cookie.maxAge` when it is longer) and swept afterwards, so a revoked session is never
accepted again. An anonymous session that a login replaced is remembered for one hour. With
`revocationCheck: false` on the `TokenService` nothing is looked up: a session then only ends with its expiry or a
password change.

**Store unavailable.** When the denylist cannot be read, every request that carries an authenticated session cookie
gets a 500, on public routes too: a session that may have been ended is not honored. Requests without a cookie are
not affected. When it cannot be written, a logout clears the cookie of the browser and answers a 5xx error (503
`SESSION_NOT_ENDED` when the operation itself succeeded): a copy of the cookie may still be valid. A second factor
gets the same error and the session stays as it was. A login succeeds, and the error is logged.

### Requests in flight

A browser sends requests in parallel, so a response can leave after a login, a second factor or a logout replaced the
session its request loaded. Such a response sets no session cookie: just before it writes one for a session that goes
on, the session manager reads the denylist in the store, whatever this instance has in its cache. What the late request
changed in the session is lost. A request that arrives with a cookie already replaced is anonymous, and sets no cookie
either unless it stores something in its session.

The server does not choose the order in which a browser receives its responses. A response that wrote the cookie just
before the session was replaced, and arrives after the one that replaced it, leaves the browser with a cookie that is
refused: the user logs in again. The replaced session never comes back to life. This needs a response that writes the
cookie, which happens once per `renewAfter` or when a request changes the session: do not write to the session from
requests a page sends in the background.

## Session model

No parameter selects a session model: a class that extends `CookieSessionManager` sets its `sessionModel` attribute to
the repository of a `SessionModel`. The cookie then only names a record that holds the session and its expiry. The same
rules apply: the record is ignored after its expiry, it is checked against the denylist, and a login, a verified second
factor or a logout deletes the record and continues under a new identifier, so an identifier known before the login is
never the one of the authenticated session.

## Override default configuration

You can redefine the SessionManager service. And then set your parameters.

```
{
    "services": {
        "SessionManager": {
            "type": "Webda/CookieSessionManager",
            "maxLifetime": "30d",
            "renewAfter": "12h",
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
