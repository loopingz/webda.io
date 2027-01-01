---
sidebar_position: 3
sidebar_label: Service Lifecycle
---

# Service Lifecycle

Every Webda service follows a strict lifecycle managed by `Core`. Understanding this sequence is essential to writing services that initialize resources correctly and shut down cleanly.

## Lifecycle state machine

import ReferenceDiagram from "@site/src/components/ReferenceDiagram";

<ReferenceDiagram id="service-state-machine" />

(`Core` itself transitions through `initial` → `resolving` → `resolved` → `initializing` → `ready` → `stopping` → `stopped`, plus `reinitializing` on config reload.)

## Lifecycle phases

### 1. Constructor

Called when the framework instantiates the service. The constructor must call `super(name, params)`. Do **not** do async work here.

```typescript fragment
export class MyService extends Service<MyServiceParameters> {
  protected connection: DatabaseConnection;

  constructor(name: string, params: MyServiceParameters) {
    super(name, params);
    // Synchronous init only — no async, no network calls
  }
}
```

### 2. `resolve(): this`

Called immediately when each service is instantiated on first use (dependencies first), before `init()`. **Synchronous** — `resolve()` returns `this`, not a Promise. Use it to:

- Validate `this.parameters`: at startup, the parameters are checked against the JSON Schema of the parameters class, but a value it refuses (another type, a missing required parameter) is only logged as a warning, and the service still starts. Unknown keys are filtered, with a warning too. Throw here for a value the service cannot run with
- Read `@Inject` dependencies (populated during the service's own `resolve()`, which resolves dependencies on demand)
- Wire up cross-service references that don't require I/O

If you need to do async work, defer it to `init()`.

```typescript fragment
resolve(): this {
  super.resolve();  // always call super first

  if (!this.parameters.apiKey) {
    throw new Error("apiKey is required in MyService configuration");
  }

  // At this point @Inject dependencies are already populated
  this.log("INFO", "Resolved with mailer:", this.mailer.getName());

  return this;
}
```

### 3. `init(): Promise<this>`

Called after `resolve()`. Use `init()` for async initialization:

- Open database connections
- Start background tasks
- Register event handlers

```typescript fragment
async init(): Promise<this> {
  await super.init();

  this.connection = await DatabaseConnection.connect(this.parameters.url);
  this.log("INFO", "Connected to database", this.parameters.url);

  return this;
}
```

### 4. Running

The service is fully initialized. The application handles requests and the service processes them normally.

#### Configuration changes

When a configuration service (a file, a Kubernetes `ConfigMap`, a secrets manager) publishes new values, each service whose
configuration changed gets its new parameters. `this.parameters.with(callback)` runs the callback at once, and again each
time one of the parameters that it read changes. Build there what derives from the parameters: a compiled pattern, a
client, a timer.

A synchronous callback, registered in `resolve()`:

```typescript fragment
export class GateService extends Service<GateParameters> {
  private allowed: RegExp[] = [];

  resolve(): this {
    super.resolve();
    // Throws for an invalid pattern: at the start the application stops, later the former parameters are kept
    this.parameters.with(params => {
      this.allowed = params.allowed.map(pattern => new RegExp(pattern));
    });
    return this;
  }
}
```

An asynchronous callback, awaited in `init()`. The function that it returns is its teardown: it releases what the run
created.

```typescript fragment
export class GateService extends Service<GateParameters> {
  private client?: Client;

  async init(): Promise<this> {
    await super.init();
    await this.parameters.with(async params => {
      const client = await Client.connect(params.address, { timeout: params.timeout });
      this.client = client;
      // Called and awaited before the next run
      return () => client.close();
    });
    return this;
  }

  async stop(): Promise<void> {
    await this.client?.close();
    await super.stop();
  }
}
```

- The callback runs again for the parameters that it read, on its argument or on `this.parameters`, also after an
  `await`. A callback that copies or lists the parameters runs again for any of them.
- A synchronous callback runs while the change is applied. When it throws, the service keeps its former parameters, an
  `ERROR` names it, and the other services still get theirs.
- A callback that returns a promise runs once the whole change is accepted, and `Core.updateConfiguration()` awaits it.
  When it rejects, the service gets its former parameters back, an `ERROR` names it, and the callback runs again with
  them.
- The teardown is the function that the callback returns, or that its promise resolves to. It is called before the next
  run, and awaited when the callback is asynchronous. A callback has one run at a time: the next one waits for the
  former one and its teardown. Nothing calls the last teardown when the service stops: release in `stop()` what the last
  run created. A change that comes once `Core.stop()` is called is ignored, so no callback builds it again.
- A callback that returned no promise so far and returns one for the new parameters is awaited like an asynchronous one.
- Changes are applied one after the other: `Core.updateConfiguration()` waits for the change that is being applied, and
  compares the new configuration with what that change left.
- A value that `load()` derives from another parameter is computed again when that parameter changes, and the callbacks
  that read it run again.
- A parameter that is not in the configuration anymore has its default value again. A list in the new configuration
  replaces the list of the application configuration.
- `with(callback, true)` does not warn when the callback reads no parameter.
- `checkDependencies()` compares the parameters with the ones of other services, such as an algorithm that both must share.
  `init()` calls it, and each change does once every service has its new parameters: the change that makes it throw is
  refused, whichever service it is made on.

##### Parameters read at the start

A new value is always applied. The framework records the parameters that a service reads in its constructor, its
`resolve()` or its `init()` outside a `with()` callback: the service may still use what it built from the former value.
When one of them changes, a `WARN` names it:

```
GateService may only use the new value of address once the application restarts: it read it at its start, outside a parameters.with() callback
```

To remove the warning, either:

- read the parameter in a `with()` callback, which builds again what derives from it;
- or read it each time it is needed, in the method that handles a request for example, and not at the start. A parameter
  that is only read once the service has started gives no warning.

Leave the warning when the service cannot follow the parameter: the routes or the operations that it registered once,
the models that a store owns, a value that another service captured.

##### Testing

`@webda/core/lib/test/index.js` exports two helpers for the tests of a running application:

- `await changeParameters({ ServiceName: {...} })` changes the configuration as a configuration service does, and returns
  the `WARN` and `ERROR` lines logged. The values are added to the configuration that the application started with:
  `changeParameters({})` gives every service its first parameters back.
- `getStartReads("ServiceName")` returns the sorted names of the parameters that the service read at its start outside a
  `with()` callback. Compare it with the list that you expect: a new read at the start then fails the test.

```typescript fragment
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";

@test
async theAddressFollowsTheConfiguration() {
  assert.deepStrictEqual(getStartReads("Gate"), []);
  const former = useService<GateService>("Gate").client;
  assert.deepStrictEqual(await changeParameters({ Gate: { address: "other.example.com:443" } }), []);
  assert.ok(former.closed);
  assert.strictEqual(useService<GateService>("Gate").client.address, "other.example.com:443");
}
```

### 5. `stop(): Promise<void>`

Called during graceful shutdown (SIGINT or SIGTERM, `Core.stop()`). `Core.stop()` first cancels the interruptable processes (the consumers of the queues, the servers and every other `CancelablePromise` of the process, as the command line does on a signal): a consumer waits there for its callbacks in progress, which still use the services. It then stops the services concurrently, then the stores once the other services are stopped: a service can still write while it stops. A `stop()` that throws is logged (`Cannot stop service <name>`) and does not keep the other services from stopping. Neither does a `stop()` that never ends: each service, and each interruptable process, has the `stopTimeout` application parameter to stop (milliseconds, 30000 by default, `0` to wait without limit), after which `Service <name> did not stop within 30000ms (stopTimeout): the shutdown goes on without it` is logged as an error and the stores are stopped. A service whose `stop()` lets its own work end declares that time with `getStopTimeout()` (0 by default): when it is over `stopTimeout`, or less than 5 seconds under it, the application waits for that service that long and 5 seconds more, so the stores are not stopped while the service still waits. The `CronService` (the `stopTimeout` of the application, for its runs in progress), the `WorkflowService` (its own `stopTimeout` parameter, 30000 by default: the application waits 35 seconds for it; `0` waits for the running attempts without limit: its `getStopTimeout()` then returns `Infinity`, and the application waits for the service as long as it takes, whatever its own `stopTimeout`) and the `ClusterService` (`2 * leaseDuration - renewInterval`) do. A cancelled consumer has the same 5 seconds more. The interruptable processes, the services and then the stores each get that time, so with the defaults a shutdown lasts 100 seconds at most (35, 35 and 30), when a callback, a service and a store all hang: lower it when your platform kills a process sooner (Kubernetes gives 30 seconds by default, `terminationGracePeriodSeconds`). Inside a service, release its own resources before calling `await super.stop()`:

```typescript fragment
async stop(): Promise<void> {
  this.log("INFO", "Shutting down");

  // Close resources before calling super
  await this.connection.close();
  await this.backgroundTask.cancel();

  await super.stop();  // call super last
}
```

## When a service does not start

A protection that is configured never disappears in silence: the application refuses to start, or refuses the requests.

| Failure                                                 | Result                                                 |
| ------------------------------------------------------- | ------------------------------------------------------ |
| Unknown `type`, module that does not load               | the start stops, one error names every faulty service  |
| Constructor or `resolve()` that throws                  | the start stops, named in the same error               |
| `checkRequest()` that nothing calls                     | the start stops, see [filters](../../Security/CORS.md) |
| `init()` throws a `WebdaError.FatalInitError`           | the start stops                                        |
| `init()` of a **critical** service throws another error | logged, health `503`, `init()` is attempted again      |
| `init()` of any other service throws another error      | the same, but the health stays `200`                   |

- **The start stops**: the error is printed and the process exits with the code `1`, before anything listens. An
  orchestrator restarts it (`CrashLoopBackOff` on Kubernetes): correct the configuration, or remove the entry of a
  service that is not used.
- The error lists apart the services that fail because they need a faulty one. An `init()` that stops the start is the only
  one reported.
- A service that no configuration names, such as the `Mailer` an `Authentication` can do without, stays optional.
- `webda build` and the packaging commands create the services without initializing them. A missing service, a store
  that is down or a configuration source that is absent does not prevent them.
- `webda iam repair-policies` logs the missing services and runs.

### Critical services

A service is critical when `isCritical()` returns `true`: the stores, `CryptoService`, `RelationIntegrity`, `Mapper`, `IAMService`,
`TokenService`, `AuditService`, `Fail2BanService` and the services that filter the requests (`checkRequest()`). Override it
in a service that protects the application in another way:

```typescript
import { Service } from "@webda/core";

export class Quota extends Service {
  /** @override */
  isCritical(): boolean {
    return true;
  }
}
```

A store or a dependency can come up after the application. The failed services, critical or not, are initialized again after
1 second, then 2, 4... up to every 30 seconds, the critical ones first. Until the critical ones are, the application runs, its
[health](../../Deployments/Knative.md#runtime-what-the-application-does-for-knative) is `503` so no request is routed to it,
and the protection refuses what it cannot check. Once they are initialized the health is `200`: no restart is needed.
Each attempt that fails is logged, and `healthDetails` lists the services that are still failed, the others included.

The health reports a failed **start** only: a store that stops answering later keeps it at `200`. The `503` keeps the traffic
away, it does not close the port: an operation called directly on the replica runs, without an audit entry while the store of
the audit is down.

`init()` is called again through `retryInit()`. Override it when a failed `init()` leaves something to release:

```typescript fragment
  /** @override */
  async retryInit(): Promise<this> {
    await this.stop();
    return this.init();
  }
```

Keep a client in the service **before** it connects: one that reconnects by itself survives its failed `connect()`, and only
`stop()` can close it. `stop()` is called a second time when the application stops during an attempt, once `init()` ends.

Throw a `WebdaError.FatalInitError` for a mistake that waiting cannot correct, such as a missing parameter.

### Probes

Point the readiness probe at `healthPath`, and only it. Probe the port (`tcpSocket`) for the startup and the liveness: on a
route that depends on a store, they restart every replica in a loop while the database is down.

```yaml
containers:
  - name: api
    image: ghcr.io/acme/api:1.0.0
    env:
      - name: WEBDA_HEALTH_PATH
        value: /healthz
    ports:
      - containerPort: 18080
    startupProbe:
      tcpSocket:
        port: 18080
      periodSeconds: 2
      failureThreshold: 30
    livenessProbe:
      tcpSocket:
        port: 18080
    readinessProbe:
      httpGet:
        path: /healthz
        port: 18080
```

## Complete example

```typescript
import { Service, ServiceParameters, Inject } from "@webda/core";
import { Bean } from "@webda/core";
import { createTransport } from "nodemailer";

// An exported class: the compiler refuses an interface, it has nothing to instantiate
export class EmailServiceParameters extends ServiceParameters {
  smtpHost: string;
  /**
   * @default 587
   */
  smtpPort?: number;
  from: string;
}

@Bean
export class EmailService extends Service<EmailServiceParameters> {
  protected transport: any;

  resolve(): this {
    super.resolve();

    if (!this.parameters.smtpHost) {
      throw new Error("smtpHost is required");
    }

    this.log("INFO", "Configuration validated", this.parameters.smtpHost, this.parameters.smtpPort);

    return this;
  }

  async init(): Promise<this> {
    await super.init();

    // Create SMTP transport
    this.transport = createTransport({
      host: this.parameters.smtpHost,
      port: this.parameters.smtpPort
    });

    this.log("INFO", "SMTP transport initialized");
    return this;
  }

  async stop(): Promise<void> {
    this.log("INFO", "Closing SMTP transport");
    this.transport?.close();
    await super.stop();
  }

  async sendEmail(to: string, subject: string, body: string): Promise<void> {
    await this.transport.sendMail({
      from: this.parameters.from,
      to,
      subject,
      html: body
    });
  }
}
```

## Sequence diagram

<ReferenceDiagram id="service-startup-order" />

## Key rules

1. **Always call `super.resolve()`** first in `resolve()` (synchronous).
2. **Always call `await super.init()`** first in `init()`.
3. **Call `await super.stop()` last** in `stop()` after releasing the service's own resources (`Core.stop()` stops the services in parallel, and the stores after them).
4. **Never do async work in `resolve()`** — `resolve()` is sync. Defer async work to `init()`.
5. **Never do async work in the constructor** — use `init()`.
6. **Never access `@Inject` dependencies in the constructor** — they are not yet populated. Access them in `resolve()` or later.

## Verify

```bash
cd packages/core
pnpm test
```

```
✓ packages/core — service lifecycle tests pass
```

## See also

- [Architecture](./Architecture.md) — how `Core` orchestrates the lifecycle
- [Services](./Services.md) — `Service` base class, `@Bean`, `@Inject`
- [Events](./Events.md) — `Webda.Init.Services` and other lifecycle events
