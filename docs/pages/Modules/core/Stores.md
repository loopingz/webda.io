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

A query without `LIMIT` returns a page of 1000 objects, on every store. `continuationToken` is set when more may follow:
page on the token, not on the size of the page.

To read every object, loop over `Model.iterate()`, which follows the tokens. `collect()` makes an array of it when the
results fit in memory:

```typescript
import { collect } from "@webda/core";

for await (const post of Post.iterate("status = 'published'")) {
  // one object at a time
}
const tags = await collect(Tag.iterate("post = ?", [post.uuid]));
```

Without `ORDER BY`, the token of the SQL, MongoDB and memory stores holds the last key: a page continues after it
without reading the ones before, and objects added or removed meanwhile do not repeat or hide others. With `ORDER BY`,
objects with the same value are sorted by primary key and the token is a number of objects: no page misses or repeats
one while the data does not change, but each page reads and sorts the ones before it. Read a large table without
`ORDER BY`.

A token that does not belong to the query is refused with a `400`. The ones given by a former version still work.

### Work done for a client query

A query sent by a client (REST, GraphQL, snapshots of the offline sync) reads a bounded number of items, whatever its
filter matches. The limits apply to the whole request, refills after a permission check included:

| Limit      | Default | Description                                             |
| ---------- | ------- | ------------------------------------------------------- |
| `maxItems` | `20000` | Most items the store reads                              |
| `maxTime`  | `5000`  | Longest time spent reading, in milliseconds             |

Past them the page is returned as it is, with a `continuationToken`: **a page can be empty and have a next one**. A query
that cannot be continued is refused with a `400`, and a count becomes a lower bound (`relation: "gte"`).

| Store               | What bounds the query                                                                               |
| ------------------- | --------------------------------------------------------------------------------------------------- |
| Memory, file        | items read; `ORDER BY` on more than `maxItems` objects is refused                                   |
| DynamoDB            | items read, matching or not                                                                         |
| Firestore           | documents read for the conditions Firestore cannot evaluate                                         |
| Cosmos DB           | pages of the service (an empty one counts for 1000 items)                                           |
| PostgreSQL, MongoDB | time: the server stops the statement (`statement_timeout`, `maxTimeMS`) and the query is refused    |
| SQLite              | the page size only: a statement cannot be interrupted, index the attributes that clients filter on  |
| Kubernetes          | the objects evaluated; the resources of the model are listed first                                  |

Change the limits for the process with `setScanLimits()`:

```typescript
import { setScanLimits } from "@webda/core";

setScanLimits({ maxItems: 50_000, maxTime: 10_000 });
```

The queries of the application (`Model.query()`, `Model.iterate()`) are not limited. To limit one, run it in
`runWithScanBudget(new ScanBudget(), () => Task.query(filter))`.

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
