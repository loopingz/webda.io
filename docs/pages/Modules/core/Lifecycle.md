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

```typescript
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

- Manually validate `this.parameters` (service parameters are not automatically validated against JSON Schema at startup; unknown keys are filtered, and you should check required values here)
- Read `@Inject` dependencies (populated during the service's own `resolve()`, which resolves dependencies on demand)
- Wire up cross-service references that don't require I/O

If you need to do async work, defer it to `init()`.

```typescript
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

```typescript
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
configuration changed gets its new parameters, then its `computeParameters()` is called again. Compute there, and not in
`init()`, what derives from the parameters: a compiled pattern, a list of addresses, a key.

```typescript
export class GateService extends Service<GateParameters> {
  private allowed: RegExp[] = [];
  private keys?: KeySet;

  computeParameters(): void {
    super.computeParameters();
    // Throws for an invalid pattern: at the start the application stops, later the former parameters are kept
    this.allowed = this.parameters.allowed.map(pattern => new RegExp(pattern));
  }

  // Changing them needs a restart
  getStartParameters(): string[] {
    return [...super.getStartParameters(), "address"];
  }

  // Read at each use, by computeParameters(), or by the listener below
  getLiveParameters(): string[] {
    return [...super.getLiveParameters(), "allowed", "keysUrl"];
  }

  async init(): Promise<this> {
    await super.init();
    this.keys = await loadKeys(this.parameters.keysUrl);
    // What is asynchronous, or needs another service, is refreshed by the event
    useCoreEvents("Webda.Configuration.Applied", async ({ delta }) => {
      if (delta[this.getName()]) this.keys = await loadKeys(this.parameters.keysUrl);
    });
    return this;
  }
}
```

- `computeParameters()` runs during `resolve()` and after each change: it must be synchronous and repeatable.
- When it throws after a change, the service keeps its former parameters, an `ERROR` names it, and the other services
  still get theirs.
- A parameter that is not in the configuration anymore has its default value again.
- `getStartParameters()` lists the parameters that are only read at the start, such as the ones of a connection: a new
  value is not applied, and a `WARN` says that it waits for the next start.
- `getLiveParameters()` lists the ones that the service follows. A parameter that is in neither list is applied with a
  `WARN`: the service may have read the former value at its start and still use it. A new parameter is then reported until
  you check that it is followed.
- **A subclass inherits both lists.** When it reads an inherited live parameter only once, in its `init()`, its constructor
  or a client that it creates, it must declare it as needing a restart: otherwise its change is silent and not applied.

  ```typescript
  getStartParameters(): string[] {
    return [...super.getStartParameters(), "timeout"];
  }

  getLiveParameters(): string[] {
    return super.getLiveParameters().filter(name => name !== "timeout");
  }
  ```

- `checkDependencies()` compares the parameters with the ones of other services, such as an algorithm that both must share.
  `init()` calls it, and each change does once every service has its new parameters: the change that makes it throw is
  refused, whichever service it is made on.
- A package that defines services can compare both lists with its module in a test, with `getParameterChanges()` of
  `@webda/core/lib/test/index.js`: a name that is not a parameter fails, and so does a parameter that you did not classify.

### 5. `stop(): Promise<void>`

Called during graceful shutdown (SIGINT, `Core.stop()`). `Core.stop()` stops all services concurrently via `Promise.all(...)`. Inside a service, release its own resources before calling `await super.stop()`:

```typescript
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

A service is critical when `isCritical()` returns `true`: the stores, `CryptoService`, `RelationIntegrity`, `IAMService`,
`TokenService`, `AuditService`, `Fail2BanService` and the services that filter the requests (`checkRequest()`). Override it
in a service that protects the application in another way:

```typescript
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

```typescript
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
3. **Call `await super.stop()` last** in `stop()` after releasing the service's own resources (`Core.stop()` stops all services in parallel).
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
