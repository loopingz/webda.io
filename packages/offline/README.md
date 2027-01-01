# @webda/offline module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/offline)](https://www.npmjs.com/package/@webda/offline)

[![GitHub Discussions](https://img.shields.io/github/discussions/loopingz/webda.io)](https://github.com/loopingz/webda.io/discussions)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-offline -->

[![Webda Offline and Versioning](https://i.ytimg.com/vi/flddyZOW6ZU/hqdefault.jpg)](https://www.youtube.com/watch?v=flddyZOW6ZU)
<!-- /webda-video -->

> Offline replicas of Webda models: clients sync query-scoped sets of objects, edit them offline and push them back.
> Conflicts are detected with a per-object revision (`_rev`) and merged client-side with `@webda/versioning`.

- Server: `SyncService` (`@webda/offline`)
- Client: `OfflineClient` (`@webda/offline/client`, runs in browsers, React Native, Electron and Node)

## Install

```bash
pnpm add @webda/offline
```

## Concepts

- **Scopes**: a client syncs `{ model, query }` sets, e.g. `{ model: "MyApp/Task", query: "owner = 'me'" }`. Every
  object is filtered by the model read permission (`canAct(ctx, "get")`).
- **Revisions**: synced models carry `_rev`, incremented by the `SyncService` on every write.
- **Change log**: the `SyncChange` model records each write; clients pull the changes after their cursor. Entries older
  than `retention` are pruned, a client with an older cursor resyncs its scopes.
- **Conflicts**: a push carries the revision the change was made on. When the server moved on, the client merges with
  `@webda/versioning`'s `merge3`: edits of different fields merge automatically, edits of the same value are conflicts.
  Multi-line strings merge line by line: only overlapping line edits conflict (`kind: "line"`).

## Server

```ts
import { CoreModel } from "@webda/core";
import type { Syncable } from "@webda/offline";

// src/task.model.ts
export class Task extends CoreModel implements Syncable {
  title: string;
  owner: string;
  _rev?: number;

  // What the read permission needs, see "What is kept of a deleted object"
  getTombstoneAttributes(): string[] {
    return ["owner"];
  }
}
```

`SyncService.init` fails when a listed model has no `_rev` attribute: implement `Syncable` on every synced model.

```jsonc
"sync": {
  "type": "Webda/SyncService",
  "models": ["MyApp/Task"],
  "retention": "30d"
}
```

| Parameter        | Default | Description                                                                                   |
| ---------------- | ------- | --------------------------------------------------------------------------------------------- |
| `models`         | `[]`    | Models to sync, each must implement `Syncable`                                                |
| `retention`      | `30d`   | Age of the pruned change-log entries, with what they keep of deleted objects                  |
| `resyncInterval` | `1d`    | Time after which a client is made to resync, see [below](#when-a-client-is-not-told)          |
| `maxScopes`      | `20`    | Scopes accepted per request                                                                   |
| `maxQueryLength` | `1024`  | Length of a scope query                                                                       |
| `pageSize`       | `500`   | Change-log entries or objects per `Sync.Pull` / `Sync.Snapshot` page (caps the `limit` asked) |
| `maxMutations`   | `100`   | Mutations accepted per `Sync.Push`: keep it at least the clients' `pushBatchSize`             |
| `overlap`        | `5s`    | Window re-read by the next pull, covering clock skew between servers                          |
| `watchDebounce`  | `250`   | Debounce of the `Sync.Watch` hints, in ms                                                     |
| `watchKeepAlive` | `25000` | Heartbeat interval of an idle `Sync.Watch`, in ms (`0` disables them)                         |

A pull that reads several pages keeps, in its cursor, the point `overlap` before its first page that reached the
window: the page that ends the pull brings the cursor back there, so a change whose write ended after a page went past
it is sent by the next pull. A full page always moves the cursor forward.

Durations (`retention`, `resyncInterval`, `overlap`) are `<integer><unit>` with the unit `ms`, `s`, `m`, `h` or `d`
(`parseDuration`).
The `Sync.Watch` heartbeats (`{ cursor, heartbeat: true }`, ignored by clients) let the transport notice a closed client
and release its watcher; keeping the stream open through proxies is the REST transport's own keep-alive.

Map `Webda/SyncChange` to a store like any model. Operations: `Sync.Pull`, `Sync.Snapshot`, `Sync.Push`, `Sync.Watch`
(`POST /sync/pull`, `/sync/snapshot`, `/sync/push`, `/sync/watch`), subject to operation permissions and IAM policies.

The `continuationToken` of a snapshot is opaque: it is bound to the scope and the user and expires after an hour, like the
one of a query. An invalid one is a `400`, and the snapshot starts again. The deltas of a `Sync.Push` share the
[limits](../versioning/README.md#limits) of `@webda/versioning`: a mutation past them is rejected with `INVALID`.
The routes are relative to the REST transport `url`: with `"url": "/api/"`, they are `/api/sync/...` and the client
`baseUrl` must end with `/api`.

### The store of the change log

A pull reads the change log once per model of its scopes, with `subjectModel = ? AND seq > ? ORDER BY seq ASC`, and a
push looks a mutation up with `mutationId = ?`. Give the store of `Webda/SyncChange` the indexes that answer them, or
it reads the log for each of them:

| Store                            | To declare                                                                                                                                                                        |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SQL, Mongo                       | an index on `subjectModel` then `seq`, another on `mutationId`                                                                                                                    |
| DynamoDB                         | the global indexes `{ "key": "subjectModel", "sort": "seq" }` and `{ "key": "mutationId" }`, in `globalIndexes` too                                                               |
| Firestore                        | the composite index on `subjectModel` and `seq` ascending, in `compoundIndexes` too: `{ "subjectModel": "asc", "seq": "asc" }`                                                    |
| Cosmos DB                        | nothing with the default indexing policy, which indexes every attribute; a container with a policy of its own indexes `/value/subjectModel`, `/value/seq` and `/value/mutationId` |
| Memory, file, Valkey, Kubernetes | nothing can be declared: these stores read and sort the whole log for each pull, see below                                                                                        |

The change log of a pull is read within the
[limits of a client query](../../docs/pages/Modules/core/Stores.md#work-done-for-a-client-query) (`maxItems`, `maxTime`), shared by the
models of its scopes. A store that has to read the log stops there: the page is then shorter and has a next one
(`hasMore`), and a pull that reaches no entry within the limits fails with `SYNC_LOG_SCAN` instead of reading the whole
log.

A store that sorts the log itself (memory, file, Valkey, Kubernetes, DynamoDB or Firestore without the index) reads all
of it for each pull: once the log holds more than `maxItems` entries, every pull fails with `SYNC_LOG_SCAN`, and a
resync does not help since the log is read again. The log holds one entry for each write of a synced object during the
`retention` (30 days by default), and nothing else shortens it: keep such a store for a log that stays far below
`maxItems` (20 000 entries by default), with a shorter `retention` or a higher limit (`setScanLimits`), and use an
indexed store otherwise. The service warns once an hour, with `the store of Webda/SyncChange read … entries`, when a
pull made its store read more than half of `maxItems` entries beside the ones it returned.

A push looks each mutation up within the same limits. A store without index on `mutationId` reads the log for each
mutation; once it cannot read it within the limits, the server cannot tell whether the mutation was already applied:
the mutation is rejected with `BUSY`, the ones after it wait, and the same warning names `mutationId`.

The texts of a pushed mutation are sanitized with the rules of its model, like the input of the model's own
operations: an attribute tagged `@sanitize none` is kept as the client wrote it, `@sanitize html` and
`@sanitize markdown` follow their mode, the others are HTML-sanitized as text. A patch is applied as the client
computed it, then only the attributes it changed are sanitized. A synced model with a `@sanitize markdown` attribute
needs `micromark` and `micromark-util-decode-string` installed in the application, as for its own operations.

### What a client can read and write

A pushed mutation is the change the operations of the model would make, for the caller of the push:

- **create**: the input is the one of the create operation (read-only, server-only and protected attributes are
  removed), the parent it names must be readable by the caller, the model sets its server-managed attributes with
  `prepareCreate(context)` (the owner of an `OwnerModel`), then `canAct(context, "create")` is asked. The object keeps
  the key the client generated.
- **patch**: `canAct(context, "update")` on the stored object, only the attributes the caller may write are taken from
  the patch, a new parent must be readable, and the change is written by the `patch()` of the model. An attribute is
  replaced by its value, as with the patch operation of the model: a patch whose result has a key with a dot is
  rejected (`INVALID`), since the `patch()` of a model reads such a key as a path. What the caller cannot write below
  an attribute that holds an object (its `@serverOnly` and `@readOnly` properties) keeps its stored value.
- **delete**: `canAct(context, "delete")`, then the `delete()` of the model: a model that archives instead of deleting
  keeps its row. An object its model reports as `isDeleted()` is a missing one for the next mutations and is evicted
  from the clients.

The revision is the conflict rule: a patch or delete whose `baseRev` is not the stored `_rev` is a conflict, and the
first write the model makes to the object is conditional on that revision, so a change made meanwhile by somebody else
is not overwritten. A `patch()` or `delete()` override that starts with a write to an item of a collection
(`upsertItemToCollection`, `deleteItemFromCollection`) has no such condition: these methods only take a condition on
the item. The condition is applied by the store, on `incrementAttributes` as on the other writes of the object: every
store passes the same check of it (`checkConditionalWrites`).

A pull or a snapshot only tells a caller about objects it may read (`canAct(context, "get")`). A snapshot asks the
store for the scope and for the `getPermissionQuery(context)` of the model, as a query of the model does: with a
permission query that is not partial, a page of objects the caller cannot read gives no continuation token. Without
one, a full page of such objects still answers a token (and no object): it tells that as many objects match the scope.
A scope only filters on attributes the caller may read, so declare `getPermissionQuery` on a model whose number of
objects matching such a filter must stay unknown.

For a pull:

| The object                         | `Sync.Pull` answers                      |
| ---------------------------------- | ---------------------------------------- |
| readable, in a scope               | an upsert                                |
| readable, in no scope              | an eviction                              |
| deleted, and the caller could read | an eviction, see below                   |
| not readable, changed or deleted   | nothing: neither its content nor its key |

`Sync.Watch` does not check the read permission of each object: a hint is sent after any write to a watched model,
whether or not the caller may read the object. It holds a cursor, so the time of the write, and never a key or content.
A caller can learn that something of the model changed, when, and about how often. If that is sensitive, do not give
these callers the permission on the `Sync.Watch` operation: their clients still sync on `syncInterval`. A caller the
model operations do not let read a model gets no hint about it, see
[The rules of the model operations](#the-rules-of-the-model-operations).

### The rules of the model operations

When a `DomainService` exposes a synced model, a sync also asks the rules of the model operations it stands for, with
the code every transport uses: the feature flags, the `permission` of the operation, its `maxMfaAge`, the operation
authorizers (token scopes, IAM policies, `Fail2BanService`, your own), the `Webda.BeforeOperation` listeners and the
dry mode. They come on top of the rules of `Sync.Pull`, `Sync.Snapshot` and `Sync.Push` themselves, and of the ones of
the model (`canAct`, `@Restrict`) described above.

| Sync                                        | Operation asked                                          |
| ------------------------------------------- | -------------------------------------------------------- |
| `create` mutation                           | `<Model>.Create`                                         |
| `patch` mutation                            | `<Model>.Patch`, `<Model>.Update` for a model without it |
| `delete` mutation                           | `<Model>.Delete`                                         |
| Pull and snapshot, each model of the scopes | `<Models>.Query` and `<Model>.Get`                       |
| Watch, each model of the scopes             | `<Models>.Query` and `<Model>.Get`, when it opens        |

The operation is the one the `DomainService` registered for the model, whatever its id. Nothing is asked for a model no
service exposes: it syncs with the rules of `Sync.*` and of the model only, and so does an application with no rule on
its model operations.

A model that has operations is written through them only: a mutation whose operation the service did not register (a
model whose actions do not include `delete`, for example) is rejected with `FORBIDDEN`,
`Operation <op> is not available on <model>`, as with `@Restrict`, and nothing is sent for it. Reads are not closed this
way: a model without `<Models>.Query` or `<Model>.Get` is read with the rules of the model. To close an action of a model
on every transport, sync included, use `@Restrict`.

A token with a scope needs the model operations next to the sync ones, for example `Sync.* Task.* Tasks.Query`.

#### Push

Each mutation goes through its operation in three steps:

1. **Before anything is read**, what does not depend on the input: the feature flags, the `permission`, the second
   factor, and the authorizers declared with `needsInput: false`. The others are asked in probe mode ("could this caller
   call it with some input?"). This step is asked **once per operation and request**, whatever the number of
   mutations: an authorizer that counts the calls counts one per operation in a push.
2. The checks of the mutation, as before: `canAct`, the links, the validation, the revision.
3. **Right before the write**, with the input: the authorizers that read the input, for each mutation, then the
   `Webda.BeforeOperation` listeners, then the dry mode. The input holds the key fields and what is written: the
   sanitized input of a create, the attributes a patch changes (with `_rev`), only the key for a delete. This step is
   skipped when no authorizer reads the input.

| The operation                                                | The mutation                                                                                    |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| is refused (permission, second factor, authorizer, listener) | is rejected with `FORBIDDEN` and the message of the refusal                                     |
| asks the caller to come back later (`429`, a fail2ban ban)   | is rejected with `BUSY` (`refused: true`) and the message of the error; the next have no result |
| is turned off by a feature flag                              | is rejected with `FORBIDDEN`, `Operation <op> is not available on <model>`, as with `@Restrict` |
| runs dry (`dryRun.enforce`)                                  | passes every check, is not written, and is rejected with `DRY_RUN`                              |

The other mutations of the request are handled. The `dryRun` mode of the operation is not read: a mutation is never
run by a method that handles the dry mode itself.

Each mutation that has a result is reported as a call of its operation, on the context of the push
(`context.getExtension("operation")` is `Sync.Push`, the `operationId` of the event is the model operation):

- `Webda.OperationSuccess` once it is applied, also with `dryRun: true` for one that ran dry, after
  `Webda.OperationDryRun`;
- `Webda.OperationFailure` when it is rejected or a conflict. Its error is a `Forbidden`, a `NotFound`, a `Conflict`
  (conflict, `KEY_IN_USE`), a `BadRequest`, or the error an authorizer or a listener threw (`TooManyRequests` for a
  ban);
- `Webda.OperationRefused` when a rule of the operation refused it: once per request for the first step, for each
  mutation for the third;
- `Webda.OperationDisabled`, once per operation and request, and no failure, as for a call of a disabled operation.

The events carry the `subject` (model and key) and the `arguments` with their secrets masked: the input of a create,
the key then the attributes written for a patch, the key for a delete. The `AuditService` records one entry per
mutation next to the one of `Sync.Push`, and the rules of `Fail2BanService` on the model operations count each
mutation. Nothing is sent for a malformed mutation, for the replay of a mutation a previous request applied, for a
mutation left for the next request, nor for the delete of an object that is already gone.

#### Pull and snapshot

For each model of the scopes, `<Models>.Query` is asked as in the first step above, then by the authorizers that read
the input with `{ query }`, the query of each scope. `<Model>.Get` is asked once per model, without a key: the objects
are not submitted one by one to the authorizers. A rule that depends on the object belongs to `canAct` and
`getPermissionQuery`.

A refusal fails the whole request with the error of the model operation: `404` for an operation a feature flag turns
off, `403`, the error that asks for the second factor, or the error an authorizer threw (`429` for a caller fail2ban
banned). `Webda.OperationRefused` then `Webda.OperationFailure` are sent for the model operation. A read that is
allowed sends nothing for the model operations: the audit has the entry of `Sync.Pull` or `Sync.Snapshot`.

`Sync.Watch` reads no object. It asks the same operations before it gives its stream, and fails the same way: a
caller that may not read a model is not told when it changes, and the refusal is the error of the call on every
transport (an HTTP error, the error of a GraphQL subscription), not a stream that opens and ends. An authorizer that
counts the calls counts one `<Models>.Query` and one `<Model>.Get` per model each time a watch connects. While the
stream is open, the two operations are asked again each time its authorization is renewed, with `renewal: true` and
without events: a caller that loses the right to read a model loses its watch, as it would lose a stream of that
model.

#### Cost

The model operations are found in one pass over the registered operations per request. No store is read for these
rules by the service: a push of 90 mutations makes the same repository calls with and without them, and what an
authorizer or a listener costs is paid once per operation, or once per mutation when it reads the input.

### What is kept of a deleted object

Only the callers that could read an object are told that it was deleted. The service has to ask the read permission
after the delete, so the model says which attributes it needs with `getTombstoneAttributes()`:

```ts fragment
export class Task extends CoreModel implements Syncable {
  // ...
  static canAct(context, action, task) {
    return !task || task.owner === context.getCurrentUserId();
  }

  // What canAct(context, "get") reads: ["_user", "public"] for the permission of an OwnerModel, [] when it reads nothing
  getTombstoneAttributes(): string[] {
    return ["owner"];
  }
}
```

The entry of the delete in `Webda/SyncChange` keeps the primary key and these attributes, and nothing else. It is never
sent to a client. The attributes must hold JSON values: a `Map` or a `Set` is not kept, and an error is logged.

**A model without `getTombstoneAttributes()` keeps nothing and its deletes are told to nobody at once**: the service logs
a warning at start, and the clients drop the object when they resync.

The permission is asked on an object that only has the kept attributes. Any other access refuses the caller: another
attribute, a list of the attributes (`Object.keys`, a spread, `for...in`), `toJSON()`, `toDTO()` or a write. The service
then logs a warning, once for each access, that says what the permission used.

Two things are outside of this protection, because the object is not what the permission uses:

- a permission that reads the object again from the store (`object.ref().get()`, `refresh()`, a query), or reads data
  deleted with it, gets what the store answers after the delete, which is nothing;
- a permission that catches errors and then accepts can hide an error that is not a refused access, such as the one of a
  missing object, of `structuredClone(object)` or of a `#private` field.

In `canAct(context, "get")`, read the attributes of the object only, and refuse in a `catch`.

### When a client is not told

A client is not told about an object it may no longer read, about a delete made with `deleteMany`, and about a delete
that has nothing kept: the model has no `getTombstoneAttributes()`, its permission uses something else, or `forget` was
called. The client keeps its copy until it resyncs.

The server makes each client resync at the latest `resyncInterval` (`1d` by default, at least `10m`) after its previous
resync, however often it pulls. Each resync comes at a random time in the second half of the interval, so the clients
do not resync together. A client that is offline drops these copies when it connects again.

A resync reads every object of the scopes again. With the default interval, count up to two resyncs per client and per
day: 1000 clients with 500 objects each are at most a million reads, and permission checks, per day. A shorter interval
removes the copies sooner and costs more reads.

### Erasure requests

The entries of the deletes are removed after `retention`. To remove what they keep at once, call `forget` after the
delete, from server code:

```ts fragment
await useService("sync").forget("MyApp/Task", uuid); // or the key object of a composite key
```

Give the synced model, also for an object of a subclass. The entries stay with the primary key until `retention`, so do
not use personal data as a key. The clients that had not pulled since the delete are no longer told about it: they drop
their copy at their next resync, within `resyncInterval` for a connected client. To have most of them drop it sooner,
let them pull before you call `forget`.

### Scope queries

A scope query is a WebdaQL filter, empty to sync the whole model. Requests are rejected with a `400` when there is no
scope, more than `maxScopes`, a model the service does not sync, a query longer than `maxQueryLength`, a syntax error,
a `DELETE` / `UPDATE` statement or a field list, a field that is not in the output schema, or a `LIMIT`, `OFFSET` or `ORDER BY`.

A scope query is not HTML-sanitized (comparisons with `<` and `>` work); the server sanitizes its string literals
like the attribute they are compared with, so `title = 'R&D'` matches the text a client pushed as `R&D`. The client
evaluates the same query on its local replica as it is written, against the stored values.

### Production notes

- Index `SyncChange.seq` (every pull is a range query on it) and `SyncChange.mutationId` (every push looks its mutation
  up to answer a replay) in the store backing `Webda/SyncChange`.
- Each write to a synced model costs one `SyncChange` insert. Each update or patch also costs an extra read to compute
  the next `_rev`, each delete an extra read to keep what the permission needs, and each partial update without an increment (e.g.
  `removeAttribute`) an extra `incrementAttributes` write to bump it.
- `_rev` restarts at 1 when a key is deleted and created again: clients always load the object a pull or snapshot
  returns, whatever its revision.
- Retention is computed from the clock at every pull: a cursor older than `retention` resyncs on every instance, whichever
  of them pruned. A failing prune is logged and retried hourly.

## Client

```ts fragment
import { OfflineClient, IndexedDBStorage, HttpTransport } from "@webda/offline/client";

const client = new OfflineClient({
  storage: new IndexedDBStorage("myapp"),
  transport: new HttpTransport({ baseUrl: "https://api.example.com", headers: async () => ({ Authorization: token }) }),
  scopes: [{ model: "MyApp/Task", query: "owner = 'me'" }],
  onConflict: "manual"
});
await client.start();

const tasks = client.collection<Task>("MyApp/Task");
await tasks.create({ title: "Write docs" });
// declared elsewhere: render
tasks.on("change", evt => render());
```

| Option          | Default                      | Description                                                           |
| --------------- | ---------------------------- | --------------------------------------------------------------------- |
| `storage`       |                              | Local storage, see [Storage and transport](#storage-and-transport)    |
| `transport`     |                              | Server access, see [Storage and transport](#storage-and-transport)    |
| `scopes`        |                              | Scopes to sync, see [Scopes](#scopes)                                 |
| `onConflict`    | `"manual"`                   | See [Conflicts](#conflicts)                                           |
| `syncInterval`  | `30000`                      | Milliseconds between automatic syncs, `0` disables the timer          |
| `primaryKeys`   | `["uuid"]` per model         | Key fields per model                                                  |
| `versioning`    | `{}`                         | `@webda/versioning` config (array identity, string strategies)        |
| `retry`         | `{ base: 1000, max: 60000 }` | Exponential backoff (ms) of failed syncs and of watch reconnections   |
| `pushBatchSize` | `100`                        | Mutations per push request, at most the server `maxMutations`         |
| `sealed`        |                              | Decrypt-on-read of sealed fields, see [Sealed fields](#sealed-fields) |

### Collections

`client.collection<T>(model)` reads and writes the local replica; every write is pushed on the next sync.

- `create(data)` adds an object, generating a `uuid` key unless you provide the key fields. It throws when the key
  already exists; re-creating an object deleted locally is an update.
- `patch(key, data)` merges fields. It throws when the object is missing or has an open conflict.
- `delete(key)`, `get(key)` (`undefined` when missing or deleted) and `query(filter)`, a WebdaQL filter evaluated on the
  local objects (every object when empty).
- `on("change", fn)` listens to this model's changes and returns an unsubscribe function. The event is
  `{ ref, object, origin }`, `object` being `null` on deletion and `origin` `"local"` or `"remote"`.

The client itself emits `change` (every model), `status`, `conflict` (a conflict left open) and `error`.

### Lifecycle

- `client.start()` syncs once, then on the `syncInterval` timer, on the browser `online` event and on every
  `Sync.Watch` hint. A failed sync is retried with an exponential backoff. The watch stream reconnects with the same
  backoff (reset once a connection delivered an event); a `401`, `403` or `404` stops it and is emitted as `error`
  (polling goes on).
- `client.stop()` clears the timers, aborts the watch stream and removes the `online` listener.
- `client.sync()` pushes then pulls; concurrent calls share one run. When the server refuses the push (any non-network
  status, e.g. `403` for a read-only user) the pull still runs, then the push error is thrown.
- `client.status` is `idle`, `syncing`, `offline` or `error`; every change is emitted as `status`, every failure as
  `error`. `offline` is set for errors without a status (network failures, but also a failing local storage), `error`
  for server refusals. An `error` status recovers by itself on the next successful sync: fix the cause (sign in again,
  grant the permission...) and call `client.sync()` or wait for the retry.
- A pull resyncs at most once: a server whose resync cursor is itself too old (a retention shorter than its own
  overlap, a broken proxy...) makes the sync fail with a `ResyncLoopError` (status `500`, reported as `error`) after
  one snapshot pass instead of snapshotting every scope forever.

### Scopes

`client.setScopes(scopes)` replaces the scopes: the cursor is reset, the next sync resyncs every scope, and synced
records of models no scope covers any more are dropped (local changes are kept). Explicit scopes are persisted and win
over the constructor `scopes` across restarts, until the app is started with different constructor scopes: those then
replace them. Any change of the effective scopes, including a new app version shipping new constructor scopes, runs
the same resync.

### Records and keys

Local creates generate a `uuid` key on the client (or use the key fields you provide). The server keeps that key: a
create on a key already used by an object the user cannot read is rejected with `KEY_IN_USE`, so prefer random keys
over guessable ones. On a key used by a readable object, the create is a conflict.

Each local record has a state: `synced`, `created`, `dirty`, `deleted`, `conflict` or `error`. A mutation rejected by
the server (see [Push errors](#push-errors)) leaves the record in `error` with its `{ code, message }`; it is not pushed
again until it is edited (back to `dirty`) or discarded.

`client.discard(ref)` drops the local changes of an object (typically in `error` or `conflict` state) and goes back to
the last server value. A local create is forgotten, unless it was already sent: the server may hold it, so the next
sync deletes it there.

### Conflicts

`onConflict` is `"manual"` (default), `"server-wins"`, `"client-wins"` or an async function receiving the conflict and
returning the resolutions (a `Map`), or `"defer"` to leave it open. Open conflicts are emitted as `conflict`, listed by
`client.conflicts()` and settled with `client.resolve(ref, resolutions)`:

```ts fragment
for (const conflict of await client.conflicts()) {
  // conflict.result.conflicts: [{ path: "/title", kind: "value", base, ours, theirs }]
  await client.resolve(conflict.ref, new Map([["/title", { choose: "ours" }]]));
}
```

A conflict `kind` is `value`, `line` (multi-line string), `array-item` or `delete-modify`. A resolution is
`{ choose: "ours" | "theirs" | "base" }`, `{ value }` or `{ text }` (the edited text of a `line` conflict, e.g. rendered
with `toGitMarkers` from `@webda/versioning`). `resolve()` throws unless every conflict path has a resolution.

A whole-object conflict (`delete-modify`: deleted on one side, edited on the other) has the path `""`:
`{ choose: "ours" }` keeps the local version (re-creating or re-deleting it), `{ choose: "theirs" }` accepts the server
side. Editing an object that no longer exists on the server is such a conflict; deleting it succeeds.

### Push errors

A rejected mutation carries one of these codes: `NOT_SYNCED` (model not handled by the service), `INVALID` (malformed
mutation, unknown op, or a delta that is malformed, does not apply to the object or is past the limits), `INVALID_KEY`,
`KEY_IN_USE` (create on an existing key the user cannot read), `NOT_FOUND` (an object the user cannot read:
indistinguishable from a missing one), `FORBIDDEN`, `VALIDATION` (model validation failed), `DRY_RUN` (the model operation runs dry, see
[The rules of the model operations](#the-rules-of-the-model-operations)), `BUSY` and `INTERNAL`. The
change stays in `error` until it is edited, deleted or discarded. When it was already edited or deleted while the refusal
was on its way, what it holds now is sent instead.

`BUSY` is temporary: the server had no time to parse a Markdown text, to validate the change, or to search the change log for the mutation (see [The store of the change log](#the-store-of-the-change-log)), or the caller is asked to
come back later (a `429`, as for a fail2ban ban). The client keeps the change, sends the others and
pulls, then `sync()` fails with a `ServerBusyError`, and a started client tries again after its `retry` delay.

- A change the server had no time for is in `error` after 5 attempts, counted across restarts; an edit starts the count
  again.
- A caller asked to come back later is not a fault of the change: the error of the mutation has `refused: true`, the
  change is never put in `error` for it and is sent again for as long as the refusal lasts. When the refusal gives a
  delay (the `Retry-After` header fail2ban sets for a ban that ends), the error carries it as `retryAfter`, in seconds:
  the change is not sent before it is over, even after an edit or a restart, `ServerBusyError.retryAfter` is the time
  left in ms, and a started client waits that long when it is more than its `retry` delay. The client waits 15 minutes
  at most, whatever the delay.

The server can also leave mutations without a result. The Markdown texts of a request share a
[limit](https://webda.io/docs/Concepts/Operations#input-limits): the push stops at the first mutation that is refused
only because the ones before it used this limit, and neither it nor the next ones are applied. The client keeps these
changes and sends them again in the same sync, with the same `mutationId` and in the same order. A text that is over a
limit by itself is a `VALIDATION` error. The first mutation of a push always has a result: when there is none, `sync()`
fails with a `PushStalledError`, and a started client tries again after its `retry` delay.

### Storage and transport

- `IndexedDBStorage(name, factory = globalThis.indexedDB)` persists the replica in an IndexedDB database (pass a
  `factory` where `indexedDB` is not global). `MemoryStorage` keeps it in memory only, for tests or ephemeral clients.
- `HttpTransport({ baseUrl, headers, fetch, paths })` calls the REST operations: `headers` is a sync or async function
  returning extra headers, `fetch` a custom `fetch` implementation and `paths` overrides the `pull`, `push`, `snapshot`
  or `watch` routes. `Sync.Watch` is read as a server-sent event stream.
- Other backends implement the exported `StorageAdapter` (records and metadata, `putRecords` must be atomic) and
  `Transport` (`pull`, `push`, `snapshot` and an optional `watch`) interfaces. A transport throws a
  `TransportError(status, message)`, with status `0` for network errors.

### Sealed fields

A [sealed field](https://webda.io/docs/Concepts/Models/SealedFields) (`SealedField` of `@webda/core`, marked
`"x-webda-sealed": true` in the model schema) is stored by the server as an envelope only the user devices can open. The
replica stores the same envelope; with the `sealed` option the collections open it on read with the user `KeyVault` of
`@webda/sealed-client`:

```ts fragment
import { isSealed, sealedFields } from "@webda/offline/client";

const client = new OfflineClient({
  ...options,
  sealed: {
    // From the model schemas: { "MyApp/Note": ["content"] }
    fields: { "MyApp/Note": sealedFields(noteSchema) },
    vault // the KeyVault, unlocked or not
  }
});
const note = await notes.get(uuid); // note.content is the plaintext while the vault is unlocked
// declared elsewhere: showLockedPlaceholder
if (isSealed(note.content)) showLockedPlaceholder(); // the vault is locked, or the value did not open
await notes.patch(uuid, { content: await vault.seal(value, { modelType: "MyApp/Note", uuid, field: "content" }) });
```

- `get` and `query` return copies whose sealed fields are opened: the plaintext lives in memory only, the local
  storage and the `change` events hold the envelope. While the vault is locked the envelope is returned as stored,
  `isSealed(value)` tells; a value that does not open (a key this vault does not hold) is kept sealed too and its error
  emitted as an `error` event.
- A filter is evaluated on the stored objects: a condition on a sealed field never matches, on the server either.
- Writes store envelopes: `create` and `patch` refuse a plaintext in a sealed field (`null` clears it). Seal with
  `vault.seal(value, { modelType, uuid, field })`; the pushed envelope must be sealed to the active key of the
  recipient, as `<Model>.<Field>.Set` checks.
- The envelope is bound to its record: `uuid` of the AAD is the single key field, or the fields of a composite key
  joined with `_` (the default model separator, `_` and `%` inside a field written `%5F` and `%25` as the server
  does); `uuidOf(model, pkFields, object)` overrides it, and is needed for a model with another separator.

## Encrypted local replica

`EncryptedStorage` wraps any `StorageAdapter` and encrypts the record data at rest with a random AES-256-GCM data key.
The data key is stored only wrapped (AES-KW), once per `KeyProvider`. `PasskeyKeyProvider` derives the wrapping key
from a passkey through the WebAuthn PRF extension, so the replica can only be read after the user verifies with the
passkey.

```ts fragment
import {
  OfflineClient,
  IndexedDBStorage,
  EncryptedStorage,
  PasskeyKeyProvider,
  HttpTransport
} from "@webda/offline/client";

const storage = new EncryptedStorage(new IndexedDBStorage("myapp"));
const provider = new PasskeyKeyProvider({ credentialId, label: "myapp-v1" });

// Prompts the user; the client is created only once the storage is unlocked
await storage.unlock(provider);
const client = new OfflineClient({ storage, transport, scopes });
await client.start();

// When the data is closed (sign-out, idle timeout...)
client.stop();
storage.lock();
```

While the storage is locked reading or writing records fails with an `EncryptedStorageError` (`LOCKED`). Other codes are
`DECRYPT` (wrong key or tampered data), `NO_KEY` (no wrapped key for this provider), `LAST_PROVIDER` and `RESERVED`
(the `__encryption.` meta namespace belongs to the storage).

### Registering a passkey

Create the credential with the PRF extension, then keep its credential id (base64url) for the provider:

```ts no-check
const cred = await navigator.credentials.create({
  publicKey: {
    /* rp, user, challenge, pubKeyCredParams... */
    authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
    extensions: PasskeyKeyProvider.prfRegistrationExtension("myapp-v1")
  }
});
```

The first `unlock(provider)` on an empty storage generates the data key and wraps it for that provider. The same
`label` must be used at registration and at every unlock: it is the PRF input and the HKDF `info`.

### Several passkeys

A device can accept several passkeys (a second authenticator, a backup). While unlocked, add or remove providers:

```ts fragment
await storage.addProvider(new PasskeyKeyProvider({ credentialId: other, label: "myapp-v1" })); // prompts for `other`
await storage.removeProvider("passkey:" + other);
await storage.providers(); // ids of the registered providers
```

`removeProvider` refuses to remove the last provider (`LAST_PROVIDER`), so the data cannot be locked away by mistake.

### Recovery

The local data is a replica of the server. If every provider is lost, nothing can be recovered locally: call
`storage.clear()` (allowed while locked, it removes the records, the wrapped keys and the sync metadata), register a new passkey,
`unlock` it and let the client resync.

### Limits

- Only record data is encrypted. Record ids, model references and states (synced, pending, conflicted...) remain readable
  by anyone with access to the IndexedDB database.
- The data is in clear in memory while the storage is unlocked. Locking drops the data key, but cannot wipe memory
  already handed to the application.
- A `KeyProvider` must return a non-extractable AES-KW `CryptoKey`, so the key-encryption key never leaves the browser's crypto layer.
- PRF support varies between browsers, platforms and authenticators. Check `await PasskeyKeyProvider.isSupported()`
  and fall back when it is false, for example to online-only with no local replica. A `false` is not final on every
  browser, as `unlock` is the authority and throws `PasskeyKeyProviderError` (`PRF_UNSUPPORTED`).
- A user cancel currently surfaces as the browser's `NotAllowedError`, not as a `PasskeyKeyProviderError`.

## Limitations

- `_rev` is strictly checked only on `Sync.Push` writes. Concurrent non-push server writes may produce a duplicate
  revision number; data is not lost, as pull compares content and push applies deltas onto the current server object.
- Removing an attribute offline is applied by patching it to `undefined`. This is verified on the memory store only:
  other stores may handle `undefined` in a patch differently.
- Offline creates keep their client-generated key.
- `deleteMany` / `updateMany` emit no per-object event: call `syncService.touch(model, keys)` or clients only see those
  changes after a resync. A delete reported by `touch()` is only seen after a resync: nothing tells who could read the
  object.
- A client keeps the last copy of an object it may not read anymore until its next resync.
- `Sync.Watch` hints only cover writes on the same server instance; polling keeps clients correct.
- No relation following, binary attachments or cross-object transactions.

<!-- README_FOOTER -->

## Sponsors

<!--
Support this project by becoming a sponsor. Your logo will show up here with a link to your website. [Become a sponsor](mailto:sponsor@webda.io)
-->

Arize AI is a machine learning observability and model monitoring platform. It helps you visualize, monitor, and explain your machine learning models. [Learn more](https://arize.com)

[<img src="https://webda.io/img/sponsors/arize.svg" width="200">](https://arize.com)

Loopingz is a software development company that provides consulting and development services. [Learn more](https://loopingz.com)

[<img src="https://webda.io/img/sponsors/loopingz.png" width="200">](https://loopingz.com)

Tellae is an innovative consulting firm specialized in cities transportation issues. We provide our clients, both public and private, with solutions to support your strategic and operational decisions. [Learn more](https://tellae.fr)

[<img src="https://webda.io/img/sponsors/tellae.svg" width="200">](https://tellae.fr)
