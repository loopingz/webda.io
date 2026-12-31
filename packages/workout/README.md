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

<!-- webda-video:webda-workout -->

[![Webda Workout](https://i.ytimg.com/vi/0nue8aKIZWY/hqdefault.jpg)](https://www.youtube.com/watch?v=0nue8aKIZWY)
<!-- /webda-video -->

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
| --------- | -------- |
| `ERROR`   | Highest  |
| `WARN`    |          |
| `INFO`    | Default  |
| `DEBUG`   |          |
| `TRACE`   | Lowest   |

## Usage

```typescript fragment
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
  // declared elsewhere: runQuery, deploy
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
import { useLog } from "@webda/workout";

useLog("INFO", "login", { user: "bob", password: "hunter2" }, "card 4111 1111 1111 1111");
// → login { user: 'bob', password: '[REDACTED:secret]' } card [REDACTED:card]
```

**By key.** In a logged object, at any depth, the value of a key that names a credential or personal data is replaced
by `[REDACTED:secret]`, `[REDACTED:card]` or `[REDACTED:ssn]`. A key is read as words, whether it is written
`userPassword`, `user_password`, `user-password` or `USER_PASSWORD`, and hidden
when the words of one of these names are in it, next to each other and in this order:

| Shown as            | Names                                                                                                                                                                                                                                                                                                                                                    |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[REDACTED:secret]` | `password`, `passwd`, `passphrase`, `pass`, `pwd`, `secret`, `token`, `authorization`, `auth`, `cookie`, `api key`, `private key`, `encryption key`, `signing key`, `access key`, `credential`, `signature`, `sig`, `session`, `sid`, `jwt`, `bearer`, `otp`, `totp`, `pin`, and `backup`, `recovery`, `verification`, `sms` or `mfa` followed by `code` |
| `[REDACTED:card]`   | `card`, `credit card`, `card number`, `pan`, `cvv`, `cvc`, `security code`                                                                                                                                                                                                                                                                               |
| `[REDACTED:ssn]`    | `ssn`, `social security`, `tax id`, `taxpayer id`, `tin`, `itin`                                                                                                                                                                                                                                                                                         |

So `DB_PASSWORD_PROD`, `x-api-key`, `clientSecretLive`, `user_card_number` and `customerSsn` are hidden, `cardinality`
and `tokenizer` are not. A key is kept when its last word says that the value is about the secret: `policy`, `name`,
`type`, `count`, `length`, `url`, `path`, `expiry`, `ttl`, `enabled`, `attempts`, `algorithm`, `version`, `id`, `options`
and words like these (`passwordPolicy`, `tokenCount`, `cookieName`). Another word hides the value: `passwordHash`,
`tokenResponse`. `max`, `min`, `total` or `num` before a plural, and `input`, `output`, `prompt`, `completion` or
`reasoning` before `tokens`, make it a count: `maxTokens: 512` is kept, `tokens: 512` and `tokensById` are not. Numbers, lists and objects are
hidden like strings, booleans are kept. A name in lower case without separators is only found at the end of a word:
`dbpassword` is, `dbpasswordprod` is not. Symbol keys are compared by their description.

The same keys are recognised in a string that holds `key=value`, `key="value"`, `key: value` (a header, up to the end
of the line for `Cookie` and `Authorization`) or `"key": "value"`, also in JSON inside a JSON string. After `key: `, a
single word made of letters is kept, `Invalid token: expected string` being a sentence, unless the key is a password.

**By pattern**, in strings and in the strings of objects:

| Name                                         | What it finds                                                                            | Shown as                       |
| -------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------ |
| `card`                                       | 13 to 19 digits with the prefix and length of a card scheme that pass the Luhn check     | `[REDACTED:card]`              |
| `ssn`                                        | US social security numbers with separators, or 9 digits after `ssn` or `social security` | `[REDACTED:ssn]`               |
| `jwt`                                        | JSON Web Tokens                                                                          | `[REDACTED:jwt]`               |
| `authorization`                              | `Bearer …` and `Basic …` credentials                                                     | `Bearer [REDACTED:credential]` |
| `privateKey`                                 | PEM private key blocks                                                                   | `[REDACTED:private-key]`       |
| `urlCredentials`                             | the password of `scheme://user:password@host`                                            | `user:[REDACTED:credential]@`  |
| `keyValue`                                   | the value of a sensitive key in `key=value` and `"key": "value"`                         | `token=[REDACTED:secret]`      |
| `aws`, `github`, `slack`, `stripe`, `google` | access key ids and tokens of these services                                              | `[REDACTED:aws-key]`…          |
| `apiKey`                                     | keys that start with `sk-`, `npm_` or `glpat-` (model providers, npm, GitLab)            | `[REDACTED:api-key]`           |
| `ssnBare`                                    | _opt-in_ — 9 digits in a row in the ranges of a social security number                   | `[REDACTED:ssn]`               |
| `iban`                                       | _opt-in_ — IBAN with a valid key                                                         | `[REDACTED:iban]`              |
| `email`, `phone`                             | _opt-in_ — e-mail addresses, international and US phone numbers                          | `[REDACTED:email]`             |
| `entropy`                                    | _opt-in_ — 32 characters or more that look random                                        | `[REDACTED:token]`             |

In an object `{ name: "password", value: "…" }`, or `{ key: …, value: … }`, the value is hidden as if the name was its
key, also in JSON text.

**Card numbers and what surrounds them.** The digits of a card can be separated by spaces, dashes, a `+`, `%20` or
`%2D` (up to three of these in a row), or by dots in the usual groups. They can be fullwidth, Arabic or Persian digits. Next to other digits (`4111 1111 1111 1111 12/27 123`, an amount or a date before) every sequence of groups
that can be a card is tried, and every digit that belongs to one that fits is hidden, so a digit group next to the card
can be hidden with it. With `keepCardLast4`, nothing is kept when two readings overlap. The price is that another
number is sometimes hidden. Measured on random numbers:

| Text                                                       | Hidden by mistake |
| ---------------------------------------------------------- | ----------------- |
| 16 random digits, alone or in 4 groups                     | 4%                |
| 13, 15, 18 or 19 random digits                             | 2 to 3.5%         |
| 24 random digits in groups of 4                            | 12%               |
| a line of 8 numbers of 4 to 6 digits                       | 17 to 20%         |
| a line of 10 columns of 4 digits, with spaces or tabs      | 26%               |
| UUID, 40 hexadecimal digits                                | less than 0.1%    |
| timestamps (ISO, milliseconds, microseconds), `0.…` ratios | 0                 |
| 8 numbers under 1000 in a row                              | less than 0.1%    |
| the 69,000 lines printed by the tests of `@webda/core`     | 0 card number     |

Three groups of 3, 2 and 4 digits with the same separator are hidden as a social security number nine times out of ten:
nothing else tells them apart. If you log tables of numbers, set `patterns: { card: false }` on the output that prints
them, and only there.

**Structured values.** Errors keep their class: message, stack, `cause`, `errors` and own properties are filtered.
`Map`, `Set`, `URL`, `URLSearchParams` and `Headers` are filtered; a `Buffer`, `Uint8Array` or `ArrayBuffer` is logged
as its size. An HTTP request or response, of Node or of `fetch`, is logged as its method, path, status, names of query
parameters and filtered headers. An object that chooses what it shows is logged as that, filtered, by every logger: the
result of its `[util.inspect.custom]()` method, or else of its `toJSON()` method. Its other properties are not read. An own getter is read once. A class
instance that needs a change is copied under its class name, without its methods. Circular references are logged as
`[Circular]`. Work is bounded: past `maxDepth` (10), `maxKeys` per object (1000), `maxNodes` per record (10000) and
`maxStringLength` (16384), the remainder is summarised (`[Truncated: too deep]`, `[12 more keys]`, `… [300 more
characters]`), not printed.

The objects you log are never modified: a value that holds nothing sensitive is passed as is, another one is copied.
A record that no logger prints (below the level of every logger) is not filtered at all, except those of
`getBunyanLogger()`, which formats its arguments at once. As an object without anything sensitive is not copied, a
logger that keeps records, such as `MemoryLogger`, shows what is added to it later.

On a laptop, a record printed by one logger costs about 0.3 µs more with a plain message, 0.6 µs more with a small
object and 3 µs more with an error; a record that no logger prints about 0.05 µs more.

### Configure it

```typescript
import { useRedactor, useWorkerOutput } from "@webda/workout";

// For every output of the process
useRedactor({
  keys: ["employeeId"], // more sensitive keys, also in a longer one: managerEmployeeId
  allowKeys: ["session"], // a whole key that is not sensitive in your application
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

The time the built-in patterns take grows with the length of a string, whatever it holds. A custom pattern is yours, and
some regular expressions need seconds on a short text that was made for it, which a client of your application may
send. Three things bound it:

- a pattern that repeats a group with an unbounded repetition inside (`(a+)+`) is refused;
- when the filter is created, each pattern is timed on hostile strings built from its own characters: it is refused if
  it takes more than 25 ms on one of them. This takes a fraction of a second per pattern on a laptop, seconds on a
  small share of a processor, at the start only;
- it runs on pieces of `customPatternMaxLength` (1024) characters. A piece ends at a space when there is one
  near its end; another match that spans two pieces is missed.

This is a measure, not a proof: a pattern can pass and still be slow on a text that was not tried, and nothing stops it
once it runs. Prefer patterns with fixed lengths and without alternatives that start alike.

In a Webda application the same options are the `redaction` parameter of a logger service, see
[Logging](../../docs/pages/Modules/core/Logging.md#redaction).

### What it cannot do

It is a safety net, not a guarantee. It knows key names and formats, not your data: a secret under a key it does not
know (`{ value: "…" }`, `["Cookie", "…"]`), in a format it does not know, split over
two log calls or two arguments, or encoded (base64, or URL-encoded as in `token%3Dabc`: only card and social security numbers, and the tokens of the table, are found there) is
logged. So is a card number glued to other digits, separated by `_`, `/`, line feeds or HTML entities, or written in
groups of one, two or three digits next to another number, a UATP card (it starts with 1), nine digits without
separators when the text does not say that they are a social security number,
a password in a URL when it holds both `@` and `/`, and a token made only of lowercase letters after `Bearer` in a
sentence. A number that looks like a card number is hidden even when it is not one.
Raw program output (`useOutput`), titles, group names and progress titles are not filtered. Do not log secrets, and
add the keys and patterns of your application.

### Lines of the text loggers

The console, file and terminal loggers write control characters visibly (`\r`, `\x1b`…), and a line feed inside a
logged string, or in the text of a logged object or error, starts a continuation line marked with ` |`: a logged value
cannot change colors, move the cursor or pass for another record. Every line of the stack of an error is marked too.
Titles, group names and progress titles are written on one line. What the program writes with `console.*` once `patchConsole()` routes it to the logger (a
help text, a table) keeps its line feeds, as it did on `console`; its other control characters are written visibly
too. Loggers that keep structured data (memory, `DebugLogger`, the IPC to a parent) keep the
value as it is, escaped by their own encoding.

`FileLogger` creates its files readable and writable by their owner only (`0600`; last constructor argument to
change it), and never throws into the code that logs: a file that cannot be written or rotated is reported on stderr,
once until it can be written again.

## Reference

- API reference: [webda.io/typedoc/workout](https://webda.io/typedoc/workout/)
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
