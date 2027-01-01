---
sidebar_position: 11
sidebar_label: CLI Reference
---

# CLI Reference — `webda`

The `webda` CLI launcher (`packages/core/lib/bin/launcher.js`) starts and manages a Webda application at runtime. It must be run from a directory containing a `webda.config.json` with `@webda/core` installed in `node_modules`.

## Commands overview

```
webda <command> [options]

Commands:
  webda serve      Start the HTTP server
  webda openapi    Export the OpenAPI definition
  webda debug      Start dev server with debug dashboard
  webda build      Generate protobuf definition from operations
  webda post       Post operations    (from blog-system: model-specific operations)
  webda user       User operations
  webda publisher  Publisher operations
  webda testbean   TestBean operations

Options:
  -w, --watch    Watch for changes, recompile and restart
  --service      Filter command to specific service(s), comma-separated
  --help         Show help
```

> **Note**: Model-specific operation commands (like `post`, `user`) are dynamically generated from the models and their `@Action()` methods registered in the current project.

## `webda serve`

Starts the application HTTP server in production mode.

```bash
webda serve
webda serve --port 8080 --bind 0.0.0.0
webda serve --watch   # restart on file changes (requires @webda/compiler)
```

| Flag | Description |
|------|-------------|
| `--port <n>` | Override the HTTP port |
| `--bind <host>` | Bind address (default: `0.0.0.0`) |
| `-w, --watch` | Watch mode with auto-restart |

## `webda debug`

Starts the application in development mode with the debug dashboard enabled. The command is declared by the `DebugService` of `@webda/debug`. The debug dashboard provides a web UI for inspecting running services, requests, logs, and metrics.

```bash
webda debug
```

The application server starts on `127.0.0.1`, port 18080 (`--servePort`), next to the debug server on port 18181 (`--port`).
Only this machine reaches it: in a container, or to test from another device, open it with `webda debug --bind 0.0.0.0`.
The debug server itself always stays on `127.0.0.1`.

The application runs in debug mode: `useCore().isDebug()` returns `true`, so the REST transport serves its OpenAPI
spec, GraphQL serves GraphiQL and the templates are re-read on every render (each unless configured otherwise).
Any other command runs in debug mode with `--devMode` (`webda serve --devMode`), off otherwise. The mode is set when
the CLI creates the Core and cannot change afterwards: no configuration, service or request can turn it on. Do not
pass `--devMode` to a production server: it exposes the OpenAPI spec and GraphiQL.

## `webda openapi`

Exports the generated OpenAPI 3.0 specification to stdout or a file.

```bash
# Print to stdout
webda openapi

# Write to a file
webda openapi --output ./openapi.json

# Include hidden routes
webda openapi --includeHidden --output ./openapi-full.json
```

| Flag | Description |
|------|-------------|
| `-o, --output <file>` | Write to file instead of stdout |
| `--includeHidden` | Include routes marked as hidden |

## `webda config modules`

Lists the modules the application loads, each with the dependencies that lead to it from the `package.json` of the
application. See [Modules loaded](../../Concepts/Application.md#modules-loaded).

```bash
webda config modules
```

## `webda build`

`build` is the command of the `@BuildCommand` services. In the blog-system, `@webda/grpc` uses it to generate protobuf definitions from model operations (for gRPC transport):

```bash
webda build
```

## Model operation commands

For each model with `@Action()` methods, the launcher generates a CLI subcommand. For example, in the blog-system:

```bash
webda user login --email alice@example.com --password secret
webda post publish --slug hello-world --destination twitter
webda publisher publishPost --slug hello-world
```

These commands invoke the corresponding `@Operation()` static or instance methods directly from the CLI, without starting the HTTP server.

## Service commands (`@Command`)

`serve`, `debug`, `migrate`... are declared by services with the `@Command` decorator; the method parameters become the command options.

- **Several providers**: every configured service declaring the command runs it (`--service=<type or instance name>` filters). The CLI accepts the union of their options and calls every handler with the same positional values, in the order of the merged options: providers must declare their shared parameters in the same order and with the same type. `webda` logs a warning when they do not.
- **Inheritance**: a subclass inherits the commands of its parent class (an application `Authentication` subclass runs `auth migrate`). A subclass redeclaring the command is a second provider: exclude the parent one with `webda.cli.exclude` (below), or the instance runs both.
- **Lifecycle phase (`phase`)**: `@Command(name, { phase })` controls how much of the application boots before the handler runs:
  - `"initialized"` (default): runs after `Core.init()` — full runtime including `service.init()` (DB, network).
  - `"resolved"`: runs after `Core.resolve()` — services are constructed and `resolve()`d, skipping `init()`. Used for build-time hooks such as `@BuildCommand`.
  - `"packaging"`: like `"resolved"`, without bootstrapping configuration sources (such as mounted secrets or remote parameter stores). Used by artifact-building commands (`package`, `container build`) that package the deployment as configured.
  - `"repair"`: like `"initialized"`, but the [rules that name no operation](../../Concepts/Operations.md#rules-that-name-operations) are logged instead of stopping the start. Used by the commands correcting them (`webda iam repair-policies`).
  - `"application"`: runs with the loaded application only — no `Core` or service instances, and configuration is not decrypted. The method must be `static` (used by config tooling such as `webda config encrypt`).
- **Debug mode (`debug`)**: `@Command(name, { debug: true })` creates the `Core` in debug mode for the command (`new Core(app, { debug: true })`), as `webda debug` does. `Core.isDebug()` then returns `true` for the life of the process: the flag is a private field set by the constructor, without setter.

## Application command-line (`webda.cli`)

The `webda.cli` section of the application `package.json` configures its command-line:

```jsonc
"webda": {
  "namespace": "Loopingz",
  "cli": {
    "name": "acp-loopingz-runner",           // program name in --help, instead of "webda"
    "defaultCommand": "serve",               // run when the arguments name no command
    "bin": "bin/acp-loopingz-runner.mjs",    // generated executable, default bin/<name>.mjs
    "include": ["serve", "login", "logout"], // only these commands (with their subcommands); absent: all
    "exclude": ["Webda/HttpServer:serve", "migrate", "openapi"]
  }
}
```

| Field | Applies to | Description |
|-------|------------|-------------|
| `name` | generated executable (`runCli`) | Program name shown in `--help`; also names the executable. Defaults to the unscoped package name |
| `defaultCommand` | generated executable (`runCli`) | Command inserted when the arguments name none (`acp-loopingz-runner --port 3000` runs `serve --port 3000`); `--help` and `--version` alone still show the global help and version |
| `bin` | `webdac build` | Path of the generated executable, relative to the package, default `bin/<name>.mjs` |
| `include` | `webda` and the executable | Allow-list of commands, applied before `exclude`; a command keeps its subcommands (`"config"` keeps `config encrypt`, `"task"` keeps every `task` operation) |
| `exclude` | `webda` and the executable | `"Type:command"` removes one provider of a command (`"Webda/HttpServer:serve"`, or `"HttpServer:serve"`), `"command"` removes the command with its subcommands |

`include` and `exclude` apply to `webda` too, so `webda` and the application executable offer the same commands. An entry matching no command logs a warning. An excluded provider is not added to the configuration to run the command either.

They select the operation commands (`@Operation`, from `.webda/operations.json`) the same way. The operation `RunnerAuth.Login` is the command `runnerauth login`:

- `"runnerauth"` selects the whole group, `"runnerauth login"` one operation. Operation names match in any case (`"RunnerAuth"` works too).
- `"Type:command"` only selects `@Command` providers, never an operation.
- With `include`, a group not listed is hidden from `--help` and cannot be run: `"include": ["serve", "login", "logout"]` leaves no operation command.
- An entry matching only an operation is not reported as unknown.

Replacing a framework command with a subclass, for example a `serve` taking a hub address:

```typescript fragment
class RunnerHttpServer extends HttpServer {
  @Command("serve", { description: "Start the runner" })
  async serve(bind: string = "127.0.0.1", port: number = 18080, connect: string = "wss://hub.example.com") {
    // ...
  }
}
```

With `"exclude": ["Webda/HttpServer:serve"]`, `acp-loopingz-runner --port 3000 --connect wss://other` runs `RunnerHttpServer.serve("127.0.0.1", 3000, "wss://other")` once.

### Generated executable

When `webda.cli` exists, `webdac build` writes the executable (mode 755, rewritten only when its content changes):

```ts title="bin/acp-loopingz-runner.mjs"
#!/usr/bin/env node
// Generated by webdac build from the "webda.cli" section of package.json: do not edit
import { fileURLToPath } from "node:url";
import { runCli } from "@webda/core/lib/bin/cli.js";
await runCli({ appPath: fileURLToPath(new URL("../", import.meta.url)) });
```

Declare it in the package.json `bin` field so npm installs it (`webdac build` warns when it is missing):

```json
"bin": { "acp-loopingz-runner": "bin/acp-loopingz-runner.mjs" }
```

It runs the application from its package folder, whatever the current directory: relative `ResourceService` folders resolve from the application folder.

### `runCli`

`runCli(options?: { appPath?: string; argv?: string[]; defaultCommand?: string; name?: string }): Promise<void>`, exported by `@webda/core/lib/bin/cli.js`

| Option | Default | Description |
|--------|---------|-------------|
| `appPath` | `WEBDA_APP_PATH`, then `.` | Application folder (`package.json`, `webda.module.json`, `.webda/`) |
| `argv` | `process.argv.slice(2)` | Arguments to parse |
| `defaultCommand` | `webda.cli.defaultCommand` | Command inserted when the arguments name none |
| `name` | `webda.cli.name`, then `webda` | Program name in `--help` |

The process exits when the command completes. Importing the module does not start the CLI.

## Global options

| Flag | Description |
|------|-------------|
| `--version` | Show version number |
| `-d, --deployment <name>` | Apply `deployments/<name>`, before or after the command (or `WEBDA_DEPLOYMENT`) |
| `--log-stream <stream>` | Where logs go: `stdout`, `stderr` or `auto` (default: `stderr` when stdout is not a terminal) |
| `--no-console-patch` | Do not route `console.*` calls to the logger |
| `--no-tty` | No interactive output on a terminal |
| `--dry-run` | Run an operation in dry mode |
| `-w, --watch` | Watch for changes, recompile and restart |
| `--service <names>` | Filter command to specific service(s), comma-separated or repeated |
| `--devMode` | Run the application in debug mode (see [`webda debug`](#webda-debug)) |
| `--help` | Show help |

These options are accepted before and after the command, with the same effect:

```bash
webda -d production serve
webda serve -d production
```

`--deployment`, `--log-stream`, `--console-patch` and `--tty` are read before the application is loaded. The deployment
and the code of the application are only loaded once the arguments are valid. Giving one of them
twice with different values is an error. `-d` always selects the deployment, and cannot be grouped with other letters
(`-wd production`). A `@Command` method cannot use their names, `-d` nor `--help` for its own parameters or aliases: they are
dropped with a warning.

## Unknown arguments

`webda` refuses the arguments a command does not declare: it prints the usage of the command, names the argument and exits
with the code 1, without running anything. This applies to the service commands and to the operation commands:

```bash
webda serve --prot 3000        # Unknown option '--prot' for command 'webda serve'
webda serve 3000               # Unknown argument '3000' for command 'webda serve'
webda serve -- -d production   # Only the positional arguments of the command can follow '--': -d production
```

- The parameters of a `@Command` method are its options: such a command takes no positional argument.
- An operation declares the properties of its input schema as options, with `--json` and `--file`, and the `uuid` of an
  object as positional: `--uuid` is refused there.
- `--json` and `--file` hold the whole input of an operation: with one of them, the other one and the options of the
  properties are refused.
- A property named like an option of the CLI (`help`, `version`, `deployment`, `d`, `log-stream`, `console-patch`, `tty`,
  `dry-run`, `watch`, `w`, `service`, `devMode`, `json`, `file`, `f`) is not an option of the operation, and a warning names
  it: send it with `--json` or `--file`.
- An option expecting a value never takes an argument starting with `-`, and what follows it is not read as another option:
  `webda package --output -draft` is refused, write `--output=-draft`.
- Only the `uuid` of an object can follow `--`, for one starting with `-`: `webda task get -- -abc`. Anything else there is
  refused, `webda` does not read options after `--`. Some package managers pass the
  `--` of `pnpm run serve -- -d production` to the script: write `pnpm run serve -d production`.

A global option is refused too by the commands it has no effect on: `--dry-run` by a service command that does not declare
it, `--service` and `--watch` by an operation command, `--watch` and `--devMode` by a command of the `"application"` phase.

A command or an option of Webda 3 that was removed is answered with its replacement, see the
[migration guide](../../Migration/Migration.md#command-line).

## Shell completion

`webda completion` prints the script to add to your shell profile. To complete a command, the CLI loads the application
of the current folder, which runs its code. So Tab only completes in a folder where you already ran a `webda` command;
it does nothing in a project you have just cloned or opened. The launcher keeps the list of these folders, as hashes of
their paths, in `~/.local/state/webda/folders` (or `$XDG_STATE_HOME/webda/folders`): remove it to start over.
A folder is known by its path: it stays in the list when you replace its content with another project. When the list cannot
be written, in a read-only home for example, Tab never completes.

## Compile cache

The launcher enables the [Node compile cache](https://nodejs.org/api/module.html#module-compile-cache) (Node >= 22.1)
for the CLI: the compiled code of the loaded modules is kept in `.webda/compile-cache`, so the next starts skip the
compilation of the unchanged modules (about 8% of the blog-system cold boot, 13% of the framework import). Node
invalidates the entries of modified files.

- The folder is only created in a project with a local `@webda/core`.
- `NODE_COMPILE_CACHE=<folder>` uses another folder.
- `WEBDA_COMPILE_CACHE=false` (or `NODE_DISABLE_COMPILE_CACHE=1`) disables it.
- Running `node node_modules/@webda/core/lib/bin/cli.js` directly (the default container entrypoint) does not enable
  it: set `NODE_COMPILE_CACHE` in the environment to use it there.

## Verify

```bash
# Run from the blog-system project
cd sample-apps/blog-system

node ../../packages/core/lib/bin/launcher.js --help
```

Output:

```
webda <command> [options]

Commands:
  webda serve      Start the HTTP server
  webda openapi    Export the OpenAPI definition
  webda debug      Start dev server with debug dashboard
  webda build      Generate protobuf definition from operations
  webda post       Post operations
  webda user       User operations
  webda publisher  Publisher operations
  webda testbean   TestBean operations

Options:
      --version  Show version number                                   [boolean]
  -w, --watch    Watch for changes, recompile and restart (requires
                 @webda/compiler)                     [boolean] [default: false]
      --service  Filter command to specific service(s), comma-separated [string]
      --help     Show help                                             [boolean]
```

## See also

- [Architecture](./Architecture.md) — what the launcher starts under the hood
- [Services](./Services.md) — services that the launcher initializes
- [Routing](./Routing.md) — how HTTP routes are registered
- [@webda/compiler CLI](../compiler/Build.md) — `webdac build` for TypeScript compilation
