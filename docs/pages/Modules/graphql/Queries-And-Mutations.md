---
sidebar_position: 3
sidebar_label: Queries and Mutations
---

# Queries and Mutations

For every Webda model exposed through `GraphQLService`, the service auto-generates standard CRUD queries and mutations. This page documents the generated operations and shows examples based on the `sample-apps/blog-system`.

## Auto-generated queries

### Fetch one by primary key

```graphql
{ Post(slug: "hello-world") { slug title status viewCount } }
{ User(uuid: "550e8400-...") { uuid username email } }
```

The argument name matches the primary key field. For composite keys (multiple `WEBDA_PRIMARY_KEY` fields), every key field is a separate, required argument: `{ UserFollow(follower: "…", following: "…") { createdAt } }`. The subscriptions on one object take the same arguments. The authorizers receive these fields under their names, as on REST.

### List all (with optional filtering)

```graphql
{
  Posts {
    results {
      slug
      title
      status
      viewCount
      createdAt
    }
    continuationToken
  }
}
```

The list query returns a `PostQueryResult` type with:
- `results` — the array of matching records
- `continuationToken` — pass this back as the `OFFSET` of the query for the next page
- `total { value relation }` — the total of the query, counted only when selected; `null` when the model does not allow it (see [Query totals](../../Concepts/Stores/Query-Total.md))

### Filtering with WQL

Pass a [WebdaQL](../ql/Syntax.md) filter string in the `query` argument:

```graphql
{
  Posts(query: "status = 'published' AND viewCount >= 100") {
    results { slug title viewCount }
  }
}
```

### Pagination

```graphql
{
  Posts(query: "LIMIT 10 OFFSET \"eyJsYXN0S2V5IjoiYWJjIn0=\"") {
    results { slug title }
    continuationToken
  }
}
```

The list query only takes the `query` argument: put `LIMIT` and, as `OFFSET`, the `continuationToken` from the previous response in the WQL string.

## Auto-generated mutations

### Create

```graphql
mutation {
  createPost(Post: {
    title: "Hello World"
    slug: "hello-world"
    content: "My first Webda blog post with enough content."
    status: "draft"
    viewCount: 0
  }) {
    slug
    title
    createdAt
  }
}
```

### Update

```graphql
mutation {
  updatePost(slug: "hello-world", Post: {
    title: "Hello World (Updated)"
    slug: "hello-world"
    content: "Updated content with more text here."
    status: "published"
    viewCount: 5
  }) {
    slug
    title
    status
  }
}
```

The `uuid` argument corresponds to the primary key. For a composite key, pass one argument per key field (`deleteUserFollow(follower: "…", following: "…")`), or `uuid` with the JSON array of the field values (`"[\"…\",\"…\"]"`).

### Delete

```graphql
mutation {
  deletePost(slug: "hello-world") {
    success
  }
}
```

Returns `{ success: true }` on success.

A mutation calls the model operation the REST route calls (`<Model>.Create`, `.Update`, `.Delete`): its input is validated against the model schema, and a refused input is a `BAD_USER_INPUT` error carrying the validation errors in `extensions.details`. The input of a mutation is sanitized like the body of the same REST operation: every text as HTML-safe text, except the attributes the model tags `@sanitize none`, `html` or `markdown` (see [Text sanitization](../models/Defining-Models.md#text-sanitization--sanitize)). A `query` or `filter` argument is not sanitized: it is parsed, and its string literals are sanitized per attribute. Every other argument (keys) is sanitized as text.

## Custom operations

When a model defines `@Operation()` methods, they become additional mutations (queries for read-only operations), named after the operation id (`Post.Publish` → `postPublish`):

```typescript fragment
// Post model
@Operation()
async publish(destination: "linkedin" | "twitter"): Promise<string> {
  return `${destination}_${this.slug}_${Date.now()}`;
}
```

```graphql
mutation {
  postPublish(slug: "hello-world", destination: "linkedin")
}
```

Static `@Operation()` methods (class-level, e.g. `User.login`) become mutations without a primary key argument:

```graphql
mutation {
  userLogin(email: "alice@example.com", password: "secret")
}
```

## `me` query

When `exposeMe: true` (the default), a `Me` query exposes the current authenticated user:

```graphql
{
  Me {
    uuid
    username
    email
  }
}
```

Returns `null` for unauthenticated requests. The caller must be allowed to call `Auth.Me`, the operation of `GET /auth/me`: a
token with scopes needs it, and the operation authorizers are asked.

## Error handling

GraphQL errors (permission denied, not found, etc.) are returned as `errors` in the standard GraphQL response format:

```json
{
  "data": null,
  "errors": [
    {
      "message": "Permission denied",
      "extensions": { "code": "PERMISSION_DENIED" }
    }
  ]
}
```

An error that is not an HTTP error of the framework (`WebdaError`) nor a `GraphQLError` never reaches the client: it is
logged, and answered as `Internal server error` with the id of the log entry:

```json
{
  "message": "Internal server error",
  "path": ["Posts"],
  "extensions": { "code": "INTERNAL_SERVER_ERROR", "id": "0b0c6d4e-6f3b-4a51-9d57-1f1a0e1c2b3a" }
}
```

A request over the [limits of the service](./README.md#limits-of-a-request) is refused with `QUERY_TOO_COMPLEX` before
it runs.

## Verify

```bash
# Requires blog-system server running: cd sample-apps/blog-system && pnpm run debug

# Create a post
curl -sk -X POST https://localhost:18080/graphql \
  -H "Content-Type: application/json" \
  -d '{"query":"mutation { createPost(Post: {title: \"Test\", slug: \"test-gql\", content: \"Test content with enough text.\", status: \"draft\", viewCount: 0}) { slug title } }"}' | jq .

# Query posts
curl -sk -X POST https://localhost:18080/graphql \
  -H "Content-Type: application/json" \
  -d '{"query":"{ Posts { results { slug title status } } }"}' | jq .

# Run the full graphql test script
cd sample-apps/blog-system
./graphql.sh
```

Expected output from `./graphql.sh` (when server is running):

```
── Setup (REST) ──
  Created test data via REST

── Queries ──
  PASS Query all posts
  PASS Query single post
  PASS Query all tags
  ...

── Mutations ──
  PASS Create post via mutation
  PASS Update post via mutation
  PASS Delete post via mutation
  ...

── Summary ──
  ALL PASSED X/Y tests
```

> **Note**: The verify commands above require the blog-system dev server to be running. If the server is not running, they will fail with a connection error.

## See also

- [Schema Generation](./Schema-Generation.md) — how models become GraphQL types
- [Subscriptions](./Subscriptions.md) — real-time event streaming
- [WQL Syntax](../ql/Syntax.md) — the query language for the `query` argument
- [@webda/models Actions](../models/Actions.md) — `@Operation` decorator reference
