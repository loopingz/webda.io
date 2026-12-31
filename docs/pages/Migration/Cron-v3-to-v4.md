# Cron: v3 to v4

In Webda 4, `@Cron` only schedules operations. Each tick calls the operation as the system, through
`callOperation`, on the instance holding the cron lease of the cluster only. See [the `@Cron` decorator](../Modules/core/Services.md) for the
complete reference.

## Make the method an operation

`@Cron` on a method without `@Operation` stops the application start (`@Cron on <Service>.<method> requires
@Operation`, raised as a `WebdaError.FatalInitError`).
Add `@Operation({ hidden: true })`, above or below `@Cron`: the transports leave the operation out, and the scheduler
runs it like any other. In Webda 3 only the scheduler called the method, so this keeps it that way.

`@webda/grpc` does not serve a hidden operation, nor one with `grpc: false`, and the launch route of `@webda/async`
answers as if a hidden operation did not exist.

`@Operation()` alone exposes the method, without `permission` to anonymous callers too: `RESTOperationsTransport` gives
it the default route `PUT /<service>/<method>`. `rest: false`, `graphql: false`, `mcp: false` and, with its fix,
`grpc: false` each close one transport only, and `Webda/OperationsTransport` (`POST /operations/{id}`) reads none of
them: do not use them to keep an operation internal. To expose one deliberately, leave `hidden` out and set the
`permission` it requires.

## Pass a named input

The positional arguments after the description become one input object, validated against the operation input
schema at startup (an invalid input stops the start):

```typescript no-check
// Webda 3
@Cron("0 3 * * *", "Nightly reconciliation", true, "eu")
async reconcile(full: boolean, region: string) {}
```

```typescript fragment
// Webda 4
@Operation({ hidden: true })
@Cron("0 3 * * *", "Nightly reconciliation", { full: true, region: "eu" })
async reconcile(full: boolean, region: string) {}
```

A third argument that is not a plain object is an error.

## Other changes

- `CronDefinition.args` is gone: a cron has `operationId` and `input`. `toString()` prints
  `<cron>: <operationId>(<json input>) # <description>`.
- `CronService.loadAnnotations(services)` is deprecated: use `CronService.resolveCrons(services?)`, which also returns
  the crons registered with `CronService.register(operationId, { cron, description, input })`.
- The exported cron ids change (they hash the operation and its input instead of the method and its arguments):
  export the Kubernetes CronJobs and the Azure jobs again.
- The Kubernetes templates lose `cron.args`, `cron.argsLine`, `cron.argsLineSingleQuote`, `cron.argsArray` and
  `${...cron.args}`; they gain `cron.operationId`, `cron.operationName`, `cron.inputJson` and `cron.inputb64`. The
  default CronJob and file names use the operation id.
- `CronService.run()` runs the ticks on one instance only, the one holding the `cron` lease of the cluster. Configure
  a cluster service (`Webda/StoreClusterService` or `Webda/KubernetesClusterService`) when the application has several
  replicas: without one, each instance takes itself for the only one and runs every tick. Only the instances that run
  `CronService.run()` compete for the `cron` lease: replicas that serve the API only, or run another command, never
  hold it. See [named leases](../Modules/core/Cluster.md#named-leases). With `Webda/KubernetesClusterService`, the
  lease is a Lease object of its own (`<leaseName>-cron`): export the rights with `webda kubernetes rbac export`.
- The async scheduler needs no leader: each scheduler takes a tick, or a scheduled action, with a conditional write in
  the store of the actions, so it is launched once whatever the number of schedulers.
- A tick runs as the system: `useContext().getCurrentUserId()` is `"system"` inside the operation. The input is
  validated and the operation authorizers run; the `permission` query and `maxMfaAge` let the system through.
