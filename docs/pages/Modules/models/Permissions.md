---
sidebar_position: 6
sidebar_label: Permissions
---

# Model Permissions

Webda uses a **model-centric permission model**: before running an operation a client sends, the framework asks the model class one question, its static `canAct`. **Models deny every request by default**: a model that defines no permission check is refused on every transport (REST, gRPC, MCP, GraphQL, GraphQL links and subscriptions).

## The `canAct` contract

The one framework entry point is the static method, declared on the base `Model` of `@webda/models`:

```typescript fragment
static canAct(context: IOperationContext, action: string, object?: Model): Promise<boolean | string> | boolean | string
```

| Parameter | Description                                                                               |
| --------- | ----------------------------------------------------------------------------------------- |
| `context` | The caller context: `context.getCurrentUserId()`, `context.getCurrentUser()`, the session |
| `action`  | The action being attempted (see [Action names](#action-names))                            |
| `object`  | The object the action targets, see [the object argument](#the-object-argument)            |

| Return value                        | Result  |
| ----------------------------------- | ------- |
| `true`                              | Allowed |
| `false`, a string, or anything else | Refused |

A string is the refusal reason: it is logged at `DEBUG` and **never sent to the client**. Returning the object itself is not an allowance (it was in v3). `canAct` may also throw (for example `RoleModel` throws `Forbidden` when there is no user): any error thrown by `canAct` counts as a refusal (non-HTTP errors are logged at `WARN`), on every path including GraphQL, so a failure can never answer differently from a refusal.

### The object argument

| Operation                                                                                                        | `object`                                                      |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| get, update, patch, delete, instance actions, behavior actions (binaries included), GraphQL links, subscriptions | The loaded object                                             |
| create                                                                                                           | The new object, built from the sanitized input, not saved yet |
| query (REST, gRPC, MCP, GraphQL lists, relation sub-queries, query subscriptions)                                | Each row, asked with `"get"`                                  |
| static (class-level) actions, model-registered static operations                                                 | `undefined`                                                   |

There is no class-level gate on queries: a query is the per-row `"get"` check, after the store filter of `getPermissionQuery` (see [Query filtering](#query-filtering)).

### Objects reached through a parent class

Stores are polymorphic: an object reached through a model class (the route, the queried class, a GraphQL link typed with the parent) may belong to a subclass with its own policy. The action is then allowed only when **both** classes allow it: `ReachedModel.canAct(ctx, action, object)` first, then `object.constructor.canAct(ctx, action, object)`. When the two are the same class the question is asked once. So a subclass can only tighten what its parent allows: an object of a closed subclass stays hidden through the parent's routes and queries, and an object of an open subclass stays hidden through a closed parent (reach it through its own routes). An object that is not an instance of the reached class at all (a misconfigured shared repository) is refused.

### The base implementation: delegate, otherwise deny

The base `Model.canAct` delegates to the **instance** method `canAct(context, action)` when `object` defines one (a subclass overrode it), and denies in every other case: no instance method, or no object. So:

- the instance form keeps working unchanged. `OwnerModel`, `User`, `RoleModel`, `Ident` and application models that override `canAct(context, action)` are asked through the static form;
- an instance-only model refuses every static action, until it overrides the static method;
- a model with neither form refuses everything. When such a model is exposed, the `DomainService` (and GraphQL) log one warning per model at startup: `X is exposed but denies every request: define static canAct`.

### Opting in

An open model says so explicitly, with the one-liner:

```typescript
import { UuidModel } from "@webda/models";

export class Tag extends UuidModel {
  name: string;

  static canAct(): boolean {
    return true;
  }
}
```

There is no configuration switch to open every model: the decision belongs to each model.

### The instance form

Use the instance form when the decision depends on the object only:

```typescript
import { UuidModel } from "@webda/models";
import type { IOperationContext } from "@webda/core";

export class Comment extends UuidModel {
  content: string;
  authorId: string;

  async canAct(context: IOperationContext, action: string): Promise<boolean | string> {
    if (action === "create") return context.getCurrentUserId() ? true : "Login required";
    if (action === "get") return true;
    return context.getCurrentUserId() === this.authorId ? true : "Author only";
  }
}
```

The framework still asks `Comment.canAct(context, action, object)`: the base static method forwards to this instance method for objects, and refuses static actions (there is none here).

### Instance and static together

Override the static method to control static actions, creation rules or class-level policy, and call `super.canAct(context, action, object)` to keep the instance check for objects:

```typescript
import { Action, OwnerModel } from "@webda/core";
import type { IOperationContext, OperationContext } from "@webda/core";

export class Report extends OwnerModel {
  title: string;

  /**
   * `rebuildAll` is for administrators; objects follow the OwnerModel rules (owner only, `public` readable)
   */
  static canAct(context: IOperationContext, action: string, object?: Report) {
    if (object === undefined) {
      return context.getSession()?.roles?.includes("admin") ? true : "Admin only";
    }
    return super.canAct(context, action, object);
  }

  @Action()
  static async rebuildAll(context: OperationContext): Promise<void> {
    // ...
  }
}
```

When both forms are not in the same class, the lower one matters:

- the **static form below** (or in the same class): it decides alone. `super.canAct(context, action, object)` asks the
  instance form when no other static form is above. When there is one, `super.canAct` is that one, and it does not know an
  instance form declared between the two: call `object.canAct(context, action)` to ask it. The start logs a warning;
- the **instance form below** the static one: **both must allow the action**, the static form first. A subclass closes
  what its parent opens this way, it never opens what its parent closes. This holds for every action on an object, for
  the rows of a query and for the subscriptions. A static action has no object: the static form decides alone.

Write the instance form as a method, unless a static form is below it or in the same class: that one decides alone, so
put the rule there. As a property (`canAct = async () => ...`) it only exists on the objects, so nothing
tells which class wrote it: it must allow the action next to any static form, even one below it. The start logs a warning
when the source of the class shows one.

```typescript
import { UuidModel } from "@webda/models";
import { IOperationContext } from "@webda/core";

export class Page extends UuidModel {
  title: string;
  published: boolean;

  static canAct(): boolean {
    return true;
  }
}

export class Draft extends Page {
  // Asked after Page.canAct, which cannot open what this method refuses
  async canAct(context: IOperationContext, action: string): Promise<boolean | string> {
    return this.published ? true : "Not published";
  }
}
```

The start logs a warning for such a model. To have the subclass decide alone, and to remove the warning, write its rule
in the static form: `static canAct(context, action, object)`. When the static form of the parent already calls
`super.canAct`, the instance form is asked twice: it must not have side effects.

A static-only model works the same way; its static method receives the object for object operations:

```typescript
import { UuidModel } from "@webda/models";
import type { IOperationContext } from "@webda/core";

export class Computer extends UuidModel {
  owner: string;
  name: string;

  static canAct(context: IOperationContext, action: string, object?: Computer): boolean | string {
    const userId = context.getCurrentUserId();
    if (!userId || !object) return "Login required";
    return object.owner === userId ? true : "Not your computer";
  }
}
```

### Static actions

A static (global) model action (`@Action()` on a static method, `PUT /<plural>/<action>`) is gated by `Model.canAct(context, "<action>")` **without object**. A refusal is a `403` (there is no object to hide). The same applies to model-registered static operations. Model actions have no `permission` option; the static `canAct` is the place to decide. A model that defines only the instance form refuses every static action; when it exposes some, the DomainService logs a warning at startup naming them.

A static action declared with parameters (`static async login(email: string, password: string)`) receives them, resolved from the input schema the compiler generates. Without an input schema (a model registered at runtime, an action declared without parameters) the action receives the request body, sanitized like model input (`__` and `_` attributes, protected and read-only attributes removed, no prototype keys), or the operation context when there is no body. Instance actions receive the context and read their input with `await context.getInput()`.

### Refused reads are 404

A refusal never reveals that an object exists:

- when the caller **may not read** the object (`canAct(ctx, "get", object)` refused), the operations addressing it by key answer **exactly like a missing key**: `404 Not Found`, message `Object not found`, same body, and the same `Store.WebNotFound` event. This covers the DomainService get, update, patch, delete, instance actions and behavior actions on REST, gRPC and MCP; a create under that parent (nested route, or the parent link in the input, on every transport including GraphQL); GraphQL single-object get, single link loads, update, delete and object subscriptions (`NOT_FOUND`); the audit trail of the object (unless the caller has the audit `readPermission`); and the InvitationService routes (`PUT`, answering an invitation, answers "Invitation is gone" (410) for a missing object and for an unreadable one without a pending invitation). A GraphQL **list** of links or maps drops the elements the caller may not read instead of failing;
- only when the caller **may read** the object but not perform the action does it get `403 Forbidden` (`Action <action> not allowed`), e.g. updating a public object owned by someone else;
- a refused `"create"` and a refused static action are a `403`: there is no object;
- an object whose own class restricts the operation with [`@Restrict`](../../Concepts/Models/Models.md#objects-of-a-restricted-subclass) is a missing object, whatever `canAct` answers;
- list queries and creates with a natural key are outside this rule: see their sections.

`Audit.Subject` takes the model name from the client. For a model the domain does not serve reads of (`@Restrict`, or `@Restrict("get")`, and the authentication models of `INTERNAL_MODELS`, even listed in the `models` of a DomainService) it answers exactly like an unknown model, whatever the key, unless the caller has the audit `readPermission`.

The history read through `canAct("audit")` is the one of the object, not of its key: when an object was deleted and another one created with the same key (a natural key such as a slug), the new one shows the entries recorded since that delete only. The entries before it stay in the log for callers with `readPermission`. The successful delete of an object is recorded at every audit `level` for this reason.

There is no separate 401 for "not logged in".

## Where permissions are enforced

The checks run on **operations sent by clients**, through the shared helpers exported by `@webda/core`: `checkModelPermission(object, context, action, model?)` for objects and `checkStaticModelPermission(model, context, action)` for static actions. One helper, one meaning of "allowed", on every transport:

| Entry point                                                                                                                                                                                         | Check                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| DomainService operations (`<Model>.Get`, `.Create`, `.Update`, `.Patch`, `.Delete`, `<Plural>.Query`, model actions). Every transport that dispatches operations goes through them: REST, gRPC, MCP | See the table below                                                  |
| Behavior actions (`<Model>.<Attribute>.<Action>`, binary attach/challenge/download included)                                                                                                        | `canAct(ctx, "<attribute>.<action>", object)` on the parent object   |
| GraphQL single-object reads, link loads, mutations and subscriptions                                                                                                                                | The same helpers (`NOT_FOUND` / `PERMISSION_DENIED`)                 |
| GraphQL list queries, relation sub-queries (`ModelRelated`), query subscriptions                                                                                                                    | The same query filtering as the DomainService                        |
| Operations registered on a model (`registerOperation` with `model:`)                                                                                                                                | `canAct(ctx, "<method>", object)`, or without object for static ones |
| Audit read operations                                                                                                                                                                               | `canAct(ctx, "audit", object)`                                       |

Server code is trusted: calling the model API directly (`Post.ref(uuid).get()`, `Post.create(...)`, `Post.query(...)`, `useRepository(Post)`) does **not** check permissions. Call `checkModelPermission` yourself when server code acts on behalf of a client.

### Nested routes and parent models

Across all transports (REST nested routes like `/companies/{pid.0}/users`, GraphQL, gRPC, and MCP), operations on an existing child model (`get`, `query`, `update`, `patch`, `delete`, model actions, and behavior actions) are gated by the **child model's own `canAct`**, not by the parent's `get` permission. This allows users to access specific child records without having read access to the parent model itself.

The URL of a nested route must still be true: the object is answered `404 Not Found`, exactly like a missing one, unless it belongs to the parent the URL names, and that parent to the one before it. `GET /companies/c2/users/u1` does not find a user of `c1`, whatever the caller may read, and a list under parents that do not follow each other is empty. This holds for get, update, patch, delete, model actions and behavior actions. The other transports address the object by its key alone: they have no parent to compare. A static action receives the parent id of its URL as a parameter, unchecked.

Only **`create`** checks the permission on the parent (`canAct(context, "get", parent)` via `checkModelParent`) so callers cannot attach new children to an unreadable or missing parent. If reading or modifying a child should also depend on the parent's permissions, check the parent explicitly inside the child model's `canAct`.

A parent is **required** unless the attribute is declared optional (`folder?: ModelParent<Folder>`). Without it a create is a `400 Bad Request` (`"folder" is required`) on every transport, once the caller is allowed to create, and so is an update or a patch that empties it. The parent comes from the nested URL, the input, or the server (`prepareCreate`). A `@readOnly` parent is not in the input schema: only the nested URL or the server can give it.

## Action names

| Action string            | Triggered by                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------- |
| `"get"`                  | `GET /<plural>/{pk}` (`<Model>.Get`), and each row of a query                       |
| `"create"`               | `POST /<plural>` (`<Model>.Create`)                                                 |
| `"update"`               | `PUT /<plural>/{pk}` and `PATCH /<plural>/{pk}` (`<Model>.Update`, `<Model>.Patch`) |
| `"delete"`               | `DELETE /<plural>/{pk}` (`<Model>.Delete`)                                          |
| `"<action>"`             | An instance action, by its exposed name: `PUT /<plural>/{pk}/<action>`              |
| `"<action>"` (no object) | A static action: `PUT /<plural>/<action>`                                           |
| `"<attribute>.<action>"` | A behavior action, e.g. `"avatar.download"`, `"avatar.attachChallenge"`             |
| `"audit"`                | Reading the audit trail of the object                                               |

There is no `"query"` or `"patch"` action: a query is filtered with `"get"` (see below), and a patch is an `"update"`.

## How each operation is checked

| Operation      | Check                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Get            | The object is loaded, then `canAct(ctx, "get", object)`                                                                                                                                                                                                                                                                                                                                          |
| Create         | The object is built from the sanitized input; when the model has a parent (`ModelParent`), the parent must exist and be readable (otherwise 404); `prepareCreate(ctx)` is called when the model defines it, then `canAct(ctx, "create", object)`; nothing is saved when it is refused. The object is created with the repository `create`, never upserted: an existing key is a **409 Conflict** |
| Update / Patch | The key comes from the URL (a body carrying another key is a **400**), then `canAct(ctx, "update", object)` on the **stored** object, before the client input is applied; moving the object to another parent requires reading the new parent                                                                                                                                                    |
| Delete         | `canAct(ctx, "delete", object)`                                                                                                                                                                                                                                                                                                                                                                  |
| Action         | `canAct(ctx, "<action>", object)` before the action runs; `canAct(ctx, "<action>")` for a static action                                                                                                                                                                                                                                                                                          |
| Query          | Permission query, then `canAct(ctx, "get", row)` on each result (see below)                                                                                                                                                                                                                                                                                                                      |

### Client input

Every string of the request body is HTML-sanitized first (tags removed, entities escaped), except the attributes the model gives another mode with `@sanitize none`, `html` or `markdown` (see [Text sanitization](./Defining-Models.md#text-sanitization--sanitize)). The `markdown` mode needs the `micromark` and `micromark-util-decode-string` packages installed in the application (the build fails without them). The GraphQL mutations call the same model operations: their input is sanitized and validated the same way (see [@webda/graphql](../graphql/README.md)). The body is read once: the object validated against the operation input schema is the one handed to the authorizers and the one the model receives (`DomainService.getModelInput()`), so what is stored is what was validated. Do not override `getModelInput()` to read the raw body (`context.getInput({ raw: true })`): tag the attributes instead.

The keys that reach a prototype (`__proto__`, `constructor`, `prototype`) or shadow a member of `Object.prototype` (`toString`, `valueOf`, `hasOwnProperty`...) are dropped from the body at any depth, on every transport: an object holding `toString` no longer converts to a string for the code that reads it later, so no stored object holds one. This only matters for free-form attributes (a map keyed by client strings): a declared attribute cannot have such a name.

Then, before input reaches a model, the DomainService (and GraphQL) removes:

- the attributes marked `@serverOnly` in the model: they are only stored;
- the attributes marked `@readOnly` in the model (or declared `readonly`): server-managed dates, roles and the like. The parent link of a create is kept (and checked against the parent);
- behavior attributes (changed only through the behavior's actions);
- the attributes returned by the model's optional static `getProtectedAttributes(context?)`. `OwnerModel` protects `_user`, so the owner can never be set or changed by a client. The caller context is passed, so the list can depend on who asks (see [Per-caller field rules](#per-caller-field-rules)).

A `@readOnly` or `@serverOnly` attribute is not part of the input schema, so a client sending one is answered `400` before this step (see [Attribute visibility](../../Concepts/Models/Models.md#attributes)). The name of an attribute means nothing: a `_` or `__` prefix does not protect it, the annotation does. The build and the `webda/model-attribute-visibility` ESLint rule report a prefixed attribute without its annotation.

```typescript
import { UuidModel } from "@webda/models";

export class Theme extends UuidModel {
  // Written by clients, whatever its name
  color: string;
  /**
   * Set by the server
   * @readOnly
   */
  publishedAt: Date;
  /**
   * Never sent, never accepted
   * @serverOnly
   */
  signingKey: string;

  static canAct(): boolean {
    return true;
  }
}
```

The rules above apply to create, update, patch and the GraphQL mutations. The input of an instance action or a behavior action is handed to the action as is: validating and filtering it is the action author's responsibility.

On update and patch the key comes from the URL (or the GraphQL `uuid` argument): primary-key fields in the input that differ from it are a `400` (`BAD_USER_INPUT`), equal ones are dropped. A query (`q`) that is not a string is a `400`.

### Existing keys

For a `UuidModel` (`uuid` primary key) a client `uuid` is **ignored on create**: the key is always generated, so a create can neither target an existing object nor reveal that a uuid exists. This also means a `User` record cannot be created through REST/GraphQL with a chosen uuid (users are created by the authentication services).

Models with a natural key (e.g. a `slug`) keep the client key. Creating over an existing key is a `409 Conflict` (GraphQL `CONFLICT`), whether the caller can read the existing object or not, and the existing object is left unchanged. This 409 is the one remaining way to learn that a key exists: it is inherent to client-chosen keys. Use generated keys for objects whose existence is sensitive.

### Relations

`Contains` relations are dropped from the input, and the target of any other link must be readable by the caller, see [Links set by a client](./Relationships.md#links-set-by-a-client).

### Per-caller field rules

A field some callers may write and others not (an admin sets `roles`, the owner edits the rest) is **protected per caller**: `getProtectedAttributes(context)` receives the caller context on every client write (REST, gRPC, MCP, GraphQL, offline sync), on create, update and patch, and the attributes it returns are dropped from the input before the object is loaded. The request itself succeeds without them, like a `_` attribute sent by a client; the stored value is kept on update and patch.

```typescript
import { UuidModel } from "@webda/models";
import type { IOperationContext } from "@webda/core";

export class Account extends UuidModel {
  owner!: string;
  name!: string;
  roles?: string[];

  static isAdmin(context?: IOperationContext): boolean {
    return context?.getSession()?.roles?.includes("admin") === true;
  }

  // Only an admin may write `roles`; `owner` is never taken from a client
  static getProtectedAttributes(context?: IOperationContext): string[] {
    return Account.isAdmin(context) ? ["owner"] : ["owner", "roles"];
  }

  prepareCreate(context: IOperationContext): void {
    this.owner = context.getCurrentUserId();
  }

  async canAct(context: IOperationContext, action: string): Promise<boolean | string> {
    if (!context.getCurrentUserId()) return "Login required";
    return context.getCurrentUserId() === this.owner || Account.isAdmin(context);
  }
}
```

Treat a missing context as an unknown caller, never as a privileged one: `sanitizeModelInput(model, input)` without a context is what a unit test or a server-side helper calls, and the rule above protects `roles` then. The rule is about the **caller** (its session, user, roles), not the input: it must not read the request body.

To refuse the whole request instead of dropping the field (a `403`), check the input in `canAct(context, "update")` with `await context.getInput()`: the body is the raw client input, so only look at the fields the rule is about. This form depends on the transport carrying the input in the context (REST does), the protected form does not.

There is no per-field hook on the object itself: the v3 `attributePermission(key, value, "WRITE", context)` is not called by any v4 path (`IAttributeLevelPermissionModel` is deprecated). Per-field **read** rules go through `toDTO()` (see [Exposing fields conditionally](#exposing-fields-conditionally--dto-pattern)).

### Server-managed fields on create

A model can define `prepareCreate(context)`: it is called on the new object, after the client input is loaded and before the `"create"` check. Use it to set fields that come from the caller, never from the client:

```typescript
import { UuidModel } from "@webda/models";
import type { IOperationContext } from "@webda/core";

export class Draft extends UuidModel {
  title!: string;
  authorId!: string;

  static getProtectedAttributes(): string[] {
    return ["authorId"];
  }

  prepareCreate(context: IOperationContext): void {
    this.authorId = context.getCurrentUserId();
  }

  async canAct(context: IOperationContext, action: string): Promise<boolean | string> {
    if (!context.getCurrentUserId()) return "Login required";
    return context.getCurrentUserId() === this.authorId;
  }
}
```

### Query filtering

A query (`<Plural>.Query`, the GraphQL list query, relation sub-queries and query subscriptions) is checked, then filtered:

- a client query that reads an attribute **that is not in the output schema** of the model, at any depth, in its filter or its `ORDER BY` (`passwordHash = '...'`, `profile.secret LIKE 'a%'`), is a `400`: matching rows would reveal the value. This covers the `@serverOnly` attributes and the ones the declared `toDTO()` leaves out ([rule](../../Concepts/Models/Models.md#what-a-client-query-can-read)). The `filter` argument of GraphQL links and maps follows the same rule (`BAD_USER_INPUT`);
- its `LIMIT` is capped at `MAX_QUERY_LIMIT` (1000);
- a model defining neither `canAct` form gets an empty result: the store is not asked.

These checks apply to the generated operations and to `queryModelWithPermissions(model, query, context)` of `@webda/core`. **`Model.query()`, `Model.iterate()` and the methods of a repository or a relation do not filter**: they return every matching object, whoever the caller is. Call `queryModelWithPermissions()` when a query of your code answers a caller.

1. When the model class has a static `getPermissionQuery(context)` returning `{ query, partial }`, that filter is ANDed into the client query. Both sides are parsed and combined as expressions, so a client `OR` cannot escape the filter. The client `ORDER BY`, `LIMIT` and `OFFSET` are kept.
2. Every result is checked with `canAct(ctx, "get", row)` and the refused ones are dropped. This also applies when the permission query is not `partial`, so a subclass that overrides `canAct` while inheriting `getPermissionQuery` never leaks objects.

Rows dropped by step 2 are replaced by continuing the scan in the store (next pages, asking only for the missing rows), so a page is full unless the store has no more matches or the scan budget is spent: `SCAN_FACTOR` (10) times the page `LIMIT` rows, between `MIN_SCANNED_ROWS` (100) and `MAX_SCANNED_ROWS` (10000), and at most `MAX_REFILL_PAGES` (100) store pages. When the budget is spent the page can be shorter than its `LIMIT`. Page on the token, not on the page size.

The items the store reads, matching or not, are bounded too ([limits](../core/Stores.md#work-done-for-a-client-query)). A page that ends there carries a `continuationToken`, even empty. While every row is refused, the query reads on, by larger pages, to the point where the same query matching nothing ends: both then answer the same, and take the same number of pages. The rows refused count in the same limits (`maxItems`, `maxTime`, and `MAX_REFILL_PAGES` store pages), so the cost of one request stays bounded; past them the token is given. A precise `getPermissionQuery` filters in the store and avoids the extra scans.

A query can also return the **total** of its matches (`count: true`, or the GraphQL `total` field), only when `getPermissionQuery` returns `partial: false`: see [Query totals](../../Concepts/Stores/Query-Total.md).

**Continuation tokens are sealed** on every query: the store token is encrypted with the `CryptoService` (random IV, fixed-size padding), because store tokens count or name rows (Postgres/Firestore offsets, memory offsets, Dynamo keys) and would reveal hidden matches. A token is **bound** to the model, the query (its filter and `ORDER BY`, without `LIMIT`/`OFFSET`) and the caller (user id, or "anonymous"), and **expires after one hour** (`CONTINUATION_TOKEN_TTL_MS`). Send it back unchanged in `OFFSET "<token>"` of the same query, as the same caller, within the hour; any other value, another query, another model, another caller or an expired token is a `400`, and paging restarts from the first page. The `LIMIT` is not part of the binding: the same query may page on with another page size. Anonymous callers share one binding: a token continues the same filter for any anonymous caller, which reveals nothing beyond what any of them can page through, as long as `canAct` and `getPermissionQuery` decide on the user id only (not on other session state such as a cart or an IP). Tokens follow the CryptoService key rotation.

**What remains**: on a model whose `query` permission is only decided by `canAct`, with many objects, a query whose refused rows go over these limits (20,000 items or 5 seconds by default) answers empty pages with a token, or a page shorter than its `LIMIT`. Their number and their time then tell roughly how many hidden rows match, on the stores that filter by themselves first (PostgreSQL, SQLite, MongoDB, Firestore for the conditions it evaluates). Return a precise `getPermissionQuery` for such a model: the database then never returns the hidden rows, and nothing remains to be seen.

`getPermissionQuery` is **inherited**, also by subclasses that override `canAct` (typically to add restrictions and call `super`): a store filter fails closed, it can only hide rows. A subclass whose `canAct` is more permissive than its parent's overrides `getPermissionQuery` too (returning `null` disables the store filter, leaving only the `canAct` filter):

```typescript
import { User as WebdaUser } from "@webda/core";

export class User extends WebdaUser {
  // Everyone may read every profile in this application
  async canAct() {
    return true;
  }

  static getPermissionQuery() {
    return null;
  }
}
```

Build permission queries with `bind()` (or the escaping template) from `@webda/ql`, never by concatenating user ids:

```typescript
import { UuidModel } from "@webda/models";
import type { IOperationContext } from "@webda/core";
import { bind } from "@webda/ql";

export class Draft extends UuidModel {
  authorId: string;

  static getPermissionQuery(context: IOperationContext) {
    return { query: bind("authorId = ?", [context.getCurrentUserId()]), partial: false };
  }

  async canAct(context: IOperationContext): Promise<boolean> {
    return context.getCurrentUserId() === this.authorId;
  }
}
```

### Binaries

Binary attributes (`Binary`, `Binaries`) are behaviors: their actions are checked on the parent object with the dotted name, e.g. `canAct(ctx, "avatar.attachChallenge", object)`, `"avatar.attach"`, `"avatar.download"`, `"avatar.downloadUrl"`, `"photos.get"`, `"photos.deleteAt"`, `"avatar.setMetadata"`. `OwnerModel` allows the read actions (`download`, `downloadUrl`, `get`, `getUrl`) of its `Binary` and `Binaries` attributes on `public` objects to anyone, like `"get"`. An action with one of these names on another behavior is not a binary read: it follows the rule of the other actions (override `readsBinary(action)` for a behavior of your own that holds public content).

The challenge (`PUT /<plural>/{uuid}/<attribute>` with `{ hash, challenge, size, name, mimetype }`) attaches an existing binary **only with proof of possession**: the `challenge` is the md5 of `"WEBDA"` + the content, so only a client holding the content can produce it. The challenge is **never sent to clients nor persisted on the object**: it is not part of the schema of a binary attribute (so no REST, GraphQL or MCP output carries it), `BinaryMap` never loads it (maps persisted before 4.0.0-beta.5 carry one: it is dropped on load) and `uploadSuccess` never stores it, so a reader of an object sees the hash of its binaries but cannot copy the proof.

**Upgrade.** Before 4.0.0-beta.5 the challenge was persisted and sent to every reader, so any value seen then may be known to others. The proofs stored by the services before the upgrade (FileBinary `_<challenge>` markers, S3 `challenge_` keys, GCS `challenge` metadata) are therefore not trusted: a challenge on a binary that only has a legacy proof answers an upload URL and attaches nothing, and the first client to upload the content again writes the new proof (`proof_<challenge>` marker / key, `proof` metadata), after which the dedupe works as before. Residual: the formula did not change, so a value leaked before the upgrade becomes a valid proof again once that binary has been re-uploaded; binaries whose challenge may have leaked and that must stay private are to be re-uploaded as new content (or kept non-dedupable by never re-uploading them).

The hash alone never attaches a binary:

- `FileBinary`: with the matching challenge the binary is attached without upload; otherwise the challenge answers an upload URL and attaches nothing, and the upload stores the content, verifies it against the announced hash and attaches it then. Upload tokens only upload and download tokens only download; both are short-lived (60 seconds for an upload, the `expires` of the signed download URL);
- `S3Binary` and the GCS `Storage`: an existing binary is attached only when the challenge matches the one stored with it (the uploader's); otherwise the upload URL is returned without attaching. New content is attached before its upload: the signed PUT carries `Content-MD5`, so the bucket only ever stores the bytes of the announced hash under that key.

## Built-in permission models

### `OwnerModel`

- `_user` is the owner. On create it is set from the caller (`prepareCreate`); it is protected, so a client cannot set it on create or change it through update or patch.
- `canAct` (instance form): `"get"` and the binary read actions are allowed to anyone when `public` is `true`; every other action needs a logged-in caller who is the owner. Anonymous create is refused. Static actions are refused unless a subclass overrides the static `canAct`.
- `getPermissionQuery`: `_user = <caller> OR public = TRUE` (only `public = TRUE` for anonymous callers), with the user id escaped.

A subclass that wants ownership transfer overrides `getProtectedAttributes()` and checks the transfer in its `canAct`.

### `User`

`canAct` allows a user to act on its own object only, and `getPermissionQuery` (`uuid = <caller>`, escaped; nothing for anonymous callers) keeps users from being enumerated, also in subclasses. `_roles` and `_groups` are server-managed: a user cannot grant itself roles or groups.

### `RoleModel`

`getRolesMap()` maps an action to the role it requires; `isPermissive()` decides for actions without a mapping. Roles come from the current user (`user.getRoles()`), see [Roles of a session](#roles-of-a-session). Anonymous callers are refused every action (single objects answer 404, lists are empty).

### Roles of a session

`session.roles` is a copy of `user.getRoles()` of the user the session is logged as. It is what `RoleModel`, an operation `permission` such as `roles CONTAINS 'admin'`, the audit `readPermission` and a feature flag `condition` read. The copy is refreshed from the user when a request starts and before an operation is authorized, and a login clears it, so a session never keeps the roles of the user that was logged before on it.

The roles read from a user are reused for 10 seconds per process before the user is read again: this is the longest a removed role keeps working. Change it with `setSessionRolesMaxAge(ms)` (`0` reads the user on every request), or call `clearSessionRoles(userId)` where the application changes the roles of a user: it acts on the process that calls it, the other instances follow within the 10 seconds. Requests that need the same user at the same time share one read, and a request reads its user once.

An access token issued by the application follows the same rule: its `roles` claim is not used when the user object has `getRoles()`. Only the roles asserted by a client certificate or by the access token of another issuer are kept, since that credential is verified on every request; when it asserts none, they are read from the user.

A deleted user has no role, and a connection that stays open with its session (WebSocket, stream) ends with `Session ended` rather than with a refusal. Neither has a user that cannot be read, or not within 5 seconds: a warning is logged, the next read is tried after one second, and the roles the session had come back with it.

The application may also write `session.roles` itself, after `login()`. They are kept as long as the user model does not define its roles, that is when the user object has no `getRoles()` or only inherits the one of the framework `User`. Overriding `getRoles()` makes the user the only source of the roles. To take them all back, write `session.roles = []`: `undefined` is also what a session holds while its user cannot be read, and the roles it had come back after that.

### `ResourceAcl`

An array of entries `{ action, type: "USER" | "GROUP", principal, allow }` stored as a model attribute. Its `canAct(context, action)` has the instance signature: an entry matches when its action is the requested one and its principal is the caller id (`USER`) or one of the caller groups (`GROUP`, from `user.getGroups()`). A matching deny wins, then a matching allow; otherwise the action is refused. Entries without a principal, and anonymous callers, match nothing. Delegate to it from the model:

```typescript
import { Action, ResourceAcl } from "@webda/core";
import type { Ace, IOperationContext, OperationContext } from "@webda/core";
import { UuidModel } from "@webda/models";

export class Document extends UuidModel {
  title: string;
  acl: Ace[];

  // Editors may change the document, not its ACL
  static getProtectedAttributes(): string[] {
    return ["acl"];
  }

  async canAct(context: IOperationContext, action: string) {
    return ResourceAcl.from(this.acl ?? []).canAct(context, action);
  }

  // Changing the ACL goes through its own action, allowed by its own ACE
  @Action()
  async setAcl(context: OperationContext<{ acl: Ace[] }>) {
    this.acl = (await context.getInput()).acl;
    await this.save();
  }
}
```

Without `getProtectedAttributes`, anyone allowed `"update"` could rewrite the ACL and grant themselves every action.

## Exposing fields conditionally — DTO pattern

Permissions decide whether an object is returned, not which of its fields: `@serverOnly` attributes are never sent (they are left out of the default `toDTO()` and of the GraphQL types), and `toDTO()` can be overridden for other field-level rules. Every operation transport (REST, GraphQL, gRPC, MCP) answers a model returned by an operation, alone, in an array or in a plain object such as a query page, with its `toDTO()`, called as the caller (`useContext()` is the request context), so a DTO can depend on who asks. The fields of a GraphQL model type, relations included, are read from it too: an attribute `toDTO()` removes is `null`. The target of a GraphQL relation is always read, as the caller: a copy of its attributes stored in the link only gives its key.

Upgrading: a GraphQL link or map whose stored copy held every selected field was answered without reading the targets. Now:

- each target counts in `maxOperationsPerRequest` (10 by default): when a list has more targets than what is left, the whole list is `null` with a `TOO_MANY_OPERATIONS` error. Raise the limit if your clients read longer lists;
- the `filter` argument is evaluated after the target is loaded, on its current attributes: the targets it leaves out are read and counted too;
- a target that no longer exists, or that the caller may not read, is left out of the list.

A field of the `Object` scalar is converted at any depth: the promises in its value are awaited, its models are sent as their `toDTO()`, and a value that is circular or holds a stream is an error.

## Verify

```bash
cd packages/core
pnpm vitest run src/services/domainservice-permissions.spec.ts
cd ../graphql
pnpm vitest run src/permissions.spec.ts
```

## See also

- [Defining Models](./Defining-Models.md) — model base classes
- [Actions](./Actions.md) — `@Operation` and action names
- [Lifecycle](./Lifecycle.md) — when `canAct` is called in the request flow
- [Behaviors](../../Concepts/Models/Behaviors.md) — dotted action names
- [@webda/core Context](../core/Context.md) — context API (user ID, session)
