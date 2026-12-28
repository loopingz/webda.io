# Hawk

You can enable [Hawk implementation](https://github.com/mozilla/hawk)

By doing so, you have to sign each request with an api key and the server will also sign its own response.

If you implement other `RequestFilter`, you can override the need to sign request.

The authorized Api Keys are models of the `keyModel` parameter (like the `ApiKey` model of `@webda/hawk`), persisted by the store of that model

## Api Keys

The Api Keys can also restrict which endpoints can be used by this specific key.
It also handles the Origin checks to restrict the Api Key to a specific website.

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
