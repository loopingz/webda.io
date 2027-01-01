# Audit log

`Webda/AuditService` records every operation that ends, whatever the transport that called it: who called it, on which
object, whether it succeeded and how long it took. The entry is saved before the caller gets its answer.

```json title="webda.config.json"
{
  "services": {
    "AuditStore": {
      "type": "Webda/MemoryStore",
      "models": ["Webda/AuditEntry"]
    },
    "AuditService": {
      "type": "Webda/AuditService",
      "level": "write",
      "operations": ["*", "!Health.*"],
      "readPermission": "roles CONTAINS 'auditor'",
      "exposeReadOperations": true
    }
  }
}
```

The entries are `Webda/AuditEntry` objects: give the model a store of its own, as above with the store of your
database. Without one they go to the default store of the application.

## Parameters

| Parameter              | Type                              | Default | Description                                                                                                                                         |
| ---------------------- | --------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operations`           | string[]                          | `["*"]` | Operations recorded, with wildcards and exclusions: `["*", "!User.Get"]`. An entry that names no registered operation refuses the start             |
| `level`                | `all` \| `write` \| `failure`     | `all`   | `write` leaves out the reads (`*.Get`, `*.List`, `*.Query` and the reads of the audit log), `failure` only keeps the operations that failed         |
| `recordInput`          | boolean                           | `false` | Keep the arguments of each call in its entry, their secrets masked. An input can be large, and holds what the caller sent                           |
| `exposeReadOperations` | boolean                           | `false` | Register the `Audit.Subject`, `Audit.Actor` and `Audit.Query` operations, which the transports then serve                                           |
| `readPermission`       | string                            | —       | WebdaQL condition on the session of the caller, required to read the entries of another user, of a deleted object or of the whole log. Unset: nobody |

The successful delete of an object (`<Model>.Delete`) is recorded at every level, when `operations` includes it: it
ends the history that a later object with the same key can read.

An operation called in [dry mode](../../Concepts/Operations.md#enabling-dry-mode) is not recorded.

## What an entry holds

| Attribute                    | Content                                                                                                        |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `operationId`                | Identifier of the operation: `Post.Patch`, `Publisher.PublishPost`                                             |
| `success`, `error`           | Whether it succeeded, and the message of the error when it did not                                             |
| `userId`                     | Caller. `system` for a cron, a command or code that runs with `runAsSystem`; empty for an anonymous call       |
| `subjectModel`, `subjectKey` | Model and primary key of the object the operation acted on                                                     |
| `timestamp`, `duration`      | End of the call, and its duration in milliseconds                                                              |
| `transport`                  | How the call came in: `http`, `graphql`, `grpc`, `mcp`, `cli`, `cron`, `async`..., `internal` for a call by code |
| `input`                      | Arguments of the call, with `recordInput`                                                                      |

The `input` holds one value per parameter of the operation, and for a create, an update or a patch one per attribute
of the model. The secrets are masked, whether they are an argument or a key of one: see
[Masking sensitive fields](../../Concepts/Operations.md#masking-sensitive-fields).

The subject of a model operation (`Post.Get`, `Post.Patch`, an action of the model) is known to the framework. A
service operation declares its own with `setOperationSubject`:

```ts
import { Operation, Service, setOperationSubject } from "@webda/core";

export class Publisher extends Service {
  @Operation()
  async publishPost(postId: string): Promise<void> {
    // Recorded as the subject of Publisher.PublishPost: the entry is then part of the history of the post
    setOperationSubject({ model: "MyApp/Post", key: postId });
    // ...
  }
}
```

It takes a model instance, or a model (class or identifier) and its primary key. Outside of an operation it does nothing.

## Reading the log

From your code, query the model:

```ts
import { AuditEntry } from "@webda/core";

const failures = await AuditEntry.query("success = FALSE AND operationId LIKE 'Post.%' ORDER BY timestamp DESC LIMIT 20");
for (const entry of failures.results) {
  console.log(entry.timestamp, entry.userId, entry.operationId, entry.error);
}
```

With `exposeReadOperations`, three operations are served by the transports of the application. Each one answers a page
of entries, newest first (`limit` from 1 to 200, 50 by default, and a `continuationToken`):

| Operation       | Input                 | Allowed to                                                                                                                                  |
| --------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `Audit.Subject` | `model`, `key`        | A caller that the `canAct(context, "audit")` of the object allows. For an object that no longer exists: a caller with `readPermission`      |
| `Audit.Actor`   | `userId` (optional)   | A logged-in user for their own entries, a caller with `readPermission` for those of another user                                             |
| `Audit.Query`   | `q`, a WebdaQL filter | A caller with `readPermission`                                                                                                              |

- Without `readPermission`, the history of an object starts after the last delete of its key: an object created with
  the key of a deleted one does not show what was recorded for the former.
- A model whose reads are not exposed ([`@Restrict`](../../Concepts/Models/Models.md#exposure)) also requires
  `readPermission`: without it the answer is the one of an unknown model.
- An object the caller cannot read is answered like a missing one (404).

## Failures

The service is [critical](./Lifecycle.md#critical-services): while its `init()` fails, the health of the application
is `503`. An entry of `operations` that names no registered operation stops the start, see
[rules that name operations](../../Concepts/Operations.md#rules-that-name-operations).
