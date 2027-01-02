# HTTP server

The `HttpServer` service serves the application over HTTP/1.1, HTTPS and HTTP/2. This page lists what it does, by
default, to a request or a client that does not behave, and the parameters that change it.

## Response headers

Every response of the application carries these headers, unless the service that answers sets a header with the same
name. The answers given before the application is involved do not: the health check, and a request refused for a
malformed `Host` or `X-Forwarded-*` header.

| Header                      | Value                             | Why                                                                       |
| --------------------------- | --------------------------------- | ------------------------------------------------------------------------- |
| `Cache-Control`             | `private`                         | A shared cache must not store the answer made for one user                |
| `X-Content-Type-Options`    | `nosniff`                         | A browser must not run a response as another type than its `Content-Type` |
| `X-Frame-Options`           | `SAMEORIGIN`                      | Another site must not display the application in a frame                  |
| `Referrer-Policy`           | `strict-origin-when-cross-origin` | The path and query of a page are not sent to the sites it links to        |
| `Strict-Transport-Security` | `max-age=15552000`                | Over HTTPS only: the browser keeps using HTTPS for this host              |

`Strict-Transport-Security` is sent when the request came over HTTPS, directly or through a trusted proxy that says so
(`X-Forwarded-Proto`), and never for `localhost`: a browser would then refuse plain HTTP on every port of the
machine. It has no `includeSubDomains`, since the server does not know the other hosts of the domain. The Lambda
server of `@webda/aws` and the function server of `@webda/azure` send the same header: an application whose whole
domain serves HTTPS sets `includeSubDomains` or `preload` itself, in its responses or at its proxy.

The server sends no `Server` or `X-Powered-By` header.

`defaultHeaders` adds headers to this list or changes them. A header given there replaces the default with the same
name, and an empty value removes it:

```js title="webda.config.json"
{
  "services": {
    "HttpServer": {
      "type": "Webda/HttpServer",
      "defaultHeaders": {
        "X-Frame-Options": "DENY",
        "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
        "Content-Security-Policy": "default-src 'self'",
        "Referrer-Policy": ""
      }
    }
  }
}
```

A header that a service sets on its response (`ctx.setHeader`, `ctx.writeHead`) always wins over the default with the
same name, whatever its case, and is sent once. The contexts created by the other transports (AWS Lambda) carry the
default headers too.

## Malformed requests

A request that cannot be understood is answered with a 4xx and logged as a warning, never as a server error:

| Request                                                                                                           | Answer                                                                                       |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| A path parameter with a malformed percent-encoding (`/tasks/%zz`)                                                 | 400                                                                                          |
| A `Host` header that is not a host name or an IP literal with an optional port                                    | 400                                                                                          |
| `X-Forwarded-*` headers from an address that is not in `trustedProxies`                                           | 400                                                                                          |
| `X-Forwarded-Host`, `X-Forwarded-Proto` (`http`, `https`, `ws` or `wss`) or `X-Forwarded-Port` that are malformed | 400                                                                                          |
| A body that cannot be read                                                                                        | 400, 408, 413 or 415, see [Operations](../Concepts/Operations.md#bodies-that-cannot-be-read) |

When `X-Forwarded-Host`, `X-Forwarded-Proto` or `X-Forwarded-Port` has several values, the last one is used: the closest
proxy added it, and the others may come from the client. Behind several proxies, have the inner ones pass on the value of
the outer one instead of adding theirs. An empty header is ignored. `ws` and `wss`, that some proxies send for a WebSocket, are read as `http` and `https`. The port of the
URLs is `X-Forwarded-Port`, then the port of `X-Forwarded-Host`, then the default one of `X-Forwarded-Proto`.

## Limits and timeouts

| Parameter              | Default  | Applies to                                                                                                                 |
| ---------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `requestLimit`         | `10M`    | Size of a request body                                                                                                     |
| `requestTimeout`       | 60000    | Milliseconds to receive a request body                                                                                     |
| `headersTimeout`       | 60000    | Milliseconds to receive the headers of a request (HTTP/1)                                                                  |
| `keepAliveTimeout`     | 5000     | Milliseconds an idle connection is kept between two requests (HTTP/1)                                                      |
| `connectionTimeout`    | 300000   | Milliseconds a connection can stay without a byte received or sent, with a request in progress or not; 0 removes the limit |
| `upgradeTimeout`       | 10000    | Milliseconds to answer a protocol upgrade (WebSocket); 0 removes the limit                                                 |
| `maxConcurrentStreams` | 250      | Requests a client can keep open on one HTTP/2 connection                                                                   |
| `maxRequestsPerSocket` | 10000    | Requests served on one HTTP/1 connection before it is closed; 0 removes the limit                                          |
| `maxConnections`       | no limit | Connections accepted at the same time                                                                                      |

The size and the number of the headers of a request are limited by Node.js (16 KiB and 2000 headers).

`connectionTimeout` also closes a response that stays silent: a server-sent events stream or a long operation has to
send a heartbeat more often than that, as most proxies already require. It does not apply to a connection once it is
upgraded to a WebSocket. Set `keepAliveTimeout` above the idle timeout of the load balancer in front of the server.

`upgradeTimeout` covers the checks of a WebSocket that `ProxyService` forwards, then its backend has the `timeout` of the
proxy to accept it.

An HTTP/1 client can send requests without waiting for their answers (pipelining): they run one after the other. The
server stops reading the connection while more than about 100 of them wait. Until it reads again it does not notice
that the client left, and `headersTimeout` still runs: a client that pipelines more requests than that behind a long
one can get a 408.

The body of a request that is already answered can go on for 10 seconds when nobody reads it: the connection is then
closed, or the stream with HTTP/2. When the application still reads it, the client must send at least 64 KiB every 10
seconds, not counting the time it waits for the application. Below that the body ends with an `ECONNRESET` error.

`maxConnections` has no default: the number of connections an instance can hold depends on its memory and its file
descriptor limit, and a value set too low refuses legitimate clients. Set it, or let the load balancer limit the
connections it opens. At worst, a connection full of pipelined requests holds about 7 MB: with 1 GB to spare, 150
connections are safe whatever the clients send. An ordinary connection takes much less.

A response that the client stops reading (a download it aborts) releases its source, a file or a connection to a
storage service, at once. A response that fails once its headers are sent is cut (the connection is closed, or the
HTTP/2 stream is reset): the client does not take a truncated file for a complete one.

## Errors that nothing caught

A request whose handler fails is answered with a 500 and the server keeps serving. Two cases remain, for which the
server installs handlers on the process when it starts:

- **An exception that nothing caught.** If it is the error of a connection or of a stream (`ECONNRESET`, `EPIPE`, a
  stream closed too early, an HTTP/2 stream or session error, a TLS error), it is logged as a warning and the server
  keeps serving: exiting would let any client stop the server for all the others. This covers the connections the
  application opens too, to a database or a broker: give their clients an `error` listener to react to it. After any
  other exception the state of the process is unknown: it is logged and the process exits with code 1. Run the
  server under a supervisor that restarts it (Kubernetes, systemd).
- **A promise rejected without a handler.** It is logged as an error and the server keeps serving: only the task that
  failed is affected. Set `onUnhandledRejection` to `"exit"` to exit with code 1 instead, as Node.js does by default.

The handlers are shared by the servers of the process: `"exit"` applies as soon as one of them asks for it.

## Parameters

All the parameters of `Webda/HttpServer`:

<!-- webda-parameters: core Webda/HttpServer -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `autoTls` | boolean | `false` | Auto-generate a self-signed certificate on startup when `key`/`cert` aren't configured. Dev convenience: gives the main port HTTP/2 via ALPN (plus HTTP/1.1 fallback) with zero setup. Keys are written under `.webda/dev-tls/`. |
| `cert` | string | — | TLS certificate file path |
| `clientAuth` | "none" \| "optional" \| "require" | — | Client certificate request on the TLS port: "none" does not ask for one, "optional" asks and accepts clients without one or with an unverified one (see ClientCertificate.verified), "require" refuses the TLS handshake of clients without a certificate signed by `clientCa` |
| `clientCa` | string \| string[] | — | CA file(s) used to verify client certificates — enables mTLS on the TLS port |
| `clientCertHeader` | string | — | Header carrying the client certificate verified by a reverse proxy, disabled when undefined |
| `clientCertHeaderFormat` | "traefik" \| "pem-urlencoded" \| "xfcc" | `"traefik"` | Format of `clientCertHeader` |
| `clientCrl` | string \| string[] | — | Certificate revocation list file(s) (PEM) of the CAs of `clientCa`: a certificate they revoke is not verified, and refused with `clientAuth: "require"`. They are read again when a file changes. |
| `connectionTimeout` | number | `300000` | Milliseconds a connection can stay without any byte received or sent before it is closed, with a request in progress or not; 0 removes the limit |
| `defaultHeaders` | object | — | Headers added to every response, unless the application sets a header with the same name |
| `h2c` | boolean | `false` | Run this instance as an HTTP/2 cleartext (h2c) server rather than HTTP/1.1. The resulting port accepts only prior-knowledge HTTP/2 clients (e.g. `grpcurl -plaintext`). To serve both REST (HTTP/1.1) and gRPC without TLS, configure a second HttpServer service with `h2c: true` on a separate port. |
| `headersTimeout` | number | — | Milliseconds a client has to send the headers of a request (HTTP/1) |
| `healthDetails` | boolean | `false` | Name the services that failed to start in the answer of `healthPath` (`failed`) |
| `healthPath` | string | — | Path of the readiness and liveness probe, disabled when unset |
| `http2` | boolean | — | Enable HTTP/2 (default: true when key+cert provided) Set to false for HTTPS without HTTP/2 |
| `keepAliveTimeout` | number | — | Milliseconds an idle connection is kept open between two requests (HTTP/1) |
| `key` | string | — | TLS key file path — enables HTTPS or HTTP/2 |
| `maxConcurrentStreams` | number | `250` | Most requests one HTTP/2 connection may have in progress at the same time (HTTP/2 streams, gRPC calls included): the client is told the limit and a stream above it is refused |
| `maxConnections` | number | `1000` | Connections accepted at the same time, the next ones are refused; 0 removes the limit |
| `maxRequestsPerSocket` | number | `10000` | Requests served on one connection before it is closed (HTTP/1); 0 removes the limit |
| `onUnhandledRejection` | "log" \| "exit" | `"log"` | What the process does with a promise rejected without a handler: `log` it and keep serving, or `exit` |
| `port` | number | — | Port to listen on |
| `requestLimit` | string \| number | `"10M"` | Will not try to parse request bigger than this (bytes, or a size string like `"10M"` / `"10 MB"`) |
| `requestTimeout` | number | `60000` | Will not take more than this to read a request (unit: milliseconds) |
| `shutdownGracePeriod` | number | `10000` | Milliseconds the server waits for its in-flight requests when it stops, before closing their connections |
| `trustedProxies` | string[] | `[]` | Trust this reverse proxies |
| `upgradeTimeout` | number | `10000` | Milliseconds given to answer a protocol upgrade (WebSocket) before its connection is closed; 0 removes the limit |

<!-- /webda-parameters -->
