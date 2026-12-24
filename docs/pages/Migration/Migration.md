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

## Node.js

Webda 4 requires the latest security release of Node.js 24 or 26. See [Node.js support](./NodeJS.md) for the reasons
and what it means for your application.
