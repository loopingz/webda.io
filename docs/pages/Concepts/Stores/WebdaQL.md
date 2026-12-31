# WebdaQL

## Operators

```
= equal to
< less than
> greater than
<= less than or equal to
>= greater than or equal to
IN array
LIKE
```

Values are strings (`'open'` or `"open"`), numbers (`42`) and the uppercase booleans `TRUE` and `FALSE`
(`done = FALSE`): lowercase `true`/`false` is a syntax error.

```
AND:
OR:

Precedence
a AND b OR c is equivalent to (a AND b) OR c
a AND b OR c AND d is equivalent to (a AND b) OR (c AND d)
```

## Order By

`ORDER BY` is never skipped, and sorts the values the same way on every store: a `null` or missing value first when
ascending and last when descending, then the numbers by value, then the texts by code unit (uppercase before lowercase,
whatever the collation of the database), a date as its ISO 8601 text. Objects with the same values are sorted by
primary key, with two exceptions: Firestore sorts them by key in the direction of the last field (descending after
`DESC`), and Cosmos DB returns them in its own order when it sorts on one field. See
[the store contract](../../Modules/core/Stores.md#what-every-store-does-the-same) for these differences and for what
each store does when its database cannot sort a query.

## Limit and Offset

To define the LIMIT just add LIMIT

## Statements

WebdaQL also parses `SELECT f1, f2 [WHERE ...]`, `DELETE [WHERE ...] [LIMIT n]` and `UPDATE SET a = v [WHERE ...] [LIMIT n]` (uppercase keywords only). The Query operations exposed to clients (REST, gRPC, MCP, GraphQL) take a filter only and refuse them with a 400. DELETE and UPDATE run through `useRepository(Model).deleteMany()` / `updateMany()`, which bypass events, hooks, validation and permissions. See [Statements](../../Modules/ql/Statements.md).

## Relational Queries (`RelationalWebdaQL`)

On relational stores (`PostgresRelationalStore`, `SQLiteRelationalStore`), WebdaQL supports filtering and ordering
across declared model relationships directly in SQL:

- **Single- and multi-hop `BelongTo` / `RelateTo` paths** (up to 4 hops deep):
  ```sql
  author.verified = TRUE AND author.org.tier = 'enterprise' ORDER BY author.name ASC LIMIT 20
  ```
  Generates deduplicated `LEFT JOIN` clauses (one join per unique relation hop path), automatically qualifies base
  table columns to avoid name collisions (`uuid`, `name`, `__type`), and applies target model type filters in the
  `ON` clause.
- **`OneToMany` (`ModelsMapped`) relation paths**:
  ```sql
  posts.published = TRUE
  ```
  Translates into a correlated `EXISTS (SELECT 1 FROM ...)` subquery on the child table so parent rows are never
  duplicated.
- **`count()`, `deleteMany()`, and `updateMany()`**: Also support relation-path filters via joins or correlated
  `EXISTS` subqueries, with strict path validation and parameterized SQL values.

## Aggregation

`SELECT status, COUNT(*) AS n, SUM(points) AS total WHERE ... GROUP BY status ORDER BY total DESC LIMIT 10` parses
into an aggregation, the string form of [`Model.aggregate()`](./Repositories.md#aggregation). The uppercase words
`COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, `AS`, `DISTINCT` and `GROUP BY` are now reserved (a breaking change for
attributes with those uppercase names; lowercase names are unaffected). See
[Statements](../../Modules/ql/Statements.md#aggregation-select--group-by).
