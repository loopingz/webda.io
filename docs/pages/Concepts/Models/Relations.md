# Relations between models

Relations between models are defined using attributes in the model class.
It has helpers injected in the attribute that will help define the relation.

These relation attributes are self-managed and should not be modified directly.

# Declaring a relation

A relation is read from the declared type of the attribute. The type is the relation, alone or with `null` and
`undefined`, directly or behind a type alias:

```typescript fragment
type Owner = BelongTo<User>;

export class Post extends UuidModel {
  owner: Owner;
  /** @OnDelete SET_NULL */
  editor: ModelLink<User> | null;
  reviewer?: ModelLink<User>;
}
```

Any other form fails the build, with the file, the model and the attribute: a relation among other types
(`ModelLink<User> | ModelLink<Group>`, `ModelLink<User> | string`), in an array, a tuple, a `Record` or a `Promise`
(`ModelLink<User>[]`: use `ModelLinksSimpleArray<User>`), in an intersection, or an attribute without declared type
(`owner = new ModelLink(User)`). Such an attribute would be stored as it is given, without link, delete policy or
conversion. The `@ignore` tag leaves an attribute out of the relations of the model.

# Assigning a relation

A relation attribute accepts more than it is read with: the key of the target, the target itself or another link
for a `ModelLink`, a list of them for a `ModelLinksSimpleArray`. The build gives the attribute a setter that takes
these values, so the declarations of a model accept `post.author = userId` wherever the model is imported from its
built package.

In the sources of the model itself, TypeScript only knows the declared type when the file is read without the build
(`tsc`, a test runner, an editor without the plugin): `post.author = userId` is error `TS2322` there. `settable()`
gives the value the type of the attribute, and checks that the attribute accepts it:

```typescript
import { ModelLink, UuidModel, settable } from "@webda/models";

export class User extends UuidModel {
  name!: string;
}

export class Post extends UuidModel {
  author!: ModelLink<User>;
  publishedAt!: Date;

  setAuthor(userId: string, user: User): void {
    this.author = settable(userId); // its key
    this.author = settable(user); // the object
    this.publishedAt = settable("2026-01-01"); // a date takes a string or a number
    // @ts-expect-error a number is not the key of a user
    this.author = settable(42);
  }
}

// Reading is unchanged: a link, never a string
export async function authorName(post: Post): Promise<string> {
  return (await post.author.get()).name;
}
```

The value is returned as it is: the setter of the attribute makes the link. `Settable<Post>` is the type of an object
of such values (`new Post().load(...)`, a constructor parameter), `SettableValue<ModelLink<User>>` the type of one.

# ModelParent

The `ModelParent` is used to define a hierarchy between models.
This attribute must be specified when creating a new model: a client that leaves it out is answered `400`, unless the
attribute is declared optional (`parent?: ModelParent<Folder>`, for the root of a tree for example). An object is only
found under its own parent in the REST routes, see
[Nested routes and parent models](../../Modules/models/Permissions.md#nested-routes-and-parent-models).

If parent is deleted, all children are deleted (Cascading delete): the default delete policy of a parent relation,
`@OnDelete RESTRICT` or `@OnDelete NONE` on the attribute changes it. A `ModelLink` does nothing when its target is
deleted unless the attribute declares `@OnDelete CASCADE` or `@OnDelete SET_NULL`. See
[Delete policies](../../Modules/models/Relationships.md#delete-policies).
The REST routes are also cascading, and similar for GraphQL.

# ModelLink

The `ModelLink` is used to define a 0:n relation between models.
This attribute is normally a Nullable Foreign Key within a Relational DataBase.

# ModelRelated

This attribute is used to define a n:1 relation between models.
It is used to query on the opposite side of the relation.

With this example: `ModelRelated<Company, Country, "country">`.

If the opposite side is a `ModelLink`, it will add a query like `Company.query("country = ${this.getUUID()}")`, so you when you call `country.companies.query("sector = 'IT'")`, it will return all companies in the IT sector in the country running in reality this query `country = ${this.getUUID()} AND sector = 'IT'`.

If the opposite side is a `ModelLinksSimpleArray`, it will add a query like `Company.query("country CONTAINS ${this.getUUID()}")`, so you when you call `country.companies.query("sector = 'IT'")`, it will return all companies in the IT sector in the country running in reality this query `country CONTAINS ${this.getUUID()} AND sector = 'IT'`.

# ModelLinksSimpleArray

This attribute is used to define a n:m relation between models. It is an array of uuid of the targeted model.
You can update the targets. It is seen more as a helper to manage the relation.

# ModelLinksArray

This attribute is used to define a n:m relation between models. It is an array of object containing the uuid of the targeted model and some additional data.

# Overriding User / Ident

When overriding built-in models such as `Webda/User` or `Webda/Ident`, relation symmetry between query and link attributes must be maintained:

```typescript
import { Ident, User } from "@webda/core";
import type { ModelLink, ModelRelated } from "@webda/models";

export class AppUser extends User {
  /** @readOnly */
  _idents: ModelRelated<AppIdent, AppUser, "_user">;
}

export class AppIdent extends Ident {
  /** @readOnly */
  accessor _user: ModelLink<AppUser> = undefined;
}

export async function ownerOf(ident: AppIdent): Promise<string> {
  // The link targets the user model of the application
  const user = await ident._user.get();
  return user.getUUID();
}
```

The link is redeclared with `accessor` and an initializer. The build compiles the relation attributes of a model as
accessors, so that `ident._user = "uuid"` stores a link: TypeScript refuses a field that overrides the accessor of a
model of a package (`declare _user: ModelLink<AppUser>` is error `TS2610`), and accepts an accessor. Without the
initializer it reports `TS2612` when `useDefineForClassFields` is on, the default from the `ES2022` target; write
`= undefined!` under `strictNullChecks`. The build then:

- records that `AppIdent._user` targets `AppUser` in `webda.module.json`;
- generates the accessor of `AppIdent`, whose links read the repository of `AppUser`.

The JSDoc of the attribute is not inherited: repeat `@readOnly`, the build warns when an attribute that starts with `_`
is left writable by clients. `getUser()` keeps the type of the framework (`ModelLink<User>`), read `_user` for the
narrowed one.

### Validation Rules

During application startup and store initialization (`Store.computeStores()`), Webda validates relationship symmetry:

- **R1**: Target attribute omitted in `ModelRelated` (logged as `DEBUG`).
- **R2**: Dangling reverse relation where target attribute does not exist on the target model (logged as `WARN`).
- **R3**: Reverse relation targets an unrelated model (logged as `WARN`).
- **R4**: Reverse relation targets an ancestor model, and both models resolve to the same backing store (logged as `INFO`).
- **R5**: Reverse relation targets an ancestor model, but the models resolve to different backing stores (logged as `WARN`).

### Resolving Store Routing Mismatches

If an app defines a custom user (e.g. `App/User`) managed by a dedicated store (e.g. `Users`), but `Webda/Ident._user` targets `Webda/User` which falls back to `Registry`, an R5 warning is logged.

To resolve it:

1. **Override the reverse link in your custom Ident**:
   ```typescript fragment
   export class AppIdent extends Ident {
     /** @readOnly */
     accessor _user: ModelLink<AppUser> = undefined;
   }
   ```
2. **Let the store manage the base `Webda/User`**:
   Add `"Webda/User"` to the store's `models` configuration:
   ```json
   {
     "services": {
       "Users": {
         "type": "MemoryStore",
         "models": ["Webda/User", "App/User"]
       }
     }
   }
   ```

## See also

- [Model Relationships](../../Modules/models/Relationships.md)
- [Models overview](./Models.md)
