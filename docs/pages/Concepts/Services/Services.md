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
   * @default 2*${keepAlive}
   */
  timeout?: number;
  /**
   * @default 30
   */
  keepAlive?: number;
}

@Bean
export class Mailer extends Service<MailerParameters> {}
```

### Defaults

A `@default` written as a JSON literal or a sibling-parameter template is recorded directly on the service's
JSON Schema (`Schema.properties.*`) in `webda.module.json` and applied by the framework when the configuration
leaves the parameter undefined. You do not repeat it in the code.

| `@default`                     | Emitted in `Schema` | Applied | Why                                                                   |
| ------------------------------ | ------------------- | ------- | --------------------------------------------------------------------- |
| `true`, `false`, `587`, `2.5`  | `default`           | yes     | JSON literals of the property type                                    |
| `"info"`                       | `default`           | yes     | a quoted string                                                       |
| `["*"]`, `{"interval": 50}`    | `default`           | yes     | JSON arrays and objects, copied for each service                      |
| `warn` on `"allow" \| "warn"`  | `default`           | yes     | unquoted, but one of the values of the union                          |
| `2*${keepAlive}`, `"./${url}"` | `x-webda-default`   | yes     | templated expression over sibling parameters (`+ - * / % ( )` / text) |
| `"10M"` on `FileSize` / `"1h"` on `Duration` | `default` | yes | value types tagged `@type number \| string` and `@WebdaAutoSetter` coerce strings automatically |
| `info`, `twice the keepAlive`  | omitted             | no      | unquoted prose belongs in the property description                    |
| `"10 MB"` on a plain `number`  | omitted             | no      | not a value of the property type                                      |

Templated defaults (`x-webda-default`) are evaluated after literal defaults, in dependency order, without `eval`:

- numeric properties (`number` / `integer`) evaluate safe arithmetic (`+`, `-`, `*`, `/`, `%`, unary `+/-`,
  parentheses) over numbers and `${path}` references, coercing `integer` results to integers;
- string properties interpolate `${path}` references;
- other types (`boolean`, `array`, `object`) copy a bare `${path}` reference;
- if any referenced variable is missing (such as a deployment template like `${package.version}`), the parameter
  is left `undefined` rather than inserting `"undefined"`.

Compute defaults that depend on external state (such as environment variables) in a `load()` override of the
parameters class:

- before `super.load(params)`, `params` holds only what was configured;
- after it, `this` holds the configured values, literal defaults, and resolved templated defaults.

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
