# @webda/workout module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/workout)](https://www.npmjs.com/package/@webda/workout)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

> Structured logging and terminal interaction framework for Webda — `useLog()` for structured log emission, progress indicators, grouped output, `MemoryLogger` for test capture, and scoped log-level overrides via `AsyncLocalStorage`.

## When to use it

- You need a structured logging abstraction that works identically in console, file, test (memory), and terminal modes without changing call sites.
- You want async-context-scoped log level overrides (`useLogLevel("DEBUG", async () => {...})`) that propagate through timers and callbacks.
- You need progress indicators or user prompts in CLI tools built on Webda.

## Install

```bash
pnpm add @webda/workout
```

## Configuration

`@webda/workout` is a pure library — no `webda.config.json` entry required. Initialize a logger backend once at startup; use `useLog()` everywhere else.

Set the default log level via environment:

```bash
LOG_LEVEL=DEBUG node your-app.js
```

| Log level | Priority |
|---|---|
| `ERROR` | Highest |
| `WARN` | |
| `INFO` | Default |
| `DEBUG` | |
| `TRACE` | Lowest |

## Usage

```typescript
import { useLog, useLogLevel, useWorkerOutput, ConsoleLogger, MemoryLogger } from "@webda/workout";

// Initialize a logger backend once (e.g. in your app entry point)
const output = useWorkerOutput();
new ConsoleLogger(output, "INFO"); // logs go to stdout with colors

// Log from anywhere — no reference to output needed
useLog("INFO", "Server started", { port: 18080 });
// → [INFO] Server started { port: 18080 }

useLog("ERROR", "Store connection failed", new Error("ECONNREFUSED"));
// → [ERROR] Store connection failed Error: ECONNREFUSED

// Scoped log level override (uses AsyncLocalStorage — propagates through async code)
await useLogLevel("DEBUG", async () => {
  useLog("DEBUG", "Detailed trace", { query: "SELECT *" }); // visible
  await runQuery();
});
// Back to INFO level here — DEBUG no longer visible

// Progress indicators
output.startActivity("Deploying");
await deploy();
output.stopActivity("success", "Deployed");

output.startProgress("upload", 100, "Uploading files");
for (let i = 1; i <= 100; i++) {
  output.updateProgress(i, "upload", `File ${i}/100`);
}

// Memory logger for tests — captures all log lines
const mem = new MemoryLogger(output);
useLog("WARN", "test warning");
const lines = mem.getLogs(); // [{ level: "WARN", args: ["test warning"] }]
```

## Redaction of logged data

Every log record goes through a filter before any logger reads it — console, file, memory, the terminal UI, the JSON sent
to a parent process by `Fork`, and any logger built on `WorkerLogger` or on the `message` event. It is on by default and
needs no configuration.

```typescript
useLog("INFO", "login", { user: "bob", password: "hunter2" }, "card 4111 1111 1111 1111");
// → login { user: 'bob', password: '[REDACTED:secret]' } card [REDACTED:card]
```

**By key.** In a logged object, at any depth, the value of a key that names a credential or personal data is replaced
by `[REDACTED:secret]`, `[REDACTED:card]` or `[REDACTED:ssn]`. Keys are compared without case and without `-`, `_`, `.`,
`:` or spaces: `password`, `passwd`, `passphrase`, `secret`, `token`, `authorization`, `cookie`, `api-key`,
`private key`, `credential`, `signature`, `session id` anywhere in the name (`client_secret`, `access_token`,
`Set-Cookie`, `X-Api-Key`…), and `pass`, `pwd`, `auth`, `jwt`, `otp`, `pin`, `sid`, `session`, `card`, `pan`, `cvv`,
`cvc`, `ssn` as the whole name. The same keys are recognised in a string that holds `key=value` (a query string, a
form body) or `"key": "value"` (JSON or an inspected object).

**By pattern**, in strings and in the strings of objects:

| Name             | What it finds                                                                             | Shown as                           |
| ---------------- | ----------------------------------------------------------------------------------------- | ---------------------------------- |
| `card`           | 13 to 19 digits, with spaces or dashes, that start like a card and pass the Luhn check    | `[REDACTED:card]`                  |
| `ssn`            | US social security numbers with separators, in the ranges that are issued                 | `[REDACTED:ssn]`                   |
| `jwt`            | JSON Web Tokens                                                                           | `[REDACTED:jwt]`                   |
| `authorization`  | `Bearer …` and `Basic …` credentials                                                      | `Bearer [REDACTED:credential]`     |
| `privateKey`     | PEM private key blocks                                                                    | `[REDACTED:private-key]`           |
| `urlCredentials` | the password of `scheme://user:password@host`                                             | `user:[REDACTED:credential]@`      |
| `keyValue`       | the value of a sensitive key in `key=value` and `"key": "value"`                          | `token=[REDACTED:secret]`          |
| `aws`, `github`, `slack`, `stripe`, `google` | access key ids and tokens of these services                   | `[REDACTED:aws-key]`…              |
| `ssnBare`        | _opt-in_ — 9 digits in a row in the ranges of a social security number                    | `[REDACTED:ssn]`                   |
| `iban`           | _opt-in_ — IBAN with a valid key                                                          | `[REDACTED:iban]`                  |
| `email`, `phone` | _opt-in_ — e-mail addresses, international and US phone numbers                           | `[REDACTED:email]`                 |
| `entropy`        | _opt-in_ — 32 characters or more that look random                                         | `[REDACTED:token]`                 |

**Structured values.** Errors keep their class: message, stack, `cause`, `errors` and own properties are filtered.
`Map`, `Set`, `URL`, `URLSearchParams` and `Headers` are filtered; a `Buffer`, `Uint8Array` or `ArrayBuffer` is logged
as its size. An object with a `toJSON()` method is logged as what it returns. An own getter is read once. A class
instance that needs a change is copied under its class name, without its methods. Circular references are logged as
`[Circular]`. Work is bounded: past `maxDepth` (10), `maxKeys` per object (1000), `maxNodes` per record (10000) and
`maxStringLength` (16384), the remainder is summarised (`[Truncated: too deep]`, `[12 more keys]`, `… [300 more
characters]`), not printed.

The objects you log are never modified: a value that holds nothing sensitive is passed as is, another one is copied.
A record that no logger prints (below the level of every logger) is not filtered at all.

### Configure it

```typescript
import { useRedactor, useWorkerOutput } from "@webda/workout";

// For every output of the process
useRedactor({
  keys: ["employeeId"], // more sensitive keys
  allowKeys: ["session"], // a built-in key that is not sensitive in your application
  patterns: {
    card: false, // turn a built-in pattern off
    email: true, // turn an opt-in pattern on
    order: "ORD-\\d{8}", // a custom pattern → [REDACTED:order]
    badge: { pattern: "badge-[a-z]+", flags: "i", replacement: "<badge>" }
  },
  keepCardLast4: true // [REDACTED:card:1111]
});

// For one output only
useWorkerOutput().setRedaction({ patterns: { phone: true } });

// Turn it off
useRedactor(false);
```

The built-in patterns read a string once, whatever it holds. A custom pattern is yours: it is refused when a repeated
group holds an unbounded repetition (`(a+)+`), and it runs on pieces of `customPatternMaxLength` (4096) characters, so
a match that spans two pieces is missed.

In a Webda application the same options are the `redaction` parameter of a logger service, see
[Logging](https://github.com/loopingz/webda.io/blob/main/docs/pages/Modules/core/Logging.md#redaction).

### What it cannot do

It is a safety net, not a guarantee. It knows key names and formats, not your data: a secret under a key it does not
know (`{ value: "…" }`), in a format it does not know, split over two log calls, encoded, or inside a custom
`[util.inspect.custom]` output is logged. A number that looks like a card number is hidden even when it is not one.
Raw program output (`useOutput`), titles, group names and progress titles are not filtered. Do not log secrets, and
add the keys and patterns of your application.

### Lines of the text loggers

The console, file and terminal loggers write control characters visibly (`\r`, `\x1b`…), and a line feed inside a
logged string starts a continuation line marked with `  | `: a logged value cannot change colors, move the cursor or
pass for another record. What the program writes with `console.*` once `patchConsole()` routes it to the logger (a
help text, a table) keeps its line feeds, as it did on `console`; its other control characters are written visibly
too. Loggers that keep structured data (memory, `DebugLogger`, the IPC to a parent) keep the
value as it is, escaped by their own encoding.

`FileLogger` creates its files readable and writable by their owner only (`0600`; last constructor argument to
change it), and never throws into the code that logs: a file that cannot be written or rotated is reported once on
stderr.

## Reference

- API reference: see the auto-generated typedoc at `docs/pages/Modules/workout/`.
- Source: [`packages/workout`](https://github.com/loopingz/webda.io/tree/main/packages/workout)
- Related: [`@webda/otel`](../otel) which exports workout logs to an OTLP collector; [`@webda/debug`](../debug) which buffers workout logs for the debug dashboard; [`@webda/test`](../test) which uses `MemoryLogger` to capture logs on test failure.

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
