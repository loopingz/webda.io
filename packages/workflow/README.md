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

```ts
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

**Launch.** A flow needs a signed-in user, or the system (a cron). `public: true` in its definition, or `@Public()` on
its method, lets anybody launch it. A public flow does not open the flows it starts: each one has its own `public`.

**Identity of the steps.** The steps run as the launcher, with the scopes and the client of its session, except those
with `useSystem`. The crons of a stored `Workflow` run as the user who saved it last, with the scopes and the client of
the session that saved it. A workflow saved before they were recorded runs with all the rights of that user, and a
warning is logged at each launch: save it again.

**Signals.** `Workflow.Signal(event, key, payload, instance?, launcher?)` resolves the waits on `(event, key)`:

- without `allow`, the launcher and the system may send it. With `allow`, only the users in it and the system: the
  launcher does not approve its own request. An `allow` that is empty or is not a list leaves the wait to the system;
- a key that comes from the input of the flow is chosen by the launcher: another user can launch the flow with the same
  one. **Check in the flow that the key belongs to the launcher** (a step that reads the order as the launcher, for
  example) before the wait, and name the `launcher` (a user id) or the `instance` in the signal;
- a signal that names neither, while several launchers wait for the key, is refused with a `409`: it reaches none of
  them. The second wait is not refused, as the first user to take a key would then block the others: the sender names
  the launcher and the signal is delivered;
- the answer is `{ delivered, launchers }`: `launchers` holds the other users whose waits were resolved;
- a signal that no wait accepts is kept for `signalTtl`, for the instance or the launcher it names.

**What the launcher reads.** The client form of a `WorkflowInstance` has its state, its `output`, its `error` and its
`steps` (key, operation, status, time of the finished ones); the one of a `WorkflowTask` has its state. The graph, the
journal, the inputs and the results of the steps are only read by the server code, on the objects: they can hold what
the system passed from one step to another. `errorMessage` is missing when a step run as the system raised the error.
What a flow returns is shown to its launcher. Only the users with the `storedWorkflowRole` read the stored `Workflow`s.

**Versions.** `migrate` moves a running instance to the current version of its flow. Only the system may choose another
one with `migrate(version)`. The versions of a deleted stored workflow are forgotten; the instances running on them
finish.

## Limits

- `maxSteps` (100,000): the steps of an instance since its start, those before a task included. A statement, a turn of
  a loop and a branch take one step, a large expression or task input takes more. Over it, the instance ends with
  `StepLimit`.
- `maxContextSize` (262,144 bytes): the input, the journal and the output (or error) of an instance together, as they are
  stored, and each value the flow computes. Over it, the instance ends with `ContextTooLarge`; a launch with a larger input
  is refused.

A `try` of the flow does not catch these two errors.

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
