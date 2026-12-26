import type { Argv } from "yargs";
import type { ConsoleLogStream } from "@webda/workout";
import * as WebdaError from "../errors/errors.js";

/**
 * Global options read from the raw arguments, before the application is loaded and yargs parses
 */
const EARLY_OPTIONS = {
  deployment: { alias: "d", boolean: false },
  "log-stream": { alias: undefined, boolean: false },
  "console-patch": { alias: undefined, boolean: true },
  tty: { alias: undefined, boolean: true }
};

/**
 * Argument yargs adds when the shell asks for completions: the command line is incomplete by nature
 */
const COMPLETION_ARGUMENT = "--get-yargs-completions";

/**
 * The kebab-case form of an option name: yargs accepts `--logStream` for `--log-stream`
 *
 * @param name - the option name
 * @returns the kebab-case name
 */
export function kebabCase(name: string): string {
  return name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`);
}

/**
 * Names no command can use for its own options: the ones read before yargs parses, and `--help`
 */
const CLI_OPTIONS = [
  "help",
  ...Object.entries(EARLY_OPTIONS).flatMap(([name, { alias }]) => (alias ? [name, alias] : name))
];

/**
 * Names an operation cannot use either: the other global options, and the ones holding the whole input
 *
 * A `@Command` method can declare them, its parameter replaces the global option for this command.
 */
const OPERATION_OPTIONS = ["version", "dry-run", "watch", "w", "service", "dev-mode", "json", "file", "f"];

/**
 * Whether the CLI uses an option name for itself
 *
 * @param name - the option name, camelCase or kebab-case
 * @param operation - whether the option is a property of the input of an operation, else a parameter of a command
 * @returns true if the option cannot be declared
 */
export function isReservedOption(name: string, operation: boolean): boolean {
  const option = kebabCase(name);
  return CLI_OPTIONS.includes(option) || (operation && OPERATION_OPTIONS.includes(option));
}

/**
 * Read a global option from the raw arguments, at any position before `--`, with the syntax yargs accepts
 *
 * @param argv - the raw CLI arguments
 * @param name - the option
 * @returns the value (`"true"` or `"false"` for a boolean option, empty when missing), undefined when the option is
 *   not given, and the arguments with the option written `--name=value` where it was
 * @throws CodeError DUPLICATE_OPTION if the option is given twice with different values
 * @throws CodeError INVALID_ARGUMENTS if an option taking a value is negated
 */
function readEarlyOption(argv: string[], name: keyof typeof EARLY_OPTIONS): { value?: string; argv: string[] } {
  const { alias, boolean } = EARLY_OPTIONS[name];
  const separator = argv.indexOf("--");
  const end = separator < 0 ? argv.length : separator;
  const remaining: string[] = [];
  let value: string | undefined;
  for (let i = 0; i < end; i++) {
    const arg = argv[i];
    const [, long, longValue] = /^--([^=]+)(?:=(.*))?$/s.exec(arg) ?? [];
    const key = long && kebabCase(long);
    let current: string;
    if (arg === `--no-${name}` || (alias && arg === `--no-${alias}`)) {
      if (!boolean) {
        throw new WebdaError.CodeError("INVALID_ARGUMENTS", `Unknown option '${arg}': --${name} takes a value`);
      }
      current = "false";
    } else if (key === name || (alias && key === alias)) {
      current = longValue;
    } else if (alias && arg.startsWith(`-${alias}`)) {
      // -d <value>, -d<value> or -d=<value>
      current = arg.length > 2 ? arg.substring(2).replace(/^=/, "") : undefined;
    } else {
      remaining.push(arg);
      continue;
    }
    if (current === undefined) {
      const next = i + 1 < end ? argv[i + 1] : "-";
      if (boolean ? ["true", "false"].includes(next) : !next.startsWith("-")) {
        current = next;
        i++;
      } else {
        current = boolean ? "true" : "";
      }
    }
    if (value !== undefined && value !== current) {
      throw new WebdaError.CodeError(
        "DUPLICATE_OPTION",
        `Option --${name} is given twice with different values: '${value}' and '${current}'`
      );
    }
    value = current;
    // Kept in place: yargs must not take what follows it as the value of the option before it
    remaining.push(`--${name}=${current}`);
  }
  return { value, argv: [...remaining, ...argv.slice(end)] };
}

/**
 * Resolve where log lines go, from the raw CLI arguments
 *
 * `--log-stream=auto` (the default) sends logs to stderr when stdout is not a
 * TTY, so a piped command result stays clean; `stdout` or `stderr` force it.
 * Read from raw argv because the logger is created before yargs parses.
 * @param argv - the raw CLI arguments
 * @param stdoutIsTTY - whether stdout is a terminal
 * @returns the stream for log lines
 */
export function resolveLogStream(argv: string[], stdoutIsTTY: boolean): ConsoleLogStream {
  const { value } = readEarlyOption(argv, "log-stream");
  if (value === "stdout" || value === "stderr") {
    return value;
  }
  return stdoutIsTTY ? "stdout" : "stderr";
}

/**
 * Whether to route `console.*` calls to the logger, from the raw CLI arguments
 * @param argv - the raw CLI arguments
 * @returns false when `--no-console-patch` is given
 */
export function shouldPatchConsole(argv: string[]): boolean {
  return (readEarlyOption(argv, "console-patch").value ?? "true") === "true";
}

/**
 * Whether the output can be interactive (progress, prompts), from the raw CLI arguments
 * @param argv - the raw CLI arguments
 * @param stdoutIsTTY - whether stdout is a terminal
 * @returns false without terminal or when `--no-tty` is given
 */
export function isInteractive(argv: string[], stdoutIsTTY: boolean): boolean {
  return stdoutIsTTY && (readEarlyOption(argv, "tty").value ?? "true") === "true";
}

/**
 * Whether the shell is asking for completions
 * @param argv - the raw CLI arguments
 * @returns true when the arguments are the command line being typed
 */
export function isCompletionRequest(argv: string[]): boolean {
  return argv.includes(COMPLETION_ARGUMENT);
}

/**
 * Extract the deployment selection from the raw CLI arguments
 *
 * `-d <name>` (or `-d<name>`) and `--deployment <name>` (or `--deployment=<name>`) are accepted before and after the
 * command, up to `--`.
 *
 * @param argv - the raw CLI arguments
 * @returns the deployment name and the arguments with the deployment as `--deployment=<name>`, the only syntax yargs reads
 *   like this function
 * @throws CodeError DEPLOYMENT_REQUIRED if the name is missing
 * @throws CodeError DUPLICATE_OPTION if two different deployments are given
 */
export function extractDeploymentArgument(argv: string[]): { deployment?: string; argv: string[] } {
  const { value: deployment, argv: remaining } = readEarlyOption(argv, "deployment");
  if (deployment === "") {
    throw new WebdaError.CodeError("DEPLOYMENT_REQUIRED", "Option -d (--deployment) requires a deployment name");
  }
  const separator = remaining.indexOf("--");
  const grouped = remaining.find((arg, index) => (separator < 0 || index < separator) && /^-[a-zA-Z]+d(=|$)/.test(arg));
  if (grouped) {
    // yargs reads it as -d, too late to load the deployment
    throw new WebdaError.CodeError(
      "DEPLOYMENT_REQUIRED",
      `Option -d cannot be grouped with others in '${grouped}': write it as -d <name>`
    );
  }
  return { deployment, argv: remaining };
}

/**
 * Top-level commands that ship in optional packages, so an unknown command can
 * point to the package to install
 */
const OPTIONAL_COMMANDS: Record<string, string[]> = {
  async: ["@webda/async"],
  auth: ["@webda/auth"],
  aws: ["@webda/aws"],
  container: ["@webda/oci"],
  debug: ["@webda/debug"],
  deploy: ["@webda/aws", "@webda/oci"],
  kubernetes: ["@webda/kubernetes"],
  mcp: ["@webda/mcp"]
};

/**
 * What to use instead of a command or option the CLI does not have
 */
export interface CliHint {
  /** Explanation, `%s` stands for the replacements */
  text: string;
  /** Command lines or options to use instead, `<...>` stands for a value */
  replacements: string[];
}

/**
 * Commands of Webda 3 that no longer exist, used only when the command is unknown
 */
export const REMOVED_COMMANDS: Record<string, CliHint> = {
  build: {
    text: "Compile the application with %s. 'webda build' only runs the build hooks, and no service has one.",
    replacements: ["webdac build"]
  },
  config: {
    text: "To export the configuration of a deployment, use %s.",
    replacements: ["webda -d <name> package --configOnly --output <file>"]
  },
  "config-encrypt": {
    text: "'config-encrypt' was removed: use %s.",
    replacements: ["webda config encrypt --file <file>"]
  },
  launch: {
    text:
      "'launch' was removed: declare the method with @Command or @Operation and call it by its command name, " +
      "listed by %s.",
    replacements: ["webda --help"]
  },
  operations: {
    text: "'operations' was removed: %s writes .webda/operations.json.",
    replacements: ["webdac build"]
  },
  "rotate-keys": {
    text:
      "'rotate-keys' was removed: the CryptoService rotates its keys with its autoRotate parameter. " +
      "%s generates a keys file.",
    replacements: ["webda crypto generate-keys"]
  },
  stores: { text: "'stores' was removed, without replacement.", replacements: [] }
};

/**
 * Options to explain when they are unknown, in kebab-case: the ones of Webda 3, and `--watch`
 */
export const REMOVED_OPTIONS: Record<string, CliHint> = {
  "app-path": {
    text: "'--app-path' was removed: run the command in the application folder or set %s.",
    replacements: ["WEBDA_APP_PATH=<folder>"]
  },
  "log-level": {
    text: "'--log-level' was removed: set the environment variable %s.",
    replacements: ["LOG_LEVEL=<level>"]
  },
  "no-compile": {
    text: "'--no-compile' was removed: 'webda' never compiles the application, %s does.",
    replacements: ["webdac build"]
  },
  notty: { text: "'--notty' was removed: use %s.", replacements: ["--no-tty"] },
  watch: { text: "'--watch' requires @webda/compiler in the dependencies of the application.", replacements: [] }
};

/**
 * Other spellings of {@link REMOVED_OPTIONS}, as yargs reports them
 */
const OPTION_SPELLINGS: Record<string, string> = { compile: "no-compile", w: "watch" };

/**
 * Write a hint
 * @param hint - the hint
 * @returns the text with its replacements
 */
function formatHint(hint: CliHint): string {
  return hint.text.replace("%s", hint.replacements.map(replacement => `'${replacement}'`).join(" or "));
}

/**
 * Error shown when the command matches none the application provides
 *
 * @param command - the command typed
 * @param available - top-level commands of the application
 * @param program - the program name
 * @returns the message, with what replaces a removed command, or the package to install when the command ships in one
 */
export function unknownCommandMessage(command: string, available: string[], program: string = "webda"): string {
  const lines = [`Unknown command '${command}'.`];
  if (Object.hasOwn(REMOVED_COMMANDS, command)) {
    lines.push(formatHint(REMOVED_COMMANDS[command]));
  }
  if (Object.hasOwn(OPTIONAL_COMMANDS, command)) {
    const packages = OPTIONAL_COMMANDS[command];
    lines.push(
      `'webda ${command}' is provided by ${packages.join(" or ")}: add it to your dependencies (pnpm add -D ${packages[0]}).`
    );
  }
  lines.push(
    `Available commands: ${[...new Set(available)].sort().join(", ")}`,
    `Run '${program} --help' for details.`
  );
  return lines.join("\n");
}

/**
 * Mark of the arguments following `--` that start with a dash, and name of the hidden option replacing `--`: no
 * argument of a process can hold this character
 */
const ESCAPED = "\0";

/**
 * Give the arguments following `--` as positionals
 *
 * yargs does not count them as the positionals of a command. It also parses the value of a positional again, as if it
 * were typed after an option, where `-abc` would be three options: the ones starting with a dash are marked.
 *
 * @param argv - the arguments
 * @returns the arguments to give to yargs, its positionals being read with {@link unescapePositional}
 */
export function escapePositionals(argv: string[]): string[] {
  const separator = argv.indexOf("--");
  if (separator < 0) {
    return argv;
  }
  return [
    ...argv.slice(0, separator),
    // Else an option before `--` takes the positional as its value
    `--${ESCAPED}`,
    ...argv.slice(separator + 1).map(arg => (arg.startsWith("-") ? ESCAPED + arg : arg))
  ];
}

/**
 * Read an argument marked by {@link escapePositionals}
 *
 * @param text - the argument, or a text holding some
 * @returns the text as typed
 */
export function unescapePositional(text: string): string {
  return text.replaceAll(ESCAPED, "");
}

/**
 * Command each CLI is parsing, without the program name (`"config encrypt"`)
 */
const currentCommands = new WeakMap<Argv, { command: string; group: boolean; positionals: number }>();

/**
 * Record the command being parsed, to name it in the errors of {@link strictArguments}
 *
 * @param cli - the yargs instance given to the command builder
 * @param command - the command, space-separated
 * @param positionals - how many positionals the command has
 */
export function enterCommand(cli: Argv, command: string, positionals: number = 0): void {
  currentCommands.set(cli, { command, group: false, positionals });
}

/**
 * Record the command group being parsed, and require one of its subcommands
 *
 * The missing subcommand is reported after the unknown arguments, unlike with `demandCommand`: an unknown option takes
 * the subcommand following it as its value (`config --bogus encrypt`), so it is the one to name.
 *
 * @param cli - the yargs instance given to the group builder
 * @param command - the group, space-separated
 * @param message - the error without subcommand
 */
export function enterCommandGroup(cli: Argv, command: string, message: string): void {
  currentCommands.set(cli, { command, group: true, positionals: 0 });
  // Not global: dropped when yargs enters a subcommand
  cli.check(() => {
    throw new WebdaError.CodeError("COMMAND_REQUIRED", message);
  }, false);
}

/**
 * Start of the error of {@link refuseOptions}, followed by the options
 */
const REFUSED_OPTIONS = "Options without effect: ";

/**
 * Refuse global options that have no effect on a command, and leave them out of its help
 *
 * @param cli - the yargs instance given to the command builder
 * @param options - the options, in kebab-case or as declared
 */
export function refuseOptions(cli: Argv, options: string[]): void {
  options.forEach(option => cli.hide(option));
  cli.check(args => {
    const given = options.filter(option => args[option] !== undefined);
    if (given.length) {
      throw new WebdaError.CodeError("INVALID_ARGUMENTS", `${REFUSED_OPTIONS}${given.join(", ")}`);
    }
    return true;
  }, false);
}

/**
 * Refuse the positional of a command given as an option: yargs accepts `--uuid` for `<uuid>`, and ignores it when both
 * are given
 *
 * @param cli - the yargs instance given to the command builder
 * @param positional - the name of the positional
 * @param argv - the arguments parsed
 */
export function refusePositionalOption(cli: Argv, positional: string, argv: string[]): void {
  const separator = argv.indexOf("--");
  const options = separator < 0 ? argv : argv.slice(0, separator);
  cli.check(() => {
    if (findOption(options, [positional])) {
      // The message of yargs for an option not declared
      throw new WebdaError.CodeError("INVALID_ARGUMENTS", `Unknown argument: ${positional}`);
    }
    return true;
  }, false);
}

/**
 * An argument the command does not declare
 */
interface UnknownArgument {
  /** Name in kebab-case, as in {@link REMOVED_OPTIONS} */
  name: string;
  /** How the user wrote it */
  typed: string;
  /** Whether it is an option, else a positional */
  option: boolean;
}

/**
 * Find an option in the arguments typed
 *
 * @param argv - the arguments
 * @param names - the names of the option in kebab-case, and its letters
 * @returns the option as typed, without its value (`--name`, `--no-name`, `-n`), undefined when it is not given
 */
function findOption(argv: string[], names: string[]): string | undefined {
  const long = argv
    .filter(arg => arg.startsWith("--"))
    .map(arg => arg.replace(/=.*$/s, ""))
    // --a.b sets the option `a`
    .find(arg => names.some(name => [name, `no-${name}`].includes(kebabCase(arg.substring(2)).split(".")[0])));
  // Letters can be grouped: -abc
  const letter = names.find(
    name => name.length === 1 && argv.some(arg => /^-[a-z]/i.test(arg) && arg.split("=")[0].includes(name))
  );
  return long ?? (letter && `-${letter}`);
}

/**
 * Match the names reported by yargs with the arguments typed
 *
 * @param names - the unknown names, an option in camelCase and kebab-case being reported twice
 * @param argv - the arguments parsed
 * @returns the unknown arguments, once each
 */
function describeUnknown(names: string[], argv: string[]): UnknownArgument[] {
  const unknown = new Map<string, UnknownArgument>();
  for (const reported of names) {
    const name = reported.length === 1 ? reported : kebabCase(reported);
    // `--watch` is reported for `-w`
    const spellings = [name, ...Object.keys(OPTION_SPELLINGS).filter(spelling => OPTION_SPELLINGS[spelling] === name)];
    // A positional of one letter is not the option of this letter
    const typed = name.length === 1 && argv.includes(name) ? undefined : findOption(argv, spellings);
    if (typed) {
      unknown.set(name, { name, typed, option: true });
    } else {
      unknown.set(reported, { name: reported, typed: reported, option: false });
    }
  }
  return [...unknown.values()];
}

/**
 * Error for an option without its value: yargs does not take an argument starting with `-` as a value
 *
 * @param name - the option as yargs reports it
 * @param argv - the arguments typed
 * @returns the message, with the syntax for such a value
 */
function missingValueMessage(name: string, argv: string[]): string {
  const option = findOption(argv, [name.length === 1 ? name : kebabCase(name)]);
  const next = argv[argv.lastIndexOf(option) + 1];
  const value = next?.startsWith("-") ? next : "-<value>";
  return `Option '${option}' requires a value: one starting with '-' is written '${option}=${value}'`;
}

/**
 * Refuse the arguments a command does not declare, instead of ignoring them
 *
 * An unknown option or an extra positional, also after `--`, rejects the parsing with an error holding the usage of the
 * command, the argument, and what to use instead for a removed command or option.
 *
 * @param cli - the CLI, its commands calling {@link enterCommand}
 * @param argv - the arguments as typed
 * @param program - the program name
 * @param available - top-level commands of the application
 * @returns the CLI
 */
export function strictArguments(cli: Argv, argv: string[], program: string, available: string[]): Argv {
  const separator = argv.indexOf("--");
  const parsed = separator < 0 ? argv : argv.slice(0, separator);
  const ignored = separator < 0 ? [] : argv.slice(separator + 1);
  // The words of the command cannot follow `--` either: only the values of its positionals
  const excess = () => ignored.length > (currentCommands.get(cli)?.positionals ?? 0);
  const excessMessage = `Only the positional arguments of the command can follow '--': ${ignored.join(" ")}`;
  return (
    cli
      // The names are read from the message of yargs
      .locale("en")
      .option(ESCAPED, { type: "boolean", hidden: true })
      .strict()
      .check(() => {
        if (excess()) {
          throw new WebdaError.CodeError("INVALID_ARGUMENTS", excessMessage);
        }
        return true;
      }, true)
      .fail((reported, error, usage) => {
        const message = excess() ? excessMessage : reported && unescapePositional(reported);
        const { command, group } = currentCommands.get(cli) ?? {};
        const refused = message?.startsWith(REFUSED_OPTIONS);
        const names = refused
          ? message.substring(REFUSED_OPTIONS.length)
          : /^Unknown arguments?: (.*)$/s.exec(message ?? "")?.[1];
        const unknown = names === undefined ? [] : describeUnknown(names.split(", "), parsed);
        const words = unknown.filter(arg => !arg.option);
        if (command === undefined && words.length) {
          throw new WebdaError.CodeError("UNKNOWN_COMMAND", unknownCommandMessage(words[0].typed, available, program));
        }
        const target = command === undefined ? "" : ` for command '${program} ${command}'`;
        const lines = unknown.map(arg =>
          refused
            ? `Option '${arg.typed}' has no effect on command '${program} ${command}'`
            : `Unknown ${arg.option ? "option" : "argument"} '${arg.typed}'${target}`
        );
        for (const { name } of refused ? [] : unknown.filter(arg => arg.option)) {
          const removed = OPTION_SPELLINGS[name] ?? name;
          if (Object.hasOwn(REMOVED_OPTIONS, removed)) {
            lines.push(formatHint(REMOVED_OPTIONS[removed]));
          }
        }
        // `config [file]` exported the configuration: not a mistyped subcommand
        if (group && command === "config" && unknown.every(arg => !arg.option && /[./]/.test(arg.typed))) {
          lines.push(formatHint(REMOVED_COMMANDS.config));
        }
        if (!unknown.length) {
          const missing = /^Not enough arguments following: (.*)$/.exec(message ?? "")?.[1];
          lines.unshift(missing ? missingValueMessage(missing, parsed) : (message ?? error.message));
        }
        // yargs gives its usage object, not the CLI its types declare
        const help = (usage as unknown as { help(): string }).help();
        throw new WebdaError.CodeError("INVALID_ARGUMENTS", `${help}\n\n${lines.join("\n")}`);
      })
  );
}
