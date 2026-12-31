# Hawk

You can enable [Hawk implementation](https://github.com/mozilla/hawk)

By doing so, you have to sign each request with an api key and the server will also sign its own response.

If you implement other `RequestFilter`, you can override the need to sign request.

The authorized Api Keys are models of the `keyModel` parameter (like the `ApiKey` model of `@webda/hawk`), persisted by the store of that model

## Api Keys

A key can restrict what it is used for:

- `permissions`: by method (`GET`, `PUT` for `PUT` and `PATCH`, `POST`, `DELETE`), the regular expressions one of
  which must match the whole URL of the request;
- `origins`: the origins whose pages may use the key, each one an origin as browsers send it
  (`https://app.example.com`), compared exactly, or a regular expression prefixed with `regexp://`
  (`regexp://https://.*\.example\.com`). The prefix is not the one of the
  [`website` parameter](./CORS.md#the-website-parameter), which is `regex:`: an entry of `origins` written with
  `regex:` is refused when the key is saved;
- `whitelist`: the IPv4 or IPv6 addresses, or the subnets (`10.0.0.0/8`), the key may be used from.

```json
{
  "name": "Reporting",
  "origins": ["https://reports.example.com", "regexp://https://pr-\\d+\\.reports\\.example\\.com"],
  "permissions": { "GET": ["/reports/.*"], "POST": ["/reports/[^/]+/runs"] },
  "whitelist": ["203.0.113.0/24", "2001:db8::1"]
}
```

### Patterns

The patterns are written by the owner of a key and tested against what any caller sends: the origin of a preflight
is tested before anything is authenticated. So they are not evaluated by `RegExp`, whose time can double with each
character of the value, but in a time proportional to the value, whatever the pattern repeats and whatever its
character classes hold. Repeated groups are fine: `(\d{1,3}\.){3}\d{1,3}`, `https://([a-z0-9-]+\.)*example\.com`.
In exchange:

- a pattern has at most 512 characters, and matches a URL of at most 2048 characters, an origin of at most 512;
- a test is given up, and does not match, after a million steps on a URL (3 ms measured on a laptop) and 50 000 on
  an origin (0.2 ms). Only a pattern that keeps hundreds of its states in play at each character of a long value
  needs that many, such as `([a-z]*){600}`: `https://([a-z0-9-]+\.)*example\.com` needs 3 000 steps on the longest
  origin. It is reported once in the logs;
- backreferences (`\1`), lookahead and lookbehind (`(?=`, `(?<!`), word boundaries (`\b`) and Unicode properties
  (`\p{L}`) are not supported;
- bounded repetitions count for each repetition: `[a-z0-9-]{1,63}` is fine, `.{0,512}` four times is too large;
- a key has at most 16 origins, and 16 patterns per method;
- an owner has at most 20 keys (`maxKeysPerOwner`, `0` for no limit): the creation of the next one answers `400`.
  The keys created by the application without an owner are not counted.

A preflight looks its origin up among the exact origins of all the keys at once, then tests each distinct pattern of
the keys: what it costs at most is 0.2 ms for each pattern, so 64 ms for an owner who fills 20 keys with 16 of the
costliest patterns. Lower `maxKeysPerOwner` when anyone can create an account and keys.

A key is checked when it is written. What cannot be evaluated answers `400` with the reason, and nothing is stored:
a pattern that is refused, an entry of `origins` that is not an origin (a trailing `/`, a regular expression without
its `regexp://` prefix), an unknown method, an entry of `whitelist` that is not an address. A key is never silently
ignored when a request comes. A pattern stored by a former version, and refused now, matches nothing and is reported
once in the logs.

### Origins and cookies

The origins of a key are chosen by its owner, not by the developer of the application. A page of one of them may
call the API with the key: the preflight is accepted and the answer is readable. It may not use the cookie session of
its visitor: these origins never get `Access-Control-Allow-Credentials`, so a browser does not send a request with
cookies to them nor shows their page an answer obtained with them, and a signed request that still carries a cookie
or a client certificate is refused with a `403` when it can change something (any method but `GET` and `HEAD`),
like any other cross-site request. A key does not need the session: sign the request and send it without
credentials (`fetch(url, { credentials: "omit" })`).

To let the pages of a site use the session, list its origin in the [`website` parameter](./CORS.md), which only the
developer of the application writes. The `dynamicSessionKey` mode, where the request is signed with a secret of the
session, needs the cookie: the origin of its pages goes in `website` too.

Another service that implements `CORSFilter` with origins it did not get from the configuration declares the same
with `readonly allowCredentials = false`.

## Replayed requests

A signed request is accepted once within the clock skew window (`timestampSkewSec`, 60 seconds on each side). The nonces
are kept in the memory of each instance, which is enough for a single one. With several instances, store them in a
shared store:

```jsonc
{
  "services": {
    "hawk": { "type": "Webda/Hawk", "keyModel": "Webda/ApiKey", "nonceModel": "Webda/HawkNonce" },
    "hawkStore": { "type": "Webda/PostgresStore", "models": ["Webda/ApiKey", "Webda/HawkNonce"] }
  }
}
```

Each request then writes one record, removed once its timestamp is no longer accepted, and is refused (403) when the
record cannot be written.
