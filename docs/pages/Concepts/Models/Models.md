---
sidebar_position: 3
---

# Models

The models define your business objects.

They are stored within a `Store`.

They are exposed as operations by a `DomainService` (its `models` parameter selects them, all by default) like `GraphQLService`, and over REST by `RESTOperationsTransport`. [`@Restrict`](#exposure) keeps a model, or some of its operations, out of all of them.

They are close to a `POJO` but when attached to a Store, they are not truely POJO, similar to Hibernate.

They also define the relations between different models.

## Exposure

Every model is exposed unless it says otherwise. `@Restrict` (from `@webda/core`) keeps a model or some of its
operations out of the domain, so no transport serves them: REST, GraphQL, gRPC, MCP, operations by id, the exported
operations and the generated SDK.

```typescript
import { Action, Restrict } from "@webda/core";
import { UuidModel } from "@webda/models";

// Nothing: no generated operation, no action
@Restrict
export class Vault extends UuidModel {}

// Everything but these
@Restrict("create", "delete", "archive")
export class Order extends UuidModel {
  @Action()
  async archive() {}
}
```

| Name                   | Operation              | REST                    | GraphQL                                                                                   |
| ---------------------- | ---------------------- | ----------------------- | ----------------------------------------------------------------------------------------- |
| `create`               | `Order.Create`         | `POST /orders`          | `createOrder`                                                                             |
| `get`                  | `Order.Get`            | `GET /orders/{uuid}`    | `Order` query and subscription, `OrderEvents`, `Me` for the user model, links to an order |
| `update`               | `Order.Update`         | `PUT /orders/{uuid}`    | `updateOrder`                                                                             |
| `patch`                | `Order.Patch`          | `PATCH /orders/{uuid}`  | none: `updateOrder` is the `update` operation                                             |
| `delete`               | `Order.Delete`         | `DELETE /orders/{uuid}` | `deleteOrder`                                                                             |
| `query`                | `Orders.Query`         | `PUT /orders`           | `Orders` query and subscription, `OrdersEvents`, `ModelRelated` fields to orders          |
| an action name         | `Order.Archive`        | its route               | its field                                                                                 |
| `<attribute>.<action>` | `Order.Invoice.Attach` | its route               | its field                                                                                 |

- `update` does not include `patch`: both write the object, restrict both to make it read-only.
- The last form names the action of a [behavior](./Behaviors.md). `@Restrict` without list covers the behaviors, a list
  leaves the ones it does not name exposed.
- A name that is not an operation of the model fails the build and the start of the application, as an ignored typo
  would leave the operation exposed. The arguments are string literals: the compiler reads them.
- A subclass inherits the restrictions of its parents. Its own `@Restrict` adds to them and never removes any:
  `@Restrict.replace(...)` does, see below.
- The code of the application is not affected: `Order.create()`, `Order.query()`, `Order.ref(uuid).get()` work.

`@Restrict` is independent of the other controls:

- the `models` parameter of a `DomainService` selects among what the models leave exposed: listing a restricted model
  does not expose it, and logs a warning;
- [`canAct`](../../Modules/models/Permissions.md) still decides, per caller, on the operations that are left;
- [feature flags](../Operations.md#feature-flags) hide operations that exist; a restricted operation does not exist;
- a service `@Operation` that reads or writes the model is code of the application: it stays exposed;
- an `InvitationService` serves its routes on the `model` it is configured with, restricted or not: `canAct` decides
  there. It answers `404` for an object of a subclass that adds a bare `@Restrict`, except to a user answering an
  invitation;
- the [debug API](../../Modules/debug/README.md) describes every model. It is a development tool, not to be reachable in
  production.

### The `models` parameter

`models` selects what a `DomainService` exposes: `["*"]` by default, a list of identifiers, or exclusions
(`"!MyApp/Leaflet"`). A list of exclusions only means every other model.

- **A name without namespace is the model of the application, else the one of the framework**: `User` is `MyApp/User` when
  it exists, `Webda/User` otherwise. The same holds for the exclusions (`"!User"`).
- **A model of the framework is only served by name** in an application with its own namespace: `["*", "User"]` serves
  `Webda/User` too. When the application has its own `User`, it is the one served, and `Webda/User` cannot be.
- **A name that has no effect logs a warning at the start**: it matches no model, or the one that the application
  replaced. Correct an exclusion first: the model it was meant for is still served. A pattern, `*` apart, matches nothing.
- **An exclusion of a `DomainService` holds for every service of the application**, `GraphQLService` included. A service
  that should expose the model anyway lists it by name (`["*", "MyApp/Leaflet"]`), and its operations are then served by
  every transport. Otherwise the start logs a warning naming both services.
- **An exclusion of a `GraphQLService` only holds for its own schema**: REST, the operations by id, MCP, gRPC and another
  `GraphQLService` still serve the model when a `DomainService` exposes it. To close it everywhere, exclude it in the
  `DomainService`.
- **A list of inclusions does not hold for the others**: with `["MyApp/Diary"]` in a `DomainService` and a
  `GraphQLService` without `models`, every model is exposed, REST included, as both register their operations. Give each
  service its list, or exclude the models.
- **An excluded model stays reachable through its exposed parents**: `GET /documents/{uuid}` and `PUT /documents` give the
  objects of the subclass `Leaflet` too, and `DELETE` removes them, as far as the `canAct` of both allow it. Only
  `@Restrict` closes that way, see [Objects of a restricted subclass](#objects-of-a-restricted-subclass).
- The base classes of the framework (`Model`, `UuidModel`, `CoreModel`, `AbstractOwnerModel`, `OwnerModel`, `RoleModel`,
  `RegistryEntry`, `SessionModel`, `AuditEntry`) and the authentication models are only exposed when listed by name.

### Abstract models

An `abstract` class of the application is exposed like the others, without `create`: its operations read, list, update
and delete the objects of its subclasses, as far as the `canAct` of both allow it. **Its query lists the objects of all
its subclasses** kept in the same store. Put `@Restrict` on it, and on its subclasses
[what they need](#replacing-the-inherited-restrictions), or exclude it in `models` when nobody should use it.

### Replacing the inherited restrictions

`@Restrict.replace(...)` states all the restrictions of a class. What it inherits is discarded:

```typescript
import { Restrict } from "@webda/core";
import { UuidModel } from "@webda/models";

@Restrict("create", "update", "patch", "delete")
export class Depot extends UuidModel {}

// Restricts "delete" only: create, update and patch are served
@Restrict.replace("delete")
export class OpenDepot extends Depot {}

// Restricts "delete" and "query"
@Restrict("query")
export class SubDepot extends OpenDepot {}
```

:::warning
It can open what a parent closes, a bare `@Restrict` included, and everything it does not name is served: the actions
too, and the operations the parent restricts later. Only `canAct` protects them. Prefer `@Restrict` when the subclass is
not meant to be more exposed than its parent.
:::

- The parent does not change. Its operations serve the objects of the subclass as far as both allow: `Depot.Patch` still
  does not exist, `OpenDepot.Patch` does. An exposed grandparent serves them too, except for `delete`.
- The subclasses inherit the replaced restrictions, add to them with `@Restrict`, or replace them again.
- It needs at least one name, and it is the only `@Restrict` of its class: anything else fails the build and the start of
  the application. Exposing a subclass without any restriction is not possible when its parent has some.
- It needs `webda.module.json` to be up to date: while the file still has restrictions built without the replacement, the
  inherited ones apply and the start logs a warning. Run `webdac build`. It only reads the literal form
  `@Restrict.replace("delete")`, not an alias of `Restrict`.

### Relations to a restricted model

A restricted model cannot be reached through the model that links to it:

- in GraphQL, a link or a parent whose target restricts `get` keeps the key its attribute stores, and a `ModelRelated`
  whose target restricts `query` has no field. The type of a model with nothing left exposed is not in the schema;
- a model is exposed or not by its own declaration: a child of a restricted parent (`ModelParent`) keeps its routes,
  under the path of its parent (`/vaults/{pid.0}/drawers`). Two things leak about the parent: its name, in the URL and
  in the OpenAPI document, and which of its keys exist, as creating a child answers `404` for a missing parent. The
  second only concerns the parents whose `canAct` allows `get` to the caller. **Restrict the child too** when the parent
  must stay unknown;
- the objects of a restricted subclass are not reached through its exposed parent, see below.

`@webda/offline` refuses to start when a synced model restricts `get` or `query`, and rejects the mutations the model
restricts (`create`, `patch`, `delete`).

### Objects of a restricted subclass

The operations of an exposed class also apply to the objects of its subclasses kept in the same store. When the class of
the object restricts the operation, the object does not exist for it, on every transport:

```typescript
import { CoreModel, Restrict } from "@webda/core";

export class Order extends CoreModel {}

@Restrict("delete")
export class PaidOrder extends Order {}

@Restrict
export class DraftOrder extends Order {}
```

- `Order.Get`, `Order.Update`, `Order.Patch`, `Order.Delete` and the actions answer `404` for the key of a `DraftOrder`,
  exactly like for a missing key. The key of a `PaidOrder` gets it from `Order.Delete` only;
- `Orders.Query` leaves the `DraftOrder` out of its results, and reads further to fill the page. It leaves out the
  classes that restrict `query`, not those that restrict only `get`;
- a query on `Order` gives no total (`total` is absent, `null` in GraphQL) as soon as one of its subclasses restricts
  `query`: the store would count the objects left out;
- in GraphQL, a link, a parent or a polymorphic reference to such an object is `NOT_FOUND`, a list of links drops it, and
  the subscriptions send neither the object nor its events;
- `@webda/offline` never sends an object whose class restricts `get` or `query`: a client that had it removes it.

The code of the application still reads them (`Order.query()`, `Order.ref(uuid).get()`), and what an `@Operation` or an
action returns is its own choice. The checks of `@webda/core` made as a caller (`checkModelPermission`,
`isModelActionAllowed`, `queryModelWithPermissions`) follow the rule.

Three limits:

- an [`ElasticSearchService`](../../Modules/elasticsearch/README.md) does not know the class of its documents: its
  `search` returns the objects of a restricted subclass as instances of the index model, under the `canAct` of that model
  only;
- a query reads a limited number of rows to fill a page. When it has more restricted matches than this budget, the page
  comes back short or empty: a client can learn "more than N hidden matches", as for the objects
  [`canAct` hides](../../Modules/models/Permissions.md);
- keys are shared by the classes of a store: creating an object with a key chosen by the client answers `409` when a
  hidden object already has it. Use generated keys (`UuidModel`), or a separate store, when the keys must not be guessed.

:::note
esbuild (Vitest, tsx) generates a constructor that throws for a decorated subclass with a field declared without a value
when `useDefineForClassFields` is `false`, the default below the `ES2022` target. Set it to `true`. `webdac build` is not affected.
:::

## PrimaryKey, UID and UUID

To allow all options, we are defining the 3 concepts

### PrimaryKey

It can be one field or a composite of several fields.

It is defined with the [WEBDA_PRIMARY_KEY]

```ts
import { Model, WEBDA_PRIMARY_KEY } from "@webda/models";

class User extends Model {
  email!: string;
  [WEBDA_PRIMARY_KEY] = ["email"] as const;
}
```

```ts
import { Model, WEBDA_PRIMARY_KEY } from "@webda/models";

class ComposedModel extends Model {
  id!: string;
  timestamp!: number;
  [WEBDA_PRIMARY_KEY] = ["id", "timestamp"] as const;
}
```

### UID

The UID is the string form of the primary key: the value of a single key, the fields of a composite key joined with
the separator of the model (`_` by default). It names the object in the stores, the binaries, the links between
objects and the events.

- `user@webda.io` would be a UID for our `User` model
- `myid_19082934343` would be a UID for our `ComposedModel`

Inside a field of a composite key, the characters of the separator and `%` are escaped (`%5F` for `_`, `%25` for `%`),
so two different keys never have the same UID and a UID always gives back its fields: `("a_b", "c")` is `a%5Fb_c`.
`encodePrimaryKey` and `decodePrimaryKey` of `@webda/utils` (also exported by `@webda/models`) are the only functions
writing and reading this form; `repository.getUID()` and `repository.parseUID()` use them. A string that several keys
could have written is refused (`Invalid UID`). The separator cannot hold `%` or a digit.

A document store may keep a record under the fields joined as they are (`a_b_c`), as the previous versions wrote it. Use
the repository rather than the storage key: it finds the record under both forms and checks its key fields.
`repository.formerUIDs()` lists the records that have two forms.

The REST API, the operations, GraphQL, gRPC and MCP do not use the UID of a composite key: they take one value per key
field (`/userFollows/{follower}/{following}`), all of them required, and hand these fields to the authorizers.

### UUID

The UUID is a application unique identifier, it contains the model name plus the UID.
`User$user@webda.io` could be a UUID for our `User` model and `ComposedModel$myid_19082934343` for our composed model

## Attributes

The schemas of a model (what the APIs accept, what they return and what is stored) are generated from its
declaration. Two annotations say who can read and write an attribute:

| Annotation                              | Accepted from clients | Sent to clients | Stored |
| --------------------------------------- | --------------------- | --------------- | ------ |
| none                                    | yes                   | yes             | yes    |
| `@readOnly`, or the `readonly` modifier | no                    | yes             | yes    |
| `@serverOnly`                           | no                    | no              | yes    |
| `@critical`                             | no                    | no              | yes    |
| the `private` or `protected` modifier   | no                    | no              | yes    |

`@critical` is `@serverOnly` for an attribute that must not leave its object at all: see
[Critical attributes](#critical-attributes).

A `private` or `protected` attribute, a parameter property of the constructor included (`constructor(private note?:
string)`), is an attribute of the object like the others: it is stored, and it is `@serverOnly` without the tag. Three
limits:

- it applies to the classes whose stored form is their attributes: a class that writes its own `toJSON()` stores what
  that method returns, and its `private` attributes are in no schema;
- a `private` attribute of a model of **another package** is not seen by your build, as the declarations of a package
  give it no type (`private note;`, the same as for a method). It is stored and sent with the others: declare it
  `protected`, or tag it `@serverOnly`, in a model that other packages extend;
- an ES private field (`#note`) is never stored nor sent.

```typescript
import { CoreModel } from "@webda/core";

export class User extends CoreModel {
  name: string;
  /**
   * Set by the server at each login
   * @readOnly
   */
  lastLogin: Date;
  /**
   * Never leaves the server
   * @serverOnly
   */
  passwordHash: string;
}
```

The transports build their contract from these schemas (the OpenAPI definition, the gRPC messages...). Every
transport sends a model as its `toDTO()`, wherever it is in the result (held by another model, by an object or by what
a `toDTO()` returns): the default one leaves out the `@serverOnly` attributes, at any depth
(the hash of a `Password` behavior held by the model, the items of an array...). A model overriding `toDTO()`
decides what it returns: start from `super.toDTO()` to keep them out. A client query only reads
[what the output schema has](#what-a-client-query-can-read), and an `UPDATE` statement cannot set a `@serverOnly`
attribute.

A value written by the path of an attribute (`setAttribute("password.hash", value)`) is stored under that key: the
default `toDTO()` treats it as the attribute it names, and leaves it out when that attribute is `@serverOnly`.
The key of a record may hold dots too (`byEmail.john@x.com.token`), so a path can have several readings: it is
`@serverOnly` as soon as one of them is, here and in an `UPDATE` statement.

The entries of a record held by the model are always kept, whatever their key: only the `@serverOnly` attributes inside
them are left out. An entry is left out of the DTO, without an error, only when its key is at the root of the model:
written by its path (`setAttribute("accounts.github.token", {...})`), or in a model that is a record itself (an index
signature). It is when the key, split on `.`, `[` and `]`, has a segment after the first one of the entry that is the
name (case-sensitive) of a `@serverOnly` attribute of the entries. With a `@serverOnly` attribute `token`:

- kept: `john@x.com`, `john@token.io`, `a.token@x.com`, `v1.2.3`, `https://api.example.com/token`;
- left out: `github.token`, `john@mail.token.io`, `https://auth.token.example.com`.

A client that sends the DTO back would then delete the entry: write the whole record (`setAttribute("accounts", {...})`)
when its keys may read so.

In a record, write nested objects, never the path of an attribute as a key: an object that an application writes under
such a key (`patch({ map: { "a.hash": {...} } })`) is taken for an entry named `a.hash`, and is sent as is even when
`hash` is `@serverOnly`. Write `patch({ map: { a: { hash: {...} } } })` instead.

The compiler records the `@serverOnly` attributes of a model in its metadata (`Schemas.ServerOnly` in
`webda.module.json`), read from the declaration of the class: a model overriding `toJSON()` keeps them.
After an upgrade of the compiler, build the packages your models extend before your application. A subclass cannot send
again an attribute that a parent class marks `@serverOnly`, nor take it from a client: declared again without the tag, it
stays out of the input and output schemas. The same goes for the attributes marked inside an object, at any depth, when
the subclass declares the whole object again.

Write these tags in a JSDoc comment on its own line, right above the attribute. TypeScript ignores one that follows
another attribute, a brace or a decorator on the same line, that is inside the declaration (before the type or the `;`),
or that is followed by a second comment: the build fails on a `@serverOnly`, `@readOnly` or `@SchemaIgnore` written there,
in a model, in a behavior or in a type they hold. The tag of an attribute that is itself in a comment is accepted, when it
is on a line of its own.

A tag counts anywhere in the comment after a space, even in the middle of a line: `/** Not @serverOnly */` does hide the
attribute. To name a tag in the text, write it in a code span. In a comment followed by a second one, which is
the documentation, only a tag at the start of a line fails the build.

A client sending a `@readOnly` or `@serverOnly` attribute is answered `400`: the attribute is not part of the
input schema, which refuses unknown properties. A client that sends back an object it read must leave these
attributes out.

### Critical attributes

A `@serverOnly` attribute is kept out of the APIs, and is still part of the object for the code of the server: a
`JSON.stringify(user)` in a log, an event or a message holds it. `@critical` is for the attributes that must not follow
their object anywhere: a password hash, recovery codes, a keyring, a ciphertext, the secret of a job.

```typescript
import { createHash } from "node:crypto";
import { UuidModel } from "@webda/models";

const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");

export class ApiClient extends UuidModel {
  name: string;
  /**
   * Hash of the secret of the client
   * @critical
   */
  __secretHash?: string;

  /**
   * Check a secret
   * @param secret - what the client sent
   * @returns true when it is its secret
   */
  check(secret: string): boolean {
    return this.__secretHash !== undefined && hash(secret) === this.__secretHash;
  }
}
```

- the attribute is not enumerable: `JSON.stringify(client)`, `{ ...client }`, `Object.keys(client)`, `toJSON()`,
  `toDTO()` and a logged object do not have it. It implies `@serverOnly`: the schemas and the APIs do not have it either;
- it is read and written by name (`this.__secretHash`), and the stores keep it: a loaded object has it;
- a copy made with a spread or with `Object.assign` does not have it. `load()`, the repositories and the constructors
  of the models of Webda carry it: a loaded copy of an object, or an object saved through any method of its
  repository, keeps it. Code of your own that copies an object and needs the attribute uses `assignAll(target, source)`
  in place of `Object.assign`, or `spreadAll(source)` in place of a spread (`@webda/models`);
- the events of a repository do not show it either. The patch that `Patch` and `Patched` carry (the one of a `save()`
  too) holds the value under its name, not enumerable: a listener that logs or forwards the event does not send it, one
  that reads `object.__secretHash` gets it, and what a listener of `Patch` sets in the patch is written;
- an object rebuilt from the JSON form of another one has lost it: `carryCritical(rebuilt, original)` gives it back,
  at any depth. The `CoreModelAdapter` of `@webda/versioning` does it: a delta never holds a critical attribute, and a
  patched or merged model keeps the ones of the model it was made from;
- the `webda/no-critical-read` ESLint rule reports a read by name outside of the class declaring it and of its
  subclasses: give the class a method that answers the question (`check(secret)`, a fingerprint) instead of handing
  the value out. Code that has to move the value as it is disables the rule on the line, with the reason:

  ```typescript fragment
  // eslint-disable-next-line webda/no-critical-read -- the export of the clients to the new region
  const hash = client.__secretHash;
  ```

The tag is for a direct attribute of a model or of a behavior: the build fails on one written anywhere else. The
attribute cannot have an initializer (assign it in the constructor), and a subclass declaring it again keeps it
critical. The compiler records the critical attributes of a package in the `critical` entry of its `webda.module.json`,
which is what the ESLint rule reads, for the package and for the Webda modules it depends on: build before linting.

The compiler makes the attribute non-enumerable in the files it transforms (`*.model.ts`). A class written anywhere
else declares the attribute with `declare` and registers it:

```typescript
import { defineCritical } from "@webda/models";

class Session {
  declare __token?: string;
  static {
    defineCritical(this, ["__token"]);
  }
}
```

What a store writes is the one form that holds these attributes: see
[Stored form](../Stores/Repositories.md#stored-form).

### Creation and update dates

Two more annotations have Webda maintain a date, on a `Date` attribute of any name:

| Annotation   | Set                                                                  |
| ------------ | -------------------------------------------------------------------- |
| `@createdAt` | when the object is created, unless the creation gives it (an import) |
| `@updatedAt` | on every write of the object                                         |

```typescript
import { UuidModel } from "@webda/models";

export class Post extends UuidModel {
  title: string;
  /** @createdAt */
  createdAt: Date;
  /** @updatedAt */
  updatedAt: Date;
}
```

Both are read-only for clients, like `@readOnly`. A model tags at most one attribute with each, and inherits those
of its parent. They are set by the repository of the model, so by every write whoever makes it: a client request,
`Post.create()`, `post.save()`, `Post.ref(uuid).patch()`.

| Write                                                                                          | `@createdAt`     | `@updatedAt`                                             |
| ---------------------------------------------------------------------------------------------- | ---------------- | -------------------------------------------------------- |
| `create`                                                                                       | set if not given | set                                                      |
| `update`, `patch`, `setAttribute`, `upsert` of an existing object                              | kept             | set                                                      |
| `incrementAttributes`, `upsertItemToCollection`, `deleteItemFromCollection`, `removeAttribute` | kept             | set, in the same write                                   |
| `updateMany`                                                                                   | kept             | set on each object matched, unless the statement sets it |

A model that tags no attribute gets no date, whatever its attributes are named: Webda 3 set `_creationDate` and
`_lastUpdate` on every model, Webda 4 only on the attributes you tag. `webdac build` warns about an attribute
named `_creationDate`, `creationDate`, `_lastUpdate` or `lastUpdate` without its annotation.

### The `_` and `__` prefixes of Webda 3

Webda 3 read this from the name: `_name` was read-only and `__name` server-only. The name of an attribute means
nothing in Webda 4, to the schemas and at runtime: a `__password` without annotation is sent to clients, and a
`_roles` without annotation is accepted from them. Keep the names if you wish, and state the intent:

- `webdac code --module visibility` adds `@readOnly` to the `_` attributes of your models and `@serverOnly` to
  the `__` ones (see [Migration](../../Migration/Migration.md));
- the `webda/model-attribute-visibility` ESLint rule reports a prefixed attribute without its annotation;
- `webdac build` warns about each of them.

Migrate before deploying on Webda 4: nothing protects an attribute that is not annotated.

## Actions

By default if exposed via a `REST` the endpoint to manipulate models are following REST API

```
GET /models/{uuid}       - Retrieve a model
POST /models             - Create a new model
DELETE /models/{uuid}    - Delete a model
PUT /models/{uuid}       - Update a model
PATCH /models/{uuid}     - Patch a model
```

You can define your action with the `@Action` annotation in front of your method, you control the access to the action by adding the right control within the `canAct` method, by default the action is denied.
Action are using the method `PUT` by default.

`@Action` is the decorator of the methods of a model or of a behavior, and `@Operation` the one of the methods of a service: see [Model Actions](../../Modules/models/Actions.md#action-decorator).

```ts title="src/mymodel.ts"
import { UuidModel } from "@webda/models";
import { Action, IOperationContext } from "@webda/core";

class MyModel extends UuidModel {
  @Action()
  async export(): Promise<string> {
    return "My export";
  }

  canAct(ctx: IOperationContext, action: string) {
    if (action === "export") {
      return true;
    }
    return super.canAct(ctx, action);
  }
}
```

## Behaviors

A `Behavior` is a class — marked with the `@WebdaBehavior <Namespace/Name>` JSDoc tag — used as the type of a model property. It groups together a set of `@Action` methods plus optional inline state that round-trips with the parent model.

```ts fragment title="src/behaviors/mfa.ts"
/**
 * @WebdaBehavior MyApp/MFA
 */
export class MFA {
  secret?: string;
  lastVerified?: number;

  @Action()
  async verify(totp: string): Promise<boolean> { /* ... */ }

  @Action()
  async set(secret: string, totp1: string, totp2: string): Promise<void> { /* ... */ }
}
```

```ts title="src/models/user.ts"
import { CoreModel, MFA } from "@webda/core";

class User extends CoreModel {
  mfa: MFA;
}
```

This produces two operations on the user model — `User.Mfa.Verify` and `User.Mfa.Set` — exposed over REST as `PUT /users/{uuid}/mfa.verify` and `PUT /users/{uuid}/mfa.set`. Authorisation is decided by the parent model's `canAct(ctx, "mfa.verify")`.

See [Behaviors](./Behaviors.md) for the full description.

## Model schemas

The schema is generated by the Webda compiler (`webdac build`, through `@webda/content-mapper`)

The name of an attribute does not change its schema: a `_` or `__` prefix is a naming habit. `@readOnly` leaves an attribute out of the input schema, `@serverOnly` and `@critical` out of the input and output schemas (see [Exposure](#exposure))

### Open objects

An object type is closed: the schema refuses a key the type does not declare (`must NOT have additional
properties`). An index signature opens it, wherever it is written:

| Declaration                                                                        | Other keys                    |
| ---------------------------------------------------------------------------------- | ----------------------------- |
| `{ theme?: string }`, or an interface without index signature                      | refused                       |
| `{ theme?: string; [key: string]: any }`, or an interface with the index signature | accepted                      |
| `Record<string, any>`                                                              | accepted                      |
| `Prefs & { [key: string]: any }`                                                   | accepted                      |
| `[key: string]: any` on the model class                                            | accepted, on the model itself |

`@additionalProperties true` on an attribute opens its object without changing the type, and
`@additionalProperties false` closes it. Other attributes using the same type keep it as declared.

### JSDocs Annotation

```
@example: to show an value example
@minimum: define the minimum value (>=)
@exclusiveMinimum: define the minimum value (>)
@maximum: define the maximum value (<=)
@exclusiveMaximum: define the maximum value (<)
@multipleOf:
@minLength:
@maxLength:
@minProperties:
@maxProperties:
@minItems:
@maxItems:
@uniqueItems:
@propertyNames:
@contains:
@const:
@examples:
@default:
@if:
@then:
@else:
@readOnly:
@serverOnly:
@createdAt:
@updatedAt:
@writeOnly:
@deprecated:
@title:
@description:
@id:
@format:
@pattern:
@ref:
@comment:
@contentMediaType:
@contentEncoding:
```

Additional needed:

```
@SchemaIgnore: ignore this property from the schema generation (readOnly is probably a better solution)
```

## Relations

A `Model` represent one type of object within your application, it can be linked to other type of object.

```
ModelsMapped: 1:n mapper

ModelLinksSimpleArray: n:m relation, can be source of a Mapper, it is an array of uuid of the targeted model
ModelLinksArray: n:m relation, can be source of a Mapper, it is an array of object containing the uuid of the targeted model and some additional data

ModelLink: 1:n relation, can be source of a Mapper too, this is normally a Foreign Key within a Relational DataBase
ModelParent: used to defined a hierarchy between model, it is a 'special' `ModelLink`

ModelRelated<T>: In a SQL server, it would be querying on the Foreign Key of the table managing the model T
```

Denormalized are managed through a Mapper service that keeps in sync the mapper.

### Mapper

The `Mapper` service of `@webda/core` (`Webda/Mapper`) keeps the `ModelsMapped` attributes up to date: the copies,
in an owner, of a few attributes of the models that link to it. It listens to the repository events of the mapped
models, and `webda mapper recompute` builds the lists again. See
[ModelsMapped](../../Modules/models/Relationships.md#modelsmapped--copies-of-the-models-that-link-back).

### Domain service

The domain service is the service that based on the resolved relationship can automate the creation of the different stores and mapper.

It can also expose the GraphQL API

## CRUD

```ts
import { UuidModel } from "@webda/models";

class MyModel extends UuidModel {
  title!: string;
  status!: string;
  views!: number;
  note?: string;
}
const uuid = "0b2f4f0e-6f0c-4f52-9a53-1c2d3e4f5a6b";

// Create
await MyModel.create({ title: "First", status: "draft", views: 0 });
// Get
await MyModel.ref(uuid).get();
// Patch
await MyModel.ref(uuid).patch({ title: "Renamed" });
// Patch or create
await MyModel.getRepository().upsert({ uuid, title: "First", status: "draft", views: 0 });
// Query
await MyModel.query("status = 'draft' LIMIT 10");
// Iterate on a query
for await (const found of MyModel.iterate("status = 'draft'")) {
  console.log(found.title);
}
// Count and aggregate
await MyModel.count("status = 'draft'");
await MyModel.aggregate({ groupBy: ["status"], metrics: { n: { count: "*" } } });
// Delete
await MyModel.ref(uuid).delete();

// On the instance itself you have
const model = await MyModel.create({ title: "Second", status: "draft", views: 0 });
await model.save();
await model.patch({ status: "published" });
await model.refresh();
// Load data into the object
model.load({ title: "Loaded" });
// Attribute level operations go through the reference
await model.ref().setAttribute("title", "Third");
await model.ref().incrementAttribute("views", 1);
await model.ref().incrementAttributes([{ property: "views", value: 2 }]);
await model.ref().removeAttribute("note");
await model.delete();
```

`model.patch()` sets the values on the object and writes them. When the write fails (the object was deleted, the
store is down), the object gets back the values it held under the written attributes and paths: it never shows what
is not stored.

`upsert()` creates the object when its key is free and patches the stored one otherwise, keeping the attributes it is
not given. Upserts of one key started together never fail on each other: one creates, the others patch.

## Methods

`toJSON` method is used to serialize the object to JSON.
`toDTO` method is used to serialize the object for external usage: the operation transports answer a returned model with it, as the caller (see [What `toDTO()` returns](#what-todto-returns))
`toProxy` method returns the object itself: Webda 4 has no attribute proxy, the method is kept for the code that called it.
`deserialize` is a static method, `Model.deserialize(data, instance?)`: it fills an instance from stored or plain data and hydrates its behaviors. The `load` method of an instance calls it, and the compiler generates the conversion of the typed attributes (dates, links, binaries).
A model has no `fromDTO`: what a client sends is sanitized and loaded by the operation that receives it (see [Exposure](#exposure)).

### What `toDTO()` returns

Start from the default one, and remove or add attributes:

```typescript
import { UuidModel } from "@webda/models";

export class Employee extends UuidModel {
  name!: string;
  salary!: number;
  hired!: Date;

  toDTO(): Omit<this, "salary">;
  toDTO(): unknown {
    // Typed with the attributes of the class in their public form: `hired` is a string
    const { salary, ...dto } = super.toDTO();
    return dto;
  }
}
```

The first signature **declares** what is sent: the compiler reads it to write the output schema of the model
(`Schemas.Output` in `webda.module.json`), used by the API contracts and by the client queries. The compiler does not
read the body of the method. The second signature is the one of the body: TypeScript cannot tell that what
`super.toDTO()` returns without `salary` is `Omit<this, "salary">`, the first one being written with the types of the
model (a `Date`, a link) and the second one with what is sent (a string, a key).

A method that builds what it sends needs one signature. It may return fewer attributes than the default one, or
other ones:

```typescript
import { UuidModel } from "@webda/models";

export class Card extends UuidModel {
  title!: string;
  notes!: string;

  toDTO(): { uuid: string; title: string } {
    return { uuid: this.uuid, title: this.title };
  }
}
```

`toDTO()` never returns a promise, which TypeScript refuses too: see [`toDTOAsync()`](#todtoasync).

The default `toDTO()` is typed: `DTO<Employee>` is what a model sends, `SelfDTO<Employee>` what the default method
gives for it, with the dates as strings, the links as the key of their target and a model it holds as its own DTO.

Prefer `Omit<this, ...>` or `Pick<this, ...>`: it is read for each class, so a subclass keeps its own attributes in its
output schema. A type that does not use `this` (`Omit<Employee, "salary">`, `{ uuid: string }`) is the output schema of
every subclass too: right for a method that returns these attributes only, wrong for one that starts from
`super.toDTO()`, whose subclasses send more than they declare.

| `toDTO()` of the model                                   | Output schema                    | Client queries        |
| -------------------------------------------------------- | -------------------------------- | --------------------- |
| not overridden                                           | the class, without `@serverOnly` | its attributes        |
| declares its return type                                 | the declared type                | its attributes        |
| declares nothing, `any`, `this` or a type parameter only | the class, marked as not known   | no attribute, a `400` |

An inferred return type declares nothing. A query on a model returns the objects of its subclasses: **one subclass whose
`toDTO()` declares nothing blocks every filter and sort on its parent models too**.

A `toJSON()` of the model, which the default `toDTO()` uses, is read in the same way, without the `@serverOnly`
attributes that the default `toDTO()` removes from it. Declare what is really sent: an
attribute that is in the declared type and removed by the method can still be compared by a client.

### What a client query can read

A query sent by a client (REST, GraphQL, gRPC, MCP, offline scopes) can only filter and sort on the attributes of the
output schema, of the model and of each of its subclasses. Anything else is answered `400` with
`Unknown field "<path>"`, whether an object matches or not, and whether the attribute exists or not. Are refused too:

- an attribute of a part that the schema does not describe (`any`, a record of `any`);
- an attribute sent with another type than the stored one (`hasNote: boolean` for a stored text): the comparison would
  be made with the stored value;
- the comparison of a whole object: only `IS NULL` and `IS NOT NULL` accept one;
- every attribute of a model without output schema, or built by a compiler older than this rule: build it again.

Nor can a `@serverOnly` attribute of the model or of a parent class, even named by the declared type.

**A masked value can still be compared.** When `toDTO()` replaces a value by another one of the same type (`"***"` for a
phone number), or sends it to some callers only, the schema does not say it, and a client can find the stored value by
filtering: mark the attribute `@serverOnly`, or leave it out of the declared type.

The code of the application (`Model.query()`, the repositories, `getPermissionQuery()`, the condition of a relation) can
read every attribute.

What it returns is converted too, until no model is left in it:

- **plain data** is sent as it is, and each model it holds is replaced by its own `toDTO()`. This applies to the models
  held by the default `toDTO()`, by a class instance or by what a `toJSON()` returns;
- **the model itself** (`return this`) is sent as its JSON form, without its `@serverOnly` attributes: nothing else is
  hidden;
- **another model**, of the same class or not, is replaced by the `toDTO()` of that one;
- **a new model of its own class** (a clone) has the same `toDTO()`, which returns a new one again: the conversion never
  ends, and is refused with an error after 1,000 models. Return plain data instead.

The default `toDTO()` of a model that holds itself, directly or not, throws an error.

Models that hold each other may be nested 100 deep when their `toDTO()` calls `super.toDTO()`: a deeper one is refused
with an error, never sent in part. This limit does not apply to the models that keep the default `toDTO()`, or whose own
one returns the models it holds without calling `super.toDTO()`.

When a client decides how deep such models are nested (a tree of comments it sends, for example), limit the depth when
you accept them: the 101st nested one makes the whole response fail, not only its own part.

### `toDTOAsync()`

`toDTO()` is synchronous. A model that reads what it sends from another object, or from a service, declares a
`toDTOAsync()` beside it. This replaces the `_onGet()` hook of Webda 3: nothing it adds is stored.

```typescript
import { User } from "@webda/core";
import { UuidModel } from "@webda/models";
import type { ModelLink } from "@webda/models";

export class Post extends UuidModel {
  title!: string;
  creator!: ModelLink<User>;

  toDTOAsync(): Promise<Omit<this, "creator"> & { creator: { uuid: string; displayName: string } }>;
  async toDTOAsync(): Promise<unknown> {
    const { displayName } = await this.creator.get();
    // The default toDTO() leaves the `@serverOnly` attributes out
    return { ...super.toDTO(), creator: { uuid: this.creator.getPrimaryKey(), displayName } };
  }
}
```

It is a method of its own, not an override: its first signature declares what it resolves to, whatever the parent class
sends, and [the same rules](#what-todto-returns) say how the compiler reads it. The second signature is the one of the
body, as for a `toDTO()` that starts from `super.toDTO()`. A class that extends `Post` and adds to
its public form calls `await super.toDTOAsync()`.

When a model has one, the framework calls it instead of `toDTO()` wherever it builds what a client receives, as the
caller: what an operation returns or yields, the results of a query (with or without a field list), the model
operations (`get`, `create`, `update`, `patch`) over every transport, the GraphQL fields, the payload of a GraphQL
subscription and the [offline sync](../../Modules/offline/README.md). The compiler reads the Output schema from what
its promise resolves to, and so does the `DTO<Post>` type.

The models of a result are converted together, 100 at a time (`MAX_CONCURRENT_DTO`): the `get()` of the links and
references they read in the same tick are one `getMany` of their repository, so a page of 50 posts reads its creators
once. A read made after another `await`, or through `repository.get()`, is not grouped.

Where nothing can wait, a model that has a `toDTOAsync()` is refused with an error instead of being sent in another
form:

- `context.write(model)` called by the code of an operation: return the model, or write
  `await toOperationOutputAsync(model)` (`@webda/core`);
- `toPublicForm()`, and the default `toDTO()` of a model that holds such a model: use `toPublicFormAsync()`
  (`@webda/models`).

Called directly, the `toDTO()` of the model is still the synchronous form, without what `toDTOAsync()` adds. A
`toDTO()` that returns a promise is refused: write it as a `toDTOAsync()`.

## Sharing methods with the frontend

A method marked `@Shared()` is copied into the frontend SDK generated by [`@webda/sdk`](../../Modules/sdk/README.md),
so it runs identically in Node and in the browser:

```typescript
import { CoreModel, Shared } from "@webda/core";

export class Task extends CoreModel {
  due: Date;
  status: "open" | "done";

  @Shared()
  isOverdue(now: Date = new Date()): boolean {
    return this.status === "open" && this.due < now;
  }
}
```

The compiler enforces that the body is pure: it may only use its parameters, `this.<attribute>`, other `@Shared`
methods, the standard globals (`Date`, `Math`, `JSON`...) and identifiers imported from the allowlisted modules
(`sharedImports`, `@webda/utils` and `@webda/ql` by default). Anything else (`useContext`, `this.save()`, a service
import, a local helper) fails `webdac build` with a message naming the identifier and its module.

## See also

- [Defining Models](../../Modules/models/Defining-Models.md)
- [Model Lifecycle](../../Modules/models/Lifecycle.md)
- [Model Permissions](../../Modules/models/Permissions.md)
- [Model Actions](../../Modules/models/Actions.md)
- [Model Relationships](../../Modules/models/Relationships.md)
