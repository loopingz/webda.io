---
sidebar_position: 5
sidebar_label: Stores
---

# Stores

A `Store` is the service that owns a storage backend (in-memory, MongoDB, PostgreSQL, DynamoDB, etc.) and produces the `Repository` of each model it is configured with. Stores are internal (`@internal`): app code never references a Store, it goes through the model (`Model.ref/create/query`) or `useRepository(Model)`.

## Query result

`Repository.query()` (and `Model.query()`) resolve to:

```typescript
type QueryResult<T> = {
  results: T[];
  continuationToken?: string; // for pagination
};
```

## WQL queries

All repositories accept [WebdaQL](../ql/Syntax.md) strings:

```typescript fragment
import { useRepository } from "@webda/core";

const posts = useRepository(Post);

// Simple filter
const { results } = await posts.query(`status = 'published' LIMIT 10`);

// Filter + order + pagination
const page1 = await posts.query(`status = 'published' ORDER BY createdAt DESC LIMIT 20`);
const page2 = await posts.query(
  `status = 'published' ORDER BY createdAt DESC LIMIT 20 OFFSET "${page1.continuationToken}"`
);
```

A query without `LIMIT` returns a page of 1000 objects, on every store. `continuationToken` is set when more may follow:
page on the token, not on the size of the page.

To read every object, loop over `Model.iterate()`, which follows the tokens. `collect()` makes an array of it when the
results fit in memory:

```typescript fragment
import { collect } from "@webda/core";

for await (const post of Post.iterate("status = 'published'")) {
  // one object at a time
}
const tags = await collect(Tag.iterate("post = ?", [post.uuid]));
```

Without `ORDER BY`, the token of the SQL, MongoDB, DynamoDB, Firestore, memory, file, Valkey and Kubernetes stores holds
the last key: a page continues after it, and objects added or removed meanwhile do not repeat or hide others
(`checkPagingUnderDeletes` in `@webda/core/lib/test` checks it on a repository). The SQL, MongoDB, DynamoDB, Firestore
and memory stores do not read the pages before it; the file, Valkey and Kubernetes stores list their keys for each page.
A `MemoryRepository` on a map of your own pages by key when the map lists its keys in order and has the two methods of
`keyOrderPaging`; otherwise its token is a number of entries.

With `ORDER BY`, objects with the same value are sorted by primary key and the token is a number of objects: no page
misses or repeats one while the data does not change, but each page reads and sorts the ones before it. Read a large
table without `ORDER BY`. Three sorted queries continue from a place instead: the one DynamoDB reads from a global index
(after the keys of its last item), the one Cosmos DB sorts on one field (after the token of the service, and the
key of the last object among the ones with the same value), and the one Firestore orders itself (after the sort values
and the key of the last document read, see [Firestore `ORDER BY`](../gcp/README.md#firestore-order-by)). The SQL and
MongoDB stores, which also sort in the database, keep a number of objects.

A token that does not belong to the query is refused with a `400`. The ones given by a former version still work.

### Work done for a client query

A query sent by a client (REST, GraphQL, snapshots of the offline sync) reads a bounded number of items, whatever its
filter matches. The limits apply to the whole request, refills after a permission check included:

| Limit      | Default | Description                                 |
| ---------- | ------- | ------------------------------------------- |
| `maxItems` | `20000` | Most items the store reads                  |
| `maxTime`  | `5000`  | Longest time spent reading, in milliseconds |

Past them the page is returned as it is, with a `continuationToken`: **a page can be empty and have a next one**. A query
that cannot be continued is refused with a `400`, and a count becomes a lower bound (`relation: "gte"`).

| Store               | What bounds the query                                                                                                                                                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Memory, file        | items read; `ORDER BY` on more than `maxItems` objects is refused                                                                                                                                                                                                                     |
| DynamoDB            | items read, matching or not; an `ORDER BY` sorted by the store on more of them is refused. A query is a `Scan` unless a key or a global index answers it, see [`@webda/aws`](../aws/README.md#queries-of-the-dynamostore)                                                             |
| Firestore           | documents read for the conditions Firestore cannot evaluate; an `ORDER BY` sorted by the store on more than `maxItems` documents is refused                                                                                                                                           |
| Cosmos DB           | pages of the service (an empty one counts for 1000 items)                                                                                                                                                                                                                             |
| PostgreSQL, MongoDB | time: the server stops the statement (`statement_timeout`, `maxTimeMS`) and the query is refused                                                                                                                                                                                      |
| SQLite              | the page size only: a statement cannot be interrupted, index the attributes that clients filter on                                                                                                                                                                                    |
| Kubernetes          | the resources listed. A query lists the resources of the model that the label fields of its filter keep, once for its pages in a request, and the queries of a request share the limits: a list that goes past what is left of `maxItems`, or lasts longer than `maxTime`, is refused |
| Valkey              | the objects evaluated. Each page first reads the whole hash of the store, which the limits do not bound: a warning is logged when it holds more than `maxItems` objects                                                                                                               |

Change the limits for the process with `setScanLimits()`:

```typescript
import { setScanLimits } from "@webda/core";

setScanLimits({ maxItems: 50_000, maxTime: 10_000 });
```

The queries of the application (`Model.query()`, `Model.iterate()`) are not limited. To limit one, run it in
`runWithScanBudget(new ScanBudget(), () => Task.query(filter))`.

## What every store does the same

The stores share one set of checks (`checkQueries`, `checkIncrements`, `checkEmptyValues`, `checkUpserts` and
`checkErrors` in `@webda/core/lib/test`, beside the ones for conditional writes, patches and aggregations). Each store runs them in its tests with the same
expected results, so a query or a write means the same whatever holds the data:

- **Filters**: `=`, `!=`, `<`, `<=`, `>`, `>=`, `IN`, `LIKE`, `CONTAINS`, `IS NULL`, `AND` and `OR`, on an attribute
  or a nested one. A `null` or missing value only matches `IS NULL`. Texts compare by code unit and `LIKE` is case
  sensitive. `CONTAINS` reads the items of a list; the other operators compare the value itself: a list equals no
  text, even the one of its only item, differs from any (`!=`), and never matches `LIKE` or `IN`. A date compares
  with its ISO 8601 text.
- **`ORDER BY`**: a `null` or missing value first when ascending, last when descending; numbers by value (`9` before
  `10`); texts by code unit; ties by primary key. A store whose database cannot sort a query reads every match and
  sorts them itself, so the order is never skipped. For the query of a client, that is refused past `maxItems`.
- **Paging**: following the tokens with any `LIMIT` gives each result once, in the order of the query.
- **`incrementAttributes`**: adds to a number, whole or not, negative or above 32 bits, and counts from zero for a
  missing attribute and for a stored `null`. On any other value it is refused (`NotANumberError`, a `409`) and nothing
  is written: a text is never appended to, nor read as a number.
- **`upsert`**: creates the object when its key is free, and patches the stored one otherwise, keeping the attributes
  it is not given. The store decides each of these writes: upserts of one key started together end as one creation
  followed by patches (one `Created` event, then `Patched`), none is lost, and an upsert that meets a deletion creates
  the object again. None fails: the stores that write under a version they read (Cosmos DB, Kubernetes) send the
  write again until it is stored, see the differences below.
- **Errors**: the error of a driver never comes instead of these, exported by `@webda/core` and `@webda/models`:

  | Operation                                                                                                    | Error                                                         |
  | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
  | `get` of a missing object                                                                                    | `ModelNotFoundError` (`404`)                                  |
  | `update`, `patch`, `setAttribute`, `removeAttribute`, an increment or a collection write of a missing object | `StoreNotFoundError`, which is a `ModelNotFoundError` (`404`) |
  | a write or a `delete` whose condition does not hold, on an object or on a missing one                        | `UpdateConditionFailError` (`412`)                            |
  | `create` under a key that is taken                                                                           | `AlreadyExistsError` (`409`)                                  |
  | an increment of what is not a number                                                                         | `NotANumberError` (`409`)                                     |

- **Empty values**: an empty text, `null`, an empty list and an empty object are stored and read back, in an attribute,
  in an object or in a list.
- **`delete`** of an object that is not there is done, without error.

What a database cannot do is listed with the reason where the store runs the checks:

| Store                 | Difference                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DynamoDB              | Sorts on the sort key of the global index a query reads (`key = value ORDER BY sortKey`); any other `ORDER BY` is sorted by the store. An empty text or a `null` is not stored in an attribute that is a key of a global index: the attribute is removed                                                                                                                                                                                                                                                                                                |
| Firestore             | Ties come by key in the direction of the last field: descending after `DESC`. The documents without the sorted field are found by reading every document of the query, see [`@webda/gcp`](../gcp/README.md)                                                                                                                                                                                                                                                                                                                                             |
| PostgreSQL, SQLite    | The relational stores keep `NULL` in a column for both `null` and a missing attribute                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Cosmos DB             | Sorts on one field in the database: the documents without a value in the field are read apart (first when ascending). The ones with the same value are sorted by key by the store, with one more query for each page, for a model with one key attribute; with a composite key, or when the same value is a list or an object, they come in the order of Cosmos DB. An `ORDER BY` on several fields is sorted by the store. Every check runs on a fake of the service that evaluates the queries, and on the emulator in the `Azure emulators` workflow |
| Cosmos DB, Kubernetes | A write is read, changed and written under the version that was read, and sent again when the object changed meanwhile, after a random wait that grows with the attempts. Only time bounds it: a write of an object that still changes after 30 seconds (`conflictTimeout` of the `CosmosStore` and of the `KubernetesStore`) fails with `UpdateConditionFailError` (Cosmos DB) or the conflict of the API (Kubernetes)                                                                                                                                 |

To check a store of your own, call them on one of its repositories, empty:

```typescript fragment
import {
  checkEmptyValues,
  checkErrors,
  checkIncrements,
  checkQueries,
  checkUpserts
} from "@webda/core/lib/test/index.js";

await checkQueries(repository);
await checkUpserts(repository);
await checkErrors(repository, { data: index => ({ uuid: `err${index}` }) });
await checkIncrements(repository, { data: index => ({ uuid: `inc${index}` }) });
await checkEmptyValues(repository, { data: index => ({ uuid: `empty${index}` }), skip: ["null"] });
// A query the store cannot answer must fail with a clear error instead of returning other results
await checkQueries(repository, { refused: { "ORDER BY two attributes": /ORDER BY/ } });
```

### Parameters of every store

Every store has these parameters, here the ones of `Webda/MemoryStore`, with the ones of its own that its page
lists:

<!-- webda-parameters: core Webda/MemoryStore only=aggregationFallback,groupReads,maxGroups,slowQueryLogLevel,slowQueryMaxLength,slowQueryThreshold,strict,typeCheck -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `aggregationFallback` | "allow" \| "warn" \| "deny" | `"warn"` | What to do when an aggregation on this store cannot run natively and must stream every matching object through memory |
| `groupReads` | boolean | `true` | Read with one request the links and references to the models of this store that are resolved in the same tick |
| `maxGroups` | number | `10000` | Maximum number of groups an aggregation may produce without LIMIT (or in memory) |
| `slowQueryLogLevel` | "ERROR" \| "WARN" \| "INFO" \| "DEBUG" \| "TRACE" | `"WARN"` | Log level used for slow queries |
| `slowQueryMaxLength` | number | `1024` | Maximum length of the query string written to logs / events (longer queries are truncated) |
| `slowQueryThreshold` | number | `30000` | Duration in ms above which a query is considered slow. Set to 0 to disable slow query detection. |
| `strict` | boolean | `false` | Allow to load object that does not have the type data |
| `typeCheck` | object | — | Startup check of the stored types: one WARN listing the legacy, untyped and unknown types found |

<!-- /webda-parameters -->

## Repository events

Repositories emit events before and after each mutation (`ModelEvents` in `@webda/models`):

| Event     | When                        |
| --------- | --------------------------- |
| `Created` | After a new record is saved |
| `Updated` | After a full replace        |
| `Deleted` | After a record is deleted   |
| `Patched` | After a partial update      |
| `Queried` | After a query completes     |

Subscribe to events:

```typescript fragment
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

`models` lists the identifier of each model of the store; the subclasses of a model follow it, unless `strict` is `true`. Patterns (`WebdaSample/*`) are not supported. The application does not start when an entry names no model: its objects would go to the default store.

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

The file holds one line per object: the key, a tab, the stored JSON. A key that would end the line or the field is
written as a JSON string after a NUL character. The last line, without line feed, holds the number of lines. The
content is compressed (`compressionLevel`, 9 by default, 0 to disable) and the file is readable by its owner only (mode
`0600`). Earlier versions of Webda read this file.

With a `key` (or `keyEnv`, the name of an environment variable holding it; `key` can be an encrypted value, see
[Configuration Secrets](../../Security/ConfigurationSecrets.md)), the content is encrypted with `cipher`
(`aes-256-ctr` by default) and the last line also holds an authentication code (HMAC-SHA256) of the entries. Use a long
random key: the encryption key is its SHA-256 hash.

An application does not start on a file it cannot read to its end: one that was cut, changed outside the store, written
with another key, or encrypted while no key is configured (and the reverse). It fails with
`PERSISTENCE_UNREADABLE` and never writes the file, not even when it stops; restore the file, or remove it to start empty.

A file written by an earlier version has no last line of this kind. It is read, with a `WARN` when it is encrypted
since nothing authenticates it: start the store on a file you trust. With a key, a file in clear that holds no entry is an
empty store. Lines that are not entries are left out, and a copy
of the file is then kept beside it, named in a `WARN`.

## Using a model in a service

```typescript fragment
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

```typescript fragment
import { Post } from "./models/Post";

// Query via model repository
const { results } = await Post.getRepository().query(
  `status = 'published' AND viewCount >= 100 ORDER BY createdAt DESC`
);

// Get one by primary key, to read it
const post = await Post.ref("hello-world").get();

// Get it to change it: save() writes what changed
const editable = await Post.ref("hello-world").getForUpdate();
editable.title = "Updated Title";
await editable.save();
```

## Available store backends

| Package           | Store class     | Backend                                                        |
| ----------------- | --------------- | -------------------------------------------------------------- |
| `@webda/core`     | `MemoryStore`   | In-memory (dev/test)                                           |
| `@webda/mongo`    | `MongoStore`    | MongoDB                                                        |
| `@webda/postgres` | `PostgresStore` | PostgreSQL (JSONB, on `@webda/sql`)                            |
| `@webda/sqlite`   | `SQLiteStore`   | SQLite on `node:sqlite`, in memory or a file (on `@webda/sql`) |
| `@webda/aws`      | `DynamoStore`   | Amazon DynamoDB                                                |
| `@webda/fs`       | `FileStore`     | Local filesystem                                               |

## Moving the data to another store

`Webda/MigrationStore` copies the objects of a store into another one while the application runs, for a change of
database without a maintenance window.

```json title="webda.config.json"
{
  "services": {
    "OldStore": { "type": "Webda/FileStore", "folder": "./data/posts", "models": ["MyApp/Post"] },
    "NewStore": { "type": "Webda/PostgresStore", "table": "posts", "models": ["MyApp/Post"] },
    "PostsMigration": {
      "type": "Webda/MigrationStore",
      "source": "OldStore",
      "target": "NewStore"
    }
  }
}
```

The `MigrationStore` takes the models of both stores, unless its own `models` names them:

1. While the migration is `PENDING`, `MIGRATING` or `VERIFYING`, the reads and the queries are served by `source`, and
   each write goes to both stores.
2. The [cluster leader](./Cluster.md) copies the existing objects in the background, by batches, then compares both
   stores (`verify`). The copy resumes where it stopped after a restart.
3. Once `COMPLETED`, the reads are served by `target`, and the writes still go to both. Replace the `MigrationStore` and
   `source` by `target` in the configuration at the next deployment.

| Parameter               | Type     | Default  | Description                                                                        |
| ----------------------- | -------- | -------- | ---------------------------------------------------------------------------------- |
| `source`                | string   | —        | Required. Store the objects are read from                                          |
| `target`                | string   | —        | Required. Store the objects are copied to                                          |
| `models`                | string[] | —        | Models to migrate. Default: the ones of `source` and `target`                      |
| `autoStart`             | boolean  | `true`   | Start or resume the copy in the background at `init()`, on the cluster leader      |
| `batchSize`             | number   | `500`    | Objects read and copied per batch                                                  |
| `verify`                | boolean  | `true`   | Compare the objects of `source` with `target` before the migration is `COMPLETED`  |
| `leaseDuration`         | number   | `300000` | Milliseconds of the Registry lease that the instance running the copy holds        |
| `statusRefreshInterval` | number   | `5000`   | Milliseconds after which the other instances read the state of the migration again |

The [parameters of every store](#parameters-of-every-store) apply too:

<!-- webda-parameters: core Webda/MigrationStore only=aggregationFallback,groupReads,maxGroups,slowQueryLogLevel,slowQueryMaxLength,slowQueryThreshold,strict,typeCheck -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `aggregationFallback` | "allow" \| "warn" \| "deny" | `"warn"` | What to do when an aggregation on this store cannot run natively and must stream every matching object through memory |
| `groupReads` | boolean | `true` | Read with one request the links and references to the models of this store that are resolved in the same tick |
| `maxGroups` | number | `10000` | Maximum number of groups an aggregation may produce without LIMIT (or in memory) |
| `slowQueryLogLevel` | "ERROR" \| "WARN" \| "INFO" \| "DEBUG" \| "TRACE" | `"WARN"` | Log level used for slow queries |
| `slowQueryMaxLength` | number | `1024` | Maximum length of the query string written to logs / events (longer queries are truncated) |
| `slowQueryThreshold` | number | `30000` | Duration in ms above which a query is considered slow. Set to 0 to disable slow query detection. |
| `strict` | boolean | `false` | Allow to load object that does not have the type data |
| `typeCheck` | object | — | Startup check of the stored types: one WARN listing the legacy, untyped and unknown types found |

<!-- /webda-parameters -->

```bash
webda migrate-store --action status   # state and counters, exit 1 when the migration is FAILED
webda migrate-store                   # run or resume the copy in this process (--batch 1000 for another batch size)
webda migrate-store --action force    # start again from the first object
```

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
