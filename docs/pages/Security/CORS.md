# CORS

Any service can implement `RequestFilter` and will be called for every request, or `CORSFilter` to accept the origins:

```typescript
import { RequestFilter, Service, WebContext } from "@webda/core";

/** @WebdaModda */
export class OfficeFilter extends Service implements RequestFilter {
  async checkRequest(context: WebContext, type: "AUTH"): Promise<boolean> {
    return context.getHttpContext().getClientIp().startsWith("10.");
  }
}
```

`webdac build` records both in `webda.module.json`, and the application registers the service: do not call
`registerRequestFilter(this)`. A class extending a filter, of a package too, is the same filter:
`class MyHawk extends HawkService {}` refuses what `HawkService` refuses.

## Redefining `checkRequest()`

`checkRequest()` answers for the requests (`"AUTH"`) and for the origins (`"CORS"`). A class that redefines it declares which
ones it answers for:

| The class, extending a filter of both                    | Requests        | Origins             |
| -------------------------------------------------------- | --------------- | ------------------- |
| does not redefine `checkRequest()`                       | yes             | yes                 |
| redefines it with `implements RequestFilter, CORSFilter` | yes             | yes                 |
| redefines it with `implements RequestFilter`             | yes             | no                  |
| redefines it and declares nothing                        | yes             | no, the build warns |
| redefines it with `implements CORSFilter`                | the build fails | the build fails     |

To disable a filter, remove it from `getCapabilities()`.

A service with a `checkRequest()` that declares no filter, and does not register itself before the end of its `init()`, would
protect nothing: the build warns and the application does not start.

## Soft vote

The method `checkRequest(context: Context) : Promise<boolean>` is called, you can return `false` if the filter is not allowing the request, meaning that any other filter can still vet-in for the request by returning `true`

## Hard vote

The method can throw an exception to stop the process and return to the client an error.

## The `website` parameter

`website` lists the origins whose pages may call the API and read its answers: `"https://ui.example.com"`, or a list of
them, `"https://*.example.com"` for the subdomains and `"*"` for any origin (see [below](#any-origin)). The object `{ "url": "https://ui.example.com" }`
is the same as its `url`. An entry that is not an origin (a host without its scheme, a path, another object) is ignored:
the application logs a warning that names it, and the pages of that site cannot call the API.

An entry prefixed with `regex:` is a regular expression, for the origins that the other forms cannot describe:

```json
{
  "parameters": {
    "website": ["https://ui.example.com", "regex:https://(beta|pr\\d+)\\.ui\\.example\\.com"]
  }
}
```

It must match the whole `Origin` header: the scheme, the host in lowercase, and the port unless it is the default one.
It is never compared with the host of the API. Three rules keep a pattern from accepting the site of somebody else:

- escape the dots, and keep one before the domain: `regex:https://.*example\\.com` also accepts `https://evilexample.com`;
- start it with the scheme: `regex:.*\\.example\\.com` also accepts `http://x.example.com`, that anyone on the network
  of the visitor can answer for;
- end it with the domain, or its port: `regex:https://example\\.com.*` also accepts `https://example.com.evil.test`.

The application logs a warning at start for a pattern that breaks one of the last two.

The prefix is `regex:` in `website` and in `csrfOrigins`. The `origins` of a [Hawk](./Hawk.md) API key write the same
thing with another prefix, `regexp://`. Neither accepts the prefix of the other: a `regexp://` entry of `website` is
not a pattern, and no origin matches it.

The `Origin` header is sent by any caller, so a pattern is evaluated in a time proportional to the origin, whatever it
repeats, and an origin longer than 512 characters is refused. In exchange a pattern has no backreference (`\\1`),
lookahead, lookbehind (`(?!`, `(?<=`) nor word boundary (`\\b`): one that has is ignored, with a warning that names what
is not supported, like any entry that cannot be read.
A pattern that would still need more than a million steps on an origin (3 ms), by repeating a repeated group hundreds
of times, does not match it, with a warning.

### Any origin

`"*"` lets the pages of any site call the API and read its answers, without what the browser of the visitor adds by
itself: they get no `Access-Control-Allow-Credentials`, so no cookie session and no client certificate. It is meant
for an API that is public, or called with a `Authorization` header. The origins listed beside it keep the
credentials:

```json
{
  "parameters": {
    "website": ["https://ui.example.com", "*"]
  }
}
```

There is no way to give the session of the visitors to every site. `"*"` is ignored in `csrfOrigins`, with a warning.

## Requests sent by another site

A browser adds the session cookie and the client certificate to a request by itself, whichever page asked for it. The
router refuses the requests another site makes a browser send, in one place that every transport goes through before
it runs anything: the REST routes, the operations transport, GraphQL, the MCP endpoint, the uploads, the server-sent
events and the WebSocket upgrades (operations and GraphQL subscriptions).

A request is checked when it can change something: any method but `GET`, `HEAD` and `OPTIONS`, and any WebSocket
upgrade. It is accepted when its `Origin` header is:

- the origin of the API itself (scheme, host and port of the request, as seen through the trusted proxies);
- an origin accepted by a CORS filter, such as the `website` parameter. A filter that declares
  `allowCredentials = false` (the origins of the [Hawk](./Hawk.md#origins-and-cookies) keys, written by their owners)
  does not count when the request carries a cookie or a client certificate, and its origins get no
  `Access-Control-Allow-Credentials`;
- an origin of the `csrfOrigins` parameter. Same syntax as `website` (`https://forms.example.com`,
  `https://*.example.com`, `regex:...`). These origins may send requests, for instance a form posted to the API, but get no CORS
  header: their pages cannot read the answers.

Any other origin, `Origin: null` included, gets a 403 before the route runs. The decision does not depend on the
content type of the request, on its other headers, nor on whether the session is logged in: the request that opens a
session is checked like the others. The answer to a refused request sets no cookie, so it cannot replace the session
of the user either.

The Lambda server and the Azure Functions server apply the same rule: they leave it to the router.

**Mapped ports.** The port of the API's own origin is the one the server listens on, or the one a trusted proxy
forwards in `X-Forwarded-Port`. When a container or a load balancer publishes another port without a proxy that
forwards it (`docker run -p 8080:18080`), the pages of the API itself have an origin the server does not know: add it
to `csrfOrigins` (`http://localhost:8080`).

**Browser extensions and other schemes.** `website` and `csrfOrigins` only take `http` and `https` origins. A client
whose origin has another scheme (`chrome-extension://…`, `moz-extension://…`, a desktop shell) is refused, its login
included, unless a service of the application registers a CORS filter that accepts that origin.

```json
{
  "parameters": {
    "website": ["https://ui.example.com"],
    "csrfOrigins": ["https://forms.example.com"]
  }
}
```

**No `Origin` header.** Browsers send `Origin` with every request that is not a `GET` or a `HEAD`, and with every
WebSocket upgrade. A request without it is accepted when it has no `Sec-Fetch-Site` header either: it does not come
from a browser (a command-line client, an SDK, another server), and such a client could send any `Origin` it wants
anyway. When `Sec-Fetch-Site` is there without `Origin`, only `same-origin` and `none` (typed or bookmarked address)
are accepted.

**Explicit credentials.** A request is not checked when it is authenticated only by what its sender added on
purpose, and carries neither a cookie nor a client certificate: a `Authorization: Bearer` token, or a request signed
with a [Hawk](./Hawk.md) API key. Another site cannot make a browser add those. As soon as a cookie or a certificate
comes with them, the request is checked. A request filter that verifies such a credential reports it with
`context.setExtension("explicitCredentials", true)`.

`GET` and `HEAD` requests are not checked, so they must not change anything; GraphQL does not run a document sent
with `GET`. What another site can read from them is decided by CORS.
