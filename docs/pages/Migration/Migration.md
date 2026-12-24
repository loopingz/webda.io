# Migration

`webdac code` (from `@webda/compiler`) migrates the application sources to the current Webda version: it moves
imports to the packages that now own them, drops registrations the framework now does for you, and annotates the
`_` and `__` attributes of your models (`@readOnly`, `@serverOnly`). It edits the files
listed by your `tsconfig.json` in place, so commit first.

```bash
webdac code                            # run every migration module
webdac code --module updateImports     # run only one module
```

See [`webdac code`](../Modules/compiler/CodeGen.md) for the migration modules.

The v3 to v4 guides cover the changes `webdac code` does not rewrite:

- [Stores](./Stores-v3-to-v4.md)
- [Authentication](./Authentication-v3-to-v4.md)
- [Cron](./Cron-v3-to-v4.md)

## `_` and `__` attributes

Webda 3 treated `_name` as read-only and `__name` as server-only. Webda 4 does not read the name of an attribute:
only `@readOnly` (or the `readonly` modifier) and `@serverOnly` protect it, see
[Attributes](../Concepts/Models/Models.md#attributes). `webdac code --module visibility` adds the annotations, and
`webdac build` and the `webda/model-attribute-visibility` ESLint rule report the attributes left without one.

What changes with it:

- a `__name` attribute without `@serverOnly` is sent to clients, and a `_name` one without `@readOnly` is accepted
  from them;
- a client sending a `@readOnly` or `@serverOnly` attribute is answered `400` (Webda 3 ignored it);
- `ctx.write(model)` and the chunks of a streamed operation send the `toDTO()` of the model: a model overriding
  `toDTO()` starts from `super.toDTO()` to leave its `@serverOnly` attributes out;
- `getClientWritableAttributes()` is no longer read: an attribute is writable unless annotated;
- `stripPrivateFields()` and the fourth argument of `JSONUtils.stringify()` are removed;
- gRPC messages keep their `_name` attributes;
- an attribute named `__name` is exposed as `_name` in GraphQL, where `__` names are reserved;
- `InvitationService` refuses to start when its `attribute` or `pendingAttribute` can be set by a client: annotate
  them on the model.

## `ref.get()` on a missing object

Webda 3 returned `undefined` from `Model.ref(key).get()` and `link.get()` when the object did not exist. Webda 4
throws a `ModelNotFoundError`, answered as a `404`. Code like this compiles, and its check is never reached:

```typescript
const project = await Project.ref(uuid).get();
if (!project) {
  // Webda 3 only
}
```

Where a missing object is an expected case (create on first use, optional parent), call `getOrNull()`: it returns
`null` instead of throwing. Where the object must exist, drop the check: the `404` is already the answer. See
[Missing keys](../Concepts/Stores/Repositories.md#missing-keys).

## `_creationDate` and `_lastUpdate`

Webda 3 set `_creationDate` when an object was created and `_lastUpdate` on every write, on every model. Webda 4
sets a date only on the attributes a model tags, under the name it wants:

```typescript
export class Post extends UuidModel {
  /** @createdAt */
  _creationDate: Date;
  /** @updatedAt */
  _lastUpdate: Date;
}
```

Without the annotations the attributes are ordinary ones: objects created after the migration have no creation
date, and nothing moves `_lastUpdate`. `webdac build` warns about each attribute named `_creationDate`,
`creationDate`, `_lastUpdate` or `lastUpdate` that is not tagged. Declare them on a base class of your application
to keep them on every model. See [Creation and update dates](../Concepts/Models/Models.md#creation-and-update-dates).

The stores no longer write `_lastUpdate` by themselves in `incrementAttributes`, `upsertItemToCollection` and
`deleteItemFromCollection`: they write the `@updatedAt` attribute of the model, when it tags one.

## Input is validated against the model schema

A request is checked against the input schema `webdac build` generates from the model: a payload Webda 3 let
through can be answered `400 InvalidInput`. Two cases come up in a migration.

**`/uuid must match format "uuid"`.** `UuidModel`, and so the core `User`, declares `uuid` with `@format uuid`. A
model whose stored identifiers are not UUIDs redeclares the attribute, which drops the format:

```typescript
export class Customer extends UuidModel {
  /** Identifier given by the billing system */
  declare uuid: string;
}
```

**`must NOT have additional properties`.** An object type accepts the keys it declares and no other. Say so in the
type when an attribute takes free keys:

```typescript
export class Account extends UuidModel {
  // Any key
  settings: Record<string, any>;
  // Known keys, and any other
  preferences: { theme?: string; [key: string]: any };
  // The same on a type declared elsewhere
  profile: Profile & { [key: string]: any };
  /**
   * Or without touching the type
   * @additionalProperties true
   */
  legacy: Profile;
}
```

See [Open objects](../Concepts/Models/Models.md#open-objects).

## Node.js

Webda 4 requires the latest security release of Node.js 24 or 26. See [Node.js support](./NodeJS.md) for the reasons
and what it means for your application.
