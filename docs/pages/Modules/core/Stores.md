---
sidebar_position: 5
sidebar_label: Stores
---

# Stores

A `Store` is the service that owns a storage backend (in-memory, MongoDB, PostgreSQL, DynamoDB, etc.) and produces the `Repository` of each model it is configured with. Stores are internal (`@internal`): app code never references a Store, it goes through the model (`Model.ref/create/query`) or `useRepository(Model)`.

## Query result

`Repository.query()` (and `Model.query()`) resolve to:

```typescript
{
  results: T[];
  continuationToken?: string; // for pagination
}
```

## WQL queries

All repositories accept [WebdaQL](../ql/Syntax.md) strings:

```typescript
import { useRepository } from "@webda/core";

const posts = useRepository(Post);

// Simple filter
const { results } = await posts.query(`status = 'published' LIMIT 10`);

// Filter + order + pagination
const page1 = await posts.query(
  `status = 'published' ORDER BY createdAt DESC LIMIT 20`
);
const page2 = await posts.query(
  `status = 'published' ORDER BY createdAt DESC LIMIT 20 OFFSET "${page1.continuationToken}"`
);
```

## Repository events

Repositories emit events before and after each mutation (`ModelEvents` in `@webda/models`):

| Event | When |
|-------|------|
| `Created` | After a new record is saved |
| `Updated` | After a full replace |
| `Deleted` | After a record is deleted |
| `Patched` | After a partial update |
| `Queried` | After a query completes |

Subscribe to events:

```typescript
useRepository(Post).on("Created", ({ object }) => {
  console.log("New post:", object.slug);
});

useRepository(Post).on("Deleted", ({ object_id }) => {
  console.log("Deleted:", object_id);
});
```

## MemoryStore — in-process store

`MemoryStore` is the default store for development, testing, and browser/client runtimes. It stores records in a JavaScript `Map` and evaluates WQL queries in-memory without any native or `node:sqlite` dependency.

> **Choosing between `MemoryStore` and `SQLiteStore`**:
> Use `MemoryStore` for browser/client environments (where `node:sqlite` is unavailable), zero-setup unit tests, or point-lookup KV workloads (`get`, `exists`, `update`, `delete`).
> For Node.js applications running WebdaQL queries, `ORDER BY`, aggregations, or needing durable persistence, prefer [`SQLiteStore`](../sqlite/README.md) (`@webda/sqlite`): it pushes queries to SQLite and is faster on queries and sorting while still supporting an in-memory mode.

Configuration:

```json
{
  "services": {
    "postStore": {
      "type": "Webda/MemoryStore",
      "models": ["WebdaSample/Post"]
    }
  }
}
```

Optional file persistence:

```json
{
  "services": {
    "postStore": {
      "type": "Webda/MemoryStore",
      "models": ["WebdaSample/Post"],
      "persistence": {
        "path": "./.webda/data/posts.json"
      }
    }
  }
}
```

The file starts with a header line, then holds one line per object: the key as a JSON string, a tab, the stored
JSON. A key therefore never ends a line or a field, whatever characters it holds. The lines are compressed
(`compressionLevel`, 9 by default, 0 to disable) and the file is readable by its owner only (mode `0600`).

With a `key` (or `keyEnv`, the name of an environment variable holding it), the content is encrypted with `cipher`
(`aes-256-ctr` by default) and the file ends with an authentication code (HMAC-SHA256) of everything before it,
checked before anything is decrypted. Both keys are derived from the configured one with scrypt and a salt kept in
the header.

A store does not start on a file it cannot read to its end: one that was cut, changed outside the store, written
with another key, or encrypted while no key is configured (and the reverse). It fails with
`PERSISTENCE_UNREADABLE` and leaves the file as it is; restore the file, or remove it to start empty. Files written
by earlier versions (tab-separated lines without header, or one JSON object) are still read, and rewritten in the
current format as soon as they are. They carry no authentication code: start the store once on a file you trust.

## Using a model in a service

```typescript
import { Service, Bean } from "@webda/core";
import { Post } from "../models/Post";

@Bean
export class PostService extends Service {
  async getPublished(): Promise<Post[]> {
    const { results } = await Post.query(`status = 'published' ORDER BY createdAt DESC LIMIT 20`);
    return results;
  }

  async createPost(data: Partial<Post>): Promise<Post> {
    return Post.create(data);
  }
}
```

## Direct repository access from models

Models expose a static `getRepository()` that returns a typed repository backed by the mapped store:

```typescript
import { Post } from "./models/Post";

// Query via model repository
const { results } = await Post.getRepository().query(
  `status = 'published' AND viewCount >= 100 ORDER BY createdAt DESC`
);

// Get one by primary key
const post = await Post.ref("hello-world").get();

// Save
post.title = "Updated Title";
await post.save();
```

## Available store backends

| Package | Store class | Backend |
|---------|-------------|---------|
| `@webda/core` | `MemoryStore` | In-memory (dev/test) |
| `@webda/mongodb` | `MongoStore` | MongoDB |
| `@webda/postgres` | `PostgresStore` | PostgreSQL (JSONB, on `@webda/sql`) |
| `@webda/sqlite` | `SQLiteStore` | SQLite on `node:sqlite`, in memory or a file (on `@webda/sql`) |
| `@webda/aws` | `DynamoStore` | Amazon DynamoDB |
| `@webda/fs` | `FileStore` | Local filesystem |

## Verify

```bash
# Start the blog-system server and query the user store
cd sample-apps/blog-system
# (server running)

curl -sk -X PUT https://localhost:18080/users | jq '.results | length'
```

Or run the in-memory store tests:

```bash
cd packages/core
npx vitest run src/stores/memory.spec.ts
```

```
✓ packages/core/src/stores/memory.spec.ts — all tests pass
```

## See also

- [WQL Syntax](../ql/Syntax.md) — the query language used with `query()`
- [WQL Translators](../ql/Translators.md) — how each backend translates WQL
- [Events](./Events.md) — subscribing to `Created`, `Updated`, etc.
- [Models Lifecycle](../models/Lifecycle.md) — events emitted by the model layer
