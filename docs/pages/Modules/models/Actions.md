---
sidebar_position: 5
sidebar_label: Actions
---

# Model Actions

Actions are model methods decorated with `@Action()` that are automatically exposed as HTTP endpoints. They are the primary way to add domain-specific behavior to a model beyond standard CRUD.

## `@Action` decorator

```typescript
import { Action } from "@webda/core";
```

`@Action` is the decorator of the methods of a model and of a [behavior](../../Concepts/Models/Models.md#behaviors);
`@Operation` is the one of the methods of a service (see [Operations](../../Concepts/Operations.md)). Use each where it
belongs:

- `@Action` only marks the method: the build reads it and its options, and the method is left as it is.
- `@Operation` also wraps the method and records it among the operations of its class, which is how a service
  declares its operations, and takes the options of a service operation (`transaction`, `dryRun`).

The build reads an `@Operation` written on a model method the same way as an `@Action`, so a model that has one keeps
working, the blog sample for instance. Write `@Action` in new code.

`@Action()` can decorate:
- **Instance methods** — applied to a specific model instance (e.g. `PUT /posts/{slug}/publish`)
- **Static methods** — applied at the collection level (e.g. `PUT /users/login`)

The method is `PUT` unless `rest.method` says otherwise, see [URL conventions](#url-conventions).

## Instance operation example

```typescript
// Adapted from sample-apps/blog-system/src/models/Post.model.ts
import { Action } from "@webda/core";
import { Model, WEBDA_PRIMARY_KEY } from "@webda/models";

export class Post extends Model {
  [WEBDA_PRIMARY_KEY] = ["slug"] as const;

  slug!: string;
  title!: string;
  status!: "draft" | "published" | "archived";

  /**
   * Publish the post to a social platform.
   * Accessible as: PUT /posts/{slug}/publish
   */
  @Action()
  async publish(destination: "linkedin" | "twitter"): Promise<string> {
    return `${destination}_${this.slug}_${Date.now()}`;
  }
}
```

Endpoint: `PUT /posts/hello-world/publish`
Request body: `{ "destination": "linkedin" }`
Response: `"linkedin_hello-world_1714045200000"`

## Static operation example

The static operations of the `User` model of the sample, shortened (the sample hashes the password with `scrypt`
and emits events):

```typescript fragment
// Adapted from sample-apps/blog-system/src/models/User.model.ts
import { Action, useContext, WebdaError } from "@webda/core";
import type { OperationContext } from "@webda/core";
import { OneToMany, UuidModel } from "@webda/models";
import type { ReadOnly } from "@webda/models";
import { bind } from "@webda/ql";
import type { UserFollow } from "./UserFollow.model.js";

export class User extends UuidModel {
  username!: string;
  /** @serverOnly */
  __email?: string;
  /** @serverOnly */
  __password?: string;

  following!: OneToMany<UserFollow, User, "follower">;

  declare verifyPassword: (password: string) => Promise<boolean>;

  static async findByEmail(email: string): Promise<ReadOnly<User> | undefined> {
    return (await User.query(bind("__email = ?", [email]))).results.pop();
  }

  /**
   * Log in with email and password.
   * Accessible as: PUT /users/login
   */
  @Action()
  static async login(email: string, password: string): Promise<boolean> {
    const user = await User.findByEmail(email);
    if (!user || !(await user.verifyPassword(password))) {
      throw new WebdaError.Forbidden("Invalid email or password");
    }
    useContext().getSession()?.login(user.getUUID(), "email");
    return true;
  }

  /**
   * Log out the current user.
   * Accessible as: PUT /users/logout
   */
  @Action()
  static async logout(): Promise<void> {
    const context = useContext();
    if (!context.getCurrentUserId()) {
      throw new WebdaError.Unauthorized("Not authenticated");
    }
    context.getSession()?.logout();
  }

  /**
   * Follow another user: the target is read from the input.
   * Accessible as: PUT /users/{uuid}/follow with { "target": "<uuid>" }
   */
  @Action()
  async follow(): Promise<true> {
    const { target } = await useContext<OperationContext<{ target: string }>>().getInput();
    if (target === this.getUUID()) {
      throw new WebdaError.BadRequest("Cannot follow yourself");
    }
    // The link is queried by its attribute name: there is no `followingId` column
    const existing = (await this.following.query(bind("following = ?", [target]))).results.pop();
    if (existing) {
      throw new WebdaError.BadRequest("Already following this user");
    }
    return true;
  }
}
```

## URL conventions

| Method type | Operation | HTTP endpoint |
|-------------|-----------|---------------|
| Instance | `async myAction(args)` | `PUT /models/:pk/myAction` |
| Static | `static async myAction(args)` | `PUT /models/myAction` |

The default HTTP method is `PUT`. Set `rest.method` to change it; `@Action({ methods: ["POST"] })` is also supported.
The primary key segments match all of the model's `[WEBDA_PRIMARY_KEY]` fields in declaration order. Static actions
have no implicit primary key.

`rest.path` is relative to the model collection. For an instance action, missing primary key placeholders are
prepended automatically:

```ts fragment
@Action({ rest: { method: "post", path: "{uuid}/assign{?notify?}" } })
async assign(userId: string, role: string, notify?: boolean): Promise<void> {
  // POST /models/id/assign?notify=true with { "userId": "u1", "role": "editor" }
  // calls instance.assign("u1", "editor", true)
}
```

Behavior actions use the same binding relative to the behavior attribute. The existing `rest.route` option remains
supported (`"."` is the bare attribute route). Model and behavior operations validate the parent primary key and
action parameters before loading the instance. See [REST input binding](../../Concepts/Operations.md#rest-input-binding)
for query templates, URL conversion, GET/DELETE defaults and `rest.body`.

## Access and exposure

These options of `@Action()` mean the same on a model or a behavior as the ones of `@Operation()` on a service:

| Option | Effect |
|--------|--------|
| `hidden: true` | No transport serves the action. The code of the application still calls it. |
| `rest: false`, `graphql: false`, `grpc: false`, `mcp: false` | That transport does not serve the action. |
| `permission: "roles CONTAINS 'admin'"` | Query on the session, checked before the object is loaded. The `canAct` of the model is checked too: both must allow the call. |
| `maxMfaAge: "10m"` | The second factor must be verified within this duration. |
| `featureFlag: "beta"` | The action answers 404 when the flag is off for the caller. |

The build reads the options from the source, so write literals. `webdac build` fails with a message naming the action and
the option when it cannot read one: a variable, a spread or a cast, an empty `permission`. It does not skip the option,
since the action would then be more open than its code says.

It also fails on these options, a `rest` path aside, for an action exposed as `create`, `get`, `update`, `patch`,
`delete` or `query`: GraphQL and the offline synchronisation run these operations without the options of the action. Use
[`@Restrict`](../../Concepts/Models/Models.md#exposure) to leave the operation out, or the `canAct` of the model.

A module built before the options were recorded, in a dependency for example, does not have them. The application then
takes them from the decorator and logs a warning: build the module again. It does not start when it cannot apply one.

Without a decorator to read either, **only the system can call the action** until its module is built again. This is the
case of an action declared in `[WEBDA_ACTIONS]` only, of a decorator applied by a dependency that has its own copy of
`@webda/core`, and of a behavior that `__hydrateBehaviors` sets to a plain object. The warning names the class and its
actions.

`permissionQuery` is not an option of an action: the application does not start with one, use `permission`.

`graphql`, `grpc` and `mcp` also take the hints of the transport, as on a service (`graphql: { mutation: "publish" }`).

## Input / output schemas

The `@Action` decorator's arguments are also analyzed by `@webda/compiler`. For each operation, `webdac build` generates:

- `ModelName.actionName.input` schema — describes the method parameters; an instance operation adds the primary key fields in `ModelName.actionName.request` for validation
- `ModelName.actionName.output` schema — describes the response

These schemas appear in `webda.module.json` under `schemas`:

```
WebdaSample/Post.publish.input
WebdaSample/Post.publish.output
WebdaSample/User.login.input
WebdaSample/User.login.output
```

## OpenAPI metadata

Pass OpenAPI metadata to `@Action()` to enrich the generated OpenAPI spec:

```typescript fragment
@Action({
  description: "Publish the post to a social media platform",
  openapi: { put: { responses: { "200": { description: "Publication token" } } } }
})
async publish(destination: "linkedin" | "twitter"): Promise<string> {
  // ...
}
```

## GraphQL exposure

Operations are also exposed in the auto-generated GraphQL schema as mutations:

```graphql
mutation {
  publishPost(slug: "hello-world", destination: "linkedin")
}

mutation {
  loginUser(email: "alice@example.com", password: "secret123")
}
```

Instance operations take the primary key field(s) as GraphQL arguments. Static operations take only the method's own parameters.

## Migrating context-style actions

Actions with typed parameters now receive those values, just like service operations. An instance action no longer
receives the operation context in place of its first ordinary parameter. Read the caller with `useContext()`, or
retain an explicitly typed `OperationContext` / `IOperationContext` parameter; the compiler records its position and
the runtime injects it without including it in the input schema. Actions with no input schema keep the legacy
context fallback. Rebuild older modules to regenerate their parameter schemas.

## Verify

```bash
# Start the blog-system server and test the publish operation
cd sample-apps/blog-system
# (server running at https://localhost:18080)

curl -sk -X PUT https://localhost:18080/posts/hello-world/publish \
  -H "Content-Type: application/json" \
  -d '{"destination": "linkedin"}' | jq .
```

Expected response:

```json
"linkedin_hello-world_1714045200000"
```

> **Note**: The `hello-world` post must exist. Create it first with `POST /posts`.

## See also

- [Defining Models](./Defining-Models.md) — model base classes and field declarations
- [Permissions](./Permissions.md) — controlling who can call operations
- [Lifecycle](./Lifecycle.md) — events emitted around operations
- [@webda/core Routing](../core/Routing.md) — how routes are derived from operations
