---
sidebar_position: 3
sidebar_label: Relationships
---

# Model Relationships

`@webda/models` provides typed relationship helpers for common cardinality patterns and references to different model types. All relationships are declared as TypeScript field types; the framework infers the store graph at build time.

## Relationship types at a glance

| Type                           | Cardinality             | Deleting the target                                      | Blog-system example                         |
| ------------------------------ | ----------------------- | -------------------------------------------------------- | ------------------------------------------- |
| `BelongTo<T>`                  | Many-to-one, the parent | Deletes the model (`CASCADE`)                            | —                                           |
| `Contains<T>`                  | One-to-many             | Deleting the owner deletes the listed models (`CASCADE`) | `Post.comments → [Comment]`                 |
| `OneToMany<T, Owner, Field>`   | One-to-many             | Query only, no storage                                   | `User.posts → [Post]` (via `Post.author`)   |
| `ManyToMany<T>`                | Many-to-many            | Nothing, unless `@OnDelete`                              | `Post.tags ↔ [Tag]` (via `PostTag`)         |
| `ManyToOne<T>` / `RelateTo<T>` | Many-to-one reference   | Nothing, unless `@OnDelete`                              | `Comment.post → Post` (`@OnDelete CASCADE`) |
| `ModelLinksMap<T, K>`          | Many-to-many, by key    | Nothing, unless `@OnDelete`                              | —                                           |
| `ModelLinksAny<K, T>`          | Polymorphic references  | Nothing                                                  | `Report.links → [Task, PullRequest, ...]`   |

See [Delete policies](#delete-policies) for what happens to the dependents of a deleted model.

`webdac build` reads a relationship from the type an attribute is declared with: one of these types of
`@webda/models`, under the name you imported it with (`import { ModelLink as Link } from "@webda/models"`), or an
alias of your own that stands for one (`type OwnedBy<T> = BelongTo<T>`). A type of your application that only has the
name of one of them (`class ModelLink<T>`) is not a relationship: it is stored as any other attribute.

## BelongTo — The parent of a model

`BelongTo<T>` (an alias of `ModelParent<T>`) stores the primary key of the model this one belongs to. A model has
**one parent at most**: `webdac build` fails on a second `BelongTo`, use `ManyToOne<T>` for the other references.

```typescript fragment
import { UuidModel, BelongTo, ManyToOne } from "@webda/models";
import type { User } from "./User";
import type { Post } from "./Post";

export class Comment extends UuidModel {
  content!: string;

  post!: BelongTo<Post>; // the parent: a Comment belongs to a Post
  author!: ManyToOne<User>; // a plain reference
}
```

REST implications:

- The attribute holds the key of the target, under its own name: `{ "post": "hello-world", "author": "<uuid>" }`.
  There is no `postId` attribute.
- A model with a parent is served **under its parent**, and not at the root: `PUT /posts/{pid.0}/comments` (query),
  `POST /posts/{pid.0}/comments` (create, the parent comes from the URL) and
  `GET|PUT|PATCH|DELETE /posts/{pid.0}/comments/{uuid}`. `pid.0` is the name of the path parameter that holds the key
  of the parent.
- The parent is the only relation that changes the routes. With `ManyToOne` on both attributes, as in the
  blog-system sample, `Comment` is served at `/comments` and `/comments/{uuid}`.

## Contains — One-to-many with ownership

`Contains<T>` declares that the model "owns" the child models. The children are stored separately but associated with the parent.

```typescript fragment
import { Model, WEBDA_PRIMARY_KEY, Contains } from "@webda/models";
import type { Comment } from "./Comment";

export class Post extends Model {
  [WEBDA_PRIMARY_KEY] = ["slug"] as const;

  slug!: string;
  title!: string;
  content!: string;

  comments!: Contains<Comment>; // Post contains/owns Comments
}
```

REST implications:

- `Contains` adds no route: the comments are read and written through the routes of `Comment`. Query the ones of a
  post with a filter on their own link: `PUT /comments` with `{ "q": "post = 'hello-world'" }`.
- Deleting the Post deletes the Comments it lists (`CASCADE`, see [Delete policies](#delete-policies))

The list decides what the cascade deletes, so it is **never taken from a client**: it is dropped from the input of every
transport, and server code maintains it. A listed object whose own relation (its parent, or its only link to the model of
the owner) names another owner is kept when this one is deleted.

## Links set by a client

A client can only link a target it may read. On create, update and patch, on every transport, each link of the input
(`ModelLink`, `ManyToOne`, `ManyToMany`, link arrays and maps) must target an existing object of the declared model whose
`canAct(context, "get")` accepts the caller. A missing target and an unreadable one give the same `400`,
`Unknown target in "<attribute>"`. The links the stored object already holds are not checked again. Polymorphic links are
checked when they are followed, not when they are written.

- In a link map, an entry whose value names another target than its key is refused with the same `400`.
- One write can add up to 1,000 links, see [Input limits](../../Concepts/Operations.md#input-limits).
- Only the relations declared as attributes of the model are checked. A link inside a nested object is stored as it is:
  check it in the code that follows it.

When callers link objects they are not expected to read, list the attributes in `getUnverifiedLinks()`:

```typescript fragment
export class Ticket extends UuidModel {
  assignee?: ModelLink<User>; // the profiles are private

  static getUnverifiedLinks(): string[] {
    return ["assignee"];
  }
}
```

## OneToMany — One-to-many via foreign key

`OneToMany<T, Owner, Field>` is the inverse side of a link (`ManyToOne`, `BelongTo`). It exposes a queryable
collection without ownership, and stores nothing.

```typescript fragment
import { UuidModel, OneToMany } from "@webda/models";
import type { Post } from "./Post";
import type { UserFollow } from "./UserFollow";

export class User extends UuidModel {
  username!: string;
  email!: string;

  // Posts where Post.author = this user
  posts!: OneToMany<Post, User, "author">;

  // Followers (users who follow this user, via UserFollow.following)
  followers!: OneToMany<UserFollow, User, "following">;

  // Following (users this user follows, via UserFollow.follower)
  following!: OneToMany<UserFollow, User, "follower">;
}
```

REST implications:

- `OneToMany` adds no route and no attribute to the stored object. List the posts of a user with a query on the
  link it mirrors: `PUT /posts` with `{ "q": "author = '<uuid>'" }`. In the code, `user.posts.query(...)` does it.

## ManyToMany — Many-to-many via join table

`ManyToMany<T>` expresses a many-to-many relationship. It requires a join table model on both sides.

```typescript
import { ManyToMany, ManyToOne, Model, OneToMany, RelateTo, WEBDA_PRIMARY_KEY } from "@webda/models";

// Post side
export class Post extends Model {
  [WEBDA_PRIMARY_KEY] = ["slug"] as const;
  slug!: string;

  tags!: ManyToMany<Tag>;
}

// Tag side
export class Tag extends Model {
  [WEBDA_PRIMARY_KEY] = ["slug"] as const;
  slug!: string;

  posts!: OneToMany<Post, Tag, "tags">;
}

// Join table — PostTag
export class PostTag extends Model {
  [WEBDA_PRIMARY_KEY] = ["post", "tag"] as const;

  post!: ManyToOne<Post>;
  tag!: RelateTo<Tag>;
}
```

REST implications:

- `ManyToMany` adds no route. The tags of a post are the `tags` attribute of the post, written with the post
  (`PATCH /posts/{slug}` with `{ "tags": [...] }`).
- A join model has its own routes, with one path segment per field of its key: `POST /postTags` creates a link,
  `DELETE /postTags/{post}/{tag}` removes it.

## ModelLinksMap — Links kept by the key of their target

`ModelLinksMap<T, K>` is a plain object: each entry is named by the UID of the object it links to and holds the
attributes of the link (`K`). Use it rather than `ManyToMany<T, K>` when the links are read by their target more than
they are listed.

```typescript
import { UuidModel } from "@webda/models";
import type { ModelLinksMap } from "@webda/models";

export class Product extends UuidModel {
  name!: string;
}

export class Order extends UuidModel {
  items!: ModelLinksMap<Product, { quantity: number }>;

  quantityOf(product: Product): number {
    return this.items[product.getUUID()]?.quantity ?? 0;
  }
}
```

An entry may repeat the key of its target (`{ uuid, quantity }`): it has to agree with the name of the entry. The
targets a client sets are checked like the ones of the other links, see [Links set by a client](#links-set-by-a-client).

## Self-referential (User follows User)

```typescript fragment
import { UuidModel, OneToMany } from "@webda/models";
import type { UserFollow } from "./UserFollow";

export class User extends UuidModel {
  followers!: OneToMany<UserFollow, User, "following">;
  following!: OneToMany<UserFollow, User, "follower">;
}
```

```typescript fragment
// UserFollow join table — composite key
import { Model, WEBDA_PRIMARY_KEY, ManyToOne } from "@webda/models";
import type { User } from "./User";

export class UserFollow extends Model {
  [WEBDA_PRIMARY_KEY] = ["follower", "following"] as const;

  follower!: ManyToOne<User>;
  following!: ManyToOne<User>;
  createdAt!: Date;
}
```

## ModelsMapped — Copies of the models that link back

`ModelsMapped<T, Link, Attributes>` is the read-only list of the models `T` whose `Link` targets this model: for each
of them, the copied `Attributes` and its `uuid`. It avoids a query when a page only needs a few attributes of each. A copied
link holds its JSON form, the key of its target: `"c1"` for a `ModelLink`, and is typed so (`item.creator` is a
`string`: read the target with `User.ref(item.creator)`).

```typescript
import { UuidModel, ModelLink, ModelsMapped } from "@webda/models";

export class Company extends UuidModel {
  // [{ uuid: "m1", name: "Ada", role: "cto" }, ...]
  staff!: ModelsMapped<Member, "employer", "name" | "role">;
}

export class Member extends UuidModel {
  name!: string;
  role!: string;
  employer!: ModelLink<Company>;
}
```

The application never writes it. A [relational store](../postgres/PostgresRelationalStore.md#mapped-attributes) fills
it on read when both models are in the store. On the other stores the `Mapper` service of `@webda/core` keeps it in the
owner. The Core declares it when the configuration does not, and it listens to the repository events of the mapped
models:

- a new owner starts with an empty list
- `Created`: the item is added to the owners the object links to (a single link, a link array or a link map)
- `Updated`, `Patched` and the partial updates: the item is written again when a copied attribute changed, and moved
  when the link changed. A write that changes neither does not read the object
- `Deleted`: the item is removed

The owners of an object are read before it is written (`Update`, `Patch`, `Delete`), as the events do not carry the
previous object. The lists are written at system level with the collection operations of the owner repository, so the
`PartialUpdated` event of the owner fires. A failure is logged and leaves the write of the mapped object as it is.

The lists are updated for one write of an object at a time. When two writes of the same object overlap in a process,
the object is read again after each of them and its item is removed from every owner either of them read: the lists
end as the stored object says, whatever the order.

Several instances of the application do not see each other's writes. Once an instance wrote the lists of an object, it
reads the object again, and writes the lists again when another instance changed it meanwhile (`attempts` times at
most, 3 by default; beyond it a warning names the object). An item that two instances add at the same time is kept
once. Two instances that write the same object at the same time therefore end with the lists of what is stored. This
costs one more read of the object for each write that changes a link or a copied attribute. When a single instance of
the application writes the mapped objects, `{ "type": "Webda/Mapper", "readBack": false }` saves that read: the lists
are then written from the object of the event only, and nothing follows the write of another instance.

One case is left: an instance removes an item from the owners it knows of, the ones the object linked to when it read
it before its write and the ones it wrote itself. When another instance moves the object between that read and the
write, and is done before the write, the owner it moved the object to keeps its item. Run `webda mapper recompute`
when a list is suspected.

`Repository.deleteMany` and `updateMany` emit no per-object event, and data written before the attribute existed is
not listed. Compute the lists again from the mapped objects:

```bash
webda mapper recompute                      # every ModelsMapped attribute
webda mapper recompute --model MyApp/Member # the ones this model declares or is listed by
webda mapper recompute --dry-run            # count the owners to correct, write nothing
```

`recompute(model?, dryRun?)` of the service does the same from the code and resolves to the number of owners whose
list was not as expected:

```typescript
import { useDynamicService, type Mapper } from "@webda/core";

const mapper = useDynamicService<Mapper>("Mapper");
const wrong = await mapper.recompute("MyApp/Member", true); // dry run: counts, writes nothing
if (wrong > 0) {
  await mapper.recompute("MyApp/Member");
}
```

It reads every object of the mapped models and keeps their items in memory until the owners are written. An object
whose item cannot be computed (a link without a key, for example) is logged and left out, the others are listed.
Disable the service with `{ "type": "Webda/Mapper", "enabled": false }`.

The parameters of `Webda/Mapper`:

<!-- webda-parameters: core Webda/Mapper -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `attempts` | number | `3` | Attempts to write an item of a list that changes at the same time |
| `enabled` | boolean | `true` | Keep the `ModelsMapped` attributes up to date |
| `readBack` | boolean | `true` | Read an object again once its lists are written, and write them again when another instance of the application changed it meanwhile. `false` saves that read for each write that changes a link or a copied attribute: only when a single instance of the application writes the mapped objects |

<!-- /webda-parameters -->

`@CascadeDelete` on the attribute deletes the mapped models with their owner.

## Delete policies

A relation carries a **delete policy**: what happens to a model when the model its relation targets is deleted.

| Policy     | Effect when the target is deleted                                                           |
| ---------- | ------------------------------------------------------------------------------------------- |
| `CASCADE`  | Delete every dependent, through its repository: its own events fire and it cascades in turn |
| `RESTRICT` | Refuse the delete with `409 Conflict` while a dependent exists                              |
| `SET_NULL` | Remove the attribute of each dependent (a single link) or the item (a link array or map)    |
| `NONE`     | Do nothing                                                                                  |

The `409` names the referencing model and its attribute, except when a client must not know them: the model is internal
to the framework or [restricted](../../Concepts/Models/Models.md#exposure) (`get`, `query` or everything). The message is
then a generic one, and the detail is logged.

The default comes from the relation kind:

| Relation                                                            | Default policy                                           |
| ------------------------------------------------------------------- | -------------------------------------------------------- |
| `ModelParent<T>` / `BelongTo<T>`                                    | `CASCADE` (`SET_NULL` is refused: a parent is mandatory) |
| `ModelLink<T>` / `RelateTo<T>` / `ManyToOne<T>` / `OneToOne<T>`     | `NONE`                                                   |
| `ModelLinksSimpleArray<T>` / `ModelLinksArray<T>` / `ManyToMany<T>` | `NONE`                                                   |
| `Contains<T>` (declared on the owner)                               | `CASCADE`: deleting the owner deletes the listed models  |
| `JunctionLink.linkA` (a `ModelParent`)                              | `CASCADE`                                                |
| `ModelsMapped` tagged `@CascadeDelete`                              | `CASCADE`: deleting the owner deletes the mapped models  |

Override it with a JSDoc tag on the attribute; `@CascadeDelete` is a synonym of `@OnDelete CASCADE`:

```typescript fragment
export class Comment extends UuidModel {
  post!: BelongTo<Post>; // CASCADE (default)
  /** @OnDelete RESTRICT */
  author!: ManyToOne<User>; // a User with comments cannot be deleted
  /** @OnDelete SET_NULL */
  reviewer?: RelateTo<User>; // the attribute is removed when the User is deleted
}

export class Post extends UuidModel {
  comments!: Contains<Comment>; // deleting the Post deletes the listed comments
}
```

`webdac build` validates the tags: an unknown policy, or `SET_NULL` on a parent or a `Contains`, fails the build. The
compiled `Relations` record the policy (`parent.onDelete`, `links[].onDelete`, `links[].ownership: "CONTAINS"`) and,
on each target model, the reverse index: `children` (the models declaring it as their parent) and `dependents` (every
relation targeting it with a policy other than `NONE`).

The `RelationIntegrity` service of `@webda/core` applies the policies. The Core declares it when the configuration
does not, and listens to the repository events of the models a policy applies to:

- `Delete`, before the deletion: `RESTRICT` checks for a dependent and aborts the delete; the keys listed by a
  `Contains` are read (they are lost with the object)
- `Deleted`, once the object is gone: `CASCADE` deletes the dependents, a bounded number at a time; `SET_NULL`
  updates them

Running the destructive work after the deletion means a failure leaves **orphans**, that can be swept and retried,
rather than dependents deleted under an object that still exists. A relation targeting a model also applies to its
subclasses, and a cascade remembers what it deleted: self-references (`Folder.parent: ModelParent<Folder>`) and
cycles terminate. A cascade deeper than `maxDepth` fails.

```jsonc
{
  "services": {
    "RelationIntegrity": {
      "type": "Webda/RelationIntegrity",
      // false: no policy is applied
      "enabled": true,
      // Max cascade depth before aborting
      "maxDepth": 16,
      // Concurrent dependent deletions or updates per level
      "concurrency": 10
    }
  }
}
```

The parameters of `Webda/RelationIntegrity`:

<!-- webda-parameters: core Webda/RelationIntegrity -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `concurrency` | number | `10` | Concurrent dependent deletions or updates per level |
| `enabled` | boolean | `true` | Apply the delete policies of the relations |
| `maxDepth` | number | `16` | Max cascade depth before aborting |

<!-- /webda-parameters -->

Limits:

- `Repository.deleteMany` emits no per-object event: it never cascades, restricts or unlinks
- The cascade runs at system level: only the first delete is permission checked (`canAct`), as in SQL
- It is best effort and event driven, not transactional; a `RESTRICT` reached deeper in a cascade fails it once the
  objects above are deleted
- The dependents through a list of keys are queried (`attribute CONTAINS key`). The ones through a list of links with
  their data or through a map are found by reading every object of the dependent model: prefer single links
  (`ManyToOne`) or lists of keys for large collections
- `SET_NULL` removes an item of a list by its position, read just before: a list written at the same moment can lose
  another item
- Store-native constraints are separate: `@webda/sql-schema` derives the `ON DELETE` of its foreign keys from the
  same policies (`SET_NULL` → `SET NULL`, `NONE` → `NO ACTION`)

## Reading the target of a link

`link.get()` reads the target and throws a `ModelNotFoundError` when it does not exist; `link.getOrNull()` answers
`null` instead. The items of a list of links are references with the same methods.

```typescript fragment
const author = await post.author.get();
const tags = await Promise.all(post.tags.map(tag => tag.get()));
```

The links to one model read in the same tick are read with **one request of the store**: see
[Reading several keys](../../Concepts/Stores/Repositories.md#reading-several-keys).

## Querying relations at runtime

The reverse side of a relation (`OneToMany`) exposes a `.query(wql)` method that returns paginated results. Over a
single link it selects the models whose link is this one (`author = '<key>'`), over a list of links the ones whose
list contains it (`tags CONTAINS '<key>'`):

```typescript fragment
// Get all published posts by a user
const { results } = await user.posts.query(`status = 'published' ORDER BY createdAt DESC LIMIT 10`);

```

`Contains` and the other lists of links have no `query()`: they are arrays of references, read them with `get()` or
with the [`hydrate` option](#loading-the-linked-models). Query the model they list instead:

```typescript fragment
// Recent comments of a post
const { results: comments } = await Comment.query(bind("post = ? ORDER BY createdAt DESC LIMIT 5", [post.slug]));
```

## Loading the linked models

A link is read with `get()`: one store read per link, so one per result on a list. The `hydrate` option of the methods
that load models reads the links with them, whatever the number of models:

```typescript fragment
// One read for the task, one for its owner, one for its project, one for the customer of the project
const task = await Task.ref(id).get({ hydrate: ["owner", "project.customer"] });

// 50 tasks: one read for all the owners, not 50
const { results } = await Task.query("status = 'open' LIMIT 50", { hydrate: ["owner"] });
```

| Method                                           | With the option                                                 |
| ------------------------------------------------ | --------------------------------------------------------------- |
| `Model.ref(key).get()` / `getOrNull()`           | `Task.ref(id).get({ hydrate: [...] })`                          |
| `link.get()` / `getOrNull()`                     | `task.project.get({ hydrate: ["customer"] })`                   |
| `Model.query()` / `iterate()`, no placeholder    | `Task.query("status = 'open'", { hydrate: [...] })`             |
| `Model.query()` / `iterate()`, with placeholders | `Task.query("status = ?", ["open"], { hydrate: [...] })`        |
| `Model.query()` / `iterate()`, JSON filter       | `Task.query({ status: "open" }, { limit: 10, hydrate: [...] })` |
| Models loaded another way                        | `await hydrateLinks(tasks, [...])`                              |

`getForUpdate()` does not take the option: hydrate what it returned with `hydrateLinks([model], [...])`.
`iterate()` hydrates the objects by groups of 100. The repositories are not involved: the option is the one of the
model methods above, and `hydrateLinks(models, paths)` of `@webda/models` does the same on models you already hold.

### What can be hydrated

The forward links: a single link (`ModelLink`, `RelateTo`, `ManyToOne`, `OneToOne`), the parent (`ModelParent`,
`BelongTo`) and the lists of links (`ModelLinksSimpleArray`, `ModelLinksArray`, `ManyToMany`, `Contains`). A list is
named by its attribute and every item is loaded.

A path follows the links of the linked model with dots: `"project.customer"` loads the project of each task, then the
customer of each project. `"watchers.manager"` loads every watcher of the list, then the manager of each.

The names are checked at build time against the links that the model declares, on three levels (`"a.b.c"`):

```typescript fragment
await Task.ref(id).get({ hydrate: ["ownr"] }); // does not compile: unknown name
await Project.ref(id).get({ hydrate: ["tasks"] }); // does not compile: reverse relation
```

A reverse relation (`ModelRelated`, `OneToMany`) cannot be hydrated: it is a query, with its own filter and limit
(`project.tasks.query(...)`). For a deeper path, call `hydrateLinks` on the models that the first three levels loaded.

### A hydrated link stays a link

Its type and what it serializes to do not change. What changes is where it answers from:

```typescript fragment
const owner = await task.owner.get(); // no store read
task.project.loaded.customer.loaded.name; // synchronous
task.watchers[0].loaded; // each item of a list
task.assignees[0].role; // the data of an item stays next to it
```

| On a link                | Hydrated, target found | Hydrated, target missing     | Not hydrated    |
| ------------------------ | ---------------------- | ---------------------------- | --------------- |
| `await link.get()`       | the model, no read     | rejects `ModelNotFoundError` | reads the store |
| `await link.getOrNull()` | the model, no read     | `null`                       | reads the store |
| `link.loaded`            | the model              | `null`                       | throws          |

A link that points to nothing has `loaded` at `null` once hydrated, and its `get()` still throws
`Relation key is not initialized`.

- **A link that changes forgets what was loaded.** After `task.owner.set(other)` or `task.owner = other`, `loaded`
  throws and `get()` reads the store. An item added to a list is not hydrated. To read a hydrated target again from the
  store, use `Model.ref(link.getPrimaryKey()).get()`.
- **One target is one object.** During one call, a target that several links or several results lead to is read once,
  and all of them hold the same object: a change made through one is seen through the others. Two calls give two
  objects.
- **Reads.** Each level of the paths costs one `getMany` per linked model, with every key once. A store without a
  native `getMany` reads the keys one by one: the number of reads is then the number of distinct targets.
- **No permission is checked.** `hydrate` is for server code, as `get()` on a link is. What goes out to a client still
  goes through `toDTO()`, which serializes a link as the key of its target, hydrated or not.

## Relationship graph diagram (blog-system)

import BlogModelSchema from "@site/src/components/BlogModelSchema";

<BlogModelSchema />

## Verify

```bash
cd packages/models
npx vitest run src/relations.spec.ts
```

```
✓ packages/models/src/relations.spec.ts — all tests pass
```

## See also

- [Defining Models](./Defining-Models.md) — base classes and primary keys
- [Lifecycle](./Lifecycle.md) — hooks that fire on relation changes
- [Actions](./Actions.md) — custom operations on relations
- [WQL Syntax](../ql/Syntax.md) — the query language for relation queries

## ModelLinksAny — References to different model types

Use `ModelLinksAny<CustomData, Target>` for a collection whose targets can belong to different model classes:

```typescript fragment
import { ModelLinksAny, UuidModel } from "@webda/models";
import { findModelBacklinks } from "@webda/core";
import { Task } from "./Task.js";
import { PullRequest } from "./PullRequest.js";

export class Report extends UuidModel {
  links!: ModelLinksAny<{ rel: string }>;
  // Optional constraint: only these exact registered model identifiers.
  deliverables!: ModelLinksAny<{ rel: string }, Task | PullRequest>;
}

report.links.add(task, { rel: "implements" });
const target = await report.links[0].get();
await report.save();

for await (const backlink of findModelBacklinks(task, { models: ["App/Report"] })) {
  console.log(backlink.model, backlink.key, backlink.attribute, backlink.references);
}
```

The content mapper creates an empty attached collection on first access. To use the container without generated accessors, initialize it yourself with `new ModelLinksAny()` or `new ModelLinksAny([Task, PullRequest])` for constrained targets. Use `add`, `set`, `push`, `remove`, `pop`, indexed access, `at`, iteration, `map`, and `filter` to work with references. `remove(target)` removes all references to that model and primary key.

Stored data and REST/MCP payloads contain references, never embedded target objects:

```json
[
  { "model": "App/Task", "key": "task-123", "rel": "implements" },
  { "model": "App/PullRequest", "key": { "repository": "webda.io", "number": 42 }, "rel": "delivers" }
]
```

Use the canonical, case-sensitive identifier registered in the application. Keys can be nonempty strings, finite numbers, or composite objects with string/number values. The compiler records constrained target identifiers in `Relations.polymorphicLinks` and in the generated input, output and stored JSON Schemas. Custom data cannot shadow `model`, `key`, reference methods, or GraphQL's `target` field.

Every `.get()` resolves through the **active application** and checks the current caller's `canAct(context, "get")`. It does not cache a target, even if the link was added from a loaded model. An unknown identifier, deleted target, or unreadable target answers with the same missing-object error. Standalone `@webda/models` integrations must install a permission-aware loader with `setModelLinkLoader`; reads fail without one.

There is no cascade, target-existence check when adding a reference, or automatic cleanup. Deleting a target leaves a dangling reference that can still carry useful application metadata. Applications choose when to remove or repair it.

`findModelBacklinks` checks permission on the target and each source object, skips private attributes, and matches both identity fields in the same array element. It performs a portable paginated scan of source models declaring polymorphic links. Restrict `models` for large applications. By default it yields at most 100 matching source attributes and examines at most 10,000 source rows and requests at most 10,000 store pages; set `limit` and `scanLimit` explicitly when needed. Exceeding the scan budget throws, so consumers must handle failure even after earlier entries have been yielded. Backlink visibility follows each source model's read policy. Applications needing indexed lookups can implement store-specific queries over the stored references.

GraphQL exposes each reference's `model`, `key`, and custom fields, plus a `target` union containing the allowed models exposed by that GraphQL service. Unconstrained links use all exposed models. Selecting `target` performs the same permission check as reading the object directly:

```graphql
{
  report(uuid: "report-123") {
    links {
      model
      key
      rel
      target {
        __typename
        ... on Task {
          uuid
        }
        ... on PullRequest {
          uuid
        }
      }
    }
  }
}
```

Actual root/type names follow the service's model naming configuration. Unreadable or dangling targets resolve to `null` with a `NOT_FOUND` error. Reference metadata remains visible to callers who can read the report, so avoid putting target secrets in custom link data. When none of the possible target models is exposed, GraphQL provides the reference fields only.
