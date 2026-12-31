---
sidebar_position: 4
sidebar_label: Parameters
---

# WQL Parameters

Never build a WQL query by concatenating user input: a value such as `' OR TRUE OR name = '` would change the meaning of the query. Webda gives you two safe ways to put values in a query.

## Template literals (compile time)

A template literal passed directly to a query method is rewritten by `webdac` into an `escape()` call, so every interpolated value is escaped by type:

```typescript fragment
await Task.query(`owner = ${user} AND priority >= ${min}`);
// compiled to: Task.query(escape(["owner = ", " AND priority >= ", ""], [user, min]))
```

Do not put quotes around the interpolation: `escape()` adds them for strings, so the text of a value between quotes would end up outside of them. `webdac` refuses it (`webda9005`), and `escape()` throws a `WebdaQLError`:

```typescript fragment
await Task.query(`owner = '${user}'`); // error
await Task.query(`owner = ${user}`);
await Task.query(`title LIKE '%${text}%'`); // error
await Task.query(`title LIKE ${`%${text}%`}`); // the pattern is the value
```

The template can be in parentheses, in a type assertion (`as`, `satisfies`, `!`), in a branch of a condition (`a ? b : c`), an operand of `??`, `||` and `&&`, or the right side of `,` and of an assignment. A concatenation of templates with values is refused (`webda9006`): write one template.

The compiler only sees what is written in the argument. These queries are **not** escaped, and **nothing is reported**:

- a query stored in a variable first, or returned by a function, even when it is a template;
- a template passed through any call (`` `...`.trim() ``, ``String(`...`)``, `[...].join()`), a spread argument
  (`...args`) or a tag (`` String.raw`...` ``);
- a string built with `+` from plain values (`"owner = '" + user + "'"`);
- the query of a `getPermissionQuery()`;
- any query of code run without the Webda compiler (plain `tsc`, esbuild, vitest).

Use parameters in those cases.

## Parameters (runtime)

Every query entry point accepts the values separately from the query: `Model.query`, `Model.iterate`, a repository's `query` / `iterate`, and a relation's `query` / `iterate`.

```typescript fragment
// Positional: ? with an array, in order
await Task.query("owner = ? AND status IN ?", [user, ["open", "late"]]);

// Named: :name with an object; a name can be used several times
await Task.query("owner = :owner OR reviewer = :owner", { owner: user });

// Pagination values too
await Task.query("status = ? ORDER BY priority DESC LIMIT ? OFFSET ?", ["open", 20, token]);
```

`bind(query, params)` from `@webda/ql` returns the bound query string, if you need it outside a query method:

```typescript
import { bind } from "@webda/ql";

bind("owner = ? AND priority >= ?", ["alice", 2]);
// owner = 'alice' AND priority >= 2
```

### Where placeholders are allowed

Only where the grammar expects a value: the right side of a comparison, inside `NOW(?)` / `NOW(:offset)`, an `IN` set (or a whole `IN ?` array), `LIKE` and `CONTAINS` values, `LIMIT` and `OFFSET`. A placeholder can never stand for an attribute, an operator or a keyword, so `? = 1`, `x ? 1` or `ORDER BY ?` are syntax errors.

Placeholders are found by the WQL lexer: a `?` or `:name` inside a quoted string is part of the string, not a placeholder (`time = '10:30' AND x = ?`).

### Escaping

Parameters and template literals share the same escaping:

| Value                    | Written as                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------- |
| string                   | `'it''s'` (single quotes, `'` doubled, `\` escaped)                                 |
| number                   | `42`, `-7`, `3.14` (`NaN`, `Infinity` and numbers needing an exponent are rejected) |
| boolean                  | `TRUE` / `FALSE`                                                                    |
| `Date`                   | its ISO string, quoted                                                              |
| array                    | `['a', 'b']`, for `IN` (empty or nested arrays are rejected)                        |
| object, function, symbol | rejected                                                                            |

### Null values

WQL has no `NULL` value, only the `IS NULL` / `IS NOT NULL` operators, so `null` and `undefined` are rewritten:

| Query                                                         | Value                | Result          |
| ------------------------------------------------------------- | -------------------- | --------------- |
| `x = ?`                                                       | `null` / `undefined` | `x IS NULL`     |
| `x != ?`                                                      | `null` / `undefined` | `x IS NOT NULL` |
| any other position (`>`, `LIKE`, `IN`, inside a set, `LIMIT`) | `null` / `undefined` | error           |

### Errors

Binding throws a `WebdaQLError` when:

- a `?` has no value, or there are more values than `?` placeholders
- a `:name` has no value (only the object's own properties count), or a value is not used
- a query mixes `?` and `:name`
- parameters are given but the query has no placeholder
- a value cannot be written, or is not valid where it is used (for example an array compared with `=`)

A query that still contains a placeholder when it is evaluated fails with `Unbound parameter '?'`: a placeholder is never treated as a value.

## Compile-time checks

Queries with placeholders are still checked by `webdac` at compile time: unknown attributes are reported, exactly as for queries without placeholders. A plain string literal with placeholders is left as is and bound at runtime.

## See also

- [WQL Syntax](./Syntax.md)
- [Operators](./Operators.md)
- [Store Translators](./Translators.md)
