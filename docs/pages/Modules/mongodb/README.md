---
sidebar_label: "@webda/mongo"
---
# mongodb

<!-- webda-video:webda-mongodb -->
[![Webda MongoDB](https://i.ytimg.com/vi/WbnMr1OhmRM/hqdefault.jpg)](https://www.youtube.com/watch?v=WbnMr1OhmRM)
<!-- /webda-video -->

> MongoDB-backed Store for Webda — persists any model to MongoDB using the JSONB document model, with full query, pagination, and update-condition support.

## When to use it

- You want a flexible document store for Webda models without a fixed schema (MongoDB's schema-less documents match Webda's JSON models naturally).
- You are deploying on infrastructure that already runs MongoDB (Atlas, self-hosted, DocumentDB).
- You need free-text indexes, geospatial queries, or aggregation pipelines alongside your Webda models.

## Install

```bash
pnpm add @webda/mongo
```

## Configuration

```json
{
  "services": {
    "userStore": {
      "type": "Webda/MongoStore",
      "models": ["MyApp/User"],
      "collection": "users",
      "database": "my-app"
    }
  }
}
```

Set the connection URL via the `WEBDA_MONGO_URL` environment variable (recommended) or inline:

```json
{
  "services": {
    "userStore": {
      "type": "Webda/MongoStore",
      "models": ["MyApp/User"],
      "mongoUrl": "mongodb+srv://user:pass@cluster.mongodb.net",
      "collection": "users",
      "database": "my-app"
    }
  }
}
```

| Parameter | Type | Default | Required | Description |
|---|---|---|---|---|
| `mongoUrl` | string | `$WEBDA_MONGO_URL` | Yes, unless `WEBDA_MONGO_URL` is set | MongoDB connection string. Can be encrypted with `webda config encrypt` |
| `collection` | string | — | Yes | MongoDB collection name to store model documents in |
| `database` | string | — | No | MongoDB database name (uses default from connection string if omitted) |
| `options` | object | `{}` | No | Additional `MongoClientOptions` passed to the driver |
| `databaseOptions` | object | — | No | `DbOptions` passed to `client.db()` |

The parameters that `Webda/MongoStore` has as [every store](../core/Stores.md):

<!-- webda-parameters: mongodb Webda/MongoStore only=aggregationFallback,groupReads,maxGroups,slowQueryLogLevel,slowQueryMaxLength,slowQueryThreshold,strict,typeCheck -->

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

## Usage

```typescript
import { CoreModel } from "@webda/core";

export class User extends CoreModel {
  name: string;
  email: string;
}

// With MongoStore configured, all CoreModel CRUD is automatically backed by MongoDB:
const user = await User.create({ name: "Alice", email: "alice@example.com" }); // inserts into MongoDB

const found = await User.ref(user.uuid).get();   // fetch by UUID
const results = await User.query("name = 'Alice'"); // filtered query
await user.patch({ name: "Alice Smith" });        // partial update
await user.delete();                              // hard delete
```

## Reference

- API reference: [webda.io/typedoc/mongodb](/typedoc/mongodb/)
- Source: [`packages/mongodb`](https://github.com/loopingz/webda.io/tree/main/packages/mongodb)
- Related: [`@webda/postgres`](../postgres/README.md) for a SQL-backed alternative; [`@webda/aws`](../aws/README.md) for `DynamoStore`; [`@webda/core`](../core/README.md) for the `Store` base class and model CRUD API.
