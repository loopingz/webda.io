import { stripVTControlCharacters } from "node:util";
import { Core } from "../core/core.js";
import { initWithFixtureOperations, registerFixtureOperations } from "../test/clifixture.js";
import { useDryRun } from "../contexts/dryrun.js";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import type { JSONSchema7 } from "json-schema";
import { CancelablePromise } from "@webda/utils";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  extractDeploymentArgument,
  resolveLogStream,
  shouldPatchConsole,
  unknownCommandMessage
} from "./cli-arguments.js";
import {
  applyDefaultCommand,
  buildCli,
  createCommandShutdown,
  exitAfterFlush,
  onInterrupt,
  reportServiceCommand,
  settleServiceCommand,
  ensureCommandServices,
  isPackagedApplication,
  loadApplication,
  prepareDeploymentUnits,
  resolveCapabilities,
  loadOperations,
  addServiceCommandsToCli,
  runCli,
  type OperationsFile,
  type OperationCall,
  type OperationEntry
} from "./cli.js";
import { Application } from "../application/application.js";
import { UnpackedApplication } from "../application/unpackedapplication.js";
import { getDeployedConfiguration } from "../deployers/packager.js";
import { runWithInstanceStorage } from "../core/instancestorage.js";

/**
 * Helper to create a minimal OperationsFile for testing
 */
function makeOps(
  operations: Record<string, OperationEntry>,
  schemas: Record<string, JSONSchema7> = {}
): OperationsFile {
  return { operations, schemas };
}

@suite
class CliSchemaToOptionsTest {
  /**
   * We test schemaToOptions indirectly through buildCli since it's not exported.
   * The help output reflects how yargs options were configured.
   */

  @test
  async buildCliGroupsOperationsByPrefix() {
    const ops = makeOps({
      "Task.Create": { id: "Task.Create", input: "Task.Create.input" },
      "Task.Get": { id: "Task.Get", input: "uuidRequest" },
      "Task.Delete": { id: "Task.Delete", input: "uuidRequest" }
    });

    const calls: OperationCall[] = [];
    const cli = buildCli(ops, async call => {
      calls.push(call);
    });

    // Parse a create command
    await cli.parseAsync(["task", "create", "--json", '{"title":"Test"}']);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].id, "Task.Create");
    assert.deepStrictEqual(calls[0].input, { title: "Test" });
  }

  @test
  async buildCliExtractsUuidParameter() {
    const ops = makeOps({
      "Task.Get": { id: "Task.Get", input: "uuidRequest", output: "Task" }
    });

    const calls: OperationCall[] = [];
    const cli = buildCli(ops, async call => {
      calls.push(call);
    });

    await cli.parseAsync(["task", "get", "abc-123"]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].id, "Task.Get");
    assert.strictEqual(calls[0].parameters.uuid, "abc-123");
  }

  @test
  async buildCliInstanceActionTakesTheUuidPositional() {
    // An instance action's request schema: the object uuid then the action parameters
    const ops = makeOps(
      { "Task.Rename": { id: "Task.Rename", input: "MyApp/Task.rename.request" } },
      {
        "MyApp/Task.rename.request": {
          type: "object",
          properties: { uuid: { type: "string" }, name: { type: "string" } },
          required: ["uuid", "name"],
          "x-webda-arguments": ["uuid", "name"]
        } as any
      }
    );
    const calls: OperationCall[] = [];
    const cli = buildCli(ops, async call => {
      calls.push(call);
    });
    await cli.parseAsync(["task", "rename", "abc-123", "--name", "x"]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].parameters.uuid, "abc-123");
    assert.deepStrictEqual(calls[0].input, { name: "x" });
  }

  @test
  async buildCliHandlesCaseInsensitiveCommands() {
    const ops = makeOps({
      "Task.Create": { id: "Task.Create" }
    });

    const calls: OperationCall[] = [];
    // buildCli normalizes argv internally, so pass uppercase via the argv parameter
    const cli = buildCli(
      ops,
      async call => {
        calls.push(call);
      },
      ["Task", "Create"]
    );

    await cli.parseAsync();
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].id, "Task.Create");
  }

  @test
  async buildCliExtractsInputFromCliOptions() {
    const ops = makeOps(
      {
        "Svc.Run": {
          id: "Svc.Run",
          input: "Svc.Run.input"
        }
      },
      {
        "Svc.Run.input": {
          type: "object",
          properties: {
            count: { type: "number" },
            name: { type: "string" }
          },
          required: ["count"]
        }
      }
    );

    const calls: OperationCall[] = [];
    const cli = buildCli(ops, async call => {
      calls.push(call);
    });

    await cli.parseAsync(["svc", "run", "--count", "5", "--name", "test"]);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].input, { count: 5, name: "test" });
  }

  @test
  async buildCliJsonInput() {
    const ops = makeOps(
      {
        "Svc.Run": { id: "Svc.Run", input: "Svc.Run.input" }
      },
      {
        "Svc.Run.input": {
          type: "object",
          properties: { count: { type: "number" } }
        }
      }
    );

    const calls: OperationCall[] = [];
    const cli = buildCli(ops, async call => {
      calls.push(call);
    });

    await cli.parseAsync(["svc", "run", "--json", '{"count":99}']);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].input, { count: 99 });
  }

  @test
  async buildCliInputNotRequiredByYargsWhenJsonAvailable() {
    // Input schema properties should NOT be demandOption in yargs
    // because --json or --file can provide them instead
    const ops = makeOps(
      {
        "Svc.Run": { id: "Svc.Run", input: "Svc.Run.input" }
      },
      {
        "Svc.Run.input": {
          type: "object",
          properties: { count: { type: "number" } },
          required: ["count"]
        }
      }
    );

    const calls: OperationCall[] = [];
    const cli = buildCli(ops, async call => {
      calls.push(call);
    });

    // Using --json should work even though --count is not provided
    await cli.parseAsync(["svc", "run", "--json", '{"count":1}']);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].input.count, 1);
  }

  @test
  async buildCliCustomParameterSchema() {
    const ops = makeOps(
      {
        "Svc.Run": { id: "Svc.Run", input: "customParams" }
      },
      {
        customParams: {
          type: "object",
          properties: {
            region: { type: "string" },
            limit: { type: "number" }
          },
          required: ["region"]
        }
      }
    );

    const calls: OperationCall[] = [];
    const cli = buildCli(ops, async call => {
      calls.push(call);
    });

    await cli.parseAsync(["svc", "run", "--region", "us-east-1", "--limit", "10"]);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].input, { region: "us-east-1", limit: 10 });
  }

  @test
  async buildCliSearchRequestParameter() {
    const ops = makeOps({
      "Tasks.Query": { id: "Tasks.Query", input: "searchRequest" }
    });

    const calls: OperationCall[] = [];
    const cli = buildCli(ops, async call => {
      calls.push(call);
    });

    await cli.parseAsync(["tasks", "query", "-q", "status = 'active'"]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].parameters.query, "status = 'active'");
    assert.strictEqual(calls[0].parameters.count, undefined);
    await cli.parseAsync(["tasks", "query", "-q", "status = 'active'", "--count"]);
    assert.strictEqual(calls[1].parameters.count, true);
  }

  @test
  async buildCliMultipleGroups() {
    const ops = makeOps({
      "Task.Create": { id: "Task.Create" },
      "Task.Get": { id: "Task.Get", input: "uuidRequest" },
      "User.Login": { id: "User.Login", input: "User.Login.input" }
    });

    const calls: OperationCall[] = [];
    const cli = buildCli(ops, async call => {
      calls.push(call);
    });

    await cli.parseAsync(["task", "create"]);
    assert.strictEqual(calls[0].id, "Task.Create");

    await cli.parseAsync(["user", "login"]);
    assert.strictEqual(calls[1].id, "User.Login");
  }

  @test
  async buildCliPassesDryRunOption() {
    const ops = makeOps({
      "User.Delete": { id: "User.Delete", input: "uuidRequest" }
    });

    const calls: OperationCall[] = [];
    const cli = buildCli(ops, async call => {
      calls.push(call);
    });

    await cli.parseAsync(["user", "delete", "123-abc", "--dry-run"]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].id, "User.Delete");
    assert.strictEqual(calls[0].parameters.uuid, "123-abc");
    assert.strictEqual(calls[0].dryRun, true);
  }
}

@suite
class CliAddServiceCommandsTest {
  @test
  async addServiceCommandsSimple() {
    const { default: yargs } = await import("yargs");
    const cli = yargs([]).scriptName("webda");

    const serviceCommands = {
      serve: {
        description: "Start the HTTP server",
        services: [{ name: "Webda/HttpServer", method: "serve", type: "Webda/HttpServer" }],
        args: {
          port: { type: "number" as const, default: 18080, alias: "p", description: "Port to listen on" }
        }
      }
    };

    const calls: { name: string; args: Record<string, any> }[] = [];
    addServiceCommandsToCli(cli, serviceCommands, async (name, args) => {
      calls.push({ name, args });
    });

    await cli.parseAsync(["serve", "--port", "3000"]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].name, "serve");
    assert.strictEqual(calls[0].args.port, 3000);
  }

  @test
  async devModeOption() {
    const { default: yargs } = await import("yargs");
    const serviceCommands = {
      serve: {
        description: "Start the HTTP server",
        services: [{ name: "Webda/HttpServer", method: "serve", type: "Webda/HttpServer" }],
        args: {}
      }
    };
    const parse = async (argv: string[]) => {
      let parsed: Record<string, any> = {};
      const cli = yargs([]).scriptName("webda");
      addServiceCommandsToCli(cli, <any>serviceCommands, async (_name, args) => {
        parsed = args;
      });
      await cli.parseAsync(argv);
      return parsed;
    };
    // The v3 spelling and the kebab-case one, before or after the command
    assert.strictEqual((await parse(["serve", "--devMode"])).devMode, true);
    assert.strictEqual((await parse(["--dev-mode", "serve"])).devMode, true);
    assert.notStrictEqual((await parse(["serve"])).devMode, true);
  }

  @test
  async addServiceCommandsSubcommands() {
    const { default: yargs } = await import("yargs");
    const cli = yargs([]).scriptName("webda");

    const serviceCommands = {
      "aws s3": {
        description: "S3 operations",
        services: [{ name: "Webda/S3", method: "s3", type: "Webda/S3" }],
        args: {}
      },
      "aws lambda": {
        description: "Lambda operations",
        services: [{ name: "Webda/Lambda", method: "lambda", type: "Webda/Lambda" }],
        args: {}
      }
    };

    const calls: { name: string }[] = [];
    addServiceCommandsToCli(cli, serviceCommands, async (name, _args) => {
      calls.push({ name });
    });

    await cli.parseAsync(["aws", "s3"]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].name, "aws s3");

    await cli.parseAsync(["aws", "lambda"]);
    assert.strictEqual(calls[1].name, "aws lambda");
  }

  @test
  async addServiceCommandsNestedSubcommands() {
    const { default: yargs } = await import("yargs");
    const service = [{ name: "CryptoService", method: "m", type: "Webda/CryptoService" }];
    const serviceCommands = {
      "config encrypt": {
        description: "Encrypt",
        services: service,
        args: { file: { type: "string", required: true } }
      },
      "config pki generate": {
        description: "Generate",
        services: service,
        args: { kid: { type: "string", required: true } }
      },
      "config pki list": { description: "List", services: service, args: { file: { type: "string", required: true } } }
    };
    const calls: { name: string; args: any }[] = [];
    const parse = async (argv: string[]) => {
      const cli = yargs([]).scriptName("webda").exitProcess(false).fail(false);
      addServiceCommandsToCli(cli, <any>serviceCommands, async (name, args) => {
        calls.push({ name, args });
      });
      return cli.parseAsync(argv);
    };

    await parse(["config", "pki", "generate", "--kid", "k1"]);
    await parse(["config", "pki", "list", "--file", "a.json"]);
    await parse(["config", "encrypt", "--file", "b.json"]);
    assert.deepStrictEqual(
      calls.map(c => [c.name, c.args.kid ?? c.args.file]),
      [
        ["config pki generate", "k1"],
        ["config pki list", "a.json"],
        ["config encrypt", "b.json"]
      ]
    );
    // Each subcommand keeps its own required arguments
    await assert.rejects(() => parse(["config", "pki", "generate"]), /Missing required argument: kid/);
  }
}

@suite
class CliLoadOperationsTest {
  @test
  loadOperationsThrowsWhenMissing() {
    assert.throws(() => loadOperations("/nonexistent/path"), /Operations not found/);
  }
}

@suite
class CliLoggingOptionsTest {
  @test
  logStreamAutoDetectsTTY() {
    assert.strictEqual(resolveLogStream([], true), "stdout");
    assert.strictEqual(resolveLogStream([], false), "stderr");
    assert.strictEqual(resolveLogStream(["openapi", "--log-stream=auto"], false), "stderr");
  }

  @test
  logStreamExplicitDisablesDetection() {
    assert.strictEqual(resolveLogStream(["--log-stream=stdout"], false), "stdout");
    assert.strictEqual(resolveLogStream(["--log-stream", "stdout"], false), "stdout");
    assert.strictEqual(resolveLogStream(["--log-stream=stderr"], true), "stderr");
    assert.strictEqual(resolveLogStream(["serve", "--log-stream", "stderr"], true), "stderr");
  }

  @test
  logStreamUnknownValueFallsBackToAuto() {
    // yargs rejects the value later; until then, behave as auto
    assert.strictEqual(resolveLogStream(["--log-stream=bogus"], false), "stderr");
    assert.strictEqual(resolveLogStream(["--log-stream"], true), "stdout");
  }

  @test
  consolePatchCanBeDisabled() {
    assert.strictEqual(shouldPatchConsole([]), true);
    assert.strictEqual(shouldPatchConsole(["serve"]), true);
    assert.strictEqual(shouldPatchConsole(["serve", "--no-console-patch"]), false);
    assert.strictEqual(shouldPatchConsole(["--console-patch=false"]), false);
  }
}

@suite
class CliCommandShutdownTest {
  @test
  async exitWaitsForStdoutFlush() {
    // A piped stdout is asynchronous: exiting before it drains truncates large outputs
    const calls: string[] = [];
    let flush: () => void;
    const stdout = {
      write: (chunk: string, callback: () => void) => {
        calls.push(`write '${chunk}'`);
        flush = callback;
        return false;
      }
    };
    exitAfterFlush(0, stdout as any, code => void calls.push(`exit ${code}`));
    assert.deepStrictEqual(calls, ["write ''"], "no exit while stdout is pending");
    flush();
    assert.deepStrictEqual(calls, ["write ''", "exit 0"]);
  }

  @test
  async stopsCoreThenExitsOnce() {
    const calls: string[] = [];
    const core = { stop: async () => void calls.push("stop") };
    const { shutdown } = createCommandShutdown(core, code => void calls.push(`exit ${code}`));
    // The command finishing and a signal can both ask for shutdown: only the first one counts
    await Promise.all([shutdown(0), shutdown(2)]);
    assert.deepStrictEqual(calls, ["stop", "exit 0"]);
  }

  @test
  async failedStopExitsNonZero() {
    const codes: number[] = [];
    const core = {
      stop: async () => {
        throw new Error("STOP_FAILED");
      }
    };
    await createCommandShutdown(core, code => void codes.push(code)).shutdown(0);
    assert.deepStrictEqual(codes, [1]);
  }

  @test
  async interruptDoesNotWaitForACancelThatNeverEnds() {
    const calls: string[] = [];
    // The Core cancels the running commands, each for a bounded time: the signal does not wait for them first
    const hanging = new CancelablePromise(
      () => {},
      () => new Promise<void>(() => {})
    );
    hanging.catch(() => {});
    try {
      const interrupted = createCommandShutdown(
        { stop: async () => void calls.push("stop") },
        code => void calls.push(`exit ${code}`)
      ).interrupt();
      const late = new Promise<string>(resolve => setTimeout(() => resolve("late"), 500));
      assert.strictEqual(await Promise.race([interrupted, late]), undefined);
      assert.deepStrictEqual(calls, ["stop", "exit 0"]);
    } finally {
      CancelablePromise.unregisterInteruptableProcess(hanging);
    }
  }

  @test
  async defaultExitIsProcessExit() {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as any);
    try {
      await createCommandShutdown({ stop: async () => {} }).shutdown(3);
      // The exit happens once stdout is flushed
      await new Promise<void>(resolve => process.stdout.write("", () => resolve()));
      assert.deepStrictEqual(exit.mock.calls, [[3]]);
    } finally {
      exit.mockRestore();
    }
  }
}

/**
 * Capture the logs emitted while running `fn`
 * @param fn - the code to run
 * @returns the log lines
 */
async function captureLogs(fn: () => Promise<any> | any): Promise<string[]> {
  const memoryLogger = new MemoryLogger(useWorkerOutput());
  try {
    await fn();
  } finally {
    memoryLogger.close();
  }
  return memoryLogger
    .getLogs()
    .map(l => l.log)
    .filter(l => l)
    .map(l => `${l.level} ${(l.args ?? []).map(a => (a instanceof Error ? a.message : a)).join(" ")}`);
}

@suite
class CliInterruptTest {
  /**
   * Register the handlers on a fake process.on and return them by signal
   * @returns the handlers registered per signal and the spy to restore
   */
  captureHandlers(): { handlers: Record<string, () => void>; restore: () => void } {
    const handlers: Record<string, () => void> = {};
    const on = vi.spyOn(process, "on").mockImplementation(((signal: string, handler: () => void) => {
      handlers[signal] = handler;
      return process;
    }) as any);
    return { handlers, restore: () => on.mockRestore() };
  }

  @test
  async sigintAndSigtermInterruptOnce() {
    const { handlers, restore } = this.captureHandlers();
    let interrupts = 0;
    try {
      onInterrupt(async () => void interrupts++);
    } finally {
      restore();
    }
    assert.deepStrictEqual(Object.keys(handlers).sort(), ["SIGINT", "SIGTERM"]);
    // On a terminal Ctrl+C reaches both the launcher (forwarded) and the CLI: later signals are ignored
    handlers.SIGTERM();
    handlers.SIGINT();
    handlers.SIGTERM();
    assert.strictEqual(interrupts, 1);
  }
}

@suite
class CliSettleServiceCommandTest {
  @test
  async exitsWithTheCommandCode() {
    const codes: number[] = [];
    await settleServiceCommand(
      "migrate",
      async () => 2,
      async code => void codes.push(code)
    );
    assert.deepStrictEqual(codes, [2]);
  }

  @test
  async cancelledCommandIsNotAFailure() {
    const codes: number[] = [];
    // The stop of the application cancels the long-running commands (serve, worker)
    const logs = await captureLogs(() =>
      settleServiceCommand(
        "serve",
        () => Promise.reject("Cancelled"),
        async code => void codes.push(code)
      )
    );
    assert.deepStrictEqual(codes, [0]);
    assert.deepStrictEqual(
      logs.filter(l => l.startsWith("ERROR")),
      []
    );
  }

  @test
  async failedCommandExits1() {
    const codes: number[] = [];
    const logs = await captureLogs(() =>
      settleServiceCommand(
        "migrate",
        async () => {
          throw new Error("MIGRATION_FAILED");
        },
        async code => void codes.push(code)
      )
    );
    assert.deepStrictEqual(codes, [1]);
    assert.ok(logs.some(l => l.startsWith("ERROR") && l.includes("Command 'migrate' failed MIGRATION_FAILED")));
  }

  @test
  async reportLogsFailuresOnly() {
    const logs = await captureLogs(async () => {
      reportServiceCommand("ok", Promise.resolve(0));
      reportServiceCommand("code", Promise.resolve(4));
      reportServiceCommand("boom", Promise.reject(new Error("BOOM")));
      // Let the reports settle
      await new Promise(resolve => setImmediate(resolve));
    });
    const errors = logs.filter(l => l.startsWith("ERROR"));
    assert.deepStrictEqual(errors, ["ERROR Command 'code' exited with code 4", "ERROR Command 'boom' failed BOOM"]);
  }
}

/**
 * Minimal application exposing modules, configuration and deployment
 * @param deployment - the selected deployment
 * @param services - configured application services
 * @returns a fake application
 */
function deploymentApp(deployment: any, services: any = {}): any {
  const config = { parameters: {}, services };
  return {
    config,
    getConfiguration: () => config,
    getDeployment: () => deployment,
    getCurrentDeployment: () => (deployment ? "Production" : undefined),
    completeNamespace: (type: string) => (type.includes("/") ? type : `Webda/${type}`),
    getModules: () => ({
      moddas: {
        "Webda/CloudFormationDeployer": { Import: "", capabilities: ["deployer"] },
        "Webda/ImageBuilder": { Import: "", capabilities: ["deployer"] },
        "Webda/HttpServer": { Import: "" }
      },
      beans: {}
    })
  };
}

@suite
class CliDeploymentTest {
  @test
  extractDeployment() {
    assert.deepStrictEqual(extractDeploymentArgument(["--log-stream", "stderr", "-dProduction", "deploy"]), {
      deployment: "Production",
      argv: ["--log-stream", "stderr", "--deployment=Production", "deploy"]
    });
    // Before or after the command name
    assert.deepStrictEqual(extractDeploymentArgument(["--console-patch", "deploy", "-d", "x"]), {
      deployment: "x",
      argv: ["--console-patch", "deploy", "--deployment=x"]
    });
    // --deployment is accepted anywhere
    assert.deepStrictEqual(extractDeploymentArgument(["deploy", "--deployment=Dev"]), {
      deployment: "Dev",
      argv: ["deploy", "--deployment=Dev"]
    });
    assert.deepStrictEqual(extractDeploymentArgument(["deploy", "--deployment", "Dev", "--", "--deployment", "x"]), {
      deployment: "Dev",
      argv: ["deploy", "--deployment=Dev", "--", "--deployment", "x"]
    });
    assert.throws(() => extractDeploymentArgument(["-d"]), /requires a deployment name/);
  }

  @test
  mergesOnlyUnitsProvidingTheCommand() {
    const app = deploymentApp(
      {
        resources: { region: "eu-west-1" },
        units: [
          { name: "Stack", type: "CloudFormationDeployer" },
          { name: "Image", type: "ImageBuilder" }
        ]
      },
      { HttpServer: { type: "Webda/HttpServer" } }
    );
    const cmdInfo: any = {
      services: [{ name: "Webda/CloudFormationDeployer", method: "deploy", type: "Webda/CloudFormationDeployer" }]
    };
    assert.deepStrictEqual(prepareDeploymentUnits(app, "deploy", cmdInfo), ["Stack"]);
    assert.deepStrictEqual(app.config.services.Stack, { type: "Webda/CloudFormationDeployer", region: "eu-west-1" });
    assert.strictEqual(app.config.services.Image, undefined);
    // The deployer is provided by the unit: no default instance is injected
    ensureCommandServices(app, cmdInfo.services);
    assert.deepStrictEqual(Object.keys(app.config.services), ["HttpServer", "Stack"]);
  }

  @test
  appCommandsDoNotInstantiateUnits() {
    const app = deploymentApp({ units: [{ name: "Stack", type: "CloudFormationDeployer" }] });
    const cmdInfo: any = { services: [{ name: "Webda/HttpServer", method: "serve", type: "Webda/HttpServer" }] };
    assert.deepStrictEqual(prepareDeploymentUnits(app, "serve", cmdInfo), []);
    assert.strictEqual(app.config.services.Stack, undefined);
  }

  @test
  deployerCommandRequiresADeployment() {
    const cmdInfo: any = {
      services: [{ name: "Webda/CloudFormationDeployer", method: "deploy", type: "Webda/CloudFormationDeployer" }]
    };
    assert.throws(
      () => prepareDeploymentUnits(deploymentApp(undefined), "deploy", cmdInfo),
      /Command 'deploy' is run by deployers: select a deployment with -d <name>/
    );
    assert.throws(
      () =>
        prepareDeploymentUnits(deploymentApp({ units: [{ name: "Image", type: "ImageBuilder" }] }), "deploy", cmdInfo),
      /Deployment 'Production' has no unit of type Webda\/CloudFormationDeployer for command 'deploy'/
    );
    // Deployers are never injected by default
    const app = deploymentApp(undefined);
    ensureCommandServices(app, cmdInfo.services);
    assert.deepStrictEqual(app.config.services, {});
  }

  @test
  unitConflictsWithAppService() {
    const app = deploymentApp({ units: [{ name: "store", type: "CloudFormationDeployer" }] }, { store: { type: "X" } });
    const cmdInfo: any = {
      services: [{ name: "Webda/CloudFormationDeployer", method: "deploy", type: "Webda/CloudFormationDeployer" }]
    };
    assert.throws(
      () => prepareDeploymentUnits(app, "deploy", cmdInfo),
      /conflicts with the application service 'store'/
    );
  }
}

@suite
class CliUnknownCommandTest {
  @test
  namesTheCommandAndListsTheAvailableOnes() {
    const message = unknownCommandMessage("nosuchcommand", ["serve", "auth", "openapi"]);
    assert.ok(message.includes("Unknown command 'nosuchcommand'"), message);
    assert.ok(message.includes("Available commands: auth, openapi, serve"), message);
    assert.ok(message.includes("webda --help"), message);
    assert.ok(!message.includes("provided by"), "no package hint for an unknown name");
  }

  @test
  pointsToThePackageProvidingAKnownCommand() {
    const message = unknownCommandMessage("debug", ["serve"]);
    assert.ok(message.includes("Unknown command 'debug'"), message);
    assert.ok(message.includes("'webda debug' is provided by @webda/debug"), message);
    assert.ok(message.includes("pnpm add -D @webda/debug"), message);
  }

  @test
  pointsToEveryPackageProvidingASharedCommand() {
    const message = unknownCommandMessage("deploy", []);
    assert.ok(message.includes("@webda/aws or @webda/oci"), message);
  }
}

@suite
class CliRunCliTest {
  @test
  defaultCommandOnlyWhenNoneIsGiven() {
    const commands = ["serve", "debug", "task", "completion"];
    assert.deepStrictEqual(applyDefaultCommand([], "serve", commands), ["serve"]);
    assert.deepStrictEqual(applyDefaultCommand(["--port", "3000"], "serve", commands), ["serve", "--port", "3000"]);
    assert.deepStrictEqual(applyDefaultCommand(["--port=3000", "-w"], "serve", commands), [
      "serve",
      "--port=3000",
      "-w"
    ]);
    // A command is given, known or not
    assert.deepStrictEqual(applyDefaultCommand(["debug"], "serve", commands), ["debug"]);
    assert.deepStrictEqual(applyDefaultCommand(["--log-stream", "stderr", "task", "get"], "serve", commands), [
      "--log-stream",
      "stderr",
      "task",
      "get"
    ]);
    assert.deepStrictEqual(applyDefaultCommand(["unknown"], "serve", commands), ["unknown"]);
    // The value of a global option is not the command, even named like one
    assert.deepStrictEqual(applyDefaultCommand(["--service", "debug"], "serve", commands), [
      "serve",
      "--service",
      "debug"
    ]);
    // --help and --version keep the global help and version
    assert.deepStrictEqual(applyDefaultCommand(["--help"], "serve", commands), ["--help"]);
    assert.deepStrictEqual(applyDefaultCommand(["--version"], "serve", commands), ["--version"]);
    assert.deepStrictEqual(applyDefaultCommand(["serve", "--help"], "serve", commands), ["serve", "--help"]);
    // Without a default command, or after "--", nothing changes
    assert.deepStrictEqual(applyDefaultCommand(["--port", "3000"], undefined, commands), ["--port", "3000"]);
    assert.deepStrictEqual(applyDefaultCommand(["--", "x"], "serve", commands), ["serve", "--", "x"]);
    // Subcommand as default
    assert.deepStrictEqual(applyDefaultCommand([], "auth migrate", commands), ["auth", "migrate"]);
  }

  @test
  defaultCommandWithoutCommandList() {
    // Without the command list a bare word is a command, unless it is a global option value
    assert.deepStrictEqual(applyDefaultCommand(["-w"], "serve"), ["serve", "-w"]);
    assert.deepStrictEqual(applyDefaultCommand(["--port", "3000"], "serve"), ["--port", "3000"]);
    assert.deepStrictEqual(applyDefaultCommand(["--service", "HttpServer"], "serve"), [
      "serve",
      "--service",
      "HttpServer"
    ]);
  }

  @test
  async importingDoesNotRunTheCli() {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as any);
    try {
      const mod = await import("./cli.js");
      assert.strictEqual(typeof mod.runCli, "function");
      assert.strictEqual(exit.mock.calls.length, 0);
    } finally {
      exit.mockRestore();
    }
    // The compiled module, imported by an application executable, in a real node process
    const lib = fileURLToPath(new URL("../../lib/bin/cli.js", import.meta.url));
    if (!existsSync(lib)) {
      return;
    }
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "const m = await import(process.env.WEBDA_CLI); console.log(typeof m.runCli, typeof m.applyDefaultCommand)"
      ],
      {
        env: { ...process.env, WEBDA_CLI: pathToFileURL(lib).href, WEBDA_APP_PATH: "/nonexistent" },
        encoding: "utf-8",
        timeout: 30000
      }
    );
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout.trim(), "function function");
  }

  @test
  async importingWithoutAScriptPathDoesNotRunTheCli() {
    const originalArgv = process.argv;
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as any);
    try {
      process.argv = [process.execPath, "/nonexistent/webda-cli"];
      vi.resetModules();
      const mod = await import("./cli.js");
      assert.strictEqual(typeof mod.runCli, "function");
      assert.strictEqual(exit.mock.calls.length, 0);
    } finally {
      exit.mockRestore();
      process.argv = originalArgv;
      vi.resetModules();
    }
  }
}

@suite
class CliApplicationConfigurationTest {
  @test
  async operationDispatchCarriesTheDryRunContext() {
    const app = mkdtempSync(join(tmpdir(), "webda-cli-dry-"));
    const observed: boolean[] = [];
    const service = {
      hello: () => {
        observed.push(useDryRun());
      },
      withInput: (value: string) => {
        assert.strictEqual(value, "hello");
        observed.push(useDryRun());
      }
    };
    const init = vi.spyOn(Core.prototype, "init").mockImplementation(initWithFixtureOperations);
    const stop = vi.spyOn(Core.prototype, "stop").mockResolvedValue(undefined);
    const services = vi.spyOn(Core.prototype, "getServices").mockReturnValue({ Runner: service } as any);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as any);
    try {
      writeFileSync(join(app, "package.json"), JSON.stringify({ name: "mini", version: "1.0.0", type: "module" }));
      writeFileSync(join(app, "webda.config.json"), JSON.stringify({ version: 4, services: {} }));
      writeFileSync(
        join(app, "webda.module.json"),
        JSON.stringify({ moddas: {}, beans: {}, deployers: {}, models: {}, schemas: {} })
      );
      mkdirSync(join(app, ".webda"));
      writeFileSync(
        join(app, ".webda", "operations.json"),
        JSON.stringify({
          operations: {
            "Runner.Hello": { id: "Runner.Hello", input: "void", output: "void" },
            "Runner.WithInput": { id: "Runner.WithInput", input: "message", output: "void" },
            "Runner.Missing": { id: "Runner.Missing", input: "void", output: "void" }
          },
          schemas: { message: { type: "object", properties: { value: { type: "string" } } } }
        })
      );
      for (const flags of [[], ["--dry-run"]]) {
        await runCli({ appPath: app, argv: ["runner", "hello", "--console-patch=false", ...flags] });
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      await runCli({
        appPath: app,
        argv: ["runner", "withinput", "--console-patch=false", "--json", '{"value":"hello"}', "--dry-run"]
      });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepStrictEqual(observed, [false, true, true]);
      // Listed by the operations file, registered by no service: refused, nothing is called in its place
      await runCli({ appPath: app, argv: ["runner", "missing", "--console-patch=false"] });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepStrictEqual(
        exit.mock.calls.map(call => call[0]),
        [0, 0, 0, 1]
      );
    } finally {
      exit.mockRestore();
      services.mockRestore();
      stop.mockRestore();
      init.mockRestore();
      rmSync(app, { recursive: true, force: true });
    }
  }

  @test
  async runCliLoadsApplicationConfigurationInProcess() {
    const app = mkdtempSync(join(tmpdir(), "webda-cli-app-"));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("CLI test exit");
    });
    try {
      writeFileSync(
        join(app, "package.json"),
        JSON.stringify({ name: "mini", version: "1.0.0", type: "module", webda: { cli: { name: "mini-runner" } } })
      );
      writeFileSync(join(app, "webda.config.json"), JSON.stringify({ version: 4, services: {} }));
      writeFileSync(
        join(app, "webda.module.json"),
        JSON.stringify({ moddas: {}, beans: {}, deployers: {}, models: {}, schemas: {} })
      );
      await assert.rejects(runCli({ appPath: app, argv: ["unknown", "--console-patch=false"] }), /CLI test exit/);
      assert.ok(exit.mock.calls.length > 0);
    } finally {
      exit.mockRestore();
      rmSync(app, { recursive: true, force: true });
    }
  }

  @test
  async runCliUsesEnvironmentPathAndDiscoversOperations() {
    const app = mkdtempSync(join(tmpdir(), "webda-cli-app-"));
    const originalPath = process.env.WEBDA_APP_PATH;
    const originalArgv = process.argv;
    const originalCwd = process.cwd();
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("CLI test exit");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      writeFileSync(
        join(app, "package.json"),
        JSON.stringify({ name: "mini", version: "1.0.0", type: "module", webda: { cli: { name: "mini-runner" } } })
      );
      writeFileSync(join(app, "webda.config.json"), JSON.stringify({ version: 4, services: {} }));
      writeFileSync(join(app, "runner.js"), "export class Runner {}\n");
      writeFileSync(
        join(app, "webda.module.json"),
        JSON.stringify({
          $schema: "https://webda.io/schemas/webda.module.v4.json",
          moddas: {
            "Mini/Runner": {
              Import: "runner.js:Runner",
              commands: { hello: { method: "hello", description: "Say hello" } }
            }
          },
          beans: {},
          deployers: {},
          models: {},
          schemas: {}
        })
      );
      mkdirSync(join(app, ".webda"));
      writeFileSync(
        join(app, ".webda", "operations.json"),
        JSON.stringify({ operations: { "Task.Get": { id: "Task.Get", input: "void", output: "void" } }, schemas: {} })
      );
      process.env.WEBDA_APP_PATH = app;
      process.argv = [process.execPath, "webda", "unknown", "--console-patch=false"];
      await assert.rejects(runCli(), /CLI test exit/);
      delete process.env.WEBDA_APP_PATH;
      vi.mocked(process.cwd).mockReturnValue(app);
      await assert.rejects(runCli({ argv: ["unknown", "--console-patch=false"] }), /CLI test exit/);
      assert.ok(exit.mock.calls.length > 0);
      assert.ok(error.mock.calls.flat().join(" ").includes("Available commands: hello, task"));
    } finally {
      exit.mockRestore();
      error.mockRestore();
      vi.mocked(process.cwd).mockReturnValue(originalCwd);
      process.argv = originalArgv;
      if (originalPath === undefined) delete process.env.WEBDA_APP_PATH;
      else process.env.WEBDA_APP_PATH = originalPath;
      rmSync(app, { recursive: true, force: true });
    }
  }

  /**
   * Run the compiled CLI on a minimal application declaring `webda.cli`
   * @param script - module code run with `cli` (the compiled cli.js path) and `app` (the application folder)
   * @param args - arguments of the node process
   * @param cli - the `webda.cli` section of the application package.json
   * @param operations - operation ids written to `.webda/operations.json`, if any
   * @returns the output (stdout and stderr), undefined when the CLI is not compiled
   */
  run(
    script: string | undefined,
    args: string[] = [],
    cli: any = { name: "mini-runner", defaultCommand: "hello", exclude: ["ghost"] },
    operations?: string[]
  ): string | undefined {
    const lib = fileURLToPath(new URL("../../lib/bin/cli.js", import.meta.url));
    if (!existsSync(lib)) {
      return undefined;
    }
    const app = mkdtempSync(join(tmpdir(), "webda-cli-app-"));
    try {
      writeFileSync(
        join(app, "package.json"),
        JSON.stringify({
          name: "mini",
          version: "1.0.0",
          type: "module",
          webda: { cli }
        })
      );
      if (operations) {
        mkdirSync(join(app, ".webda"));
        writeFileSync(
          join(app, ".webda", "operations.json"),
          JSON.stringify({
            operations: Object.fromEntries(operations.map(id => [id, { id, input: "void", output: "void" }])),
            schemas: {}
          })
        );
      }
      writeFileSync(join(app, "webda.config.json"), JSON.stringify({ version: 4, services: {} }));
      writeFileSync(
        join(app, "webda.module.json"),
        JSON.stringify({
          $schema: "https://webda.io/schemas/webda.module.v4.json",
          moddas: {},
          beans: {},
          deployers: {},
          models: {},
          schemas: {}
        })
      );
      const nodeArgs = script === undefined ? [lib, ...args] : ["--input-type=module", "-e", script, ...args];
      const result = spawnSync(process.execPath, nodeArgs, {
        cwd: tmpdir(),
        env: { ...process.env, CLI: pathToFileURL(lib).href, APP: app, WEBDA_APP_PATH: app, FORCE_COLOR: "0" },
        encoding: "utf-8",
        timeout: 60000
      });
      return `${result.stdout}${result.stderr}`;
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  }

  @test
  runCliUsesTheApplicationNameAndDefaultCommand() {
    const help = this.run(
      "const { runCli } = await import(process.env.CLI); await runCli({ appPath: process.env.APP, argv: ['--help'] })"
    );
    if (help === undefined) return;
    assert.ok(help.includes("mini-runner <command> [options]"), help);
    // include/exclude apply: the unknown entry is reported
    assert.ok(help.includes("webda.cli.exclude: no command 'ghost'"), help);
    // No command given: the default one runs
    const run = this.run(
      "const { runCli } = await import(process.env.CLI); await runCli({ appPath: process.env.APP, argv: [] })"
    );
    assert.ok(run.includes("Unknown command 'hello'"), run);
    assert.ok(run.includes("Run 'mini-runner --help'"), run);
    // The options win over the configuration
    const options = this.run(
      "const { runCli } = await import(process.env.CLI); await runCli({ appPath: process.env.APP, argv: [], name: 'other', defaultCommand: 'bye' })"
    );
    assert.ok(options.includes("Unknown command 'bye'"), options);
    assert.ok(options.includes("Run 'other --help'"), options);
  }

  @test
  webdaCommandKeepsItsNameWithoutDefaultCommand() {
    const help = this.run(undefined, ["--help"]);
    if (help === undefined) return;
    assert.ok(help.includes("webda <command> [options]"), help);
    assert.ok(help.includes("webda.cli.exclude: no command 'ghost'"), help);
    const none = this.run(undefined, []);
    assert.ok(!none.includes("hello"), none);
    assert.ok(none.includes("Specify a command"), none);
  }

  @test
  includeAndExcludeSelectOperationGroups() {
    const operations = ["RunnerAuth.Login", "RunnerAuth.Status", "AcpRelay.Connect", "Task.Get"];
    const cli = { name: "mini-runner", include: ["runnerauth", "acprelay", "nope"], exclude: ["runnerauth status"] };
    const runCliScript = (argv: string[]) =>
      `const { runCli } = await import(process.env.CLI); await runCli({ appPath: process.env.APP, argv: ${JSON.stringify(argv)} })`;
    const help = this.run(runCliScript(["--help"]), [], cli, operations);
    if (help === undefined) return;
    assert.ok(/^\s+mini-runner runnerauth\b/m.test(help), help);
    assert.ok(/^\s+mini-runner acprelay\b/m.test(help), help);
    assert.ok(!/^\s+mini-runner task\b/m.test(help), help);
    // Only the entry matching neither a command nor an operation is reported
    assert.ok(help.includes("webda.cli.include: no command 'nope'"), help);
    assert.ok(!help.includes("no command 'runnerauth"), help);
    assert.ok(!help.includes("no command 'acprelay'"), help);
    // One operation of a group excluded
    const group = this.run(runCliScript(["runnerauth", "--help"]), [], cli, operations);
    assert.ok(group.includes("runnerauth login"), group);
    assert.ok(!group.includes("runnerauth status"), group);
    // A group left out is not runnable
    const task = this.run(runCliScript(["task", "get"]), [], cli, operations);
    assert.ok(task.includes("Unknown command 'task'"), task);
    // The webda command applies the same selection
    const webda = this.run(undefined, ["--help"], { exclude: ["task", "runnerauth login"] }, operations);
    assert.ok(/^\s+webda runnerauth\b/m.test(webda), webda);
    assert.ok(!/^\s+webda task\b/m.test(webda), webda);
    assert.ok(!webda.includes("webda.cli.exclude"), webda);
  }

  @test
  async directEntryUsesWebdaConfiguration() {
    const app = mkdtempSync(join(tmpdir(), "webda-cli-app-"));
    const originalArgv = process.argv;
    const originalPath = process.env.WEBDA_APP_PATH;
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("CLI test exit");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      writeFileSync(
        join(app, "package.json"),
        JSON.stringify({
          name: "mini",
          version: "1.0.0",
          type: "module",
          webda: { cli: { name: "mini-runner", defaultCommand: "hello" } }
        })
      );
      writeFileSync(join(app, "webda.config.json"), JSON.stringify({ version: 4, services: {} }));
      writeFileSync(
        join(app, "webda.module.json"),
        JSON.stringify({ moddas: {}, beans: {}, deployers: {}, models: {}, schemas: {} })
      );
      process.env.WEBDA_APP_PATH = app;
      process.argv = [
        process.execPath,
        fileURLToPath(new URL("./cli.ts", import.meta.url)),
        "unknown",
        "--console-patch=false"
      ];
      vi.resetModules();
      await assert.rejects(import("./cli.js"), /CLI test exit/);
      assert.ok(exit.mock.calls.length > 0);
      assert.ok(error.mock.calls.flat().join(" ").includes("Run 'webda --help' for details."));
    } finally {
      exit.mockRestore();
      error.mockRestore();
      process.argv = originalArgv;
      if (originalPath === undefined) delete process.env.WEBDA_APP_PATH;
      else process.env.WEBDA_APP_PATH = originalPath;
      vi.resetModules();
      rmSync(app, { recursive: true, force: true });
    }
  }
}

/**
 * Write a file, creating its folders
 * @param file - the file path
 * @param content - the content, objects are written as JSON
 */
function write(file: string, content: any = "") {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

/**
 * A webda.module.json in the v4 format
 * @param moddas - the moddas of the module
 * @returns the module
 */
function webdaModule(moddas: Record<string, any>): any {
  return {
    $schema: "https://webda.io/schemas/webda.module.v4.json",
    moddas,
    beans: {},
    deployers: {},
    models: {},
    schemas: {}
  };
}

@suite
class CliPackagedApplicationTest {
  root: string;
  appPath: string;

  beforeEach() {
    this.root = realpathSync(mkdtempSync(join(tmpdir(), "webda-packaged-")));
    this.appPath = join(this.root, "app");
    mkdirSync(this.appPath);
  }

  afterEach() {
    rmSync(this.root, { recursive: true, force: true });
  }

  @test
  isPackaged() {
    assert.strictEqual(isPackagedApplication(this.appPath), false, "no configuration");
    write(join(this.appPath, "webda.config.json"), { version: 4, services: {} });
    assert.strictEqual(isPackagedApplication(this.appPath), false, "plain configuration");
    write(join(this.appPath, "webda.config.json"), { $packaged: { deployment: "Prod" }, version: 4, services: {} });
    assert.strictEqual(isPackagedApplication(this.appPath), true, "inline marker");
    write(join(this.appPath, "webda.config.json"), { version: 4, services: {} });
    write(join(this.appPath, ".webda/packaged.json"), { deployment: "Prod" });
    assert.strictEqual(isPackagedApplication(this.appPath), true, "marker file");
  }

  @test
  async shadowedInlineMarker() {
    // webda.config.jsonc takes precedence over the packaged webda.config.json
    write(join(this.appPath, "webda.config.json"), { $packaged: { deployment: "Prod" }, version: 4, services: {} });
    write(join(this.appPath, "webda.config.jsonc"), { version: 4, services: {} });
    let packaged: boolean;
    const logs = await captureLogs(() => (packaged = isPackagedApplication(this.appPath)));
    assert.strictEqual(packaged, false);
    assert.ok(
      logs.some(l => l.startsWith("WARN") && l.includes("webda.config.jsonc") && l.includes("$packaged")),
      logs.join("\n")
    );
  }

  @test
  async configOnlyOutputRuns() {
    // An application with a pnpm style dependency, both providing a modda
    const store = join(this.root, "node_modules/.pnpm/b@1.0.0/node_modules/b");
    write(join(store, "package.json"), { name: "b", version: "1.0.0", type: "module" });
    write(join(store, "webda.module.json"), webdaModule({ "B/Service": { Import: "lib/b:Service" } }));
    write(join(store, "lib/b.js"), "export class Service {}");
    write(join(this.appPath, "package.json"), {
      name: "app",
      version: "1.0.0",
      type: "module",
      dependencies: { b: "1" }
    });
    write(join(this.appPath, "webda.config.jsonc"), { version: 4, parameters: { apiUrl: "http://local" } });
    write(join(this.appPath, "deployments/Prod.json"), { parameters: { apiUrl: "https://prod" } });
    write(join(this.appPath, "webda.module.json"), webdaModule({ "App/Local": { Import: "lib/app:Local" } }));
    write(join(this.appPath, "lib/app.js"), "export class Local {}");
    mkdirSync(join(this.appPath, "node_modules"));
    symlinkSync(store, join(this.appPath, "node_modules/b"));
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.email=test@webda.io",
          "-c",
          "user.name=test",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "tag.gpgSign=false",
          ...args
        ],
        {
          cwd: this.root,
          stdio: "pipe"
        }
      );
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "init");

    // webda -d Prod package --config-only
    const configuration = await runWithInstanceStorage({}, async () => {
      const source = new UnpackedApplication(this.appPath);
      source.setCurrentDeployment("Prod");
      await source.load();
      return getDeployedConfiguration(source, { marker: true });
    });

    // Written as the webda.config.json of a copy keeping the build layout
    const copy = join(this.root, "copy");
    write(join(copy, "package.json"), { name: "app", version: "1.0.0", type: "module" });
    write(join(copy, "webda.config.json"), JSON.stringify(configuration, undefined, 2));
    symlinkSync(join(this.appPath, "lib"), join(copy, "lib"));
    symlinkSync(join(this.appPath, "node_modules"), join(copy, "node_modules"));
    assert.strictEqual(isPackagedApplication(copy), true);

    let app: Application;
    const logs = await captureLogs(() => (app = loadApplication(copy)));
    assert.ok(!(app instanceof UnpackedApplication), "loaded as packaged");
    assert.ok(
      logs.some(l => l.startsWith("INFO") && l.includes("$packaged")),
      "the inline marker is logged"
    );
    await runWithInstanceStorage({}, () => app.load());
    assert.strictEqual(app.getCurrentDeployment(), "Prod");
    assert.strictEqual(app.getConfiguration().parameters.apiUrl, "https://prod");
    // The git information baked at build time
    assert.ok(configuration.$packaged.git.commit);
    assert.deepStrictEqual(app.getGitInformation(), configuration.$packaged.git);
    // Every import resolves from the copy
    const modules: any = app.getModules();
    for (const section of ["moddas", "beans", "deployers", "models"]) {
      for (const [name, definition] of Object.entries<any>(modules[section] ?? {})) {
        assert.ok(existsSync(join(copy, definition.Import.split(":")[0] + ".js")), `${name}: ${definition.Import}`);
      }
    }
    assert.ok(app.getModda("App/Local"));
    assert.ok(app.getModda("B/Service"));

    // loadOperations when .webda/operations.json exists
    write(join(this.appPath, ".webda/operations.json"), { operations: {}, schemas: {} });
    assert.deepStrictEqual(loadOperations(this.appPath), { operations: {}, schemas: {} });

    // loadApplication when .webda/packaged.json exists
    write(join(this.appPath, ".webda/packaged.json"), { deployment: "Prod" });
    assert.ok(!(loadApplication(this.appPath) instanceof UnpackedApplication));

    // hasInlineMarker catch block when file contains "$packaged" but is invalid JSON
    const badPkg = join(this.root, "bad-pkg");
    write(join(badPkg, "webda.config.json"), "{ invalid json with $packaged ");
    assert.strictEqual(isPackagedApplication(badPkg), false);

    // isSubclassType with empty type
    const { isSubclassType } = await import("./cli.js");
    assert.strictEqual(isSubclassType(app, "", "App/Local"), false);
  }

  @test
  async additionalCliCoverage() {
    // schemaToOptions array type, boolean prop, and extractInput --file
    const inputFile = join(this.root, "input.json");
    write(inputFile, { tags: ["a", "b"] });
    const calls: OperationCall[] = [];
    const ops = makeOps(
      { "Item.Create": { id: "Item.Create", input: "itemInput", output: "void" } },
      {
        itemInput: {
          type: "object",
          properties: {
            tags: { type: "array" },
            boolProp: true as any
          }
        }
      }
    );
    const cli = buildCli(
      ops,
      async call => {
        calls.push(call);
      },
      ["item", "create", "--file", inputFile]
    );
    await cli.parseAsync();
    assert.deepStrictEqual(calls[0].input, { tags: ["a", "b"] });

    // addServiceCommandsToCli when group also has a leaf command with the same name
    const yargsMod = (await import("yargs")).default;
    const executedCmds: string[] = [];
    const groupCli = addServiceCommandsToCli(
      yargsMod(["cfg", "cfg"]),
      {
        cfg: {
          description: "Base cfg",
          services: [{ name: "S", type: "T", method: "m" }],
          args: { flag: { type: "boolean" } },
          requires: [],
          phases: ["initialized"]
        },
        "cfg sub": {
          description: "Sub cfg",
          services: [{ name: "S", type: "T", method: "sub" }],
          args: {},
          requires: [],
          phases: ["initialized"]
        }
      },
      async name => {
        executedCmds.push(name);
      }
    );
    await groupCli.parseAsync();
    assert.deepStrictEqual(executedCmds, ["cfg"]);
  }

  @test
  async runCliServiceCommandsAndBeanOperations() {
    const app = join(this.root, "cli-exec-app");
    mkdirSync(app, { recursive: true });
    write(join(app, "package.json"), { name: "mini", version: "1.0.0", type: "module" });
    write(join(app, "webda.config.json"), { version: 4, services: {} });
    write(join(app, "deployments/Dev.json"), { parameters: { env: "dev" }, units: {}, resources: {} });
    write(
      join(app, "bean.js"),
      `export class CustomCfg { load(p) { Object.assign(this, p); return this; } }
export class MyBean {
  static async staticCmd() { return 0; }
  async runCmd() { return 0; }
  async doOp(count, active, label) { return { count, active, label }; }
  async strOp() { return "string-output"; }
}
`
    );
    write(join(app, "webda.module.json"), {
      $schema: "https://webda.io/schemas/webda.module.v4.json",
      moddas: {
        "Mini/Svc": {
          Import: "bean.js:MyBean",
          commands: {
            appcmd: { method: "staticCmd", description: "App phase cmd", phase: "application" },
            initcmd: { method: "runCmd", description: "Init phase cmd", phase: "initialized" }
          }
        }
      },
      beans: {
        "Mini/MyBean": {
          Import: "bean.js:MyBean",
          Configuration: "bean.js:CustomCfg"
        }
      },
      deployers: {},
      models: {},
      schemas: {}
    });
    write(join(app, ".webda/operations.json"), {
      operations: {
        "MyBean.DoOp": { id: "MyBean.DoOp", input: "opInput", output: "void" },
        "MyBean.StrOp": { id: "MyBean.StrOp", input: "void", output: "void" },
        "MyBean.MissingMethod": { id: "MyBean.MissingMethod", input: "void", output: "void" },
        "UnknownSvc.Nope": { id: "UnknownSvc.Nope", input: "void", output: "void" }
      },
      schemas: {
        opInput: {
          type: "object",
          properties: {
            skipBool: true as any,
            count: { type: "number", description: "Count" },
            active: { type: "boolean" },
            label: { type: "string" }
          }
        }
      }
    });

    const origLog = console.log;
    const origInfo = console.info;
    const origWarn = console.warn;
    const origError = console.error;
    const origDebug = console.debug;
    const origTrace = console.trace;
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as any);
    const init = vi.spyOn(Core.prototype, "init").mockImplementation(initWithFixtureOperations);
    const stop = vi.spyOn(Core.prototype, "stop").mockResolvedValue(undefined);
    const beanInstance = {
      runCmd: async () => 0,
      doOp: async (count: any, active: any, label: any) => ({ count, active, label }),
      strOp: async () => "string-output"
    };
    const services = vi
      .spyOn(Core.prototype, "getServices")
      .mockReturnValue({ "Mini/MyBean": beanInstance, Svc: beanInstance } as any);
    try {
      // 1. Service command in application phase (with -d Dev and default console-patch=true)
      await runCli({ appPath: app, argv: ["-d", "Dev", "appcmd"] });
      await new Promise<void>(resolve => setImmediate(resolve));

      // 2. Service command in initialized phase
      await runCli({ appPath: app, argv: ["initcmd", "--console-patch=false"] });
      await new Promise<void>(resolve => setImmediate(resolve));

      // 3. Operation command with non-TTY missing input (and bean injection via ensureServiceInConfig)
      const prevIsTTY = process.stdin.isTTY;
      try {
        (process.stdin as any).isTTY = false;
        await runCli({ appPath: app, argv: ["mybean", "doop", "--console-patch=false", "--count", "5"] });
        await new Promise<void>(resolve => setImmediate(resolve));
      } finally {
        (process.stdin as any).isTTY = prevIsTTY;
      }

      // 5. Operation returning a string
      await runCli({ appPath: app, argv: ["mybean", "strop", "--console-patch=false"] });
      await new Promise<void>(resolve => setImmediate(resolve));

      // 6. Operation with missing method -> process.exit(1)
      const exitThrow = vi.spyOn(process, "exit").mockImplementation((code => {
        throw new Error(`EXIT_${code}`);
      }) as any);
      await assert.rejects(
        runCli({ appPath: app, argv: ["mybean", "missingmethod", "--console-patch=false"] }),
        /EXIT_1/
      );

      // 7. Operation with unknown service -> process.exit(1)
      await assert.rejects(runCli({ appPath: app, argv: ["unknownsvc", "nope", "--console-patch=false"] }), /EXIT_1/);
      exitThrow.mockRestore();
    } finally {
      console.log = origLog;
      console.info = origInfo;
      console.warn = origWarn;
      console.error = origError;
      console.debug = origDebug;
      console.trace = origTrace;
      services.mockRestore();
      stop.mockRestore();
      init.mockRestore();
      exit.mockRestore();
    }
  }
}

@suite
class CliOperationEdgeCasesTest {
  @test
  async buildCliOptionsCarryEnumAndDefault() {
    const ops = makeOps(
      {
        "Task.Create": { id: "Task.Create", input: "Task.Create.input" },
        "Task.Tag": { id: "Task.Tag", input: "Task.Tag.input" }
      },
      {
        "Task.Create.input": {
          type: "object",
          properties: {
            status: { type: "string", enum: ["open", "closed"], default: "open" },
            title: { type: "string" }
          }
        },
        // Not an object schema: no per-property option, --json only
        "Task.Tag.input": { type: "string" }
      }
    );
    const calls: OperationCall[] = [];
    const cli = buildCli(ops, async call => {
      calls.push(call);
    }).exitProcess(false);

    // The default of the schema is applied
    await cli.parseAsync(["task", "create", "--title", "Test"]);
    assert.deepStrictEqual(calls[0].input, { status: "open", title: "Test" });
    await cli.parseAsync(["task", "tag", "--json", '"urgent"']);
    assert.strictEqual(calls[1].input, "urgent");
    // A value outside of the enum is refused by yargs
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await assert.rejects(async () => cli.parseAsync(["task", "create", "--status", "unknown"]), /Invalid values/);
    } finally {
      error.mockRestore();
    }
    assert.strictEqual(calls.length, 2);
  }

  @test
  async buildCliOperationWithoutGroupOrInputValues() {
    const ops = makeOps(
      {
        // No dot in the id: the operation is its own group
        Ping: { id: "Ping" },
        "Task.Create": { id: "Task.Create", input: "Task.Create.input" }
      },
      { "Task.Create.input": { type: "object", properties: { title: { type: "string" } } } }
    );
    const calls: OperationCall[] = [];
    const cli = buildCli(ops, async call => {
      calls.push(call);
    });
    await cli.parseAsync(["ping", "ping"]);
    assert.strictEqual(calls[0].id, "Ping");
    // None of the input properties given: no input rather than an empty one
    await cli.parseAsync(["task", "create"]);
    assert.strictEqual(calls[1].id, "Task.Create");
    assert.strictEqual(calls[1].input, undefined);
  }

  @test
  capabilitiesWithoutAnyProvider() {
    const app = deploymentApp(undefined);
    resolveCapabilities(app, []);
    assert.deepStrictEqual(app.config.services, {});
    // The modules declare no capability at all
    resolveCapabilities(app, ["router"]);
    assert.deepStrictEqual(app.config.services, {});
    // A declared capability is injected once
    const modules = { ...app.getModules(), capabilities: { router: "Webda/HttpServer" } };
    app.getModules = () => modules;
    resolveCapabilities(app, ["router"]);
    resolveCapabilities(app, ["router"]);
    assert.deepStrictEqual(app.config.services, { HttpServer: { type: "Webda/HttpServer" } });
  }

  @test
  async runCliOperationServicesAndInputs() {
    const app = realpathSync(mkdtempSync(join(tmpdir(), "webda-cli-ops-")));
    const called: any[][] = [];
    const service = {
      hello: (...args: any[]) => {
        called.push(["hello", ...args]);
      },
      get: (...args: any[]) => {
        called.push(["get", ...args]);
      },
      free: (...args: any[]) => {
        called.push(["free", ...args]);
      }
    };
    let application: Application;
    const init = vi.spyOn(Core.prototype, "init").mockImplementation(async function init(this: Core) {
      application = (this as any).application;
      registerFixtureOperations(this);
      return this as any;
    });
    const stop = vi.spyOn(Core.prototype, "stop").mockResolvedValue(undefined);
    const services = vi.spyOn(Core.prototype, "getServices").mockReturnValue({ Runner: service } as any);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as any);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      write(join(app, "package.json"), { name: "mini", version: "1.0.0", type: "module" });
      write(join(app, "webda.config.json"), { version: 4, services: { Runner: { type: "Mini/Runner" } } });
      write(join(app, "runner.js"), "export class Runner {}\nexport class Plain {}\nexport class Conf {}\n");
      write(join(app, "webda.module.json"), {
        $schema: "https://webda.io/schemas/webda.module.v4.json",
        moddas: {
          "Mini/Runner": { Import: "runner.js:Runner" },
          "Mini/Listed": { Import: "runner.js:Runner" }
        },
        beans: {},
        deployers: {},
        models: {},
        schemas: {}
      });
      write(join(app, ".webda/operations.json"), {
        operations: {
          "Runner.Hello": { id: "Runner.Hello", input: "message", output: "void" },
          "Runner.Get": { id: "Runner.Get", input: "uuidRequest", output: "void" },
          "Runner.Free": { id: "Runner.Free", input: "free", output: "void" },
          "Listed.Hello": { id: "Listed.Hello", input: "void", output: "void" }
        },
        schemas: {
          message: { type: "object", properties: { value: { type: "string" } } },
          free: { type: "object" }
        }
      });
      const run = async (...argv: string[]) => {
        await runCli({ appPath: app, argv: [...argv, "--console-patch=false"] });
        await new Promise<void>(resolve => setImmediate(resolve));
      };
      // Service already configured, no input given: the method is called without argument
      await run("runner", "hello");
      assert.deepStrictEqual(called.pop(), ["hello"]);
      assert.deepStrictEqual(application.getConfiguration().services.Runner, { type: "Mini/Runner" });
      // Positional uuid of a well-known request, a string even when it looks like a number
      await run("runner", "get", "abc-123");
      assert.deepStrictEqual(called.pop(), ["get", "abc-123"]);
      await run("runner", "get", "1e5");
      assert.deepStrictEqual(called.pop(), ["get", "1e5"]);
      // Free-form object input: nothing to prompt for
      await run("runner", "free", "--json", '{"a":1,"b":"two"}');
      assert.deepStrictEqual(called.pop(), ["free", 1, "two"]);
      // Modda not configured yet: added to the configuration, its type is already loaded
      services.mockReturnValue({ Listed: service } as any);
      await run("listed", "hello");
      assert.deepStrictEqual(called.pop(), ["hello"]);
      assert.deepStrictEqual(application.getConfiguration().services.Listed, { type: "Mini/Listed" });
      assert.deepStrictEqual(
        exit.mock.calls.map(call => call[0]),
        [0, 0, 0, 0, 0]
      );
    } finally {
      error.mockRestore();
      exit.mockRestore();
      services.mockRestore();
      stop.mockRestore();
      init.mockRestore();
      rmSync(app, { recursive: true, force: true });
    }
  }

  @test
  async runCliMergesServiceCommandsWithTheOperationsOfTheService() {
    const app = realpathSync(mkdtempSync(join(tmpdir(), "webda-cli-merge-")));
    const called: string[] = [];
    const service = Object.fromEntries(
      ["work", "hello", "status", "send", "deliver"].map(method => [
        method,
        async () => {
          called.push(method);
          return 0;
        }
      ])
    );
    const init = vi.spyOn(Core.prototype, "init").mockImplementation(initWithFixtureOperations);
    const stop = vi.spyOn(Core.prototype, "stop").mockResolvedValue(undefined);
    const services = vi
      .spyOn(Core.prototype, "getServices")
      .mockReturnValue({ Notifier: service, Mailer: service, "Mini/Notifier": service, "Mini/Mailer": service } as any);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as any);
    try {
      write(join(app, "package.json"), { name: "mini", version: "1.0.0", type: "module" });
      write(join(app, "webda.config.json"), {
        version: 4,
        services: { Notifier: { type: "Mini/Notifier" }, Mailer: { type: "Mini/Mailer" } }
      });
      write(join(app, "notifier.js"), "export class Notifier {}\n");
      write(join(app, "webda.module.json"), {
        ...webdaModule({
          "Mini/Notifier": {
            Import: "notifier.js:Notifier",
            commands: {
              "notifier work": { method: "work", description: "Work", phase: "initialized" },
              "notifier hello": { method: "hello", description: "Hello", phase: "initialized" }
            }
          },
          "Mini/Mailer": {
            Import: "notifier.js:Notifier",
            commands: { mailer: { method: "deliver", description: "Deliver", phase: "initialized" } }
          }
        })
      });
      write(join(app, ".webda/operations.json"), {
        operations: Object.fromEntries(
          ["Notifier.Status", "Notifier.Hello", "Mailer.Send"].map(id => [id, { id, input: "void", output: "void" }])
        ),
        schemas: {}
      });
      const run = async (...argv: string[]) => {
        await runCli({ appPath: app, argv: [...argv, "--console-patch=false"] });
        await new Promise<void>(resolve => setImmediate(resolve));
      };
      // The command is not hidden by the operations of the service of the same name
      await run("notifier", "work");
      // The operations stay reachable in the same group
      await run("notifier", "status");
      // A command and an operation of the same name: the command wins
      await run("notifier", "hello");
      // A command without subcommands and the operations of its service: the command is `mailer mailer`
      await run("mailer", "mailer");
      await run("mailer", "send");
      assert.deepStrictEqual(called, ["work", "status", "hello", "deliver", "send"]);
    } finally {
      exit.mockRestore();
      services.mockRestore();
      stop.mockRestore();
      init.mockRestore();
      rmSync(app, { recursive: true, force: true });
    }
  }

  @test
  async runCliRegistersBeansOfTheOperation() {
    const app = realpathSync(mkdtempSync(join(tmpdir(), "webda-cli-beans-")));
    const service = { hello: () => {} };
    let application: Application;
    const init = vi.spyOn(Core.prototype, "init").mockImplementation(async function init(this: Core) {
      application = (this as any).application;
      registerFixtureOperations(this);
      return this as any;
    });
    const stop = vi.spyOn(Core.prototype, "stop").mockResolvedValue(undefined);
    const services = vi
      .spyOn(Core.prototype, "getServices")
      .mockReturnValue({ Ghost: service, Plain: service, Conf: service } as any);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as any);
    try {
      write(join(app, "package.json"), { name: "mini", version: "1.0.0", type: "module" });
      write(join(app, "webda.config.json"), { version: 4, services: {} });
      write(join(app, "runner.js"), "export class Plain {}\nexport class Conf {}\n");
      write(join(app, "webda.module.json"), {
        ...webdaModule({}),
        beans: {
          // Export missing from the file, referenced without its extension
          "Mini/Ghost": { Import: "runner:Missing" },
          "Mini/Plain": { Import: "runner.js:Plain" },
          // Configuration class missing from the file: the default parameters are used
          "Mini/Conf": { Import: "runner.js:Conf", Configuration: "runner.js:Missing" }
        }
      });
      write(join(app, ".webda/operations.json"), {
        operations: Object.fromEntries(
          ["Ghost.Hello", "Plain.Hello", "Conf.Hello"].map(id => [id, { id, input: "void", output: "void" }])
        ),
        schemas: {}
      });
      for (const bean of ["Ghost", "Plain", "Conf"]) {
        await runCli({ appPath: app, argv: [bean.toLowerCase(), "hello", "--console-patch=false"] });
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.deepStrictEqual(application.getConfiguration().services[bean], { type: `Mini/${bean}` });
        const modda: any = application.getModdas()[`Mini/${bean}`];
        if (bean === "Ghost") {
          assert.strictEqual(modda, undefined);
        } else {
          assert.strictEqual(modda.name, bean);
          assert.strictEqual(typeof modda.createConfiguration, "function");
          assert.strictEqual(modda.createConfiguration({}).constructor.name, "ServiceParameters");
        }
      }
      assert.deepStrictEqual(
        exit.mock.calls.map(call => call[0]),
        [0, 0, 0]
      );
    } finally {
      exit.mockRestore();
      services.mockRestore();
      stop.mockRestore();
      init.mockRestore();
      rmSync(app, { recursive: true, force: true });
    }
  }

  @test
  async runCliWithoutCommand() {
    const app = realpathSync(mkdtempSync(join(tmpdir(), "webda-cli-none-")));
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as any);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      write(join(app, "package.json"), { name: "mini", version: "1.0.0", type: "module" });
      write(join(app, "webda.config.json"), { version: 4, services: {} });
      write(join(app, "webda.module.json"), webdaModule({}));
      await runCli({ appPath: app, argv: ["--console-patch=false"] });
      const output = error.mock.calls.flat().join("\n");
      // yargs asks for a command, it is not reported as an unknown one
      assert.ok(output.includes("Specify a command"), output);
      assert.ok(!output.includes("Unknown command"), output);
      assert.ok(exit.mock.calls.length > 0);
      assert.ok(exit.mock.calls.every(call => call[0] === 1));
    } finally {
      error.mockRestore();
      exit.mockRestore();
      rmSync(app, { recursive: true, force: true });
    }
  }

  @test
  async runCliExecutesRegisteredOperation() {
    const { registerOperation } = await import("../core/operations.js");
    const app = realpathSync(mkdtempSync(join(tmpdir(), "webda-cli-reg-op-")));
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as any);
    const opId = "CliRegTest.Ping";
    const init = vi.spyOn(Core.prototype, "init").mockImplementation(async function initWithOp(this: Core) {
      registerOperation(opId, {
        method: "ping",
        service: "CliRegTest",
        permission: "public",
        handler: async (ctx: any) => {
          ctx.write({ pong: true });
        }
      } as any);
      return this;
    });
    const stop = vi.spyOn(Core.prototype, "stop").mockResolvedValue(undefined as any);
    const services = vi.spyOn(Core.prototype, "getServices").mockReturnValue({});
    const getService = vi
      .spyOn(Core.prototype, "getService")
      .mockReturnValue({ ping: async (ctx: any) => ctx.write({ pong: true }) } as any);
    try {
      write(join(app, "package.json"), { name: "mini", version: "1.0.0", type: "module" });
      write(join(app, "webda.config.json"), { version: 4, services: {} });
      write(join(app, "webda.module.json"), webdaModule({}));
      mkdirSync(join(app, ".webda"));
      write(join(app, ".webda", "operations.json"), {
        operations: { [opId]: { id: opId, input: "void", output: "void" } },
        schemas: {}
      });
      await runCli({ appPath: app, argv: ["cliregtest", "ping", "--console-patch=false"] });
      await runCli({ appPath: app, argv: ["cliregtest", "ping", "--dry-run", "--console-patch=false"] });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepStrictEqual(
        exit.mock.calls.map(c => c[0]),
        [0, 0]
      );
    } finally {
      getService.mockRestore();
      services.mockRestore();
      stop.mockRestore();
      init.mockRestore();
      exit.mockRestore();
      rmSync(app, { recursive: true, force: true });
    }
  }
}

/**
 * Every option of the CLI an operation property can be named like
 */
const RESERVED = [
  "help",
  "version",
  "deployment",
  "d",
  "logStream",
  "consolePatch",
  "tty",
  "dryRun",
  "watch",
  "w",
  "service",
  "devMode",
  "json",
  "file",
  "f"
];

@suite
class CliOperationParametersTest {
  /** Folder of the application */
  app: string;

  /**
   * Create an application with a persisted model, its operations being the ones the DomainService registers
   */
  beforeEach() {
    this.app = realpathSync(mkdtempSync(join(tmpdir(), "webda-cli-params-")));
    const properties = { uuid: { type: "string" }, title: { type: "string" }, priority: { type: "number" } };
    const model = { type: "object", properties, required: ["title"] };
    const archive = {
      type: "object",
      properties: { reason: { type: "string" }, days: { type: "number" }, silent: { type: "boolean" } },
      required: ["reason"],
      "x-webda-arguments": ["reason", "days", "silent"]
    };
    const request = {
      ...archive,
      properties: { uuid: { type: "string" }, ...archive.properties },
      required: ["uuid", "reason"],
      "x-webda-arguments": ["uuid", ...archive["x-webda-arguments"]]
    };
    const clash = {
      type: "object",
      properties: {
        ...Object.fromEntries(RESERVED.map(name => [name, { type: "string" }])),
        level: { type: "string", default: "low" }
      },
      "x-webda-arguments": [...RESERVED, "level"]
    };
    write(join(this.app, "package.json"), {
      name: "mini",
      version: "1.0.0",
      type: "module",
      dependencies: { "@webda/core": "*" },
      webda: { namespace: "Mini" }
    });
    write(join(this.app, "webda.config.json"), {
      version: 4,
      services: {
        Tasks: {
          type: "Webda/MemoryStore",
          models: ["Mini/Task"],
          persistence: { path: join(this.app, "tasks.db"), compressionLevel: 0 }
        },
        DomainService: { type: "Webda/DomainService" }
      }
    });
    write(
      join(this.app, "task.js"),
      `import { UuidModel } from "@webda/models";
export class Task extends UuidModel {
  static getPermissionQuery() { return { query: "priority > 0", partial: false }; }
  async canAct() { return true; }
  async archive(...args) { return { title: this.title, args }; }
  async clash(...args) { return { args }; }
}
`
    );
    const packages = join(this.app, "node_modules/@webda");
    mkdirSync(packages, { recursive: true });
    for (const name of ["core", "models"]) {
      symlinkSync(fileURLToPath(new URL(`../../../${name}`, import.meta.url)), join(packages, name));
    }
    write(join(this.app, "webda.module.json"), {
      ...webdaModule({}),
      models: {
        "Mini/Task": {
          Identifier: "Mini/Task",
          Import: "task.js:Task",
          Plural: "Tasks",
          PrimaryKey: ["uuid"],
          Ancestors: ["Webda/UuidModel"],
          Subclasses: [],
          Relations: {},
          Reflection: {},
          Events: [],
          Actions: { archive: {}, clash: {} },
          ActionsAccess: true,
          Schemas: { Input: model, Output: model, Stored: model }
        }
      },
      schemas: { "Mini/Task.archive.input": archive, "Mini/Task.clash.input": clash }
    });
    write(join(this.app, ".webda/operations.json"), {
      operations: Object.fromEntries(
        [
          ["Task.Create", "Mini/Task?"],
          ["Task.Get", "uuidRequest"],
          ["Tasks.Query", "searchRequest"],
          ["Task.Archive", "Mini/Task.archive.request"],
          ["Task.Clash", "Mini/Task.clash.request"]
        ].map(([id, input]) => [id, { id, input, output: "void" }])
      ),
      schemas: {
        "Mini/Task?": { ...model, required: [] },
        "Mini/Task.archive.request": request,
        "Mini/Task.clash.request": {
          ...clash,
          properties: { uuid: { type: "string" }, ...clash.properties },
          "x-webda-arguments": ["uuid", ...clash["x-webda-arguments"]]
        }
      }
    });
  }

  /**
   * Remove the application
   */
  afterEach() {
    rmSync(this.app, { recursive: true, force: true });
  }

  /**
   * Run the compiled CLI in its own process: the objects are read back from the store file
   * @param argv - the arguments
   * @returns the exit code, the JSON written on the standard output and the error output
   */
  run(...argv: string[]): { status: number; output: any; stderr: string } {
    const cli = fileURLToPath(new URL("../../lib/bin/cli.js", import.meta.url));
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...argv], {
      cwd: this.app,
      env: { ...process.env, WEBDA_APP_PATH: this.app },
      encoding: "utf-8",
      timeout: 60000
    });
    return {
      status,
      output: stdout.startsWith("{") ? JSON.parse(stdout) : stdout,
      stderr: stripVTControlCharacters(stderr)
    };
  }

  /**
   * The body, the uuid, the query and the action parameters reach the operations
   */
  @test({ timeout: 60000 })
  parametersReachTheOperations() {
    write(join(this.app, "second.json"), { title: "second", priority: 2 });
    const uuids: string[] = [];
    for (const [title, ...body] of [
      ["first", "--json", '{"title":"first","priority":1}'],
      ["second", "--file", join(this.app, "second.json")],
      ["third", "--title", "third", "--priority", "3"]
    ]) {
      const { status, output, stderr } = this.run("task", "create", ...body);
      assert.strictEqual(status, 0, stderr);
      assert.strictEqual(output.title, title);
      uuids.push(output.uuid);
    }
    const [first, second, third] = uuids;

    const get = this.run("task", "get", second);
    assert.strictEqual(get.status, 0, get.stderr);
    assert.deepStrictEqual([get.output.uuid, get.output.title, get.output.priority], [second, "second", 2]);
    const missing = this.run("task", "get", "unknown");
    assert.strictEqual(missing.status, 1);
    assert.match(missing.stderr, /not found/);

    const titles = ({ output }: { output: any }) => output.results.map((task: any) => task.title);
    assert.deepStrictEqual(titles(this.run("tasks", "query")).sort(), ["first", "second", "third"]);
    const query = this.run("tasks", "query", "--query", "priority > 1 ORDER BY priority DESC LIMIT 1", "--count");
    assert.deepStrictEqual(titles(query), ["third"], query.stderr);
    assert.strictEqual(query.output.total?.value, 2);
    assert.strictEqual(this.run("tasks", "query", "-q", "priority > 1").output.total, undefined);

    const action = this.run("task", "archive", first, "--reason", "done", "--days", "3", "--silent");
    assert.deepStrictEqual(action.output, { title: "first", args: ["done", 3, true] }, action.stderr);
    const json = this.run("task", "archive", third, "--json", '{"reason":"old"}');
    assert.deepStrictEqual(json.output.title, "third", json.stderr);
    assert.strictEqual(json.output.args[0], "old");
    // The body cannot name another object
    const conflict = this.run("task", "archive", third, "--json", JSON.stringify({ uuid: first, reason: "old" }));
    assert.strictEqual(conflict.status, 1);
    assert.match(conflict.stderr, /uuid conflicts/);
    const invalid = this.run("task", "archive", third);
    assert.strictEqual(invalid.status, 1);
    assert.match(invalid.stderr, /required property 'reason'/);
  }

  /**
   * An argument which would be ignored is an error: nothing runs
   */
  @test({ timeout: 60000 })
  ignoredArgumentsAreRefused() {
    const { uuid } = this.run("task", "create", "--title", "first").output;
    write(join(this.app, "input.json"), { reason: "f" });
    const json = ["--json", '{"reason":"j"}'];
    for (const [args, message] of [
      [[...json, "--reason", "other"], "Option '--json' holds the whole input: it cannot be used with '--reason'"],
      [[...json, "--no-silent"], "Option '--json' holds the whole input: it cannot be used with '--silent'"],
      [["--file", "nofile", ...json], "Option '--json' holds the whole input: it cannot be used with '--file'"],
      [
        ["-f", "input.json", "--days", "3", "--reason", "x"],
        "Option '--file' holds the whole input: it cannot be used with '--reason', '--days'"
      ],
      [["--reason", "x", "--uuid", "other"], "Unknown option '--uuid' for command 'webda task archive'"],
      [["--reason", "x", "--uuid=other"], "Unknown option '--uuid' for command 'webda task archive'"],
      [["--reason", "-x"], "Option '--reason' requires a value: one starting with '-' is written '--reason=-x'"],
      [["--reason"], "Option '--reason' requires a value: one starting with '-' is written '--reason=-<value>'"],
      [["-f"], "Option '-f' requires a value: one starting with '-' is written '-f=-<value>'"]
    ] as [string[], string][]) {
      const { status, output, stderr } = this.run("task", "archive", uuid, ...args);
      assert.deepStrictEqual([status, output], [1, ""], stderr);
      assert.ok(stderr.includes("webda task archive <uuid>"), stderr);
      assert.ok(stderr.trimEnd().endsWith(`\n\n${message}`), stderr);
    }
    const get = this.run("task", "get", uuid, "--uuid", "other");
    assert.deepStrictEqual([get.status, get.output], [1, ""]);
    assert.match(get.stderr, /Unknown option '--uuid' for command 'webda task get'\n$/);
    // An empty input is not the absence of input
    assert.strictEqual(this.run("task", "archive", uuid, "--json=").status, 1);

    const dash = this.run("task", "archive", uuid, "--reason=-x", "--days", "-3");
    assert.deepStrictEqual(dash.output.args.slice(0, 2), ["-x", -3], dash.stderr);
    assert.strictEqual(this.run("task", "archive", uuid, "--reason", "").output.args[0], "");
    const file = this.run("task", "archive", uuid, "--file", join(this.app, "input.json"));
    assert.strictEqual(file.output.args[0], "f", file.stderr);
  }

  /**
   * After `--`, the uuid can start with a dash
   */
  @test({ timeout: 60000 })
  uuidStartingWithADash() {
    const { uuid } = this.run("task", "create", "--title", "first").output;
    const store = readFileSync(join(this.app, "tasks.db"), "utf-8");
    for (const id of ["-abc", "--uuid", "-f", "-draft"]) {
      writeFileSync(join(this.app, "tasks.db"), store.replaceAll(uuid, id));
      const get = this.run("task", "get", "--", id);
      assert.strictEqual(get.output.uuid, id, get.stderr);
      const action = this.run("task", "archive", "--reason", "old", "--", id);
      assert.deepStrictEqual([action.output.title, action.output.args?.[0]], ["first", "old"], action.stderr);
    }
    for (const [argv, message] of [
      [["get", "-abc"], "after -- when it starts with a dash"],
      [["get", "--", "-abc", "-x"], "Only the positional arguments of the command can follow '--': -abc -x"],
      [["get", "id", "--", "-abc"], "Unknown argument '-abc' for command 'webda task get'"],
      [["create", "--title", "x", "--", "-abc"], "Only the positional arguments of the command can follow '--': -abc"]
    ] as [string[], string][]) {
      const { status, output, stderr } = this.run("task", ...argv);
      assert.deepStrictEqual([status, output], [1, ""], stderr);
      assert.ok(stderr.includes(message), stderr);
    }
  }

  /**
   * A property named like an option of the CLI is not an option: it is sent with the whole input
   */
  @test({ timeout: 60000 })
  reservedNamesAreNotOptions() {
    write(join(this.app, "deployments/Production.json"), { parameters: {}, units: [], resources: {} });
    const { uuid } = this.run("task", "create", "--title", "first").output;
    const input = Object.fromEntries(RESERVED.map(name => [name, `${name} value`]));
    // The default of the schema is not an option given with --json
    const json = this.run("task", "clash", uuid, "--json", JSON.stringify(input));
    assert.deepStrictEqual(json.output.args?.slice(0, RESERVED.length), Object.values(input), json.stderr);
    write(join(this.app, "input.json"), input);
    const file = this.run("task", "clash", uuid, "-f", join(this.app, "input.json"));
    assert.deepStrictEqual(file.output.args?.slice(0, RESERVED.length), Object.values(input), file.stderr);

    // The options keep their meaning, and are not sent
    const options = this.run("task", "clash", uuid, "--deployment", "Production", "--no-tty", "--devMode");
    assert.deepStrictEqual(options.output.args, [...RESERVED.map(() => null), "low"], options.stderr);
    const help = this.run("task", "clash", "--help");
    assert.strictEqual(help.status, 0);
    assert.match(help.stderr, /webda task clash <uuid>/);
    assert.match(help.stderr, /--level .*\[default: "low"\]/);
    assert.doesNotMatch(help.stderr, /--(version|service|watch|f|w)\b/);
    for (const name of RESERVED) {
      assert.ok(help.stderr.includes(`Property '${name}' of Task.Clash is not available as an option`), name);
    }
    const version = this.run("task", "clash", uuid, "--version", "2");
    assert.deepStrictEqual([version.status, version.output], [1, ""]);
    assert.match(version.stderr, /Unknown option '--version' for command 'webda task clash'/);
  }
}
