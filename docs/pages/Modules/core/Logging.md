---
sidebar_position: 10
sidebar_label: Logging
---

# Logging

Webda logs through `@webda/workout`. Every service and model should log through it rather than `console.*` so the output goes through the configured logger services and the test memory logger.

## `useLog(level, ...args)`

```typescript fragment
import { useLog } from "@webda/workout"; // also re-exported by @webda/core

useLog("INFO", "Service started", "https://api.example.com");
useLog("DEBUG", "Processing item", { id: "abc123" });
useLog("WARN", "Retry attempt", 3);
useLog("ERROR", "Failed to connect", err);
```

To tag the logs with a class name, use `useLogger(name)` from `@webda/core`: it returns a `Logger` whose `log(level, ...args)` adds `{ class: name }` to the log context.

```typescript
import { useLogger } from "@webda/core";

const logger = useLogger("MyHelper");
logger.log("INFO", "Started");
```

## Log levels

| Level   | Use for                                |
| ------- | -------------------------------------- |
| `TRACE` | Very verbose, high-frequency internals |
| `DEBUG` | Development diagnostics                |
| `INFO`  | Normal operational events              |
| `WARN`  | Unexpected but non-fatal conditions    |
| `ERROR` | Errors that need attention             |

## Using in services

`Service` has a `log(level, ...args)` method that prefixes the message with the service name:

```typescript
import { Service, Bean } from "@webda/core";

@Bean
export class PublisherService extends Service {
  /** Send the post to the platform */
  async doPublish(slug: string, platform: string): Promise<void> {
    await fetch(`https://${platform}.example.com/posts/${slug}`, { method: "PUT" });
  }

  async init(): Promise<this> {
    await super.init();
    this.log("INFO", "Publisher initialized");
    return this;
  }

  async publish(slug: string, platform: string): Promise<void> {
    this.log("DEBUG", "Starting publish", slug, platform);
    try {
      await this.doPublish(slug, platform);
      this.log("INFO", "Published successfully", slug, platform);
    } catch (err: any) {
      this.log("ERROR", "Publish failed", slug, platform, err);
      throw err;
    }
  }
}
```

## Logger services

The log output is configured with logger services: `ConsoleLogger` (stdout), `FileLogger` (a file, with `sizeLimit` rotation) and `Webda/MemoryLogger` (in memory, `limit` entries). They all take `logLevel` (default: the `LOG_LEVEL` environment variable, else `INFO`) and the console and file loggers take a sprintf `format` (default `%(d)s [%(l)s] %(m)s`):

```json
{
  "services": {
    "consoleLogger": {
      "type": "ConsoleLogger",
      "logLevel": "INFO"
    },
    "fileLogger": {
      "type": "FileLogger",
      "file": "./logs/webda.log",
      "logLevel": "DEBUG"
    }
  }
}
```

`FileLogger` creates its files readable and writable by their owner only. Set `mode` (octal, as a string: `"640"`) when
another account collects them; the permissions of a file that already exists are left alone. A log file that cannot be
written or rotated never fails a request: it is reported once on stderr.

The parameters of `Webda/ConsoleLogger`:

<!-- webda-parameters: core Webda/ConsoleLogger -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `addLogProducerLine` | boolean | — | Add file and line number of the log producer (if possible) |
| `format` | string | — | Format of the logs |
| `logLevel` | "ERROR" \| "WARN" \| "INFO" \| "DEBUG" \| "TRACE" | — | Specify the log level of this service |
| `redaction` | boolean \| object | — | Filter that removes credentials and personal data from the log records, on by default |

<!-- /webda-parameters -->

`Webda/FileLogger`:

<!-- webda-parameters: core Webda/FileLogger -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `addLogProducerLine` | boolean | — | Add file and line number of the log producer (if possible) |
| `file` | string | required | File to log into |
| `format` | string | — | Format of the logs |
| `logLevel` | "ERROR" \| "WARN" \| "INFO" \| "DEBUG" \| "TRACE" | — | Specify the log level of this service |
| `mode` | string | `"600"` | Permissions of the log files, in octal |
| `redaction` | boolean \| object | — | Filter that removes credentials and personal data from the log records, on by default |
| `sizeLimit` | number | — | Limit of the file |

<!-- /webda-parameters -->

`Webda/MemoryLogger`:

<!-- webda-parameters: core Webda/MemoryLogger -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `addLogProducerLine` | boolean | — | Add file and line number of the log producer (if possible) |
| `limit` | number | — | Max size of the logs in memory |
| `logLevel` | "ERROR" \| "WARN" \| "INFO" \| "DEBUG" \| "TRACE" | — | Specify the log level of this service |
| `redaction` | boolean \| object | — | Filter that removes credentials and personal data from the log records, on by default |

<!-- /webda-parameters -->

## Redaction

Log records are filtered before any logger service, the OpenTelemetry exporter or the debug dashboard reads them:
the values of keys such as `password`, `token`, `authorization` or `cookie` at any depth of a logged object, and
payment card numbers, US social security numbers, JWTs, `Bearer`/`Basic` credentials, private keys, passwords in
URLs and the keys of the usual cloud providers in any logged string, are replaced by a marker such as
`[REDACTED:secret]` or `[REDACTED:card]`. It is on by default. The lists of keys and patterns, and what is done with
errors, buffers and large objects, are in the
[@webda/workout documentation](../workout/README.md#redaction-of-logged-data).

The filter is shared by all the loggers of the process: set the `redaction` parameter on one logger service.

```json
{
  "services": {
    "consoleLogger": {
      "type": "ConsoleLogger",
      "redaction": {
        "keys": ["employeeId"],
        "allowKeys": ["session"],
        "patterns": {
          "card": false,
          "email": true,
          "order": "ORD-\\d{8}"
        },
        "keepCardLast4": true
      }
    }
  }
}
```

- `keys` adds sensitive keys, `allowKeys` removes built-in ones.
- In `patterns`, `false` turns a built-in pattern off, `true` turns an opt-in one on (`ssnBare`, `iban`, `email`,
  `phone`, `entropy`), a string adds a regular expression whose matches are replaced by `[REDACTED:<name>]`. A regular
  expression that is slow on hostile text is refused when the service starts; the check is
  [a measure, not a proof](../workout/README.md#configure-it).
- `"redaction": false` turns the filter off.

It is a safety net, not a guarantee: it recognises names and formats, not your data. A secret under a key it does not
know, or in a format it does not know, is logged. Do not log credentials, and add the keys of your application.

The console and file loggers also write control characters visibly, and mark the lines that continue a logged string
with ` |`, so that a value coming from a request cannot pass for another log record. What the application writes
with `console.*` keeps its line feeds.

### Requests in the logs

`HttpContext` and the contexts have a form made for the logs, `toLog()`, used by `util.inspect` and by every logger:
the method, host and path, the names of the query parameters and of the cookies, and the headers without those that
hold a credential. Log `context.getHttpContext()` rather than its headers, its URL or its `JSON.stringify()`, which holds
everything. The framework itself logs a request as its method and path, without the query string.

## Memory log sink (testing)

`WebdaTest` (from `@webda/core/lib/test/index.js`, base of `WebdaApplicationTest`) wraps every test with a memory logger. When the test fails, or when the `WEBDA_TEST_LOGS` environment variable is set, the logs are written to `.webda/tests/<Suite>/<test>.log`:

```typescript
import { suite, test } from "@webda/test";
import { WebdaApplicationTest } from "@webda/core/lib/test/index.js";

@suite
class MyServiceTest extends WebdaApplicationTest {
  @test
  async testInit() {
    const service = this.getService("MyService");
    // If this test fails, all logs are written to .webda/tests/MyServiceTest/testInit.log
  }
}
```

## Do not use `console.log`

Prefer `useLog` over `console.log`. Under the `webda` CLI, `console.log`, `console.info`, `console.warn`, `console.error`, `console.debug`, and `console.trace` are patched by default (unless `--no-console-patch` is passed) and routed to the logger at `INFO`/`WARN`/`ERROR`/`DEBUG`/`TRACE`. Outside the CLI — such as in `WebdaTest` or direct programmatic usage — `console.log` bypasses the logger services and the test memory logger (breaking test failure log capture).

## Verify

```bash
# Run @webda/workout tests
cd packages/workout
pnpm test
```

```
✓ packages/workout — all tests pass
```

## See also

- [@webda/workout README](../workout/README.md) — log sinks, formatters, and configuration
- [Services](./Services.md) — logging from service classes
- [Architecture](./Architecture.md) — logging as a cross-cutting concern
