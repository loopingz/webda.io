# PostgresSQL Store

We use the `JSONB` type and use postgres as a NoSQL store for now.
More optimizations will come

The database must exist; the store creates its tables at init (`autoCreateTable`, default `true`, with a `VARCHAR(255)` primary key)

## Create table

To create the table yourself (`"autoCreateTable": false`), run the statement the store runs:

```sql
CREATE TABLE IF NOT EXISTS my_table
(
    uuid VARCHAR(255) NOT NULL,
    data jsonb,
    CONSTRAINT my_table_pkey PRIMARY KEY (uuid)
);
```

The key is text and not a `uuid` column: it holds the primary key of any model, a business key (the idents, a slug) or
the joined fields of a composite key.

## Tips

To check how many types of objects are stored in a Store you can run

```sql
select count(data->>'__type'),data->>'__type' from registry group by data->>'__type';
```

## Transactions

`"transaction": "operation"` (with `"usePool": true`) runs every statement of an operation in one transaction:
`BEGIN` on its first statement, `COMMIT` before `Webda.OperationSuccess`, `ROLLBACK` before
`Webda.OperationFailure`. `store.withTransaction(fn)` does the same outside operations, and
`@Operation({ transaction: false })` opts an operation out. See the
[`@webda/postgres` README](https://github.com/loopingz/webda.io/tree/main/packages/postgres#transactions) for the
details and the [operation lifecycle](../../Concepts/Operations.md#operation-lifecycle-and-transactions).

## Model types and upgrading

Each row stores its model identifier in `data.__type` (read back as a non-enumerable property). Queries, `deleteMany` and `updateMany` keep to the repository model and its subclasses, which matters when a parent and its subclasses share one table.

- Rows written by earlier releases have no `__type`. They belong to the model the table was declared for (the configured model of a single-model `table`, otherwise the model owning the table): its repository and its ancestors see them, a subclass repository does not.
- After upgrading, stamp them once (idempotent). The table of several models, subclasses included, is left as it is: nothing tells which one wrote a row, see [Rows whose model is not known](../../Migration/Stores-v3-to-v4.md#rows-whose-model-is-not-known):

  ```typescript fragment
  await useService<PostgresStore>("postgres").backfillTypes();
  ```

  or in SQL, when one model wrote every row: `UPDATE <table> SET data = data || jsonb_build_object('__type', '<Model/Identifier>') WHERE data->>'__type' IS NULL;`

- `update()` with plain data (`ModelRef.update`) keeps the stored `__type`; writing an instance stores its class. A row without `__type` stays without.
- **Rollback:** an earlier release does not strip `__type` when reading, so rows written by this release load with an enumerable `__type` field there (sent in outputs and saved back). Roll back only together with removing the key (`UPDATE <table> SET data = data - '__type'`).
- Comparisons follow the in-memory semantics (see [Statements](../ql/Statements.md#comparison-semantics-across-stores)): a missing field or another type never matches a number or boolean comparison, `!=` matches missing fields, `CONTAINS` only matches arrays.
