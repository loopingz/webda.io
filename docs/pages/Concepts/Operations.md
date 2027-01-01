# Operations

Defined by the annotation `@Operation` it has:

- Id
- Parameters
- Output

This define what is supposed to be accessible in this application as an operation.

The Operation can be call through several type:

- REST API
- Async Action API
- WebSockets
- GraphQL
- gRPC
- MCP
- CLI

OperationCall is

- Uuid
- Operation
- Parameters
- Output

A `@Route` can be seen as an Operation

## REST input binding

Method parameters define the input schema; the return type defines the output (`Promise<T>` is described as `T`).
An operation receives its arguments in declaration order, including `undefined` for omitted optional parameters so
JavaScript defaults apply. Use `useContext()` or a parameter typed as `OperationContext` to access the caller. `useContext()` is the caller in
the feature flag providers, the authorizers and the operation event listeners too, on every transport.

When `rest` is omitted, `@Operation()` defaults to `PUT` at `/${operationId.toLowerCase().replace(".", "/")}` (for
example, `Reports.exportFail` is served at `PUT /reports/exportfail`), matching the generated OpenAPI specification.
Pass `@Operation({ rest: { method, path } })` to customize the HTTP method or preserve camelCase in the path.

```ts fragment
@Operation({ rest: { method: "get", path: "projects/{projectId}/tasks{?status,limit?,offset?}" } })
async listTasks(projectId: string, status: string, limit = 20, offset?: number): Promise<Task[]> {
  // ...
}
```

The URI template determines where each parameter comes from:

- `{name}` binds a required path parameter.
- `{?a,b}` binds required query parameters; `{?a?,b?}` makes them optional.
- `{?filters*}` collects the remaining query keys into an object parameter. Its values must be scalars.
- POST, PUT and PATCH read the other parameters from a JSON object body.
- GET and DELETE automatically add the other scalar parameters to the query template, preserving their required
  or optional status. Objects and arrays need a body; scalar arrays can be explicitly bound in the query template.

Only URL values are converted before validation: numbers must be finite, booleans accept `true`, `false`, `1` and
`0`, and scalar arrays accept repeated keys (`?tag=a&tag=b`) or comma-separated values. Catch-all values are converted
according to their property schemas. JSON body values remain strict: `"20"` is invalid for a number. A body cannot
replace a conflicting URL parameter.

For a single object or array that should occupy the whole JSON body, name its parameter explicitly:

```ts fragment
@Operation({ rest: { method: "post", path: "projects/{projectId}/tasks", body: "task" } })
async createTask(projectId: string, task: TaskInput): Promise<Task> {
  // POST /projects/p1/tasks with { "title": "Review" } passes that object as task
}
```

Without `rest.body`, that example requires `{ "task": { "title": "Review" } }`. The whole-body parameter must be the
only parameter left after path and query binding.

`webdac build` rejects template names that do not match method parameters and unsupported object/array URL bindings.
The input schema records the binding as `x-webda-rest` in `webda.module.json`. OpenAPI uses the same mapping for typed
`parameters` and `requestBody`; GET/DELETE have no request body. Other transports continue passing named input fields.
When migrating a hand-written REST client, move GET/DELETE arguments from JSON bodies into the query string.

### Bodies that cannot be read

An operation never runs as if there was no body when the request has one that cannot be read:

| Request                                                                                        | Answer |
| ---------------------------------------------------------------------------------------------- | ------ |
| Body over the `requestLimit` of the `HttpServer` (`10M` by default)                            | 413    |
| Body not received within its `requestTimeout` (60 seconds by default)                          | 408    |
| Charset that is not supported                                                                  | 415    |
| Malformed JSON, for an operation that takes input from the body                                | 400    |
| Another text format (`text/plain`, a form...), for an operation that takes input from the body | 415    |

After a 413 or a 408 the server closes the connection: it does not read the rest of the body, nor runs the requests
pipelined behind it. A `requestTimeout` of `0` removes the time limit.

The body of a `POST`, `PUT` or `PATCH` operation whose input only comes from the path and the query is left alone: the
operation can read it with `getRawInput(limit)`, and that limit is then the only one. This is how a file upload accepts
files up to the `maxFileSize` of its binary service, whatever the `requestLimit`. The values of the query are only read
from the URL: `{ "note": "text" }` in the body of a `POST /tasks/{uuid}/close{?note?}` is ignored. If nobody reads the
body, the server closes the connection after the answer once `requestLimit` more bytes came.

Without an input schema, malformed JSON is refused only if the `Content-Type` is JSON. `multipart/*`,
`application/octet-stream`, image, audio, video and font bodies are never parsed: the operation reads them itself.

## Streaming operations

An operation streams when its signature says so: an `async *` method (or one returning `AsyncGenerator<T>` /
`AsyncIterable<T>`) produces a stream of `T`, and a single parameter typed `AsyncIterable<T>` consumes one. The
compiler describes each side by `T` and marks it `x-webda-stream`; the mode follows:

| Signature                                               | Mode   | gRPC                | REST                           | GraphQL                      | MCP                    |
| ------------------------------------------------------- | ------ | ------------------- | ------------------------------ | ---------------------------- | ---------------------- |
| `op(args): Promise<R>`                                  | none   | unary               | as usual                       | Query (read-only) / Mutation | tool                   |
| `async *op(args): AsyncGenerator<T>`                    | server | server stream, live | live NDJSON / SSE              | Subscription                 | progress notifications |
| `op(items: AsyncIterable<T>): Promise<R>`               | client | client stream       | not exposed                    | not exposed (see below)      | not exposed            |
| `async *op(items: AsyncIterable<T>): AsyncGenerator<U>` | bidi   | bidi stream         | WebSocket on the operation URL | not exposed (see below)      | skipped                |

```ts fragment
@Operation()
async *connect(frames: AsyncIterable<Envelope>): AsyncGenerator<Envelope> {
  const auth = useContext<WebContext>().getHttpContext()?.getUniqueHeader("authorization");
  yield { frame: "welcome" };
  // declared elsewhere: handle
  for await (const envelope of frames) yield handle(envelope, auth);
}
```

- Each incoming message is sanitized (`@sanitize`, `maxInputDepth`, `maxMarkdownLength`), then validated against `T`, as
  it is read, like the body of a request; one that is refused fails the call (`INVALID_ARGUMENT`, WebSocket close
  `4400`).
- The operation authorizers (token scopes, IAM policies, fail2ban, `registerOperationAuthorizer`) run once, before the
  first message is read, with `probe: false` and no `input`. The messages are not submitted to them: an authorizer that
  needs the input refuses the call, and a rule on the content of a message belongs in the operation. A WebSocket is
  accepted by the call itself, once they allowed it: they are asked once, and their refusal answers the upgrade.
- The request headers (gRPC metadata included) and the session are available through `useContext()`, also after a
  `yield`.
- When the client goes away, the generator is closed (`finally` blocks run) at its next write or `drained()` call, on
  every transport: a generator suspended on an external `await` stays suspended until it yields again. Output waits
  while the client cannot keep up.
- An input cut before its end (the client left, the connection was lost, a message was refused or incomplete, the caller
  lost its session or its rights) throws an `OperationCancelledError` once the messages received are read; the ones with
  a text that still wait to be sanitized, and all of them when the call is refused, are dropped. Over a WebSocket, a
  close with the code 1000 or without a code is the end of the input. Over gRPC this is a best effort: a client on Node.js 24 or older ends its stream just
  before it cancels, and the input looks complete when the cancellation arrives late, which a network can always cause.
  An operation that must not act on a cut input asks for an explicit last message, or a count, in its own protocol:

  ```ts fragment
  @Operation()
  async importRows(rows: AsyncIterable<{ row?: Row; total?: number }>) {
    const received: Row[] = [];
    let total: number | undefined;
    for await (const message of rows) {
      if (message.total !== undefined) total = message.total;
      else received.push(message.row);
    }
    // Without the last message, or with rows missing, nothing is stored
    if (total !== received.length) throw new WebdaError.BadRequest("Incomplete import");
    await this.store(received);
  }
  ```

- When the session of the caller is revoked or expires, the call ends the same way, with an error for the client
  (`UNAUTHENTICATED`, WebSocket close `4401`, last event of the response with the code `401`). When the caller loses the
  right to call the operation, such as a role, it ends within the same delay with the error of a refused call
  (`PERMISSION_DENIED`, `4403`, `403`): the authorizers are asked again with `renewal: true`. The operations that the
  generator calls after the end of the session are refused. See
  [Open connections](../Security/CookieConfiguration.md#open-connections).
- `grpc: { streaming }` in `@Operation` still overrides the mode.

### gRPC

- Messages are the JSON-equivalent objects of the operation; a chunk that is not an object is sent as `{ value }`, and
  a model is sent as its `toDTO()`, without its `@serverOnly` attributes.
- A compressed message ends the call with `UNIMPLEMENTED`; a message over 4 MiB (`GRPC_MAX_MESSAGE_SIZE`) with
  `RESOURCE_EXHAUSTED`; one that cannot be decoded with `INVALID_ARGUMENT`; a unary call without a message with
  `UNIMPLEMENTED`.
- When the client cancels, the generator's `return()` is called, so its `finally` blocks run.
- An operation that throws `OperationCancelledError` while the client is still connected ends the call with
  `CANCELLED`.

### REST: NDJSON and server-sent events

A server-streaming operation is streamed live on its REST route by `Webda/RESTOperationsTransport`, each chunk sent
as soon as the operation yields it:

- `Accept: text/event-stream` answers `Content-Type: text/event-stream; charset=utf-8` with one `data: <json>` event
  per chunk; any other request answers `Content-Type: application/x-ndjson` with one JSON line per chunk. Both send
  `Cache-Control: no-cache`.
- A chunk is its JSON value, a model being sent as its `toDTO()` (without its `@serverOnly` attributes); a chunk
  that is not an object is sent as is (`"text"`, `42`), not wrapped.
- SSE only: a `: keep-alive` comment is sent every `streamKeepAliveInterval` milliseconds (default `20000`, `0`
  disables) while the response is open, and a normal end of the generator sends `event: end` with `data: {}` before
  closing, so a client can tell it from a dropped connection. NDJSON just closes.
- Permissions, input validation and events are those of a normal call. An error raised before the first chunk is the
  usual HTTP error response (for SSE, until the first keep-alive: once one is sent the response head is committed, so
  a later error is an `event: error` even if no chunk was sent). After the first chunk the status is already sent: SSE sends `event: error` with
  `data: {"message": …, "code": <status>}`, NDJSON a last line `{"error": {"message": …, "code": <status>}}`, then the
  response ends. A 4xx `WebdaError` keeps its message; anything else is reported as `Internal server error` and
  logged at `ERROR`. An `OperationCancelledError` raised by the operation while the client is connected is such an
  error. The last `{"error": …}` line is the stream's error marker: an operation that yields an `error` key at the top
  level of a chunk is indistinguishable from it.
- Changes made to the session after the first chunk was sent do not reach a cookie session (the cookie leaves with
  the headers).
- When the client disconnects the generator is closed (`finally` blocks run, see above) and nothing more is written.
  Output waits while the client cannot keep up. A non-generator operation on such a route answers a normal JSON
  response, without keep-alive.
- The OpenAPI document lists both content types for these routes.

### WebSocket (REST transport)

A bidirectional operation is served as a WebSocket on its REST route by `Webda/RESTOperationsTransport`; the upgrade
listener is only attached when at least one such route exists.

- One JSON text message per item each way.
- The upgrade is checked like a normal request: the `Webda.Request` event and the router request filters run first
  (HTTP `403`, `400` when the request cannot be read). The operation is then called, and the upgrade is accepted once
  its caller is authorized (steps 1 to 3 of the [order of the checks](#order-of-the-checks)): the caller is
  authorized once, for the upgrade and the call. A call refused before that answers the upgrade with the HTTP status
  of its error (`403`, `401` without the second factor the operation asks, `404` behind a feature flag, `429` from
  fail2ban), and emits `Webda.OperationRefused` then `Webda.OperationFailure` like any refused call. The answer has no
  body, and the two headers of the HTTP answer that tell the client what to do next: `Retry-After` (the end of a
  fail2ban ban) and `WWW-Authenticate` (a challenge set on the context, or `insufficient_scope` for a token whose
  scope does not cover the operation). What refuses the
  call afterwards (a `Webda.BeforeOperation` listener, `canAct`, the method) closes the socket with `4000 + status`.
- A plain HTTP request to the URL answers `426 Upgrade Required`.
- Close codes: `1000` when the generator returns; `4000 + status` for any `WebdaError` with a response code (e.g.
  `4404`); `4401` when the session is over and `1013` when it cannot be checked; only a 4xx keeps its message as the reason (truncated to 123 bytes of UTF-8), a 5xx closes with the generic
  reason `Internal server error`; `1011` with that same generic reason for any other error, so internals do not leak;
  `4400` for a message that is not valid JSON or does not match `T`; `4413` when the client sends faster than the
  operation reads (see `webSocketMaxQueuedMessages` and `webSocketMaxQueuedBytes`).
- Operations whose path has parameters (templated, e.g. `/items/{id}/connect`) are not served over WebSocket: a
  `WARN` is logged at startup.
- Transport parameters:

| Parameter                    | Default             | Meaning                                                                                                     |
| ---------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------- |
| `webSocketMaxPayload`        | `1048576` (1 MiB)   | Largest incoming message in bytes; a larger one closes the socket                                           |
| `webSocketMaxQueuedMessages` | `1000`              | Most received messages waiting to be read by the operation; above it the socket closes with `4413`          |
| `webSocketMaxQueuedBytes`    | `16777216` (16 MiB) | Most bytes of received messages waiting to be read by the operation; above it the socket closes with `4413` |
| `webSocketMaxSockets`        | `10000`             | Most WebSockets open at the same time on one node, upgrades being checked included; one more answers `503`  |

### GraphQL

`GraphQLService` exposes every operation next to the model schema, except the model CRUD operations the model
schema already serves (`X`, `Xs`, `createX`, `updateX`, `deleteX`):

- read-only operations (REST `GET`, or `mcp: { readOnly: true }`) are `Query` fields, the others `Mutation` fields,
  server-streaming operations `Subscription` fields; client and bidirectional streams are not exposed: standard
  GraphQL has no client-to-server stream (a subscription only streams server to client, and a mutation takes its
  arguments once), so use gRPC or the WebSocket route for them;
- the field name is the operation id in lower camel case (`TaskService.Summary` → `taskServiceSummary`);
  `@Operation({ graphql: { query | mutation | subscription: "name" } })` renames it, `graphql: false` hides it;
- arguments are the input schema properties (`uuid` for an instance model action), the result a model type for a
  model output, `Boolean` for void, else the output schema;
- errors are `NOT_FOUND`, `PERMISSION_DENIED` and `BAD_USER_INPUT` like the model fields; any other 4xx error keeps its
  message (`OPERATION_REFUSED`), an input the server had no time to parse or validate is `BUSY`, everything else is logged and reported as `Internal server error`
  (`INTERNAL_SERVER_ERROR`) without its internal message;
- leaving a subscription cancels the operation, so the generator's `finally` blocks run;
- the `exposeOperations` parameter filters them with the transports' patterns (`["*", "!User.Delete"]`); every
  operation is exposed by default, `exposeOperations: []` exposes none (the opt-out), and a list of exclusions only
  (`["!User.Delete"]`) means "all but these";
- an exclusion also removes the fields of the model schema that stand for the operation: `!Users.Query` the list, its
  subscriptions and the relations read with a query, `!User.Get` the object, its subscriptions and the links to it,
  `!User.Create`, `!User.Update` and `!User.Delete` their mutation, `!Auth.Me` the current user. The inclusions do not
  select the fields of the models: `[]` keeps them, and `["Posts.Query"]` serves every model too, with a warning at start.
  To hide models from GraphQL, use its `models` parameter: `["*", "!MyApp/Invoice"]`, or the list of the ones to serve. The
  other transports still serve them, see [The `models` parameter](./Models/Models.md#the-models-parameter).

```graphql
query {
  taskServiceSummary(project: "p1") {
    open
    done
  }
}
mutation {
  userFollow(uuid: "u1")
}
subscription {
  sessionEvents(session: "s1") {
    seq
    type
  }
}
```

## Dry mode

Dry mode allows operations to be validated, checked against permissions, and reported without performing unintended side effects.

### Operation dry-run behaviors

Each operation defines its behavior in dry mode via the `dryRun` option:

- `"execute"`: The operation has no side effects and executes normally. This is the default for read-only operations (`Get`, `Query`, or operations exposed with HTTP `GET`).
- `"delegate"`: The operation method is executed and decides how to handle dry mode internally via `useDryRun()`.
- `"skip"`: The method is **not** called. Input validation, permissions, and authorizers still run, and the object of a model operation is loaded and its `canAct` asked: a caller gets the refusal of the real call (`403`, `404`). Arguments have secrets masked (`SecretString` values, arguments and keys whose name matches `password`, `secret`, `token`, `credential` or `authorization`, and fields marked `@Masked`, see below), an INFO log `DRY RUN <operationId>` is emitted, event `Webda.OperationDryRun` is fired, and a `DryRunResult` is written to the context. This is the default for mutating operations.

### Masking sensitive fields

`@Masked(pattern?)` marks a field as sensitive for this output, without changing the stored value. Each `X` of the pattern hides the character at that position; the result has the pattern length, padded with `?`. Without a pattern the value becomes `********`:

```ts
import { Masked } from "@webda/core";
import { UuidModel } from "@webda/models";

class Card extends UuidModel {
  @Masked("XXXX-XXXX-XXXX-____")
  number: string; // XXXX-XXXX-XXXX-3456 in a DryRunResult
  @Masked
  pin: string; // ********
}
```

What is masked depends on what the argument is when the operation is called:

- an instance of a class, a model or not, at any depth of the arguments: its `@Masked` fields are masked with their pattern;
- the input of an operation of a model (create, update, patch, an `@Operation` method of the model): the object read from a request is not an instance of the model, so its top-level fields are masked with the `@Masked` fields of the model of the operation. The objects below it are plain objects;
- any other plain object, at any depth: only its key names are read (`password`, `secret`, `token`, `credential`, `authorization`), and a `SecretString` value is always masked.

So `@Masked` on the class that types the input of an operation of a service does **not** mask that input: the argument read from a request is a plain object, not an instance of the class, and a service operation has no model to take the fields from. A `cardNumber` or a `pin` field of such an input appears as sent in the `DryRunResult`, the operation events and their logs. For these inputs, type the field as a `SecretString`, name it so that its key is recognised, or make the operation one of a model.

An operation receives the properties of its input schema as separate arguments, and each one is masked as the value of the key it stands for, with what it contains, on every transport:

- `User.Login` called with `{ email: "me@webda.io", password: "…" }` has the arguments `["me@webda.io", "********"]` in its events, in the audit and in its `DryRunResult`;
- `Card.Create` has one argument per attribute of the model: the one of `number` reads `XXXX-XXXX-XXXX-3456`, the one of `pin` reads `********`.

The method is called with the values it was sent: only what the listeners, the audit and the logs read is masked. An argument that was not sent stays `undefined`, and a parameter that receives the context of the call reads `"[Context]"`.

The name decides for a parameter of a service operation: one that holds a secret under another name (`pin`, `code`) is not masked. Name it after what it is (`pinSecret`).

Example of a `"delegate"` operation of a service (`dryRun` is an option of `@Operation`, not of the `@Action` of a
model):

```ts
import { Operation, Service, useDryRun } from "@webda/core";

class MigrationService extends Service {
  @Operation({ dryRun: "delegate" })
  async migrate(): Promise<{ changes: string[]; applied: boolean }> {
    const changes = await this.plan();
    const applied = !useDryRun();
    if (applied) {
      await this.apply(changes);
    }
    return { changes, applied };
  }

  /** Compute the migration plan: it writes nothing */
  async plan(): Promise<string[]> {
    return [];
  }

  /** Write the changes of the plan */
  async apply(changes: string[]): Promise<void> {
    this.log("INFO", `${changes.length} changes applied`);
  }
}
```

A service that checks its caller inside its methods can do it for `"skip"` operations too: define
`authorizeDryRun(method, args)`, called instead of the method, and throw what the method would. Without it, a dry run does
not tell that the method would refuse.

### Enabling dry mode

Dry mode can be activated via:

1. **Configuration (`parameters.dryRun`)**:
   - `enabled: true`: Runs every operation in dry mode.
   - `enforce: ["Billing.*", "User.Delete"]`: Patterns of operations that always run dry.
   - `exclude: ["Health.*"]`: Patterns of operations excluded from global `enabled` or request flags. `exclude` never overrides `enforce`.
   - `allowRequest: true`: Allows clients to request dry mode via the `X-Webda-Dry-Run: true` HTTP header.
2. **CLI**: Global `--dry-run` flag:
   ```bash
   webda user delete <uuid> --dry-run
   ```
3. **Programmatically**: Using the `runDryRun(fn)` helper in tests or scripts.

Dry mode belongs to the execution, not to the context. Once a call is dry, everything it runs is dry: `useDryRun()` is
`true` and nested operations stay dry inside `runAsSystem()`, `runWithContext()` or a `callOperation()` made with a new
context such as `useSystem()`. It ends with the call: after `runDryRun(fn)` returns, or after a dry operation called
from a real one returns, the caller is not dry.

An operation listed in `exclude` runs for real when its request asks for dry mode, and so do the operations it calls on
its own context. The `X-Webda-Dry-Run: true` response header tells that the call made by the transport ran dry: an
operation that runs dry inside a real one (through `enforce`) does not set it.

## Input and output schemas

The input of an operation is validated against its input schema before the method is called, on every transport. The
schema is the one the compiler generates from the method parameters; `@Operation({ input, output })` and
`registerOperation()` can name another one.

A schema that is named has to exist: an operation that names an unknown input or output schema is refused when it is
registered, with an error that names the operation and the schema, and the application does not start. The usual
cause is a `webda.module.json` that is older than the code: build the application. An operation without input or
output uses `"void"`, which is also what a method without return value gets. A model exposed by the `DomainService`
without schema is reported with a warning at start: its operations do not validate their input.

The compiler writes an input schema for every method it exposes, even without parameter. A method that has parameters
and no input schema is therefore one the module does not know yet. It is never registered in silence:

- a service, a model or a behavior whose class the module declares does not start the application:
  `Operation Orders.Refund: its method has parameters and the application has no input schema 'Orders.refund.input'
  for it, its input is not validated: build the application (webdac build), its webda.module.json is older than its
  code`;
- a class the module does not declare (a service, a model or a behavior defined in a test) logs the same message as an
  error, once, and is registered without input validation as before.

A parameter with a default value and a rest parameter count as parameters.

The result of an operation is **not** validated by default: the output schema describes the response (OpenAPI,
GraphQL, gRPC, the generated clients). Set the `operationOutputValidation` application parameter to check it:

```json
{
  "parameters": {
    "operationOutputValidation": "warn"
  }
}
```

- `"warn"`: a result that does not match its output schema is logged with the operation, the schema and the failing
  paths, and is sent as it is.
- `"error"`: the call fails instead (a `500` on REST) and nothing of the result is sent.
- `"off"` or not set: no check.

What is checked is the public form of the result, as JSON, against the schema named by `output` (the `Output` view of
a model when it names a model). It costs one more pass over each result: use `"warn"` in development, and decide for
production. Not checked: a streamed result (an async generator), bytes, what a method writes to the context itself, an
operation whose output is `"void"`, and the result a transport takes to build its own answer (the reads of GraphQL,
whose schema types each field). An output schema that cannot be compiled is reported once and skipped.

An object of a model is checked on the attributes it holds, not on the ones it lacks: `<Model>.Create` accepts an object
without its required attributes, and such an object is answered as it is stored. Its types, formats and unknown
attributes are checked.

The tests check it: `WebdaApplicationTest` sets `operationOutputValidation` to `"error"` unless the configuration of
the test sets it, so an operation that answers something else than it declares fails the test that calls it. A test
whose objects or stubs do not follow their schema on purpose runs its calls in `withUncheckedOutputs()`:

```ts
import { withUncheckedOutputs } from "@webda/core/lib/test/index.js";

declare const callLegacyOperation: () => Promise<void>;

await withUncheckedOutputs(() => callLegacyOperation());
```

## Unknown input properties

A property the input schema does not declare is refused with a `400` naming it, on every transport: a misnamed `query`
would otherwise return every object. A schema written by hand accepts others with `"additionalProperties": true`. The input
is not checked when the method takes the context or declares no parameter: it reads the input itself.

The check covers the properties at the top of the input. The schemas the compiler generates close the nested objects too;
in a schema written by hand, set `"additionalProperties": false` on each nested object, and on a schema built with `anyOf`,
`allOf` or `$ref`, which stays open.

## Input limits

The input of an operation is parsed and sanitized before anything else runs. It can nest up to 1,000 levels of arrays
and objects: beyond it, the request is refused with a `400` (`Input nests more than 1000 levels`), on every transport
(REST, GraphQL arguments, gRPC and MCP). Most of the code that handles an input is recursive, so a deeper one would fail
later, half-way through. Change the limit with `parameters.maxInputDepth`:

```json
{
  "parameters": {
    "maxInputDepth": 100
  }
}
```

A create, an update or a patch can add up to 1,000 links to an object: beyond it, it is refused with a `400` before any
target is loaded. The links the object already holds are not counted. Change the limit with `parameters.maxInputLinks`.

A Markdown text (`@sanitize markdown`) that would take too much to parse is refused with a `400` that names its attribute
(`notes: Markdown nests more than 100 block quotes and lists on a line`), before it is parsed. The answer only depends on
what the request holds:

- a text has 262,144 characters at most;
- a line can be in 100 block quotes and list items;
- the work and the memory the texts take are estimated from their lists, their headings, their number of paragraphs and the
  delimiters of each paragraph (`[`, `<`, `` ` ``, `*`...). Ordinary documents of this length are accepted: a changelog
  with 5,000 links, a list of 5,000 items. A single table with more than about 1,000 rows full of links and code is
  refused, and so is a text with thousands of nested lists or empty lines;
- the texts of a request share the work, whatever the number of its operations (GraphQL mutations, `Sync.Push`). A text that is
  refused takes nothing from the others. `Sync.Push` puts off the mutations that only lack what the others used. A text with raw HTML or an unsafe link counts twice or more, as it is parsed again
  once it is corrected.

The process answers nothing else while it parses. With these limits, the slowest requests we found take 0.75 second, the
parser keeps up to 125 MB, and the process grows by up to 280 MB with what is not collected yet (measured on a recent
laptop). As a last resort, it is stopped after 2 seconds, which a slow or paused server can reach with a text the estimate
accepts. The text is not wrong, and the client can send the request again: the answer is a `503` with the code `BUSY`. It is
`BUSY` over GraphQL and in the result of an MCP tool, `UNAVAILABLE` over gRPC, and a WebSocket closes with `4503`. A stream
ends there: the operation has received the messages before this one.

An application that stores long documents raises all these limits, but the 100 levels, with one parameter:

```json
{
  "parameters": {
    "maxMarkdownLength": 1048576
  }
}
```

The time and the memory a request can take grow in proportion: with 1,048,576 characters, 3 seconds and 500 MB kept, and the
parser is stopped after 8 seconds. A lower value only shortens the texts: the limits of the request stay the same. Any client that can write such an attribute can use them: check the heap of the process
(`--max-old-space-size`), and how many of these requests a client can send.

The messages of a streamed input are sanitized and validated one by one, like the body of a request: the same text is
accepted or refused over gRPC, a WebSocket and REST. Each message can take as much Markdown work as a request, and the
stream earns that much every 5 seconds: when its messages take more, the next one waits. A message without a text never
waits. A stream is never refused for its length nor for its speed: while the server is busy with a message, it stops
reading from the client. It takes about 2,000 short Markdown texts per second, or one large document every few seconds.

An operation that does other work for each message can still be too slow for its client. A burst above
`webSocketMaxQueuedMessages` or `maxQueuedMessages` (1,000 messages waiting) then disconnects it, as when the messages have
no text: the client waits for an acknowledgement of the operation from time to time, or the limit is raised.

A stream sending without pause takes 3 to 35% of a processor core for its Markdown (measured on a recent laptop). This is
per stream: a gRPC connection can hold several, a node opens up to `webSocketMaxSockets` WebSockets (10,000), and 15 streams can fill a core. They
are served in turn, so the other requests wait for one message at most. When the client leaves, nothing more is parsed; the
messages sent before a normal close of a WebSocket are still received, unless they have to wait for more than 5 seconds.

These limits do not apply to a value read with the `raw` option of `getInput()`.

An input that does not match its schema is a `400` whose `details.errors` lists the first 100 validation errors; the
message ends with the number of the others (`; and 12 more`). The size of the error does not depend on the input: a path
over 256 characters is cut in the middle (`/labels/aaaa...(1500 characters omitted)...aaaa/names/0`), a message or a
parameter over 1,024 characters too, and fewer errors are listed when they exceed 128 KB.

### Time of the validation

The process answers nothing else while it validates an input against its schema. What is promised: the validations of the
inputs of a request, on every transport and in `Sync.Push`, hold the process for `maxValidationTime` at most, 1 second by
default. A clock stops them: the answer is a `503` with the code `BUSY` (`UNAVAILABLE` over gRPC). Each message of a streamed
input has its own time.

- Only a small input, checked by a schema that is proven to be fast, has no clock, and costs what it did. For the others the
  clock costs less than a tenth of a millisecond.
- The references (`$ref`) that are followed, the items, the names and the characters read are counted, and an input
  that needs more than 10,000,000 of them is a `400` (`The input takes too much work to validate`). A recursive type
  with a union reaches one of the two limits with 23 levels, when two branches of the union each validate the type
  again before they fail. The first property that does not match ends a branch: declare the one that tells the
  branches apart (`kind: "a"`) before the recursive one, or put the recursion in one branch.
- A small input gets all its errors. A large one, above 100,000 of what is counted, or 1,000,000 divided by the size
  of the schema when that is less, only gets the first, with the ones of each branch when it is a union: the list of
  its errors could fill the memory. For a schema of 100 values, that is a list of thousands of objects, or a text of
  80,000 characters. The limit is 2,000 for a schema that refers to another one. Correct the error, and the next one
  comes.

Change the time, and the 10,000,000 in proportion, with one parameter:

```json
{
  "parameters": {
    "maxValidationTime": 3000
  }
}
```

The parameters of the services have no limit. The values that a service validates itself (`validateSchema`,
`validateModelSchema`) have the same limits: in a request, they share the time of its inputs.

**Patterns.** Until the clock stops it, a `@pattern` that can match the same text in several ways holds the server with a
text of 30 characters: `^([a-z]+)*$`, `^(\w+\s?)*$`. The start logs a warning with the patterns of the operation inputs and of the
models that repeat a group, as these can: check that each character can only be matched in one way (`^[a-z]+(-[a-z]+)*$` is
right), or write them so (`^[a-z]*$`, `^\w+(\s\w+)*$`). The time of a pattern like `^[^@]+@[^@]+\.[^@]+$`, or of one without
`^`, grows with the square of the text or more: there is no warning, and the clock stops it with a text of tens of thousands of
characters. `@maxLength` does not protect a pattern: both are checked, to answer all the errors.

A pattern has no clock on a small text when it is made of characters and classes with their quantifiers, between `^` and `$`,
with one repetition without limit: `^[a-zA-Z0-9_]+$`, `^\d{4}-\d{2}$`.

## Operation lifecycle and transactions

`callOperation` runs every operation through the same steps, whatever the transport:

1. Authorization, then input validation, see [Order of the checks](#order-of-the-checks)
   (`permissionQuery` is not supported: `webdac build` fails on an operation that has it, and so does the start of the
   application for one that an older build let through. Use `permission`)
2. **Transaction begin**: every registered transaction participant is begun
3. `Webda.BeforeOperation`: every listener is awaited, and one that throws refuses the call with its error
4. The method; a streamed result is fully written to the client before the next step
5. **Transaction commit**, participants in registration order
6. `Webda.OperationSuccess`: audit and IAM listeners only ever see committed data

The listeners of `Webda.OperationSuccess` and `Webda.OperationFailure` are awaited before the caller gets its answer,
never longer than one second: an audit entry is stored when the answer leaves. What they throw is logged and changes
nothing for the caller. Both events carry the `duration` of the call in milliseconds and its `arguments`, their secrets
masked (see [Masking sensitive fields](#masking-sensitive-fields)); `context.getTransport()` tells how the call came in (`http`, `websocket`, `graphql`, `grpc`, `mcp`, `cli`,
`cron`, `async`, `workflow`, or `internal` for a call made by code).

On any failure (a check, `begin`, the method, the stream or a `commit`), the participants not committed yet are
**rolled back** and then `Webda.OperationFailure` is emitted; the original error is rethrown. An error thrown by a
rollback is logged and never hides it.

A transaction participant implements `OperationTransactionParticipant` (`begin`, `commit`, `rollback`) and is
registered with `registerOperationTransactionParticipant`. Without registered participants nothing changes. The SQL
stores (`PostgresStore`, `SQLiteStore`) are participants when configured with `transaction: "operation"`, see
[PostgreSQL transactions](../Modules/postgres/PostgresStore.md#transactions).

- The transaction follows the async call chain of the operation, not the execution context: code running inside the
  operation under `runAsSystem` or in a nested `callOperation` takes part in it. `useOperationTransaction()` returns it.
- Nested operations join the transaction of the outermost operation: only the outermost one begins and finishes it
  (no savepoints).
- `transaction: false` on an operation (`@Operation({ transaction: false })` or `registerOperation`) asks the
  participants to stay out, e.g. for a long streaming read that should not hold a database connection.
- `runWithTransaction(fn)` runs code outside an operation (CLI, queue workers, tests) in a transaction of the
  registered participants, or joins the current one.
- Participants commit one after the other: when the commit of a second participant fails after the first one
  committed, the first one stays committed (no two-phase commit).
- Repository events (`Created`, `Updated`...) are emitted when the statement runs, before the commit: a listener may
  see data that is later rolled back.

### Order of the checks

A caller is authorized before the input is read: a refused one gets the same answer whatever the body is, and the body is
neither received, parsed, sanitized nor validated.

1. Feature flags, `permission` query, MFA freshness
2. Operation authorizers, before the input: exactly for the ones that never look at it, otherwise in probe mode ("could
   the caller call it with some input?")
3. The static `canAct` of the model, for a static method or a static action: an early check, which only spares the input
   of a refused caller
4. The input is read, sanitized and validated (400, 413...). A property its schema marks with `"x-webda-query": true`,
   as the `query` of `<Models>.Query`, must be a query that parses: `Query syntax error` (400), whatever the transport
5. Operation authorizers that need the input, with the validated input
6. `Webda.BeforeOperation`
7. `canAct`, which has the last word: the static one again, with all that the previous steps put on the context, or the one
   of the object once it is loaded
8. The method

The early check has less context: a static `canAct` that only allows what a later step puts on the context refuses the call.
Every refusal of steps 1 to 3 and 5, except a feature flag, emits `Webda.OperationRefused`, once per call, then
`Webda.OperationFailure`. The refusal is answered once the listeners of `Webda.OperationRefused` are done, or after one
second.

An operation without input (`void`) or with a streamed input asks its authorizers once, in step 2.

What needs the input is decided after its validation: an authorizer refusing a value of the input, and the `canAct` of an
object. Such a caller gets a 400 for an invalid input.

An authorizer declares that it never looks at the input with `needsInput: false`. It is then asked once per call, with
`probe: false`, and reading `options.input` throws: a wrong declaration refuses the call.

```ts
import { registerOperationAuthorizer } from "@webda/core";
import type { OperationContext } from "@webda/core";

registerOperationAuthorizer(async (context: OperationContext) => context.getSession().isLogged() || "login required", {
  needsInput: false
});
```

The option is kept on the function as its `needsInput` property, which can also be set directly
(`Object.assign(authorizer, { needsInput: false })`).

Any other authorizer is asked twice for an operation with an input. In probe mode it must answer `true` when its decision
depends on the input, and it must not count the call:

```ts
import { registerOperationAuthorizer } from "@webda/core";

registerOperationAuthorizer(async (context, operationId, operation, { probe, input }) => {
  if (operationId !== "Billing.Refund") return true;
  if (!context.getSession().isLogged()) return "login required";
  return probe || input.amount < 100 || "amount too high";
});
```

During a stream the authorizers are asked again with `renewal: true` and the input of the call. Refuse a caller who lost the
right, do not count a new call, and read again what the decision needs: what was kept on the context when the call was
accepted may have changed. An authorizer that throws, for example because its own store is down, refuses as it does for a
new call: the stream ends at once, without the grace of the sessions. To keep it, return `true` on such an error, only when
`renewal` is set.

A transport that reads or completes the input itself does it in the `prepareInput` option of `callOperation`, called
between steps 3 and 4. To check a call without running it, use the two steps of `canCallOperation`:
`{ step: "access" }` before the input is read, then `{ step: "input", input }`. `getOperationRefusal` takes the same
arguments and returns the error the call would throw, `undefined` when it is allowed: a transport that answers the
call itself tells a ban (`429`) or a missing second factor from a missing permission, and gets `NotFound` for an
operation that does not exist or that a feature flag turns off.

A transport that builds its answer from the objects themselves passes `takeResult`: it receives what the method
returned, as it returned it, and nothing is written on the context. GraphQL reads this way: the fields of a model are
resolved on the object, which gets its public form field by field. The events are the ones of any other call.

Over GraphQL the document is parsed before any operation is known; the arguments are sanitized and validated after the
authorization.

### Calling an operation from an operation

An operation can call another one with `callOperation`. With a context of its own (`useSystem()`, a new
`OperationContext`), the result is written on that context, where the caller reads it. On the context of its caller, the
nested operation runs as the same caller, with the same checks and the same events, and **writes nothing**: the body of
the context is the answer of the operation the transport called.

```ts fragment
@Operation()
async checkout(cart: string): Promise<Receipt> {
  let stock: StockReport;
  // What Stock.Reserve returned, as it returned it: nothing is written on the context
  await callOperation(useContext<OperationContext>(), "Stock.Reserve", {
    takeResult: result => (stock = result as StockReport)
  });
  // The answer of the request is the receipt
  return this.receipt(cart, stock);
}
```

- The nested operation reads its input where its caller did: the parameters and the body of the context. To give it
  another input, call it with a context of its own.
- Without `takeResult` the result of the nested operation is dropped. When the operation the transport called then
  answers nothing itself (it returns nothing and wrote nothing), a warning names both operations, once per pair: the
  request has an empty answer. Pass `writeResult: true`, or a `takeResult` that ignores the result when it is not
  needed.
- A call that a dry run skips hands its `DryRunResult` to `takeResult`, nested or not, with `{ dryRun: true }` as
  second argument (`takeResult: (result, { dryRun }) => …`), for a caller that would take the report for what the
  method returns: with `takeResult` nothing is written on the context.
- `writeResult: true` asks the nested operation to answer for its caller: its result, or its `DryRunResult`, is written
  on the context, and its chunks when it streams. The caller then returns nothing.
- A nested operation that streams its result needs somewhere to write it: without `writeResult` or a context of its own
  the call fails, with an error that names the operation.
- A method that writes on the context itself (`context.write()`) is not stopped: only what `callOperation` writes
  follows the rule.

During the nested call the `operation`, `operationContext`, resolved input and declared subject that the context
returns (`context.getExtension("operation")`) are those of the nested operation; the caller reads its own again when
the call returns. Each call keeps them for itself: several operations called at the same time on one context
(`Promise.all`) each read their own, and none of them answers for the caller.

What describes the answer of the context stays shared by every call on it: `operationStreaming`, set once an
operation streams its result on the context, and the renewal of the authorization of a long stream, which asks again
for the operation the transport called and not for the ones it calls. A stream that stands for other operations (the
watch of an offline sync reads models) has them asked too: before it gives its stream, its method calls
`addOperationRenewal(context, renew)`, and `renew` calls `renewOperationAccess(context, operationId, { input })` for
each of them, which throws for a caller that lost the right. Give each operation a context of its own when
several of them are called at the same time on behalf of a transport, as the GraphQL service does for its fields.

## The same call on every transport

Every transport ends in `callOperation`: what the sections above describe does not depend on how the call came in.
`context.getTransport()` is the only thing that tells them apart.

| Stage                          | REST and `/operations` | GraphQL                                         | gRPC       | MCP tool                 | MCP resource | CLI, cron, async job | Offline sync, per model operation       |
| ------------------------------ | ---------------------- | ----------------------------------------------- | ---------- | ------------------------ | ------------ | -------------------- | --------------------------------------- |
| Feature flags                  | yes                    | yes                                             | yes        | yes, the tool is unknown | yes          | yes                  | yes                                     |
| Permission, MFA, authorizers   | yes                    | yes                                             | yes        | yes, the tool is unknown | yes          | yes, as their caller | yes, once per request without the input |
| Input sanitized and validated  | yes                    | yes, after the GraphQL types                    | yes        | yes                      | the key      | yes                  | with the rules of the model             |
| `canAct` of the model          | yes                    | yes                                             | yes        | yes                      | yes          | yes                  | yes                                     |
| Events, and the audit          | yes                    | yes                                             | yes        | yes                      | yes          | yes                  | each mutation; a refused read           |
| Dry mode                       | yes                    | yes                                             | yes        | yes                      | a read runs  | yes                  | the mutation is not written             |
| Output checked with its schema | when asked             | writes when asked; a read has its GraphQL types | when asked | when asked               | when asked   | when asked           | no, the DTO of the model                |
| `@Masked` in events and logs   | yes                    | yes                                             | yes        | yes                      | yes          | yes                  | yes                                     |

The output is checked only when the `operationOutputValidation` parameter asks for it (`warn` or `error`), see
[Input and output schemas](#input-and-output-schemas): it is off by default, for every transport alike.

The first five columns, and the calls made by code, are what the tests of the repository compare:
`sample-apps/blog-system/test/transport-parity-test.ts` runs one scenario through the REST routes, the `/operations`
route, GraphQL, gRPC, MCP tools, and `callOperation` on a context without request, as a job calls it. On a model: create,
read, query, update, delete, an object that does not exist, an invalid input, a query that does not parse, a refusal by
an authorizer, a refusal by `canAct`, and each write in dry mode. On an operation of a service and on a streaming one
(a GraphQL subscription, a gRPC server stream, the chunks of a REST stream and of an MCP tool): a call, a refusal by an
authorizer, a feature flag that turns the operation off, and dry mode. On an operation that takes a secret as an
argument of its own (`User.Login`): a call that fails and dry mode. It then asserts that the answers and the
`Webda.BeforeOperation`, `Webda.OperationSuccess`, `Webda.OperationFailure`, `Webda.OperationRefused`,
`Webda.OperationDryRun` and `Webda.OperationDisabled` events are the same, and that the events that end a call carry
the same payload: the transport of the call (`context.getTransport()`), the address of the caller, the arguments with
their secrets masked, and the subject. A second test compares the read of an MCP resource with the REST read.
`packages/sdk/src/transport-parity.spec.ts` does it with the generated clients of REST, GraphQL and gRPC. The command
line, the crons and the async jobs call `callOperation` with a context of their own, the system for the first two and
the stored caller for a job. The scenario runs that call with the session of its caller and no request: the events
carry the transport `internal` and no address, and nothing else differs. The launch of a job, its queue and its runner
are tested in `packages/async`, and the system context, which passes the permissions, is not part of the comparison.
The check of the output is the same code for every caller, and is tested once, not per transport. One difference is
left out of the comparison: a call refused before its input is read (permission, MFA, an authorizer at its `access`
step) reports its `Webda.OperationFailure` with the subject on a REST route, which reads the key in its path, and
without it on the other transports.

What differs, on purpose:

- **How a refusal is worded.** 403 over REST, `PERMISSION_DENIED` over GraphQL and gRPC, a result starting with
  `FORBIDDEN:` for an MCP tool. A tool its caller may not call at all (permission, MFA, an authorizer that refuses
  without the input, a token scope) is not listed and answers `Unknown tool`, as a tool that does not exist: the server
  still emits `Webda.OperationRefused` and `Webda.OperationFailure` for it, on a context that has the transport
  (`mcp`) and the request of the call (its address and forwarded headers), so the audit and the rules that count
  refusals see the same call as on the other transports. It is the same for a call answered with an HTTP `403`
  `insufficient_scope` challenge.
- **What a dry write answers.** The `DryRunResult` over REST, gRPC and MCP, the type of the mutation over GraphQL.
- **Offline sync does not call the model operations.** `Sync.Pull`, `Sync.Snapshot` and `Sync.Push` are operations
  like any other. A mutation is applied by the service with the rules of the model, and a read is a query of its own:
  for each of them the service asks the rules of the model operation it stands for (`<Model>.Create`, `.Patch`,
  `.Delete`, `.Get`, `<Models>.Query`) with the code of the other transports, and sends the events of a call for each
  mutation. What does not depend on the input is asked once per operation and request, a refused mutation is a
  `FORBIDDEN` result of the push and not an error of the request (`BUSY`, which the client sends again, when the
  refusal is a `429`), and one that runs dry is rejected with `DRY_RUN`. A model that has operations is written
  through them only: a mutation whose operation is not registered is rejected.
  See [the rules of the model operations](../Modules/offline/README.md#the-rules-of-the-model-operations);
  `packages/offline/src/server/modeloperations.spec.ts` tests them. The sample application has no sync service, so
  the scenario above does not run through a sync: `packages/offline/src/server/parity.spec.ts` compares, for a create,
  a patch, a delete and their refusals, the events of a mutation with the events of the same operation of a
  `DomainService` called directly. They have the same names in the same order and the same operation, the same
  subject for a change that is applied and the same error for one that is not. Three things differ, by design:
  - the `arguments` of a call are one value per property of the input schema, the ones of a mutation the objects it
    writes (the input of a create; the key, then the changed attributes and `_rev`, for a patch): they hold the
    same attributes;
  - the key of a created object is the one the client chose;
  - an object its model refuses to write (`canAct`) fails the mutation before the `Webda.BeforeOperation` listeners
    are asked, and a call after them.
- **GraphQL calls that are not one operation each.**
  - A list with its `total` is one `<Models>.Query` call, which counts when the selection names `total`.
  - Opening a subscription is one `<Model>.Get` or `<Models>.Query` call. What it delivers afterwards is not a new
    call: the authorization is asked again as a renewal (see [Order of the checks](#order-of-the-checks)), without
    events.
  - A subscription to a streaming operation is one call of it, authorized once: what refuses it before its method
    gives its stream (a feature flag, the caller, the input, a `Webda.BeforeOperation` listener, an object that is
    missing or that `canAct` refuses) is the error of the subscription, with the events of a refused or failed call.
    What fails once it streams ends the stream.
  - A subscription to the events of a class reads nothing: it is authorized, and each event is checked for its
    subscriber.
  - `Me` calls `Auth.Me` when a service registers it, as `GET /auth/me` does: its checks, its events and its audit
    entry. Its fields are then resolved on the user. Without a session it answers `null` and calls nothing; without
    such an operation the authorizers are asked under the id `Auth.Me`.
  - A model no `DomainService` exposes has no operation to call. Its queries and subscriptions ask the same checks, in
    the same order, under the id `<Model>.<Action>`: a refusal emits `Webda.OperationRefused`, and nothing else is
    emitted nor audited. A session waiting for its second factor is refused there, where an operation treats it as
    anonymous.

## Rules that name operations

A `deny`, a feature flag or an exclusion that names an operation that does not exist protects nothing. Once every service
is initialized, and before anything is served, `Core` compares the rules with the registered operations and **does not
start** (`FatalInitError`) when one names no operation. The message has every wrong rule, with the id to use when only
the singular or plural name of the model differs:

```
Operation rules without effect:
 - The deny statement 0 of the IAM policy Readers names Post.Query, which is not a registered operation: use Posts.Query
```

| Rule                                                                                     | Names no operation |
| ---------------------------------------------------------------------------------------- | ------------------ |
| Feature flags, from the configuration or `registerOperationFeatureFlag()`                | does not start     |
| `scope` and `policies` of the `IAMService`, and the `deny` statements of stored policies | does not start     |
| `rules`, `requireCaptchaOperations` and `ignoreOperations` of `Fail2BanService`          | does not start     |
| `!` exclusions of the transports' `operations` and of `exposeOperations` (GraphQL)       | does not start     |
| `operations` of the `AuditService`                                                       | does not start     |
| `dryRun.enforce` parameter                                                               | does not start     |
| `dryRun.exclude` parameter                                                               | warning            |
| Inclusions of the same lists of the transports                                           | warning            |
| `allow` statements of stored IAM policies                                                | warning            |
| `scopesSupported` of the OAuth and MCP services, scopes of the static OAuth clients      | warning            |

The warnings are for the rules that only open what they name: they may wait for an operation registered after the start,
or name the ones of another application. A pattern counts as one rule: it is right when it matches at least one
operation. An operation that a restricting rule names must be registered by the `resolve()` or `init()` of a service.

An exclusion that names the operations of a model but leaves some of them is a warning: `!Post.*` does not exclude
`Posts.Query`, so the list is still served. Exclude `Posts.Query` too, or name each operation to exclude.

The rules that restrict together are checked together: every `deny` of an `IAMService`, the feature flags, the rules of a
`Fail2BanService`. When an operation changed id, one of them must name the new one. A warning tells when it is another
rule than the one that covered the previous id: make sure that both apply to the same callers.

A rule can name the operations of a module that some deployments do not have. Declare them in the parameters of the
application, and the rule is a warning while none of them is registered:

```jsonc
{
  "parameters": {
    "optionalOperations": ["Mailer.*", "Audit.Query"]
  }
}
```

Each entry is an id or a `Service.*` pattern. As soon as one of its operations is registered, the entry has no effect:
the rules are checked as the others, and a `deny` on `Mailer.Sned` stops the start.

The `IAMPolicy` operations refuse to store a policy that would stop the next start. A policy written another way while
the application runs, or a configuration updated at runtime, is reported as an error in the logs: it does not stop the
application. A stored `deny` that stops the start is corrected with
[`webda iam repair-policies`](../Modules/iam/README.md#repairing-the-stored-policies). The scopes of a token are not known before the request: a scope that names no
operation gives access to nothing.

A service adds its own rules with `getOperationRules()`.

## Feature flags

Operations can be gated by a named feature flag. When a flag evaluates to off for the caller, the operation behaves as if it did not exist: transports omit it from listings (`canCallOperation()` returns `false`) and direct invocations fail with `404 NotFound` (`"<id> Unknown"`), hiding validation schemas and permissions.

### Declaring a flag on an operation

In code, use `@Operation({ featureFlag: "flag-name" })` or `@Action({ featureFlag: "flag-name" })`. Setting `featureFlag: true` automatically uses the operation's id as the flag name:

```ts fragment
@Operation({ featureFlag: "new-checkout" })
async checkout(cart: Cart): Promise<Order> { /* ... */ }

@Operation({ featureFlag: true }) // flag name = "Orders.Export"
async export(): Promise<Url> { /* ... */ }
```

Model `@Action`s support `featureFlag` as well, propagated by the compiler into operation metadata:

```ts fragment
@Action({ featureFlag: "bulk-archive" })
async bulkArchive() { /* ... */ }
```

### Configuration mapping

Flags can also be attached to operations via configuration without modifying code. This is particularly useful for DomainService CRUD operations (`Posts.Create`, `Users.Delete`, etc.):

```jsonc
{
  "services": {
    "featureFlags": {
      "type": "Webda/FeatureFlags",
      "flags": {
        "safe-delete": false
      },
      "operations": {
        "Posts.Delete": "safe-delete",
        "Admin.*": "admin-v2"
      }
    }
  }
}
```

If an operation has both a code flag and a configuration mapping, **all** flags must evaluate to true for the operation to be enabled.

### NotFound semantics and transport gating

- **Fail closed**: By default, if no provider recognizes a flag, the flag is off.
- **REST**: Routes remain registered, but invocations return `404 NotFound`. WebSocket upgrade requests return `404` when gated by an inactive flag. The OpenAPI specification is static: a flagged operation stays in it, annotated with `x-webda-feature-flag: <flag>` (an array when several flags apply).
- **MCP**: Disabled operations are omitted from `listTools` for callers who do not satisfy the flag.
- **GraphQL**: Disabled operations fail subscriptions with `NOT_FOUND`; the schema stays static.
- **gRPC**: a call to a disabled operation ends with the `NOT_FOUND` status.
- **Async jobs**: a disabled operation cannot be scheduled (`NotFound`) and is left out of the listing. The flag is evaluated again when the job runs, so a job queued while the flag was on fails with `NotFound` once it is turned off.
- **Audit / Events**: When a disabled operation is called, `Webda.OperationDisabled` is emitted (`{ context, operationId, flag }`) and `operation_disabled_total` is incremented. Neither `Webda.BeforeOperation` nor `Webda.OperationFailure` is emitted. It is the same for a call a transport answers itself: an MCP tool that is not listed, a GraphQL subscription, a GraphQL query on a model no `DomainService` exposes, an offline sync. A listing emits nothing. A transport of yours that refuses such a call without `callOperation` asks `isOperationCallEnabled(context, operationId)` in place of `isOperationEnabled`.

The flags themselves are evaluated by the registered `FeatureFlagProvider`s: see [Feature flags](../Modules/core/FeatureFlags.md) for the configuration-backed `Webda/FeatureFlags` service and how to plug an external provider.

### Programmatic flag evaluation

Business logic can check feature flags directly using `isFeatureEnabled()`:

```ts
import { isFeatureEnabled } from "@webda/core";

if (await isFeatureEnabled("new-pricing")) {
  // use new calculation
}
```

## Calling operations from a frontend

[`@webda/sdk`](../Modules/sdk/README.md) generates a typed client from the operations of the application: every
non-hidden operation is an entry of the generated `Operations` interface, callable with `api.call("Task.Get", { uuid })`,
consumed with `api.stream("Audit.Tail", { since })` when it streams, and the operations of a model are wrapped by a
model client (`api.Task.get(uuid)`, `api.Task.query("status = 'open'")`, `api.Task.archive(uuid, { reason })`) backed
by a normalized cache. The REST routes of the operations are read from the router, so what the transport exposes is
exactly what the SDK calls.

## See also

- [Core Routing](../Modules/core/Routing.md)
- [Model Actions](../Modules/models/Actions.md)
- [Frontend SDK](../Modules/sdk/README.md)
