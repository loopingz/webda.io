---
sidebar_position: 3
---

# Models

The models define your business objects.

They are stored within a `Store`.

They are exposed as operations by a `DomainService` (its `models` parameter selects them, all by default) like `GraphQLService`, and over REST by `RESTOperationsTransport`.

They are close to a `POJO` but when attached to a Store, they are not truely POJO, similar to Hibernate.

They also define the relations between different models.

## PrimaryKey, UID and UUID

To allow all options, we are defining the 3 concepts

### PrimaryKey

It can be one field or a composite of several fields.

It is defined with the [WEBDA_PRIMARY_KEY]

```
class User {
  email: string;
  [WEBDA_PRIMARY_KEY] = ["email"] as const;
}
```

```
class ComposedModel {
  id: string;
  timestamp: number;
  [WEBDA_PRIMARY_KEY] = ["id", "timestamp"] as const;
}
```

### UID

The UID is the concatenation of the PrimaryKey with a defined Separator. It is used by the REST API.

- `user@webda.io` would be a UID for our `User` model
- `myid_19082934343` would be a UID for our `ComposedModel`

### UUID

The UUID is a application unique identifier, it contains the model name plus the UID.
`User$user@webda.io` could be a UUID for our `User` model and `ComposedModel$myid_19082934343` for our composed model

## Attributes

The schemas of a model (what the APIs accept, what they return and what is stored) are generated from its
declaration. Two annotations say who can read and write an attribute:

| Annotation | Accepted from clients | Sent to clients | Stored |
| --- | --- | --- | --- |
| none | yes | yes | yes |
| `@readOnly`, or the `readonly` modifier | no | yes | yes |
| `@serverOnly` | no | no | yes |

```typescript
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
transport sends a model as its `toDTO()`: the default one leaves out the `@serverOnly` attributes, at any depth
(the hash of a `Password` behavior held by the model, the items of an array...). A model overriding `toDTO()`
decides what it returns: start from `super.toDTO()` to keep them out. A client query cannot filter or sort on a
`@serverOnly` attribute, and an `UPDATE` statement cannot set one.

The compiler records the `@serverOnly` attributes of a model in its metadata (`Schemas.ServerOnly` in
`webda.module.json`), read from the declaration of the class: a model overriding `toJSON()` keeps them.

A client sending a `@readOnly` or `@serverOnly` attribute is answered `400`: the attribute is not part of the
input schema, which refuses unknown properties. A client that sends back an object it read must leave these
attributes out.

### Creation and update dates

Two more annotations have Webda maintain a date, on a `Date` attribute of any name:

| Annotation | Set |
| --- | --- |
| `@createdAt` | when the object is created, unless the creation gives it (an import) |
| `@updatedAt` | on every write of the object |

```typescript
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

| Write | `@createdAt` | `@updatedAt` |
| --- | --- | --- |
| `create` | set if not given | set |
| `update`, `patch`, `setAttribute`, `upsert` of an existing object | kept | set |
| `incrementAttributes`, `upsertItemToCollection`, `deleteItemFromCollection`, `removeAttribute` | kept | set, in the same write |
| `updateMany` | kept | set on each object matched, unless the statement sets it |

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

```js title="src/mymodel.ts"
class MyModel extends Model {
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

```js title="src/behaviors/mfa.ts"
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

```js title="src/models/user.ts"
class User extends CoreModel {
  mfa: MFA;
}
```

This produces two operations on the user model — `User.Mfa.Verify` and `User.Mfa.Set` — exposed over REST as `PUT /users/{uuid}/mfa.verify` and `PUT /users/{uuid}/mfa.set`. Authorisation is decided by the parent model's `canAct(ctx, "mfa.verify")`.

See [Behaviors](./Behaviors.md) for the full description.

## Model schemas

The schema is generated by the Webda compiler (`webdac build`, through `@webda/content-mapper`)

All servers properties: starting with a `_` will be ignored in the schema generation

### Open objects

An object type is closed: the schema refuses a key the type does not declare (`must NOT have additional
properties`). An index signature opens it, wherever it is written:

| Declaration | Other keys |
| --- | --- |
| `{ theme?: string }`, or an interface without index signature | refused |
| `{ theme?: string; [key: string]: any }`, or an interface with the index signature | accepted |
| `Record<string, any>` | accepted |
| `Prefs & { [key: string]: any }` | accepted |
| `[key: string]: any` on the model class | accepted, on the model itself |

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

A mapper is a `PartialModel<CoreModel>` that represent a target object.

Relations are resolved at compile time.

### Domain service

The domain service is the service that based on the resolved relationship can automate the creation of the different stores and mapper.

It can also expose the GraphQL API

## CRUD

```
class MyModel extends CoreModel {}

// Create
MyModel.create({...}); // A factory concept exists to allow auto subclassing
// Get
MyModel.ref(uuid).get();
// Patch
MyModel.ref(uuid).patch({...});
// Patch or create
MyModel.ref(uuid).upsert({...});
// Query
MyModel.query();
// Iterate on a query
for await (let model of MyModel.iterate("")) {

}
// Count and aggregate
MyModel.count();
MyModel.aggregate({...});
// Delete
MyModel.ref(uuid).delete();

// On the instance itself you have
const model = await MyModel.create({...});
model.delete();
model.save();
model.patch({...});
model.refresh();
// Load data into the object
model.load(...)
// Attribute level operations go through the reference
model.ref().setAttribute(...);
model.ref().incrementAttributes(...);
model.ref().incrementAttribute(...);
model.ref().removeAttribute(...);
```

## Methods

`toJSON` method is used to serialize the object to JSON.
`toDTO` method is used to serialize the object for external usage: the operation transports answer a returned model with it, as the caller
`toProxy` method is used to proxy the object, allowing to have a secure behavior based on context
`deserialize` method is used to deserialize the object from JSON, it is used by the `load` method and autocompleted by the webda compiler.
`fromDTO` method is used to deserialize the object for external usage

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
