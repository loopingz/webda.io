---
sidebar_position: 7
sidebar_label: Routing
---

# Routing

Webda routes derive from two sources: the `@Route` decorator on service methods, and the auto-generated REST endpoints from model operations via `DomainService`. Both feed into the `Router` which maintains an OpenAPI spec.

## `@Route` decorator

Register a service method as an HTTP endpoint:

```typescript
import { Service, Route, WebContext, Bean } from "@webda/core";

@Bean
export class StatusService extends Service {
  protected cache = new Map<string, unknown>();

  async clearCache(): Promise<void> {
    this.cache.clear();
  }

  @Route("/status", ["GET"])
  async getStatus(ctx: WebContext): Promise<void> {
    ctx.write({ status: "ok", uptime: process.uptime() });
  }

  @Route("/admin/flush", ["POST"])
  async flush(ctx: WebContext): Promise<void> {
    await this.clearCache();
    ctx.status(204);
  }
}
```

`@Route` signature: `@Route(url, methods, openapi?)`

| Argument | Type | Description |
|----------|------|-------------|
| `url` | `string` | Path pattern. Use `{param}` for path parameters |
| `methods` | `string[]` | HTTP methods: `["GET"]`, `["POST", "PUT"]`, etc. |
| `openapi` | `object` | OpenAPI path item, keyed by method: `{ get: { summary, description, tags, ... } }` |

### Path parameters

```typescript fragment
@Route("/posts/{slug}", ["GET"])
async getPost(ctx: WebContext): Promise<void> {
  const slug = ctx.parameter("slug");
  // get() throws when the post does not exist, which answers 404: getOrNull() returns null instead
  const post = await Post.ref(slug).get();
  ctx.write(post);
}
```

## Auto-generated REST routes from models

`DomainService` (and `RESTOperationsTransport`) reads the model graph and generates standard CRUD routes automatically:

| HTTP method | URL | Operation |
|-------------|-----|-----------|
| `PUT` | `/posts` | Query (WQL in the `q` body field; `GET /posts?q=` when `queryMethod` is `GET`) |
| `POST` | `/posts` | Create |
| `GET` | `/posts/{slug}` | Get one |
| `PUT` | `/posts/{slug}` | Replace |
| `PATCH` | `/posts/{slug}` | Partial update |
| `DELETE` | `/posts/{slug}` | Delete |
| `PUT` | `/posts/{slug}/publish` | Custom `@Operation()` method (`PUT` unless `rest.method` is set) |

Route URLs are derived from:
- The model class name (pluralized as `/posts` for `Post`)
- The fields of its primary key, one path segment each (`/userFollows/{follower}/{following}`)
- Its parent: a model with a `BelongTo` (`ModelParent`) is served under its parent
  (`/posts/{pid.0}/comments/{uuid}`, where `pid.0` holds the key of the post) and not at the root. No other relation adds a route: `Contains`, `OneToMany`
  and `ManyToMany` are read through the routes of the model they list, with a query on its link
  (`PUT /comments` with `{ "q": "post = 'hello-world'" }`)
- The `[WEBDA_PLURAL]` symbol if set
- The `[WEBDA_PRIMARY_KEY]` fields (`:slug` for `Post`, `:uuid` for `UuidModel`)

## Query endpoint

The query endpoint (`PUT /posts` by default) takes a JSON body:
- `q` — WQL filter expression; `LIMIT` and `OFFSET '<continuationToken>'` go in the query itself
- `count` — also return the total (first page only)

With `queryMethod: "GET"` on the REST transport, the same fields are query string parameters (`GET /posts?q=...&count=true`).

```bash
curl -X PUT "https://localhost:18080/posts" -H "Content-Type: application/json" \
  -d "{\"q\": \"status = 'published' LIMIT 10\"}"
```

## Content negotiation

The Router supports Accept headers. By default it returns JSON. REST and gRPC transports co-exist on the same application — the Router dispatches based on content type and protocol.

## Viewing routes at runtime

`webda openapi` writes the OpenAPI spec, on the standard output or in a file:

```bash
webda openapi -o openapi.json
jq '.paths | keys' openapi.json
```

When `exposeOpenAPI` is set (default: in debug mode), the REST transport also serves a Swagger UI page on `GET` of its
base url (`/` by default). It is an HTML page with the spec embedded, not JSON.

## Looking a route up

A request filter or a service can find the route of a URL without running it:

```typescript fragment
const router = useRouter();
// The route only
const route = router.getRouteFromUrl(context, "GET", http.getRelativeUri());
// The route, its url template and the parameters it would get
const match = router.getRouteMatch("GET", "/items/abc-123"); // { url: "/items/{uuid}", route, parameters: { uuid: "abc-123" } }
```

Both are lookups: they never change the parameters of the context, which belong to the route the request runs. Pass
the URL with its query string (`getRelativeUri()`) for the routes declaring a query template (`{?code}`): on the path
alone, they do not match.

## OpenAPI spec generation

The Router automatically builds an OpenAPI 3.0 spec from:
- `@Route` decorators (with optional `openapi` metadata)
- Model CRUD routes (generated from model schemas)
- `@Operation` methods (generated from operation schemas)

```typescript fragment
// The third argument is keyed by HTTP method, like an OpenAPI path item
@Route("/posts", ["POST"], {
  post: {
    summary: "Create a new post",
    tags: ["posts"],
    requestBody: {
      required: true,
      content: { "application/json": { schema: { $ref: "#/components/schemas/PostInput" } } }
    }
  }
})
async createPost(ctx: WebContext): Promise<void> { /* ... */ }
```

## Parameters

`Webda/Router`:

<!-- webda-parameters: core Webda/Router -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `aliases` | object | — | Route aliases: key is the alias URL template, value the target |
| `csrfOrigins` | string \| string[] | — | Origins, besides the API's own and the CORS ones, allowed to send a state-changing request or open a WebSocket with the credentials a browser adds by itself (session cookie, client certificate) |
| `overrideWarning` | boolean | — | Display a WARNING if a route is overriden |
| `website` | string \| string[] | — | Origins allowed to call the API from a browser (CORS), matched on the request `Origin` header |

<!-- /webda-parameters -->

`Webda/OperationsTransport`, the parameters that every transport of the operations has:

<!-- webda-parameters: core Webda/OperationsTransport -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `cli` | object | — | CLI requirements advertised in the operations listing; update behavior remains a client setting |
| `operations` | string[] | `["*"]` | List of operations to include/exclude Supports wildcards and negation: ["*", "!User.Delete"] |
| `streamKeepAliveInterval` | number | `20000` | Keep-alive interval of a streamed response, in ms |
| `url` | string | `"/operations"` | Route prefix |

<!-- /webda-parameters -->

`Webda/RESTOperationsTransport`, which serves the operations as REST routes:

<!-- webda-parameters: core Webda/RESTOperationsTransport -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `exposeOpenAPI` | boolean | — | Expose the OpenAPI (defaults to true in debug mode, false otherwise) |
| `nameTransformer` | "none" \| "camelCase" \| "ENV_VAR" \| "snake_case" \| "PascalCase" \| "kebab-case" \| "UPPERCASE" \| "lowercase" | `"camelCase"` | Transform the name of the model to be used in the URL |
| `operations` | string[] | `["*"]` | List of operations to include/exclude Supports wildcards and negation: ["*", "!User.Delete"] |
| `queryMethod` | "PUT" \| "GET" | `"PUT"` | Method used for query objects |
| `streamKeepAliveInterval` | number | `20000` | Milliseconds between two keep-alive comments on an open `text/event-stream` response of a server-streaming operation (0 disables them) |
| `swaggerVersion` | string | `"5.31.0"` | Swagger version to use |
| `url` | string | `"/"` | Base URL for the REST API |
| `webSocketMaxPayload` | number | `1048576` | Largest message (bytes) a client may send on a bidirectional WebSocket operation; a bigger one closes the socket |
| `webSocketMaxQueuedBytes` | number | `16777216` | Most bytes of unconsumed messages a bidirectional operation may have queued; above it the socket closes with 4413 |
| `webSocketMaxQueuedMessages` | number | `1000` | Most unconsumed messages a bidirectional operation may have queued; above it the socket closes with 4413 |
| `webSocketMaxSockets` | number | `10000` | Most WebSockets of bidirectional operations open at the same time on one node, the upgrades being checked included; one more is refused with a 503 before anything is read of its request |

<!-- /webda-parameters -->

`Webda/DomainService`, which registers the operations of the models:

<!-- webda-parameters: core Webda/DomainService -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `models` | string[] | `["*"]` | List of models to include |
| `nameTransfomer` | "none" \| "camelCase" \| "ENV_VAR" \| "snake_case" \| "PascalCase" \| "kebab-case" \| "UPPERCASE" \| "lowercase" | `"camelCase"` | Transform the name of the model to be used in the URL |
| `operationNaming` | "mixed" \| "singular" \| "plural" | `"mixed"` | Naming mode for model operation IDs |
| `operations` | boolean | `true` | Expose objects as operations too |
| `queryMethod` | "PUT" \| "GET" | `"PUT"` | Method used for query objects |

<!-- /webda-parameters -->

## Verify

```bash
# View all routes via OpenAPI
cd sample-apps/blog-system
webda openapi -o openapi.json
jq '.paths | keys' openapi.json
```

```json
[
  "/comments",
  "/comments/{uuid}",
  "/posts",
  "/posts/{slug}",
  "/postTags",
  "/postTags/{post}/{tag}",
  "/posts",
  "/posts/{slug}",
  "/posts/{slug}/publish",
  "/tags",
  "/tags/{slug}",
  "/userFollows",
  "/userFollows/{follower}/{following}",
  "/users",
  "/users/login",
  "/users/logout",
  "/users/register",
  "/users/{uuid}",
  "/users/{uuid}/follow",
  "/users/{uuid}/unfollow"
]
```

The sample also serves the routes of its binaries (`/posts/{slug}/images`, ...), of its services and of the audit
log, left out here.

## Route aliases

The Router supports **route aliases** to map incoming URLs (like `/me` &rarr; `/users/${user.id}`) to existing target routes or operations in-process (rewrite) or via HTTP redirect. See [Aliases](../../REST/Routes.md#aliases) in the REST Routes documentation for full configuration options, placeholders, and programmatic registration via `useRouter().addAlias(...)`.

## See also

- [Aliases](../../REST/Routes.md#aliases) — Route definitions, uri-templates, and route aliases
- [Context](./Context.md) — `WebContext` in route handlers
- [Services](./Services.md) — `@Route` and `@Bean` on services
- [Models Actions](../models/Actions.md) — how `@Operation` maps to routes
- [Architecture](./Architecture.md) — the Router's place in the stack
