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

The cookie is **signed, not encrypted**. Its user cannot change it, but can read everything the session holds: the
user id, the roles, and any attribute your code adds. Put no secret in the session, or keep it on the server with a
[session model](#session-model).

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

## Open connections

A WebSocket, a streamed response, a gRPC stream or an MCP stream loads its session once, when it opens. The session is
then checked as long as the connection is open, whatever opened it: cookie, bearer token or client certificate.

- **An operation started on the connection** (GraphQL operation, event of a subscription, operation called by a stream)
  checks it first, like a new request, and so does an access to a model that checks permissions. A revocation made by the
  same instance is seen at once, one made by another instance within `revocationCacheTtl`, a password change, a deleted
  user or a change of the session record within 10 seconds.
- **A connection that starts nothing**, because it is idle or only receives, is checked every `connectionCheckInterval`:
  it ends at most that long, plus 10 seconds (or `revocationCacheTtl` when it is longer), after its session was revoked,
  its password changed or its user was deleted: 70 seconds with the default values. The messages of a bidirectional
  stream are not operations: they are covered by this point.
- **The right to call a streamed operation** is asked again at the same time: the roles are read again, then the
  permission of the operation, its authorizers (with `renewal: true`) and `canAct`. A stream whose caller lost a role ends
  within the same delay, even if it only sends (server-sent events, NDJSON, gRPC, MCP, GraphQL). The age of the second
  factor and the feature flags are only checked when it opens.
- **At the expiry** of the access token, of the certificate or of the cookie, and at `maxLifetime`, it ends. A cookie
  renewed since by another request does not extend it: the connection only knows the one it was opened with. The same
  goes for a session replaced by a second factor.

A handler may still run after its connection ended, or after its client left: it is not interrupted before its next write,
but every operation it calls and every model it reads or writes with permissions is refused once the session is over
(`Session ended`). What it does as the system, or on a repository directly, is not checked. An operation accepted before
the end runs to its own end, like a normal request.

The session can change under an operation that runs: its roles are read again, its record too, and another login on the
same connection changes the identity of all its operations. Copy what must not change (`session.userId`) when the
operation starts.

An anonymous connection never ends for this reason. To disable an account, call `TokenService.revokeUser`: it ends the
sessions, the tokens and the open connections of the user. Deleting the user only ends its open connections: call
`revokeUser` too, its cookies and tokens would still open a new one until they expire.

| Parameter                 | Default | Meaning                                                                          |
| ------------------------- | ------- | -------------------------------------------------------------------------------- |
| `connectionCheckInterval` | `60`    | Longest time between two checks of an open connection (at least 1 second).       |
| `connectionGrace`         | `300`   | How long a connection is kept while its session cannot be checked. `0`: not kept |

They are parameters of the `SessionManager`, in seconds or as a duration (`"5m"`).

What the client gets:

| Connection                         | Session over                                     | Session that cannot be checked |
| ---------------------------------- | ------------------------------------------------ | ------------------------------ |
| WebSocket, GraphQL subscriptions   | close `4401`, `Session ended`                    | close `1013`                   |
| Server-sent events, NDJSON         | last event or line: error with the code `401`    | same, code `503`               |
| gRPC stream                        | `UNAUTHENTICATED`                                | `UNAVAILABLE`                  |
| MCP                                | tool error `SESSION_ENDED`, notifications closed | tool error, stream closed      |
| Request proxied by `ProxyService`¹ | connection cut, also the one to the backend      | same                           |

¹ With `requireAuthentication`: an upgrade, or a response that is still running.

A caller that lost the right to call its stream gets the error of a refused operation instead: `403`, `4403`,
`PERMISSION_DENIED`.

After `4401`, refresh the token or log in, then connect once: `graphql-ws` does not try again by itself. A client that
connects again without a new session is anonymous or refused by its first request, never accepted then closed in a loop.
After `1013`, try again later with an increasing delay, which `graphql-ws` does. Wait a random delay in both cases: the
clients of an instance that restarted connect together, so their tokens expire together. See the
[complete client](../Modules/graphql/Subscriptions.md#renew-the-token) for GraphQL.

**Cost.** Nothing is read for each message. A check needs the denylist (up to three keys: session, refresh family, user),
the user, and the record with a session model. In a process, the connections of a user are checked in the same second and
share what is read about the user and about each session; the users are spread over the interval, and the ones of the same
second are read together, up to 100 keys by request. With the default interval and cookie sessions, idle connections make:

| Connections                                     | Requests a second | One by one |
| ----------------------------------------------- | ----------------- | ---------- |
| 10,000 users with one connection                | 8                 | 667        |
| 1,000 users with ten connections of one session | 2                 | 67         |
| 1,000 users with ten connections and sessions   | 5                 | 367        |

The last column is for a store that cannot read several keys in one request: PostgreSQL, SQLite and MongoDB can, the
others read them one by one. One connection that starts 1,000 operations a second makes about one read every three
seconds.

**Store unavailable.** A new request is refused, but the open connections are kept with the last answer for
`connectionGrace`: a short outage does not close them all. After it, each one ends when its own grace does, spread over
the check interval. During the outage an operation does not wait for the store more than 5 seconds, nor ask it again
for the next 5 seconds. The expiry applies all the same, and the roles that cannot be read are removed.

**One key that cannot be read**, such as a damaged record, only counts for its own connections. A group that fails, or does
not answer in 5 seconds, is read again in halves until the key is found, and the other sessions get their answer in the
same round. After a few failures in a row the store is considered down: at most about ten requests are made for each
round, which is tried again after 10 seconds. With more than a few damaged records in a hundred, a store can be
taken for down, and connections of other users close too: repair the records.

A service that opens its own long connections uses `watchSession(context, onEnd)`, exported by `@webda/core`. A custom
`SessionManager` or `BearerTokenResolver` declares what a session was loaded from with `setSessionCredential`; without
it, the token is resolved again at each check. For the reads in groups, the credential also gives `reads`, what its check
reads, a custom `UserResolver` implements `resolveMany(userIds)`, and a repository `getMany(keys)`: without them,
everything is read one by one.

## Session model

No parameter selects a session model: a class that extends `CookieSessionManager` sets its `sessionModel` attribute to
the repository of a `SessionModel`. The cookie then only names a record that holds the session and its expiry. The same
rules apply: the record is ignored after its expiry, it is checked against the denylist, and a login, a verified second
factor or a logout deletes the record and continues under a new identifier, so an identifier known before the login is
never the one of the authenticated session.

```typescript
import { CookieSessionManager, SessionModel } from "@webda/core";

/** @WebdaModda */
export class StoredSessionManager extends CookieSessionManager {
  async init(): Promise<this> {
    await super.init();
    this.sessionModel = SessionModel.getRepository();
    return this;
  }
}
```

Set `"SessionManager": { "type": "StoredSessionManager" }` and list `Webda/SessionModel` in the `models` of a store that the
instances share. A service named `SessionStore`, or a `sessionStore` parameter, has no effect: the application warns
about it when it starts.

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

The parameters of `Webda/CookieSessionManager`:

<!-- webda-parameters: core Webda/CookieSessionManager -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `connectionCheckInterval` | string \| number | `60` | Longest time between two checks of the session of a connection that stays open (WebSocket, streamed response, gRPC stream): seconds, at least 1, or a duration such as "5m". The operations it starts check it too |
| `connectionGrace` | string \| number | `300` | For how long an open connection is kept while its session cannot be checked (a store does not answer): seconds, or a duration such as "5m" |
| `cookie` | object | — | Cookie configuration for session |
| `jwt` | object | — | Options for issue JWT token |
| `maxLifetime` | string \| number | — | Longest life of an authenticated session whatever its activity, counted from the login: seconds, or a duration such as "30d" |
| `renewAfter` | string \| number | — | Age from which a response renews the cookie of a session that did not change: seconds, or a duration such as "1h". 0 renews it with each response |

<!-- /webda-parameters -->

You can find the options here: [Cookie library](https://www.npmjs.com/package/cookie)
