# @webda/workflow module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/workflow)](https://www.npmjs.com/package/@webda/workflow)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-workflow -->
[![Webda Workflow](https://i.ytimg.com/vi/PA_PUdX_A_o/hqdefault.jpg)](https://www.youtube.com/watch?v=PA_PUdX_A_o)
<!-- /webda-video -->

> Durable workflows for Webda: a flow is a sequence of operations with control flow, that survives restarts, retries its tasks, sleeps and runs each step as the user who launched it.

## Install

```bash
pnpm add @webda/workflow
```

## Usage

```json
{
  "services": {
    "WorkflowService": {
      "type": "Webda/WorkflowService"
    }
  }
}
```

```ts fragment
useDynamicService<WorkflowService>("WorkflowService").registerFlow({
  id: "Orders.Process",
  version: "",
  params: ["uuid"],
  input: { type: "object", properties: { uuid: { type: "string" } } },
  body: [
    {
      kind: "task",
      id: "process/Orders.Capture",
      operation: "Orders.Capture",
      input: { obj: { uuid: { var: "uuid" } } },
      options: { retries: 3 }
    },
    { kind: "task", id: "process/Workflow.Sleep", operation: "Workflow.Sleep", input: { lit: { duration: "1d" } } },
    { kind: "task", id: "process/Orders.Remind", operation: "Orders.Remind", input: { obj: { uuid: { var: "uuid" } } } }
  ],
  source: "code"
});
// The operation Orders.Process launches it and returns { uuid } of the WorkflowInstance
```

See the [documentation](https://docs.webda.io/pages/Modules/workflow/README) for the graph format, the built-in
operations, the task options and the engine parameters.

Operations run by a workflow should observe `useAbortSignal()` (aborted on timeout, lost lease and stop) to stop
early. An attempt that keeps running is ignored and the task may run again: operations are assumed to be idempotent.

## Rights

**Launch.** A flow needs a signed-in user or application (`Session.loginApplication`), or the system (the cron of a flow written in code). The steps
of a flow launched by an application run without identity. `public: true` in its definition, or `@Public()` on
its method, lets anybody launch it. A public flow does not open the flows it starts: each one has its own `public`.

**Identity of the steps.** The steps run as the launcher, with the scopes and the client of its session, except those
with `useSystem`. The crons of a stored `Workflow` run as the user who saved it last, with the scopes and the client of
the session that saved it. A workflow saved before they were recorded, or by an older
version of the application, runs with all the rights of that user, and a warning is logged at each launch: save it again.
Their waits are those of a user: a signal names this user, or the instance.

**Signals.** `Workflow.Signal(event, key, payload, instance?, launcher?)` resolves the waits on `(event, key)`:

- without `allow`, the launcher and the system may send it. With `allow`, only the users in it and the system: the
  launcher does not approve its own request. An `allow` that is empty or is not a list leaves the wait to the system;
- a user chooses the input of the flow it launches, so the key of its waits: **the wait of an instance launched by a user or
  an application only takes a signal that names it**, by its `launcher` (a user id) or its `instance` (a uuid), whoever
  sends it. The launcher does not need to name itself;
- a signal that names nobody resolves the waits of the instances launched by the system, and those of its sender. It
  passes over the others: they neither take it nor refuse it. A user who sends it while both wait gets a `409`;
- the answer is `{ delivered }`. It has `needsName: true` when the only waits left are those that need a
  name, for the system and for a user in their `allow`, and the log has a warning. Fail on it: the signal is not delivered.
  Another user only gets `delivered: 0`. An empty name is refused;
- a signal that no wait takes is kept for `signalTtl`, under the same rules: a wait that comes later and needs a name does
  not take a signal without one, and logs a warning.

```ts fragment
await workflowService.signal("payment.done", order.uuid, receipt, undefined, order.owner);
```

Check in the flow that the key belongs to the launcher as well (a step that reads the order as the launcher): a sender who
names the instance trusts its key.

**What the launcher reads.** The client form of a `WorkflowInstance` has its state, its `output`, its `error` and its
`steps` (key, operation, status, time of the finished ones); the one of a `WorkflowTask` has its state. The graph, the
journal, the inputs and the results of the steps are only read by the server code, on the objects: they can hold what
the system passed from one step to another. `errorMessage` is missing when a step run as the system raised the error.
For an error
stored by an older version, it is also missing when nothing tells who raised it (a step awaiting a child flow). `steps` and
`errorMessage` are not in the GraphQL types: read them with the other transports. What a flow returns is shown to its
launcher. Only the users with the `storedWorkflowRole` read the stored `Workflow`s.

**Versions.** `migrate` moves a running instance to the current version of its flow. Only the system may choose another
one with `migrate(version)`. The versions of a deleted stored workflow are forgotten; the instances running on them
finish.

## Limits

- `maxSteps` (100,000): the steps of an instance since its start, those before a task included. A statement, a turn of
  a loop and a branch take one step, a large expression takes more, and so does each
  KiB of a string built, compared or converted, and of a task input. Over it, the instance ends with
  `StepLimit`.
- `maxContextSize` (262,144 bytes): the input, the journal and the output (or error) of an instance together, as they are
  stored, and each value the flow computes. Over it, the instance ends with `ContextTooLarge`; a launch with a larger input
  is refused.

A `try` of the flow does not catch these two errors.

Both are for one instance. Two limits are for the child flows of a launch, and only count what is not finished:

- `maxDepth` (16): the instances that wait for each other, a flow, the child it awaits, the child of that one;
- `maxDescendants` (1,000): the child flows, awaited or started, those of the child flows included, that run or wait at
  the same time. Steps that run at the same time can go over it by as many.

A flow that starts its successor with `Workflow.Start` and ends goes on without limit, and so does a loop whose children
end. The step that would go over one of them fails with `TreeLimit`.

## Parameters

The parameters of the `Webda/WorkflowService`:

<!-- webda-parameters: workflow Webda/WorkflowService -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `allowStoredSystem` | boolean | `false` | Allow `useSystem` tasks in stored workflows |
| `concurrency` | number | `10` | Maximum number of tasks running at once on this replica |
| `flows` | object[] | — | Flows to register |
| `leaseDuration` | number | `60000` | Lease of a claimed task (ms), renewed while it runs |
| `maxBufferedSignals` | number | `100` | Maximum number of unexpired buffered signals per `(event, key)` and sender: a new one past it is refused |
| `maxContextSize` | number | `262144` | Maximum size of what an instance stores: its input, its journal and its output or error together (bytes of JSON). It also limits each value the flow computes and the input of each task |
| `maxDepth` | number | `16` | Maximum number of instances that wait for each other: a flow, the child it awaits, the child of that one... |
| `maxDescendants` | number | `1000` | Maximum number of child flows of a launch that run or wait at the same time, awaited or started, those of its child flows included |
| `maxSignalPayload` | number | `65536` | Maximum size of a signal payload (bytes of JSON) |
| `maxSteps` | number | `100000` | Maximum number of steps of an instance since its start: a statement, a turn of a loop, a branch |
| `pollInterval` | number | `1000` | Interval between two polls of the worker (ms) |
| `signalTtl` | string | `"1d"` | How long a signal sent before any wait is kept (Duration syntax) |
| `stopTimeout` | number | `30000` | Grace period of stop() for the running attempts (ms), then they are aborted and their outcome dropped |
| `storedWorkflowRole` | string | `"workflow-admin"` | Role needed to create, update or delete a stored workflow |
| `sweepInterval` | number | `60000` | Interval of the recovery sweep (ms): an active instance not updated for this long and without a live task is replayed |
| `syncInterval` | number | `60000` | Without `syncPubSub`, interval between two reloads of the stored workflows (ms) |
| `syncPubSub` | string | — | PubSub service announcing the stored workflow changes to the other replicas |
| `worker` | boolean | `true` | Run the worker loop on this replica |

<!-- /webda-parameters -->

`allowStoredSystem` is a security switch: a stored workflow is written by whoever has the `storedWorkflowRole`, and
with it its tasks marked `useSystem` run as the system, without the rights of the user who launched the flow. Leave it
`false` unless every holder of that role is trusted with the whole application.

## Indexes and clean-up

The engine finds the tasks of an instance and, once a launch has started `maxDescendants` child flows, counts those not
finished. Without an index, each one scans the table. Create them once, with the name of your table or collection
(`workflows` here):

```sql
-- SQLite
CREATE INDEX IF NOT EXISTS workflows_root ON workflows ((CASE json_type(data, '$.root') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE CAST(data ->> '$.root' AS TEXT) END));
CREATE INDEX IF NOT EXISTS workflows_instance ON workflows ((CASE json_type(data, '$.instance') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE CAST(data ->> '$.instance' AS TEXT) END));
```

```sql
-- PostgreSQL, outside of a transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS workflows_root ON workflows ((data#>>'{root}'));
CREATE INDEX CONCURRENTLY IF NOT EXISTS workflows_instance ON workflows ((data#>>'{instance}'));
```

```js
// MongoDB
db.workflows.createIndex({ root: 1, status: 1 });
db.workflows.createIndex({ instance: 1, key: 1 });
```

The finished instances and their tasks are kept: remove the old ones, from a cron for example. An instance removed cannot
be retried.

```ts fragment
await runAsSystem(async () => {
  const before = Date.now() - 90 * 86_400_000;
  const finished = "(status = 'SUCCESS' OR status = 'ERROR' OR status = 'CANCELLED') AND updatedAt < ? LIMIT 100";
  for (;;) {
    const { results } = await WorkflowInstance.query(finished, [before]);
    if (!results.length) break;
    for (const { uuid } of results) {
      for (const row of (await WorkflowTask.query("instance = ?", [uuid])).results) {
        await WorkflowTask.ref(row.uuid).delete();
      }
      await WorkflowInstance.ref(uuid).delete();
    }
  }
});
```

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
