---
sidebar_position: 7
---

# Email

`Email` is a value type for e-mail addresses. Use it as the type of a model attribute and the address is validated,
stored in lowercase and compared the right way.

```typescript
import { Email } from "@webda/core";
import { UuidModel } from "@webda/models";

export class Contact extends UuidModel {
  email?: Email;
}
```

Assign a string, read an `Email`:

```typescript
const contact = new Contact();
contact.email = "  Jane+News@Example.COM ";

contact.email.toString(); // "jane+news@example.com"
contact.email.canonical; // "jane@example.com"
contact.email.local; // "jane+news"
contact.email.domain; // "example.com"
contact.email.equals("jane@example.com"); // true

contact.email = "nope"; // throws InvalidEmail
contact.email = ""; // throws InvalidEmail: an empty string is not an address
contact.email = undefined; // clears the attribute (null is kept as null)
```

The string assignment is done by an accessor that the build generates for the attribute: build your application with
the Webda version that provides `Email`. TypeScript accepts the string on a model attribute, the value you read back
is always an `Email`.

A subclass that redeclares the attribute with another type (`email: string`) shadows this accessor: its values are
neither validated nor normalised.

An `Email` never changes: to change the address, assign the attribute again.

## Validation

`new Email(value)` takes a string or another `Email`. It trims, lowercases, and throws `InvalidEmail` (HTTP status 400,
code `INVALID_EMAIL`) when the value is not an address:

- printable ASCII only, so no accented or other non-ASCII characters
- one `@`, a local part of 1 to 64 characters without leading, trailing or double dots, no quoted form
- a domain of at least two labels, the last one not all digits, no IP literal: `user@localhost` is refused
- 254 characters at most
- what is left of the local part once the `+tag` and the characters its provider ignores are removed is itself a
  valid local part: `+tag@x.com`, `...@gmail.com` and `a.+x@x.com` are refused

A valid address is not safe HTML: it may contain `'`, `` ` ``, `&`, `/` and `=`. Escape it on output like any other text.

Creating, updating, patching and loading data into a model (`load()`, `deserialize()`) all validate the attribute.

An API operation checks its input schema (`type: string`, `format: email`, `maxLength: 254`) first, then the
constructor. Each refuses values the other accepts, and both answer `400`:

| Refused by       | For instance                                     | Error                                                                                           |
| ---------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| the input schema | `nope`, `""`, an address with surrounding spaces | `BadRequest` (code `BAD_REQUEST`), message `... InvalidInput: /email must match format "email"` |
| the constructor  | `+tag@x.com`, `a@x.123`                          | `InvalidEmail` (code `INVALID_EMAIL`)                                                           |

## What is stored and sent

The trimmed, lowercased address, with its `+tag`: mail still goes to the address the person gave. The database, the
JSON responses and `toString()` all give this same string.

`canonical` is computed, never stored. It removes the `+tag` and applies the rule of the provider.

## Comparing addresses

Two addresses are equal when their canonical forms are equal.

```typescript
Email.equals("j.doe+ci@googlemail.com", "jdoe@gmail.com"); // true
Email.canonical("J.Doe+ci@googlemail.com"); // "jdoe@gmail.com"
Email.isValid("jane@example.com"); // true
new Email("jane@example.com").equals(undefined); // false
Email.equals("nope", "nope"); // false: an invalid value equals nothing
```

`Email.canonical()` throws `InvalidEmail` on an invalid value. `equals` returns `false`.

Do not compare two `Email` objects with `===` (always `false` for two instances) or with a deep equality such as
`assert.deepStrictEqual` (the address is private, so two different valid addresses look equal). Use `equals()`, or
compare `toString()` when you mean the exact stored address.

:::note
Webda does not yet use the canonical form to identify accounts: `jane@example.com` and `jane+news@example.com` are
still two different [authentication](../../Security/Authentication.md) identities.
:::

## Provider rules

Some providers ignore characters in the local part. Two rules are built in:

| Domains                                                 | Ignored in `canonical` | Canonical domain |
| ------------------------------------------------------- | ---------------------- | ---------------- |
| `gmail.com`, `googlemail.com`                           | `.`                    | `gmail.com`      |
| `proton.me`, `protonmail.com`, `protonmail.ch`, `pm.me` | `.` and `_`            | unchanged        |

Dots are significant everywhere else. Add a rule for your own domain, for instance a Google Workspace one:

```typescript
import { Email } from "@webda/core";

Email.registerProvider({
  domains: ["example.com", "example.org"],
  ignore: ".",
  canonicalDomain: "example.com" // optional
});

Email.canonical("Jane.Doe@example.org"); // "janedoe@example.com"
```

Register rules once, at start-up, before any address is compared. A rule replaces the previous one of each listed
domain, and it does not recompute anything: a canonical form you computed or stored earlier keeps its old value.

## Addresses stored before the attribute was an Email

A store still reads a row holding an invalid address. The attribute is an `Email` with `valid === false`:

```typescript
const contact = await Contact.ref(uuid).get(); // the row holds "Not An Email"

contact.email.valid; // false
contact.email.toString(); // "Not An Email", as stored
contact.email.equals("Not An Email"); // false
await contact.save(); // the value is written back unchanged
```

Any value you assign or send is validated. A value loaded from the store and left unchanged is saved back as it was; a
client that sends it back in a full REST update is assigning it, so it gets `400`. To repair the row, assign a valid
address.

## Queries

A query compares the stored string. Normalise what you compare with, `bind` accepts an `Email`:

```typescript
import { bind } from "@webda/ql";

await Contact.query(bind("email = ?", [new Email("Jane+News@Example.com")]));
await Contact.query(bind("email IN ?", [["jane@example.com", "john@example.com"]]));
```

Written by hand, a list is `email IN ['a@x.com', 'b@x.com']`.

Addresses written by this version are stored in lowercase, so `email = 'Jane@Example.com'` does not find them. A value
stored by an earlier version may still be in mixed case: see [Upgrading](#upgrading). There is no query on the
canonical form: `jane@example.com` does not find `jane+news@example.com`.

## Arrays and nested objects

Only an attribute declared directly as `email: Email` (or `Email | null`) gets the accessor. With `Email[]` or
`{ email: Email }`:

- values received as operation input are stored as sent: not validated by the `Email` rules nor normalised
- arrays and nested objects reload with plain strings, not `Email` instances

Build the values yourself (`new Email(value)`) before storing them.

## Reading `User.email` and `Ident.email`

`User.email` and `Ident.email` are `Email` attributes. Code that used them as strings has to change:

| Before                                 | After                                  |
| -------------------------------------- | -------------------------------------- |
| `const to: string = user.email`        | `const to = user.getEmail()`           |
| `user.email === address`               | `user.email?.equals(address)`          |
| `user.email?.split("@")[1]`            | `user.email?.domain`                   |
| `user.email?.endsWith("@example.com")` | `user.email?.domain === "example.com"` |

`getEmail()` is defined on `User` and `Ident` and returns the stored string. On your own models use
`contact.email?.toString()`. Note that `equals()` is a canonical comparison: it ignores the `+tag`, which
`===` on strings did not.

## Upgrading

- `User.email` and `Ident.email` are no longer strings, see [above](#reading-useremail-and-identemail).
- An address stored before this version is normalised only when its row is saved again (a patch of another attribute
  does not do it on the native stores). Until then a mixed-case or padded one, `Jane@X.com`, reads as `jane@x.com`,
  but a query or a write condition on `jane@x.com` does not match it on the stores that compare the stored value: SQL,
  MongoDB, DynamoDB, Firestore. The memory and file stores do find it. See
  [below](#normalising-the-stored-addresses).
- Relational SQL stores plan every `format: email` string attribute as a `text` column, without a length bound in the
  database. This includes your own `@format email` string attributes.
- This version also fixes the stored schema of a model that subclasses a model of another package having value type
  attributes: that schema was empty. Released v3 SQL stores keep everything in the single `data` column and are not
  affected. A table created by the relational mode of a pre-release v4 build for such a model holds those attributes in
  `_extra`: run a schema sync once with `schemaSync: "alter"` to add the columns, then save every row again.

### Normalising the stored addresses

Save every row once, for each model with an `Email` attribute, `User` and `Ident` included:

```typescript
const contacts = [];
for await (const contact of Contact.iterate("")) {
  contacts.push(contact);
}
for (const contact of contacts) {
  await contact.save();
}
```

Read all the rows before saving the first one, as above: some stores page by offset, and a row written meanwhile can move
to a page already read.

Or lowercase and trim the attribute in the store itself, with its own tools. Values that are not addresses are saved
back unchanged by the loop.

### Cleaning `_extra`

The old copy stays in `_extra` after the rows are saved, and would be read again if the attribute were cleared later.
Remove it with the statement of your database:

```sql
-- PostgreSQL
UPDATE "<table>" SET "_extra" = "_extra" - 'email';

-- SQLite
UPDATE "<table>" SET "_extra" = json_remove("_extra", '$.email');
```

:::warning
Back up the table first, and run the statement only after **every** row has been saved again: it has no `WHERE`, so a
row not saved yet would lose its only copy. Repeat it for each attribute that moved to a column. Do not use the
PostgreSQL statement on SQLite: there `-` is a subtraction, and it destroys the whole content of `_extra`.
:::
