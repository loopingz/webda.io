---
sidebar_position: 2
---

import ServiceLifecycle from "@site/src/components/ServiceLifecycle";

# Services

Services hold integrations, background tasks, and behavior that spans multiple models. Webda creates and manages each service through a shared lifecycle.

## When to use a service

Use a service for work that does not belong to one model. For a complete implementation, follow [My First Service](../../QuickStart/FirstService.md).

## Bean

A service decorated with `@Bean` is an application singleton. It starts without an explicit service entry when it belongs to the main application.

## Lifecycle

Core creates each service from its configuration, resolves its dependencies, and initializes it before use.
The same instance then handles requests or background work until shutdown.

<ServiceLifecycle />

- **Constructor and `resolve()` are synchronous.** Use `resolve()` to access `@Inject` dependencies and wire references; call `super.resolve()` first. Do not start asynchronous work in either phase.
- **`init()` performs asynchronous startup.** Call `await super.init()` first, then open connections or start background work.
- **`stop()` releases resources.** Finish your own cleanup before `await super.stop()`. Core stops services concurrently, so do not assume another service is still running during cleanup.

See [Service Lifecycle](../../Modules/core/Lifecycle.md) for hook signatures, examples, and initialization ordering.

## Generic Parameters

A service can declare its parameter class and the events it emits:

```typescript title="Service type parameters"
Service<T extends ServiceParameters, E extends Events>
```

- `T` defines and loads configuration parameters.
- `E` defines event names and payload types.

## Parameters

Declare the parameters of a service as an exported class extending `ServiceParameters`, and pass it as the first
type argument. `webdac build` reads the class and its JSDoc to generate the configuration schema.

```typescript title="Service parameters"
export class MailerParameters extends ServiceParameters {
  /**
   * SMTP host
   */
  host: string;
  /**
   * @default 587
   */
  port?: number;
  /**
   * @default "info"
   */
  logLevel?: string;
  /**
   * Seconds before a connection is closed
   *
   * @default twice the keepAlive
   */
  timeout?: number;
  /**
   * @default 30
   */
  keepAlive?: number;

  load(params: any = {}): this {
    super.load(params);
    // Only what cannot be written as a literal
    this.timeout ??= this.keepAlive * 2;
    return this;
  }
}

@Bean
export class Mailer extends Service<MailerParameters> {}
```

### Defaults

A `@default` written as a JSON literal is applied by the framework when the configuration leaves the parameter
undefined. You do not repeat it in the code.

| `@default`                     | Applied | Why                                                  |
| ------------------------------ | ------- | ---------------------------------------------------- |
| `true`, `false`, `587`, `2.5`  | yes     | JSON literals of the property type                   |
| `"info"`                       | yes     | a quoted string                                      |
| `["*"]`, `{"interval": 50}`    | yes     | JSON arrays and objects, copied for each service     |
| `warn` on `"allow" \| "warn"`  | yes     | unquoted, but one of the values of the union         |
| `info`, `twice the keepAlive`  | no      | unquoted text is a description                       |
| `"dist/${package.version}"`    | no      | a template                                           |
| `"10 MB"` on a `number`        | no      | not a value of the property type                     |

The applied defaults are listed under `Defaults` for the service in `webda.module.json`. A default that is not
applied is documentation: it still shows in the configuration schema.

Compute the other defaults in a `load()` override of the parameters class:

- before `super.load(params)`, `params` holds only what was configured;
- after it, `this` holds the configured values and the literal defaults.

Do not define `loadParameters()` on the service. Nothing calls it: `webdac build` prints a warning and the
`webda/no-load-parameters` ESLint rule reports it.

## Dependencies

### @Inject

Use `@Inject` to declare a service dependency. Access injected dependencies during `resolve()` or later.

## Predefined Services

Webda provides these built-in services:

| Name           | Description                                            | Default Type               |
| -------------- | ------------------------------------------------------ | -------------------------- |
| Configuration  | Load the configuration from the configuration file     | N/A                        |
| Registry       | The default storage for objects in Webda               | Webda/MemoryStore          |
| CryptoService  | Encrypts and decrypts data                             | Webda/CryptoService        |
| Router         | Routes application requests                            | Webda/Router               |
| TokenService   | Issues access tokens (JWT) and rotating refresh tokens | Webda/TokenService         |
| SessionManager | Manages user sessions                                  | Webda/CookieSessionManager |

## Next steps

- [Core Services](../../Modules/core/Services.md)
- [Core Service Lifecycle](../../Modules/core/Lifecycle.md)
- [Decorators catalog](../../Modules/decorators/Catalog.md)
