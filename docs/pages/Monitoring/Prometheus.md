# Prometheus

Within your service you can use the `getMetric` method to get a metric object.

## Enable the prometheus collector

Add this to your `webda.config.json`

```js title="webda.config.json"
{
    ...
    "services": {
        ...
        "PrometheusService": {
            "portNumber": 9090
        }
        ...
    }
}
```

Without `portNumber`, the metrics are served by the application itself on `url` (`/metrics` by default).

## Who can read the metrics

The metrics describe the application: its routes and their traffic, the process (memory, CPU, file descriptors, event
loop) and the Node.js version. They are served, on the application port and on the dedicated one, only to a client
whose address is in `allowedSubnets`. By default these are the loopback, private (`10.0.0.0/8`, `172.16.0.0/12`,
`192.168.0.0/16`, `fc00::/7`), shared (`100.64.0.0/10`) and link-local networks, where a scraper of the same cluster or
host is. Any other client gets a 403.

The address is the one the `HttpServer` resolves: the peer of the connection, or the client reported by a proxy listed
in its `trustedProxies`. Behind a reverse proxy that is not declared there, every request has the address of the proxy:
declare the proxy, or use one of the options below.

| Parameter | Default | Description |
| --- | --- | --- |
| `portNumber` | none | Serve the metrics on a dedicated port, not on the application one |
| `bind` | every interface | Address the dedicated port listens on |
| `allowedSubnets` | loopback, private, shared and link-local networks | Networks (CIDR or address) the metrics are served to: a list, or a comma-separated string. An invalid one refuses the start |
| `token` | none | When set, the scraper must also send `Authorization: Bearer <token>` |
| `url` | `/metrics` | Route of the metrics |
| `prefix` | `""` | Prefix of the name of every metric |
| `labels` | `{}` | Labels added to every metric |
| `includeNodeMetrics` | `true` | Metrics of the Node.js process (memory, event loop, garbage collection) |
| `includeRequestMetrics` | `true` | The `http_*` metrics of the requests, below |
| `partitionHistogram` | `false` | Label the histograms with `handler`, `method` and `statuscode` too: one series per route |

```jsonc title="webda.config.jsonc"
{
  "services": {
    "PrometheusService": {
      "portNumber": 9090,
      "bind": "127.0.0.1",
      "allowedSubnets": ["10.42.0.0/16"],
      // Encrypted by `webda config encrypt`: a `${METRICS_TOKEN}` placeholder is not replaced, it would be the token
      "token": "encrypt:pki:<metrics token>"
    }
  }
}
```

The parameters of a service are not interpolated with environment variables. See
[Configuration Secrets](../Security/ConfigurationSecrets.md) for the encrypted values and the configuration sources.

A dedicated port that the load balancer does not expose is the simplest setup. To serve the metrics to any address,
set `allowedSubnets` to `["0.0.0.0/0", "::/0"]` and a `token`.

## Request metrics

With `includeRequestMetrics` (the default), the service records the requests of the application:

| Metric | Type | Labels |
| --- | --- | --- |
| `http_request_total` | Counter | `handler`, `method`, `statuscode` |
| `http_request_in_flight` | Gauge | |
| `http_request_duration_milliseconds` | Histogram | with `partitionHistogram`: `handler`, `method`, `statuscode` |
| `http_request_sizes`, `http_response_sizes` | Histogram | with `partitionHistogram`: `handler`, `method`, `statuscode` |

The WebSocket connections and the gRPC calls are in none of these metrics.

Each label takes its values in a fixed set, so the number of series depends on the application and not on its clients:

- `handler` is the template of the route that served the request (`/tasks/{uuid}`), never the path or the query string
  the client sent. A request that no route matched is counted under `unmatched`.
- `method` is the HTTP method, `_OTHER` for an unknown one.
- `statuscode` is the status code of the response.

Follow the same rule for the labels of your own metrics: a label built from a user id, a key, a URL, a header or an
error message creates one series per value, kept in memory until the process stops.
