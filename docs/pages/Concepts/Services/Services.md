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
import { Service, ServiceParameters } from "@webda/core";

class MyParameters extends ServiceParameters {}
type MyEvents = { "My.Done": { count: number } };

class MyService extends Service<MyParameters, MyEvents> {}
```

- `T` defines and loads configuration parameters.
- `E` defines event names and payload types.

## Parameters

Declare the parameters of a service as an exported class extending `ServiceParameters`, and pass it as the first
type argument. `webdac build` reads the class and its JSDoc to generate the configuration schema. This is the only
declaration: no `static Parameters`, no `loadParameters()`, no `createConfiguration()` on the service.

```typescript title="Service parameters"
import { Bean, Service, ServiceParameters } from "@webda/core";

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

| `@default`                                   | Emitted in `Schema` | Applied | Why                                                                                             |
| -------------------------------------------- | ------------------- | ------- | ----------------------------------------------------------------------------------------------- |
| `true`, `false`, `587`, `2.5`                | `default`           | yes     | JSON literals of the property type                                                              |
| `"info"`                                     | `default`           | yes     | a quoted string                                                                                 |
| `["*"]`, `{"interval": 50}`                  | `default`           | yes     | JSON arrays and objects, copied for each service                                                |
| `warn` on `"allow" \| "warn"`                | `default`           | yes     | unquoted, but one of the values of the union                                                    |
| `2*${keepAlive}`, `"./${url}"`               | `x-webda-default`   | yes     | templated expression over sibling parameters (`+ - * / % ( )` / text)                           |
| `"10M"` on `FileSize` / `"1h"` on `Duration` | `default`           | yes     | value types tagged `@type number \| string` and `@WebdaAutoSetter` coerce strings automatically |
| `info`, `twice the keepAlive`                | omitted             | no      | unquoted prose belongs in the property description                                              |
| `"10 MB"` on a plain `number`                | omitted             | no      | not a value of the property type                                                                |

Templated defaults (`x-webda-default`) are evaluated after literal defaults, in dependency order, without `eval`:

- numeric properties (`number` / `integer`) evaluate safe arithmetic (`+`, `-`, `*`, `/`, `%`, unary `+/-`,
  parentheses) over numbers and `${path}` references, coercing `integer` results to integers;
- string properties interpolate `${path}` references;
- other types (`boolean`, `array`, `object`) copy a bare `${path}` reference;
- if any referenced variable is missing (such as a deployment template like `${package.version}`), the parameter
  is left `undefined` rather than inserting `"undefined"`.

Override `load()` in the parameters class only for what a tag cannot say: a default that depends on external state
(an environment variable, the host name), a value to normalize, a check between two parameters.

- before `super.load(params)`, `params` holds only what was configured;
- after it, `this` holds the configured values, literal defaults, and resolved templated defaults.

```typescript title="load() for what is computed"
import { hostname } from "node:os";
import { ServiceParameters } from "@webda/core";

export class MailerParameters extends ServiceParameters {
  /**
   * @default 587
   */
  port?: number;
  /**
   * Name given to the server, the host name by default
   */
  clientName?: string;

  load(params: any = {}): this {
    super.load(params);
    this.clientName ??= hostname();
    if (this.port < 1) {
      throw new Error("port must be positive");
    }
    return this;
  }
}
```

Do not write a literal default in `load()` (`this.port ??= 587`) nor as an initial value (`port = 587`): the schema would
not have it. The `webda/prefer-default-tag` ESLint rule reports the first one. Do not write `@default` on a parameter
whose default is computed in `load()`: the literal is applied first, and the computed one never is.

Do not define `loadParameters()` on the service. Nothing calls it: `webdac build` prints a warning and the
`webda/no-load-parameters` ESLint rule reports it.

### Unknown keys

The configuration of a service is filtered by its schema: a key that is not one of its parameters is dropped. The start
warns about each one, as it is a typo most often:

```
Service Mailer (Webda/Mailer) ignores 'prot': not a parameter of this service
```

The global `parameters` of the configuration are given to every service, so they are not checked.

### Values that the schema refuses

The parameters of a service, the global ones included, are checked against its schema at the start and at each change
of the configuration. A value of another type, one that is not among the accepted ones, or a required parameter that is
missing gives a warning:

```
Service Mailer (Webda/Mailer) has parameters that its schema refuses: 'port' must be number
```

The service still starts with the value: what it does with it is its own decision. A parameter set to `null`, a value
holding a `${...}` placeholder and the name of a configured service are not checked.

### In a test

The defaults come from the schema written by `webdac build` in `webda.module.json`. `new MailerParameters().load({})`
gets them once the application of the test is loaded (`WebdaApplicationTest`). A test without application calls
`useSchemaDefaults()` first:

```typescript fragment
import { useSchemaDefaults } from "@webda/core/lib/test/index.js";

useSchemaDefaults(); // reads the webda.module.json of the working directory
assert.strictEqual(new MailerParameters().load({}).port, 587);
```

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
