---
sidebar_position: 4
sidebar_label: Services
---

# Services

Services are the primary building block of Webda application logic. Every service extends the `Service<P>` base class and participates in the [lifecycle](./Lifecycle.md) managed by `Core`.

## Service base class

```typescript
import { Service, ServiceParameters } from "@webda/core";

// 1. Define typed configuration: a class, so that `webdac build` generates its schema and its defaults apply
class MyServiceParameters extends ServiceParameters {
  apiUrl: string;
  maxRetries?: number;
}

// 2. Extend Service<P>
export class MyService extends Service<MyServiceParameters> {
  async init(): Promise<this> {
    await super.init();
    this.log("INFO", "Initialized", this.parameters.apiUrl);
    return this;
  }
}
```

`ServiceParameters` base fields:

| Field  | Type     | Description                         |
| ------ | -------- | ----------------------------------- |
| `type` | `string` | Service type (set by the framework) |

## The `@Bean` decorator

`@Bean` registers a class as an auto-discovered singleton service. The framework instantiates it automatically when the application starts.

```typescript
import { Bean, Service } from "@webda/core";

@Bean
export class NotificationService extends Service {
  async sendAlert(message: string): Promise<void> {
    // ...
  }
}
```

A `@Bean` service is always registered in the application's service map. It does not need to be declared in `webda.config.json`.

## The `@Inject` decorator

`@Inject` performs dependency injection — it sets the decorated field to the named service instance after all services are constructed, during the `resolve()` phase.

```typescript
import { Service, Inject, CryptoService } from "@webda/core";
import { Bean } from "@webda/core";

@Bean
export class OrderService extends Service {
  // Inject by service name
  @Inject("CryptoService")
  crypto: CryptoService;

  // Inject from configuration parameter value, with a default service name
  @Inject("notificationServiceName", "NotificationService")
  notifier: Service;

  // Optional injection (does not throw if service is missing)
  @Inject("CacheService", undefined, true)
  cache?: Service;
}
```

`@Inject` signature: `@Inject(name, defaultName?, optional?)`

| Argument      | Description                                                                                   |
| ------------- | --------------------------------------------------------------------------------------------- |
| `name`        | Service name OR `"params:key"` to read from `this.parameters[key]`                            |
| `defaultName` | When set, `name` is a parameter key (without `params:`) and this is the fallback service name |
| `optional`    | If `true`, silently set to `undefined` when not found                                         |

## The `@Route` decorator

`@Route` registers a service method as an HTTP endpoint:

```typescript
import { Service, Route, WebContext } from "@webda/core";
import { Bean } from "@webda/core";

@Bean
export class StatusService extends Service {
  protected counters = new Map<string, number>();

  async resetAllData(): Promise<void> {
    this.counters.clear();
  }

  @Route("/status", ["GET"])
  async getStatus(context: WebContext): Promise<void> {
    context.write({ status: "ok", uptime: process.uptime() });
  }

  @Route("/admin/reset", ["POST"])
  async reset(context: WebContext): Promise<void> {
    await this.resetAllData();
    context.write({ done: true });
  }
}
```

`@Route` signature: `@Route(url, methods, openapi?)`

## The `@Cron` decorator

`@Cron` schedules an operation. It only decorates an `@Operation` method, above or below it:

```typescript
import { Cron, Operation, Service } from "@webda/core";

export class ReportService extends Service {
  @Operation()
  @Cron("0 3 * * *", "Nightly reconciliation", { full: true })
  async reconcile(full: boolean): Promise<void> {
    // ...
  }
}
```

`@Cron` signature: `@Cron(cron, description?, input?)`

- `input` is the operation input, a plain object validated against the operation input schema
  (`ReportService.reconcile.input` here).
- An invalid input, or a `@Cron` on a method without `@Operation`, stops the application start: `CronService.init()`
  throws a `WebdaError.FatalInitError`, so `Core.init()` rejects and the command (`webda serve`, `webda async scheduler`) exits
  non-zero. Commands that do not init the services (`kubernetes cronExport`) fail the same way when they read the
  crons. A cron whose operation is disabled by configuration is skipped with a warning.
- The operation is also served by the transports, as any other: set the `permission` it requires, or
  `@Operation({ hidden: true })` when only the scheduler calls it. The scheduler runs a hidden operation.
- Each tick calls `callOperation(useSystem(input), operationId)`: the call runs as the system and gets input
  validation, the operation authorizers and the `Webda.Operation*` events. A failed tick is logged, the next ones
  still run.
- The ticks are scheduled by a process you run, `webda serve` schedules none: `webda async scheduler` of an
  [`AsyncJobService`](../async/README.md) with `includeCron`, the CronJobs written by
  [`webda kubernetes cronExport`](../../Deployments/Kubernetes/Kubernetes.md), the timers of the Azure deployers, or
  your own call to `CronService.run()`. `CronService.run()` schedules them on the instance holding the `cron`
  [lease of the cluster](./Cluster.md#named-leases) only, and only the replicas running the crons compete for it; the
  async scheduler takes each tick in its store. With several replicas, a tick runs once.
- An operation can have several crons. Crons from other sources (a stored workflow for example) are added with
  `CronService.register(operationId, { cron, description, input })`, with the same validation, at any time: a running
  `CronService` schedules them at once. Registering the same cron again keeps one. `CronService.unregister(id)`
  removes the registered crons of an export id or of an operation id, and stops their ticks.
- `webda cron run --id <id>` runs once the cron of an exported id (`CronService.getExportId`, used by the Kubernetes
  and Azure exports), through the same operation call. A failed run exits non-zero.

## `ServiceParameters` typing

Define your service's configuration shape by extending `ServiceParameters`:

```typescript
import { Service, ServiceParameters } from "@webda/core";

export class PublisherParameters extends ServiceParameters {
  /**
   * @default ["twitter"]
   */
  platforms: ("linkedin" | "twitter")[];
  /**
   * @default 280
   */
  maxPostLength?: number;
}

export class Publisher extends Service<PublisherParameters> {}
```

Defaults are `@default` tags, applied before the `load()` of the class: see
[Parameters](../../Concepts/Services/Services.md#parameters).

## Accessing services at runtime

From anywhere in a request handler or service method:

```typescript fragment
import { useService, useDynamicService } from "@webda/core";

// Typed access
const crypto = useService("CryptoService");

// Dynamic name from config
const notifierName = this.parameters.notifierName;
const notifier = useDynamicService<NotificationService>(notifierName);
```

## Configuration in `webda.config.json`

Services (other than `@Bean`) must be declared in config:

```json
{
  "services": {
    "orderStore": {
      "type": "Webda/MemoryStore",
      "models": ["MyApp/Order"]
    },
    "notificationService": {
      "type": "MyApp/NotificationService",
      "notificationServiceName": "notificationService"
    }
  }
}
```

## Logging in services

Use the `log(level, ...args)` method of `Service`:

```typescript
import { Bean, Service } from "@webda/core";

@Bean
export class MyService extends Service {
  /** The work itself */
  async run(): Promise<void> {}

  async doWork(): Promise<void> {
    this.log("INFO", "Starting work", { key: "value" });
    try {
      await this.run();
      this.log("DEBUG", "Work complete");
    } catch (err) {
      this.log("ERROR", "Work failed", err);
      throw err;
    }
  }
}
```

## Verify

```bash
cd packages/core
pnpm test
```

```
✓ packages/core — service tests pass
```

## See also

- [Lifecycle](./Lifecycle.md) — `resolve`, `init`, `stop` sequence
- [Architecture](./Architecture.md) — how Core manages services
- [Logging](./Logging.md) — `useLog`, `useLogger` and logger services
- [Routing](./Routing.md) — `@Route` in detail
- [@webda/core README](./README.md) — full hooks API reference
