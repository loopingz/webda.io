---
sidebar_position: 3
sidebar_label: Operators
---

# WQL Operators

WebdaQL supports comparison operators, logical operators, and special-form operators for set membership, pattern matching, and array inspection.

## Comparison operators

| Operator | Meaning               | Example                |
| -------- | --------------------- | ---------------------- |
| `=`      | Equal                 | `status = 'published'` |
| `!=`     | Not equal             | `status != 'draft'`    |
| `>`      | Greater than          | `viewCount > 1000`     |
| `>=`     | Greater than or equal | `viewCount >= 100`     |
| `<`      | Less than             | `viewCount < 10`       |
| `<=`     | Less than or equal    | `rating <= 5`          |

All comparison operators work on strings, integers, and booleans.

### Absent values

A field that is missing, `undefined` or `null` has no value to compare: every operator is false on it, `!=` included. Only
`IS NULL` matches it. Every store follows this rule.

```
status != 'draft'                        -- not the objects without status
status != 'draft' OR status IS NULL      -- these too
```

This matters most in an operation `permission`: `userId != ''` is false for an anonymous caller, who has no `userId`.

### Evaluation in memory

`QueryValidator.eval()` (used by the memory store and by the permission queries) compares a number with its text:
`age = 18` matches `{ age: "18" }`, and so do `age IN [18]` and `ages CONTAINS '18'` on `{ ages: [18] }`. A database
may be stricter: store a value with one type.

A path stops at a value that is not an object: `a.b = 0` does not match `{ a: 0 }`, and `a.length = 5` does not match
`{ a: "hello" }`. Such an attribute is absent.

### String comparison

```
username = 'alice'
username != 'admin'
```

### Integer comparison

```
viewCount >= 100
price < 50
rating > 3
```

### Boolean comparison

```
featured = TRUE
deleted = FALSE
```

`TRUE` and `FALSE` are uppercase only: `deleted = false` is a syntax error.

### Timestamp comparison with NOW()

Use `NOW()` on the right-hand side of comparison operators to compare against dynamic timestamps in milliseconds:

```
createdAt > NOW('-1d')          -- created in the past 24 hours
expiresAt <= NOW()              -- expired
authAt > NOW('-5m')             -- authenticated within the last 5 minutes
updatedAt < NOW('-1d12h')       -- updated more than 36 hours ago
```

`NOW()` takes an optional duration offset string (e.g., `'-10m'`, `'+1d'`), millisecond number (e.g., `-60000`), or parameter placeholder (`NOW(?)`). It evaluates dynamically whenever the query runs.

## Logical operators

### AND

Both conditions must be true. Multiple ANDs at the same level are automatically flattened by the parser.

```
status = 'published' AND viewCount >= 100
```

### OR

At least one condition must be true.

```
status = 'draft' OR status = 'archived'
```

### Grouping with parentheses

Use parentheses to control evaluation order. AND binds more tightly than OR in WQL.

```
(status = 'draft' OR status = 'archived') AND author.active = TRUE
```

## LIKE operator

Pattern matching for strings. Two wildcard characters:

| Wildcard | Meaning                 |
| -------- | ----------------------- |
| `_`      | Exactly one character   |
| `%`      | Zero or more characters |

```
title LIKE "Intro%"        -- starts with "Intro"
slug LIKE "%-tutorial"     -- ends with "-tutorial"
username LIKE "a_ice"      -- five chars, second position any char
```

The pattern matches the **whole value**, as in SQL: `role LIKE "admin"` matches only `admin`, and a value that
contains the text needs `role LIKE "%admin%"`. The match is case-sensitive, `%` and `_` match line breaks too, and
`_` is one Unicode character.

The escape character is the backslash: `\%`, `\_` and `\\` in the pattern are a literal `%`, `_` and `\`. A backslash
before any other character is a literal backslash. In a query string the backslash of a string literal is doubled
first, so a literal backslash followed by any text is written `path LIKE 'C:\\\\%'`; binding the pattern as a
[parameter](./Parameters.md) avoids the first level.

```
discount LIKE "100\%"       -- the text "100%"
name LIKE "a\_%"            -- starts with "a_"
```

A pattern is at most 512 characters long.

Every store answers the same for a text without a NUL character. `LIKE` is made for texts: on a number, a boolean, an
array or an object, or on a text holding a NUL, the answer depends on the store.

Where the filter is evaluated in the process (MemoryStore, FileStore, the filters
DynamoDB and Firestore cannot run, permission queries, GraphQL filters), `WebdaQL.likeMatch` places each `%` once,
from left to right: the cost of a match grows with the length of the value, not with the number of wildcards. SQLite,
which runs in the process too, calls the same matcher for any pattern but a prefix (`"abc%"`). The matches of a query
share its [budget](./Syntax.md#limits). PostgreSQL, Cosmos DB and MongoDB receive the same pattern in their own syntax,
built from `WebdaQL.parseLikePattern`.

```typescript
import * as WebdaQL from "@webda/ql";

const v = new WebdaQL.QueryValidator('title LIKE "Intro%"');
console.log(v.eval({ title: "Introduction to Webda" })); // true
console.log(v.eval({ title: "Advanced Webda" })); // false
```

## IN operator

Tests if a field's value is one of a set of values.

```
status IN ['published', 'archived']
status IN ['draft', 'published', 'archived']
id IN ['u-1', 'u-2', 'u-3']
```

The set can contain strings, integers, and booleans:

```
code IN [200, 201, 204]
flag IN [TRUE, FALSE]
```

```typescript
import * as WebdaQL from "@webda/ql";

const v = new WebdaQL.QueryValidator("status IN ['published', 'archived']");
console.log(v.eval({ status: "published" })); // true
console.log(v.eval({ status: "draft" })); // false
```

## CONTAINS operator

Tests if an **array field** contains a specific value. This is distinct from IN (which checks a scalar field against a list).

```
tags CONTAINS 'typescript'
categories CONTAINS 'webda'
```

```typescript
import * as WebdaQL from "@webda/ql";

const v = new WebdaQL.QueryValidator("tags CONTAINS 'typescript'");
console.log(v.eval({ tags: ["typescript", "webda"] })); // true
console.log(v.eval({ tags: ["javascript"] })); // false
```

In MongoDB, CONTAINS translates to `$elemMatch`, so it only matches an array holding the value.

## IS NULL / IS NOT NULL operators

`IS NULL` matches a field that is missing, `undefined` or `null`. `IS NOT NULL` matches any other value, including falsy ones such as `0`, `false` or `""`.

```
deletedAt IS NULL
author.email IS NOT NULL
```

```typescript
import * as WebdaQL from "@webda/ql";

const v = new WebdaQL.QueryValidator("deletedAt IS NULL");
console.log(v.eval({})); // true
console.log(v.eval({ deletedAt: null })); // true
console.log(v.eval({ deletedAt: 0 })); // false
```

`NULL` is not a value: `field = NULL` is a syntax error, use `field IS NULL`.

## ORDER BY clause

Sort results by one or more fields. Default direction is ASC if omitted.

```
ORDER BY createdAt DESC
ORDER BY status ASC, title DESC
ORDER BY viewCount DESC, createdAt ASC
```

```typescript
import * as WebdaQL from "@webda/ql";

const validator = new WebdaQL.QueryValidator("status = 'published' ORDER BY createdAt DESC, title ASC");
const query = validator.getQuery();
console.log(query.orderBy);
// [
//   { field: "createdAt", direction: "DESC" },
//   { field: "title",     direction: "ASC"  }
// ]
```

## LIMIT clause

Limit the maximum number of results returned.

```
status = 'published' LIMIT 20
```

```typescript
import * as WebdaQL from "@webda/ql";

const validator = new WebdaQL.QueryValidator("status = 'published' LIMIT 20");
const query = validator.getQuery();
console.log(query.limit); // 20
```

## OFFSET clause

Provide an opaque continuation token for keyset pagination. The token is a string (often base64-encoded) returned by the previous page of results.

```
status = 'published' ORDER BY createdAt DESC LIMIT 20 OFFSET "eyJsYXN0IjoiMjAyNC0wMS0wMSJ9"
```

The token is backend-specific. MongoDB uses a numeric offset; DynamoDB uses a LastEvaluatedKey encoded as a JSON string; the in-memory store uses a numeric index. You should treat the token as opaque and pass it back from the previous query's `continuationToken` response field.

## Combining all clauses

```
status = 'published' AND viewCount >= 100
ORDER BY createdAt DESC, title ASC
LIMIT 20
OFFSET "eyJsYXN0S2V5IjoiYWJjZCJ9"
```

Clauses must appear in this order: filter → ORDER BY → LIMIT → OFFSET.

## Verify

```bash
npx vitest run packages/ql/src/query.spec.ts
```

The spec file covers all operators including equality, `LIKE`, `IN`, `CONTAINS`, `>=`, `<=`, `>`, `<`, `!=`, `AND`, `OR`, and mixed expressions.

## See also

- [WQL Syntax overview](./Syntax.md) — grammar, value types, identifiers
- [Store Translators](./Translators.md) — how each backend translates these operators
- [@webda/ql README](./README.md) — package overview
