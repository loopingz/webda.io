---
sidebar_position: 12
sidebar_label: Cluster and leader election
---

# Cluster and leader election

With several replicas, every instance runs every timer. Work that must run once for the whole application (cron ticks, pollers, cleanups) runs on the leader only, through `whenLeader`. Each piece of work can have its own leader, with a [named lease](#named-leases): only the instances that run it compete for it.

## whenLeader

```typescript
import { Service, whenLeader } from "@webda/core";

export class MyService extends Service {
  protected timer?: NodeJS.Timeout;

  /** The work that one instance only must do */
  async poll(): Promise<void> {
    this.log("INFO", "Polling");
  }

  async init(): Promise<this> {
    await super.init();
    whenLeader(
      () => {
        // This instance became the leader
        this.timer = setInterval(() => this.poll(), 10000);
      },
      () => {
        // It lost the leadership, or is shutting down
        clearInterval(this.timer);
      }
    );
    return this;
  }
}
```

- `whenLeader(fn, deregisteredFn?, options?)` can be called from any service, before or after the election. Registering while already leader runs `fn` at once.
- `fn` runs each time the instance becomes the leader, `deregisteredFn` each time it stops leading, and on `stop()`.
- The two callbacks of a registration never overlap: a `deregisteredFn` waits for a pending `fn`.
- Return a promise from `deregisteredFn` when what it stops takes time: on a clean stop the lease is released once it settled, see [Failover](#failover).
- An error in `fn` is logged and does not stop the election.
- `whenLeader` returns a function removing the registration. It calls `deregisteredFn` if `fn` had run.
- `useCluster().isLeader()` tells whether this instance leads, and `useCluster().getInstanceId()` gives its identity.
- `options.lease` and `isLeader(lease)` name the lease to follow, see [named leases](#named-leases). Without a name, it is the lease of the application.

A process can be suspended (paused container, laptop, long garbage collection) while another instance takes over. Once
resumed, it can run a waiting timer before its `deregisteredFn`. `isLeader()` compares the clock with the lease: call it
before the write that only the leader may do. The crons of `CronService` do it before each tick, on their own lease.

```typescript fragment
async poll() {
  const changes = await this.compute();
  if (!useCluster().isLeader()) return;
  await this.write(changes);
}
```

No instance leads until the lease of a suspended leader expires: a tick in this period is lost, not delayed.

A write already sent when the process is suspended can still arrive late: make it conditional on what was read when it
must not happen twice.

Called while the application starts, before the cluster service is created (from a service configured before it), the registration waits for that service.

## Without a cluster service

Without a cluster service, the application is taken for a single instance: `useCluster()` returns a local cluster that is always the leader of every lease, named or not, so `fn` runs at once and `isLeader()` is always true. Single-instance applications need no configuration.

Nothing checks that the instance is alone. With several replicas and no cluster service, each replica is its own leader: every replica that runs `CronService.run()` runs every tick. Configure a cluster service as soon as there is more than one replica.

## Named leases

Every instance that has the cluster service competes for the lease of the application, whether it registered something with `whenLeader` or not. This suits work that every instance runs. It does not suit work that only some run: when the leader is an instance serving the API only, nobody runs what a worker registered.

A named lease has its own election, limited to the instances that run the work:

```typescript
import { Service, useCluster, whenLeader } from "@webda/core";

export class ReportService extends Service {
  protected timer?: NodeJS.Timeout;

  async init(): Promise<this> {
    await super.init();
    whenLeader(
      () => this.startReports(),
      () => this.stopReports(),
      { lease: "reports" }
    );
    return this;
  }

  startReports(): void {
    this.timer = setInterval(() => this.publish(), 60000);
  }

  stopReports(): void {
    clearInterval(this.timer);
  }

  async publish() {
    if (!useCluster().isLeader("reports")) return;
    await this.write();
  }

  async write(): Promise<void> {
    this.log("INFO", "Report written");
  }

  // The leases this service takes: the export of the Kubernetes rights reads them
  getLeaderLeases(): string[] {
    return ["reports"];
  }
}
```

- An instance competes for a named lease only while it has at least one `whenLeader` registration on it. Removing the last one releases the lease at once, without stopping the instance: another instance takes it at its next attempt.
- `isLeader("reports")` is false on an instance without a registration on `reports`.
- The elections are independent: an instance can lead one lease and not another, and losing one does not touch the others.
- A name is made of lowercase letters, digits and `-`, starts and ends with a letter or a digit, and has 63 characters at most. Any other name throws, with or without a cluster service.
- For the backend the lease is `<leaseName>-<name>`: with the default `leaseName`, the Registry entry `cluster:leader-reports` or the Kubernetes Lease `leader-reports`.
- A service lists the names it uses in `getLeaderLeases()`. `KubernetesClusterService` needs them to export the rights on its Leases before the work starts; `StoreClusterService` does not read them.

The framework uses these leases:

| Lease                    | Taken by                                                         | Work                                    |
| ------------------------ | ---------------------------------------------------------------- | --------------------------------------- |
| `cron`                   | An instance running `CronService.run()`                          | The ticks of the crons                  |
| `migration-<store name>` | An instance whose `MigrationStore` has `autoStart` (the default) | The background migration of this store  |
| the application's        | Every instance, for `whenLeader` without a name                  | What the application registers this way |

In `migration-<store name>`, the name of the store is in lowercase, with `-` for what a lease name does not accept. The async scheduler takes no lease: it takes each tick and each scheduled action with a conditional write in its store.

### A run in progress when the lease is lost

Losing a lease stops what `deregisteredFn` stops, not what already runs. For the crons: the next ticks are not scheduled anymore, and a tick that waited behind a suspension is skipped with a warning, but an operation in progress runs to its end, on an instance that does not lead anymore. `CronService` logs it as a warning (`<n> cron run(s) in progress end without the cron lease`), and another instance can run the next tick of the same cron meanwhile. An operation that must not overlap with its next run checks `useCluster().isLeader("cron")` before its writes, or makes them conditional.

When the instance stops (SIGINT, SIGTERM, `CronService.stop()`), no other tick starts and the runs in progress are waited for, for the `stopTimeout` application parameter at most (30 seconds by default): the services they use are stopped after them. A run that takes longer is logged as an error (`<n> cron run(s) still in progress`) and cut by the end of the process.

## Backends

Configure one cluster service. `useCluster()` returns the first `ClusterService` of the application.

| Service                                       | Lease                                                    | Use it when                                                                |
| --------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------- |
| `Webda/StoreClusterService`                   | Registry entry `cluster:<leaseName>`, conditional patch  | Any deployment: it works with every store backing the Registry             |
| `Webda/KubernetesClusterService` (kubernetes) | `coordination.k8s.io` Lease `<leaseName>` in `namespace` | On Kubernetes, without a shared store, or to see the leader with `kubectl` |

Each named lease is one more Registry entry, or one more Lease object, named `<leaseName>-<name>`.

```json
{
  "services": {
    "cluster": {
      "type": "Webda/StoreClusterService",
      "leaseDuration": 15000,
      "renewInterval": 5000
    }
  }
}
```

## Parameters

| Parameter       | Default                                   | Description                                                    |
| --------------- | ----------------------------------------- | -------------------------------------------------------------- |
| `leaseDuration` | `15000`                                   | Milliseconds a lease is valid without renewal                  |
| `renewInterval` | `5000`                                    | Milliseconds between two attempts, lower than `leaseDuration`  |
| `instanceId`    | `<HOSTNAME or hostname()>-<pid>-<random>` | Identity of this instance, unique per process                  |
| `leaseName`     | `leader`                                  | Name of the lease of the application, prefix of the named ones |

Two applications sharing a Registry, or a Kubernetes namespace, need different `leaseName`s, and none that is the `<leaseName>-<name>` of the other.

`KubernetesClusterService` also takes `namespace` (default: `POD_NAMESPACE`, else the namespace of the pod's service account, else `default`) and the client parameters `config`, `context` and `timeout`. Its service account needs `get`, `create` and `update` on `leases`: `webda kubernetes rbac export` limits `get` and `update` to its Leases by name (set `namespace`, or `POD_NAMESPACE`, for the export to know it): the one of the application, and one per name that a configured service returns from `getLeaderLeases()`. Export the rights again after adding a service that uses a named lease. An instance without the right on a Lease logs `Cannot acquire or renew the cluster lease <name>` at each attempt and never leads it.

## Failover

- Every `renewInterval`, each instance tries to acquire each lease it competes for, or to renew it when it holds it. Two instances never both win.
- A leader that cannot renew (store or API error, lease taken over, no answer within `leaseDuration - renewInterval`) stops leading at once and calls its `deregisteredFn`s.
- A leader also stops leading when no attempt succeeded within `(leaseDuration + renewInterval) / 2` of the start of its last successful one, even while an attempt is still pending: it never leads on a lease that may have expired for the others.
- A leader that stops cleanly (`stop()` of the cluster service, which the shutdown of the application calls) releases every lease it holds, after its pending attempt if there is one and once the `deregisteredFn`s of the lease settled: another instance takes over at its next attempt, within `renewInterval`, and not while the work of the former leader still stops. Removing the last registration of a named lease releases that lease the same way. A `deregisteredFn` that takes longer than `leaseDuration - renewInterval` does not keep the lease: it is released with a warning (`The callbacks of the cluster lease <name> still run after <n>ms`), as it could expire on its own from then.
- An attempt that did not answer in time is not abandoned: no other attempt is sent for its lease until it answers, or until twice `leaseDuration` after it started, and the instance does not lead meanwhile. When its write lands after the instance stopped competing, the lease it acquired is released; `stop()` waits `renewInterval` at most for it.
- The application waits for the `stop()` of the cluster service for `2 * leaseDuration - renewInterval` and 5 seconds more when that is over its `stopTimeout` parameter (30 seconds by default): a lease with a long duration is still released when the application stops.
- A leader that crashes, or is killed before `stop()` ends, keeps its leases until they expire: another instance takes over within `leaseDuration` plus `renewInterval`. Until then nobody leads, and a cron tick in that period is lost.

## Clocks

A lease carries a time written by its holder (`leaseUntil` in the Registry entry of `StoreClusterService`, `renewTime` in the Lease of `KubernetesClusterService`) that the other instances compare with their own clock. The instances must therefore have synchronized clocks.

A leader stops leading `(leaseDuration + renewInterval) / 2` after the start of its last successful attempt, so its lease outlives its leadership by `(leaseDuration - renewInterval) / 2`: 5 seconds with the defaults. This is the difference between two clocks that the election tolerates. An instance whose clock is ahead of the leader's by more than that takes the lease while the leader still leads, and both run the work until the next attempt of the first one. Raise `leaseDuration` when the clocks cannot be kept that close.

On its own lease, an instance does not trust one clock: it stops leading at the first of the monotonic clock and the system clock to reach the deadline, so neither a system clock moved back nor a suspended process extends its leadership.
