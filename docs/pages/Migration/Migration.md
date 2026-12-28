# Migration

`webdac code` (from `@webda/compiler`) migrates the application sources to the current Webda version: it moves
imports to the packages that now own them, drops registrations the framework now does for you, annotates the
`_` and `__` attributes of your models (`@readOnly`, `@serverOnly`), and renames the files declaring a model to
`*.model.ts` and those declaring a service to `*.service.ts`. It edits the files
listed by your `tsconfig.json` in place, so commit first.

```bash
webdac code                            # run every migration module
webdac code --module updateImports     # run only one module
```

See [`webdac code`](../Modules/compiler/CodeGen.md) for the migration modules. It also migrates the `*.spec.ts` files that
the `tsconfig.json` excludes, and ends with the packages to add to `package.json`.

What it leaves to you:

- The paths in the JSDoc links (`{@link import("./notes.js").NoteService}`) are not updated when a file is renamed.
- The imports of a path in a `@webda` package are only moved for the files renamed in the same package. The others, and
  `import * as`, are named at the end when they do not resolve: import from the index of the package that has the symbol.
- The test classes are renamed, not their hooks: `before()` and `after()` of `WebdaTest` are now `beforeAll()`,
  `beforeEach()` and `afterAll()`. The application is built once per class, not before each test.
  Webda 4 never calls `before()` and `after()`: the command names the classes that still have them.
- `WebdaSimpleTest` becomes `WebdaInternalSimpleTest`, which does not load the `webda.config.json` of the working
  directory and ignores the beans: a test that uses a configured service or a bean needs `WebdaApplicationTest`.
- The files that the `tsconfig.json` excludes, other than `*.spec.ts`, are named and not migrated.

The v3 to v4 guides cover the changes `webdac code` does not rewrite:

- [Stores](./Stores-v3-to-v4.md)
- [Authentication](./Authentication-v3-to-v4.md)
- [Cron](./Cron-v3-to-v4.md)

## Exposure of the models

Webda 3 exposed the models that had an `@Expose` decorator. Webda 4 exposes every model, except what
[`@Restrict`](../Concepts/Models/Models.md#exposure) keeps out: **a model without `@Expose` becomes reachable** if it is
migrated as is and its `canAct` allows it.

| Webda 3                                                  | Webda 4                                                            |
| -------------------------------------------------------- | ------------------------------------------------------------------ |
| `@Expose()`                                              | nothing                                                            |
| no `@Expose`                                             | `@Restrict`                                                        |
| `restrict: { create: true }`                             | `@Restrict("create")`                                              |
| `restrict: { update: true }`                             | `@Restrict("update", "patch")`                                     |
| `restrict: { delete: true }`                             | `@Restrict("delete")`                                              |
| `restrict: { get: true }`                                | `@Restrict("get")`                                                 |
| `restrict: { query: true }`                              | `@Restrict("query")`                                               |
| `restrict: { create: true, update: true, delete: true }` | `@Restrict("create", "update", "patch", "delete")`                 |
| the five of them                                         | `@Restrict("create", "get", "update", "patch", "delete", "query")` |
| on a subclass, less restricted than its parent           | `@Restrict.replace(...)` with its own restrictions                 |
| `restrict: {}`, or only `false` values                   | nothing                                                            |
| `root`                                                   | no equivalent                                                      |

What to check:

- The `expose` module of `webdac code` changes the project only once every model is decided, and exits with an error until
  then: only the `@Expose` decorators tell what Webda 3 exposed. Do not remove them by hand on the models it does not
  report. Once the migration is finished, run it with `--accept-exposed`, or leave it out. See
  [CodeGen](../Modules/compiler/CodeGen.md).
- `restrict.update` covered `PUT` and `PATCH`, which are two operations now: `"update"` alone leaves the patch exposed.
- `restrict` never covered the actions: a list naming the generated operations leaves them exposed too. `@Restrict`
  without list also removes the actions.
- In Webda 3 a subclass inherited the `@Expose` of its parent, and its own `@Expose` replaced it. In Webda 4
  `@Restrict` on a subclass adds to what it inherits. For a class that is more exposed than its parent, write
  [`@Restrict.replace(...)`](../Concepts/Models/Models.md#replacing-the-inherited-restrictions) with its own list. It
  needs at least one name: for a class without any restriction (`@Expose()`), move the restrictions of the parent to its
  other subclasses, and exclude the parent with the `models` parameter of the `DomainService` (`["*", "!App/Parent"]`).
- In Webda 3 the operations of an exposed parent also served the objects of its subclasses, whatever these restricted. In
  Webda 4 an operation that the class of the object restricts answers `404`, a query leaves the object out, and a query
  on a parent with a subclass restricting `query` has no total. See
  [Objects of a restricted subclass](../Concepts/Models/Models.md#objects-of-a-restricted-subclass).
- GraphQL checks other operations than the first versions of Webda 4 did, see
  [GraphQL checks the registered operation](#graphql-checks-the-registered-operation).
- In GraphQL, Webda 3 did not apply `restrict.get` and `restrict.query` to the query fields. Webda 4 does, on the
  subscriptions and the relations too.
- Two kinds of models with `@Expose` had **no REST route** in Webda 3 without `root: true`: a child (`ModelParent`) of a
  model without route, at any depth, and a subclass of a model that has a `ModelParent`. In Webda 4 they have one, under
  the path of their parent: the URL and the OpenAPI document name the parent, and creating a child tells whether a parent
  key exists when the `canAct` of the parent allows `get`. The `expose` module of `webdac code` writes a bare `@Restrict`
  on them and reports each one, as this is a choice to make:
  - **with `@Restrict`**, no route is added, but what Webda 3 did serve for these models is gone: with `@webda/graphql`,
    their get and query fields at the root of the schema, the `create`, `update` and `delete` mutations their `@Expose`
    left open, their subscriptions, and the relation fields of the other types to them; their operations by id
    (`Drawer.Create`...), which the async service could launch; and, for a subclass, its objects through the operations
    of its exposed parent;
  - **without it**, all of this is served, and so are REST routes that Webda 3 did not have: `canAct` alone protects them.
- A model without `@Expose` could be served by the `expose` URL of its store. Webda 4 has no such parameter, and the
  `expose` module of `webdac code` restricts these models as the others: remove the `@Restrict` it wrote on them to have
  the `DomainService` serve them, under its own URL.
- `InvitationService` and the [debug API](../Modules/debug/README.md) do not follow the `@Restrict` of a model. The
  debug API is a development tool: do not make it reachable in production.
- `hidden`, `permission`, `rest: false`, `graphql`, `grpc` and `mcp` on the `@Operation()` or `@Action()` of a model or a
  behavior now apply as on a service: they were ignored. After a rebuild, an action may leave a transport or require its
  `permission`, also with a dependency built before: its decorators are read at startup, with a warning. The build fails
  on an access option it cannot read, or that is on an action named `create`, `get`, `update`, `patch`, `delete` or
  `query`, see [Access and exposure](../Modules/models/Actions.md#access-and-exposure).
- **An action whose access options are not known closes until its module is rebuilt**: only the system can call it, and a
  warning names the class and its actions. This is an action that `webda.module.json` lists without `ActionsAccess` and
  whose class has no record of a decorator, for example one declared in `[WEBDA_ACTIONS]` only, or in a dependency that
  has its own copy of `@webda/core`. Run `webdac build` on the module, or update the dependency.
- An operations file (`.webda/operations.json`) exported before a model was restricted still lists its operations, and an
  [`AsyncJobService`](../Modules/async/README.md) registers what the file lists. Rebuild it (`webdac build`) in the
  application that exports it, then deploy the new file.
- An operations file exported before it had the access rules of the operations (no `"format": 2`) is closed: an
  `AsyncJobService` that loads it keeps the operations of the other application for the system, with a warning for each.
  Rebuild and deploy it the same way, see [Operations file](../Modules/async/README.md#operations-file). In a new file,
  the actions of the models and behaviors stay for the system until their module is built with the version that records
  their access options.
- esbuild (Vitest, tsx) generates a constructor that throws for a decorated subclass with a field declared without a
  value when `useDefineForClassFields` is `false`, the default below the `ES2022` target. Adding `@Restrict` can reveal
  it in the tests: set the option to `true`. `webdac build` is not affected.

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
- what a `toDTO()` returns is converted too ([rule](../Concepts/Models/Models.md#what-todto-returns)). One that returns
  a **new model of its own class** (`const copy = new Contact(); ...; return copy;`) never ends: the request fails with
  a `500` and the error `The public form of Contact is always another model`. Return plain data: remove the attributes
  from `super.toDTO()`;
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

## Thrown HTTP statuses

Webda 3 answered with the status an operation threw (`throw 404`). Webda 4 answers with the status of a
`WebdaError.HttpError`, and the HTTP server answers 500 for anything else thrown:

```typescript
import { WebdaError } from "@webda/core";

throw new WebdaError.NotFound("Unknown task");
throw new WebdaError.HttpError("Out of stock", 422);
```

`webdac code` replaces the statuses written as a number (module
[`throwStatus`](../Modules/compiler/CodeGen.md#throwstatus)) and reports the code that catches one, since Webda itself
throws errors now: test them with `WebdaError.isNotFound(err)` or `WebdaError.isHttpError(err)`.

## Values in the queries

A Webda 3 query was a plain string, with its values between quotes. Webda 4 compiles a template literal passed to a
query method into a call that escapes each value and adds the quotes of the strings, so they must be removed from the
template. `webdac build` refuses a value left between quotes:

| Webda 3                                           | Webda 4                                                                |
| ------------------------------------------------- | ---------------------------------------------------------------------- |
| ``Task.query(`owner = '${user}'`)``               | ``Task.query(`owner = ${user}`)``                                      |
| ``Task.query(`owner = ${JSON.stringify(user)}`)`` | ``Task.query(`owner = ${user}`)``                                      |
| ``Task.query(`title LIKE '%${text}%'`)``          | ``Task.query(`title LIKE ${`%${text}%`}`)``                            |
| ``Task.query(`${filter} ORDER BY title`)``        | build the string first: `` const query = `${filter} ORDER BY title` `` |

Only the first and the third are reported: with `JSON.stringify()`, the query compares with a text that contains the
quotes and finds nothing, and a whole filter interpolated in the template is quoted as one value. A query built in a
variable is not escaped: put its values in [parameters](../Modules/ql/Parameters.md).

## Attributes in the client queries

A query sent by a client can only filter and sort on the attributes of the output schema of the model
([rule](../Concepts/Models/Models.md#what-a-client-query-can-read)). This is a breaking change for the clients that
filtered on an attribute the API does not send: they are answered `400` with `Unknown field "<path>"` (it was
`Private fields cannot be queried` for a `@serverOnly` attribute, and accepted for the others).

What to do:

- build every package that has models again with `webdac build --force`, the ones your models extend first: **every
  filter is refused on a model built before**;
- on a model overriding `toDTO()` or `toJSON()`, declare what it returns
  ([how](../Concepts/Models/Models.md#what-todto-returns)): clients cannot filter on it otherwise. The API contracts of
  the model then follow the declared type;
- for a filter that clients need on an attribute they do not see, write an operation that takes the value and runs the
  query on the server.

`assertNoPrivateFields()` of `@webda/core` is replaced by `assertVisibleFields(query, model)`.

## Server-only attributes of the models of another package

A former compiler did not see the `@serverOnly` attributes of the classes of another package. The answers held them: the
password hash of the users for an application with a `class User extends WebdaUser`.

**Upgrading the packages is not enough: build the application again.** The application warns at startup when it loads a
module written by a former compiler, and names it. Until then:

- what a parent model keeps for the server is removed from the answers, even with the module built before;
- **what your own models hold from another package is still sent**: the `@serverOnly` attributes of a behavior or an
  object that you added to a model, when its class comes from a package.

Two consequences for the order of the upgrade:

- **an application that extends a model of a package built by a former compiler does not build** until a version of that
  package built by the new one is published. The error names the package. There is no option to ignore it: the build
  cannot know which attributes of the parent model are only for the server;
- **an application that extends the models of `@webda/core` or `@webda/models` needs the new version of these packages
  and of the compiler together**: upgrade all the `@webda/*` packages in one step.

The build also refuses, on the attributes of the models, of the behaviors and of the types they hold, the `@serverOnly`,
`@readOnly` and `@SchemaIgnore` tags that TypeScript does not read
([where to write them](../Concepts/Models/Models.md#attributes)). Such a tag had no effect until now.

An attribute that a parent class marks `@serverOnly` is not in the schemas of a subclass that declares it again without
the tag, itself or the object holding it. The output schema listed it, while it was never sent. The input schema listed it
too: a client sending it is now answered `400`, and one marked inside an object, which was stored, no longer is.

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

## Declaration of the converted attributes

An attribute whose values are converted, such as a `Date` or a relation, keeps everything its declaration says. Earlier
releases of Webda 4 dropped the modifiers and the decorators, so code they accepted can change:

- `private`, `protected` and `readonly` are enforced: an assignment to a `readonly` attribute outside its constructor is
  an error (`TS2540`). In the constructor, `@NotEnumerable readonly closedAt: Date` can be assigned, but not a `readonly`
  attribute that a base class declares without `readonly`, with or without the `override` keyword:

  ```typescript
  class Task extends Model {
    closedAt: Date;
  }
  class ClosedTask extends Task {
    readonly closedAt: Date;
    constructor(closedAt: Date) {
      super();
      this.closedAt = closedAt; // TS2540: use an initial value, or remove `readonly`
    }
  }
  ```

- Its decorators run. `@NotEnumerable` dates also leave `toDTO` and are not restored, as for plain fields. Remove the
  decorator from a date that has to be stored.
- An attribute that cannot be converted is an error (`WQL9007`), where it was stored as it was given.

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

## Email addresses of the accounts

An email address belongs to an account only once proven (a link received by mail, or a provider vouching for it), see
[Proven addresses](../Security/Authentication.md#proven-addresses). What changes for an application:

- `User.email` is read-only for clients: a `PATCH` or `PUT` of the user does not change it anymore. A user changes
  their main email with `Auth.Email.StartVerification`, `Auth.Email.Verify` then `Auth.Email.Primary`.
- A user registered through an OAuth, OpenID Connect or certificate provider only gets `User.email` when the provider
  asserts the address as verified (and `trustEmailVerification` allows it).
- With `verification: "after"` (or `"none"` with a mailer and `redirects.register`), `Auth.Email.Register` for an
  address an account holds unverified answers `{ status: "verification_sent" }` instead of `ACCOUNT_EXISTS`: show the
  same page as in `before` mode. The mail has the replacement `accountExists: true`, and the registration that comes
  back with the token verifies the existing account when the password is its own, or answers `ACCOUNT_UNVERIFIED`.
- **The first proof of the address of an account that had proven nothing** without a session
  (`Auth.Password.Recover`, or `Auth.Email.Register` with the token) removes what was added to it before: other addresses, never
  proven, second factors and recovery codes, sessions and tokens; the encryption keys are archived. The answer of
  `Auth.Email.Register` has `accountReset`: show it. Verifying an address or linking a provider from a session removes
  nothing.
- `Auth.Email.Verify` also answers `identities` and `secondFactors`, and the `verified` redirect has their number: ask the user to remove what they did not add.
- **Linking a provider, adding or verifying an address needs a recent login**: `REAUTHENTICATION_REQUIRED` (401, or the `reason` of the
  failure redirect) when the session logged in more than `reauthMaxAge` seconds ago (parameter of `Authentication`, default
  300; 0 restores the earlier behaviour) or has no `authAt`. **`Auth.Refresh` no longer counts as a login**: a
  Bearer client logs in again for these operations, for the enrolment of a second factor and for the encryption keys,
  and a refresh token issued before the upgrade counts as an old login. Same thing for a token obtained with an OAuth code. `User.Mfa.Enroll` and the encryption keys now answer `REAUTHENTICATION_REQUIRED` too, instead of `UNAUTHORIZED`. Send the user to the login, then to the link again. A
  verification link opened with an older session redirects to `redirects.confirm` with that reason and its token.
- An address never proven, on an account that has a proven identity, still logs in with its password but does not recover
  the account any more, see [Existing unverified accounts](#existing-unverified-accounts).
- New mail template `EMAIL_ADDRESS_REMOVED` (`{ to, email }`) and replacement `otherAccount` of `EMAIL_REGISTER`, see
  [Mail templates](../Security/Authentication.md#mail-templates).
- `Auth.Email.Register` accepts the `token` of a register link in every mode; an invalid one is refused
  (`TOKEN_INVALID`) where `after` and `none` used to ignore it.
- `Auth.Unlink` accepts `abandon: true`, to move a provider to the account the user keeps, see
  [two accounts](../Security/Authentication.md#two-accounts).
- `Auth.Password.Recover` refuses (`TOKEN_INVALID`) a link whose address the account no longer holds.
- `linking: "always"` no longer links a login to an account that holds the address unverified: the login gets a separate
  account, and its result says `unverifiedAccount: true`.
- `Auth.Email.StartVerification` by a logged user is accepted for an address another account holds unverified; the
  logged-out one sends a register link for it. `Auth.Email.Verify` then answers `ACCOUNT_UNVERIFIED`.
- `registration: false` also closes `Auth.Email.Register` (`REGISTRATION_DISABLED`).
- `Ident._throttle` is replaced by `_lastSentAt`, `_lastVerifySentAt` and `_lastRecoverySentAt`; the stored values are
  ignored, so an address may get one more mail after the upgrade.
- New events `Authentication.SessionsRevoked` and `Authentication.AccountReset`; `Authentication.Unlinked` is also emitted
  for the idents removed by the first proof of an address, and for an address that somebody else proved. Delete on `Authentication.AccountReset` the Hawk `ApiKey` and the remembered
  `OAuthGrant` of the user, which are not removed for you.

### Existing unverified accounts

With `verification` `"after"` or `"none"`, many of your accounts may never have verified their address. The upgrade
removes nothing, and they all log in as before, with their password and linked identities. What changes:

- **Only addresses never verified**: a recovery now removes the second factors and sessions, and archives the encryption
  keys. A login through a new provider identity on the same address no longer reaches the account.
- **A linked provider or another verified address too**: the address never verified no longer recovers the password. The
  user logs in and verifies it (`Auth.Email.StartVerification`), which removes nothing. If somebody else proves the address
  first, it goes to their account and this one keeps the rest. An identity whose provider vouched for that same address
  proves it: nothing changes.

List them, and ask their users to verify their address while they are logged in (`Auth.Email.StartVerification`): nothing
is removed.

```typescript
await runAsSystem(async () => {
  for await (const ident of Ident.iterate("provider = 'email'")) {
    if (ident.getUser() && !ident.isVerified()) console.log(ident.providerUid, ident.getUser().toString());
  }
});
```

An account that someone else took over **before** the upgrade keeps the identity they linked to it. For each account of
the list, and for the ones verified by a recovery, look at the identities whose email is another one, and ask the user or
delete them:

```typescript
const { results } = await Ident.query("_user = ?", [userId]);
const others = results.filter(ident => ident.provider !== "email" && ident.email !== address);
```

## Address of the emailed links

`EmailPasswordProvider` builds the links of its mails (registration, verification, recovery) from its `baseUrl`
parameter only: the public address of the API root, with the API prefix when there is one. It used to take the host of
the request when `baseUrl` was not set, and the recovery link was then relative. The provider now refuses to start when
a mailer is configured and `baseUrl` is not:

```jsonc
"emailAuth": { "type": "Webda/EmailPasswordProvider", "baseUrl": "https://api.example.com" }
```

`url` stays the path of the routes of the provider (`/auth/email`).

## Bodies that cannot be read

An operation used to run without input when its body could not be read. It now answers 400 (malformed JSON), 408, 413 or
415, see [Operations](../Concepts/Operations.md#bodies-that-cannot-be-read). The `requestLimit` and `requestTimeout` of
the `HttpServer` are now applied: check their values if your configuration sets them.

`context.getInput()` throws when the body cannot be read. It still ignores a body that is not JSON:
`context.hasInvalidInput()` tells it.

## Input declared in the URL

A `POST`, `PUT` or `PATCH` operation whose whole input is declared in its URL (path and query) does not read values from
the body anymore. With `POST /tasks/{uuid}/close{?note?}`, a client that sends `{ "note": "text" }` must send
`?note=text`, or the operation must declare `note` as a body value: remove it from the `{?...}` of its route. Calls by
operation id (`POST /operations/{id}`) still send every value in the body.

## Authorization runs before the input validation

A refused call with an invalid input used to answer 400, it now answers 401 or 403. An operation authorizer that needs the
input is also asked before the input is read, with `probe: true` and no `input`: it must answer `true` when its decision
depends on the input, otherwise every call is refused. See
[Order of the checks](../Concepts/Operations.md#order-of-the-checks).

## GraphQL checks the registered operation

The first versions of Webda 4 named the operation of a GraphQL field after the class of the model, whatever the
`DomainService` had registered. GraphQL now checks the registered operation, like REST, gRPC and MCP:

| GraphQL                                                      | Checked before | Checked now, by `operationNaming` of the `DomainService`                        |
| ------------------------------------------------------------ | -------------- | ------------------------------------------------------------------------------- |
| `Posts` query and relations to posts                         | `Post.Query`   | `Posts.Query` with `mixed` (default) and `plural`, `Post.Query` with `singular` |
| `Posts` and `PostsEvents` subscriptions                      | nothing        | the same query operation                                                        |
| `Post` query and subscription, `PostEvents`, links to a post | `Post.Get`     | `Post.Get` with `mixed` and `singular`, `Posts.Get` with `plural`               |
| `Me` query                                                   | nothing        | `Auth.Me`, the operation of `GET /auth/me`, even when it is not registered      |

The name before the dot is the one of the model identifier (`MyApp/Post`), not of the class, when they differ.

The previous id is not accepted any more. With the default naming, what named `Post.Query` for GraphQL must name
`Posts.Query`:

- **Token scopes**: `Post.Query` becomes `Posts.Query`. `Post.*` does not cover the list either: add `Posts.Query`. Add
  `Auth.Me` to the tokens that read `Me`. The scopes of a token are only known with the request, so the start does not
  report them: a token left on the old id is refused.
- **IAM**: the `operations` of the policies, stored ones included, and the `scope` of the service. With a `scope`
  covering `Auth.Me`, a policy must allow it.
- **Feature flags** mapped to `Post.Query` or `Post.*`.
- **`@webda/fail2ban`**: the `operations` of the rules, `requireCaptchaOperations` and `ignoreOperations`.
- **Operation authorizers** of the application comparing the `operationId`: nothing reports them, search your code.

**The application does not start** while a `deny`, an IAM `scope`, a feature flag or a fail2ban rule is left on
`Post.Query`, or covers it with `Post.*` while no rule of the same kind covers `Posts.Query`: the list would be open. The
error names the rule and the id to use. Correct the stored policies before the upgrade, or with
[`webda iam repair-policies`](../Modules/iam/README.md#repairing-the-stored-policies), which runs in that state. To keep a rule off the list on purpose, name each operation it covers (`Post.Get`, `Post.Create`...)
instead of `Post.*`. More generally, a rule that names an operation that does not exist now stops the start, see
[Rules that name operations](../Concepts/Operations.md#rules-that-name-operations).

What was declared on `Posts.Query` for the other transports (`permission`, `maxMfaAge`, `featureFlag`) now applies to
GraphQL too.

## Linking an identity and Google addresses

See [linking](../Security/Authentication.md#link-parameter). What changes for an application:

- **A login with a provider while logged in no longer links the identity: it replaces the session.** The page that links
  adds `link=1` to the login url (`GET /auth/google?link=1`) or `"link": true` to the body of `Auth.<Provider>.Token`,
  which now links too. The page must be on the same site as the API. For the browsers that do not send `Sec-Fetch-Site`, it
  must have the origin of the API or of an `authorized_uris` entry, and send its `Referer` (no `Referrer-Policy: no-referrer`). New reasons of the failure redirect:
  `LOGIN_REQUIRED` and `LINK_NOT_ALLOWED`. Custom code passes `{ link: true }` to `Authentication.complete()`; without it,
  the call logs in the user of the identity. `Auth.<Provider>.Token` no longer answers `IDENT_LINKED_ELSEWHERE` without `link`.
- **A Google address counts as verified only for `@gmail.com`, or when the domain of the Google Workspace (`hd`) is the
  one of the address.** With another address, a login does not open the account that has it (`ACCOUNT_EXISTS`: log in, then
  link), `User.email` of a new user is not set and `allowedEmailDomains` refuses it. Identities already linked still log
  in, unless `allowedEmailDomains` is set.
- When the account has a second factor, an identity is linked after that factor is verified. `Authentication.Linked` is
  emitted then. `linkIdentity()` answers `REAUTHENTICATION_REQUIRED` to a session that did not verify it.
- The owner of an account receives a mail for each linked identity: add the template `EMAIL_IDENTITY_LINKED`
  (`{ to, provider, email }`) to your mailer. Without it an error is logged, and nothing else changes.
- The cookie of a pending login is named `__Secure-webda_oauth_<provider>` over https. A login started before the upgrade
  and finished after it answers `STATE_MISMATCH` once. During a rolling update, a login that starts on an instance of one
  version and ends on one of the other fails each time, in both directions: send a browser to the same instance, or replace all
  the instances at once.
- A custom `OAuthProvider` with its own `token()` method: the operation now calls `tokenRequest(link, token, tokens)`, which
  calls `token(token, tokens, link)`. `leaveForeignSession()` is gone.

## Deleted users

Deleting a user now deletes its idents, revokes its refresh tokens and ends its sessions, and a session, a token or a client
certificate whose user is gone is refused, see
[Sessions](../Security/Authentication.md#deleted-users). Nothing changes for an application that logs in users without an object,
except that a client certificate needs one.

- Sessions and refresh tokens that exist at the upgrade learn that their user exists the next time they are used. The ones of
  a user deleted **before** the upgrade are not recognized: end them, and delete the idents that are left, which also
  frees their addresses (not in an application that logs in users without an object). The refresh tokens are read too, for the
  users whose idents are already gone:

```typescript
await runAsSystem(async () => {
  const gone = new Set<string>();
  for await (const ident of Ident.iterate("")) {
    const userId = ident.getUser()?.toString();
    if (userId && !(await User.ref(userId).exists())) {
      gone.add(userId);
      await ident.ref().delete();
    }
  }
  for await (const { userId } of RefreshToken.iterate("revokedAt IS NULL")) {
    if (!gone.has(userId) && !(await User.ref(userId).exists())) gone.add(userId);
  }
  for (const userId of gone) await useService("TokenService").revokeUser(userId);
});
```

- Code that deletes the idents of a user after the user finds none: remove it, or ignore the missing objects.
- What runs later as a deleted user is refused too: the exchange of an OAuth code or of an approved device code
  (`invalid_grant`), an asynchronous action, the tasks and the crons of a workflow, a Hawk `ApiKey` of that owner. A workflow or
  an action launched before the upgrade goes on; save the stored workflows that have crons again. An `ApiKey` learns that
  its owner exists the next time it is used: delete the keys of the users deleted before.
- `RefreshToken` and `ApiKey` have a new optional attribute `hadUser`; a SQL table that stores the objects as JSON needs no change.

## Session cookies expire and can be ended

The session cookie used to be valid for ever: the 7 days of `cookie.maxAge` were not applied, and a logout only
cleared the cookie of the browser. Now ([Cookies](../Security/CookieConfiguration.md)):

- a session ends 7 days after its last use (`cookie.maxAge`) and an authenticated one at most 30 days after its
  login (`maxLifetime`, new parameter of the session manager). The cookie carries the matching `Max-Age`, as do the
  other cookies written with `CookieOptions` (their `maxAge` was ignored);
- a response only writes the session cookie when the request changed the session, or when the cookie is older than
  `renewAfter` (a tenth of `cookie.maxAge` by default). It used to be in every response, for anonymous visitors too;
- a logout, a new login or a verified second factor ends the session it replaces, and a password change or
  recovery, a second factor enabled or `Auth.LogoutAll` (new operation, `POST auth/logout/all`) end the other
  sessions of the user;
- `session.login()` stamps `authAt` and a session identifier `sid`: a session logged by custom code is now checked
  against the password changes of its user, which reads the user once per request.

Sessions that exist at the upgrade: a cookie first issued less than `cookie.maxAge` ago is accepted and gets its
expiry with the next response; an older one is refused and its user logs in again. Nothing to migrate. A logout ends
the cookie it receives: another copy of a cookie issued before the upgrade, without identifier nor refresh family (a
login by custom code), stays valid until 7 days after it was issued.

What to check: the `RevokedAccess` model needs a store (it already holds the revoked access tokens), and its entries
now live as long as a session can (`maxLifetime`). A logout that cannot be recorded there answers a 5xx error. A
client that kept a session cookie after a logout to use it again gets an anonymous session. `jwt.expiresIn` of the
session manager is no longer read: the lifetime is `cookie.maxAge`.

## Command line

`webda` runs the application and `webdac` (from `@webda/compiler`) compiles it. The commands and options of Webda 3 below
were removed; `webda` names the replacement when it receives one of them:

| Webda 3                             | Webda 4                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `webda build` (compile)             | `webdac build`. `webda build` only runs the build hooks of the services                                      |
| `webda config -d <name> <file>`     | `webda -d <name> package --configOnly --output <file>`                                                       |
| `webda config-encrypt <file>`       | `webda config encrypt --file <file>`                                                                         |
| `webda launch <Service> <method>`   | none: declare the method with `@Command` or `@Operation` and call it by its command name                     |
| `webda operations <file>`           | `webdac build` writes `.webda/operations.json`                                                               |
| `webda rotate-keys`                 | none: the `CryptoService` rotates its keys with `autoRotate`. `webda crypto generate-keys` writes a key file |
| `webda stores`                      | none                                                                                                         |
| `--notty`                           | `--no-tty`                                                                                                   |
| `--log-level <level>`, `--logLevel` | the environment variable `LOG_LEVEL=<level>`                                                                 |
| `--no-compile`, `--noCompile`       | none: `webda` does not compile the application                                                               |
| `--app-path <folder>`               | run the command in the folder, or set `WEBDA_APP_PATH=<folder>`                                              |

**An argument that a command does not declare is now an error.** `webda` ignored unknown options and extra positional
arguments: a script passing a stale one ran with another meaning and exited with `0`. It now exits with `1` without running
the command. Run your scripts once, and check the ones that pass a file as positional (`webda openapi openapi.json` is
`webda openapi --output openapi.json`). See [Unknown arguments](../Modules/core/CLI.md#unknown-arguments).

`-d <name>` selects the deployment before and after the command: `webda serve -d production` applies it, where the first
versions of Webda 4 ignored it.

## Exclusions of the operations lists

The `!` exclusions of the `operations` of a transport or of the `AuditService` were ignored once the application was
started, and the REST actions of the models ignored the whole list. They now apply: an excluded operation leaves the
transport. Review these lists before the upgrade.

The exclusions of `exposeOperations` in GraphQL now remove the fields of the models too: `!Posts.Query` the list of the
posts, its subscriptions and the relations to them.

## OAuth server: issuer, device flow and remembered consent

The `OAuthServer` of the first versions of Webda 4 built its URLs from the `Host` header of each request, enabled a
device flow client in every application and answered a remembered consent without the user for any redirect.

- **`issuer` is required** outside a loopback host. Set it to the public URL of the application; without it a request
  for another host than `localhost`, `127.0.0.1` or `[::1]` gets a `503`. Setting it also gives the access tokens an
  `iss` claim and the `at+jwt` type.
- **The built-in `webda-cli` client is off** unless listed: add `"clients": { "webda-cli": {} }` to keep the device
  flow of the Webda CLI. It has no default scope any more (it had `* offline_access`): the client sends the `scope` it
  needs, bounded by the `allowedScopes` you give it. Its grants end 30 days after the consent (`maxSessionAge`).
  A `"webda-cli": null` entry, which removed the client, can be deleted.
- **The device code is typed**: the device authorization response has no `verification_uri_complete`, and the built-in
  device page ignores a `user_code` in its URL. Show `verification_uri` and `user_code` to the user.
- **A wildcard ticks nothing** on the consent page, be it `*`, `Task.*` or `*.Get`: the page lists what it covers and the
  user chooses. Only the operations a request names exactly are ticked: let your clients name the ones they need.
- **A remembered consent is confirmed** on each login of a client that uses a loopback or private-use scheme redirect:
  the consent page comes back with the operations already allowed, and `prompt=none` answers `consent_required`.
  Clients with an `https` redirect URI are not asked again.

- **A consent ends with the login it was given with**: an authorization code or an approved device code not exchanged
  yet gives `invalid_grant` once the tokens of the user are revoked or the password is changed. The codes stored by an
  earlier version have no consent time: they are refused if the user has a password or a recent revocation, start the
  login again.

See [@webda/oauth](../Modules/oauth/README.md#issuer).

## OAuth server: clients and authorization requests

- **An unknown attribute of a client stops the start**, as any invalid client does. Remove `client_secret`, and any
  `token_endpoint_auth_method` but `none`: the clients were public already, these attributes were ignored. Comments
  (`$comment`, `//`, `description`) are accepted. An invalid `clientMetadata*` parameter stops the start too.
- **`prompt` and `max_age` are applied**. A client that sent `prompt=login`, `select_account` or `max_age` without effect
  now makes the user log in again, and an unknown value answers `invalid_request`. `loginUrl` receives `prompt=login`:
  your login page must log in again a user who is already logged in. A consent page of your own must handle the
  `REAUTHENTICATION_REQUIRED` code (401).
- **The errors of `/authorize` are shown to the user** and not sent to the client when it is registered or described by a
  metadata document, unless it redirects to a loopback address or the user accepted it before (`prompt=none`).
- **`client.verified` is `false` for the metadata document clients** in `OAuth.Consent.Get`: only the clients of the
  configuration are verified. `client.published` tells the documents apart.
- **Redirect schemes**: a registered or metadata document client redirects to `https`, a loopback `http`, a scheme with a
  dot, or one of `clientRedirectSchemes`: `cursor`, `vscode` and `vscode-insiders` by default. Add the scheme of your
  native application there if it has no dot, with the default ones you still need. A client already registered keeps its
  redirect URIs. A metadata document client loses the ones that are not accepted, and keeps its sessions.
- **The device grant is announced** in the metadata of the server only when a client of the configuration has
  `deviceFlow: true`. A registration that asks for it is accepted, and answered with the grants the client has.
- **Metadata documents** are read on port 443: list the others in `clientMetadataPorts`. An address is limited to 20
  unknown clients per 10 minutes (`clientMetadataRateLimit`), an IPv6 /56 to 40 and a /48 to 80: set `trustedProxies`
  behind a reverse proxy.
- **The revocation endpoint** answers `200` to an unknown client, and revokes a token whatever became of its client.
- The redirections to the clients have an `iss` parameter: a client that refuses unknown parameters must accept it.
- A service that extends `OAuthServer` passes the context first to `codeRedirect()`, and uses `countAttempts()` and
  `recordAttempt()` no more.

See [Authorization request](../Modules/oauth/README.md#authorization-request) and
[Clients](../Modules/oauth/README.md#clients).

## OAuth providers: `redirect_uri` is required

The OAuth providers of `@webda/auth` (`Webda/GoogleAuthentication` and the services extending `OAuthService`) built
their default callback url from the `Host` header of the request. It now comes from the configuration only: set
`redirect_uri` to the url registered at the provider. Without it, only the logins on a loopback host (`localhost`,
`127.0.0.1`, `[::1]`) are started; the others get a `503` page telling the user that the server is not configured for
this address and to contact its administrator, and a warning is logged at startup.

```jsonc
"google": { "type": "Webda/GoogleAuthentication", "redirect_uri": "https://api.example.com/auth/google/callback" }
```

## Number of binaries in a collection

A `Binaries` attribute had no limit. It now holds at most 100 binaries, and the upload of one more answers `400`. Raise
`maxBinaries` on the binary service, or declare `@maxItems` on the attribute of a model that needs more, see
[Binary](../Concepts/Services/Binary.md#number-of-binaries-in-a-collection). The binaries already stored are kept.

## Direct uploads to Google Cloud Storage

The GCS Storage attached a new binary as soon as its hash was announced, before any content was uploaded. It now attaches
it when the client calls `complete` after its upload, like the other stores: a client that uploads to the signed URL has
to call `POST /<plural>/{uuid}/<attribute>/complete/{hash}` afterwards, see
[Upload sequence](../Concepts/Services/Binary.md#upload-sequence).

## Addresses named by a registry

`webda container` followed any redirection of a registry. It still follows the redirections to a public host over https,
but refuses a redirection, a token service or an upload location on a loopback, link-local or private address, unless
it is the registry itself. A registry whose blobs or token service live on a private network needs
`allowedRegistryNetworks`, see [Addresses named by a registry](../Modules/oci/README.md#addresses-named-by-a-registry).
The proxy of the process is still used when Node is told to (`NODE_USE_ENV_PROXY=1`): it resolves these hosts itself, and
is then what keeps them off your private network.

## OAuth client metadata behind a proxy

The OAuth server fetches the metadata document of a client by connecting to an address it checked, without the proxy of
the process. Where the server has no direct access to the Internet, list the hosts of the clients you accept in
`clientMetadataHosts`: they are fetched with `fetch`, which uses the proxy.

## Password checks

Passwords are hashed with scrypt instead of bcrypt. The stored bcrypt hashes are still verified and are replaced at the next
login of each user. An earlier version of the application cannot verify a scrypt hash: it would refuse the users who
logged in, registered or changed their password on the new version. For a rolling deployment, or to be able to roll back:

1. deploy with `hashing: { "algorithm": "bcrypt" }` on the email provider: the new version then writes bcrypt hashes only;
2. once no earlier instance runs and you no longer plan to go back, remove the option: the hashes are replaced at the next
   login of each user.

If scrypt hashes were already written, set the option and let the users log in once on the new version before you go
back: their hash is replaced by a bcrypt one. The others need a password recovery on the earlier version.

Code that reads `password.__hash` with `bcrypt` must call
`user.password.verify()`.

`throttle` keeps its options with another meaning: after `failedBeforeDelay` failures an account is not locked for
`lockout`, a delay starting at `delay` (1 s) doubles up to `lockout`. The failures are counted per client address, so set the
`trustedProxies` of the `HttpServer` behind a reverse proxy. For a fixed delay, set `delay` to the value of `lockout`. The `throttle`
of the second factors works the same way. See [Login throttling](../Security/Authentication.md#login-throttling).

- A login or registration sets a `webda-device` cookie, which only recognizes the browser for the throttle. List it with
  your strictly necessary cookies, and set `deviceCookie.sameSite` to `"none"` if your session cookie needs it.
- `Auth.Email.Register` can answer 429: the registrations of one address are counted.
- `Authentication.LoginFailed` is also emitted, with `throttled: true`, for some attempts refused without checking the
  password.
- A login may answer 503 (`PASSWORD_BUSY`) when too many password checks are waiting.
- `User.Password.Change` is throttled: it can answer 429. A model of yours that holds a `Password` without extending `User`
  must declare `_passwordAttempts: number = 0` and `_lastPasswordAttemptAt?: number`.

## Node.js

Webda 4 requires the latest security release of Node.js 24 or 26. See [Node.js support](./NodeJS.md) for the reasons
and what it means for your application.
