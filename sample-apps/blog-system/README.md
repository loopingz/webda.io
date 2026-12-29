# Blog System - Complete Real-World Example

This sample demonstrates **@webda/models** in a complete blog application: the models are declared once and Webda exposes them over REST, GraphQL and gRPC, with an admin web UI on top.

## Features Demonstrated

### 1. Complex Domain Model

- **User** - Authors and readers, with `login`/`logout`/`follow`/`unfollow` operations
- **Post** - Blog posts with rich content, binary attachments and a `publish` operation
- **Comment** - Comments on posts
- **Tag** - Categorization with many-to-many
- **PostTag** - Join table with a composite primary key
- **UserFollow** - Self-referential relationship with a composite primary key

### 2. All Relationship Types

- **OneToMany**: User → Posts, User → Comments, Tag → Posts
- **BelongTo** (ManyToOne): Post → User (author), Comment → Post, Comment → User
- **Contains**: Post → Comments
- **ManyToMany**: Post ↔ Tag
- **Self-Referential**: User ↔ User (followers/following via UserFollow)

### 3. Primary Keys

`Post` and `Tag` use their `slug` as primary key, `User` and `Comment` use a generated `uuid`. The join tables use composite keys made of relations:

```typescript
export class PostTag extends Model {
  [WEBDA_PRIMARY_KEY] = ["post", "tag"] as const;

  createdAt!: Date;
  post!: BelongTo<Post>;
  tag!: RelateTo<Tag>;
}
```

### 4. Validation

Constraints are declared with JSDoc tags and compiled into JSON schemas by `webdac build`:

```typescript
/**
 * @minLength 5
 * @maxLength 250
 * @pattern ^[a-z0-9-]+$
 */
slug!: string;
```

Invalid input is rejected with a `400` naming the failing field (e.g. `/name must NOT have fewer than 2 characters`).

### 5. Binaries

`Post.mainImage` (`Binary`) and `Post.images` (`Binaries`) store files with typed metadata (`{ width, height }`), uploaded either directly (multipart `POST`) or through the hash/challenge flow (`PUT`). Files go to `./data/images` through the `Images` FileBinary service.

### 6. Read-only Reads and Partial Saves

`get()` returns a model to read: its type has no `save()` and its attributes cannot be assigned. `getForUpdate()`
returns the editable model, and its `save()` writes only what changed:

```typescript
const post = await Post.ref("hello-world").getForUpdate();
post.title = "Updated Title";
post.viewCount++;

await post.save(); // patches { title, viewCount }: nothing else is written
await post.save(); // nothing changed: nothing is written
```

A model that was read with `get()` gives its editable form with `forUpdate()`. An explicit
`Post.ref("hello-world").patch({ status: "archived" })` writes without reading first.

### 7. Repository Pattern & Lazy Loading

Models are persisted through repositories, so the storage backend is configuration. Relations are fetched on demand:

```typescript
const post = await Post.ref("hello-world").get();
const comments = await post.comments.get(); // fetched now
```

### 8. Audit Log

`AuditService` records every write operation (`level: "write"`) with its actor and its subject, the object it targeted:

```json
{
  "operationId": "Post.Patch",
  "success": false,
  "error": "...",
  "userId": "...",
  "subjectModel": "WebdaSample/Post",
  "subjectKey": "hello-world",
  "timestamp": "..."
}
```

Entries are saved through the `AuditEntry` repository. This sample maps no store to `AuditEntry`, so they land in the default `Registry`, which is persisted to `.registry`: unlike the other models, the audit log survives restarts.

`exposeReadOperations: true` registers three operations that read it, newest first and paginated (`limit`, `continuationToken`). They are off by default:

| Route                                                                        | Allowed when                                                   |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `PUT /audit/subject` `{ "model": "WebdaSample/Post", "key": "hello-world" }` | the object's `canAct(context, "audit")` returns `true`         |
| `PUT /audit/actor` `{ "userId"?: "..." }`                                    | reading your own activity while logged in, or `readPermission` |
| `PUT /audit/query` `{ "q": "success = FALSE" }`                              | `readPermission`                                               |

`readPermission` is a WebdaQL query on the session. This sample uses `roles CONTAINS 'admin'`: the roles come from `User.getRoles()`, and only server code writes them (`__roles` is `@serverOnly`), so give the role to a user from a script or a service. Never use `TRUE`: it opens the log to anonymous callers. Models decide who reads an object's history in `canAct` (`OwnerModel` already limits it to the owner; `RoleModel` maps `audit` to a role). History of a deleted object needs `readPermission`. These routes are REST only.

In the admin UI, every row has a **History** button, and the **Audit** tab shows the whole log to an `admin`.

The subject of model operations and CRUD routes is derived automatically. A service operation declares its own with `setOperationSubject`, as `Publisher.publishPost` does:

```typescript
@Operation()
async publishPost(postId: string) {
  setOperationSubject({ model: Post, key: postId }); // or setOperationSubject(post)
  // ...
}
```

Known limitation: history is matched by model and key. If a key is reused after a delete, whoever can read the new object also sees the previous object's history.

## Permissions

Every model decides who may do what, through the static `canAct(context, action, object?)` the framework asks before any client operation (models deny everything by default). The sample keeps the rules short and readable in each model:

| Model        | Read                                                                   | Create                                                     | Update / delete                                                |
| ------------ | ---------------------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------- |
| `User`       | anyone (the email is shown to its owner only; the password hash never) | `PUT /users/register` only (`POST /users` is refused)      | the account owner (`changePassword`, `follow`, `unfollow` too) |
| `Post`       | anyone                                                                 | logged-in users; the author is the caller, never the input | the author (`publish` too)                                     |
| `Comment`    | anyone                                                                 | logged-in users; the author is the caller                  | the author                                                     |
| `Tag`        | anyone                                                                 | logged-in users                                            | nobody (no administrator role in this sample)                  |
| `UserFollow` | anyone                                                                 | the follower                                               | the follower                                                   |
| `PostTag`    | anyone                                                                 | the post's author                                          | the post's author                                              |

Published posts are readable by all; drafts and archived posts only by their author, in single reads and in lists (`getPermissionQuery`). Known limitations of this sample, not to copy as is: there is no rate limiting on `login`/`register` (bcrypt makes each attempt cheap to request and costly to serve), and `register` answers 409 on a used email, so both reveal whether an email exists; a real application adds throttling and a neutral answer.

There is no authentication service in this sample: `PUT /users/register {username, email, name, password}` creates the account and opens the session, `PUT /users/login {email, password}` opens it, `PUT /users/logout` closes it. The password is stored as a bcrypt hash in the `__password` attribute and the email in `__email`: both are marked `@serverOnly`, so they are never sent to clients and never accepted from them. `User.register`/`User.login` are static operations (allowed by the static `canAct`); `changePassword`, `follow` and `unfollow` are instance operations reading their input from the context.

## Domain Model

```
┌─────────────┐  author (BelongTo)   ┌──────────────┐  post (BelongTo)  ┌──────────────┐
│    User     │◄─────────────────────│     Post     │◄──────────────────│   Comment    │
├─────────────┤                      ├──────────────┤                   ├──────────────┤
│ uuid (PK)   │  posts (OneToMany)   │ slug (PK)    │ comments          │ uuid (PK)    │
│ username    │─────────────────────►│ title        │ (Contains)        │ content      │
│ email       │                      │ content      │──────────────────►│ isEdited     │
│ name        │                      │ status       │                   │ author ──────┼──► User
│ password    │                      │ mainImage    │                   └──────────────┘
└─────────────┘                      │ images       │
   ▲       ▲                         └──────────────┘
   │       │                                ▲  tags (ManyToMany)
   │       │                                ▼
   │       │   ┌─────────────────────┐   ┌──────────────┐
   │       │   │      PostTag        │   │     Tag      │
   │       │   ├─────────────────────┤   ├──────────────┤
   │       │   │ (post, tag) PK      │──►│ slug (PK)    │
   │       │   └─────────────────────┘   │ name         │
   │       │                             └──────────────┘
   │  ┌────┴────────────────────┐
   └──│      UserFollow         │
      ├─────────────────────────┤
      │ (follower, following) PK│  both BelongTo<User>
      └─────────────────────────┘
```

## Running the Sample

From the monorepo root, install and build the workspace (`pnpm install && pnpm -r run build`), then in this folder:

```bash
pnpm run build       # webdac build: compile, generate schemas, webda.module.json and .webda/app.proto
pnpm run debug       # dev server with TUI and hot reload
pnpm run debug:web   # same server without the TUI
```

The server listens on `https://localhost:18080` (self-signed certificate) with gRPC (h2c) on port `50051`:

| URL                                                                     | What                                                                                            |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `https://localhost:18080/admin/`                                        | Admin web UI: manage posts, users, tags and comments, upload images, browse the audit log       |
| `https://localhost:18080/posts`, `/users`, `/tags`, `/comments`         | REST API (`PUT` on the collection runs a WebdaQL query, e.g. `{ "q": "status = 'published'" }`) |
| `https://localhost:18080/graphql`                                       | GraphQL API                                                                                     |
| `https://localhost:18080/audit/subject`, `/audit/actor`, `/audit/query` | Audit log (REST, `PUT`)                                                                         |
| `localhost:50051`                                                       | gRPC API (definitions in `.webda/app.proto`)                                                    |

Model data lives in memory and is lost when the server stops, except the audit log, which is kept in `.registry` (see [Audit Log](#8-audit-log)).

## MCP

The `MCP` service (`Webda/McpService`, see [@webda/mcp](../../packages/mcp/README.md)) exposes every blog operation as an MCP tool (`Post.Create`, `Post.Get`, `Posts.Query`, `User.Login`...) and every model as `webda://{Model}/{pk...}` resources (`webda://Post/{slug}`, `webda://UserFollow/{follower}/{following}`).

Connect Claude Code over **stdio** (Claude starts the application and acts with the permissions of the given user id):

```bash
# from this folder, with the workspace built
claude mcp add blog -e WEBDA_APP_PATH=$PWD -- node $PWD/../../packages/core/lib/bin/cli.js mcp --user <userId>
```

Or over **HTTP** against the running dev server (`pnpm run debug`). The server uses `autoTls`, so the URL is `https://` and the certificate is self-signed: start Claude Code with `NODE_EXTRA_CA_CERTS` pointing to the generated certificate.

```bash
claude mcp add --transport http blog https://localhost:18080/mcp
NODE_EXTRA_CA_CERTS=$PWD/.webda/dev-tls/cert.pem claude
```

MCP clients do not keep Webda's session cookie, so HTTP callers are anonymous: use stdio with `--user` to act as a blog user.

## Testing

```bash
pnpm test            # Vitest: application bootstrap (test/api-test.ts), webda CLI (test/cli-test.ts) and MCP over stdio (test/mcp-test.ts)
pnpm run test:e2e    # Playwright: admin UI end-to-end (starts the dev server if none is running)
```

With the dev server running, these scripts exercise every API surface:

```bash
./rest.sh       # REST CRUD, model actions and service operations
./graphql.sh    # GraphQL queries, mutations and introspection
./grpc.sh       # gRPC services (requires grpcurl)
```

## Code Structure

```
src/
├── models/
│   ├── User.model.ts         - User with followers/following and login/follow operations
│   ├── Post.model.ts         - Blog post with binaries and the publish operation
│   ├── Comment.model.ts      - Comment model
│   ├── Tag.model.ts          - Tag model
│   ├── PostTag.model.ts      - Join table (composite PK)
│   └── UserFollow.model.ts   - Follow relationship (composite PK)
└── services/
    ├── bean.service.ts       - TestBean: version, testOperation, demonstrateTypeSafety
    └── publisher.service.ts  - Publisher: publish, publishPost operations
webui/                        - Admin UI (Preact + htm, served at /admin), incl. History and Audit views
test/
├── api-test.ts               - Application bootstrap tests
├── cli-test.ts               - webda CLI tests
└── e2e/                      - Playwright specs
```
