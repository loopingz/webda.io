import { registerFixtureOperations } from "../test/clifixture.js";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { spawnSync } from "node:child_process";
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
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { vi } from "vitest";
import yargs from "yargs";
import { Core } from "../core/core.js";
import type { Application } from "../application/application.js";
import { useWorkerOutput } from "@webda/workout";
import {
  extractDeploymentArgument,
  isCompletionRequest,
  isInteractive,
  REMOVED_COMMANDS,
  REMOVED_OPTIONS,
  resolveLogStream,
  shouldPatchConsole,
  strictArguments,
  unknownCommandMessage
} from "./cli-arguments.js";
import { buildCli, createCommandLine, runCli } from "./cli.js";

@suite
class CliEarlyOptionsTest {
  /**
   * Every form of the option selects the deployment at any position
   */
  @test
  deploymentBeforeAndAfterTheCommand() {
    for (const option of [
      ["-d", "Production"],
      ["-dProduction"],
      ["-d=Production"],
      ["--d", "Production"],
      ["--deployment", "Production"],
      ["--deployment=Production"]
    ]) {
      const selected = "--deployment=Production";
      for (const [argv, normalized] of [
        [
          [...option, "config", "pki", "list", "-f", "x"],
          [selected, "config", "pki", "list", "-f", "x"]
        ],
        [
          ["config", ...option, "pki", "list", "-f", "x"],
          ["config", selected, "pki", "list", "-f", "x"]
        ],
        [
          ["config", "pki", "list", "-f", "x", ...option],
          ["config", "pki", "list", "-f", "x", selected]
        ]
      ]) {
        assert.deepStrictEqual(
          extractDeploymentArgument(argv),
          { deployment: "Production", argv: normalized },
          argv.join(" ")
        );
      }
    }
    assert.deepStrictEqual(extractDeploymentArgument(["serve"]), { deployment: undefined, argv: ["serve"] });
  }

  /**
   * A deployment or an option value can have the name of a command
   */
  @test
  deploymentNamedLikeACommand() {
    assert.deepStrictEqual(extractDeploymentArgument(["-d", "serve", "serve"]), {
      deployment: "serve",
      argv: ["--deployment=serve", "serve"]
    });
    assert.deepStrictEqual(extractDeploymentArgument(["--service", "serve", "debug", "-d", "x"]), {
      deployment: "x",
      argv: ["--service", "serve", "debug", "--deployment=x"]
    });
  }

  /**
   * Nothing is read after `--`
   */
  @test
  deploymentStopsAtTheDoubleDash() {
    assert.deepStrictEqual(extractDeploymentArgument(["serve", "--", "-d", "x", "-wd"]), {
      deployment: undefined,
      argv: ["serve", "--", "-d", "x", "-wd"]
    });
    assert.throws(() => extractDeploymentArgument(["serve", "-d", "--", "x"]), /requires a deployment name/);
  }

  /**
   * Missing, conflicting and grouped values are errors
   */
  @test
  invalidDeployments() {
    for (const argv of [["-d"], ["serve", "-d", "--port"], ["-d", "", "serve"], ["--deployment="]]) {
      assert.throws(() => extractDeploymentArgument(argv), /requires a deployment name/, argv.join(" "));
    }
    assert.throws(
      () => extractDeploymentArgument(["-d", "Dev", "serve", "--deployment", "Production"]),
      /--deployment is given twice with different values: 'Dev' and 'Production'/
    );
    assert.strictEqual(extractDeploymentArgument(["-d", "Dev", "serve", "-d", "Dev"]).deployment, "Dev");
    assert.throws(() => extractDeploymentArgument(["serve", "-wd", "Dev"]), /cannot be grouped with others in '-wd'/);
    assert.throws(() => extractDeploymentArgument(["serve", "-wd=Dev"]), /cannot be grouped with others in '-wd=Dev'/);
    assert.throws(() => extractDeploymentArgument(["serve", "-wd", "Dev", "--"]), /cannot be grouped/);
  }

  /**
   * The logging options follow the rules of the deployment
   */
  @test
  loggingOptions() {
    for (const argv of [
      ["--log-stream", "stdout", "serve"],
      ["serve", "--log-stream=stdout"],
      ["serve", "--logStream", "stdout"]
    ]) {
      assert.strictEqual(resolveLogStream(argv, false), "stdout", argv.join(" "));
    }
    assert.strictEqual(resolveLogStream(["serve", "--", "--log-stream=stdout"], false), "stderr");
    assert.throws(
      () => resolveLogStream(["--log-stream=stdout", "serve", "--log-stream=stderr"], false),
      /--log-stream is given twice/
    );
    for (const option of [["--no-console-patch"], ["--console-patch=false"], ["--console-patch", "false"]]) {
      assert.strictEqual(shouldPatchConsole([...option, "serve"]), false);
      assert.strictEqual(shouldPatchConsole(["serve", ...option]), false);
    }
    assert.strictEqual(shouldPatchConsole(["--console-patch", "serve"]), true);
    assert.strictEqual(shouldPatchConsole(["serve", "--", "--no-console-patch"]), true);
    assert.throws(() => shouldPatchConsole(["--console-patch", "serve", "--no-console-patch"]), /given twice/);
  }

  /**
   * `--no-tty` disables the interactive output
   */
  @test
  interactiveOutput() {
    assert.strictEqual(isInteractive(["serve"], true), true);
    assert.strictEqual(isInteractive(["serve"], false), false);
    assert.strictEqual(isInteractive(["--no-tty", "serve"], true), false);
    assert.strictEqual(isInteractive(["serve", "--tty=false"], true), false);
    assert.strictEqual(isInteractive(["serve", "--", "--no-tty"], true), true);
  }

  /**
   * The request of the shell is recognized
   */
  @test
  completionRequest() {
    assert.strictEqual(isCompletionRequest(["--get-yargs-completions", "webda", "serve", "-d"]), true);
    assert.strictEqual(isCompletionRequest(["serve"]), false);
  }

  /**
   * Each removed command names its replacements
   */
  @test
  hintsOfUnknownCommands() {
    for (const [command, { replacements }] of Object.entries(REMOVED_COMMANDS)) {
      const message = unknownCommandMessage(command, ["serve"]);
      assert.ok(message.startsWith(`Unknown command '${command}'.\n`), message);
      assert.ok(!message.includes("%s"), message);
      for (const replacement of replacements) {
        assert.ok(message.includes(`'${replacement}'`), message);
      }
    }
    // Not looked up in the prototype of the tables
    assert.ok(unknownCommandMessage("constructor", ["serve"]).split("\n")[1].startsWith("Available commands"));
  }

  /**
   * The error names the option when no command is recorded
   */
  @test
  async withoutCommandEntered() {
    // A CLI whose builders do not name their command
    const cli = yargs([]).command("known", "Known command");
    strictArguments(cli, ["--other"], "mini", ["known"]);
    await assert.rejects(async () => cli.parseAsync(["--other"]), /Unknown option '--other'$/);
  }
}

/** Operations of the fixture application */
const OPERATIONS = {
  operations: {
    "Task.Create": { id: "Task.Create", input: "task", output: "void" },
    "Task.Get": { id: "Task.Get", input: "uuidRequest", output: "void" }
  },
  schemas: {
    task: {
      type: "object",
      properties: {
        title: { type: "string" },
        dueDate: { type: "string" },
        version: { type: "string" },
        d: { type: "number" },
        any: true,
        never: false
      }
    }
  }
};

/**
 * Result of a command line
 */
interface Run {
  /** Exit codes */
  codes: number[];
  /** What was written on the error output */
  error: string;
  /** Command handlers called, with their arguments */
  calls: any[][];
  /** Application the Core was created with */
  application?: Application;
  /** Whether the Core ran in debug mode */
  debug?: boolean;
}

@suite
class CliStrictArgumentsTest {
  app: string;
  calls: any[][];

  /**
   * Write a file of the application
   * @param file - path in the application
   * @param content - the content, objects are written as JSON
   */
  write(file: string, content: any) {
    const path = join(this.app, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  }

  /**
   * Create an application with the real commands of @webda/core, a service command and operations
   */
  beforeEach() {
    this.app = realpathSync(mkdtempSync(join(tmpdir(), "webda-cli-strict-")));
    this.calls = [];
    const core = JSON.parse(readFileSync(new URL("../../webda.module.json", import.meta.url), "utf-8"));
    const moddas: Record<string, any> = {
      "Mini/Report": {
        Import: "service.js:Service",
        commands: {
          "report build": {
            method: "build",
            description: "Build the report",
            args: {
              title: { type: "string" },
              depth: { type: "number", alias: "d" },
              deployment: { type: "string" },
              help: { type: "string" }
            }
          },
          "report retire": {
            method: "retire",
            description: "Retire a version",
            args: { version: { type: "string", required: true }, dryRun: { type: "boolean" } }
          }
        }
      }
    };
    for (const section of ["moddas", "beans", "deployers"]) {
      for (const [type, { commands }] of Object.entries<any>(core[section] ?? {})) {
        if (commands) moddas[type] = { Import: "service.js:Service", commands };
      }
    }
    const methods = new Set(
      Object.values(moddas).flatMap(({ commands }) => Object.values<any>(commands).map(command => command.method))
    );
    this.write("package.json", { name: "mini", version: "1.0.0", type: "module" });
    this.write("webda.config.json", { version: 4, parameters: { env: "base" }, services: {} });
    this.write("deployments/Production.json", { parameters: { env: "production" }, units: [], resources: {} });
    this.write(
      "service.js",
      `export class Service {\n${[...methods].map(m => `static ${m}(...args) { globalThis.webdaCliCalls.push(["${m}", ...args]); }`).join("\n")}\n}\n`
    );
    this.write("webda.module.json", {
      $schema: "https://webda.io/schemas/webda.module.v4.json",
      moddas,
      beans: {},
      deployers: {},
      models: {},
      schemas: {}
    });
    this.write(".webda/operations.json", OPERATIONS);
  }

  /**
   * Remove the application
   */
  afterEach() {
    rmSync(this.app, { recursive: true, force: true });
  }

  /**
   * Run a command line on the application, its services recording the calls
   * @param argv - the arguments
   * @returns the outcome
   */
  async run(...argv: string[]): Promise<Run> {
    const result: Run = { codes: [], error: "", calls: [] };
    (globalThis as any).webdaCliCalls = result.calls;
    const service = new Proxy({} as Record<string, any>, {
      get: (_target, method: string) =>
        method === "constructor" || method === "getName"
          ? undefined
          : (...args: any[]) => void result.calls.push([method, ...args])
    });
    /**
     * Keep the application of the Core instead of starting it
     * @returns the Core
     */
    const boot = async function boot(this: Core) {
      result.application = (this as any).application;
      result.debug = this.isDebug();
      registerFixtureOperations(this);
      return this as any;
    };
    const services = new Proxy(
      {},
      {
        get: () => service
      }
    );
    const spies = [
      vi.spyOn(Core.prototype, "init").mockImplementation(boot),
      vi.spyOn(Core.prototype, "resolve").mockImplementation(boot),
      vi.spyOn(Core.prototype, "stop").mockResolvedValue(undefined),
      vi.spyOn(Core.prototype, "getServices").mockReturnValue(services as any),
      vi.spyOn(process, "exit").mockImplementation(((code: number) => void result.codes.push(code)) as any),
      vi.spyOn(console, "error").mockImplementation((...args: any[]) => {
        result.error += `${args.join(" ")}\n`;
      })
    ];
    const isTTY = process.stdin.isTTY;
    try {
      process.stdin.isTTY = false;
      await runCli({ appPath: this.app, argv: ["--console-patch=false", ...argv] });
      await vi.waitFor(() => assert.ok(result.codes.length));
    } finally {
      process.stdin.isTTY = isTTY;
      spies.forEach(spy => spy.mockRestore());
      delete (globalThis as any).webdaCliCalls;
    }
    return result;
  }

  /**
   * The deployment is loaded for every kind of command, before and after it
   */
  @test
  async deploymentLoadedFromBothPositions() {
    for (const [command, call] of [
      [["serve", "--port", "3000"], "serve"],
      [["report", "build", "--title", "x"], "build"],
      [["task", "create", "--title", "x"], "create"]
    ] as [string[], string][]) {
      const before = await this.run("-d", "Production", ...command);
      const after = await this.run(...command, "-d", "Production");
      const inside = await this.run(command[0], "--deployment=Production", ...command.slice(1));
      for (const { codes, error, calls, application } of [before, after, inside]) {
        assert.deepStrictEqual(codes, [0], error);
        assert.strictEqual(calls[0][0], call);
        assert.strictEqual(application.getCurrentDeployment(), "Production");
        assert.strictEqual(application.getConfiguration().parameters.env, "production");
      }
      assert.deepStrictEqual(before.calls, after.calls);
      const none = await this.run(...command);
      assert.strictEqual(none.application.getConfiguration().parameters.env, "base");
    }
    const conflict = await this.run("-d", "Production", "serve", "-d", "Dev");
    assert.deepStrictEqual([conflict.codes, conflict.calls], [[1], []]);
    assert.match(conflict.error, /given twice with different values/);
  }

  /**
   * Unknown options and positionals fail with the usage of the command
   */
  @test
  async undeclaredArgumentsAreRefused() {
    for (const command of [
      ["serve"],
      ["config", "encrypt"],
      ["report", "build"],
      ["task", "create"],
      ["task", "get", "id"]
    ]) {
      const name = `webda ${command.slice(0, 2).join(" ")}`;
      for (const [args, message] of [
        [["--bogus"], `Unknown option '--bogus' for command '${name}'`],
        [["--bogusName=1"], `Unknown option '--bogusName' for command '${name}'`],
        [["--bogus-name", "1"], `Unknown option '--bogus-name' for command '${name}'`],
        [["--no-bogus"], `Unknown option '--no-bogus' for command '${name}'`],
        [["--bogus.sub=1"], `Unknown option '--bogus.sub' for command '${name}'`],
        [["-z"], `Unknown option '-z' for command '${name}'`],
        [["extra"], `Unknown argument 'extra' for command '${name}'`],
        [["--", "extra", "-d"], "Only the positional arguments of the command can follow '--': extra -d"]
      ] as [string[], string][]) {
        const { codes, error, calls } = await this.run(...command, ...args);
        assert.deepStrictEqual([codes, calls], [[1], []], `${command} ${args}`);
        assert.ok(error.startsWith(name), `usage of the command first: ${error}`);
        assert.ok(error.includes("Options:"), error);
        // Reported once, as typed
        assert.ok(error.trimEnd().endsWith(`\n\n${message}`), error);
      }
    }
    // Between the words of a command, it takes the next one as its value
    for (const [argv, group] of [
      [["config", "--bogus", "encrypt"], "config"],
      [["config", "--bogus"], "config"],
      [["config", "pki", "--bogus", "list"], "config pki"],
      [["task", "--bogus", "create"], "task"]
    ] as [string[], string][]) {
      const { codes, error, calls } = await this.run(...argv);
      assert.deepStrictEqual([codes, calls], [[1], []]);
      // The last line: the hint for the Webda 3 `config` is not added
      assert.ok(error.endsWith(`\n\nUnknown option '--bogus' for command 'webda ${group}'\n`), error);
    }
    // An unknown option before the command does not hide behind a missing command
    assert.match((await this.run("--bogus", "serve")).error, /Unknown option '--bogus'\n$/);
    const several = await this.run("serve", "3000", "--bogus");
    assert.match(several.error, /Unknown option '--bogus' for.*\nUnknown argument '3000' for/);
  }

  /**
   * The declared arguments reach the command
   */
  @test
  async declaredArgumentsAreKept() {
    const port = await this.run("serve", "--port", "3000", "--devMode", "--no-tty", "--service=HttpServer", "--");
    assert.deepStrictEqual([port.codes, port.calls], [[0], [["serve", undefined, 3000]]], port.error);
    const create = await this.run("task", "create", "--due-date", "today", "--any", "x", "--dry-run");
    assert.deepStrictEqual([create.codes, create.calls], [[0], [["create", "today", "x"]]], create.error);
    const json = await this.run("task", "create", "--json", '{"title":"x"}');
    assert.deepStrictEqual(json.calls, [["create", "x"]], json.error);
    this.write("input.json", { title: "y" });
    const file = await this.run("task", "create", "-f", join(this.app, "input.json"));
    assert.deepStrictEqual(file.calls, [["create", "y"]], file.error);
    assert.deepStrictEqual((await this.run("task", "get", "some-id")).codes, [0]);
    const retire = await this.run("report", "retire", "--version", "1.4.0", "--dry-run");
    assert.deepStrictEqual(retire.calls, [["retire", "1.4.0", true]], retire.error);
    const invalid = await this.run("task", "create", "--json", "{");
    assert.deepStrictEqual([invalid.codes, invalid.calls], [[1], []]);
    assert.match(invalid.error, /JSON/);
  }

  /**
   * A global option is refused by the commands it has no effect on
   */
  @test
  async optionsWithoutEffectAreRefused() {
    // The command would run for real
    const dryRun = await this.run("serve", "--dry-run");
    assert.deepStrictEqual([dryRun.codes, dryRun.calls], [[1], []]);
    assert.match(dryRun.error, /Option '--dry-run' has no effect on command 'webda serve'\n$/);
    // -d always selects the deployment, also for a command or an input using the letter
    const depth = await this.run("report", "build", "--depth", "2", "-d", "Production");
    assert.deepStrictEqual(depth.calls, [["build", undefined, 2, undefined, undefined]], depth.error);
    assert.strictEqual(depth.application.getCurrentDeployment(), "Production");
    // An operation runs once, on the service of its id
    for (const option of ["--service=Nope", "--watch"]) {
      for (const argv of [
        [option, "task", "create"],
        ["task", "create", option]
      ]) {
        const { codes, error, calls } = await this.run(...argv);
        assert.deepStrictEqual([codes, calls], [[1], []], argv.join(" "));
        assert.match(
          error,
          new RegExp(`Option '${option.split("=")[0]}' has no effect on command 'webda task create'\n$`)
        );
      }
    }
    // Without Core, there is nothing to debug nor to restart
    for (const option of ["--devMode", "--dev-mode", "--watch", "-w"]) {
      const { codes, error, calls } = await this.run("config", "encrypt", option);
      assert.deepStrictEqual([codes, calls], [[1], []], option);
      assert.match(error, new RegExp(`Option '${option}' has no effect on command 'webda config encrypt'\n$`));
      // Nor listed in its usage
      assert.doesNotMatch(error, /^ .*--(devMode|watch|dry-run)/m);
    }
    // The letter grouped with an unknown one, then a positional of one letter
    assert.match((await this.run("serve", "-zy")).error, /Unknown option '-z' for.*\nUnknown option '-y' for/);
    assert.match((await this.run("serve", "w")).error, /Unknown argument 'w' for command 'webda serve'\n$/);
    for (const option of ["--no-d", "--no-deployment"]) {
      const { codes, error, calls } = await this.run("package", option);
      assert.deepStrictEqual([codes, calls], [[1], []]);
      assert.match(error, new RegExp(`Unknown option '${option}': --deployment takes a value`));
    }
    // Without @webda/compiler
    /**
     * Parse `serve -w`
     * @param watch - whether the compiler is available
     * @returns the arguments
     */
    const parse = async (watch: boolean) =>
      createCommandLine(
        {
          argv: ["serve", "-w"],
          program: "webda",
          serviceCommands: { serve: { description: "Serve", services: [], args: {}, requires: [], phases: [] } },
          watch
        },
        () => {}
      ).parseAsync();
    assert.strictEqual((await parse(true)).watch, true);
    await assert.rejects(
      () => parse(false),
      /Unknown option '-w' for command 'webda serve'\n'--watch' requires @webda\/compiler/
    );
  }

  /**
   * An option without its value is an error, whatever follows it
   */
  @test
  async missingValuesAreRefused() {
    for (const [argv, option, value] of [
      [["report", "build", "--title", "-dProduction", "x"], "--title", "-dProduction"],
      [["report", "build", "--title"], "--title", "-<value>"],
      [["task", "create", "--dueDate", "-dProduction"], "--dueDate", "-dProduction"],
      [["task", "create", "-f", "-x"], "-f", "-x"]
    ] as [string[], string, string][]) {
      const { codes, error, calls } = await this.run(...argv);
      assert.deepStrictEqual([codes, calls], [[1], []], argv.join(" "));
      const message = `Option '${option}' requires a value: one starting with '-' is written '${option}=${value}'\n`;
      assert.ok(error.endsWith(message), error);
    }
  }

  /**
   * The names of the CLI keep their meaning, and an operation refuses what it would ignore
   */
  @test
  async reservedAndIgnoredOptions() {
    const command = await this.run("report", "build", "--title", "x", "--deployment", "Production");
    assert.deepStrictEqual(command.calls, [["build", "x", undefined, undefined, undefined]], command.error);
    assert.strictEqual(command.application.getCurrentDeployment(), "Production");
    for (const [args, message] of [
      [["create", "--version", "2"], "Unknown option '--version' for command 'webda task create'"],
      [["create", "--json", "{}", "--title", "x"], "'--json' holds the whole input: it cannot be used with '--title'"],
      [["get", "id", "--uuid", "other"], "Unknown option '--uuid' for command 'webda task get'"],
      [["create", "--dueDate", "-x"], "'--dueDate' requires a value: one starting with '-' is written '--dueDate=-x'"],
      [["create", "-f"], "Option '-f' requires a value: one starting with '-' is written '-f=-<value>'"]
    ] as [string[], string][]) {
      const { codes, error, calls } = await this.run("task", ...args);
      assert.deepStrictEqual([codes, calls], [[1], []], args.join(" "));
      assert.ok(error.endsWith(`${message}\n`), error);
    }
  }

  /**
   * The positional of an operation can follow `--`, and start with a dash
   */
  @test
  async positionalAfterTheDoubleDash() {
    for (const id of ["-abc", "--uuid", "-d", "id"]) {
      let call: any;
      await createCommandLine(
        {
          argv: ["task", "get", "--", id],
          program: "webda",
          serviceCommands: {},
          operations: OPERATIONS,
          watch: false
        },
        matched => (call = matched)
      ).parseAsync();
      assert.deepStrictEqual(call.call.parameters, { uuid: id });
    }
    for (const [args, message] of [
      [["get", "--", "-a", "b"], "Only the positional arguments of the command can follow '--': -a b"],
      [["--", "get", "-a"], "Only the positional arguments of the command can follow '--': get -a"],
      [["get", "id", "--", "-a"], "Unknown argument '-a' for command 'webda task get'"],
      [
        ["get", "--log-stream", "--", "id"],
        "'--log-stream' requires a value: one starting with '-' is written '--log-stream=-<value>'"
      ]
    ] as [string[], string][]) {
      const { codes, error, calls } = await this.run("task", ...args);
      assert.deepStrictEqual([codes, calls], [[1], []], args.join(" "));
      assert.ok(error.endsWith(`${message}\n`), error);
    }
  }

  /**
   * `--devMode` applies to the service commands and to the operations
   */
  @test
  async debugMode() {
    for (const command of [["serve"], ["task", "create", "--title", "x"]]) {
      assert.strictEqual((await this.run(...command, "--devMode")).debug, true, command[0]);
      assert.strictEqual((await this.run(...command)).debug, false, command[0]);
    }
  }

  /**
   * `--service` accepts several names, and no empty one
   */
  @test
  async serviceFilter() {
    const one = await this.run("report", "build", "--service", "Report");
    assert.deepStrictEqual([one.codes, one.calls.length], [[0], 1], one.error);
    // Repeated or separated by commas
    for (const filter of [
      ["--service", "Nope", "--service", "Report"],
      ["--service", "Nope,Report"]
    ]) {
      const { codes, error, calls } = await this.run("report", "build", ...filter);
      assert.deepStrictEqual([codes, calls.length], [[0], 1], error);
    }
    const none = await this.run("report", "build", "--service", "Nope");
    assert.deepStrictEqual([none.codes, none.calls], [[1], []]);
    // An empty name matches every service
    for (const filter of ["--service=", "--service", "--service=Report,", "--no-service"]) {
      const { codes, error, calls } = await this.run("report", "build", filter);
      assert.deepStrictEqual([codes, calls], [[1], []], filter);
      assert.match(error, /^webda report build[^]*Option --service requires service names/);
    }
  }

  /**
   * A missing command, subcommand or argument is reported with the usage
   */
  @test
  async missingCommands() {
    const none = await this.run();
    assert.deepStrictEqual(none.codes, [1]);
    assert.match(none.error, /^webda <command> \[options\][^]*Specify a command\n$/);
    const group = await this.run("report");
    assert.match(group.error, /Specify a subcommand for report\n$/);
    const action = await this.run("task", "nope");
    assert.match(action.error, /Unknown argument 'nope' for command 'webda task'\n$/);
    const required = await this.run("report", "retire");
    assert.match(required.error, /^webda report retire[^]*Missing required argument: version\n$/);
  }

  /**
   * The commands of Webda 3 are answered with their replacement
   */
  @test
  async removedCommands() {
    for (const [argv, command] of [
      [["launch", "Report", "rebuild", "--fast"], "launch"],
      [["config-encrypt", "webda.config.json"], "config-encrypt"],
      [["operations", "operations.json"], "operations"],
      [["stores"], "stores"],
      [["rotate-keys"], "rotate-keys"],
      [["build"], "build"]
    ] as [string[], string][]) {
      const { codes, error, calls } = await this.run(...argv);
      assert.deepStrictEqual([codes, calls], [[1], []]);
      assert.ok(error.startsWith(unknownCommandMessage(command, ["serve"]).split("\nAvailable")[0]), error);
    }
    // `config` still exists, for its subcommands
    const hint = /'webda -d <name> package --configOnly --output <file>'/;
    assert.match((await this.run("config", "-d", "Production", "out.json")).error, hint);
    assert.match((await this.run("config", "-d", "Production")).error, hint);
    assert.doesNotMatch((await this.run("config", "encyrpt")).error, hint);
  }

  /**
   * The options of Webda 3 are answered with their replacement
   */
  @test
  async removedOptions() {
    for (const [option, name] of [
      ["--notty", "notty"],
      ["--logLevel=DEBUG", "log-level"],
      ["--log-level=DEBUG", "log-level"],
      ["--noCompile", "no-compile"],
      ["--no-compile", "no-compile"],
      ["--app-path=/app", "app-path"]
    ]) {
      const { replacements } = REMOVED_OPTIONS[name];
      for (const argv of [
        [option, "serve"],
        ["serve", option]
      ]) {
        const { codes, error, calls } = await this.run(...argv);
        assert.deepStrictEqual([codes, calls], [[1], []]);
        assert.ok(error.includes(`Unknown option '${option.replace(/=.*/, "")}'`), error);
        assert.ok(error.includes(`'--${name}' was removed`) && error.includes(`'${replacements[0]}'`), error);
      }
    }
  }

  /**
   * Every replacement named by a hint runs with the real commands
   */
  @test
  async replacementsOfTheHintsExist() {
    const values: Record<string, string> = {
      "<name>": "Production",
      "<file>": "out.json",
      "<folder>": this.app,
      "<level>": "DEBUG"
    };
    const seen = new Set<string>();
    for (const hint of [...Object.values(REMOVED_COMMANDS), ...Object.values(REMOVED_OPTIONS)]) {
      for (const replacement of hint.replacements) {
        const words = replacement.split(" ").map(word => word.replace(/<\w+>/, value => values[value]));
        assert.ok(!words.join(" ").includes("undefined"), replacement);
        seen.add(words[0].replace(/=.*/, ""));
        if (words[0] === "webda" && words[1] !== "--help") {
          const { codes, error, calls } = await this.run(...words.slice(1));
          assert.deepStrictEqual([codes, calls.length], [[0], 1], `${replacement}: ${error}`);
        } else if (words[0].startsWith("--")) {
          const { codes, error } = await this.run("serve", ...words);
          assert.deepStrictEqual(codes, [0], `${replacement}: ${error}`);
        }
      }
    }
    // The others: a new kind of replacement needs its own check
    assert.deepStrictEqual([...seen].sort(), ["--no-tty", "LOG_LEVEL", "WEBDA_APP_PATH", "webda", "webdac"]);
    const compiler = dirname(createRequire(import.meta.url).resolve("@webda/compiler/package.json"));
    const { bin } = JSON.parse(readFileSync(join(compiler, "package.json"), "utf-8"));
    const webdac = spawnSync(process.execPath, [join(compiler, bin.webdac), "--help"], { encoding: "utf-8" });
    assert.match(webdac.stdout, /webdac(\.js)? build|shell\.js build/);
  }

  /**
   * The variables named by the hints are the ones read
   */
  @test
  async environmentReplacements() {
    // The variables the hints name are the ones read
    const { WEBDA_APP_PATH, LOG_LEVEL } = process.env;
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as any);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const debug: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation(((text: string) => debug.push(text)) as any);
    const out = vi.spyOn(process.stdout, "write").mockImplementation(((text: string) => debug.push(text)) as any);
    try {
      process.env.WEBDA_APP_PATH = this.app;
      process.env.LOG_LEVEL = "DEBUG";
      await runCli({ argv: ["report", "nope", "--console-patch=false"] });
      // The commands of the fixture are the ones of the application folder
      assert.match(error.mock.calls.flat().join("\n"), /webda report retire/);
      useWorkerOutput().log("DEBUG", "shown at debug level");
      assert.ok(debug.join("").includes("shown at debug level"));
    } finally {
      out.mockRestore();
      write.mockRestore();
      error.mockRestore();
      exit.mockRestore();
      for (const [name, value] of Object.entries({ WEBDA_APP_PATH, LOG_LEVEL })) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  /**
   * Help, version and completion are not affected
   */
  @test
  async informationOptionsStillWork() {
    const print = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const help = await this.run("serve", "--help");
      assert.strictEqual(help.codes[0], 0, help.error);
      assert.match(print.mock.calls.flat().join("\n"), /-d, --deployment[^]*--port/);
      print.mockClear();
      const version = await this.run("--version");
      assert.strictEqual(version.codes[0], 0, version.error);
      print.mockClear();
      const script = await this.run("completion");
      assert.strictEqual(script.codes[0], 0, script.error);
      assert.match(print.mock.calls.flat().join("\n"), /get-yargs-completions/);
      print.mockClear();
      // The name of the deployment is not typed yet
      const completion = await this.run("--get-yargs-completions", "webda", "serve", "-d", "x", "--po");
      assert.strictEqual(completion.codes[0], 0, completion.error);
      assert.match(print.mock.calls.flat().join("\n"), /--port/);
    } finally {
      print.mockRestore();
    }
  }

  /**
   * The CLI made of operations only is strict too
   */
  @test
  async standaloneOperationCli() {
    const calls: any[] = [];
    /**
     * Parse a command line, recording the operation called
     * @param argv - the arguments
     * @returns the arguments parsed
     */
    const parse = async (...argv: string[]) =>
      buildCli(
        OPERATIONS as any,
        async call => {
          calls.push(call.id);
        },
        argv
      ).parseAsync();
    await parse("Task", "Create", "--title", "x");
    await assert.rejects(
      () => parse("task", "create", "--bogus"),
      /Unknown option '--bogus' for command 'webda task create'/
    );
    await assert.rejects(() => parse("task", "get", "a", "b"), /Unknown argument 'b' for command 'webda task get'/);
    await assert.rejects(() => parse("nope"), /Unknown command 'nope'[^]*Available commands: task/);
    assert.deepStrictEqual(calls, ["Task.Create"]);
  }
}

@suite
class CliDashValuesTest {
  app: string;

  /**
   * Create an application with two deployments, a command writing its parameters, and an operation
   */
  beforeEach() {
    this.app = realpathSync(mkdtempSync(join(tmpdir(), "webda-cli-dash-")));
    const write = (file: string, content: any) => {
      mkdirSync(dirname(join(this.app, file)), { recursive: true });
      writeFileSync(join(this.app, file), typeof content === "string" ? content : JSON.stringify(content));
    };
    write("package.json", { name: "mini", version: "1.0.0", type: "module", dependencies: { "@webda/core": "*" } });
    write("webda.config.json", { version: 4, parameters: { env: "base" }, services: {} });
    for (const name of ["raft", "prod"]) {
      write(`deployments/${name}.json`, { parameters: { env: name }, units: [], resources: {} });
    }
    write(
      "service.js",
      `import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { useApplication } from "@webda/core";
writeFileSync(join(import.meta.dirname, "imported"), "");
export class Report {
  static build(title, depth, verbose) {
    const { env } = useApplication().getConfiguration().parameters;
    process.stdout.write(JSON.stringify({ title, depth, verbose, env }));
  }
}
`
    );
    write("webda.module.json", {
      $schema: "https://webda.io/schemas/webda.module.v4.json",
      moddas: {
        "Mini/Report": {
          Import: "service.js:Report",
          commands: {
            "report build": {
              method: "build",
              description: "Build the report",
              phase: "application",
              args: {
                title: { type: "string", alias: "t" },
                depth: { type: "number" },
                verbose: { type: "boolean" }
              }
            }
          }
        }
      },
      beans: {},
      deployers: {},
      models: {},
      schemas: {}
    });
    write(".webda/operations.json", OPERATIONS);
    mkdirSync(join(this.app, "node_modules/@webda"), { recursive: true });
    symlinkSync(fileURLToPath(new URL("../..", import.meta.url)), join(this.app, "node_modules/@webda/core"));
  }

  /**
   * Remove the application
   */
  afterEach() {
    rmSync(this.app, { recursive: true, force: true });
  }

  /**
   * Run the compiled CLI in its own process
   * @param argv - the arguments
   * @returns the exit code, the outputs, and whether the code of the application was imported
   */
  run(...argv: string[]): { status: number; stdout: string; stderr: string; imported: boolean } {
    const imported = join(this.app, "imported");
    rmSync(imported, { force: true });
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../../lib/bin/cli.js", import.meta.url)), ...argv],
      { cwd: this.app, env: { ...process.env, WEBDA_APP_PATH: this.app }, encoding: "utf-8", timeout: 60000 }
    );
    return {
      status,
      stdout: stripVTControlCharacters(stdout),
      stderr: stripVTControlCharacters(stderr),
      imported: existsSync(imported)
    };
  }

  /**
   * What follows an option expecting a value is not a global option: nothing is loaded
   */
  @test({ timeout: 120000 })
  globalOptionsAreNotReadAsValues() {
    for (const [argv, option, value] of [
      [["package", "--configOnly", "--output", "-draft"], "--output", "-draft"],
      [["package", "--configOnly", "--output", "-dprod"], "--output", "-dprod"],
      [["package", "--configOnly", "--output", "-d", "prod"], "--output", "-d"],
      [["openapi", "--output", "-draft"], "--output", "-draft"],
      // The option does not take what follows the deployment either
      [["report", "build", "--title", "-draft", "title"], "--title", "-draft"],
      [["report", "build", "-t", "-draft"], "-t", "-draft"],
      [["report", "build", "--depth", "--deployment=prod", "3"], "--depth", "--deployment=prod"],
      [["report", "build", "--title", "--no-tty"], "--title", "--no-tty"],
      [["report", "build", "--title", "--log-stream", "stdout"], "--title", "--log-stream"],
      [["report", "build", "--title", "--no-console-patch"], "--title", "--no-console-patch"],
      [["report", "build", "--log-stream", "-draft"], "--log-stream", "-draft"],
      [["report", "build", "--title"], "--title", "-<value>"],
      [["task", "create", "--title", "-draft"], "--title", "-draft"],
      [["task", "create", "--any", "-draft"], "--any", "-draft"],
      [["task", "create", "--json", "-draft"], "--json", "-draft"],
      [["task", "create", "-f", "-draft"], "-f", "-draft"]
    ] as [string[], string, string][]) {
      const { status, stdout, stderr, imported } = this.run(...argv);
      const line = argv.join(" ");
      assert.deepStrictEqual([status, imported], [1, false], `${line}: ${stderr}`);
      const message = `Option '${option}' requires a value: one starting with '-' is written '${option}=${value}'\n`;
      // --log-stream stdout moves the errors too
      assert.ok(`${stdout}${stderr}`.includes(message), `${line}: ${stderr}`);
      assert.doesNotMatch(stdout, /"env"/, line);
    }
  }

  /**
   * With `=`, the value can start with a dash; after a flag, the deployment is read
   */
  @test({ timeout: 60000 })
  dashValuesAreKept() {
    const output = this.run("package", "--configOnly", "--output=-draft");
    assert.strictEqual(output.status, 0, output.stderr);
    assert.strictEqual(JSON.parse(readFileSync(join(this.app, "-draft"), "utf-8")).parameters.env, "base");
    const selected = this.run("package", "--configOnly", "--output=-dprod", "-draft");
    assert.strictEqual(selected.status, 0, selected.stderr);
    assert.strictEqual(JSON.parse(readFileSync(join(this.app, "-dprod"), "utf-8")).parameters.env, "raft");
    for (const [argv, expected] of [
      [["--title=-draft", "--depth", "-3"], { title: "-draft", depth: -3, env: "base" }],
      [["-t=-draft", "-dprod"], { title: "-draft", env: "prod" }],
      [["--verbose", "-draft"], { verbose: true, env: "raft" }],
      [["--title", "", "-d", "prod"], { title: "", env: "prod" }]
    ] as [string[], any][]) {
      const { status, stdout, stderr } = this.run("report", "build", ...argv);
      assert.strictEqual(status, 0, stderr);
      assert.deepStrictEqual(JSON.parse(stdout), expected);
    }
  }

  /**
   * A boot cache loads the types of the configured services only: a command still finds the type that declares it
   */
  @test({ timeout: 60000 })
  commandsOfUnconfiguredServicesRunWithABootCache() {
    const cache = join(this.app, ".webda/boot-cache.json");
    const built = this.run("config", "boot-cache");
    assert.strictEqual(built.status, 0, built.stderr);
    assert.ok(!JSON.parse(readFileSync(cache, "utf-8")).meta.activeModdas.includes("Mini/Report"));
    const report = this.run("report", "build", "--title=cached");
    assert.strictEqual(report.status, 0, report.stderr);
    assert.deepStrictEqual(JSON.parse(report.stdout), { title: "cached", env: "base" });
    // With a Core
    const openapi = this.run("openapi", "--output=openapi.json");
    assert.strictEqual(openapi.status, 0, openapi.stderr);
    assert.ok(existsSync(join(this.app, "openapi.json")));
    const cleared = this.run("config", "boot-cache", "--clear");
    assert.strictEqual(cleared.status, 0, cleared.stderr);
    assert.ok(!existsSync(cache));
  }

  /**
   * A boot cache built for a deployment keeps its units, is built again with the same inputs, and packages the
   * production modules only
   */
  @test({ timeout: 120000 })
  aBootCacheBuiltForADeploymentKeepsIt() {
    const write = (file: string, content: any) => {
      mkdirSync(dirname(join(this.app, file)), { recursive: true });
      writeFileSync(join(this.app, file), typeof content === "string" ? content : JSON.stringify(content));
    };
    const read = (file: string) => JSON.parse(readFileSync(join(this.app, file), "utf-8"));
    const module = read("webda.module.json");
    module.moddas["Mini/Shipper"] = {
      Import: "shipper.js:Shipper",
      capabilities: ["deployer"],
      commands: { ship: { method: "ship", description: "Ship the application", args: {} } }
    };
    write("webda.module.json", module);
    write(
      "shipper.js",
      `import { Service } from "@webda/core";
export class Shipper extends Service {
  ship() {
    process.stdout.write(JSON.stringify({ target: this.parameters.target }));
  }
}
`
    );
    const deployment = {
      parameters: { env: "prod" },
      units: [{ name: "shipper", type: "Mini/Shipper", target: "harbor" }],
      resources: {}
    };
    write("deployments/prod.json", deployment);
    // A module of a development dependency
    write("package.json", { ...read("package.json"), devDependencies: { "dev-tool": "*" } });
    write("node_modules/dev-tool/package.json", { name: "dev-tool", version: "1.0.0", type: "module" });
    write("node_modules/dev-tool/webda.module.json", {
      $schema: "https://webda.io/schemas/webda.module.v4.json",
      moddas: { "DevTool/Linter": { Import: "linter.js:Linter" } },
      beans: {},
      deployers: {},
      models: {},
      schemas: {}
    });
    write("node_modules/dev-tool/linter.js", "export class Linter {}\n");
    const shipped = () => {
      const ship = this.run("-d", "prod", "ship");
      assert.strictEqual(ship.status, 0, ship.stderr);
      return JSON.parse(ship.stdout.substring(ship.stdout.lastIndexOf("{")));
    };
    assert.deepStrictEqual(shipped(), { target: "harbor" });

    const build = () => {
      const built = this.run("-d", "prod", "config", "boot-cache");
      assert.strictEqual(built.status, 0, built.stderr);
      return read(".webda/boot-cache.json");
    };
    const first = build();
    assert.strictEqual(first.deployment, "prod");
    assert.ok(first.inputs.includes("deployments/prod.json"));
    assert.ok(first.inputs.includes("node_modules/dev-tool/webda.module.json"));
    // The default key of the Registry is the id of the machine that built the cache: not written
    assert.strictEqual(first.configuration.services.Registry.persistence.key, undefined);
    // The unit of the deployment runs its command from the cache
    assert.deepStrictEqual(shipped(), { target: "harbor" });
    // The cache built from the cached application watches the same files
    const second = build();
    assert.deepStrictEqual(second.inputs, first.inputs);
    assert.strictEqual(second.fingerprint, first.fingerprint);
    // The modules of the development dependencies are not packaged
    const packaged = this.run("-d", "prod", "package", "--configOnly", "--output=packaged.json");
    assert.strictEqual(packaged.status, 0, packaged.stderr);
    const configuration = read("packaged.json");
    assert.strictEqual(configuration.parameters.env, "prod");
    assert.deepStrictEqual(
      Object.keys(configuration.cachedModules.moddas).filter(type => type.startsWith("DevTool/")),
      []
    );
    assert.strictEqual(configuration.services.shipper, undefined);
    // A deployment file that changes is read again
    deployment.units[0].target = "airport";
    write("deployments/prod.json", deployment);
    assert.deepStrictEqual(shipped(), { target: "airport" });
    // And so is the module of a dependency
    build();
    assert.deepStrictEqual(shipped(), { target: "airport" });
    const tool = read("node_modules/dev-tool/webda.module.json");
    tool.moddas["DevTool/Formatter"] = { Import: "linter.js:Linter" };
    write("node_modules/dev-tool/webda.module.json", tool);
    const third = build();
    assert.notStrictEqual(third.fingerprint, second.fingerprint);
    assert.ok(Object.keys(third.configuration.cachedModules.moddas).includes("DevTool/Formatter"));
  }
}
