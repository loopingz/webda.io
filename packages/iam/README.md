# @webda/iam module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/iam)](https://www.npmjs.com/package/@webda/iam)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

AWS-IAM-like policies for Webda operations, evaluated with [Casbin](https://casbin.org).

Policies allow or deny operations (by operation id glob) for principals, with optional conditions on the caller,
the context and the operation input. A matching `deny` always wins; with no matching `allow` the call is refused.

## Configuration

```jsonc
{
  "services": {
    "iam": {
      "type": "Webda/IAMService",
      "scope": ["*"],
      "policies": [
        {
          "name": "TaskEditor",
          "statements": [
            { "effect": "allow", "operations": ["Tasks.*"], "condition": "r.ctx.input.status != 'archived'" },
            { "effect": "deny", "operations": ["Tasks.Delete"] }
          ]
        },
        { "name": "Login", "statements": [{ "effect": "allow", "operations": ["Auth.*"] }] },
        {
          "name": "IAMAdmin",
          "statements": [
            {
              "effect": "allow",
              "operations": ["IAMPolicy.*", "IAMPolicies.*", "IAMPolicyAttachment.*", "IAMPolicyAttachments.*"]
            }
          ]
        }
      ],
      "attachments": {
        "group:editors": ["TaskEditor"],
        "group:admins": ["IAMAdmin"],
        "anonymous": ["Login"]
      }
    }
  }
}
```

> With `scope: ["*"]`, **every** operation needs an allow, including login operations for anonymous callers:
> attach a policy to `anonymous` for them, or narrow `scope`.

A `scope`, a configured statement or a stored `deny` that names no registered operation stops the start, see
[Rules that name operations](../../docs/pages/Concepts/Operations.md#rules-that-name-operations).

## Principals

`user:<uuid>`, `group:<name>` (from `User.getGroups()`), `authenticated`, `anonymous`.

Applications authenticated by `@webda/oidc`: `app:<namespace>/<name>`, `app-issuer:<issuer>`, `app-group:<group>`,
`authenticated-app`. The namespace is the one of the trusted issuer: a `deny` attached to a name without a known one stops
the start in the configuration, and is logged as an ERROR when it is stored.

A logged-in caller whose user record cannot be loaded is refused; it is never treated as group-less.

## Conditions

Casbin expressions over `r.ctx`:

| Field               | Content                                            |
| ------------------- | -------------------------------------------------- |
| `r.ctx.operationId` | operation id                                       |
| `r.ctx.user`        | `{ uuid, groups, roles }`, undefined for anonymous |
| `r.ctx.session`     | session (read-only JSON copy)                      |
| `r.ctx.input`       | validated operation input (read-only JSON copy)    |
| `r.ctx.http`        | `{ method, ip, host }` for HTTP calls              |
| `r.ctx.now`         | epoch milliseconds                                 |

`r.ctx.http.ip` is the client address resolved by the `HttpServer`: behind its `trustedProxies`, the address the last
trusted proxy saw in `X-Forwarded-For`, never the raw header. The address is in its canonical form: an IPv4 client is
always reported as an IPv4 address (`127.0.0.1`, not `::ffff:127.0.0.1`), and an IPv6 address is lowercase and
compressed (`2001:db8::1`), so it can be compared with `==` as well as with `ipMatch`.

Allowed: literals, arrays, comparisons, `&&`, `||`, `!`, arithmetic, `? :`, and the functions `globMatch`, `keyMatch`,
`ipMatch`, `includes`. Access to `constructor`, `__proto__` and `prototype`, other functions, and computed keys that
are not literals are rejected. A condition that fails while evaluated refuses the call.

- Write fields plainly as `r.ctx.<field>...`. Forms Casbin would not rewrite (`[r.ctx.x]`, `a?r.ctx.x:1` without
  spaces, `r['ctx']`, `(r).ctx`) are rejected, as are string literals containing `r.` / `p.` patterns after whitespace
  or operators.
- The result is coerced to a boolean (truthy/falsy), so `r.ctx.input.force` is a valid condition.
- `input` and `session` are JSON copies: Dates become ISO strings. The full session is visible to conditions (only a
  boolean comes out), so policy authors are trusted with it.
- `r.ctx.input` is the input validated against the operation's input schema. An operation **without an input
  schema** exposes `r.ctx.input` as `{}`: conditions on its input see nothing (an allow on `r.ctx.input.x` never
  matches, a deny on it never applies).
- `globMatch` is IAM's own matcher, also used for statement `operations` and `scope`: `*` (any sequence) and `?` (one
  character), not crossing `/`. No braces, extglob or character classes; arguments over 1024 (pattern) / 8192
  (value) characters fail the condition. Statement `operations` and `scope` patterns may only contain
  `A-Z a-z 0-9 _ . * ? -`.

## Runtime policies

`IAMPolicy` (`name`, `description`, `statements`) and `IAMPolicyAttachment` (`principal`, `policy`) models add
policies at runtime; map them to a store. Their operations are always governed by IAM. A stored policy may not reuse a
configuration policy name.

### When a change is applied

| Where                                                            | Delay                                       |
| ---------------------------------------------------------------- | ------------------------------------------- |
| The instance that made the change                                | `reloadDelay` (100 ms)                      |
| The other instances                                              | `versionInterval` (5 seconds)               |
| The other instances, with a `ClusterService` of `@webda/runtime` | `reloadDelay`, once the message is received |
| A change that IAM does not see (below)                           | `reloadInterval` (300 seconds)              |

After each change, the instance writes a new version in the `iam:policies` entry of the `Registry`. The others read this
entry every `versionInterval` seconds, and the policies only when it changed: the store of the `RegistryEntry` model has
to be shared by the instances, a warning is logged when it is in memory. The message of the `ClusterService` only asks to
read the policies again, it never carries one.

IAM does not see these changes:

- made directly in the database, by `updateMany` or `deleteMany`, or by a process without an `IAMService`;
- made by an instance of a version of `@webda/iam` without this entry, during a rolling update;
- made by an instance that is killed after it wrote the policy and before it wrote the version.

A store with late reads (a read replica, eventually consistent queries) can answer with the former policies just after a
change: the instance then keeps them until `reloadInterval`. Read the IAM models and the `Registry` from the primary, or
lower `reloadInterval`. With a store in memory or in a local file, a change never reaches the other instances.

Without changes, each instance reads one entry about 17,000 times a day, and the policies every `reloadInterval`.

When the version cannot be read, a WARN is logged and the policies are read every 30 seconds instead: nothing is refused.

When the store of the policies does not answer, an ERROR is logged and the last policies are used for `maxStale` seconds
(300, never less than two `versionInterval`). The operations in `scope` are then refused until it answers. A running
application that had no stored policy or attachment at the last read is not refused, unless the version tells that one
was added. When the store does not answer at the start, the service does not start and these operations are refused.

The `healthPath` of the `HttpServer` still answers 200, with `"degraded": true`; the log names the service. When the
`Registry` never answers, saving a policy takes up to 10 seconds more.

`versionInterval: 0` disables
the version: the other instances then see a change after `reloadInterval`, and `maxStale` is at least two of these. With
both at 0, nothing is read again and the last policies are kept without a limit.

A stored policy that is not valid, written outside the API, is named in an ERROR at each rebuild. The other policies are
applied, with its last valid version if there was one, and a call must also be allowed by the policies that were in force
before: until it is corrected, a new `deny` applies and nothing more is allowed. At the start there are no such policies:
the operations in `scope` are refused.

A write is refused (`400`) when it would stop the next start of the application: a `deny` naming no registered operation,
a policy leaving a `deny` of another one incomplete, a deletion included, or a `deny` in a policy that the configuration
attaches to an application named without the namespace of its issuer.

### Repairing the stored policies

An upgrade can change the id of an operation: a stored `deny` left on the previous id stops the start, instead of silently
opening the operation. This command runs in that state:

```
webda iam repair-policies
webda iam repair-policies --policy Readers --from Post.Query --to Posts.Query
webda iam repair-policies --policy Readers --from Post.Query --to Posts.Query --apply
webda iam repair-policies --policy Readers --from Mailer.Send --remove --apply
```

Without option, it lists the rules to correct. `--policy` prints the change of a stored policy, and `--apply` writes it.

- `--from` is an id or a pattern reported for this policy, as written in it. Only the reported statements change.
- `--to` is the ids to write instead, separated by commas. They must name operations, and a `deny` must keep all that it
  covered with the operation the report asks for: for a `deny` on `Post.*` that no longer covers the list, use
  `--from 'Post.*' --to 'Post.*,Posts.Query'`. An `allow` on `Post.*` in the same policy is not changed.
- An `allow` is only moved to the new id of the same operation. It is kept as it is when `--to` has anything else.
- `--remove` only accepts an id that names no operation; a statement left without operation is removed.

The command exits with `1` while there are rules to correct. Those of the configuration are corrected in the
configuration.

## Coverage

IAM is an operation authorizer: it governs **only** calls that go through `callOperation` / `canCallOperation`.

| Path                                                       | Governed by IAM                                                         |
| ---------------------------------------------------------- | ----------------------------------------------------------------------- |
| REST operations (`RESTOperationsTransport`, model CRUD)    | yes                                                                     |
| gRPC (`@webda/grpc`)                                       | yes                                                                     |
| MCP tools and resources (`@webda/mcp`)                     | yes (listings in probe mode, calls with their input)                    |
| Async jobs (`@webda/async`)                                | at submission, as the caller; the job itself runs **anonymous** (below) |
| GraphQL (`@webda/graphql`)                                 | yes                                                                     |
| Plain `@Route` / `addRoute` handlers, direct service calls | **no**                                                                  |

- **GraphQL** enforces operation permissions on model CRUD (`enforceModelOperationPermission` / `callModelOperation`) and on `@Operation()` fields (`callOperation`), running every registered `OperationAuthorizer` including `IAMService`. An IAM deny on e.g. `Task.Delete` refuses `deleteTask` with `PERMISSION_DENIED`. You can still exclude IAM models from the GraphQL schema as defense in depth: `"models": ["*", "!Webda/IAMPolicy", "!Webda/IAMPolicyAttachment"]` on the GraphQL service (and any subclass you expose).
- **Async jobs** execute through `callOperation` with a fresh context that carries no session: under IAM the job runs
  as `anonymous`. The submission is checked with the caller's identity; for the execution, either keep the job
  operations out of `scope`, or attach a policy allowing them to `anonymous` (which also opens them to anonymous
  callers on other transports).
- A **system context** (`runAsSystem`, user id `system`) has no loadable user: in-scope operations are refused.
- Framework models stay internal unless the application namespace resolves to them, so `IAMPolicy` /
  `IAMPolicyAttachment` are only exposed as operations when your application exposes them (namespace `Webda` or a
  subclass in your namespace). Their operation ids (`IAMPolicy.*`, `IAMPolicies.*`, ...) are always in scope. A
  subclass is governed only if it keeps the `IAMPolicy` / `IAMPolicyAttachment` short name (hence those operation
  ids); under another name its `canAct` is refused everywhere.

## Fail-closed behavior

The call is refused when:

- the authorizer throws, or a condition fails while evaluated;
- the caller is logged in but the user record cannot be loaded;
- `input` or `session` cannot be JSON-serialized;
- the `IAMService` is stopped (the authorizer stays registered and refuses during and after a graceful shutdown), not
  yet initialized, or its first policy load failed (it keeps retrying on changes and every `reloadInterval`);
- the store of the policies has not answered for `maxStale` seconds;
- no `allow` matches, or any `deny` matches.

The client only sees `Forbidden`; reasons are logged at DEBUG. An authorizer that throws an `HttpError` is not turned
into a refusal: the error propagates (for example `400 Bad Request` for an invalid `IAMPolicy` write, validated as a
whole document on `IAMPolicy.Create`).

Without an `IAMService` (or while it is stopped / not loaded), every operation on the IAM models is refused by their
`canAct`.

## Listings

`canCallOperation(context, operationId)` (MCP tool lists, async operation lists) asks in probe mode: an allow that
depends on the input lists the operation; the actual call is always checked with its input.

## Breaking change: `canCallOperation` is async

To run awaited authorizers (`registerOperationAuthorizer`), `canCallOperation(context, operationId, options?)` from
`@webda/core` now returns `Promise<boolean>`. Callers must `await` it: a non-awaited Promise is truthy, so
`if (canCallOperation(ctx, id))` would allow every operation.

<!-- README_FOOTER -->

## Sponsors

<!--
Support this project by becoming a sponsor. Your logo will show up here with a link to your website. [Become a sponsor](mailto:sponsor@webda.io)
-->

Arize AI is a machine learning observability and model monitoring platform. It helps you visualize, monitor, and explain your machine learning models. [Learn more](https://arize.com)

[<img src="https://webda.io/img/sponsors/arize.svg" width="200">](https://arize.com)

Loopingz is a software development company that provides consulting and development services. [Learn more](https://loopingz.com)

[<img src="https://webda.io/img/sponsors/loopingz.png" width="200">](https://loopingz.com)

Tellae is an innovative consulting firm specialized in cities transportation issues. We provide our clients, both public and private, with solutions to support your strategic and operational decisions. [Learn more](https://tellae.fr)

[<img src="https://webda.io/img/sponsors/tellae.svg" width="200">](https://tellae.fr)
