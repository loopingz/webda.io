---
sidebar_position: 4
sidebar_label: Lifecycle and Events
---

# Model Lifecycle and Events

Every Webda model emits typed events before and after each store operation. You can listen to these events to implement side effects like sending notifications, updating caches, or enforcing cross-model constraints.

## Lifecycle event phases

For each mutation operation, two events fire — one _before_ (allows interception) and one _after_ (notifications only):

| Operation      | Before event    | After event      |
| -------------- | --------------- | ---------------- |
| Create         | `Create`        | `Created`        |
| Update (full)  | `Update`        | `Updated`        |
| Partial update | `PartialUpdate` | `PartialUpdated` |
| Delete         | `Delete`        | `Deleted`        |
| Patch          | `Patch`         | `Patched`        |
| Query          | `Query`         | `Queried`        |

## Event type definitions

```typescript
// From packages/models/src/model.model.ts
export type ModelEvents<T = any> = {
  Create: { object_id: string; object: T };
  PartialUpdate: any;
  Delete: { object_id: string };
  Update: { object_id: string; object: T; previous: T };
  Patch: { object_id: string; object: T; previous: T };
  Query: { query: string };
  Aggregate: { query: any };

  // After-events
  Created: { object_id: string; object: T };
  PartialUpdated: any;
  Deleted: { object_id: string };
  Patched: { object_id: string; object: T; patch: Partial<T>; previous: T };
  Updated: { object_id: string; object: T; previous: T };
  Queried: { query: string; results: T[]; continuationToken?: string };
  Aggregated: { query: any; rows: any[]; native: boolean };
};
```

## Declaring custom events

Extend `ModelEvents<T>` with your own custom events using `WEBDA_EVENTS`:

```typescript
import { Model, WEBDA_PRIMARY_KEY, WEBDA_EVENTS, ModelEvents } from "@webda/models";

export class PostEvents<T extends Post> {
  Publish: { post: T };
}

export class Post extends Model {
  [WEBDA_PRIMARY_KEY] = ["slug"] as const;
  [WEBDA_EVENTS]: ModelEvents<this> & PostEvents<this>;

  slug!: string;
  title!: string;
  status!: "draft" | "published" | "archived";
}
```

## Emitting events from a model

```typescript fragment
// In an @Operation method or service
export class Post extends Model {
  [WEBDA_PRIMARY_KEY] = ["slug"] as const;
  [WEBDA_EVENTS]: ModelEvents<this> & PostEvents<this>;
  slug!: string;
  status!: "draft" | "published" | "archived";

  async publish(destination: "linkedin" | "twitter"): Promise<string> {
    this.status = "published";
    await this.save();

    // Emit a custom event
    this.emit("Publish", { post: this });
    return `${destination}_${this.slug}_${Date.now()}`;
  }
}
```

## Listening to events on a repository

```typescript fragment
import { Post } from "./models/Post.model";

// Listen on the Post repository for any Created event
Post.getRepository().on("Created", ({ object }) => {
  console.log(`Post created: ${object.slug}`);
});

Post.getRepository().on("Updated", ({ object, previous }) => {
  console.log(`Post updated: ${previous.title} → ${object.title}`);
});
```

## Listening to events in a service

In Webda services, subscribe on the model repository with `useRepository(Model).on(...)`, for example in `init()`:

```typescript fragment
import { Bean, Service, useRepository } from "@webda/core";
import { Post } from "../models/Post.model";

@Bean
export class NotificationService extends Service {
  async init(): Promise<this> {
    await super.init();
    useRepository(Post).on("Created", ({ object }) => {
      this.log("INFO", `Post created: ${object.slug}`);
      // Send notification, update search index, etc.
    });
    useRepository(Post).on("Deleted", ({ object_id }) => {
      this.log("INFO", `Post deleted: ${object_id}`);
    });
    return this;
  }
}
```

## Reading and saving

A model is read to look at it, or to change it. The read says which:

```typescript fragment
const post = await Post.ref("hello-world").get(); // read-only
post.title = "New Title"; // does not compile
await post.save(); // does not compile, and throws if a cast hides it

const editable = await Post.ref("hello-world").getForUpdate();
editable.title = "New Title";
editable.meta.views++;
await editable.save(); // patches { title, "meta.views" }
await editable.save(); // nothing changed: nothing is written
```

- `get()`, `getOrNull()`, `query()`, `iterate()` and the links (`comment.post.get()`) return a `ReadOnly<Model>`: the
  attributes of the model cannot be assigned and it has no `save()`. Only the type says so: nothing is frozen, and the
  `save()` of a model that was read this way throws. `ReadOnly<T>` (`@webda/models`) is one level deep: an object or a
  list that the model holds can still be changed (`post.meta.views++` compiles), but nothing records the change, so
  no `save()` writes it. Take the editable form first.
- `getForUpdate()` returns the editable model. A read-only model gives its editable form with `forUpdate()`: the same
  object, so what one shows the other shows too. There is no cache of the objects: two reads of the same record are two
  objects.
- `save()` on the editable model writes the paths that changed, with one patch. An attribute holding an object is
  written by path (`"address.city"`), a list changed in place is written whole, a `Date`, a `Map`, a `Set` or the
  object of another class, an `ArrayBuffer` is compared with what was read and written whole when it differs. A key
  that contains a dot, or that is named `constructor`, `prototype` or `__proto__`, is written with the object that
  holds it. A removed key is removed from the record.
- What changes while a `save()` is writing stays to save: the next `save()` writes it. A `save()` that fails keeps its
  changes.
- `save()` does not read the record back: what another request wrote meanwhile in other paths is kept in the store and
  is not in the object. `refresh()` reads it again and forgets what was not saved, an attribute that the store does
  not hold excepted. A nested object or a list read before a `refresh()` is no longer part of the model: changing it
  throws, read it again from the model.
- A model created with `new` or `Model.create()` is editable, and its `save()` writes it whole.
- A model that writes its own `toJSON()`, in its class, in a parent class or on the object, decides what is stored
  for it (a sealed value, a value computed from another one): its `save()` writes the whole object through it, as the
  save of a new object does, changed or not. The `toJSON()` that the compiler adds to a model does not count.
- An attribute behind a getter and a setter is written as its `toJSON()` form when the getter gives another value
  than the one the model keeps, and a change below what the getter gives is a change of the whole attribute. An
  accessor that keeps its value elsewhere (the `data` of a `BinaryModel`) follows its own changes.
- An action (`@Operation`, `@Action`) of a model runs on the editable model: `this.save()` writes what the action
  changed. A [Behavior](../../Concepts/Models/Behaviors.md) changes the editable form of its model, and its change is
  part of the same patch.
- The generated `PATCH` writes the attributes of its input. The generated `PUT` and the GraphQL update replace the
  object: they use `saveWhole(object)`, which writes every attribute of a model that was read.

Two functions of `@webda/core` save the editable model another way:

```typescript fragment
import { saveWhen, saveWhole } from "@webda/core";

const order = await Order.ref(uuid).getForUpdate();
order.status = "shipped";
await saveWhen(order, "status", "paid"); // only if the stored status is still "paid", in one atomic write

await saveWhole(order); // every attribute, changed or not: what a PUT does
```

`saveWhen` throws like a conditional write when the record holds another value, see
[Repositories](../../Concepts/Stores/Repositories.md).

`patch()` writes without the model being editable, on a reference or on a model that was read, and updates the object
in memory. Its keys are attributes or paths:

```typescript fragment
await Post.ref("hello-world").patch({ status: "archived", "meta.views": 0 });
await post.patch({ "meta.reviewer": undefined }); // removes the key
```

A method of the model patches it the same way. There the values have the type of their attribute, a `Date` for a date
and not its string form:

```typescript
import { UuidModel } from "@webda/models";

export class Task extends UuidModel {
  title!: string;
  done!: boolean;
  closedAt?: Date;
  settings!: { theme: string };

  async close(): Promise<void> {
    await this.patch({ done: true, closedAt: new Date(), "settings.theme": "dark" });
  }
}
```

The meaning of a patch is the same in every store:

| Key                   | What is written                                                                      |
| --------------------- | ------------------------------------------------------------------------------------ |
| an attribute (`meta`) | its value replaces the stored one: an object is not merged with the former one       |
| a path (`meta.views`) | the value it names and nothing around it. The objects missing on the way are created |
| a value `undefined`   | the key is removed, from the object or from a nested one                             |

On the way of a path, a value that is not an object (`null`, a text, a number, a list) is replaced by an object, and
a path with `undefined` changes nothing when there is no object to remove its key from. A path does not go through a
list. Every store writes a path in one atomic write: the relational SQL stores, whose columns hold whole attributes,
read the attribute and write it in one transaction on a locked row, and DynamoDB reads the item only when a value
that is not a map is on the way, then writes on the condition that it still is not one. The condition of a patch
(`patch(data, field, expected)`) applies in every case. The `Patch` and `Patched` events carry the patch with its paths
as keys: a listener that needs the object as the patch leaves it calls `applyPatch(stored, patch)`.

### What the editable model does not see

The editable model records what is changed through it. It cannot follow:

- **`#private` members.** The editable form is another object than the model, and only the model has its `#private`
  fields and methods. A method, a getter or an action that uses one throws through the editable form
  (`Post has #private members…`), and `webdac build` warns about each one (`WQL9008`). Declare them with the TypeScript
  `private` keyword.
- **A nested value read before `forUpdate()`.** `const meta = post.meta; post.forUpdate(); meta.views++` changes the
  object without recording it: read the value from the editable form.
- **An object assigned, then changed through its former reference.** `editable.meta = meta; meta.views++`: the
  assignment is recorded with the value it had, the later change is not. Change `editable.meta.views`.
- **One object held by two attributes.** A change is recorded under the attribute it was reached through, not under
  the other one.

`markChanged(model, ["meta"])` records an attribute by hand in these cases.

## User-defined lifecycle hooks (prepareCreate, canAct)

`canAct` is a permission check: keep it free of side effects. The framework asks the static `canAct(context, action, object?)` of the model class (which forwards to the instance `canAct(context, action)` when the model defines one, and refuses otherwise). On update and patch it runs on the **stored** object, before the client input is applied, so it cannot see or transform the new values; on create it runs on the new, unsaved object; for a static action it runs without object.

To set fields on a new object, define `prepareCreate(context)`: the DomainService (and GraphQL) call it after loading the client input and before the `"create"` check:

```typescript
import { Model, WEBDA_PRIMARY_KEY } from "@webda/models";
import { IOperationContext } from "@webda/core";

export class Post extends Model {
  [WEBDA_PRIMARY_KEY] = ["slug"] as const;
  slug!: string;
  title!: string;

  prepareCreate(context: IOperationContext): void {
    // Auto-populate slug from title if not provided
    if (!this.slug && this.title) {
      this.slug = this.title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    }
  }
}
```

See [Permissions](./Permissions.md) for the checks each operation runs.

## Sequence diagram

import ReferenceDiagram from "@site/src/components/ReferenceDiagram";

<ReferenceDiagram id="model-create-lifecycle" />

## Verify

```bash
# Run model lifecycle tests
cd packages/models
pnpm test
```

```
✓ packages/models/src/model.spec.ts — lifecycle tests pass
```

## See also

- [Defining Models](./Defining-Models.md) — model base classes and field declarations
- [Actions](./Actions.md) — `@Operation` decorator
- [Core Events](../core/Events.md) — core events and repository events
- [@webda/core Services](../core/Services.md) — services that listen to model events
