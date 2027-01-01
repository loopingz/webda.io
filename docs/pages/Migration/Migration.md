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

## Upgrade in order

From Webda 3 or from a first version of Webda 4. A step that starts with "Only" can be skipped by the other applications. Each
step links to its section, which has the details.

**This is not a rolling update: stop every instance of the earlier version, workers included, before you start the new
one.** The new version reads what the earlier one wrote, but the earlier one does not read the sessions, the encrypted
values, the passwords nor the Kubernetes status of the new one, and the two refuse the cluster messages and the job reports of
each other. An option such as `acceptUnsigned` or `hashing.algorithm` only covers one of these points.

### Before the deployment

The earlier version still serves. Prepare the new one, and start it on a copy of the data.

1. Update [Node.js](#nodejs), run `webdac code`, then build the application and its modules again
   ([exposure of the models](#exposure-of-the-models), [its defaults](#defaults-of-the-exposure)). Declare the package of each
   service in `dependencies`, and compare with `webda config modules`
   ([modules](#modules-of-the-packages-the-application-does-not-declare)).
2. Complete the configuration. The start stops, or a login answers `503`, without:
   - **`baseUrl`** of the [email provider](#address-of-the-emailed-links) when it sends mails, and every other parameter of
     [Services that do not start](#services-that-do-not-start);
   - Only with OAuth: the **`redirect_uri`** of each [provider](#oauth-providers-redirect_uri-is-required), the **`issuer`** of
     the [server](#oauth-server-issuer-device-flow-and-remembered-consent);
   - Only with application tokens of an OIDC issuer: its [**`namespace`** and **`claims`**](#principals-of-the-oidc-applications);
   - Only with client certificates of several CAs: their [**`authorities`**](#client-certificates);
   - Only with a CloudEvents receiver: [who may post](#cloudevents-receiver-and-subscriptions);
   - Only with invitations: [`canInvite()` and the hidden attributes](#invitations) of the model.
3. Behind a proxy or a load balancer, list it in **`trustedProxies`**: the [scheme](#scheme-of-a-request), the
   [check of the origin](#requests-sent-by-another-site) and the limits for each client depend on it. Add the other sites that
   post to the application to `website` or `csrfOrigins`.
4. Map to a store that every instance shares: the `Registry`, `RevokedAccess` ([sessions](#session-cookies-expire-and-can-be-ended))
   and `Webda/LoginAttempts` ([passwords](#password-checks)). Only with fail2ban and `banStorage: "store"`: its
   [two models](#fail2ban-defaults-addresses-and-storage). Only with a relational store: the columns of the
   [`User`](#attributes-of-the-user).
5. Use `healthPath` for the readiness probe only, and `tcpSocket` for the other ones
   ([probes](#services-that-do-not-start)).
6. Review the rules, stored ones included: [`LIKE`](#like-matches-the-whole-value) and the
   [absent values](#absent-values-in-the-queries) in the permission queries, the
   [names of the GraphQL operations](#graphql-checks-the-registered-operation), the
   [exclusions](#exclusions-of-the-operations-lists). Only with `@webda/iam`: the
   [conditions](#iam-conditions-that-cannot-be-evaluated), and the [principals](#principals-of-the-oidc-applications).
7. Look for the objects of a [model that the `models` of a store misspells](#unknown-model-in-the-models-of-a-store).
8. Only with a YAML configuration: check the [aliases, the merges](#yaml-configuration-files) and the
   [encrypted values](#encrypted-values-of-a-yaml-configuration). In JSON too, encrypt the values of the `local` and `password`
   encrypters again with `webda config encrypt --upgrade`, in the configuration of the new version.
9. Package the application, and read the warnings on the [key files](#key-files-are-not-packaged) and the folders left out.
   Only with precompiled [mail templates](#mail-templates): build them again.
10. Give the rights that the platform needs. Only on Google Cloud Storage: [`storage.objects.update`](#permissions-of-the-google-cloud-storage-service).
    Only with a `KubeRunner`: [the Secrets and the Jobs](#key-of-the-kubernetes-jobs). Only with generated manifests:
    [the user 1000](#generated-manifests). Only on Lambda: the [payload format 1.0](#origin-and-size-of-a-serverless-request) and
    [`allowedLaunchServices`](#launch-events-of-a-lambda-function).
11. Prepare the clients: [gRPC ones](#grpc-fields-that-are-not-set) generated again, direct uploads that call
    [`complete`](#direct-uploads-to-google-cloud-storage), pages that link an account with
    [`link=1`](#linking-an-identity-and-google-addresses), senders of [workflow signals](#workflows) that name their target.
12. Start the new version on the copy: read its warnings, log in, then call the public routes and the scripts
    ([command line](#command-line)).

### During the deployment

1. Stop the traffic and what fills the queues, and let the running [jobs](#messages-of-the-job-queue) end.
2. **Stop every instance of the earlier version**: servers, workers, crons, operators.
3. Back up the `keys` entry of the `Registry`, or the `keysFile`, together with the data
   ([keys](#tokens-hmacs-and-encrypted-values-of-the-cryptoservice)).
4. Move the objects of the misspelled models, found before. Only with `@webda/iam`: correct the stored policies with
   `webda iam repair-policies`, and rename the stored attachments. Only with a `KubernetesStore`: apply the
   [new definitions](#fields-only-the-application-writes).
5. Start the new version and its workers together. Set for this first start, if they apply:
   - `hashing: { "algorithm": "bcrypt" }`, to be able to [go back](#password-checks);
   - Only with a `KubernetesStore`: `serverFieldsFromSpec: true`;
   - Only with encrypted values in YAML: the [former text](#encrypted-values-of-a-yaml-configuration) of the keys that still
     protect data.
6. Only from Webda 3: run `webda migrate`, then `webda auth migrate`, before the first login
   ([stores](./Stores-v3-to-v4.md#before-the-first-webda-4-login)).
7. Read the warnings and the health check, log in, then open the traffic.

**Decide before you open the traffic whether you go back.** After that, the earlier version reads neither the sessions nor
the encrypted values written since, see [Upgrade and rollback](../Concepts/Services/CryptoService.md#upgrade-and-rollback).

### After the deployment

- Users whose session cookie is older than 7 days [log in again](#session-cookies-expire-and-can-be-ended).
- Once you will not go back: remove `hashing.algorithm`, run `webda crypto reencrypt`, then set
  `legacyEncryption: false` and `legacyTokens: false` (both default to `true`). Schedule `webda crypto reencrypt` once per
  [rotation period](#keys-of-the-cryptoservice-rotate-and-end).
- End the access of the [users deleted before](#deleted-users), and ask the users to verify the
  [addresses never verified](#existing-unverified-accounts).
- Update the dashboards and the alerts: [metrics](#prometheus-metrics), [logs](#logs).
- Only with workflows: send again the [signals](#workflows) that the log names, and save the stored workflows with crons.
- Only with invitations of Webda 3: [send them again](#invitations).
- Only with composite keys that hold their separator: update [what stores the former string](#composite-primary-keys).
- Only with a `KubernetesStore`: remove `serverFieldsFromSpec` when nothing is left to copy, and the
  [former rights](#rights-of-the-service-account).
- Only with encrypted values in YAML: move the data to a new key, and remove the former text.

## Security defaults to check in Webda 4.0

Several security settings keep, by default, the value that lets an application upgraded from Webda 3 start: the
hardened value is the one to set once the migration is over. Go through this list after the upgrade, and for a new
application before its first deployment:

| Area | Setting | Default in v4 | What to set for production |
| --- | --- | --- | --- |
| **Crypto** | `CryptoService.legacyTokens` | `true` | Set `false` once the tokens and HMACs issued by the earlier version are not needed any more: they are refused at once. An application that starts on Webda 4 sets it from its first start. |
| **Crypto** | `CryptoService.legacyEncryption` | `true` | Set `false` once no instance of the earlier version runs and `webda crypto reencrypt` completed. An application that starts on Webda 4 sets it from its first start. |
| **Auth** | `Authentication.compatibility.v3` | `{ "v3": true }` | Set `{ "v3": false }` once the report of `webda auth migrate` is clean, see [the migration of the authentication data](./Authentication-v3-to-v4.md). An application that starts on Webda 4 sets it from its first start. |
| **HTTP Server** | `HttpServer.maxConnections` | `1000` | Caps concurrent connections per process; set `0` to disable the cap. See [HttpServer](../Security/HttpServer.md). |
| **Containers** | `ContainerDeployer.user` | not set: the user of the base image, `root` for the default `node:26-slim` | Set `"1000:1000"` (the `node` user of the Node.js images) to run the image as a user that is not `root`. |
| **Cloud Storage** | `S3Binary` / `Storage` `allowedEndpoints` | The `endpoint` of the service only | An endpoint a content URL selects with `?endpoint=` must be listed in `allowedEndpoints`, to prevent SSRF/credential leakage. |
| **OIDC** | `OIDCVerifier` `jwks_uri` | `https://`, or `http://` for a loopback host | Nothing to set. An `http://` `jwks_uri` is accepted for `localhost`, `127.0.0.1` and `[::1]`, whatever the scheme of the issuer, and refused for any other host. |
| **HTTP Server** | `HttpServer.trustedProxies` | `[]` | List the proxies in front of the application: a request with `X-Forwarded-*` headers from another address is answered `400`, it is not served with the headers ignored. |
| **Passwords** | `Password` max byte length | `1024` bytes (`72` to set one with bcrypt) | Rejects oversized passwords before KDF execution to prevent CPU/memory DoS. |

The model that holds the keys of the `CryptoService` is `Webda/RegistryEntry`: map it to a store that every instance
reaches.

The `@webda/*` packages are published under the `LGPL-3.0-only` licence.

See the [Production Hardening Checklist](../Security/ProductionHardening.md) for the security settings and
[Running in production](../Deployments/Production.md) for the operational ones.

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

## Defaults of the exposure

Rebuild the modules (`webdac build`), then check the warnings of the start. Except for the namespace, these rules only
remove access:

- **`models: ["!MyApp/Leaflet"]` now excludes the model.** A list with exclusions only was ignored when the application
  started, and the model was served.
- **An exclusion of a `DomainService` holds for every other one**, `GraphQLService` included, unless they list the model by
  name: listing it serves it on every transport. An exclusion of a `GraphQLService` still holds for its own schema only,
  so `["*", "!MyApp/Leaflet"]` there keeps the model on REST. See
  [The `models` parameter](../Concepts/Models/Models.md#the-models-parameter).
- **An instance `canAct` below a static one is now asked**, and both must allow the action: it was ignored. When the
  subclass should open what its parent closes, write its rule as `static canAct(context, action, object)`. The same holds
  for a rule written as a property (`canAct = async () => ...`), which was ignored: it is now asked with
  every static one, above it, below it or in the same class. Before you turn it into a method, move its rule into the static
  form when that one is below or in the same class: the method would not be asked. See
  [Instance and static together](../Modules/models/Permissions.md#instance-and-static-together).
- **The base classes of the framework are not served** by an application without `webda.namespace`: `Model`,
  `UuidModel`, `CoreModel`, `AbstractOwnerModel`, `OwnerModel`, `RoleModel`, `RegistryEntry`, `SessionModel` and
  `AuditEntry`. List the ones you need by name in `models`.
- **An application without `webda.namespace` whose package has a scope** (`@acme/app`) now runs with the namespace of its
  build (`Acme`) and serves its models. It looked for them under `Webda` and served none: **check their `canAct`**, and
  prefer an explicit `webda.namespace`. It also stops serving the models of the framework it found there instead
  (`/users`, `SimpleUser`, `ApiKey`...): list the ones you need by name in `models` (`["*", "User"]`, `User` being
  `Webda/User` when the application has none). The enrolment of a second factor needs the model of the users. When GraphQL
  logs that it cannot expose `me`, set its `userModel` to a model it serves.
- **A name in `models` that matches no model logs a warning at the start**, for an exclusion too: it excludes nothing. A
  model of the framework that such a list already names is now served by an application with its own namespace: check the
  list before the upgrade.
- **An abstract class has no `create` operation** (`404`), on any transport, once its module is rebuilt: the build records
  that it is abstract.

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
- `InvitationService` refuses to start when its `attribute`, or its `mapAttribute` on the user, can be set by a client,
  and when its pending invitations can be read by one: see [Invitations](#invitations).

## Hooks of the models

Webda 3 called methods of a model when it was read, checked or written. Webda 4 never calls them: a model that still
declares one compiles, and an attribute it hid, a write it refused or a value it filled no longer is. The build and the
start of the application now warn about each one, a method or an attribute that is a function
(`validate = async () => {}`), with the model and what replaces it. Replace the ones that protect something before you
deploy:

| Webda 3                             | Webda 4                                                                                                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `attributePermission(..., "WRITE")` | static [`getProtectedAttributes(context)`](../Modules/models/Permissions.md#per-caller-field-rules): it knows the caller, not the object                           |
| `attributePermission(..., "READ")`  | [`toDTO()`](../Modules/models/Permissions.md#exposing-fields-conditionally--dto-pattern), or `@serverOnly` for an attribute that no client reads                   |
| `validate()`                        | the schema, `canAct()`, or a listener of `Create`, `Update` and `Patch`: the write is refused when it throws                                                       |
| `checkAct()`                        | `canAct()`: it answers `true`, or why the action is refused, instead of throwing                                                                                   |
| `_onSave()`, `_onSaved()`           | listeners of `Create` and `Created`; `prepareCreate(context)` when a client creates the object                                                                     |
| `_onUpdate()`, `_onUpdated()`       | listeners of `Update` and `Patch`, of `Updated` and `Patched`                                                                                                      |
| `_onDelete()`, `_onDeleted()`       | listeners of `Delete` and `Deleted`                                                                                                                                |
| `_onGet()`                          | nothing is called when an object is read; `toDTO()` for what a client reads, [`toDTOAsync()`](../Concepts/Models/Models.md#todtoasync) when it reads other objects |
| `toStoredJSON()`                    | `@serverOnly` for what clients must not read, or a serializer for another stored form                                                                              |

The listeners are the ones of the repository: `useRepository(Note).on("Create", async ({ object }) => { ... })`, see
[Events](../Modules/core/Events.md#repository-events). A listener on a model does not receive the events of a subclass
that has its own repository.

Two methods that remain do less: `load(data)` assigns every attribute, those starting with `_` included, and
`toJSON()` returns every attribute. Neither applies a permission: do not give them the input of a client, nor send
their result to one.

`AsyncAction.checkAct()`, which refuses a report that does not come from the job, is named `requireAct()`: change the code
that calls it, and write a rule of your own in `canAct()`.

An operation (`@Action`, `@Operation`) named like a former hook is called and not reported. Rename another method of
yours that has one of these names, such as a `validate()` that your code calls itself, to remove the warning.

## `Webda/Mapper`

Webda 3 configured one `Webda/Mapper` service per denormalized list (`source`, `attribute`, `target`,
`targetAttribute`, `fields`, `cascade`). The list is now declared by the type of the attribute, and one `Mapper`
service, declared by the Core, keeps every list:

```jsonc
// Webda 3: remove these services from the configuration
"CommentsMapper": {
  "type": "Webda/Mapper",
  "source": "Comments",
  "attribute": "post",
  "target": "Posts",
  "targetAttribute": "_comments",
  "fields": ["title", "_creator"],
  "cascade": true
}
```

```typescript fragment
export class Post extends UuidModel {
  /** @CascadeDelete */
  _comments!: ModelsMapped<Comment, "post", "title" | "_creator">;
}
```

- `fields` are the third type argument, and `cascade: true` is `@CascadeDelete` on the attribute.
- A `Webda/Mapper` service left in the configuration replaces the one of the Core; its former parameters are unknown
  and logged. Two of them write each list twice: keep none.
- The stored lists have the same form (`uuid` and the copied attributes) and are kept. Run `webda mapper recompute`
  once after the deployment: it adds the empty list of the owners without mapped objects, which clients read as an
  array, and corrects what was written while no service kept the lists.
- A relational store reads the list from the mapped model and stores nothing.

See [ModelsMapped](../Modules/models/Relationships.md#modelsmapped--copies-of-the-models-that-link-back).

## `ref.get()` on a missing object

Webda 3 returned `undefined` from `Model.ref(key).get()` and `link.get()` when the object did not exist. Webda 4
throws a `ModelNotFoundError`, answered as a `404`. Code like this compiles, and its check is never reached:

```typescript fragment
const project = await Project.ref(uuid).get();
if (!project) {
  // Webda 3 only
}
```

Where a missing object is an expected case (create on first use, optional parent), call `getOrNull()`: it returns
`null` instead of throwing. Where the object must exist, drop the check: the `404` is already the answer. See
[Missing keys](../Concepts/Stores/Repositories.md#missing-keys).

## Models are read read-only

`Model.ref(key).get()`, `getOrNull()`, `query()`, `iterate()` and the links return a `ReadOnly<Model>`: its attributes
cannot be assigned and it has no `save()`. Code that reads, assigns and saves does not compile anymore, and its
`save()` throws when a cast or an `any` hides it:

```typescript fragment
const task = await Task.ref(uuid).get();
task.done = true; // Cannot assign to 'done' because it is a read-only property
await task.save(); // Error: Task was read with get(): it is read-only
```

Read the model with `getForUpdate()`, or call `forUpdate()` on the one you have. The
[`forUpdate`](../Modules/compiler/CodeGen.md#forupdate) module of `webdac code` does it where a variable is read with
`ref(key).get()` and saved in the same function. Settle the other cases by hand: a result of `query()` or `iterate()`
(`object.forUpdate()`), a model kept in a property, a model saved by another function, a function whose parameter or
return type is the model (`ReadOnly<Task>` where it only reads).

What changes with it:

- **`save()` writes what changed.** The `save()` of an editable model sends one patch with the paths that changed, and
  nothing when nothing changed: a `Patch` event where there was an `Update`, no event at all for an unchanged object.
  It does not create again a record deleted meanwhile: it throws. A new object (`new Model()`, `Model.create()`) is
  still written whole. To write every attribute of a model that was read, as the generated `PUT` does, call
  `saveWhole(object)`. A model that writes its own `toJSON()` is not concerned: its `save()` still writes the whole
  object through it.
- **A `save()` no longer writes what did not change.** What `load()` made of the other attributes when the object was
  read (a default for a missing attribute, a normalized value, a date that was not one) stays as it is stored until
  the attribute is assigned. An attribute that a `Patch` listener took out of an earlier `patch()` is on the object
  and is not written by the next `save()`. A model whose `load()` gives `undefined` to an attribute missing from its
  input loses it in the memory store at each save, as it did at each `patch()`.
- **A listener of `Patch` gets the changes of a save**, where a listener of `Update` got the object: deleting an
  attribute of `event.object` takes it out of what is written, also when an accessor of the model holds it. Its keys
  can be paths (`"meta.views"`): `applyPatch(stored, event.object)` gives the object as the patch leaves it.
- **An attribute deleted or set to `undefined`, then saved, is removed from the record.** It was left as stored.
- **`#private` members do not work through the editable model**, which is another object: a method or an action that
  uses one throws an error that says so, and `webdac build` warns (`WQL9008`). Declare them `private`.
- **`undefined` in a patch removes the key.** `patch({ note: undefined })` removed the attribute in the memory and file
  stores and was ignored by the others: every store removes it now. Leave the key out of the patch to keep the value.
- **A patch replaces an attribute.** Firestore merged an object given in a patch with the stored one: it replaces it,
  as the other stores do. Name a path (`patch({ "address.city": "Paris" })`) to write inside an object.
- **A dot in the key of a patch is a path.** `patch({ "a.b": 1 })` writes `b` inside `a` in every store.
- **Actions get the editable model.** `this.save()` in an `@Operation` or `@Action` writes what the action changed.
- **Behaviors do not save their model whole.** `Password`, `MFA` and the other behaviors of the framework record their
  change on the editable form of their model. A Behavior of yours that calls `this.parent.instance.save()` on a model
  that was read throws: patch its own attribute, or work on `forUpdate(this.parent.instance)`.
- **The generated `PATCH` refuses a key with a dot** (`400`): its input is validated as attributes of the model.
- **`RegistryEntry.get(key)`** returns a read-only entry: `RegistryEntry.put(key, data)` or `forUpdate()` to write it.
- **`track()`, `DirtyState` and `WEBDA_DIRTY` are gone** from `@webda/utils` and `@webda/models`: `getForUpdate()`
  replaces them. `changesOf(model)` gives the patch that the next save would send.
- **A `refresh()`** forgets what was changed and not saved, an attribute that the store does not hold excepted. A
  nested object read before it can no longer be changed: read it again from the model.
- **A path below `null`, a text, a number or a list** replaces it by an object in every store; SQLite wrote nothing.

See [Reading and saving](../Modules/models/Lifecycle.md#reading-and-saving).

## Links read together

The `get()` of the links and references (`Model.ref(key)`) to one model that are asked in the same tick is now one
`getMany` of its repository instead of one `get` each, see
[Reading several keys](../Concepts/Stores/Repositories.md#reading-several-keys). The results and the errors are the
same. What can differ:

- A read starts once the pending promises are settled, not inside the call to `get()`.
- A test that counts or replaces `repository.get` sees `repository.getMany` for the reads asked together. A read
  alone is still a `get`.
- `"groupReads": false` in the parameters of a store keeps one read per link.

`getMany` is now a member of every repository:

- A repository that does not extend `AbstractRepository` has to implement `getMany(keys)`: the objects in the order of
  the keys, `undefined` for a missing one, two objects for a key given twice.
- `getMany` of the SQL and MongoDB stores answered the record of another model stored under an asked key. It is now
  `undefined`, as `get()` throws.
- A store package calling the protected `getByGroups(keys, load)` passes what builds an object from a record:
  `getByGroups(keys, load, build, { identify, size, copy })`, where `load` answers the records.

`OneToMany<T, Owner, "attribute">` over a list of links (`ManyToMany`, `ModelLinksSimpleArray`) queries
`attribute CONTAINS '<key>'`. It queried `attribute = '<key>'`, which matched nothing, or was refused by a relational
store.

`ModelsMapped` is exported by `@webda/models`: remove the declaration an application wrote for it.

## Records of another model

Every operation of a repository is confined to the records of its model and of its subclasses. When several models
share a table, a collection or a memory store, `Task.ref(key)` on the key of an `Invoice` answers as for a missing
object: Webda 3 loaded it as a `Task`. `create` still fails with `Already exists`, since the key is taken. Use a common
parent model to reach both.

- The `__type` of a record comes from its class. A `__type` in the data given to `create`, `update` or `patch` is
  dropped.
- A record that tells no model (no type, or the Webda 3 `CoreModel`) stays reachable by its key from every model of its
  table. Queries list it for the first model of the store only. No write gives it a type.
- `webda migrate` no longer gives the first model of the store to these records when several models share the table. It
  reports them, and `--untyped-model <model>` with `--confirm-untyped` types the ones it recognizes, see
  [Stores](./Stores-v3-to-v4.md#rows-whose-model-is-not-known).
- An operation on the key of a record whose stored type no model resolves, such as the one of a removed class, fails with
  an `UnknownStoredTypeError` (code `UNKNOWN_STORED_TYPE`, status 500): `get`, `exists` and `create` included. Declare the
  `@WebdaAlias` it names on the model that replaces the class. The HTTP answer does not hold this code, and the generated
  operations answer a `404`: the type is in the log.
- To tell these cases apart, an operation that finds nothing reads the type stored under the key: one more read, two for
  a framework model, whose second key is read too.
- `removeAttribute`, `incrementAttributes`, `compareAndSet` and the writes of a collection refuse the `__type` attribute.
- A creation of a framework record looks at its other key once written, and so does the one of a composite key with two
  forms: the same record created twice at the same time is stored once, the other creation fails with `Already exists`.
- A subclass does not reach the records typed as its parent. The exception is a model used in place of a framework
  one: the model named by a parameter such as `identModel` or `userModel`, or `MyApp/User` extending `Webda/User`. It
  reaches the records of the model it replaces, so existing accounts keep working. For your own models, list the
  subclass first in the `models` of its store.
- `incrementAttributes` and `incrementAttribute` check their condition in every store, and fail with an
  `UpdateConditionFailError` when it does not hold; the SQL and Firestore stores ignored it.
- An `undefined` or `null` expected value means that the attribute is absent, in every write. A condition on a
  collection item needs the index of an existing item: an append with a condition is refused.
- `FireStore` keeps an item appended twice twice, as the other stores do.

The records of the framework models (registry, idents, sessions, tokens) keep their keys. When an application record
already has the key of a framework record, the framework record is written under a second key, starting with `$Webda.`
and naming its model. No model can create a key with this prefix. A record of another model found under a second key,
created before the prefix was reserved, is replaced, and the store logs a warning. An earlier Webda 4 version does not
find by key the records written under a second key; every other record is where it expects it. What else limits a return is
in [Upgrade in order](#upgrade-in-order).

## Primary keys the stores refuse

A repository now refuses to create an object under a primary key that is empty, a number that is not finite, longer
than 512 bytes, or holding a control character (a line feed, a tab, a NUL...) or malformed Unicode, with an
`InvalidKeyError` answered as a `400`. The objects already stored under such a key stay readable, updatable and
deletable. An array or an object given as a key is refused by every operation. See
[Accepted keys](../Concepts/Stores/Repositories.md#accepted-keys).

## Persistence file of the `MemoryStore`

The file a `MemoryStore` persists to (the default `Registry` writes `.registry`) keeps its format, with an end line
that tells a complete file from a cut one, an authentication code when it is encrypted, and mode `0600`. Going back to
an earlier version loses no line of the file: it reads it. Only a key holding a tab or a line feed, which that version could
not store, is not found under its name; it is still there when you upgrade again.

An application no longer starts with an empty store when its file cannot be read (cut, changed outside the store, wrong
or missing key): the start fails with `PERSISTENCE_UNREADABLE`, or `PERSISTENCE_KEY_MISSING`, and nothing writes the
file, the stop included. Remove the file to start empty. When lines of the file are
not entries (the fragments of a key holding a line feed), the store starts without them, keeps a copy of the file beside
it (`<path>.<hash>.bak`) and says so in a `WARN`. See [Stores](../Modules/core/Stores.md).

It also happens when you add a key to a file that is not encrypted, or start with the `.registry` file of another machine: its
default key is the id of the machine. A file in clear that holds no record, as `webda package` left, is accepted with a key.

`persistence.key` accepts a `SecretString`, and `webda config encrypt --check` reports a key that is not encrypted. `persist()`
on a store that did not start throws `PERSISTENCE_NOT_LOADED`.

## Queries from the code are not filtered

In Webda 3, a query with a context (`store.query(query, context)`, `Model.query(query, true, context)`) only returned
what the caller could read: the store added the `getPermissionQuery(context)` of the model, then dropped the objects
refused by `canAct(context, "get")`. The filter was added even without a context.

In Webda 4, `Model.query()`, `Model.iterate()` and the methods of a repository or a relation return **every** matching
object. The second argument is no longer a context: with a query string, it is the values of the `?` and `:name`
placeholders; with a JSON filter, which `Model.query()` and `Model.iterate()` accept too, it is the find options
(`orderBy`, and `limit` for a query...). Removing the context to make the code compile removes the permission check with
it. The generated operations (REST, GraphQL...) still filter.

When the result goes to a caller, use `queryModelWithPermissions()`:

```typescript fragment
import { queryModelWithPermissions, useContext } from "@webda/core";
import { bind } from "@webda/ql";

const { results } = await queryModelWithPermissions(Task, bind("project = ?", [project]), useContext());
```

It runs the query as a client would, which differs from Webda 3:

- it takes a query string without placeholder values: `bind()` them first;
- its `LIMIT` is lowered to 1000: read the next pages with the `continuationToken`;
- a query reading an attribute that the model does not return is a `400`
  ([rule](../Concepts/Models/Models.md#what-a-client-query-can-read));
- the string literals are [sanitized like the client input](../Modules/models/Defining-Models.md#queries): a text the
  server stored itself without sanitizing it may not be found;
- `canAct` is checked on every object, even when the permission query returns `partial: false`, and a model without
  `canAct` returns nothing;
- the number of objects checked depends on the `LIMIT`: when most of them are refused, a page can be empty although
  the caller can read other objects;
- the context is required. For a query of the application itself, without a caller, use `Model.query()`.

See [Query filtering](../Modules/models/Permissions.md#query-filtering).

## Unknown model in the `models` of a store

The application does not start when an entry of the `models` of a store names no model: a removed model, a wrong namespace, or a pattern such as `MyApp/*`, which stores have
never supported. So does the model of a module that is not loaded: applications with different modules that share one
configuration need their own `models`, in a deployment for example. The entry was ignored, and the objects were written in the default store. The error names the store and
the entries: write the identifier of each model.

Before you correct an entry in production, look for the objects already written in the default store: once the entry
is right, the application reads the configured store only. Move them there first.

The older `model` and `additionalModels` are not read at all, see
[Settings without effect](#settings-without-effect).

## Settings without effect

These settings of Webda 3 are not read anymore. One warning at the start lists the ones of the configuration, with the
service and what replaces them; the application starts:

| Setting                                                   | Replacement                                                                                   |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `model`, `additionalModels` and `defaultModel` of a store | `models`, the list of the identifiers of the models                                           |
| `modelAliases` of a store                                 | the `@WebdaAlias` tag of the model for its former identifiers                                 |
| `forceModel` of a store                                   | `strict` to refuse the other models, or the `@WebdaAlias` tag                                 |
| `imports`                                                 | `$import`                                                                                     |
| `parameters.defaultStore`, `application.defaultStore`     | `models` of that store, or name it `Registry`: this one stores the models that no store lists |
| `parameters.configurationService`                         | `application.configurationService`                                                            |

A store without `models` serves no model: its objects are read from the default store and written there. Correct the
configuration before the first start in production.

When two stores have the same model in their `models`, a warning names the one that serves it. It was the first one in
Webda 3, it is the last one now: keep the model in one store only.

## Parameters of the services

One way declares the parameters of a service: an exported class extending `ServiceParameters`, given to `Service` as its
type argument, with its defaults in `@default` tags. See [Parameters](../Concepts/Services/Services.md#parameters).

| Before                                                 | Now                                                                              |
| ------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `class MyParameters extends Service.Parameters`        | `class MyParameters extends ServiceParameters`: `Service.Parameters` is removed  |
| `static Parameters = MyParameters;` on a service       | remove it, nothing read it: `class MyService extends Service<MyParameters>`      |
| `this.port ??= 587;` in the `load()` of the parameters | `@default 587` on `port`; the `webda/prefer-default-tag` ESLint rule reports it  |
| `port: number = 587;`                                  | `@default 587` on `port`: the default is then in the schema of the configuration |

`static Parameters` stays the declaration of the parameters of a model or of a behavior.

The start now warns about a key of a service that is not one of its parameters, a typo most often:
`Service Mailer (Webda/Mailer) ignores 'prot': not a parameter of this service`. The key was already ignored. The global
`parameters` are not checked, as they are given to every service.

The start also warns about a value that the schema of the service refuses, for example
`Service Mailer (Webda/Mailer) has parameters that its schema refuses: 'port' must be number`. The service starts with
the value as before: fix the configuration, or the type of the parameter when the value is the right one.

The services of the framework declare their literal defaults with `@default` only. A parameter set to `null` in the
configuration keeps `null`: remove the key to get the default.

The defaults come from the schema that `webdac build` writes in `webda.module.json`. A test that builds parameters itself
(`new MyParameters().load({})`) gets them once its application is loaded (`WebdaApplicationTest`), or after
`useSchemaDefaults()` (from `@webda/core/lib/test`) when it has no application. The parameters class shared by several
services (an abstract one) has no schema, so no default: build the class of a service.

## Services that are not an object

A service whose value is `false` or `null`, or a YAML key without value, stops the start: the error names the service and
the file. A deployment cannot remove a service this way: declare the service in the deployments that need it.

## `ignoreBeans`

`ignoreBeans` was read without effect: every bean started. The beans it names do not start anymore, `true` stops all of
them, and the start logs their names. The list takes the names with their namespace or without; the start fails when the
value is neither a boolean nor a list of names. Before you upgrade, check that it does not name a bean the application
needs, such as one that filters the requests. A bean that is also declared in `services` still runs.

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

## Deltas and snapshots of the offline sync

- `patch()` of `@webda/versioning` refuses a delta that `diff()` cannot have produced (`BAD_FORMAT`), and a change outside
  the document (`STRATEGY_MISMATCH`). It ignored some of them. `patch()` and `reverse()` accept every delta `diff()`
  produced, so a stored history is not affected.
- `diff()`, `patch()`, `reverse()` and `merge3()` have [limits](../Modules/versioning/README.md#limits) on the size and the
  depth of what they are given. Past the limit on the work, a diff or a merge is coarser. `patch()` and `reverse()` limit
  the size only when they are given `limits` or a `budget`: give one for a delta sent by a client.
- `reverse()` gives back the texts of several lines inside an array item that was replaced. Its delta can have a new
  property, `textsFirst`: a former version of `patch()` ignores it, so upgrade what applies reversed deltas too.
- `Sync.Push` rejects a delta that does not apply with the code `INVALID`. It was `INTERNAL`.
- The `continuationToken` of `Sync.Snapshot` is sealed. A client in the middle of a snapshot during the upgrade gets a
  `400` and starts its snapshot again.

## Pages and limits of the queries

- A query without `LIMIT` returns at most 1000 objects on the memory and file stores too, with a `continuationToken`
  for the rest. Code that expects every object uses `Model.iterate()`, or `collect(Model.iterate(…))` for an array.
- The results of the SQL stores, MongoDB and the memory store are sorted by primary key after the `ORDER BY` of the
  query, or by it alone on the SQL stores and MongoDB: a page no longer misses objects with the same sort value. A test
  comparing the exact SQL, or relying on the insertion order, has to be updated.
- The `continuationToken` of a query without `ORDER BY` is no longer a number: do not compute one, send back the one of
  the page before. A former token still works.
- On Firestore this holds with an `ORDER BY` too, when Firestore applies it: the token holds the sort values and the key
  of the last document read, and a page starts after them instead of skipping a number of documents. A token issued
  before the upgrade (`40`, `t40`, `n3`, `v1`) is still read as a number of documents. A subclass of
  `FireStoreRepository` overriding `readDocuments` or `lastWithoutValue` receives where the page starts
  (`{ offset, after }`) instead of an offset, and returns the values of the last document read instead of a count.
- A client query reads a bounded number of items ([limits](../Modules/core/Stores.md#work-done-for-a-client-query)). A
  client must follow `continuationToken` even when a page is empty, and stop only when there is none.
- `400` is returned to a client whose query cannot end within the limits (`ORDER BY` on a large memory store, a slow
  statement on PostgreSQL or MongoDB): add an index, or raise them with `setScanLimits()`.
- The SQL stores send the strings of a query as parameters. A subclass of `SQLRepository` passes the list of parameters
  to `filterSQL`, `getFilterCondition`, `getStatementCondition`, `buildCountSQL` and `buildAggregationSQL`, and a
  dialect writes the value of a query with `sqlValue()` instead of `sqlString()`.
- `DynamoRepository.find()` sends one request: follow its `continuationToken`.

## `LIKE` matches the whole value

`LIKE` evaluated in the process (MemoryStore, FileStore, the filters DynamoDB and Firestore evaluate after their
query, permission queries, GraphQL filters) and on MongoDB matched a value that **contained** the pattern. It now
matches the whole value, as the SQL stores always did: `name LIKE 'adm'` no longer matches `admin`.

- Write `name LIKE '%adm%'` for "contains", `name LIKE 'adm%'` for "starts with".
- `\\` in a pattern is now a literal backslash, next to `\%` and `\_`; a lone backslash before another character is
  still itself. PostgreSQL read `\x` as `x`: it now follows the same rule.
- `ComparisonExpression.likeToRegex()` is removed: use `WebdaQL.likeMatch(value, pattern)`, or
  `WebdaQL.parseLikePattern(pattern)` to translate a pattern. The limit of 16 wildcards is gone, the limit of 512
  characters is checked when the query is parsed.
- MongoDB receives `{ $regex, $options: "s" }` built by `likeToMongoRegex()` of `@webda/mongodb` instead of a `RegExp`.

## Lists in the comparisons

`CONTAINS` reads the items of a list. Every other operator compares the value itself, and a list is not a text: the
stores disagreed on it (the queries evaluated in the process read `["a"] = 'a'` as true and compared a list as the
text of its items, MongoDB matched an item with `!=` and `LIKE`). Now, in every store:

- `tags = 'a'`, `tags IN ['a', 'b']`, `tags LIKE '%a%'` and `tags < 'b'` never match an object whose `tags` is a list:
  write `tags CONTAINS 'a'`.
- `tags != 'a'` matches every object whose `tags` is a list, whatever its items.

## Errors of the stores

Every store now throws the same errors, where some threw the one of their driver or another class:

| Case                                                                          | Error                              | Before                                                                                        |
| ----------------------------------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------- |
| `patch`, `update`, an attribute or collection write of a missing object       | `StoreNotFoundError` (`404`)       | `UpdateConditionFailError` on MongoDB, SQL and Kubernetes, the error of the API on Kubernetes |
| a write or a `delete` whose condition does not hold, also on a missing object | `UpdateConditionFailError` (`412`) | `StoreNotFoundError` on Firestore for a missing object, a plain `Error` in the `MemoryStore`  |
| `create` under a key that is taken                                            | `AlreadyExistsError` (`409`)       | a plain `Error` with the same message, `Already exists: <key>`                                |
| an increment of what is not a number                                          | `NotANumberError` (`409`)          | the error of the driver on DynamoDB and MongoDB, a `400` on the relational SQL stores         |

- `StoreNotFoundError` and `UpdateConditionFailError` are now defined in `@webda/models` and still exported by
  `@webda/core`. `StoreNotFoundError` is a `ModelNotFoundError`, so `WebdaError.isNotFound()` is true for it; neither
  is a `WebdaError.CodeError` anymore. Their `code` is unchanged (`STORE_NOTFOUND`, `STORE_UPDATE_CONDITION_FAILED`),
  and an operation that lets one out now answers `404` or `412` instead of `500`.
- The message of a refused condition is `UpdateCondition not met on <key>.<field> === <value>` in every store: test
  the class, not the message.
- An increment counts a stored `null` as `0` in every store; DynamoDB, MongoDB and Cosmos DB refused it.
- `upsert()` no longer fails when another writer creates or deletes the object meanwhile: it tries the other write.
- Cosmos DB sends a write again when the document changed since it was read, instead of failing with
  `UpdateConditionFailError`. Its continuation tokens changed: a token issued before the upgrade is refused with
  `InvalidPageTokenError`, start the query again.

## Size of a query

A query longer than 65,536 characters, nesting parentheses deeper than 64 levels or holding more than 1,024 terms
(comparisons and values of `IN` lists) is refused with a `SyntaxError`. Code that builds a larger query, for instance an
`IN` list of several thousand keys, should send it in batches, or raise the limits at startup with
`WebdaQL.setQueryLimits({ maxTerms: 5000 })`.

A filter the process evaluates by itself (MemoryStore, FileStore, the part of a filter DynamoDB and Firestore cannot
run, `LIKE` on SQLite, offline scopes, GraphQL filters) may take 50 million steps for one client request, or for one
query of the application: about 25 MB of text searched by a `LIKE`. Past it the query fails with a
`WebdaQL.QueryCostError` (400 for a client). Add a selective condition before the `LIKE` (terms are evaluated from left
to right), or raise `maxSteps`. SQLite databases opened outside of `@webda/sqlite` do not have the `webda_like()`
function the generated SQL uses.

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

## Critical attributes

The password hash, the recovery codes, the keyring of a user, the ciphertext of an encrypted field and the secret of a
job are [critical attributes](../Concepts/Models/Models.md#critical-attributes) (`@critical`): they do not follow their
object anymore. They were `@serverOnly`: out of the APIs, and part of every other copy of the object.

| Class            | Attributes                             |
| ---------------- | -------------------------------------- |
| `Password`       | `__hash`                               |
| `MFA`            | `__recoveryCodes`                      |
| `UserKeys`       | `__keyring`, `__escrows`, `__archives` |
| `EncryptedField` | `__ciphertext`                         |
| `AsyncAction`    | `__secretKey`                          |

What changes:

- `JSON.stringify(user)`, `user.toJSON()`, `{ ...user.password }`, `Object.keys()` and `Object.assign()` do not have
  these attributes. Code that exported or copied users this way loses them **without an error**: an export of the
  accounts made from the JSON form has no password. Read the attribute by name, or serialize inside
  `withStoredForm(() => JSON.stringify(user))` of `@webda/core` when the stored form is what you want;
- **a store of your own that serializes by itself must use `withStoredForm`**, or it stores the accounts without their
  password: see [Stored form](../Concepts/Stores/Repositories.md#stored-form). The stores of Webda do it;
- the `password` of the `Authentication.PasswordCreate` and `Authentication.PasswordUpdate` events is
  `user.password.fingerprint()`, not the hash anymore. It still changes with the password; a listener that needs the
  hash reads it from `user.password`, with the lint rule below disabled on the line;
- the `webda/no-critical-read` ESLint rule, an error in the `recommended` configuration, reports a read of one of these
  attributes outside of its class: `user.password.__hash` in a service. Use the methods of the class
  (`password.verify()`, `password.hasPassword()`, `password.fingerprint()`, `action.isJobSecret()`), or disable the rule
  on the line with a reason. It reads the `webda.module.json` files: build before linting;
- a subclass of one of these classes that gives the attribute an initializer does not build: assign it in the
  constructor.

## `_creationDate` and `_lastUpdate`

Webda 3 set `_creationDate` when an object was created and `_lastUpdate` on every write, on every model. Webda 4
sets a date only on the attributes a model tags, under the name it wants:

```typescript
import { UuidModel } from "@webda/models";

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

  ```typescript no-check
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

## Key of the Kubernetes jobs

`KubeRunner` gives `JOB_SECRET_KEY` to the job through a Secret owned by the Job, instead of a value of the Job. The name
of the variable does not change. Give the service account of the application the right to create Secrets, and to delete
Jobs, in the namespace of the Jobs: without the first one the launch fails.

## `deliveries` column of the SQL queues

`PostgresQueue` and `SQLiteQueue` count the deliveries of each message in a `deliveries` column of their table, and
every receive writes it. With `autoCreateTable` (the default) the column is added to an existing table when the service
starts. With `autoCreateTable: false`, add it before the upgrade, or every receive fails:

```sql
ALTER TABLE <table> ADD COLUMN deliveries INTEGER NOT NULL DEFAULT 0;
```

See [Limit the deliveries](../Modules/core/Queues.md#limit-the-deliveries).

## Messages of the queues and of the pub/sub

`consume(callback, MyEvent)` and `receiveMessage(MyEvent)` only fill the data of the event: a key of the message named as
a method of the class, `constructor` or `__proto__` is ignored.

## Workflows

The rights of `@webda/workflow` are narrower than in the first release candidates of Webda 4. See
[Rights](../Modules/workflow/README.md#rights) and [Limits](../Modules/workflow/README.md#limits).

The instances already running follow these rules too: a wait that has `allow` stops accepting its launcher, and an
anonymous instance cannot start a child flow that is not public.

- **A signal names who it is for.** The wait of an instance launched by a user or an application only takes a signal that
  names its launcher or the instance, whoever sends it, except the launcher itself. Change every webhook, service and
  approver that signals the flow of a user:

  ```ts fragment
  // Before
  await workflowService.signal("payment.done", order.uuid, receipt);
  // After: the user who launched the flow, or the uuid of the instance as fourth argument
  await workflowService.signal("payment.done", order.uuid, receipt, undefined, order.owner);
  ```

  ```http
  POST /workflows/signal
  { "event": "payment.done", "key": "order-42", "payload": {}, "launcher": "alice" }
  ```

  Without a name, the signal is not delivered: the system and the users in `allow` get
  `{ "delivered": 0, "needsName": true }`, and the log has a warning with the event and the key, not the
  payload. The signals of the launcher, and those to the instances launched by the system, do not change. The cron of a stored workflow runs as its last saver: name this user.

  The instances that wait during the update need a name too, and the signals kept before it have none:

  1. update the senders of the other applications before the upgrade: an older worker ignores the name;
  2. fail when the answer has `needsName`, so that the provider of a webhook sends it again:

     ```ts fragment
     const { needsName } = await workflowService.signal(event, key, payload, undefined, owner);
     if (needsName) throw new WebdaError.BadRequest("The signal names nobody");
     ```

  3. send again, with a name, the signals of the warnings in the log: an instance keeps waiting until then.

  A signal kept before the update does not tell whether its sender had an account: it is still accepted after this user is
  deleted, until `signalTtl`.

- **A flow needs a signed-in user or application.** Add `@Public()` to its method, or `public: true` to its definition, to let anybody
  launch it.
- **The launcher is no longer accepted by a wait that has `allow`.** Add it to the list if it may send the signal.
- **A signal that the current waits refuse is kept** until `signalTtl`.
- **`migrate(version)` with another version than the current one is for the system**: call it within `runAsSystem`. The
  versions of a deleted stored workflow are forgotten.
- **The clients no longer receive** the `definition`, `input` and `journal` of a `WorkflowInstance`, nor the `input`,
  `output`, `options`, `owner` and `leaseUntil` of a `WorkflowTask`, and cannot filter on them. Read `steps` instead of
  the journal, and `errorMessage` instead of `error.message` (GraphQL has neither). The server code reads the objects as before.
- **Reading a stored `Workflow` needs the `storedWorkflowRole`**, as writing it does.
- **Save again the stored workflows with crons**: those saved before keep all the rights of their last saver, and log a
  warning at each launch. `WorkflowService.storedRunAs()` returns the identity, not the user id.
- **The output counts in `maxContextSize`**, with the input and the journal, an instance has at most `maxSteps`
  steps, and a launch at most `maxDepth` instances waiting for each other and
  `maxDescendants` child flows not finished. Raise the parameters for the flows that need more.

## Input is validated against the model schema

A request is checked against the input schema `webdac build` generates from the model: a payload Webda 3 let
through can be answered `400 InvalidInput`. Two cases come up in a migration.

**`/uuid must match format "uuid"`.** `UuidModel`, and so the core `User`, declares `uuid` with `@format uuid`. A
model whose stored identifiers are not UUIDs redeclares the attribute, which drops the format:

```typescript
import { UuidModel } from "@webda/models";

export class Customer extends UuidModel {
  /** Identifier given by the billing system */
  declare uuid: string;
}
```

**`must NOT have additional properties`.** An object type accepts the keys it declares and no other. Say so in the
type when an attribute takes free keys:

```typescript fragment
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

```typescript fragment
await runAsSystem(async () => {
  for await (const ident of Ident.iterate("provider = 'email'")) {
    if (ident.getUser() && !ident.isVerified()) console.log(ident.providerUid, ident.getUser().toString());
  }
});
```

An account that someone else took over **before** the upgrade keeps the identity they linked to it. For each account of
the list, and for the ones verified by a recovery, look at the identities whose email is another one, and ask the user or
delete them:

```typescript fragment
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

## Streamed messages are sanitized

The messages of a client-streaming or bidirectional operation (gRPC and WebSocket) are now sanitized like the body of a
request, they were only validated: the tags are removed and `&`, `<` and `>` are escaped, unless the attribute has a
`@sanitize` tag. Tag with `@sanitize none` what the operation needs as it was sent, such as code. See
[Operations](../Concepts/Operations.md#streaming-operations). When the client leaves, the messages with a text that still wait
to be sanitized are dropped, and the input throws an `OperationCancelledError`.

## Markdown that takes long to parse

A text tagged `@sanitize markdown` is a `400` when it is longer than 262,144 characters, when a line is in more than 100
block quotes and lists, or when it holds too many lists, paragraphs, or delimiters in one paragraph. The texts of a request
also share a limit. An application that stores longer documents raises `parameters.maxMarkdownLength`. A stored text over
a limit can still be read, and the other attributes patched, but an update that sends the whole object is a `400` until the
text is shortened. See [Input limits](../Concepts/Operations.md#input-limits).

`Sync.Push` answers such a text, and any other bad request of a mutation, with the code `VALIDATION` and its message, for
that mutation only; it was `INTERNAL`.

When a text is refused only because the other mutations of the push used the shared limit, the push stops there: this
mutation and the next ones have no result in the answer and are not applied. `@webda/offline` sends them again at once. A
client of a previous version keeps them too, and sends them at its next sync. The changes of its next batches can
arrive before them, a child before its parent for example: update the clients. A client of your own must not take a missing
result for a success.

A server too slow to parse a text that respects these limits answers a `503` with the code `BUSY`: send the request again
later. `Sync.Push` answers it for the mutation, which is not applied. `@webda/offline` keeps the change, sends the others,
then `sync()` fails with a `ServerBusyError`; the change is sent again by the next syncs, and is in error after 5 attempts.
A client of a previous version puts it in error at once, and sends it again when it is edited.

A change edited or deleted while the server refuses it does not stay in error anymore: what it holds now is sent.

## Inputs that take long to validate

The validations of the inputs of a request hold the process for `parameters.maxValidationTime` at most, 1 second by default:
past it the answer is a `503` with the code `BUSY`, and past a limit of work a `400`. An ordinary input is far from them, and
its errors are the same. A large invalid input, a list of thousands of objects for example, only gets its first error.
Read the warning of the start: it names the patterns to check. An application that receives very large inputs, or that
has a recursive type with a union, can raise the parameter. See [Time of the
validation](../Concepts/Operations.md#time-of-the-validation).

Over gRPC, a Markdown text the server had no time to parse is `UNAVAILABLE` with its message, it was `INTERNAL`; over MCP the
error is `BUSY`, with its message.

## API key patterns, storage endpoints, password length and protected list items

### Patterns of the API keys and of the CORS origins

The patterns of an API key (`permissions`, `regexp://` origins of `@webda/hawk`) and the `regex:` entries of `website`
are evaluated by `SafeRegExp`. A test is now given up after a number of steps, and does not match: a million for a URL
or a `website` origin (3 ms), 50 000 for the origin of a key (0.2 ms). An ordinary pattern needs a few thousand; one
that repeats a repeated group hundreds of times (`([a-z]*){600}`) is given up on a long value, with a warning in the
logs: write it without the outer repetition. Also:

- an origin longer than 512 characters matches no key, as for `website`;
- an owner has at most 20 API keys: the creation of the next one answers `400`. Raise `maxKeysPerOwner` on the `Hawk`
  service, or set it to `0`, when your users need more; the keys created without an owner are not counted;
- a pattern that repeats, thousands of times, groups that read nothing (`(()()()){0,4000}`) is refused when written.

Code that calls `SafeRegExp.test()` itself catches `SafeRegExpBudgetError` and refuses the value, or sets `maxSteps`.

### Endpoint selected by a content URL

`s3://bucket/key?endpoint=...` and `gs://bucket/key?endpoint=...` are refused with a `400` unless the endpoint is the
`endpoint` of the `S3Binary` or `Storage` service, or is listed in its `allowedEndpoints` (compared after trimming
trailing slashes).
`S3Binary` accepted any `http(s)` endpoint when `allowedEndpoints` was not set, and `Storage` had no such parameter: the
requests sent to the endpoint carry the credentials of the service. List the endpoints your URLs select:

```json
{ "type": "Webda/S3Binary", "bucket": "photos", "allowedEndpoints": ["http://127.0.0.1:9000"] }
```

### Length of a password

A password over 1024 bytes (UTF-8) is refused when set (`400`, `PASSWORD_POLICY`), before the policy reads it, and
never matches when verified: nothing is hashed for it, for an account that exists or not. With
`hashing.algorithm: "bcrypt"` a new password has at most 72 bytes, what bcrypt reads; a stored bcrypt hash is still
verified with a longer candidate, up to 1024 bytes. A user whose password is longer than 1024 bytes resets it.

### Items of a list that hold `@serverOnly` or `@readOnly` values

An update or a patch replaced a list by the one of the client, and what its items held in `@serverOnly` or `@readOnly`
properties was erased. An item now keeps what the stored item at the same place holds (with the same `uuid` or `id` when
the items declare one), and a list that removes, moves or replaces a stored item holding such a value answers `400`.
Clients that reorder such a list, or delete from it, need an operation of yours that writes the model. See
[Security](../Security/Security.md).

## Bodies that cannot be read

An operation used to run without input when its body could not be read. It now answers 400 (malformed JSON), 408, 413 or
415, see [Operations](../Concepts/Operations.md#bodies-that-cannot-be-read). The `requestLimit` and `requestTimeout` of
the `HttpServer` are now applied: check their values if your configuration sets them.

`context.getInput()` throws when the body cannot be read. It still ignores a body that is not JSON:
`context.hasInvalidInput()` tells it.

## Scheme of a request

The scheme a request is seen with (`getHttpContext().getProtocol()`, the absolute URLs, the `Secure` flag of the
cookies) is the one of its connection: `https` on a TLS port and `http` on any other, unless one of the
`trustedProxies` sends `X-Forwarded-Proto`. It used to be `https` on every HTTP/2 port, a cleartext `h2c` one included,
and `http` on a TLS port with `http2: false`. An `h2c` port behind a proxy that terminates TLS needs the proxy in
`trustedProxies` and its `X-Forwarded-Proto` header. When `X-Forwarded-Proto`, `X-Forwarded-Host` or
`X-Forwarded-Port` has several values, only the last one is read, the one your closest proxy adds: behind several
proxies, have the inner ones pass on the value of the outer one. `ws` and `wss` count as `http` and `https`. A malformed `Host`, or a malformed value forwarded by a trusted proxy, is
refused with a 400.

## Origin and size of a serverless request

The `LambdaServer` and the `AzureFunctionServer` take the host, scheme, port and client address of a request from the
platform. `CloudFront-Forwarded-Proto`, `X-Real-Ip` and the `X-Forwarded-*` headers a client can send are ignored, and
the application does not receive the `X-Forwarded-*` ones. If a proxy or a CloudFront distribution is in front of the
gateway, the host is the one of the gateway, as before: see
[Requests of the LambdaServer](../Modules/aws/README.md#requests-of-the-lambdaserver) for the `trustedProxies`,
`hostHeader` and `schemeHeader` parameters, and for what to check before using them. `getClientIp()` is undefined when
the platform gives no address.

Both servers have a `requestLimit` (10 MB by default) and answer 413 above it. A Lambda body sent as base64 is decoded,
and a request without body has none: it used to be the text `null`. `getRawBody()` applies its limit to a body given
whole to `HttpContext.setBody()` too, 10 MB when nothing sets it.

The `LambdaServer` only serves the requests in the payload format 1.0 and the ones of a load balancer. A request in the
format 2.0 (the default of an HTTP API, the only one of a function URL) or of a WebSocket API used to be served as
`GET /`: it answers 501, and any other unknown event fails the invocation, a warming or monitoring one such as `{}`
included: send it as a request (`httpMethod` and `path`), or expect it in the alarms on errors. Set the payload format
version of the integration to 1.0. A repeated query parameter or header keeps all its values. A binary response is sent as base64 (`isBase64Encoded`).

## `launch` events of a Lambda function

The `LambdaServer` used to call any public method of any service for an event with `"command": "launch"`. It now refuses
it, and the invocation fails, unless `allowedLaunchServices` allows the method. The log of the function has the value to set:

```json
"LambdaServer": { "type": "Webda/LambdaServer", "allowedLaunchServices": ["Reports.rebuild"] }
```

- `"Reports"` still allows all the methods of a service. In a list you already have, replace the name of an
  `AsyncJobService` by `"Jobs.runAsyncOperationAction"`: with its name alone, any method of any service can be called.
- An event that is refused, or whose service or method does not exist, fails the invocation: it was only logged.
- `"unsafe-any-service"` keeps the previous behaviour.

If a `LambdaCaller` runs the jobs of the application, package the function again with `webda aws package`: it sets the
parameter. **A function that runs the jobs of another application needs the parameter in its own configuration**: packaging
it again is not enough. Its jobs would end in `ERROR`, or stay `STARTING`.

`runAsyncOperationAction` called with the information of a job checks its secret in the store, and only accepts the hooks of
the configuration: set `remoteHook` on the `AsyncJobService` that runs the jobs of another application through its status
hook. See [Requests of the LambdaServer](../Modules/aws/README.md#requests-of-the-lambdaserver) and
[Jobs run by another process](../Modules/async/README.md#jobs-run-by-another-process).

## Messages of the job queue

The worker of an `AsyncJobService` launches a job once, even if the queue delivers its message several times:

- a message must have the `__secretKey` of its job, as `launchAction` sends it. Use `launchAction` if your code writes to
  the queue itself: other messages are acknowledged without a launch;
- a job that is already `STARTING`, `RUNNING` or finished is not launched again. A job of the `ServiceRunner` whose worker
  stopped ends in `ERROR`: it used to be launched again. See
  [Jobs that run in the worker](../Modules/async/README.md#jobs-that-run-in-the-worker) to launch it yourself;
- **stop the workers of the previous version before you start the new ones**. A former worker that receives the message of a
  job of a new one launches it a second time. The former workers have no heartbeat either: their jobs that are still
  `RUNNING` can be set to `ERROR`, and keep the error message when they succeed;
- a runner of your own whose jobs run in the worker must return `true` in `runsInWorker()`, the others
  `false`. The service warns when it starts about a runner that does not define it;
- a runner must throw when it cannot launch a job. The queue then delivers the message again, and the job ends in `ERROR`
  after 5 attempts. The `LocalRunner` throws when its command cannot run, it used to return `-1` as `pid`.

## Binary output

`context.write(buffer)` keeps the bytes of a buffer that is not UTF-8 text, they used to be decoded and lost.
`getResponseBody()` returns a `Buffer` for such a response, a string for any other one.

## Interrupted streams and calls without message

When the client of a client-streaming or bidirectional operation leaves before the end of its messages, or sends a part
of one, the input of the operation throws an `OperationCancelledError` after the messages received. It used to end as
if it was complete. A WebSocket closed with the code 1000, or without a code, still ends its input. Code that must run
in both cases belongs in a `finally` block. See [Operations](../Concepts/Operations.md#streaming-operations).

A unary or server-streaming gRPC call that ends without a message fails with `UNIMPLEMENTED`, it used to run with an
empty input. The gRPC clients send a message even when it is empty.

## gRPC deadlines and forwarded metadata

A gRPC call now ends with `DEADLINE_EXCEEDED` when its request message does not arrive within a minute, when a unary call
lasts an hour, at the `grpc-timeout` of the client, or when the client of a silent stream does not answer a ping (see
[Deadlines and limits](../Modules/grpc/README.md#deadlines-and-limits)). An HTTP/2 connection holds at most 250
requests in progress (`maxConcurrentStreams` of the `HttpServer`). One client, the authenticated user or else the
address, holds at most 1000 calls and 500 streams, and the service 10 000 calls; above 100 connections its oldest idle ones are
closed. If your callers reach the service through a proxy, set the `trustedProxies` of the `HttpServer`: without it the
anonymous ones share the limits of the address of the proxy (see
[Behind a proxy or a load balancer](../Modules/grpc/README.md#behind-a-proxy-or-a-load-balancer)). A connection whose
client does not end the stream of an answered call is closed after 10 seconds (`answeredStreamTimeout`).

The `x-forwarded-*` metadata of a call is refused (`PERMISSION_DENIED`) unless the peer is one of the `trustedProxies`
of the `HttpServer`, as over HTTP: list the proxy that sits in front of a gRPC port. `getClientIp()` now returns the
client address of a call, and the port of its context is the one the server listens on, not the one of `:authority`.

## HTTP server defaults

The `HttpServer` now sends `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`,
`Referrer-Policy: strict-origin-when-cross-origin` and, over HTTPS, `Strict-Transport-Security` with every response.
An application displayed in a frame by another site must change `X-Frame-Options` in `defaultHeaders`, which is now
applied and merged with these defaults: an empty value removes a header.

A connection without a byte received or sent for 5 minutes is closed (`connectionTimeout`): send a heartbeat on the
streams that stay silent longer, or raise the value. An HTTP/2 client can keep 250 requests open on one connection
(`maxConcurrentStreams`), and an HTTP/1 connection is closed after 10000 requests (`maxRequestsPerSocket`). The body of
a request that is already answered can go on for 10 seconds, or as long as the application reads it and the client sends
at least 64 KiB every 10 seconds.

A path parameter with a malformed percent-encoding and a malformed `Host` header answer 400. A promise rejected
without a handler is logged and no longer stops the server; an exception that nothing caught still does, unless it is
a connection error. A response that fails once its headers are sent is cut, it used to end as a complete one. See
[HTTP server](../Security/HttpServer.md).

## gRPC fields that are not set

**Generate the gRPC clients again, with the new `.proto` file, when you upgrade the server.** With a client generated
from the former file, an `Update` or a `Patch` that sets a required field to `false`, `0` or `""` answers `OK` and changes
nothing: the stored value stays, without an error. Such a client (Python, Go, Java...) does not send the field at all, so the
server cannot tell. An operation of a service that requires the field refuses the call with `INVALID_ARGUMENT`. With any
client, an `Update` or a `Patch` that leaves a list or a map empty answers `OK` and keeps the stored one, unless it names it
in the `update_mask`.

A field that a gRPC client did not send reached the operation as `""`, `0` or `false`: `Patch` emptied the attributes that
were not sent, and `Create` without its `uuid` was refused. Such a field is now absent, as over REST, also in a nested
object and in a streamed message. In the generated `.proto` file, the required fields are `optional` too.

- The numbers and the encoding of the fields do not change. In some languages the type of the generated fields does (a
  pointer in Go, `| undefined` in TypeScript).
- **An empty list or map in `Update` and `Patch` keeps the stored one**: protobuf does not tell it from one that is not sent.
  Name it in the new `update_mask` of the request to empty it, see
  [Empty a list or a map](../Modules/grpc/README.md#empty-a-list-or-a-map). The gRPC client of `@webda/sdk` does it for you.
- A `google.protobuf.Struct` is the JSON object it stands for. An operation used to get `{ fields: { ... } }`, and to
  return an empty `Struct` unless it built this form: remove the conversions you wrote. Objects stored through gRPC may
  still have the former shape.
- An attribute whose type is a named map, list, scalar or union was an empty message, and its value was lost. It now has the
  type of its value in the `.proto` file.
- The gRPC client of `@webda/sdk` takes and returns maps as plain objects. It sent them empty: check the objects written
  with it, and remove the `{ fields: { ... } }` you built by hand.
- An `int64` is a number when the schema of the attribute is one. It was a string, which the schema refused. One
  that no number holds exactly (above 2^53) is refused.
- With a `.proto` file written by hand, a `oneof` no longer adds an attribute with its name to the message.

## Input declared in the URL

A `POST`, `PUT` or `PATCH` operation whose whole input is declared in its URL (path and query) does not read values from
the body anymore. With `POST /tasks/{uuid}/close{?note?}`, a client that sends `{ "note": "text" }` must send
`?note=text`, or the operation must declare `note` as a body value: remove it from the `{?...}` of its route. Calls by
operation id (`POST /operations/{id}`) still send every value in the body.

## Prometheus metrics

The `handler` label of the request metrics (`http_request_total`, and the histograms with `partitionHistogram`) used to
be the URL of the request with its query string. It is now the template of the matched route (`/tasks/{uuid}`), or
`unmatched`: update the dashboards and alerts that select a concrete URL.

The metrics are now served only to the loopback and private networks: a scraper with a public address gets a 403 until
its network is in `allowedSubnets`. See [Prometheus](../Monitoring/Prometheus.md#who-can-read-the-metrics).

## Authorization runs before the input validation

A refused call with an invalid input used to answer 400, it now answers 401 or 403. An operation authorizer that needs the
input is also asked before the input is read, with `probe: true` and no `input`: it must answer `true` when its decision
depends on the input, otherwise every call is refused. See
[Order of the checks](../Concepts/Operations.md#order-of-the-checks).

## Composite primary keys

The string form of a composite key (`getUUID()`, `repository.getUID()`, the name of its binaries, the value of a link to
it) now escapes, inside each field, the characters of the separator and `%`: `("a_b", "c")` is `a%5Fb_c` where it was
`a_b_c`, which was also the key `("a", "b_c")`. A string that several keys could have written is `Invalid UID`.

- Records whose key fields hold neither the separator nor `%` are unchanged.
- The other records need no migration either. The document stores look for a record under both forms, and take the one
  whose own key fields are the ones asked for. A record stored under its former form is read, updated and deleted
  there, and a new record is created there too, so an earlier version still finds it if you go back. When the former
  form already belongs to another key, or to a record of another model sharing the table, the escaped form is used:
  the previous version does not see that record. Such a key costs one or two more reads per operation (consistent ones on DynamoDB), and its writes hold the
  key fields in their condition: a record of another key written meanwhile under the same former form is never changed,
  deleted or returned. A write that finds another record looks its own up once more, then fails as for a missing or changed one.
- A store of your own that extends `MemoryRepository` or `AbstractRepository` gets this through `readAt()`,
  `existsAt()`, `createAt()` and `writeAt()`, with `storedKeyFields()` in the condition of its writes. Run
  `checkFormerKeys()` (`@webda/core/lib/test`) on it.
- What is named or bound with the string form does change for those records, and is not found under the former one:
  - links to them stored as a string: `50%_x` is still read, `john_doe_x` is not, and `ModelRelated` and `@OnDelete`
    compare the new form;
  - the usage markers of their binaries: upload the binary again, or rename the marker;
  - their sealed fields, bound to the string form: seal them again;
  - their documents in Elasticsearch: reindex the model.

  `formerUIDs()` lists them, with both forms:

  ```typescript fragment
  for await (const { key, uid, former } of useRepository(Membership).formerUIDs()) {
    // key: { group: "john_doe", user: "x" }, uid: "john%5Fdoe_x", former: "john_doe_x"
    for await (const badge of useRepository(Badge).iterate("membership = ?", [former])) {
      await badge.patch({ membership: uid });
    }
  }
  ```

- The separator of a composite key cannot hold `%` or a digit, and `encodePrimaryKey` refuses a missing field.
- The relational stores (`PostgresRelationalStore`, `SQLiteRelationalStore`) keep one column per key field: nothing
  to rewrite. A reference to a composite key is read and compared with the same encoding.
- `GET` and `DELETE` of a composite-key model, on REST (`/userFollows/{follower}/{following}`) and by operation id,
  use every key field. The joined form in the first field, which used to be accepted there, is not a key any more.
- GraphQL: the read of one object and its subscriptions take one required argument per key field
  (`UserFollow(follower:, following:)`) instead of the joined form in the first one; `update…` and `delete…` accept
  the same arguments next to `uuid`. An operation authorizer receives the key under the names of the key fields on
  every read (`{ slug }`, `{ follower, following }`): one that read `input.uuid` on GraphQL for a model keyed
  otherwise must read the key field. Giving both `uuid` and key fields that disagree is a `400`.
- `@webda/sdk` clients and `pkFromUid()` use the same encoding: a uid that is not one throws.
- `Audit.Subject`: without `readPermission`, the history of an object stops at the last delete of its key, so an
  object created with the key of a deleted one does not show what happened to the previous one. The successful
  delete of an object is recorded at every `level`. Only the delete operation of the model ends a history: an object
  deleted by `Sync.Push`, by a cascade or by the code of the server leaves it open.

## Roles of a session

`session.roles` is refreshed from `user.getRoles()` of the logged user (reused for 10 seconds, see
[Roles of a session](../Modules/models/Permissions.md#roles-of-a-session)), and `Session.login()` clears it: write your
own values after the login. They are kept when the user model does not override `getRoles()` of the framework `User`. A
user model that overrides it decides: a value written to the session is replaced on the next request. The access tokens issued by the application follow their user too, and a deleted user has no role left. Roles
asserted by a client certificate or by the access token of another issuer are unchanged.

## Links, unknown properties and dry runs are checked

- **Links**: a client can only link an object it may read, a missing or unreadable target is a `400`. List the attributes
  whose targets callers do not read in the static `getUnverifiedLinks()` of the model. `Contains` relations are not taken
  from a client any more: write them in server code. In a link map, the value of an entry must name the target of its
  key. One write adds at most 1,000 links (`parameters.maxInputLinks`). The changes an offline client pushes follow the
  same rules: one linking an object deleted meanwhile is refused. See
  [Links set by a client](../Modules/models/Relationships.md#links-set-by-a-client).
- **Unknown input properties**: an operation refuses with a `400` the properties its input schema does not declare, they
  were ignored. Add `"additionalProperties": true` to a hand-written schema that must accept them. See
  [Unknown input properties](../Concepts/Operations.md#unknown-input-properties).
- **Dry run**: a dry call to a model operation loads the object and asks `canAct`: it answers `403` or `404` where the
  real call does. It does not look for an existing object: a dry create answers `200` where the real one is a `409`.
- **Webda 3 passwords**: `__password` is still read from the stored users, and dropped from any client input.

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
error names the rule and the id to use. Correct the stored policies with
[`webda iam repair-policies`](../Modules/iam/README.md#repairing-the-stored-policies), which runs in that state, once the
earlier version is stopped: its GraphQL still checks the former ids. To keep a rule off the list on purpose, name each operation it covers (`Post.Get`, `Post.Create`...)
instead of `Post.*`. More generally, a rule that names an operation that does not exist now stops the start, see
[Rules that name operations](../Concepts/Operations.md#rules-that-name-operations).

What was declared on `Posts.Query` for the other transports (`permission`, `maxMfaAge`, `featureFlag`) now applies to
GraphQL too.

## `webda debug` listens on this machine only

The application server of `webda debug` listened on every network interface. It now listens on `127.0.0.1`. In a
container, or to call it from another device, run `webda debug --bind 0.0.0.0`. `webda serve` does not change.

## Encrypted values of a YAML configuration

The `crypt:` and `scrypt:` values below a service of a `webda.config.yaml` were not decrypted: the service used the
encrypted text as its secret. They are now decrypted as in a JSON file, so **the secret of the service changes** and what it
protected with the former one is refused or unreadable:

- the sessions and the tokens signed with it: the users sign in again;
- the persistence file of a `MemoryStore`, the default `Registry` included: the application does not start, see
  [Persistence file](#persistence-file-of-the-memorystore);
- the data that a service encrypted with it in a store;
- the keys of the `CryptoService`, when `asymetricOptions.privateKeyEncoding.passphrase` was encrypted: the application does
  not start (`No stored key can be used`) and the keys are kept. All the keys share one passphrase: keep the former text, encrypted
  as below, and protect the stored keys with `keysEncrypter` or `WEBDA_KEYS_SECRET`.

**The former secret is the `crypt:` text itself, so whoever could read the configuration file has it**, and could sign a
session with it. Do not keep it for the sessions. To read a file or data written with it, encrypt this text again, for the time
of the migration only:

```yaml
persistence:
  path: ./data/registry
  # The text that was in the file, after sencrypt:<encrypter>:
  key: "sencrypt:local:scrypt:local:v2:..."
```

Run `webda config encrypt`, start the application, move the data to a store with a new key, then remove the former one. A
field that accepts a `SecretString` takes `encrypt:local:<former text>` too.

Two other effects of the decryption:

- a `crypt:` value becomes a `SecretString`. A service that only accepts a text needs `scrypt:`, encrypted from `sencrypt:`;
- a value encrypted with a key that the machine does not have stops the start: `Cannot decrypt the value at
services.Mailer.auth.pass with encrypter 'local'`. Encrypt it again with an encrypter that every machine can read.

## Secrets masked in the outputs

`webda package --config-only > file` fails, without writing anything, when the configuration has a value in a `@secret` or
`SecretString` field: use `--output <file>`, which keeps the values. On a terminal, the command shows `********` in place of
these values. An application does not start when one of these fields has the value `********`. The debug dashboard and API mask the same fields, and the deployers log the size of the input of a command
instead of its content.

## Shell completion in a new folder

Tab completes the `webda` commands only in a folder where you already ran one, as completing runs the code of the
application. See [Shell completion](../Modules/core/CLI.md#shell-completion).

## Files written by `webdac`

`webdac build` does not write a generated file through a symbolic link that leads out of the application, and never
replaces the target of a link with the executable of `webda.cli`: remove the link. The migration of the code only saves the
files under the folder of `tsconfig.json`, outside `node_modules`: it lists the other files it would have changed, run it
in their project. The output of TypeScript (`outDir`, usually `lib`) is not checked: do not make it a link.

## Options of a rendered template

The compiled templates are shared by all the calls. An engine registered with `registerTemplateEngine` now receives the
`partials` found in the folders, or the `part`, when it compiles or loads a template, and the options of the call
(`locale`, `partials`…) only when it renders: read them from the second argument of the compiled template.

## Requests sent by another site

The check that refuses the requests another site makes a browser send
([CORS](../Security/CORS.md#requests-sent-by-another-site)) used to apply only to a logged cookie session, and not at
all when the request had an `Authorization` header or a client certificate. It now applies to every state-changing
request (any method but `GET`, `HEAD`, `OPTIONS`) and every WebSocket upgrade, unless the request carries only a
Bearer token or a Hawk signature, without any cookie nor client certificate.

What to check:

- A page served from another origin than the API that posts to it, logged in or not (a login form, a public form),
  now gets a 403: add its origin to `website` (it may read the answers) or to the new `csrfOrigins` parameter (it
  may only send).
- Behind a reverse proxy, the API must know its public origin: list the proxy in `trustedProxies` and make it send
  `X-Forwarded-Proto`, `X-Forwarded-Host` and `X-Forwarded-Port`, otherwise the pages of the API itself are seen as
  another origin. Listing the public origin in `csrfOrigins` works too.
- A client that is not a browser but sends an `Origin` header must send the origin of the API or an allowed one, or
  none.
- `csrfOrigins` was a list of regular expressions in Webda 3, and nothing read it in the first versions of Webda 4. It
  is now read by the router, as global parameter or parameter of the `Router` service, with the syntax of `website`:
  exact origins, `https://*.example.com`, and regular expressions prefixed with `regex:`. Add the prefix and the scheme
  to yours: `".*\\.example\\.com"` becomes `"regex:https://.*\\.example\\.com"`. Without the prefix they are ignored, with
  a warning. Webda 3 also compared them with the host of the API, so a pattern matching this host accepted the pages of
  **every** site: only the `Origin` header is compared now, list all the sites that post to the API.
- The Lambda and Azure Functions servers no longer answer 401 to an `Origin` the CORS filters do not accept: the
  router decides, as with the HTTP server. A state-changing request gets a 403, a read is answered without CORS
  headers, a preflight gets a 404; the API's own origin and `csrfOrigins` are accepted.
- The answer to a refused request no longer sets a cookie.
- A request filter that authenticates a signature or a key of its own calls
  `context.setExtension("explicitCredentials", true)` to keep its callers out of the check.

## The `website` parameter

Webda 3 compared `website` with the host the request was sent to, so `"website": { "url": "app.example.com" }` accepted the
pages of **every** site on that host. Webda 4 compares it with the `Origin` header, which names the page:

- write origins with their scheme: `"https://app.example.com"`, not `"app.example.com"`;
- the object is read as its `url`, with the same rule. It was ignored without a word by the first versions of Webda 4;
- an entry that is not an origin is ignored with a warning: no page of that site can call the API;
- the pages served by the API itself need no entry. List the other sites that call it.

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
  and finished after it answers `STATE_MISMATCH` once.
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

```typescript fragment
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

## Configuration changed while the application runs

`reinit()` does not exist anymore, and `computeParameters()` is deprecated. After a change, a service gets its new
parameters, and each callback that it gave to `this.parameters.with()` runs again when a parameter that it read changed:
move there what your `reinit()` or your `computeParameters()` computed, see
[Configuration changes](../Modules/core/Lifecycle.md#configuration-changes).

```typescript fragment
resolve(): this {
  super.resolve();
  this.parameters.with(params => {
    this.allowed = params.allowed.map(pattern => new RegExp(pattern));
  });
  return this;
}
```

- A `computeParameters()` override still runs, as a `with()` callback: when the service is resolved, and when a parameter
  that it read changes.
- What connects goes in an asynchronous callback, awaited in `init()`, that returns the function closing the connection.
  The HTTP server follows its port and its certificates this way.
- `Core.updateConfiguration()` returns a promise: await it.
- A list in the new configuration replaces the list of the application configuration.
- Changes are applied one after the other, and a change that comes once `Core.stop()` is called is ignored.
- `@Inject("params:name", "Default")` reads the parameter `name`: it read a parameter named `params:name`, which no
  configuration sets, and always used the default.

A new value is always applied. A change that may need a restart is reported: the service read the parameter at its start,
outside a `with()` callback, and may still use what it built from the former value.

```
RESTService may only use the new value of operations once the application restarts: it read it at its start, outside a parameters.with() callback: an operation that it excludes is still served until then
```

The services of the framework give this warning for what they register once: the models of a store, the `operations` and
the `url` of a transport, the names of the metrics. **An operation that you exclude is still served until the restart.**
For your own services, see [Parameters read at the start](../Modules/core/Lifecycle.md#parameters-read-at-the-start) to
remove the warning.

A configuration that a service refuses does not replace its former parameters, and an error is logged. The same holds for a
change that contradicts another service, such as a `jwt.algorithm` of the CryptoService that is not the one of the
`OIDCIssuer`.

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

## The `SessionStore` service

Webda 3 kept the sessions in the service named `SessionStore` when there was one, and the cookie only had their
identifier. Webda 4 does not look for this service: the whole session is in the cookie, which is signed but **not
encrypted**, so its user can read what your code stores in it. The application warns when it starts with such a service or a
`sessionStore` parameter. To keep the sessions on the server, use a [session
model](../Security/CookieConfiguration.md#session-model) and remove the former setting; otherwise check that the session
holds nothing its user must not read. The sessions of the former store are not read: the users log in again.

## GraphQL limits, introspection and errors

The GraphQL service now refuses a request before it runs when it is over one of its
[limits](../Modules/graphql/README.md#limits-of-a-request) (`QUERY_TOO_COMPLEX`): 100 000 characters, a depth of 20,
1000 fields, 100 aliases, 10 operations in a document, 10 000 characters in a `query` argument and 100 000 in all of
them, an estimated 100 000 values in the response. A body over 1 MiB is answered 413, a WebSocket message over 1 MiB
closes the socket (100 MiB before), and a response over 10 MiB is replaced by a `RESPONSE_TOO_LARGE` error. What to check:

- a mutation that sends more than 1 MiB: raise `limits.requestSize` (and `limits.messageSize`), or upload a file;
- a client that batches more than 100 aliased fields in one request: raise `limits.aliases` (and
  `maxOperationsPerRequest` as before);
- a query selecting many fields of a list without `LIMIT`: a list counts for 1000 objects, so add a `LIMIT` to the
  query or raise `limits.cost`.

Introspection is off unless the application runs in debug mode or sets `exposeGraphiQL`: `__schema` and `__type` are
refused, and the error of an unknown field does not suggest names anymore. Set `introspection: true` on the service
if code generators or API explorers read the schema of a deployed application.

A resolver, a query or a subscription that throws anything but a `WebdaError` (4xx) or a `GraphQLError` now answers
`Internal server error` with `extensions.id`, the id the error is logged with: the message of the error does not
reach the client anymore. Queries, their `total` and the relations used to return it. Throw a `WebdaError` for a
message a client must read.

## Open connections end with their session

A WebSocket, a GraphQL subscription, a streamed response, a gRPC stream or an MCP stream used to keep the session it was
opened with until the client left. It now ends when the session is revoked or expires: at once at the expiry of its access
token (15 minutes by default) or of its cookie, within `connectionCheckInterval` (60 seconds by default, new parameter of
the session manager) after a logout or a revocation, and sooner when it starts an operation.

What to check: a client that keeps a connection open longer than its access token must refresh it and connect again. It
gets the close code `4401`, the gRPC status `UNAUTHENTICATED` or an error event with the code `401`: `graphql-ws` treats
`4401` as fatal and does not retry by itself. The HTTP client of `@webda/sdk` now reports a WebSocket closed with an error
code as an `SdkError` with its status, where it ended the stream normally. gRPC calls failing with a 503 answer
`UNAVAILABLE` instead of `INTERNAL`. The GraphQL guide has a [client that renews its
token](../Modules/graphql/Subscriptions.md#renew-the-token) and reads what it missed.

Also:

- A stream ends when its caller loses the right to call it (a role removed, an authorizer that now refuses) and every
  connection of a user ends when the user is deleted. The operation authorizers are called again during a stream, with
  `renewal: true`: one that counts the calls must ignore these, none may trust what it kept on the context when the call
  was accepted, and one that throws ends the stream at once, even when only its own store is down.
- What a handler still does as its caller after the session ended is refused with `Session ended`: calls of operations and
  accesses to models that check permissions. Run a cleanup that must succeed as the system (`runAsSystem`).
- `ProxyService` closes the backend connection with the one of the client, and with `requireAuthentication` cuts a
  response that is still running when the session ends.

See [Open connections](../Security/CookieConfiguration.md#open-connections).

## Limits of the MCP calls

`@webda/mcp` stops a streaming operation when its output passes `maxOutputBytes` (1 MiB by default) or when its client
closes the connection. It used to run to its end, all its output kept in memory. A session can run 16 operations at the
same time, a user or the anonymous callers of one network 25, and all the anonymous callers together 100: a call over the
limit gets a `TOO_MANY_REQUESTS` error. A call counts until its answer is delivered, and a client that does not read
64 KB in `abandonDelay` (30 seconds) is disconnected. The progress messages count in `maxOutputBytes`.

What to check: a streaming operation called for its effects more than for its output should return a result instead of
streaming, or it is stopped, and its transaction rolled back, before its end. Raise `maxSessionCalls`,
`maxCallerCalls` and `maxAnonymousCalls` for clients that run more calls at once, and list your reverse proxy in the
`trustedProxies` of the HttpServer, or its clients count as one network. See
[Running calls](../Modules/mcp/README.md#running-calls).

## IAM conditions that cannot be evaluated

The conditions of `@webda/iam` policies no longer coerce their operands, and a condition that cannot be evaluated
fails closed per statement: the `deny` applies, the `allow` does not. Before, a missing or `null` attribute compared
as `false` (a conditional `deny` was skipped), `null < 10` was true, `["a"] == "a"` was true and two missing values
were equal. See [the table](../Modules/iam/README.md#a-condition-that-cannot-be-evaluated). To review in your
policies, stored ones included:

- a `deny` on an optional attribute now refuses the calls that omit it. If omitting it is fine, write
  `r.ctx.input.amount != null && r.ctx.input.amount > 1000`;
- an `allow` on `r.ctx.input.status != 'archived'` no longer allows a call without `status`. Write
  `r.ctx.input.status == null || r.ctx.input.status != 'archived'` if it should;
- a condition used for its truthiness (`r.ctx.input.count`, `!r.ctx.input.name`) has a result only for a boolean:
  compare explicitly (`r.ctx.input.count > 0`);
- `==` between values of different types (a number and a numeric string) has no result;
- `length` is read on arrays only: `r.ctx.input.name.length > 3` on a string has no result, so an `allow` with it never
  applies and a `deny` always does. Put the length of a text in the input schema (`@minLength`, `@maxLength`);
- bitwise operators and the unary `+` are refused when the policy is compiled; a stored policy that uses one stops
  the policy load, like any invalid stored policy;
- an `allow` whose condition cannot be evaluated (for example `ipMatch(r.ctx.http.ip, ...)` outside HTTP) no longer
  refuses the whole call: the other statements decide.

## Fail2Ban defaults, addresses and storage

- **Default rules.** `auth-bruteforce` no longer matches `POST /auth...` answered `401` or `403`: it counts the
  authentication failures that are reported (`match.authenticationFailure`), on every transport, and its ban has
  the `captcha` action. `404-scan` is no longer a default: add the exported `NOT_FOUND_SCAN_RULE` to `rules` to
  keep it. A configuration with its own `rules` is not changed. See
  [the module page](../Modules/fail2ban/README.md#default-rule-and-authentication-failures).
- **IPv6.** Keys of IPv6 clients are networks (`ip:2001:db8:1:2::/64`), `ipv6PrefixLength` bits long. A custom
  storage sees these keys; `ban`, `unban`, `isBanned` and `getBan` accept an address and resolve it to its network.
- **Storage.** `CacheFail2BanStorage` now enforces `maxCacheEntries` and drops the oldest counters, and the bans that
  expire first, over it. `banStorage: "store"` keeps the bans in the store of `Webda/Fail2BanEntry`, and the failures and
  CAPTCHA attempts in the one of `Webda/Fail2BanCounter`: map both, or N instances give N times more attempts. The
  `increment` of a custom storage must be atomic and accept a weight of `0` (read) and `-1`; it receives a fourth argument,
  true for a count that normal requests write too.
- **Commands.** `webda fail2ban status`, `ban` and `unban` exit with `1` when the bans are in memory: they answered as if
  they had acted, but the server is another process. Use `banStorage: "store"`, or `operatorPermission` and the
  `ListBans` and `Unban` operations. See [Operators](../Modules/fail2ban/README.md#operators).
- **CAPTCHA score.** `minScore` of the `CaptchaService` has no default any more, and requires a score when it is set:
  an answer of the provider without a `score` is refused with the error code `missing-score`, where it passed. Remove
  `minScore` with a provider that gives no score (reCAPTCHA v2, Turnstile, hCaptcha without scores): with
  `provider: "cloudflare"` the service does not start. Without `minScore` nothing changes: `google` and a `verifyUrl`
  provider refuse a score under `0.5` and accept an answer without score. The same holds for the `minScore` option of
  `CaptchaProvider.verify()`; a score that is not a finite number counts as absent.
- **gRPC and MCP.** The context of an operation called through gRPC or an MCP tool has the client address, and an
  operation run over MCP HTTP always has an `HttpContext` (host, path and address; headers still only those of
  `forwardHeaders`), where `getHttpContext()` was `undefined` without `forwardHeaders`.

## Modules of the packages the application does not declare

The application loaded the `webda.module.json` of every package found under `node_modules`, nested ones included,
whoever installed it. **It now only loads the modules of the packages it declares as dependencies, and of the
dependencies these modules declare** ([the rule](../Concepts/Application.md#modules-loaded)).

What to do:

- **A service type that came from a package you do not declare**: the application does not start and names the package
  (`MODULE_NOT_DECLARED`). Add it to the `dependencies` of the `package.json` of the application. This is the case of a
  module that is only installed because a package that is not a Webda module depends on it, and of a module declared in
  the `package.json` of the workspace root but not in the one of the application.
- **A model of such a package named by a store** is reported by a warning naming the package. Other models, deployers and
  commands are no longer known either: run `webda config modules` and compare with what you use.
- **A module declared in `devDependencies`** is loaded when running from the sources but is not in the package written
  by `webda package`, which refuses (`MODULE_NOT_PACKAGED`) when a packaged service uses it: move it to `dependencies`.
- **An application packaged before the upgrade** keeps the modules found when it was packaged: package it again.
- **A type declared by two packages** stops the start and the build (`MODULE_CONFLICT`): the last module found used to
  win silently. Remove one of the packages, or, when the application itself replaces a type of a module, list the type
  in `webda.overrides` of its `package.json`.
- **Two versions of the same module installed** (one by the application, one by a module) are refused for the same
  reason: align the versions.
- **A flow of the same id in two packages** is refused for the same reason: rename one of them.
- **A hand-written `webda.module.json`** must have the `$schema` written by the compiler and only name files of its
  package, or `node_modules/<package>/<path>` for a dependency its `package.json` declares (`INVALID_MODULE`).
- **In the tests**, an application folder under `node_modules` fixtures needs a `package.json` declaring the fixture
  packages, and each of them its own `package.json`. `filterModule()` of a test application can still refuse some of the
  declared modules.

## Nested routes and required parents

- **The parents of the URL are compared.** `/companies/{pid.0}/users/{uuid}` answers `404` for a user of another
  company: get, update, patch, delete, model actions and behavior actions, at every level of the URL. The parent id used
  to be ignored: a client that puts a placeholder there must send the parent of the object. A list under parents that do
  not follow each other is empty.
- **A required parent cannot be left out.** A create without the `ModelParent` attribute, or an update that empties it,
  is a `400` on every transport. Declare the attribute optional (`parent?: ModelParent<Folder>`) when an object may have
  none, or set it in `prepareCreate`. The objects already stored without parent are still read by the other transports,
  but no REST route finds them: give them a parent with an update.
- **A `@readOnly` parent** is accepted from the nested URL on create: it was refused as an unknown property.
- **`@webda/sdk`** calls an object under the parent it was loaded with until a change of parent is saved. Update the
  client with the server when it moves objects.

See [Nested routes and parent models](../Modules/models/Permissions.md#nested-routes-and-parent-models).

## Command line

`webda` runs the application and `webdac` (from `@webda/compiler`) compiles it. The commands and options of Webda 3 below
were removed; `webda` names the replacement when it receives one of them:

| Webda 3                             | Webda 4                                                                                             |
| ----------------------------------- | --------------------------------------------------------------------------------------------------- |
| `webda build` (compile)             | `webdac build`. `webda build` only runs the build hooks of the services                             |
| `webda config -d <name> <file>`     | `webda -d <name> package --configOnly --output <file>`                                              |
| `webda config-encrypt <file>`       | `webda config encrypt --file <file>`                                                                |
| `webda launch <Service> <method>`   | none: declare the method with `@Command` or `@Operation` and call it by its command name            |
| `webda operations <file>`           | `webdac build` writes `.webda/operations.json`                                                      |
| `webda rotate-keys`                 | `webda crypto rotate`. The `CryptoService` also rotates its keys by itself, every `autoRotate` days |
| `webda stores`                      | none                                                                                                |
| `--notty`                           | `--no-tty`                                                                                          |
| `--log-level <level>`, `--logLevel` | the environment variable `LOG_LEVEL=<level>`                                                        |
| `--no-compile`, `--noCompile`       | none: `webda` does not compile the application                                                      |
| `--app-path <folder>`               | run the command in the folder, or set `WEBDA_APP_PATH=<folder>`                                     |

**An argument that a command does not declare is now an error.** `webda` ignored unknown options and extra positional
arguments: a script passing a stale one ran with another meaning and exited with `0`. It now exits with `1` without running
the command. Run your scripts once, and check the ones that pass a file as positional (`webda openapi openapi.json` is
`webda openapi --output openapi.json`). See [Unknown arguments](../Modules/core/CLI.md#unknown-arguments).

`-d <name>` selects the deployment before and after the command: `webda serve -d production` applies it, where the first
versions of Webda 4 ignored it.

## Key files are not packaged

`webda package` and the container, Lambda and Azure packages no longer contain the usual key files: `keys.json`, `.env*`,
`.npmrc`, `.netrc`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `id_rsa`, the `*.pem` that hold a private key, the JSON key of a Google
service account… An application that reads one of them from its package must get it from the platform at
runtime, or name it in the `files` of its `package.json` or in the `keyFiles` package option. A link that leaves the
application stops the packaging, and a file that only its owner can read is not made readable by everybody. See
[Files left out of a package](../Deployments/Deployments.md#files-left-out-of-a-package).

If a package made before contains such a file, replace the keys: whoever could read the package has them.

## YAML configuration files

The aliases (`*name`) and the merge keys (`<<`) of a YAML file were ignored without a message: a service with
`operations: *ops` ran with the default value, every operation. They are now resolved, so **a parameter that had no effect
applies after the upgrade**. Look for `*` and `<<` in your YAML files.

`webda config encrypt` encrypts a secret that comes from an alias or a merge key where it is written, and `--check` reports
it. A secret whose text is also the name of a key cannot be encrypted: the command fails and names it. Both now refuse a
secret written as a number: put it between quotes.

A file that cannot be read entirely now stops the application, where it was read in part: a syntax error, a key written
twice, an alias without anchor, or a text with braces that is not quoted (`name: {{ value }}`).

A YAML file is now merged like a JSON one: a deployment, a `$import` or a source of the configuration service that set one
parameter of a service in YAML replaced the whole service, and the whole `parameters`, so that `operations: ["Post.Get"]` of
`webda.config` became every operation without a message. The objects are now merged, and the lists of a deployment still replace
the ones of `webda.config`. **The values of the base that a YAML file removed this way apply again**: write in the deployment
the ones you want to change. Look at the result with `webda -d <name> package --config-only -o <file>`.

`toJSON()` on a list or map of a YAML file loaded with `FileUtils.load` returns its value, without the name of its key.

## Strings of the JSON files with comments

In a `.jsonc` file with a comment, `\n`, `\t` and `\u0041` were read as the letters `n`, `t` and `u0041`. They are now read as in
JSON. A string that JSON does not accept, with a line break or `\d`, is refused: write `\n` or `\\d`.

## Patterns with alternatives

`RegExpValidator` and `RegExpStringValidator` compare a pattern with the whole value. In a pattern such as
`https://a\.com|https://b\.com`, this was not true for each alternative: `https://a.com.example.org` was accepted. If you
relied on it, write the longer pattern: `https://a\.com.*|https://b\.com`. The login redirects (`authorized_uris`) and
the CORS filter of `website` do not use these patterns.

`OriginFilter` and `WebsiteOriginFilter` are removed: they also compared their entries with the host of the API, which
accepts the pages of every site. Use the `website` and `csrfOrigins` parameters, or `CorsOriginFilter`.

## Origins of `website` and `csrfOrigins`

- `"*"` in `website` no longer gives `Access-Control-Allow-Credentials`: any site may call the API, without the cookies
  nor the client certificate of its visitor. List the origins that use the session. `"*"` is ignored in `csrfOrigins`.
  See [CORS](../Security/CORS.md#any-origin).
- A `regex:` entry is evaluated in a time proportional to the origin: one with a backreference, a lookahead, a
  lookbehind or a word boundary is ignored with a warning. An `Origin` header longer than 512 characters is refused.

## Binary hashes name the stored content

The hash of a binary is checked wherever a path or an object key is built from it: `CloudBinary._getKey`,
`FileBinary._getPath` and the `attachChallenge` and `complete` actions answer 400 to anything but a hexadecimal string
of at most 128 characters. The hashes computed by Webda (md5) are unaffected. A binary service of yours that extends
`CloudBinary` and names its content differently must build its keys itself.

## Keys of the CryptoService rotate and end

`autoRotate` and `keyLifespan` were documented but had no effect: a key signed and verified for ever. They are now
applied, see [key rotation](../Concepts/Services/CryptoService.md#rotation):

- the current key is replaced when it is older than `autoRotate` (30 days by default). `0` never rotates it, as Webda 3, but
  for the first start, which always replaces the key of an earlier version
- a replaced key verifies no token and no HMAC `keyLifespan` hours after its replacement (720 by default, `0` for
  never): a token or a session that must live longer needs a longer `keyLifespan`
- a replaced key still decrypts until the data it encrypted was encrypted again: schedule `webda crypto reencrypt`
  once per rotation period, or set `retireWithoutReencryption` if the application stores no `EncryptedField`
- `CryptoService.rotate()` no longer fails with `keysFile`: it writes the new key in the file
- `hmac(data, keyId)` throws `Unknown key` for a key that is unknown or past its lifespan
- reading an `EncryptedField` can write to the store, as the system, to encrypt the value with the current key: see
  [what it writes](../Concepts/Services/CryptoService.md#rotation) for audits and read-only replicas. A store of your
  own must implement `compareAndSet`, otherwise its values are only encrypted again when they are written
- `encrypt()` fails when the stored keys could not be read for two `keysRefresh` (2 minutes by default): the key it would
  use may have been removed. Signing, verifying and decrypting go on. Pass `{ shortLived: true }` as third argument for a
  value that is not stored, as a cookie

## Tokens, HMACs and encrypted values of the CryptoService

One symmetric key signed every token, computed every HMAC and encrypted every value, and nothing told their uses
apart. Each use now has its own derived key, see [Tokens](../Concepts/Services/CryptoService.md#tokens):

- what the previous version issued (sessions, tokens, HMACs) is still accepted for the keys created before the upgrade,
  until they end their lifespan (30 days after the upgrade with the defaults). The first start replaces the current key
- the `EncryptedField` values it wrote stay readable with every stored key. `webda crypto reencrypt` moves them to the new
  format: then set `legacyEncryption: false`, as the previous format is bound to no record
- **stop every instance of the previous version before you start the new one**, and back up the `keys` entry of the
  Registry with the encrypted data before: the previous version reads neither the sessions nor the values of the new one,
  see
  [Upgrade and rollback](../Concepts/Services/CryptoService.md#upgrade-and-rollback)
- a key that is not usable is ignored, with an `ERROR` in the logs, and the application does not start when none is left.
  A key is not usable with: a symmetric key that is not the base64 of 16 bytes at least, a
  public key that is not the one of the private key, or a current key whose id has other characters than letters,
  digits, `-` and `_`
- `jwtVerify(token)` only accepts the algorithm, audience and issuer the service is configured with: pass
  `{ algorithm }` to verify a token signed with another algorithm, and `{ audience }` for a token that has one
- a token signed for the session cookie or for a binary link is no longer accepted by a plain `jwtVerify(token)`, nor
  the reverse. Sign your own single-use tokens with `{ purpose }`
- `encrypt()` returns `v2.<key id>.<value>` (AES-256-GCM) instead of a JWT, and `symetricCipher` is only used to read
  the previous values. `symetricKeyLength` under 128 is refused
- an `EncryptedField` value is bound to its model, record and attribute: copying a ciphertext to another record no longer
  works, set the value again. A renamed model needs a `@WebdaAlias`, see
  [Encryption](../Concepts/Services/CryptoService.md#encryption)
- the CSRF value of `@webda/hawk` changes once for the sessions opened before the upgrade
- the Registry keys can be wrapped at rest, and a warning is logged at start when they are not, see
  [Keys at rest](../Concepts/Services/CryptoService.md#keys-at-rest)
- the `local` and `password` configuration encrypters refuse their unauthenticated legacy format: run
  `webda config encrypt --upgrade`, or set `allowLegacy` on the encrypter meanwhile

## Logs

**Credentials and personal data are removed from the logs.** Every log record is filtered before a logger reads it:
the values of keys such as `password`, `token`, `authorization`, `cookie` or `session` in a logged object, and card
numbers, social security numbers, JWTs, `Bearer`/`Basic` credentials, private keys and passwords in URLs in a logged
string, are replaced by a marker such as `[REDACTED:secret]`. What you will notice:

- a value you used to read in the logs is now a marker: add the key to `allowKeys`, or turn the pattern off, in the
  `redaction` parameter of a logger service — see [Redaction](../Modules/core/Logging.md#redaction);
- a key is hidden when the words of a sensitive name are anywhere in it, `customerSsn` or `DB_PASSWORD_PROD`, unless its
  last word describes the secret, `tokenUrl` or `passwordPolicy`. `allowKeys` compares the whole key;
- the `value` of a `{ name, value }` or `{ key, value }` object is hidden when the name is the one of a secret, and
  some lines of numbers are taken for a card number: the [rates](../Modules/workout/README.md#redaction-of-logged-data)
  are documented;
- a `Buffer` is logged as its size, an HTTP request or response as its method, path, status and filtered headers, an
  object with `[util.inspect.custom]()` or `toJSON()` as what it returns, and an object past 10 levels, 1000
  keys or 10000 values, or a string past 16384 characters, is cut with a summary;
- `message.log.args` of `@webda/workout` holds the filtered arguments: a custom logger gets them without change to its
  code, and a test that compares a logged object by identity must compare its content when it holds a sensitive key.

**Text loggers neutralise control characters.** The console and file loggers write control characters visibly (`\r`,
`\x1b`…), and a line feed in a logged string, or in the text of a logged object or error (each line of a stack), starts
a line marked with ` |`. A parser that reads multi-line messages
must accept the marker. What is written with `console.*` keeps its line feeds; write a multi-line message meant for
a person with `useOutput` or `console`, or one line per `useLog` call.

**Log files are created for their owner only** (`0600`, it was `0644`). If another account reads them, set
`"mode": "640"` on the `FileLogger`. Existing files keep their permissions.

**A request is logged as its method and path.** The line of a refused session cookie no longer holds the cookie and
the request, the lines of the HTTP errors no longer hold the query string, and `HttpContext` and the contexts are
logged, and shown by `util.inspect`, as a summary without credentials (`toLog()`). `JSON.stringify()` still writes their
data, credentials included: do not log its result, and read the properties you need to store.

**An async job stores the session and the input only.** The `context` of an `AsyncOperationAction` is now
`{ session, input }`, as soon as the action is created: it was the whole context, with the headers and the cookies of the
request when it came from one. Code that read something else from `action.context` must pass it in the input, and
`getActionOperationContext(action.context, action.system)` gives a context back. The jobs already stored still run. In
the payload of an event sent to a queue by `AsyncEvents`, a context is now `{ session }` and an `HttpContext` its
`toLog()` form.

**The debug service only works during `webda debug`.** It no longer captures requests in an application that merely
declares it, what it captures and the configuration it serves are filtered like the logs, and it refuses to start
with `NODE_ENV=production` unless `allowInProduction` is set on the service. See
[@webda/debug](../Modules/debug/README.md).

## Exclusions of the operations lists

The `!` exclusions of the `operations` of a transport or of the `AuditService` were ignored once the application was
started, and the REST actions of the models ignored the whole list. They now apply: an excluded operation leaves the
transport. Review these lists before the upgrade.

The exclusions of `exposeOperations` in GraphQL now remove the fields of the models too: `!Posts.Query` the list of the
posts, its subscriptions and the relations to them.

## ProxyService

The proxy of `@webda/runtime` is stricter on what it forwards and no longer hides the failures of its backend. See
[ProxyService](../Modules/runtime/README.md#proxyservice).

- A request whose path has a `.` or `..` segment (in any encoding), a backslash, whitespace or `#` gets a 400. Such
  a path was resolved before, and could leave the path of `backend`. So does a path with a `%` that does not start an
  escape (send `%25`), or an encoded control character.
- `Forwarded`, `X-Real-IP`, `X-Original-*` and the `X-Forwarded-*` headers other than `-For`, `-Host`, `-Proto` and
  `-Port` are no longer forwarded to the backend. Override `getRequestHeaders` if it needs one of them.
- `X-Forwarded-Host`, `-Proto` and `-Port` are forwarded with their last value only, the one the application reads.
- The proxy sets `Content-Length` or `Transfer-Encoding` from the body it sends: those of the client, or given to
  `rawProxy` by a subclass, are ignored. The body of a `GET` was not forwarded, its length is not anymore either. A
  body with another transfer coding than `chunked` gets a 501.
- A header whose name only differs from one the proxy sets or removes by its separators (`X_Forwarded_For`) is not
  forwarded.
- A backend that cannot be reached gets the client a 502, where it got an empty 204. `timeout` (30 seconds by
  default) now applies: a backend that has not sent its response headers by then gets the client a 504. Raise it for
  slow backends, `0` removes the limit.
- The hop-by-hop headers of the backend response are no longer sent to the client, nor a `Set-Cookie` of the session
  cookie of the application (set `forwardCredentials` for a backend that manages this cookie).
- WebSocket upgrades under the URL of the proxy are proxied, after the same checks as an HTTP request. A subclass that
  added controls in `proxyRoute` should move them to `authorize(ctx)`, which covers both.
- `HttpServer` answers a request that offers HTTP/2 with `Upgrade: h2c` over HTTP/1.1, instead of giving it to the
  `upgrade` listeners of the server.
- The `handler` label of the `proxy_request_*` metrics is the `url` of the proxy and `host` the origin of the backend:
  they were the proxied path with its query string and the configured backend URL. Update the dashboards that
  grouped by path, and drop the old series.

## CloudEvents receiver and subscriptions

`Webda/CloudEventsReceiver` refuses to start until its configuration says who may post events: `bearerToken`,
`requireAuthentication`, `allowedUsers`, or `allowAnonymous: true` to keep the route open to whoever reaches it (the
former default). See [Who may send events](../Modules/cloudevents/README.md#who-may-send-events).

A subscription built with `SubscriptionMixIn` delivers to an `https` sink of a public address only, without following a
redirection. Override `getSinkPolicy()` for `http` sinks or sinks inside a private network. `protocolsettings.method` is
now applied. See [Subscriptions](../Modules/cloudevents/README.md#subscriptions).

The filters are bounded in size, number and nesting. `LIKE` matches `_` with exactly one character and only matches a
string, with a pattern of at most 256 characters and a value of at most 65536. A function the dialect does not define is
refused, and an expression that fails on an event does not match it instead of throwing. All the filters of a definition
share one budget of work for an event, and do not match when it runs out. See [Filters](../Modules/cloudevents/README.md#filters).

## Email addresses

An email that enters the system is exactly one address. `Ident.normalizeEmail()` threw nothing and returned the value
trimmed and lower-cased; it now throws `InvalidEmail` (`INVALID_EMAIL`, 400) unless the value is a single
`local@domain`, and returns the domain in ASCII (IDNA) form. Registration, email verification and the invitations by
email answer the same error. The accounts you already have keep working:

- The email of another provider (Google, OIDC...) that is not a single address is dropped, the user is still identified
  by the id of the provider. With `allowedEmailDomains`, the sign-in is refused like one without an email.
- An email ident stored under a value that is no longer accepted still logs in with that value, and its v3 record is
  upgraded under it. Its owner gets no recovery mail: create an ident of the right address for them, verified, and
  delete the old one. With `allowedEmailDomains` on the email provider, its login is refused.
- An ident of an internationalised domain stored in its Unicode form is found under both forms, there is nothing to
  rename.
- `Auth.Idents` and `Auth.Unlink` skip, with a warning, a v3 ident that cannot be upgraded.

What to change:

- `Webda/Mailer` reads each string of `to`, `cc`, `bcc`, `from`, `sender` and `replyTo` as one mailbox: replace
  `to: "a@example.com, b@example.com"` by `to: ["a@example.com", "b@example.com"]`. See
  [Addresses](../Modules/core/Mailer.md#addresses).
- `AbstractMailer.handleNotificationFor()` answers `false` for a user whose email is not a single address.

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

## Invitations

The [`InvitationService`](../Modules/runtime/InvitationService.md) changes:

- An invitation to an address belongs to the user who **verified** this address, at the time of the answer. Webda 3 gave
  it to whoever registered with it. Users who did not verify their address do so before they accept.
- The model must implement `canInvite(inviter, metadata, current?)`, or the service does not start. It is called when the
  invitation is sent and when it is accepted: return `true` only when the inviter can give this `metadata`. It is also
  asked before a pending invitation is replaced or removed, with the metadata of this one: `403` when refused.
- **The pending invitations must be hidden from clients**, or the service does not start: everybody who could read the
  object received the invited addresses. Declare both attributes on the model, with the names of your configuration
  ([full example](../Modules/runtime/InvitationService.md#model)):

  ```typescript fragment
  /** @serverOnly */
  membersPending: Record<string, any> = {};
  /** @serverOnly */
  membersPendingRevision: number = 0;
  ```

  `membersPendingRevision` (`revisionAttribute`, `<pendingAttribute>Revision` by default) is new.

- `multiple: false` is refused at startup: a user could accept several invitations with it. Remove it, and to
  keep one membership, remove the user from the other objects in a listener of `Invitation.Accepted`.
- An invitation to an address that the user had not proven appears in their list the next time they log in with it, or
  link it, no longer when they register. An address verified during a session shows its invitations after the next login;
  they can be answered before.
- The entries that Webda 3 wrote in the `invitationStore` are not read: delete them.
- An ident is `<providerUid>:<provider>` (`jane@example.com:email`), no longer `jane@example.com_email`. Others are
  answered `400`.
- **Pending invitations of Webda 3 cannot be accepted**, as they do not tell who invited: send them again. They are
  still listed, and removed with `DELETE`.
- An ident is always pending as `ident_<ident>`, also when it has an account: it was `user_<uuid>`, which told the
  inviter about the account. A pending invitation is stored with its inviter; the `GET` route still returns the metadata.
- `metadata` is required to invite. An answer without invitation, or a second one, is a `410`: it was a `204` for a user
  who could read the object.
- `attribute` must be a map by user uuid: the ACL of a model is now a list, it cannot be used.
- The template receives neither the email and avatar of the inviter nor the whole object: `model` has its `uuid` and the
  `mapFields`. Texts written by users are cut to 60 characters and hold no link. The
  `notification` of the request is limited to the `notificationFields` parameter. `registered` is `false` when the
  address has no proven account.
- Notifications are limited per address and per inviter, and a request to 50 invitations: see the `max...` parameters.
- `Invitation.Sent` and `Invitation.Removed` list in `idents` what was not matched with a user, in the new form.

## BinaryModel and ClusterService

- The `data` of a [`BinaryModel`](../Modules/runtime/README.md) is uploaded by every write, `create()`, `patch()` and
  the references included, before the object is stored. It is replaced as a whole: `incrementAttributes()`,
  `updateMany()` and the operations on a collection are refused on it. An object that still holds its data keeps
  working, and its data moves to the binary with the next write of the data.
- The `ClusterService` only forwards, and accepts, the events of the stores and those listed in `getClientEvents()`,
  that is static on a model.
- The messages of the `ClusterService` are signed with the keys of the `CryptoService`, and ignored without a valid
  signature: all the instances must share these keys, and their clocks must not differ by more than 30 seconds
  (`messageWindow`). An instance that signs and one that does not cannot read each other. The upgrade needs no option, as
  [every instance is stopped](#upgrade-in-order). `"acceptUnsigned": true` accepts both forms, for another program that still
  publishes unsigned messages: whoever can publish on the pub/sub is trusted meanwhile, and the service warns at the start.
  It will not be in the next major version.
- The `emitterId` of the `ClusterService` is the one of the process, new at each start, and no longer the id of the
  machine: two processes of one host now receive the events of each other.

## Leader leases, AMQP and SQS messages

These changes came between two release candidates of Webda 4: check them when you upgrade from an earlier one.

### Kubernetes Lease of the crons

With a cluster service, `CronService` no longer follows the lease of the application: it has its own,
[named `cron`](../Modules/core/Cluster.md#named-leases), that only the replicas running `CronService.run()` compete for. For
`KubernetesClusterService` it is another Lease object, `<leaseName>-cron` (`leader-cron` by default), and a
`MigrationStore` with `autoStart` takes `<leaseName>-migration-<store name>` the same way.

**A Role exported before, when it names its Leases, names the one of the application only.** The replicas that run the crons cannot read the
new Lease: no cron runs, and they log `Cannot acquire or renew the cluster lease leader-cron` as an `ERROR` at each
`renewInterval`. Before you deploy the new version, export the rights again with `webda kubernetes rbac export` and
apply the file: it names the Lease of the application and those the configured services declare.

- A service of your own that leads with a named lease (`whenLeader(fn, stop, { lease: "reports" })`) lists it in
  `getLeaderLeases()`, or the export does not know it.
- An operation run by a cron that checked `useCluster().isLeader()` checks the lease of the application, which
  another replica can hold: use `isLeader("cron")`.
- `StoreClusterService` needs nothing: each named lease is one more entry of the Registry.

### `acquireOrRenew` and `release` of a `ClusterService`

A cluster service of your own now holds one lease per name. The two methods receive the lease they are called for,
as `getLeaseName()` returns it (`leaseName`, or `<leaseName>-<name>`):

```ts no-check
// Before
protected acquireOrRenew(): Promise<boolean>;
protected release(): Promise<void>;
```

```ts fragment
// After
class MyClusterService extends ClusterService {
  protected async acquireOrRenew(lease: string): Promise<boolean> {
    return this.backend.acquire(lease, this.getInstanceId());
  }

  protected async release(lease: string): Promise<void> {
    await this.backend.release(lease, this.getInstanceId());
  }
}
```

**An implementation that does not take the argument still compiles**, and answers for a single lease whatever the one
asked: the replica that leads the application would also lead the crons without running them, or the reverse. Key
what you store by `lease`.

### AMQP: confirmed and persistent messages

`sendMessage()` of `AMQPQueue` and `AMQPPubSubService` used to return as soon as the message was written to the
socket. It now waits for the confirmation of the broker, and the messages are persistent:

- `await sendMessage()` takes a round trip to the broker, and **rejects** when the broker refuses the message or when
  the connection is lost before the confirmation: handle the rejection, the message may not be in the queue. While the
  service reconnects it fails with `AMQP_NOT_CONNECTED`.
- A sender that published many messages without waiting for each one now waits for them: send them in parallel
  (`Promise.all`) rather than one after the other to keep the rate.
- Persistent messages are written to disk by the broker when the queue is durable: they survive its restart, and cost
  more than the transient ones.
- `"confirm": false` and `"persistent": false` restore the former behaviour, one by one.
- Each message of an `AMQPQueue` has a `messageId`. With `push`, the delay before a message that failed is delivered
  again follows the failures of that message, no longer those of all the messages of the consumer.
- A message that cannot be read is given back to the queue after the `workerDelayer` delay while polling too
  (`push: false`): it used to stay unacknowledged until the channel closed.

See [the module page](../Modules/amqp/README.md).

### SQS FIFO: equal messages are all delivered

For a FIFO queue, `SQSQueue.sendMessage()` set the hash of the content as `MessageDeduplicationId`: SQS dropped,
without an error, a message equal to another one sent in the five minutes before. The id is now unique per call, so
**two equal messages are two deliveries**; the retries of one call by the AWS client still send the same id.

If you relied on SQS to drop the repeated messages, make the consumer idempotent, or leave the repetition out before
you send. The content-based deduplication of the queue itself does not bring it back, since a message that has an id
is not compared by its content.

### Dead-letter queue of a queue

`deadLetterQueue` is checked when the service starts: a name that is not a queue service, or that leads back to the
queue through the dead-letter queues of the others, stops the start with an error naming the chain. Both used to show
only when a message was moved. See [Queues](../Modules/core/Queues.md).

### Google Cloud queue

- An error of the subscription of `GCPQueue.consume()` (the subscription was deleted, the credentials are
  refused) rejects the promise of the consumer, after an `ERROR` log: it used to end the process as an uncaught error.
  Await the consumer, or handle its rejection, to restart it.
- In `receiver` mode, `receiveMessage()` answers without a message that cannot be read, and gives it back to
  Pub/Sub. `messageFailed(receipt)` is public: call it for a message you received and could not process, or nothing
  else is received until its lease ends. `deleteMessage()` of a message that is not held throws an explicit error.

### Async actions left `QUEUED`

The scheduler of an `AsyncJobService` sends again the message of an action that is still `QUEUED` after
`relaunchDelay` (10 minutes, doubled each time): an action whose launcher stopped before the message was sent is
launched instead of staying queued forever. With a queue where the messages usually wait longer, raise it, or the
queue receives messages that launch nothing. The scheduler also launches the scheduled operations
(`PUT <url>/{operationId}?schedule=`), which it did not read, and every scheduled action whose time has come instead
of the first page. See [Launch and retries](../Modules/async/README.md#launch-and-retries).

## Stop of the consumers and the crons, queue locks and retries

### A cancelled consumer waits for its messages

Cancelling the consumer of a polled queue (`consumer.cancel()`, SIGINT or SIGTERM of a command that consumes a
queue, such as `webda async worker`) used to stop its next receives only: the callbacks in progress went on while
the application stopped its services. The cancel now waits for them, and for the deletion of their messages, for
the `stopTimeout` application parameter at most (30 seconds by default). `CronService.stop()` waits the same way for the cron runs in progress.

- A worker takes up to `stopTimeout` longer to stop while a message or a cron is being processed, before the
  services, then the stores, have `stopTimeout` each to stop: 90 seconds in all at worst with the default. Give the
  process that time (`terminationGracePeriodSeconds` on Kubernetes, 30 seconds by default), or lower `stopTimeout`.
  See [Health and graceful stop](../Deployments/Production.md#health-and-graceful-stop).
- A message that a receive returns once the queue service is stopping is not processed anymore: it is given back
  to the queue, or delivered again after its visibility timeout.
- `CancelableLoopPromise` of `@webda/utils` stops its iterations before it calls its `onCancel` hook, where it used
  to call the hook first: a hook can wait for the iteration in progress, and no other one starts meanwhile.
- A queue of your own that overrides `consumerReceiveMessage` receives the state of the consumer as a third
  argument: pass it on to `super`, or its messages are not waited for.

See [Stop of a consumer](../Modules/core/Queues.md#stop-of-a-consumer).

### Google Cloud queue: subscription errors

- In `receiver` mode an error of the subscription was only logged, and `receiveMessage()` waited forever. The
  receive in progress is now rejected with the error, and the next call opens the subscription again: handle the
  rejection in the loop that calls `receiveMessage()`.
- A consumer rejected by a subscription error leaves the subscription: call `consume()` again to restart it. The
  consumer restarted that way used to process each message twice.
- A failed message is given back to Pub/Sub without any delay: set a retry policy on the subscription, see
  [Pub/Sub queue](../Modules/gcp/README.md#pubsub-queue).

### AMQP: the delay of a failed message has a maximum

With `push`, the delay before a failed message is requeued doubles at each failure of the message: it had no limit,
and a message that failed 15 times waited more than 4 hours in its consumer. `maxRetryDelay` bounds it, 5 minutes by
default. Raise it if you relied on longer delays, or use a linear `workerDelayer`.

### FileQueue: one lock per delivery

A `FileQueue` locks a message with a file per delivery, `<message>.json.lock.<n>`, where it had one
`<message>.json.lock` and counted the deliveries in `<message>.json.deliveries`. Two receivers could get the same
message when its lock expired while a third one was reading the folder.

- **Stop every process that receives from a folder before you upgrade them**: a former version does not see the new
  locks, and takes the messages the new one holds.
- A message that was locked when you upgrade is delivered once more, and its count of deliveries starts again. The
  files of the former version are removed with their message.
- A subclass: `releaseExpiredLock()` is gone, `oldestMessage()` returns the message with the number of its next
  delivery, and `lockExpired()` is false for a lock that is gone.

### Async actions: scheduler and duplicate messages

- The scheduler launches the due actions a page of 100 at a time, where it read all of them before the first launch.
  It also reads `AsyncAction`, for the actions of your application that are neither a service method nor an
  operation: one that was `SCHEDULED` or left `QUEUED` in the store of `AsyncAction` is now launched.
- Its queries filter on `status` with `scheduled`, `__relaunchAt` or `_lastJobUpdate`: index them, see
  [What the scheduler reads](../Modules/async/README.md#what-the-scheduler-reads).
- Nothing removes the actions, and each tick of a cron writes one. The new `retention` parameter makes the
  scheduler delete the ones that ended; it is `0` by default, which keeps them.
- The message the scheduler sends again for an action left `QUEUED` has a `relaunch` number. When it arrives while
  the job is in progress, launched by the first message, it is acknowledged: it used to fail with
  `is in progress in another worker` at each delivery, until the end of the job or the dead-letter queue. Upgrade the
  workers before the schedulers: a worker of the former version ignores the number.
- A subclass: `launchScheduled()` and `relaunchQueued()` return whether the action left the query of the scheduler.

## Connections to PostgreSQL

Opening a connection to PostgreSQL, for a store, a queue or a pub/sub, fails after 10 seconds instead of waiting for the
server. Set `connectionTimeoutMillis` in `postgresqlServer` for another limit, `0` for none. Set on a pool, it also limits
the wait for a connection in use.

## Protected attributes

`save()`, a `PUT` and a GraphQL update still write the whole object, except the attributes that the model lists in
`static WriteProtectedAttributes` and that did not change since the object was read: what another request wrote there
meanwhile stays. A model without a list writes what it wrote before. See
[Protecting attributes from an older copy](../Concepts/Stores/Repositories.md#protecting-attributes-from-an-older-copy).

`User`, `SimpleUser` and `Ident` have a list, and the invitation service adds its attributes to the ones of its model:

- a class of yours that extends them and has its own balance, right or counter should add it to the list;
- a correction that your `load()` makes on a listed attribute, such as an email put in lower case, is no longer stored by
  the next save: a query keeps missing the record until the attribute changes. To store it, or any listed attribute that
  did not change, call `markChanged(object, ["email"])` before `save()`.

Writes on an account are refused when another request made them obsolete:

- the second factors and the encryption keys of a user have a server-only `__revision`, changed by each write. A second
  factor code or a recovery code sent twice at the same moment is accepted once;
- `User.Mfa.Enroll`, `User.Mfa.Challenge`, the writes of `User.Keys` and `User.Password.Change` can answer 409: read the
  user again and retry;
- a password change (`Auth.Password.Change`) also answers 409, and changes nothing, when the encryption keys of the user
  were changed by another request meanwhile;
- a recovery link is refused (`TOKEN_INVALID`) when the password was set since it was sent, even at the same moment;
- code that changes `user.mfa` or `user.keys` itself and saves the user must also set a new `__revision`, or a request
  that read the previous value can write over it. `mfa.reset()`, `keys.archive()` and `keys.restoreArchive()` do it.

## Saving an object in SQLite

The save of an existing object writes what its `toJSON()` gives, like the creation and the other databases. It wrote the
attributes as they are: a value that `toJSON()` seals was stored in clear, and a changed date was not stored. Save again
the objects of such a model.

## Password checks

Passwords are hashed with scrypt instead of bcrypt. The stored bcrypt hashes are still verified and are replaced at the next
login of each user. An earlier version of the application cannot verify a scrypt hash: it would refuse the users who
logged in, registered or changed their password on the new version. To be able to go back:

1. deploy with `hashing: { "algorithm": "bcrypt" }` on the email provider: the new version then writes bcrypt hashes only;
2. once you no longer plan to go back, remove the option: the hashes are replaced at the next
   login of each user.

If scrypt hashes were already written, set the option and let the users log in once on the new version before you go
back: their hash is replaced by a bcrypt one. The others need a password recovery on the earlier version.

Code that reads `password.__hash` with `bcrypt` must call
`user.password.verify()`.

`throttle` keeps its options with another meaning: after `failedBeforeDelay` failures an account is not locked for
`lockout`, a delay starting at `delay` (1 s) doubles up to `lockout`. The failures are counted per client address, so set the
`trustedProxies` of the `HttpServer` behind a reverse proxy. For a fixed delay, set `delay` to the value of `lockout`. The `throttle`
of the second factors works the same way. See [Login throttling](../Security/Authentication.md#login-throttling).

- **Map `Webda/LoginAttempts`** to the store of your idents, with its table, collection or index when the store needs
  one. The failed logins are counted there for every email, with or without account, and no longer in `_loginAttempts`
  and `_lastLoginAttemptAt` of the ident: the counts start again after the upgrade. Left in memory, each instance gives as
  many attempts; that only suits an application with one instance.
- A login or registration sets a `webda-device` cookie, which only recognizes the browser for the throttle. List it with
  your strictly necessary cookies, and set `deviceCookie.sameSite` to `"none"` if your session cookie needs it.
- `Auth.Email.Register` can answer 429: the registrations of one address are counted.
- `Authentication.LoginFailed` is also emitted, with `throttled: true`, for some attempts refused without checking the
  password. `user` is then undefined when the attempt is refused before anybody looks for the account.
  An application that alerts the owner of an account must do it on the failures before, which have the `user`.
- A login may answer 503 (`PASSWORD_BUSY`) when too many password checks are waiting.
- `User.Password.Change` is throttled: it can answer 429. A model of yours that holds a `Password` without extending `User`
  must declare `_passwordAttempts: number = 0` and `_lastPasswordAttemptAt?: number`.

## Status reports of the async jobs

The signature a job sends with its status reports (`X-Job-Hash`) now covers the job, the body and the time of the
request, and is accepted once. A job built on an earlier version is refused: let the running jobs end before you stop the
earlier version, and deploy the runners with the orchestrator.
A job that is not a Webda process must sign as described in
[Status hook](../Modules/async/AsyncActions.md#status-hook), and send its reports one after the other.

The answer of the hook has no `__secretKey` anymore, and the `context` of an operation only in the answer to the report
that starts the job. An unknown job answers 403 like a wrong signature, where it answered 404. `AsyncJobService.HMAC_ALGO`
is removed, and `getHeaders(jobInfo, body)` takes the body it signs.

## Offline sync follows the model

A mutation pushed with `Sync.Push` now goes through what the operations of the model do: a create checks that the
caller may read the parent and calls `prepareCreate(context)`, a patch that moves an object checks the new parent, and
the writes are made by the `patch()` and `delete()` of the model, so their overrides apply (a model that archives on
delete keeps its row). A push that attached an object to a parent the caller cannot read is now rejected with
`NOT_FOUND`.

`Sync.Pull` does not list the key of an object the caller may not read in `evicts` anymore, whether it changed or was
deleted. **Add `getTombstoneAttributes()` to every synced model**: it returns the names of the attributes that
`canAct(context, "get")` reads (`["_user", "public"]` for the permission of an `OwnerModel`, `[]` when it reads none).
Without it, clients are not told that an object was deleted and keep it until they resync; the service logs a warning at
start for these models.

Clients now resync at least once every `resyncInterval` (`1d` by default). The cursors of the former version are
accepted: these clients resync at random times within the first interval after the upgrade. Expect these extra reads, up
to two resyncs per client and per day. See
[What is kept of a deleted object](../Modules/offline/README.md#what-is-kept-of-a-deleted-object).

## `webda sdk generate`: the tools have a pinned digest

The tools that generate a client in another language (`openapi-generator`, `buf`, `protoc`, `grpc-java`) were verified
with a checksum downloaded from the same place as the tool. They are now compared with a SHA-256 that does not come
with the download: the one in the sources of `@webda/sdk` for the tested versions, the one you give for another
version.

- A `toolVersions` entry that is not the tested version needs its digest: `"7.12.0"` becomes
  `"7.12.0@sha256:<digest of the file>"`, with one digest per platform when the clients are generated on several.
  Without it the generation fails and says so.
- A tool already in the cache is checked too: one that was downloaded by an earlier version and is not the expected
  file is refused, remove it from `~/.cache/webda/tools`.

## Lower defaults that were too open

- **`Strict-Transport-Security` of the Lambda and Azure function servers** is now the one of every server,
  `max-age=15552000`, and is not sent to `localhost`. They sent `max-age=31536000; includeSubDomains; preload`, which
  commits every host of the domain to HTTPS and asks browsers to ship that rule: an application that wants it sets the
  header itself.
- **`DebugMailer` and `DebugSmsSender` refuse to start with `NODE_ENV=production`**, and keep the last 100 messages
  instead of all of them. Configure a real sender, or set their parameter `allowProduction` when the deployment must
  send nothing.
- **A `public` `OwnerModel` object** opens `download`, `downloadUrl`, `get` and `getUrl` to anyone on its `Binary` and
  `Binaries` attributes only. These action names were open on every behavior attribute of the object.

## Jobs check the session that launched them

`@webda/async`:

- A job launched by a user runs with the session of that user, stored when the job was launched. Only the deletion of
  the user was checked when the job ran. The session is now checked again: a job whose caller logged out, was revoked
  or changed its password since ends in error, `The session that launched the action is over`. A job that must
  outlive the session of who asked for it has to run as the system (a `@Cron`, or an action launched by the
  application itself).
- `?schedule=` of `PUT <url>/{operationId}` must be a timestamp in milliseconds, at most `maxScheduleDelay` ahead (30
  days by default): `400` otherwise. Any value was stored, and one that was not a number left an action that was
  never launched. `scheduleAction()` refuses a timestamp that is not a number.
- The status hook only takes the statuses a job reports (`RUNNING`, `SUCCESS`, `ERROR`), and nothing for a job that
  succeeded (`409`): a job that reported a success and is run again without being launched again is refused.

## Recovery codes are longer and stored salted

The recovery codes of the `MFA` behavior are now `xxxx-xxxx-xxxx-xxxx` (80 random bits, they were `xxxxx-xxxxx`, 40
bits) and each is stored as a digest with a salt of its own, instead of a plain SHA-256 that anybody reading the
stored values could reverse by trying every code.

- The codes already issued are still accepted: nothing to migrate, nobody is locked out. They stay as weak as they
  were against a reader of the stored values, until the user generates new codes (`mfa.recoveryCodes`). To end them
  earlier, remove the entries of `__recoveryCodes` that do not start with `$rc1$`.
- A form that validates the format of a recovery code must accept the new one.
- `hashRecoveryCode(code)` returns a different value at each call: compare a code with `MFA.consumeRecoveryCode`, not
  with the stored value.

## Direct uploads have a size limit

- `maxUploadSize` of the binary services defaults to `"100 MB"`: it had no default, so a direct upload had no limit
  but the one of the bucket. With a limit, the challenge must announce the `size` of the content (`400` otherwise,
  `size is required`), and a larger one is refused. Set `maxUploadSize` to what your application accepts.
- The upload route of `FileBinary` checks the token before it reads the body, and reads it up to the smallest of
  `maxSize`, `maxUploadSize` and the announced `size`: a longer body is refused with `413`, a body that does not have
  the announced size with `400`. It accepted any size up to `maxSize` and stored the size it received.
- A challenge of `FileBinary` no longer creates the folder of the announced hash: the upload creates it with the content
  it verified, so announcing hashes stores nothing. The upload route no longer answers `412` (`No folder for hash`); a
  valid upload token is enough. Content uploaded for an object that was deleted meanwhile is removed when no other
  object uses it: it stayed in the folder without any usage.

## Binaries are served as downloads

A binary that the framework sends itself (a binary service without download link, like a `FileBinary` without `url`:
`GET /<models>/{uuid}/<attribute>` and `GET /<models>/{uuid}/<attribute>/{index}`) is now answered like the signed
download links: `Content-Disposition: attachment` with the stored file name, `X-Content-Type-Options: nosniff` and
`Content-Security-Policy: default-src 'none'; sandbox`, whatever its type. These headers were missing, and the stored
content type was not sent either.

A page that opened such a URL in a tab or in a frame to display an image or a PDF now gets a download. Embedding the
URL as a resource (`<img>`, `<video>`, `<audio>`, `fetch`) still works. The signed links of GCS Storage and Azure now
download the binary too, as the ones of S3Binary and `FileBinary` did.

The content type is normalised (`video/webm;codecs=vp8,opus` becomes `video/webm; codecs="vp8,opus"`, a parameter that
cannot be parsed is dropped). An upload or a challenge whose content type has no valid `type/subtype` is refused with a
400, and a binary already stored with one is sent as `application/octet-stream`.

A binary sent by the framework has no `Content-Length`: a client cannot display the progress of the download. The size
stored with a binary is the one of its content, no longer the announced one. See [Binary](../Concepts/Services/Binary.md#downloads).

## Mail templates

- `webda react-email build` writes `{{key}}` in `html.mustache` where it wrote `{{{key}}}`: the value is html-escaped
  when the mail is rendered. Build the templates again. A prop that holds html on purpose is named in the
  `UnescapedProps` of the email, see [Precompile mode](../Modules/react-email/README.md#precompile-mode).
- `Webda/Mailer` no longer downloads the stylesheets the html links to, and only inlines a `<link rel="stylesheet">`
  that names a `.css` file of the templates folder. A link to a remote stylesheet (a web font) stays a link in the mail:
  copy the stylesheet into the templates folder to have it inlined. Of `emailTemplateOptions.juiceResources.webResources`
  only `relativeTo` and `links` remain.

## Absent values in the queries

A field that is missing or `null` matches no comparison of WebdaQL. Before, `status != 'draft'` returned the objects
without `status` too, and `count <= 0` matched a `null` in memory but not in a database. This applies to the queries of
every store, to the permission queries of the models, to the subscriptions, to the operation `permission` and to the
conditions of the feature flags.

- To keep the objects without the field, write `status != 'draft' OR status IS NULL`.
- `userId != ''` is now false for an anonymous caller.

An operation `permission` is also evaluated on an empty session while a login waits for its second factor: it refuses what
it refuses to an anonymous caller. The conditions of IAM and of the feature flags do the same.

## Attributes of the `User`

`User` declares two more attributes, `_mfaVerifiedAttempts` and `_lastMfaVerifiedAttemptAt`: a relational store needs
their columns. They count the second-factor attempts of the sessions that already verified one, so that wrong codes sent
with the password alone no longer lock them out.

## Hawk keys and SMS codes

- The Hawk service reads the key on each request: a replaced secret or a deleted key is refused at once on every
  instance. `getApiKey()` lost its second parameter, which was only there to skip the cache, and `checkNonce()` returns
  a promise: update the classes overriding them.
- An entry of `origins` of an `ApiKey` without the `regexp://` prefix is an origin compared exactly, for a signed
  request as for a preflight: it was read as a regular expression by the signed requests, so `https://app.example.com`
  also accepted `https://appxexample.com`. Prefix the regular expressions with `regexp://`, and write the origins as
  browsers send them, without a trailing `/`.
- The patterns of an `ApiKey` are evaluated in a time proportional to the value, and checked when the key is written
  (`400` with the reason): no backreference, lookahead, lookbehind nor word boundary, at most 512 characters, at most 16
  origins and 16 patterns per method. A URL up to 2048 characters is tested, repeated groups are accepted. See
  [Hawk](../Security/Hawk.md#patterns). `compileSafeAnchoredRegExp` is replaced by `compileKeyPattern`, that throws
  instead of returning `undefined`.
- The origins of the keys get no `Access-Control-Allow-Credentials` any more, and a signed request of such an origin
  that carries a cookie is refused, unless it is a `GET` or a `HEAD`: a key is used without the session of the visitor. List an origin that needs the
  session in `website`. See [Hawk](../Security/Hawk.md#origins-and-cookies).
- An IPv6 address in the `whitelist` of an `ApiKey` is that address only: it was read as its `/32`.
- With several instances, set the `nonceModel` parameter of the Hawk service to `Webda/HawkNonce` to reject a request
  replayed on another instance, see [Hawk](../Security/Hawk.md#replayed-requests). It is off by default, since it
  writes one record per request.
- The digest of the SMS codes changed: a code sent before the upgrade is refused, ask for another one.
- An SMS code is sent after the factor is written, by the one request that wrote it: of several `Challenge` (or
  `Enroll`) received together, one sends a code and the others answer `409` without sending, where each of them sent an
  SMS whatever `resendDelay`. A second factor of yours that sends codes gives the sending to
  `mfa.sendOnceWritten(send, undo)` in `startEnrollment` and `challenge` instead of sending there, see
  [Extending SecondFactorService](../Security/Authentication.md#extending-secondfactorservice). Calling
  `SmsMfaService.challenge()` yourself, outside the actions of the behavior, no longer sends anything.

## Client certificates

- **Several CAs.** With several CAs in the `clientCa` of the `HttpServer`, a `CertificateProvider` whose `identityField` is
  `subject.CN`, `san.email` or `san.uri` stops the start until each CA has an alias in `authorities`: the same name from
  two CAs was the same user. With a single CA, or with `fingerprint256` (the default), nothing changes. The renewal
  of this CA with a new key counts as a second CA: before the next start, declare
  `"authorities": { "": ["/certs/ca.crt", "/certs/new-ca.crt"] }`, which keeps the accounts, and use a fingerprint rather
  than a name in `allowedIssuers`.

  The idents already linked by name (`alice:certificate`) belong to the CA that gets the empty alias. The certificates of
  the other CAs become other idents (`partner%2Falice:certificate`): their users link them again with
  `Auth.Certificate.Link`, or are registered again with `autoRegister`. Before that, look for the idents that were linked
  with a certificate of another CA: `__profile.issuer` of an `Ident` is the issuer of the last certificate used to
  link it or to log in. Delete them, otherwise the holder of the same name at the first CA opens the account of the other one. To move
  one instead of linking it again, create the ident with the new uid on the same user.

  ```jsonc
  "CertificateProvider": {
    "identityField": "subject.CN",
    "authorities": { "": "/certs/ca.crt", "partner": "/certs/partner-ca.crt" }
  }
  ```

- **`allowedIssuers`.** With several CAs, a name must be the one of a CA of `clientCa` or `authorities`, and the
  certificate must be signed by it: the name of the issuer alone is not enough. Use the SHA-256 fingerprint for an
  intermediate. It is also wider: the certificates of the intermediates of this CA are accepted too, where only the ones
  that it signed directly were.
- **Header of the proxy.** A request with two `clientCertHeader`, or with certificates that are not a chain, is refused with a `400`. The proxy must remove the one
  sent by the client.
- **Dates.** `verified` is `false` for a certificate outside its dates, the ones forwarded by a proxy included.
- **`http2: false`.** An HTTPS server without HTTP/2 took its requests for HTTP: its cookies are now `Secure`. A `h2c` server
  took them for HTTPS: behind a proxy that terminates TLS, send `X-Forwarded-Proto` and set `trustedProxies`.

See [Client certificates](../Security/ClientCertificate.md#several-cas).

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

## Permissions of the Google Cloud Storage service

The GCS Storage updates the metadata of a stored content when an object starts to use it. Its service account needs
`storage.objects.update` on the bucket, which `roles/storage.objectUser` and `roles/storage.objectAdmin` contain.
Without it, new contents still work, and attaching a content that is already stored fails.

## Removal of a shared content

A content is no longer removed while another object is attaching it, see
[Deleting a model](../Concepts/Services/Binary.md#deleting-a-model). An instance of an earlier version does not follow
this protocol: it can still remove a content that a new instance has just attached. This is one more reason to
[stop every earlier instance](#upgrade-in-order) before you start the new version.

## Principals of the OIDC applications

The applications authenticated by the `OIDCVerifier` of the first versions of Webda 4 shared one list of names: the
principal was the subject of the token, whichever trusted issuer signed it, with a leading `app:` removed and the
unusual characters replaced by `_`. A principal now belongs to its issuer:

- Every trusted issuer with `session: "application"` (the default) declares a `namespace`, unique in the verifier. The
  service does not start without it.
- The principal is `<namespace>/<name>`, and IAM sees `app:<namespace>/<name>`. The name is the `principal` template
  (`${sub}` by default) with nothing removed, and the characters outside `A-Z a-z 0-9 : . _ / @ -` percent-encoded
  instead of replaced.

To migrate, give each issuer a namespace and rename the principals in the `attachments` of the `IAMService`, in the
`IAMPolicyAttachment` objects and in the conditions that read `application.principal`:

| Before                                                      | After                                                                       |
| ----------------------------------------------------------- | --------------------------------------------------------------------------- |
| Webda issuer, `sub: app:orders`, principal `app:orders`     | `namespace: "internal"`, `principal: "${webda_app}"`: `app:internal/orders` |
| `principal: "gha:${repository}"`, `app:gha:loopingz/orders` | `namespace: "gha"`, `principal: "${repository}"`: `app:gha/loopingz/orders` |
| no `principal`, `sub: system:serviceaccount:prod:orders`    | `namespace: "k8s"`: `app:k8s/system:serviceaccount:prod:orders`             |
| a subject with a space, `team a`, principal `app:team_a`    | `app:<namespace>/team%20a`                                                  |

An attachment that is not renamed gives nothing: the application only keeps what its other principals allow
(`app-issuer:`, `app-group:`, `authenticated-app`). What such an attachment **denied** needs your attention, since the
new name of the application does not have it:

- In the `attachments` of the configuration, the application does not start while a policy with a `deny` statement is
  attached to a name without a known namespace. While it runs, the API refuses (`400`) to write a `deny` in a policy
  attached this way. When one is written straight to the store, an ERROR names it and nothing more is allowed until it is
  corrected; the `deny` of the other policies apply. The next start stops on it.
- For a stored `IAMPolicyAttachment`, an ERROR is logged at each build of the policies, and the `deny` statements keep
  applying to the applications that had this name: the name inside the namespace, `<namespace>:<name>`, or the subject.
  Another name, given by a `principal` template you replaced, cannot be recognised: that application is **not denied**
  until its attachment is renamed. Start the new version on a copy of the data to have the list, and rename every
  attachment while the application is stopped, see [Upgrade in order](#upgrade-in-order).
- An attachment whose name starts with one of your namespaces is not reported: with the namespace `acme`,
  `app:acme/orders` is an application of that issuer. Do not choose a namespace that the former names start with.

See [OIDC](../Security/OIDC.md#oidcverifier).

A trusted issuer with `session: "application"` also declares its `claims`, the conditions on its tokens: without them the
application does not start, where it used to accept every subject that the issuer signs, with its `groups`. Set them
(`"claims": { "repository": "acme/*" }`), or write `"claims": {}` for a private issuer that you trust as a whole.

Two trusted issuers with `session: "user"` give the same local user for the same subject. The service does not start with
several of them unless each has the same `userSpace`: set it only when these issuers share their users.

The verifier also reads at most `maxResponseSize` (1 MiB) of a discovery or JWKS document, and stops contacting an
issuer that fails for 5 seconds, doubled at each failure up to 30 seconds.

## Delay of a removed right

- A change of the `IAMPolicy` and `IAMPolicyAttachment` objects is applied by the other instances after 5 seconds
  (`versionInterval` of the `IAMService`) instead of 5 minutes. Each instance reads one entry of the `Registry` at this
  interval: its store has to be shared by the instances.
- When the store of these objects does not answer for 5 minutes (`maxStale`), the operations in the `scope` of the
  `IAMService` are refused until it does, unless it held none of them. The last policies were used without a limit
  before. The health check still answers 200, with `"degraded": true`.
- An unlinked certificate is refused by the other instances after 5 seconds instead of one minute (`cacheTtl` of the
  `CertificateProvider`).

See [when a change is applied](../Modules/iam/README.md#when-a-change-is-applied).

## Subjects accepted by the `CertificateProvider`

A pattern of `allowedSubjects` now has to match the whole subject distinguished name, where it used to match any part
of it: `CN=alice` no longer accepts `CN=alice2` nor `O=Webda, CN=alice`. Write the whole name, or say where the rest
goes: `O=Webda, .*`, `.*, CN=alice`. Inside a value, a comma now reads `\2C` and an equals sign `\3D`, so that a value
is never taken for another attribute: the organization `Acme, Inc` is `O=Acme\\2C Inc` in a pattern, which JSON
writes `"O=Acme\\\\2C Inc"`. A warning is logged for a pattern that does not start with an attribute.

## Services that do not start

Webda 3 logged a service that could not start and served without it, protections included. Webda 4 refuses to start, or
answers `503` on its health check, see
[When a service does not start](../Modules/core/Lifecycle.md#when-a-service-does-not-start). Check before the upgrade:

- **Every entry of `services`**: one with an unknown `type`, a module that does not load or a constructor that throws stops the
  start. The error lists them all: install the package, correct the type, or remove an entry that is not used.
- **`FileConfiguration`**: a missing source stops the start, it was created empty. Create the file, or give a `default` with
  `services` or `parameters` to create it from.
- **Email and OAuth providers**: a missing `mailer`, `redirects`, `client_id` or `client_secret` stops the start, as do two
  providers with the same name. With `verification: "none"`, the email provider still needs `redirects.failure` and
  `redirects.recover`.
- **`OIDCIssuer`** without a `CryptoService` `url`, or with another algorithm than its `jwt.algorithm`; **`Hawk`** with an
  unknown `keyModel`, or without `keyModel` nor `dynamicSessionKey`; **`SyncService`** listing a model that cannot be synced;
  **`CryptoService`** with a `keysFile` that cannot be read; a `MemoryStore` without the key of its `persistence.keyEnv`:
  the start stops.
- **`ResourceService`** without its `folder`: the start stops. A package holds only the `files` of `package.json` when it
  has them: add the folder, `webda package` warns about the ones that are left out.
- **`IAMService`**: a store must hold `IAMPolicy` and `IAMPolicyAttachment`.
- **Probes**: `healthPath` answers `503 {"status":"unavailable"}` while a store or a protection has failed. Use it for the
  readiness only, and `tcpSocket` for the startup and the liveness, see [Probes](../Modules/core/Lifecycle.md#probes): they
  restart the application in a loop while its database is down. On Cloud Run the `KnativeDeployer` now emits a TCP
  `startupProbe`.
- **`init()` can run again**: the one of every service that failed, until it succeeds. Release first what a failed one
  leaves open (a connection, a listener) in `retryInit()`, including what reconnects by itself.
- **Your own protections**: override `isCritical()` in a service that protects without filtering the requests, and throw a
  `WebdaError.FatalInitError` from `init()` for a configuration mistake.

## Request filters

A service filters the requests when its class, **or a class it extends**, implements `RequestFilter`, and accepts origins with
`CORSFilter`. See [Redefining `checkRequest()`](../Security/CORS.md#redefining-checkrequest). Check before the upgrade:

- **A class extending `HawkService`, `ClientCertificateFilter`, `AsyncJobService` or another filter** now filters: it was
  ignored without a message by the first Webda 4 versions, unless it declared the interface again. Requests that passed are
  refused with a `403` when no filter accepts them. Build the application again, then try its public routes.
- **The same class beside another filter** now also **accepts** on its own, as one acceptance is enough: next to
  `HawkService`, a subclass of `ClientCertificateFilter` without `paths` lets every verified certificate in without a Hawk
  signature. Give it `paths`, or remove it.
- **A filter that throws** refuses the request even when another one would accept it: two `HawkService` with separate keys can
  refuse the clients of each other.
- **A `checkRequest()` that redefines the one of such a class** no longer accepts origins unless the class declares
  `implements RequestFilter, CORSFilter`.
- **A service with a `checkRequest()` and neither interface** stops the start: add `implements RequestFilter`, or rename the
  method if it is something else. One that registers itself in `init()` and can fail there for a passing reason must also
  return `true` from `isCritical()`: the application then answers `503` until it is registered, instead of not starting.

## Kubernetes resources

### Fields only the application writes

A [`KubernetesStore`](../Modules/kubernetes/KubernetesStore.md) wrote every field of a model in the `spec` of its
resource. It now stores the fields a client cannot write (`@readOnly`, `@serverOnly`, behaviors and
`getProtectedAttributes()`) in the `status`, and ignores them in the `spec`, with a warning: whoever can write the
resource does not choose them.

For existing resources with such fields in their `spec`:

1. Apply the definitions of `webda kubernetes crd export`. They have the fields in the `status`, and still in the `spec`,
   deprecated, so that Kubernetes keeps their values.
2. **Stop the earlier version, then start the new one** (strategy `Recreate`, not a rolling update), with
   `serverFieldsFromSpec: true` on the store. The earlier version does not read the `status`: running at the same time, or
   if you go back to it, it overwrites the new values and creates again what they name. The
   [operator](../Modules/kubernetes/KubernetesOperator.md) copies the fields of the resources it reconciled before in their
   `status`, and logs how many are left at its start and at each resync. The condition `FieldsCopied` of a resource names its fields.

   The operator does not do it for the models that no operator reconciles, nor for a resource that the earlier version
   never reconciled. Save each of these objects once, else their fields are read as absent, with only a warning in the log:
   `for await (const object of repository.iterate("")) await saveWhole(object)`. For a resource never reconciled, do it before
   the operator starts.

3. Remove the parameter when nothing is left to copy, for every model and in each namespace: each operator only counts the
   resources of its models, in its namespace. The deprecated fields can then be removed from the `spec`.

The steps in another order lose no value of the earlier version: the `spec` keeps them. Until they are copied, the operator neither reconciles nor finalizes these
resources, and `Ready` is `False` with the reason `NotMigrated`; with an older definition, the copy fails and names the
definition. A resource that the API server refuses, an invalid one for example, is tried again and does not stop the
others.

A resource stays `NotMigrated` without the parameter, also when it is deleted. There are two ways out:

- the application did not write the fields that the condition names: remove them from the `spec`. The resource is then
  reconciled, or finalized, without them;
- an earlier version of the application wrote them: set the parameter. **Check the values before**: they are given to
  `reconcile()` and `finalize()`, and a user can have written them to have something else deleted.

While the parameter is on, whoever can write the resources still chooses the values that are not in the `status`: check
them if you do not trust these users. The account of the application needs `get` and `update` on `<plural>/status`, which
`webda kubernetes rbac export` has always given: do not give them to these users.

Creating an object with such a field is two writes, the resource then its status: an operator can see it in between.

### Model of a reconciled resource

The [`KubernetesOperator`](../Modules/kubernetes/KubernetesOperator.md) records the model of a resource in
`status.webdaModel` the first time it sees it, and keeps it: changing the `webda.io/model` annotation afterwards has no
effect but a `ModelAccepted: False` condition. To change the model, delete the resource and create another one. The
definitions must be applied again for the status to keep it, else a warning says so. Two operators must not share a
`finalizer`: a resource that has it is one of its own objects for each of them.

### Validation of the reconciled resources

The operator checks the `spec` of a resource with the input schema of its model, as `POST` and `PUT` do. An invalid one is
not reconciled any more, even when the application wrote it: look for the `InvalidResource` reason after the upgrade. An
invalid resource that is deleted is still finalized. A `@serverOnly` attribute inside an object of the model is not
in the input schema: move it to an attribute of the model itself.

### Errors in the status of a resource

The `Ready` condition had the text of any error of `reconcile()`. It now has a fixed text with an identifier, which the
log of the operator repeats with the error. To tell something to the author of the resource, throw a `WebdaError` with a
4xx status, for example `WebdaError.BadRequest`.

### Rights of the service account

`webda kubernetes rbac export` gave the rights to the `default` account of the namespace, so to every pod without an
account, and the right to update every Lease of the namespace and, with `installCrds`, every definition of the cluster. The
new file has a dedicated account, `webda` unless `--serviceAccount` names another, and names the Lease and the definitions.
**What is already applied keeps the former rights until you remove it.** For an existing deployment, without interruption:

1. Export under another name, `webda kubernetes rbac export --serviceAccount my-app --serviceAccountNamespace <namespace>
--name my-app`, and apply the file. It creates the account. Give it the rights that you had added yourself to `default`: the file
   has the ones of the stores, operators and `KubernetesClusterService`, not the `create` and `delete` on
   `jobs`, and the `create` on `secrets`, of a `KubeRunner`.
2. Set `serviceAccountName: my-app` on the pods of the application, its CronJobs included
   (`cronExport --serviceAccount my-app`), and wait for the new ones.
3. Delete the former objects: `kubectl delete rolebinding,role webda` in each namespace of the former file, and
   `kubectl delete clusterrolebinding,clusterrole webda` when it had them.

With `installCrds: true`, the application fails to start with the new file unless you choose one of these:

- run `webda kubernetes crd install` in a Job with the account `<name>-install` of the file, and remove `installCrds`;
- keep `installCrds`, and export with `--installServiceAccount my-app`: the application can then create any definition.

### Generated manifests

The Service of [`KnativeDeployer`](../Deployments/Knative.md#security), the
[CronJobs](../Deployments/Kubernetes/Kubernetes.md#crons) and the default Job of `KubeRunner` now run as the user 1000,
not root, without privilege escalation nor capabilities, and without the token of the service account when no service of
the application uses the Kubernetes API. Before you deploy:

- An image whose files are only readable by another user, or an application that writes in its folder, needs
  `securityContext` (Knative) or a template of its own (`--template`, `jobResources`), or a volume. This includes the file
  Registry (`.registry` in the folder of the application). The volumes of a CronJob or a Job belong to the group 1000
  (`fsGroup`); see [Knative](../Deployments/Knative.md#security) for a Service.
- The user 1000 may not listen on a port under 1024: use another one.
- An application that calls the Kubernetes API without a Webda service needs `automountServiceAccountToken: true` (Knative)
  or `--automountServiceAccountToken` (CronJobs).
- Knative refuses a different template under the same revision name: deploy from a new commit or with another
  `revisionSuffix`.
- Your own templates are not changed. Copy these settings in them, and quote the schedule of a CronJob.
- `deploy` warns for the variables of `env` that look like secrets: use `secretKeyRef`, and change the ones that were
  readable in the Service.

## Names of the schemas in the OpenAPI document

`webda openapi` now exports a document that the OpenAPI tools accept. The schemas whose name OpenAPI refuses are renamed:
`Blog/Post.publish.input` is `Blog.Post.publish.input`, any other character becomes `_` (`Filters<Number>` is
`Filters_Number`). The schemas keep only the keywords of OpenAPI 3.0: `const` is an `enum` of one value, a type that
accepts `null` is `nullable`. A client generated from the former document has to be generated again.

## Queries on a DynamoDB index, the change log of offline sync, page tokens

**DynamoDB.** A query with `=` on the hash key of a global index that has a sort key reads that index only when it
also compares the sort key: an index does not hold the items without its sort attribute, and they were left out of the
answer. Otherwise the query is a Scan, unless an index on the same hash key without sort key is declared. Declare that
index, or add `AND sortKey IS NOT NULL` to the query when every item has the attribute. A `null` in a key attribute of
an index is no longer stored, as for an empty text: it reads back as missing.

**Offline sync.** `Sync.Pull` reads the change log with one query per model, within the scan limits. A store that
cannot serve `subjectModel = ? AND seq > ? ORDER BY seq` from an index fails the pull with `SYNC_LOG_SCAN` once it
cannot reach an entry within `maxItems` or `maxTime`, where it read the whole log on each pull. Declare the indexes
listed in "The store of the change log" of the offline module, or raise the limits with `setScanLimits`.

**Kubernetes.** A client query whose list is over `maxItems` resources or `maxTime` is refused with a `400`; it was
served in pages after reading every resource. Results without `ORDER BY` come in key order.

**File, Valkey and Kubernetes stores.** The token of a page without `ORDER BY` is the last key read, so an object
deleted between two pages no longer makes the next page skip one. A numeric token issued before is still read.

## Concurrent writes on Cosmos DB and Kubernetes, sorted Cosmos DB queries, the change log without index

**Kubernetes store.** The parameter `maxRetries` is replaced by `conflictTimeout`, in milliseconds (`30000` by
default): a write that meets a conflict is sent again until it is stored, after a random wait that grows, and fails
with the conflict of the API only when the resource still changes after that time. Remove `maxRetries` from the
configuration of a `KubernetesStore`; the `maxRetries` of the `KubernetesOperator` is unchanged. For the query of a
client, the resources listed count in the `maxItems` of that query, which its pages share and list once: a query on
a model with more resources than that is refused with a `400`.

**Cosmos DB store.** A write under an ETag is also sent again until it is stored, within `conflictTimeout` (`30000`
milliseconds by default), where it failed with `UpdateConditionFailError` after 5 attempts. A query sorted on one
field returns the documents with the same value by key, and the ones holding `null` with the ones without the field
(they came after them when ascending): it costs one more query for each page. A page token issued before is still
read.

**DynamoDB store.** A comparison of the sort key of an index with an empty text (`seq > ''`) is applied to the items
of the index; DynamoDB refused the query.

**Offline sync.** The lookup of a pushed mutation in the change log runs within the scan limits. With a store that has
no index on `mutationId`, a mutation is rejected with `BUSY`, and kept by the client, once the log cannot be read
within `maxItems` or `maxTime`, where the store read the whole log for each mutation: declare the index. The service
warns once an hour when a pull or a push made the store read more than half of `maxItems` entries it did not return.

**Stores of your own.** `retryOnConflict()` of `@webda/core` runs a read-modify-write again while another write wins,
bounded by time. `ScanBudget.noteSorted()` records what a store read to sort a query itself.

## Offline sync, GraphQL sockets and MCP: the rules of the operations

**Offline sync.** `Sync.Push`, `Sync.Pull` and `Sync.Snapshot` apply the rules of the model operations they stand for
(feature flags, permission, MFA, authorizers, `dryRun.enforce`) when the model is exposed by a `DomainService`:

- a scoped token needs the model operations in its scope in addition to `Sync.*`, for example
  `Sync.* Task.* Tasks.Query`;
- a refused mutation is answered `rejected` with the code `FORBIDDEN`, a mutation in enforced dry mode with the new
  code `DRY_RUN`; a refused pull or snapshot fails as a whole;
- the audit gets one entry per mutation, and a rule that counts the calls of a model operation (fail2ban) counts the
  pulls and the mutations;
- an authorizer that does not read the input is asked once per operation and per request, not once per mutation.

An application without authorizer, feature flag or MFA rule sees no difference.

**GraphQL.** `limits.sockets` (10000) bounds the open WebSockets and `limits.addressOperations` (1000) the
subscriptions of the anonymous sockets of one client address. Behind a proxy that is not trusted every client has the
address of the proxy: set `trustedProxies`, or raise the limit. A subscription to a streaming operation asks the
authorizers once, where it asked them twice.

**MCP.** `sessionContext()` takes the request and returns an `McpOperationContext`, and `toolAccess()` takes that
context in place of a session. A refused tool call is reported with the transport `mcp` and the address of the
caller.

## WebSocket operations, sync refusals and scheduled calls: one authorization, the events of a call

**WebSocket of a bidirectional operation.** The upgrade is accepted by the call of the operation, once its caller is
authorized: the authorizers are asked once where they were asked at the upgrade and again by the call, and a refused
upgrade emits `Webda.OperationRefused` then `Webda.OperationFailure`. The upgrade answers the HTTP status of the
refusal, where every refusal was a `403`: `401` without the second factor the operation asks, `429` for a caller
fail2ban banned, with the `Retry-After` and `WWW-Authenticate` headers the same refusal answers to an HTTP request.
An authorizer that only refused when `probe` was `false` closed the socket with `4403`: it now
answers the upgrade with `403`.

A node opens at most `webSocketMaxSockets` (10000) of these WebSockets, a new parameter of
`Webda/RESTOperationsTransport`: one more answers `503`.

**GraphQL.** `limits.sockets` counts the upgrades that are still being checked. A subscription to a streaming
operation that fails after `Webda.BeforeOperation` and before its method gives its stream (an object that is missing,
or that `canAct` refuses) answers the error of the subscription, where it opened a stream that ended with the error.

**Offline sync.**

- A mutation whose model operation is refused with a `429` (a caller fail2ban banned) is rejected with `BUSY` in place
  of `FORBIDDEN`, and the mutations after it have no result: the client sends them again instead of parking them in
  `error`, for as long as the ban lasts. The error of such a mutation has `refused: true`, and `retryAfter` (seconds)
  when the refusal set a `Retry-After`: the client does not send the change before that delay (15 minutes at most), and
  does not count these answers with the 5 attempts of a server that had no time. A pull or a snapshot fails with the
  `429`. Another `HttpError` thrown by an authorizer is the error of the refusal, with its message, where it was
  `<Operation> PermissionDenied`.
- `Sync.Watch` asks `<Models>.Query` and `<Model>.Get` of the models of its scopes when it opens, as a pull does: a
  scoped token needs them, and a rule that counts the calls counts them at each connection. They are asked before the
  stream is given: a refused watch is the error of the call on every transport, where a GraphQL subscription opened
  then ended with the error. They are asked again at each renewal of the authorization of the stream (`renewal: true`),
  which ends for a caller that lost the right to read one of its models. `SyncService.watch()` returns a promise of
  the hints: a direct caller awaits it before iterating.
- A model a `DomainService` exposes is written through its operations only: a mutation whose operation is not
  registered (a `delete` on a model whose actions do not include it) is rejected with `FORBIDDEN`, where it was
  applied with the rules of the model. A model no service exposes syncs as before.

**Launch route of `AsyncJobService`.** A refused launch (`PUT <url>/{operationId}`) emits `Webda.OperationFailure`
after `Webda.OperationRefused`, and an operation a feature flag turns off emits `Webda.OperationDisabled`. It answers
the error of the operation: `401` for a missing second factor and the status an authorizer throws (`429`), where both
were a `403`.

`getOperationRefusal(context, operationId, options)` is new in `@webda/core`: `probeOperation` with the error of the
refusal.

## Listeners of the operation events

`callOperation` now waits for the listeners of its events:

- `Webda.BeforeOperation`: every listener is awaited, whatever the time it takes, and one that throws refuses the call
  with its error. A listener that threw to report something of its own, and counted on the error being logged only,
  now fails the operation: catch it in the listener.
- `Webda.OperationSuccess` and `Webda.OperationFailure`: the listeners are awaited for one second at most before the
  caller is answered. A listener that takes longer goes on alone, with a warning.

The `AuditService` no longer keeps its entries in memory: `getEntries()` is removed, read them through the
`AuditEntry` model. An entry also has the `transport` and the `duration` of the call, and its `input` when the service
has `recordInput: true`.

## Operations and configuration: nested calls, schemas, tests

### An operation called on the context of its caller writes nothing

`callOperation(context, "Other.Operation")` called from an operation, with the context of that operation, used to write
the result of `Other.Operation` on the context: it was the answer of the request. It now writes nothing, and the
operation the transport called answers for itself. **An operation that answered through a nested call now answers an
empty body**, without an error.

```ts fragment
@Operation()
async latest(): Promise<void> {
  // Webda 3: the result of Post.Get was the answer. Webda 4: ask for it
  await callOperation(useContext<OperationContext>(), "Post.Get", { writeResult: true });
}
```

- `writeResult: true` writes the result of the nested operation as the answer of its caller.
- `takeResult: result => …` hands it to the caller, which returns its own answer.
- A call with a context of its own (`useSystem()`, a new `OperationContext`) writes on that context, as before.
- A nested operation that streams its result fails without one of these, with an error that names it.

When the result of a nested operation goes nowhere and its caller answers nothing, a warning is logged once for the
two operations: `Operation Blog.Latest answers nothing and drops the result of Post.Get, called on its context`.
Search your logs for it after the upgrade. A caller that does not need the result passes `takeResult: () => {}`.

A call that runs dry hands its `DryRunResult` to `takeResult` when there is one, and writes nothing on the context.

See [Calling an operation from an operation](../Concepts/Operations.md#calling-an-operation-from-an-operation).

### `registerOperation` refuses an unknown schema

`registerOperation()` and `@Operation({ input, output })` throw when they name an input or output schema that the
application does not have: `Operation Blog.Publish: its input schema 'PublishInput' does not exist, build the
application or use "void"`. Such an operation used to be registered without any check of its input. Build the
application (`webdac build`) when the schema is one of yours, and use `"void"`, or no name, for an operation without
input or output.

An `@Operation` method that has parameters and no compiled input schema was registered with `"void"`: it took any
input and received the context. A service of your application in that state no longer starts, with the same advice
(build the application); an action of a model or of a behavior, and a service class defined in a test, log it as an
error.

### The tests check the outputs of the operations

`WebdaApplicationTest` sets the `operationOutputValidation` parameter to `"error"`: an operation that answers
something its output schema does not describe fails the test that calls it, with an error that names the operation,
the schema and the paths. Fix the return type of the method, or the object it returns. To leave a test as it is:

- run its calls in `withUncheckedOutputs()` (`@webda/core/lib/test/index.js`), for a test whose objects or stubs do not
  follow their schema on purpose;
- or set `parameters.operationOutputValidation` to `"off"` or `"warn"` in the configuration that the test returns from
  `getTestConfiguration()`.

An application is not checked unless it sets the parameter, see
[Input and output schemas](../Concepts/Operations.md#input-and-output-schemas).

### A refused configuration is applied again

`Core.updateConfiguration()` resolves with `{ refused: string[] }`, the services that refused their new parameters and
keep the former ones; it resolved with nothing. The `Webda.Configuration.Applied` event has the same `refused`.

The `ConfigurationService` no longer takes a configuration that a service refused for the applied one. It used to: the
refusal was logged once, and the service stayed on its former parameters until the source changed again. It now
applies it again after 1 second, 5 times with a growing delay (`retries`), then at each check, and logs an error that
names the services each time. `getRefusedServices()` lists them. See
[A configuration that a service refuses](../Concepts/Services/ConfigurationService.md#a-configuration-that-a-service-refuses).

### A service that does not stop no longer blocks the shutdown

`Core.stop()` waited for the `stop()` of every service without limit: one that never resolved kept the process alive
until it was killed, and the stores were never stopped. Each service now has the `stopTimeout` application parameter
to stop: 30 seconds by default. After it, an error names the service and the shutdown goes on. Raise it for a service
that needs longer to end its work, or set `0` to wait without limit as before. See
[`stop()`](../Modules/core/Lifecycle.md#5-stop-promisevoid).

## Secrets in the arguments of the operation events

The `arguments` of `Webda.OperationSuccess`, `Webda.OperationFailure` and `Webda.OperationDryRun`, the `input` of an
audit entry, the `DryRunResult` and the `DRY RUN` log mask a secret that is an argument of its own. An operation
receives the properties of its input schema as separate arguments, and only the keys of an object were masked: the
`password` of `login(email, password)`, and an attribute of a model that is marked `@Masked` or named like a secret
in `<Model>.Create`, `Update` and `Patch`, were readable there on every transport.

- An argument whose parameter or attribute is `@Masked`, or is named like a secret (`password`, `secret`, `token`,
  `credential`, `authorization`), now reads `********` or its pattern. A listener that compared or forwarded such a
  value gets the mask; the method of the operation still receives the value.
- A parameter that receives the context of the call reads `"[Context]"`, where the fields of the context were copied
  in the event.
- Audit entries recorded with `recordInput: true` before the upgrade keep the values they were written with: remove
  the `input` of the entries of the operations that take a secret.

`maskArguments(args, model, operation)` takes the operation as a third argument to mask the arguments by their name.
See [Masking sensitive fields](../Concepts/Operations.md#masking-sensitive-fields).

## Core and compiler: stop, relations, lists, actions

### The time a service declares to stop

`Core.stop()` gives each service the `stopTimeout` application parameter (30 seconds by default). A service whose
`stop()` lets its own work end can need as long: the `WorkflowService` gives its running attempts its own
`stopTimeout` (30 seconds too), and the application could stop the stores while they still ran. A service now declares
that time with `getStopTimeout()` (0 by default), and the application waits for it that long and 5 seconds more when
that is over its `stopTimeout`:

- with the defaults the application waits **35 seconds** for a `WorkflowService`, then stops the stores (30 seconds
  more at most). Lower the `stopTimeout` of the application when your platform kills the process sooner (Kubernetes:
  `terminationGracePeriodSeconds`, 30 seconds by default): the services inherit the application parameters, so the
  workflow service follows unless it sets its own;
- a `ClusterService` has `2 * leaseDuration - renewInterval` and 5 seconds more to release its leases: more than 30
  seconds for a `leaseDuration` over 15 seconds with the default `renewInterval`;
- `stopTimeout: 0` still waits without limit;
- override `getStopTimeout()` in a service of yours whose `stop()` waits for running work.

See [`stop()`](../Modules/core/Lifecycle.md#5-stop-promisevoid).

### A cluster lease is released once its `deregisteredFn`s settled

On a clean stop, and when the last registration of a named lease is removed, the lease used to be released while the
`deregisteredFn` of `whenLeader()` still ran: the next leader could start before the work of the former one had
stopped. The lease is now released once they settled, `leaseDuration - renewInterval` later at most (then with the
warning `The callbacks of the cluster lease <name> still run after <n>ms`). **A `deregisteredFn` that returns a
promise delays the takeover by the time it takes**: return one only for what has to end before another instance
starts, and do not wait there for something that needs the next leader. See
[Failover](../Modules/core/Cluster.md#failover).

### The sources go back after a refused configuration

When a service refused a configuration that others accepted, and the sources then went back to the last
configuration every service had accepted, the `ConfigurationService` saw nothing to apply: the services that had
accepted the refused configuration kept it, and `getRefusedServices()` was empty. That configuration is now applied
again, and refused services are reported and retried as for any other one.

### A type that only has the name of a relation type

The compiler recognised a relation by the name of the type of the attribute. It now follows the name to its
declaration: a relation is a relation type of `@webda/models` (`ModelLink`, `BelongTo`, `ModelsMapped`, ...), under
the name it was imported with (`import { ModelLink as Link }`), or an alias that leads to one
(`type OwnedBy<T> = BelongTo<T>`).

**A type of your application that merely has the name of a relation type is no longer a relation**: an attribute
typed with a local `type BelongTo<T> = { id: string }` or with your own `ModelLink` class is a plain attribute, with
no entry in the `Relations` of the model. Import the type from
`@webda/models`, or alias it, when the attribute is meant to be a relation; rename it otherwise, and build the
application again (`webdac build`).

### The Mapper reads an object again after it wrote its lists

Once the `Mapper` wrote the `ModelsMapped` lists of an object, it reads the object again and writes the lists again
when another instance of the application changed it meanwhile. This is one more read of the object for each write
that changes a link or a copied attribute, also with a single instance. When only one instance of the application
writes the mapped objects, turn it off:

```json
{
  "services": {
    "Mapper": { "type": "Webda/Mapper", "readBack": false }
  }
}
```

See [ModelsMapped](../Modules/models/Relationships.md#modelsmapped--copies-of-the-models-that-link-back).

### An action without its input schema does not start the application

An action of a model or of a behavior that has parameters and no compiled input schema was logged as an error and
registered without input validation. It now stops the start, as a service does, when the class is the one the module
of the application imports: `Operation Post.Publish: its method has parameters and the application has no input
schema 'Blog/Post.publish.input' for it`. Build the application (`webdac build`). A class defined in a test, which no
module imports, is still logged only. A first parameter with a default value and a rest parameter now count as
parameters, for the services too.

### `takeResult` is told about a dry run

`takeResult` of `callOperation()` receives a second argument, `{ dryRun }`: `true` when the call was skipped by a dry
run and the first argument is its `DryRunResult`, not what the method returns. A GraphQL read whose operation is
declared `dryRun: "skip"` used to resolve its fields on that report: the field now fails with the `DRY_RUN` code. The
read operations of the models run in a dry run, and are not concerned.

### Extensions of the context during a nested call

An operation called on the context of its caller no longer clears the `event` extension of the context when it
returns: the operation its transport called does. `operationStreaming` and the renewal of the authorization of a
stream stay shared by every call on a context, see
[Calling an operation from an operation](../Concepts/Operations.md#calling-an-operation-from-an-operation).

## Packaged applications, shutdown and consumers

### A packaged application only loads the configured moddas

`webda package` (and the Lambda, Azure Functions and container packagers that use it) writes in the packaged
configuration the list of the service types it uses (`cachedModules.bootCache.activeModdas`), and
`webda config boot-cache` does the same for an application that is not packaged. Such an application imports these
types only: a type that no service of the configuration names is not imported when it starts, so
`application.getModda("<type>")` throws `Undefined modda` for it.

- The types of the services of the configuration are always loaded, whatever the list says: a service added to the
  packaged configuration after it was written (by a packager, or by hand) starts.
- `Webda/RelationIntegrity` and `Webda/Mapper`, which every application runs without declaring them, are always
  loaded. With a package or a boot cache written by a former release candidate they started without their
  parameters: **the delete policies were not applied and the `ModelsMapped` lists were not maintained, without any
  log**. The list of such a package is completed when the application loads, so it does not have to be built again;
  rebuild the lists written meanwhile with `webda mapper recompute`, and delete by hand what a `CASCADE` policy
  should have deleted.
- Core refuses to start (`DEFAULT_SERVICE_WITHOUT_SCHEMA`) when one of these two services has no schema to take its
  defaults from, rather than running it disabled.
- The command line loads the type that declares a command before it runs it: `webda config boot-cache --clear` and
  the commands of a service that is not configured failed with `Undefined modda` once a boot cache was written.
- Code of yours that adds a service to the configuration once the application is loaded calls
  `await application.ensureConfiguredModdas()` before it creates the `Core`, or `await application.ensureModda(type)`
  for one type. Name in `extraModdas` (`buildBootCache({ extraModdas })`) a type it needs at every start.

See [BootCache](../Concepts/Application.md#bootcache-cold-boot-precomputation).

### A boot cache keeps its deployment, and is built again from itself

An application loaded from `.webda/boot-cache.json` had no deployment: `webda -d <deployment> <command of a unit>`
answered `select a deployment with -d`, a command of a unit of another type ran on a default instance without the
parameters of the unit, and `webda -d <deployment> config encrypt` skipped the deployment file. Building the cache
again while one was in use (`webda config boot-cache` twice) wrote a cache that no longer watched the
`webda.module.json` files nor the deployment file, and `webda package` from a cached application shipped the modules
of the development dependencies.

- The cache records its `webda.module.json` files, and the deployment file is read at each start for its `units` and
  `resources`. **The format of the file changed: a cache written by a former version is ignored**, the application
  loads as without a cache. Run `webda [-d <deployment>] config boot-cache` again.
- The cache no longer stores the default persistence key of the `Registry`, the id of the machine that built it, in
  clear text: each machine that loads the cache uses its own id, as it does without a cache. A cache built in an
  image was giving every container the key of the build machine: the registry they persisted with it (`.registry`)
  is not readable with their own key. Configure `Registry.persistence.key` or `keyEnv` when the file has to be shared.

See [BootCache](../Concepts/Application.md#bootcache-cold-boot-precomputation).

### `stopTimeout: 0` of a `WorkflowService`

The services inherit the application parameters, so an application `stopTimeout: 0` (wait without limit) was also the
`stopTimeout` of its `WorkflowService`, where 0 meant no wait: the running attempts were aborted at once when the
application stopped, and ran again once their lease expired. 0 now means the same for both: the service waits for its
running attempts without limit. Set a `stopTimeout` on the service itself to bound that wait.

A `stopTimeout: 0` set on the service only is honoured by the application too: `getStopTimeout()` of a service can
return `Infinity`, and `Core.stop()` then waits for this service as long as it takes, whatever the `stopTimeout` of
the application, before it stops the stores.

### A cancelled consumer is not given the messages received after its cancel

A receive in progress when a polled consumer is cancelled is not waited for. The messages it returned afterwards were
given back only once the queue service was stopping: on SIGINT or SIGTERM the consumers are cancelled before the
services are stopped, so a long poll that returned meanwhile started a callback that nothing waited for, cut by the
stop of the services it used. After a plain `consumer.cancel()` too, the callback was still called once.

The callback of a cancelled consumer is not called anymore. These messages are given back to the queue with the new
`Queue.messageReleased()`, by default as a failed message (`messageFailed()`):

- a `MemoryQueue` delivers them again at once, a polled `AMQPQueue` after its `workerDelayer` delay;
- a `GCPQueue` is not concerned: its consumer is pushed its messages by the subscription, it has no receive in
  progress;
- `SQSQueue`, `ServiceBusQueue`, `FileQueue`, `PostgresQueue`, `SQLiteQueue` and `ValkeyQueue` deliver them once
  their visibility timeout ends, and count the delivery towards `maxDeliveries` (or the redrive policy of the queue);
- override `messageReleased()` in a queue of yours that can make a message visible again at once.

See [Stop of a consumer](../Modules/core/Queues.md#stop-of-a-consumer).

### Pushed consumers wait for their callbacks like the polled ones

Cancelling the consumer of a `GCPQueue` in `consumer` mode left the subscription and waited for nothing: the
callbacks in progress went on while the application stopped its services. Cancelling a pushed consumer of an
`AMQPQueue`, or a subscription of an `AMQPPubSubService`, waited for its callbacks without limit: one that never
ended kept the application from stopping. Both now wait for the callbacks in progress for the `stopTimeout`
application parameter at most (30 seconds by default, `0` for no limit), then log
`messages are still being processed <n>ms after the consumer was cancelled` and go on, as a polled consumer does.
The message of a callback that was left is delivered again by its broker.

The pub/sub services follow, each where its consumer lives:

- `ValkeyPubSub` waited without limit and `GCPPubSubService` for nothing: their cancel waits for `stopTimeout` at
  most. A `GCPPubSubService` consumer keeps its subscription until its callbacks ended, and refuses (`nack`) what it
  receives meanwhile.
- The consumers of `SocketPubSubService`, `PostgresPubSubService` and `SQLitePubSubService` are not cancelable
  processes: their handle is settled as soon as they are subscribed, and its `cancel()` only unsubscribes. Their
  callbacks were never waited for. The `stop()` of the service now waits for the callbacks in progress, for
  `stopTimeout` at most, before it closes its connection: the stores are stopped after it.
- `PubSubService.trackCallback()` and `waitForTrackedCallbacks()` are new, for a service of yours of that kind.

### Signals: `Core.stop()` does all the work

On SIGINT or SIGTERM the command line, and `application.run()`, cancelled every consumer themselves before they
called `Core.stop()`, and waited for these cancels without limit: one that never ended kept the process from
stopping any service until it was killed, and with `application.run()` a cancel that threw skipped `Core.stop()`.
They now call `Core.stop()` only, which cancels the consumers for a bounded time (see below) and always goes on to
the services and the stores.

- A long-running command (`serve`, `worker`) that the stop cancels is no longer logged as
  `Command '<name>' failed Cancelled`, and the process exits with 0.
- `CancelablePromise.cancel()` and `CancelableLoopPromise.cancel()` run their `onCancel` once: another call returns
  the promise of the first, where it ran the hook again and could end before the first.
- `WorkflowService` catches the cancellation of its `syncPubSub` consumer: it was an unhandled rejection, which ends
  the process with the `exit` policy of `ProcessErrors`.

### `Core.stop()` cancels the consumers first

Only the signal handler of the command line (SIGINT, SIGTERM) cancelled the consumers of the queues and the servers
before it stopped the application. A `Core.stop()` called by your code (a test, an embedded application, a Lambda
extension) cancelled nothing, and stopped the queue services beside the consumers and the crons still using them.
`Core.stop()` now works in three steps, each one once the former is over:

1. it cancels the interruptable processes: the ones registered with `registerInteruptableProcess()` and **every
   `CancelablePromise` and `CancelableLoopPromise` of the process** (`Queue.consume()`, `PubSubService.consume()`,
   `CronService.work()`, the HTTP server). A consumer waits there for its callbacks in progress;
2. it stops the services that are not stores;
3. it stops the stores.

- The promise of a cancelled `CancelablePromise` is rejected with `"Cancelled"`: catch it where your code keeps one
  and calls `Core.stop()` itself. A process that runs several `Core` shares these promises: stopping one cancels the
  consumers of the others.
- `CronService` declares with `getStopTimeout()` the time it waits for its runs, and a cancelled consumer is given
  as long: the application waits 5 seconds more than they do, so they report the work they left
  (`<n> cron run(s) still in progress`, `messages are still being processed`) where the application used to log
  `did not stop within 30000ms` at the same instant.
- **Worst case with the defaults** (`stopTimeout` of 30 seconds): 35 seconds for the consumers, 35 seconds for the
  services (a `CronService` or a `WorkflowService` that waits for its work; more for a `ClusterService` with a long
  lease), 30 seconds for the stores, so **100 seconds** when a callback, a service and a store all hang, where it was
  65 seconds. A shutdown where nothing hangs takes the time of the work in progress. Lower `stopTimeout` when your
  platform kills the process sooner (`terminationGracePeriodSeconds` of Kubernetes is 30 seconds by default).

See [`stop()`](../Modules/core/Lifecycle.md#5-stop-promisevoid).

### A class exported as `default` or under an alias does not start without its schemas

A service or a model whose `webda.module.json` is older than its code (an operation whose method has parameters
and no input schema) stops the application at start. The check recognised a compiled class by the name of its
export, so a class exported as `default` or under an alias (`export { MyService as Service }`) only logged the
error and served the operation without validating its input. The class the module imports is now the one that is
checked, whatever its name: build the application (`webdac build`) when the start reports
`its webda.module.json is older than its code`. The classes of the behaviors are not imported by the application:
for them the name of the export is still what tells.

`Application.isModuleClass(clazz)` is new: whether a class is the one an entry of a module imports.

### Async actions: retention, launch of an invalid input

- With `retention`, an action that ended without any status report (no runner for it, a launch that failed for
  good) was kept forever. It is deleted `retention` after it was queued. The query of the scheduler reads
  `__relaunchAt` (when it is a date: a started action has 0) as well as `_lastJobUpdate`: add it to the index of
  your store if you declared one.
- The cancel of the scheduler (`webda async scheduler`, or the worker with `includeSchedulerInWorker`) waits for
  the ticks of the crons and the launch of the due actions in progress, for the `stopTimeout` of the application
  at most: they were left in progress while the stores stopped.
- The scheduler also reads the actions of a model whose ancestor was read before, when `asyncActionModel` is an
  ancestor of `asyncOperationModel`: they were skipped, so these scheduled operations were never launched when the
  two models have their own store.
- An action that another scheduler deleted first is no longer logged as `Cannot delete the ended action`.
- The launch of an operation with an input that is invalid, or that cannot be read, emits `Webda.OperationFailure`
  before it answers `400`, as a call of the operation does.

### `getOperationRefusal` answers `NotFound` for an unknown operation

`getOperationRefusal` returned `Forbidden` for an operation that does not exist or that a feature flag turns off,
where a call of it throws `NotFound`. It returns `NotFound` (`<operation> Unknown`): a transport of yours that
relays its error answers `404` for them, and no longer tells that the operation exists.

## Name of an uploaded file

The direct upload of a binary (`POST /<models>/{uuid}/<attribute>`) reads the name, the media type and the size of the
file from the query: `?name=me.png&mimetype=image/png&size=1024`. They were documented and never reached the action, so
a file uploaded this way was always named `data.bin`. The `Attach` operation of a `Binary` or `Binaries` attribute has
these three optional parameters on every transport, and a generated gRPC client has to be generated again.

## Names used by the `hydrate` option

The links of a model can be loaded with it ([Loading the linked models](../Modules/models/Relationships.md#loading-the-linked-models)).
Two names are now taken:

- A named parameter of `Model.query()` / `Model.iterate()` called `hydrate` no longer compiles when given as an object
  literal: `Task.query("status = :hydrate", { hydrate: "open" })`. Rename the placeholder.
- A list of links with data on each item (`ModelLinksArray<T, { loaded: boolean }>`) whose data has a `loaded` field
  keeps its value at run time, but its type no longer matches: `loaded` is the model that the option loaded. Rename the
  field.

## Node.js

Webda 4 requires the latest security release of Node.js 24 or 26. See [Node.js support](./NodeJS.md) for the reasons
and what it means for your application.
