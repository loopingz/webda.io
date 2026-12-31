---
sidebar_position: 1
---

# Repositories

A **Repository** is the typed CRUD/query surface for a single model. It is the
canonical persistence API in Webda: application code interacts with persistence
through Repositories — never directly with [Stores](./Stores.md), which are
internal infrastructure that own a backend connection and produce Repositories.

Each model class has exactly one Repository, created and registered by the Store
that owns the model's backend.

## Reaching a Repository

Three equivalent paths — prefer the static model methods:

```typescript fragment
// 1. Static methods on the model (preferred)
const user = await User.create({ name: "Alice" });
const result = await User.query("name = 'Alice'");
const same = await User.ref(user.getUUID()).get();

// 2. The hook — when you need the Repository object itself
import { useRepository } from "@webda/core";
const repo = useRepository(User);
await repo.create({ name: "Bob" });

// 3. Inside a Service — Repositories are NOT @Inject-able; use one of the above.
```

> Configuring which backend stores a model is a [Store](./Stores.md) concern,
> declared in `webda.config`. App code does not name the store.

## CRUD operations

```typescript fragment
// Create
const post = await Post.create({ title: "Hello", status: "draft" });

// Read: the object cannot be saved
const fetched = await Post.ref(post.getUUID()).get();

// Read to change: save() writes the paths that changed
const editable = await Post.ref(post.getUUID()).getForUpdate();
editable.title = "Hello again";
await editable.save();

// Query (WebdaQL)
const drafts = await Post.query("status = 'draft' ORDER BY title ASC LIMIT 20");

// Patch attributes or nested paths, without reading
await Post.ref(post.getUUID()).patch({ status: "published", "meta.views": 0 });

// Delete
await Post.ref(post.getUUID()).delete();

// Iterate large result sets without paginating by hand
for await (const p of Post.iterate("status = 'published'")) {
  // ...
}
```

### Missing keys

`get()` on a key that does not exist throws a `ModelNotFoundError` (`@webda/models`, re-exported by `@webda/core`)
with every repository: its `key`, the code `NOT_FOUND` and the message `Not found: <key>`. It is a 404 for the
transports: a route or an action reading a key sent by a client answers `404`, GraphQL `NOT_FOUND`, MCP resource not
found. Webda 3 returned `undefined`: a check like `if (!item)` after `get()` is never reached.

```typescript fragment
// When a missing key is expected: the object, or null
const post = await Post.ref(id).getOrNull();
if (!post) {
  // create it, answer a default, ...
}
// When only its existence matters
if (await Post.ref(id).exists()) {
}
```

`getOrNull()` exists on a reference (`Model.ref(key)`) and on a link (`post.author`), where it also answers `null` for
a link that points to nothing. It reads the object once, and only a `ModelNotFoundError` becomes `null`: any other
failure is thrown.

`get()` and `getOrNull()` of a reference and of a link, and `Model.query()` / `Model.iterate()`, take a `hydrate`
option that loads the models behind the links with one read per linked model: see
[Loading the linked models](../../Modules/models/Relationships.md#loading-the-linked-models).

`WebdaError.isNotFound(err)` is true for a `ModelNotFoundError` and for a `WebdaError.NotFound`. A write on a missing
key (`patch`, `incrementAttributes`, ...) throws `StoreNotFoundError`, which is a `ModelNotFoundError` too: it answers
a request with a `404`. `create()` on a taken key throws `AlreadyExistsError` (`409`), and a write whose condition does
not hold `UpdateConditionFailError` (`412`), in every store.

### Reading several keys

`getMany(keys)` reads several objects by primary key and answers them in the order of the keys, with `undefined`
where `get()` would throw a `ModelNotFoundError`. A key given twice is answered with two objects.

```typescript fragment
const [first, missing, second] = await Post.getRepository().getMany(["p1", "nope", "p2"]);
// missing === undefined
```

| Store                       | One request reads                                     |
| --------------------------- | ----------------------------------------------------- |
| PostgreSQL, SQLite, MongoDB | 100 keys (`IN`)                                       |
| DynamoDB                    | 100 keys (`BatchGetItem`, asked again when throttled) |
| Firestore                   | 100 keys (`getAll`)                                   |
| Cosmos DB                   | 100 keys (bulk point reads)                           |
| Memory, File, Kubernetes    | one key: the objects are read one by one              |

The references and links **read in the same tick are grouped by themselves**: the `get()` of every `Model.ref(key)`
and of every link to one model, asked before the pending promises are settled, become one `getMany` of its
repository.

```typescript fragment
// One read of the users, not one per task
const owners = await Promise.all(tasks.map(task => task.owner.get()));

// Not grouped: each read waits for the previous one
for (const task of tasks) {
  await task.owner.get();
}
```

Nothing changes for the caller: each `get()` answers its own object, and the one whose target is missing, or whose
key is refused, rejects alone with the error it had before. A read alone in its tick is the `get()` of the repository.
Reads are grouped per repository, and only between callers of the same execution context and of the same
transaction. `repository.get(key)` itself is never grouped.

A transport that runs several operations for one request, each with its own context, groups their reads with
`shareReadGroup(operationContext, requestContext)`: GraphQL does, so the targets of the links of a list are still one
read of the store.

A store turns the grouping off with `groupReads`, which follows a change of the configuration:

```jsonc
{
  "services": {
    "auditStore": {
      "type": "MemoryStore",
      "models": ["MyApp/AuditEntry"],
      "groupReads": false
    }
  }
}
```

### Records of the model

A repository only reaches the records of its model and of its subclasses, by key as well as in queries. The record of
another model in the same table or collection is a missing key. The stored type comes from the class of the object,
never from its data. A record without type tells no model: every model reaches it by key, queries list it for the
first model of the table, and it stays without type when it is written.

A record whose type the application does not know, after its class was removed or renamed, is not a missing one: every
operation on its key throws an `UnknownStoredTypeError`, which names the `@WebdaAlias` to declare.

### Conditional writes

`update`, `patch`, `setAttribute`, `delete`, `removeAttribute` and `incrementAttributes` take a field and its expected
value. The write is applied only when the stored value is the expected one, else it fails with an error and changes
nothing:

```typescript fragment
await Task.ref(uuid).patch({ status: "running" }, "status", "queued");
```

- An `undefined` or `null` expected value means that the attribute is absent.
- `upsertItemToCollection` and `deleteItemFromCollection` check a field of the item at the given index. A condition
  never holds without the index of an existing item.
- Among concurrent writes with the same condition, one is applied. The check and the write are a single request in the
  SQL, MongoDB and DynamoDB stores, a transaction in Firestore, and a write conditioned on the version read in Cosmos DB
  and Kubernetes. The memory store is atomic within its process. The file store is not atomic between processes.
- On Kubernetes, a write changing both `spec` and `status` sends two requests: the condition covers the `spec`, then
  the `status` follows.

A new store checks this contract with `checkConditionalWrites`, `checkModelIsolation`, `checkSecondKeys` and
`checkStoredTypes` of `@webda/core/lib/test`. It implements `storedTypeAt` and `discardRow` for the last two.

### Protecting attributes from an older copy

The `save()` of an [editable model](../../Modules/models/Lifecycle.md#reading-and-saving) writes the paths it changed.
The `save()` of a new object, a `PUT`, a GraphQL update and `saveWhole()` write the whole object: when two requests
changed the same record, the last one writes over the other, even in the attributes it did not change. A model lists
the attributes for which this must not happen, like a balance, a right or a counter:

```typescript fragment
class Account extends User {
  static WriteProtectedAttributes = [...User.WriteProtectedAttributes, "_balance"];
}
```

A listed attribute is left out of the write of the whole object while it holds the value that was read, or last written
by this object. When the object changes it, it is written.

- The list is inherited. `User`, `SimpleUser` and `Ident` protect their credentials, second factors, keys, counts of
  attempts, roles, groups, emails and proofs: start from the list of the parent, as above.
- **Nothing is protected without a list**: the last whole write wins, for every attribute. This stays true for the
  attributes that are not in the list.
- A list or an object is one attribute. Two objects that both change the same listed attribute still replace each other:
  use `saveWhen` below, or an atomic update such as `incrementAttributes`.
- `patch()` writes the attributes it is given and `Repository.update()` replaces the whole record: both write the listed
  ones too. A record that was deleted is created again, whole.
- List the attributes that the code sets, with their name in the class. One for which `toJSON()` gives another value,
  because it computes, seals or masks it, is written by every save: it is not protected.
- A default value or a correction made by `load()`, such as an email put in lower case, is not a change: the record keeps
  the former value until the code sets another one, and a query on the corrected value does not find it. Store such a
  correction with `markChanged`. Do not list an attribute with a random default, set it when the object is created.
- The File store has no lock between processes: use another store when several of them write the same records.

`markChanged(object, names)` makes the next save write listed attributes that hold the value that was read, for a value
that must be stored whatever happened meanwhile, such as a counter to clear.

`saveWhen(object, field, expected)` saves only if the stored record still holds a value, in one atomic write, and throws
like a conditional write otherwise. The field may be nested (`"address.city"`) and `undefined` means that it is absent.
Give a list of fields and the list of their values to check several at once: `patch()` takes the same conditions.

```typescript fragment
import { saveWhen } from "@webda/core";

const order = await Order.ref(uuid).getForUpdate();
order.status = "shipped";
await saveWhen(order, "status", "paid");
```

### Replacing one stored string

`compareAndSet(key, path, expected, value)` replaces one string of a stored object, at any depth, only if the object
still holds `expected`, in one atomic operation of the store. It answers `true` when it was replaced, `false` when the
object is gone or holds something else, and `undefined` when the store cannot do it atomically for that path: nothing
was written in the last two cases.

```typescript fragment
await useRepository(Post).compareAndSet(id, ["settings", "token"], readToken, newToken);
```

It is meant for a rewrite that keeps the meaning of the object, such as encrypting a value again with another key: no
event fires and the `@updatedAt` attribute does not move. The Memory, File, SQL, MongoDB, DynamoDB, Firestore, Cosmos DB,
Kubernetes and Valkey stores implement it. The FileStore is atomic within one process only. A `MigrationStore` answers
`undefined`: finish the migration first. A store of your own that extends `MemoryRepository` or `AbstractRepository`
answers `undefined` until it implements it.

### Accepted keys

A primary key is the text a store builds a file name, a row key or a document id from. Every store refuses to create
an object, with an `InvalidKeyError` answered as a `400` (`INVALID_KEY`), under a key that:

- is empty, or a number that is not finite;
- holds a control character (`U+0000`-`U+001F`, `U+007F`-`U+009F`, `U+2028`, `U+2029`) or is not well-formed
  Unicode;
- is longer than 512 bytes once stored (`MAX_KEY_LENGTH`, the fields of a composite key joined).

An object that already exists under such a key can still be read, changed and deleted. When nothing is stored under it,
these operations answer the same `400`.

A key field is a string, a number, a boolean, a bigint, a `Date` or a relation (`ManyToOne`), stored as its text. Every
operation refuses anything else, an array or another object, which its own `toString` would turn into text.

The check runs before any event is emitted. A store adds the limits of its own medium: `FireStore` refuses a key
holding `/`, the keys `.` and `..` and the reserved `__name__` form; `KubernetesStore` only accepts resource names.

### Bulk statements

`deleteMany` and `updateMany` run a WebdaQL `DELETE` / `UPDATE` statement and return the number of objects
affected (`query()` and `iterate()` only take a filter):

```typescript fragment
await useRepository(Post).deleteMany("DELETE WHERE status = ? LIMIT 100", ["spam"]);
await useRepository(Post).updateMany("UPDATE SET status = 'archived' WHERE createdAt < ?", [cutoff]);
```

They are bulk store operations: **no per-object event below fires, and no hook, validation or `canAct` runs**.
Code that lets a client trigger them must check permissions itself. See
[Statements](../../Modules/ql/Statements.md).

### Query objects

`query()`, `iterate()`, the bulk methods and the stores' `find()` also take a parsed `Query` object. An object
built or changed by code is checked and parsed again from its text (`normalizeQuery` in `@webda/ql`): it must be
expressible in WebdaQL. Custom `Expression` subclasses, duck-typed filters (`{ eval }`), `Date` or object values,
`$`-prefixed or empty path segments and non-integer LIMITs are refused with a `WebdaQLError`; pass a `Date` as its
ISO string.

## Aggregation

`Model.aggregate()` (or `useRepository(Model).aggregate()`) groups and summarizes objects without loading them in
application code:

```typescript fragment
const { rows, native } = await Task.aggregate(
  {
    filter: "completed = ? AND owner.uuid = ?", // WebdaQL filter, no ORDER BY / LIMIT / OFFSET
    groupBy: ["status", "owner.uuid"], // dotted paths; omit for one global row
    metrics: {
      n: { count: "*" }, // count: "*" or a path (non-null values)
      tags: { countDistinct: "tag" },
      total: { sum: "points" }, // sum / avg: numeric paths only
      mean: { avg: "points" },
      first: { min: "createdAt" },
      top: { max: "points" }
    },
    orderBy: [{ key: "total", direction: "DESC" }], // a groupBy path or a metric alias
    limit: 10
  },
  [false, user] // parameters of the filter, like query()
);
// rows: [{ status: "open", "owner.uuid": "u1", n: 4, tags: 2, total: 13, mean: 3.25, first: "2026-01-05T10:00:00.000Z", top: 5 }, ...]
// native: false when the in-memory fallback ran
```

Rows are flat: group paths are keys as written (`"owner.uuid"`), metrics are keys by alias. Rows are typed from the
model: a group key keeps its attribute type, `count` / `countDistinct` / `sum` are numbers, `avg` is `number | null`.

Semantics, identical on every store:

- `null` and missing values form one group (key `null`); `count(path)`, `countDistinct`, `sum`, `avg`, `min` and
  `max` skip them. `sum` and `avg` also skip non-numeric values.
- Without `groupBy`, exactly one global row is returned, even when nothing matches; with `groupBy`, no match means no
  row. Over no value, `count` and `sum` are `0`, `avg`, `min` and `max` are `null`.
- An array group key groups by the whole value (no unwinding). `min` / `max` compare like `orderBy` below, so `max`
  over `5` and `"b"` is `"b"`.
- `Date` attributes come back as ISO strings, in group keys and `min` / `max` results.
- Ordering: `null` first in `ASC` (last in `DESC`), then numbers, then strings in code unit order (`"B" < "a"`).
  Booleans and objects are ordered in a backend-defined way, and so are ties and the rows kept by a `limit`
  without `orderBy`: order on a unique key when it matters.

Store parameters:

| Parameter             | Default  | Meaning                                                                                                          |
| --------------------- | -------- | ---------------------------------------------------------------------------------------------------------------- |
| `aggregationFallback` | `"warn"` | When the store cannot aggregate natively: `allow` runs in memory, `warn` also logs once per shape, `deny` throws |
| `maxGroups`           | `10000`  | Most groups an aggregation may produce without `limit`; the in-memory fallback applies it even with a `limit`    |

Memory, File, PostgreSQL and MongoDB aggregate natively (`native: true`). Other stores (DynamoDB, Firestore, …)
stream every matching object through the in-memory engine (`native: false`), under `aggregationFallback`.

Errors are `AggregationError`s with a `code`: `AGGREGATION_NOT_NATIVE` (fallback denied) and
`AGGREGATION_TOO_MANY_GROUPS` (more than `maxGroups` groups). An invalid spec throws a `WebdaQLError`.

WebdaQL also parses the same request as a `SELECT … GROUP BY` statement, see
[Statements](../../Modules/ql/Statements.md#aggregation-select--group-by).

## Count

`Model.count()` (or `useRepository(Model).count()`) counts the objects matching a filter, natively on Memory, File,
PostgreSQL, SQLite and MongoDB, otherwise in memory under `aggregationFallback`. `max` caps the count:

```typescript fragment
await Task.count("status = ?", ["open"], { max: 10000 }); // { value: 1234, relation: "eq", native: true }
```

`ORDER BY`, `LIMIT` and `OFFSET` are ignored. Clients get a permission-safe total through the query `count` option,
see [Query totals](./Query-Total.md).

## Slow queries

Webda monitors query execution times across all repositories and logs warnings whenever a query exceeds a configurable threshold.

### Configuration

Slow query detection is configured per-store in `webda.config`:

```json
{
  "services": {
    "default": {
      "type": "MemoryStore",
      "slowQueryThreshold": 5000,
      "slowQueryLogLevel": "WARN",
      "slowQueryMaxLength": 1024
    }
  }
}
```

| Parameter            | Default  | Description                                                                             |
| -------------------- | -------- | --------------------------------------------------------------------------------------- |
| `slowQueryThreshold` | `30000`  | Duration in ms above which a query is considered slow. Set to `0` to disable detection. |
| `slowQueryLogLevel`  | `"WARN"` | Log level used when logging slow queries (`"ERROR"`, `"WARN"`, `"INFO"`, `"DEBUG"`).    |
| `slowQueryMaxLength` | `1024`   | Maximum length of the query string written to logs / events (longer queries truncated). |

### Log format

When a query exceeds `slowQueryThreshold`, a log entry is emitted:

```text
Slow query on store default (MyModel, query) took 5120ms [42 results]: name = 'Alice'
```

Brackets include execution details when available:

- Result count: `[10 results]`
- Pagination: `[paginated]`
- Execution errors: `[error: Connection timeout]`

### Metrics & Events

- **Metrics**:
  - `<store>_queries`: Histogram tracking query durations with labels `operation` and `model`.
  - `<store>_slow_queries_total`: Counter incremented on every slow query with labels `operation` and `model`.
- **Events**:
  - Stores emit `Store.SlowQuery` with payload `{ operation, model, query, duration, count?, paginated?, error?, store }`.

## Events

Repositories emit typed events around every operation. Register listeners on the
Repository — the events fire whether the write came from `Model.create()`,
`useRepository(Model).create()`, or any other path.

| Pre-event       | Post-event       | Payload                                  |
| --------------- | ---------------- | ---------------------------------------- |
| `Create`        | `Created`        | `{ object_id, object }`                  |
| `Update`        | `Updated`        | `{ object_id, object, previous }`        |
| `Patch`         | `Patched`        | `{ object_id, object, patch, previous }` |
| `Delete`        | `Deleted`        | `{ object_id }`                          |
| `PartialUpdate` | `PartialUpdated` | `{ object_id, partial_update }`          |
| `Query`         | `Queried`        | `{ query, results, continuationToken? }` |
| `Aggregate`     | `Aggregated`     | `{ query }` / `{ query, rows, native }`  |

`Patch` carries the patch data as `object`. `Patched` carries the patched object as `object`, read back once the
patch is applied, and the patch data as `patch`. The keys of the patch data are attributes or dotted paths, as given
to `patch()` or computed by the `save()` of an editable model.

```typescript fragment
import { useRepository } from "@webda/core";

useRepository(User).on("Created", evt => {
  console.log("created", evt.object_id);
});
```

> The legacy aggregate `Store.*` events and the `Store`/`StoreParameters` types
> are `@internal`. New code listens on the Repository's typed events instead.

## Stored form

The JSON form of an object does not have its [critical attributes](../Models/Models.md#critical-attributes): they are
only part of what a store writes. A repository asks for that form with `withStoredForm` of `@webda/models` (also
exported by `@webda/core`), around the serialization of what it writes:

```typescript fragment
import { withStoredForm } from "@webda/models";

const stored = withStoredForm(() => JSON.parse(JSON.stringify(object)));
```

Inside the callback, `toJSON()` of a model or of a behavior, at any depth, adds its critical attributes. The callback is
synchronous: nothing else can serialize an object in that form meanwhile. The repositories of Webda do it. **A
repository of your own that serializes by itself must do it too**, for the objects it creates and saves and for the
values of `patch`, `setAttribute` and of the collections: without it, it stores an account without its password.
`checkCriticalAttributes` of the conformance checks of the stores tests a repository:

```typescript fragment
import { checkCriticalAttributes } from "@webda/core/lib/test/index.js";

await checkCriticalAttributes(Model => new MyRepository(Model, ["uuid"]));
```

## Interface

The `Repository<T>` interface (and its segregated sub-interfaces
`CoreRepository`, `Updatable`, `AtomicOperations`, `CollectionOperations`) live
in `@webda/models`. The interface is frozen — concrete implementations
(`MemoryRepository`, `PostgresRepository`, …) live in their Store packages.
