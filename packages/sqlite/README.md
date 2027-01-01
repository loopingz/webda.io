# @webda/sqlite module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/sqlite)](https://www.npmjs.com/package/@webda/sqlite)

[![GitHub Discussions](https://img.shields.io/github/discussions/loopingz/webda.io)](https://github.com/loopingz/webda.io/discussions)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-sqlite -->
[![Webda SQLite](https://i.ytimg.com/vi/BtnOQnYbzTk/hqdefault.jpg)](https://www.youtube.com/watch?v=BtnOQnYbzTk)
<!-- /webda-video -->

[![npm](https://img.shields.io/npm/v/@webda/sqlite)](https://www.npmjs.com/package/@webda/sqlite)

`Webda/SQLiteStore`, `Webda/SQLiteQueue` and `Webda/SQLitePubSub` on Node's built-in `node:sqlite`
(built into the Node versions Webda supports, no third-party dependency). Without a `persistence` block the database lives in memory and is lost
on `stop()`, like `MemoryStore`; with `persistence.path` it is a single durable file.

| Need                                                                             | Pick                          |
| -------------------------------------------------------------------------------- | ----------------------------- |
| Throw-away data in tests, zero setup                                             | `MemoryStore` / `MemoryQueue` |
| A durable single file, WebdaQL pushed to SQL, queue and pub/sub on the same file | `@webda/sqlite`               |
| One JSON file per object you can read by hand                                    | `@webda/fs`                   |
| Several hosts, heavy concurrent traffic                                          | `@webda/postgres`             |

## Modes

- **Memory** (no `persistence`): one database per service, or one shared by the services giving the same
  `database.name` (store + queue + pubsub in a test).
- **File** (`persistence.path`, relative to the application directory): WAL journal by default, `synchronous`
  `NORMAL`; every committed write is durable, so there is no `delay` and no flush on `stop()`. Services of one
  process on the same path share one connection; other processes open their own.
- Differences from `MemoryStore.persistence`: no `delay`; `key`, `cipher` and `compressionLevel` are refused at
  `init()` (`node:sqlite` has no encryption or compression), never silently ignored.

## Relational store

`Webda/SQLiteRelationalStore` keeps the models you list in **typed tables** (one column per field, primary and foreign
keys, junction tables, indexes) generated from the model metadata by `@webda/sql-schema`, on the relational layer of
`@webda/sql` shared with `PostgresRelationalStore`: `@Index` / `@Unique` tags, `foreignKeysToJsonb`, `webda sqlite
import` from the JSON store. Foreign keys are inline and enforced (`PRAGMA foreign_keys`),
`schemaSync` (`none` | `create` | `alter` | `validate`) is additive only and checked against the other application
versions running on the database (`Webda/SchemaVersion` in the `Registry`, `SchemaIncompatibleError` on a blocking
change), `webda sqlite schema show [--sql | --diff | --json]` prints the plan and `schema check | contract | retire |
backfill` drive the expand/contract cycle. It is never the `Registry` and only stores listed models. See
[the documentation](https://webda.io/docs/Modules/sqlite/SQLiteRelationalStore).

## Caveats

- `DatabaseSync` is synchronous: every statement blocks the event loop. Fits development, tests, CLI tools and
  small single-node applications; use PostgreSQL for heavy concurrent traffic.
- `SQLitePubSub` is a message log read through cursors: delivery is at-most-once per subscriber while subscribed,
  a subscriber offline longer than `retention` misses messages (use `SQLiteQueue` for guaranteed delivery), and
  it works inside one host only (in-process wake-up, `PRAGMA data_version` polling for other processes).

## Transactions

`"transaction": "operation"` runs every statement of an operation in one transaction (`BEGIN IMMEDIATE` on its first
statement, `COMMIT` when it succeeds, `ROLLBACK` when it fails), with the same lifecycle, `withTransaction()` helper
and `@Operation({ transaction: false })` opt-out as [`PostgresStore`](../postgres/README.md#transactions).

The services of a database share its single connection, so:

- an open transaction holds the database until its operation ends: the statements of other requests and workers
  wait for it (transactions are serialized, fine for the single-node use cases of SQLite);
- the services of the same database used by the operation (another `SQLiteStore`, a `SQLiteRelationalStore`, a
  `SQLiteQueue`, a `SQLitePubSub`) take part in its transaction: a message sent by a failing operation is rolled back
  with its rows, a relational row and its junction rows are written in it instead of a transaction of their own, and
  `SQLitePubSub` delivers the messages of a transaction once it committed;
- a table created inside a transaction that rolls back is created again on the next statement;
- an operation must not wait for work another async chain does on the same database (e.g. a queue consumer it
  waits for): that work waits for the end of the transaction.

## Configuration

```jsonc
{
  "services": {
    "sqlite": {
      "type": "Webda/SQLiteStore",
      "persistence": { "path": "./.webda/app.sqlite" },
      "models": ["MyApp/Post", "MyApp/Comment"],
      "tables": { "MyApp/Comment": "comments" }
    },
    "jobs": { "type": "Webda/SQLiteQueue", "persistence": { "path": "./.webda/app.sqlite" } },
    "events": { "type": "Webda/SQLitePubSub", "persistence": { "path": "./.webda/app.sqlite" } },
    // tests / dev: same services, in memory, sharing one database
    "testStore": { "type": "Webda/SQLiteStore", "database": { "name": "test" } }
  }
}
```

The parameters that `Webda/SQLiteStore` has as [every store](../../docs/pages/Modules/core/Stores.md):

<!-- webda-parameters: sqlite Webda/SQLiteStore only=aggregationFallback,groupReads,maxGroups,slowQueryLogLevel,slowQueryMaxLength,slowQueryThreshold,strict,typeCheck -->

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

The parameters that `Webda/SQLiteRelationalStore` has as [every store](../../docs/pages/Modules/core/Stores.md):

<!-- webda-parameters: sqlite Webda/SQLiteRelationalStore only=aggregationFallback,groupReads,maxGroups,slowQueryLogLevel,slowQueryMaxLength,slowQueryThreshold,strict,typeCheck -->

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

The parameters of `Webda/SQLiteQueue`:

<!-- webda-parameters: sqlite Webda/SQLiteQueue -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `autoCreateTable` | boolean | `true` | Create the queue table on init |
| `batchSize` | number | `10` | Messages per receiveMessage |
| `busyTimeout` | number | `5000` | PRAGMA busy_timeout in ms |
| `database` | object | — | Services giving the same database name share one handle |
| `deadLetterQueue` | string | — | Name of the queue service that receives the messages delivered `maxDeliveries` times without being deleted |
| `idleDelayer` | object | `{"interval":50,"type":"exponential"}` | Delayer between two receives of the main consumer while the queue returns no message |
| `maxConsumers` | number | `10` | Max number of queue consumers Queue will auto increase to this max number if queue is loaded and it will decrease to just one consumer if no messages are available |
| `maxDeliveries` | number | `0` | Number of times a message is delivered before it is moved to `deadLetterQueue`, 0 for no limit |
| `maxIdleDelay` | number | `250` | Maximum delay between two receives while the queue stays empty, in milliseconds |
| `persistence` | object | — | Omitted: in-memory queue, lost on stop(); set: file database, messages survive restarts |
| `pragmas` | object | — | Extra PRAGMAs run on open |
| `table` | string | `"webda_queue"` | Table backing the queue, created on init |
| `visibilityTimeout` | number | `30` | Seconds a received but not deleted message stays invisible before being delivered again |
| `waitTime` | number | `1` | Seconds an empty receiveMessage waits for a message before returning (long polling): a message sent by this process ends the wait at once, one written by another process is seen at the end of it |
| `workerDelayer` | object | — | Delayer between two failed attempts to process messages |
| `workerParallelism` | boolean | `true` | Define if worker should process multi message received in // |

<!-- /webda-parameters -->

The parameters of `Webda/SQLitePubSub`:

<!-- webda-parameters: sqlite Webda/SQLitePubSub -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `autoCreateTable` | boolean | `true` | Create the table on init |
| `batchSize` | number | `100` | Max messages fetched per poll |
| `busyTimeout` | number | `5000` | PRAGMA busy_timeout in ms |
| `channel` | string | — | Channel name (defaults to the service name lowercased) |
| `database` | object | — | Services giving the same database name share one handle |
| `persistence` | object | — | Omitted: in-process only (services sharing `database.name`); set: file shared by the processes of one host |
| `pollInterval` | number | `100` | Poll interval in ms for messages written by other processes |
| `pragmas` | object | — | Extra PRAGMAs run on open |
| `retention` | number | `60` | Seconds a message is kept for slow consumers before being purged |
| `table` | string | `"webda_pubsub"` | Table holding the message log |

<!-- /webda-parameters -->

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
