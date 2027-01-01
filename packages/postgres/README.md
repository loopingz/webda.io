# @webda/postgres module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/postgres)](https://www.npmjs.com/package/@webda/postgres)

[![GitHub Discussions](https://img.shields.io/github/discussions/loopingz/webda.io)](https://github.com/loopingz/webda.io/discussions)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-postgres -->
[![Webda Postgres](https://i.ytimg.com/vi/eLybtYvd0ow/hqdefault.jpg)](https://www.youtube.com/watch?v=eLybtYvd0ow)
<!-- /webda-video -->

> PostgreSQL-backed Store for Webda — persists model instances as JSONB rows in Postgres with automatic table creation, view generation, and full WebdaQL query support.

## When to use it

- You want a relational database backing store for Webda models with ACID guarantees.
- You are already running PostgreSQL and want Webda models to live alongside existing tables.
- You need to query across models using familiar SQL tooling while keeping the Webda model API.

## Install

```bash
pnpm add @webda/postgres
```

## Configuration

```json
{
  "services": {
    "postStore": {
      "type": "Webda/PostgresStore",
      "models": ["MyApp/Post"],
      "postgresqlServer": {
        "host": "localhost",
        "port": 5432,
        "database": "myapp",
        "user": "webda"
      },
      "autoCreateTable": true
    }
  }
}
```

Or rely on libpq environment variables (`PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`):

```json
{
  "services": {
    "postStore": {
      "type": "Webda/PostgresStore",
      "models": ["MyApp/Post"],
      "autoCreateTable": true
    }
  }
}
```

| Parameter              | Type                           | Default            | Required | Description                                                                                |
| ---------------------- | ------------------------------ | ------------------ | -------- | ------------------------------------------------------------------------------------------ |
| `postgresqlServer`     | `ClientConfig` \| `PoolConfig` | libpq env vars     | No       | PostgreSQL connection config (host, port, database, user, password)                        |
| `usePool`              | boolean                        | `false`            | No       | Use a connection pool (`pg.Pool`) instead of a single client, required by `transaction`    |
| `table`                | string                         | —                  | No       | Table of every model of the store (subclasses and fallback models included), as in Webda 3. May name a schema (`whale.registry`) |
| `tables`               | object                         | `{}`               | No       | Per-model table overrides: `{ "MyApp/Model": "my_table" }`                                 |
| `autoCreateTable`      | boolean                        | `true`             | No       | Automatically create the JSONB table if it does not exist                                  |
| `viewPrefix`           | string                         | `""`               | No       | Prefix of the view names, see [Schemas and views](#schemas-and-views)                      |
| `viewSchema`           | string                         | —                  | No       | Schema the views are created in. Default: the schema of the table, else the current one    |
| `views`                | string[]                       | `[".*"]`           | No       | Regexp list of model names to generate views for                                           |
| `transaction`          | `"none"` \| `"operation"`      | `"none"`           | No       | One transaction per operation, see [Transactions](#transactions)                           |
| `transactionIsolation` | string                         | `"READ COMMITTED"` | No       | Isolation level of the transactions                                                        |

The parameters that `Webda/PostgresStore` has as [every store](../../docs/pages/Modules/core/Stores.md):

<!-- webda-parameters: postgres Webda/PostgresStore only=aggregationFallback,groupReads,maxGroups,slowQueryLogLevel,slowQueryMaxLength,slowQueryThreshold,strict,typeCheck -->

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

## Schemas and views

`table` and the values of `tables` can name a schema: `whale.registry`, or `"whale"."My.Table"` for names
that need quotes. An unquoted name is folded to lowercase, as PostgreSQL does. With `autoCreateTable`, the
table is created with the primary key `"<table>_pkey"`, named after the table without its schema. The schema
itself must exist.

`createViews()` creates one view per model, exposing the attributes of its stored schema as columns. A view
is named `<viewPrefix><plural>` in lowercase (`v_users`), and is created in:

1. `viewSchema` when it is set,
2. otherwise the schema of the table of the model,
3. otherwise the current schema.

A view of that name is replaced. Any other relation of that name, a table for example, is never dropped: the
view is skipped with a warning. This happens with the default empty `viewPrefix` when a table has the plural
of a model as its name (`users`): set `viewPrefix` or `viewSchema` to keep the views apart from the tables.

## Relational store

`Webda/PostgresRelationalStore` stores the models you list in **typed tables** (one column per field, primary and
foreign keys, junction tables, indexes) generated from the model metadata by `@webda/sql-schema`, with the same model
API. It is never the `Registry` and only stores listed models.

```json
{
  "services": {
    "domain": {
      "type": "Webda/PostgresRelationalStore",
      "models": ["MyApp/User", "MyApp/Post", "MyApp/Comment"],
      "postgresqlServer": { "host": "localhost", "database": "myapp" },
      "schemaSync": "alter"
    }
  }
}
```

| Parameter            | Type                                        | Default      | Description                                                                                                                                                                         |
| -------------------- | ------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaSync`         | `none` \| `create` \| `alter` \| `validate` | `create`     | What `init()` does with the schema: nothing, create the missing tables, also add the missing columns / indexes / foreign keys of existing tables (never destructive), or only check |
| `columnNaming`       | `preserve` \| `snake_case`                  | `preserve`   | Column names from the field names                                                                                                                                                   |
| `extraColumn`        | string \| `false`                           | `_extra`     | JSONB column of the properties the schema does not declare                                                                                                                          |
| `foreignKeys`        | boolean                                     | `true`       | Create the foreign key constraints                                                                                                                                                  |
| `foreignKeysToJsonb` | boolean                                     | `false`      | Also a foreign key to the `uuid` of the JSONB table of a model served by a `PostgresStore` on the same server and database (table per model)                                        |
| `numericAsDecimal`   | boolean                                     | `false`      | `NUMERIC` instead of `DOUBLE PRECISION` for JSON `number`                                                                                                                           |
| `appVersion`         | string                                      | package.json | The application version recorded in the `Webda/SchemaVersion` registry                                                                                                              |
| `allowIncompatible`  | string[]                                    | `[]`         | Elements whose blocking changes against a live version are accepted (`BLOCK` becomes a forced `WARN`)                                                                               |
| `versionHeartbeat`   | number                                      | `60`         | Seconds between two heartbeats of the version, `0` for none                                                                                                                         |
| `versionTtl`         | number                                      | `600`        | Seconds after its last heartbeat a version still counts as live                                                                                                                     |

The parameters that `Webda/PostgresRelationalStore` has as [every store](../../docs/pages/Modules/core/Stores.md):

<!-- webda-parameters: postgres Webda/PostgresRelationalStore only=aggregationFallback,groupReads,maxGroups,slowQueryLogLevel,slowQueryMaxLength,slowQueryThreshold,strict,typeCheck -->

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

Several application versions can run on the same database (blue/green, canary): each one registers its plan as a
`Webda/SchemaVersion` in the `Registry`, `init()` refuses a plan incompatible with a live version
(`SchemaIncompatibleError`, 409) and only ever expands the schema (nullable columns, `CREATE INDEX CONCURRENTLY`,
foreign keys `NOT VALID` then validated). `webda postgres schema show [--sql | --diff | --json]` prints the plan,
`schema check [--against <version>]` the compatibility table for CI, `schema contract [--dry-run]` what no live
version uses any more, `schema retire --version <v>` and `schema backfill --table t --from a --to b` the rest of the
expand/contract cycle. `webda postgres import --models A,B --source Registry [--purge]` promotes models from a JSONB
store. `@Index` / `@Unique` JSDoc tags on the model attributes become indexes. See
[the documentation](https://webda.io/docs/Modules/postgres/PostgresRelationalStore) for the mapping, the schema
lifecycle, the compatibility rules and the limitations.

## Usage

```typescript
import { UuidModel } from "@webda/models";

export class Post extends UuidModel {
  title: string;
  content: string;
  publishedAt: Date;
}

// With PostgresStore configured, the standard Webda model API is backed by Postgres:
const post = await new Post().load({ title: "Hello Postgres" }).save(); // INSERT INTO posts ...

const found = await Post.ref(post.uuid).get(); // SELECT ... WHERE uuid = ?
const results = await Post.query("title LIKE 'Hello%'"); // filtered query (CONTAINS is for arrays)

// The table schema uses JSONB:
//   CREATE TABLE IF NOT EXISTS posts (
//     uuid VARCHAR(255) NOT NULL,
//     data jsonb,
//     CONSTRAINT posts_pkey PRIMARY KEY (uuid)
//   );
```

## Transactions

With `"transaction": "operation"`, every statement of an operation runs in **one PostgreSQL transaction**: committed
when the operation succeeds, rolled back when it throws. An operation writing several objects (a `create`, the
`patch` of a parent, a counter increment) never leaves them half-written.

```json
{
  "services": {
    "postStore": {
      "type": "Webda/PostgresStore",
      "usePool": true,
      "transaction": "operation",
      "transactionIsolation": "READ COMMITTED"
    }
  }
}
```

| Parameter              | Type                                                          | Default            | Description                                                                                           |
| ---------------------- | ------------------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------- |
| `transaction`          | `"none"` \| `"operation"`                                     | `"none"`           | `"none"`: autocommit per statement (unchanged behavior). `"operation"`: one transaction per operation |
| `transactionIsolation` | `"READ COMMITTED"` \| `"REPEATABLE READ"` \| `"SERIALIZABLE"` | `"READ COMMITTED"` | Isolation level of `BEGIN`                                                                            |

- **A pool is required**: a transaction needs a connection of its own. `"transaction": "operation"` with
  `"usePool": false` fails at `init()` with the `POSTGRES_TRANSACTION_REQUIRES_POOL` error.
- **Lazy**: the store takes part in every operation, but checks a connection out of the pool (and runs `BEGIN`) only
  on the first statement. An operation that never uses the store costs nothing.
- **Lifecycle**: `COMMIT` runs once the method resolved (a streamed result fully written) and before
  `Webda.OperationSuccess`; `ROLLBACK` runs before `Webda.OperationFailure`. The connection is always released; a
  connection whose `COMMIT` or `ROLLBACK` failed is destroyed rather than given back to the pool. See the
  [operation lifecycle](https://webda.io/docs/Concepts/Operations#operation-lifecycle-and-transactions).
- **Scope**: the transaction follows the async call chain of the operation: code running under `runAsSystem` or in a
  nested `callOperation` takes part in it (nested operations join the outermost one, no savepoints). Code outside
  the operation (another request, a queue worker) does not see the uncommitted writes.
- **A failed statement aborts the transaction** (PostgreSQL refuses any further statement): the next statements and
  the commit fail with `SQL_TRANSACTION_ABORTED`, even when the operation caught the first error.
- **Opting out**: `@Operation({ transaction: false })` keeps an operation in autocommit, e.g. a long streaming read
  that should not hold a connection for its whole duration.
- **Outside operations** (CLI, queue workers, tests): `store.withTransaction(async () => { ... })` commits when the
  function resolves and rolls back when it throws, or joins the current transaction. It works whatever `transaction`
  is set to.
- Table creation (`autoCreateTable`) and `createViews()` always run on the pool, never in a transaction.
- `Webda/PostgresRelationalStore` takes part the same way: inside an operation, a row and its junction rows are
  written on the connection of the operation transaction instead of a transaction of their own.
- Concurrent statements of one operation (`Promise.all`) are safe: they are queued on its connection.
- **Not atomic across stores**: each store commits on its own, in registration order; when the commit of a second
  store fails after the first one committed, the first one stays committed.
- **Events before commit**: repository events (`Created`, `Updated`...) are emitted when the statement runs, before
  the commit: a listener may see data that is later rolled back.

## Queue and pub/sub

`Webda/PostgresQueue` and `Webda/PostgresPubSub` give an application that already has a PostgreSQL database a queue and
a pub/sub without another server.

```json
{
  "services": {
    "JobsQueue": {
      "type": "Webda/PostgresQueue",
      "table": "jobs_queue",
      "visibilityTimeout": 60,
      "postgresqlServer": { "host": "localhost", "database": "myapp", "user": "webda", "password": "encrypt:secret" }
    },
    "ClusterPubSub": {
      "type": "Webda/PostgresPubSub",
      "channel": "myapp_cluster",
      "postgresqlServer": { "host": "localhost", "database": "myapp", "user": "webda", "password": "encrypt:secret" }
    }
  }
}
```

The messages of the queue are the rows of a table: a receive locks a batch with `SELECT ... FOR UPDATE SKIP LOCKED`, so
several workers never get the same message, and a message that is not deleted within `visibilityTimeout` is delivered
again. The consumers wait on `LISTEN`/`NOTIFY` when the queue is empty, they do not poll it.

| `PostgresQueue` parameter | Type    | Default         | Description                                                                                       |
| ------------------------- | ------- | --------------- | ------------------------------------------------------------------------------------------------- |
| `postgresqlServer`        | object  | libpq env vars  | Connection settings of `pg`. Can be encrypted with `webda config encrypt`                         |
| `usePool`                 | boolean | `true`          | Use a `pg.Pool`, not a single connection                                                          |
| `table`                   | string  | `"webda_queue"` | Table of the messages                                                                             |
| `autoCreateTable`         | boolean | `true`          | Create the table at init when it is missing                                                       |
| `visibilityTimeout`       | number  | `30`            | Seconds a received message stays hidden from the other consumers before it is delivered again     |
| `batchSize`               | number  | `10`            | Most messages of one receive                                                                      |
| `notify`                  | boolean | `true`          | Wake the consumers with `LISTEN`/`NOTIFY`. `false` polls the table                                |
| `waitTimeout`             | number  | `20`            | Seconds a receive waits for a notification at most: the table is queried at least that often      |
| `heartbeatInterval`       | number  | `15000`         | Milliseconds between two checks of the `LISTEN` connection, `0` for none                          |
| `reconnectDelay`          | number  | `500`           | Milliseconds before the `LISTEN` connection is opened again. The consumers poll while it is down  |

The parameters of [every queue](../../docs/pages/Concepts/Services/Queues.md#worker-parameters) apply too, and the ones that
[limit the deliveries](../../docs/pages/Modules/core/Queues.md#limit-the-deliveries) of a message:

<!-- webda-parameters: postgres Webda/PostgresQueue only=deadLetterQueue,maxDeliveries,idleDelayer,maxConsumers,maxIdleDelay,workerDelayer,workerParallelism -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `deadLetterQueue` | string | — | Name of the queue service that receives the messages delivered `maxDeliveries` times without being deleted |
| `idleDelayer` | object | `{"interval":50,"type":"exponential"}` | Delayer between two receives of the main consumer while the queue returns no message |
| `maxConsumers` | number | `10` | Max number of queue consumers Queue will auto increase to this max number if queue is loaded and it will decrease to just one consumer if no messages are available |
| `maxDeliveries` | number | `0` | Number of times a message is delivered before it is moved to `deadLetterQueue`, 0 for no limit |
| `maxIdleDelay` | number | `250` | Maximum delay between two receives while the queue stays empty, in milliseconds |
| `workerDelayer` | object | — | Delayer between two failed attempts to process messages |
| `workerParallelism` | boolean | `true` | Define if worker should process multi message received in // |

<!-- /webda-parameters -->

A message of the pub/sub is a `NOTIFY`: it is delivered to the instances that are connected, and limited to 8 kB by
PostgreSQL. Publish the key of a row for anything larger.

| `PostgresPubSub` parameter | Type   | Default          | Description                                                                              |
| -------------------------- | ------ | ---------------- | ---------------------------------------------------------------------------------------- |
| `postgresqlServer`         | object | libpq env vars   | Connection settings of `pg.Client`. Can be encrypted with `webda config encrypt`         |
| `channel`                  | string | the service name | Channel of `LISTEN`/`NOTIFY`: a PostgreSQL identifier in lower case                      |
| `heartbeatInterval`        | number | `15000`          | Milliseconds between two checks of the `LISTEN` connection, `0` for none                 |
| `reconnectDelay`           | number | `500`            | Milliseconds before a lost connection is opened again                                    |
| `publishTimeout`           | number | `10000`          | Milliseconds after which a message that PostgreSQL did not accept fails                  |

What happens when the connection is lost is described in [Several instances](#several-instances).

## Several instances

- Instances that start at the same time on an empty database can create the same table together: the one that comes second
  tries again.
- `Webda/PostgresPubSub` uses `LISTEN`: PostgreSQL keeps no message for an instance that is not connected. After a restart
  of the server, or a network failure, the instance connects again and emits `PubSub.MessagesMissed`: read again what the
  messages keep up to date. A message sent during the interruption fails, and is not sent again. The `ClusterService` and
  the `syncPubSub` of the `WorkflowService` use this event. The queue loses nothing: its messages are rows.
- The `LISTEN` connection is checked with a query every `heartbeatInterval` (15000 ms): without an answer before the next
  check, it is closed and opened again. A proxy can keep a connection open once the server behind it is gone.
- A message that PostgreSQL did not accept within `publishTimeout` (10000 ms) fails, with an error in the log. It may
  still be sent.
- Opening a connection fails after 10 seconds, unless `connectionTimeoutMillis` is set in `postgresqlServer`.

PostgreSQL stores no NUL character (`\u0000`): a value, a key or a filter with one is answered with a 400.

## Reference

- API reference: [webda.io/typedoc/postgres](https://webda.io/typedoc/postgres/)
- Source: [`packages/postgres`](https://github.com/loopingz/webda.io/tree/main/packages/postgres)
- Related: [`@webda/mongo`](../mongodb) for a document-store alternative; [`@webda/aws`](../aws) for `DynamoStore`; [`@webda/core`](../core) for the `Store` base class.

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
