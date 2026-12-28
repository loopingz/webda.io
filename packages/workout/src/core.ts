import { EventEmitter } from "events";
import { format, inspect } from "util";
import { randomUUID } from "crypto";
import { AsyncLocalStorage } from "async_hooks";
import { RedactionOptions, Redactor, toRedactor, useRedactor } from "./redaction.js";

/**
 * Common interface for objects that can receive log and progress events
 */
export interface Logger {
  /** Log a message at the given level */
  log: (level: WorkerLogLevel, ...args: any[]) => void;
  /** Open a named log group */
  logGroupOpen: (name: string) => void;
  /** Close the current log group */
  logGroupClose: () => void;
  /** Start a progress indicator with a total and title */
  logProgressStart: (uid: string, total: number, title: string) => void;
  /** Increment an active progress indicator */
  logProgressIncrement: (inc: number, uid: string) => void;
  /** Update an active progress indicator to a specific value */
  logProgressUpdate: (current: number, uid: string, title: string) => void;
}

let moduleOutput: WorkerOutput | undefined;

/**
 * Return or set the WorkerOutput
 * @param output - optional output instance to set
 * @returns the current WorkerOutput
 */
export function useWorkerOutput(output?: WorkerOutput): WorkerOutput {
  if (output) {
    moduleOutput = output;
  }
  moduleOutput ??= new WorkerOutput();
  return moduleOutput;
}

/**
 * Log a message using the global WorkerOutput instance
 * @param args - Log level followed by message arguments
 * @example
 * ```typescript
 * useLog("INFO", "Application started");
 * useLog("ERROR", "Failed to connect:", error);
 * ```
 */
export function useLog(...args: Parameters<Logger["log"]>) {
  moduleOutput ??= new WorkerOutput();
  // We want to capture the caller line, so we use wrapWithStack
  moduleOutput.log(...args);
}

/**
 * Emit raw program output (a command result) using the global WorkerOutput
 *
 * Unlike logs, output carries no level or formatting: console loggers write it
 * as-is to stdout so it can be piped, while logs may go to stderr.
 * @param data - the raw output to emit
 */
export function useOutput(data: string) {
  moduleOutput ??= new WorkerOutput();
  moduleOutput.output(data);
}

/**
 * Log a message with additional context information
 * @param level - The log level (ERROR, WARN, INFO, DEBUG, TRACE)
 * @param context - Context object to attach to the log. If context.addLogProducerLine is true, adds file/line/function info
 * @param args - Message arguments to log
 * @example
 * ```typescript
 * useLogWithContext("INFO", { userId: 123 }, "User logged in");
 * useLogWithContext("DEBUG", { addLogProducerLine: true }, "Debug info");
 * ```
 */
export function useLogWithContext(level: WorkerLogLevel, context: any, ...args: any[]) {
  moduleOutput ??= new WorkerOutput();
  // Add file and line if needed
  if (context.addLogProducerLine) {
    context = { ...context, ...getFileAndLine() };
  }
  // We want to capture the caller line, so we use wrapWithStack
  moduleOutput.logWithContext(level, context, ...args);
}

const logLevelStorage = new AsyncLocalStorage<WorkerLogLevel>();

/**
 * Return the current async-local log level override, if any.
 * @returns the overridden log level, or undefined if none is set
 */
export function getLogLevelOverride(): WorkerLogLevel | undefined {
  return logLevelStorage.getStore();
}

/**
 * Run a callback with a temporary log level override.
 *
 * All loggers that use {@link getLogLevelOverride} in their level function
 * will respect this override for the duration of the callback.
 *
 * @param level - the log level to apply within the callback
 * @param callback - the function to execute with the overridden log level
 * @returns the return value of the callback
 */
export function useLogLevel<T>(level: WorkerLogLevel, callback: () => T): T {
  return logLevelStorage.run(level, callback);
}

/**
 * Represents a progress indicator
 */
export class WorkerProgress {
  /** Display title for the progress */
  title: string;
  /** Log groups this progress belongs to */
  groups: string[] = [];
  /** Unique identifier for this progress */
  uid: string;
  /**
   * Total number of units for this progress. If -1 the progress is indeterminate
   */
  total: number;
  /** Current progress value */
  current: number = 0;
  /** Whether the progress is still running */
  running: boolean = true;
  /**
   * Status once done (success, error, warning, info)
   */
  status?: string;

  /**
   * Creates a new progress indicator
   * @param uid - Unique identifier for this progress
   * @param total - Total number of units (use -1 for indeterminate)
   * @param groups - Log groups this progress belongs to
   * @param title - Display title (defaults to uid if not provided)
   */
  constructor(uid: string, total: number, groups: string[], title?: string) {
    this.uid = uid;
    this.total = total;
    this.groups = [...groups];
    this.title = title || uid;
  }

  /**
   * Get the completion ratio (current/total)
   * @returns A number between 0 and 1 representing completion percentage
   */
  getRatio(): number {
    return this.current / this.total;
  }

  /**
   * Increment the progress by a specified amount
   * @param inc - Amount to increment by
   */
  incrementProgress(inc: number) {
    this.updateProgress(this.current + inc);
  }

  /**
   * Update the progress to a specific value
   * @param current - New progress value
   */
  updateProgress(current: number) {
    this.current = current;
    if ((this.current >= this.total && this.total > 0) || this.current === this.total) {
      this.current = this.total;
      this.running = false;
    }
  }
}

/**
 * Filter log messages based on log level
 * @param logLineLevel - The log level of the message being logged
 * @param loggerLevel - The minimum log level configured for the logger
 * @returns True if the message should be logged, false otherwise
 * @example
 * ```typescript
 * LogFilter("DEBUG", "INFO") // false - DEBUG is lower priority than INFO
 * LogFilter("ERROR", "INFO") // true - ERROR is higher priority than INFO
 * ```
 */
export function LogFilter(logLineLevel: WorkerLogLevel, loggerLevel: WorkerLogLevel): boolean {
  return WorkerLogLevelEnum[logLineLevel] <= WorkerLogLevelEnum[loggerLevel];
}

/**
 * Types of interactive input prompts supported by WorkerOutput
 */
export enum WorkerInputType {
  /** Plain text input */
  STRING,
  /** Masked password input */
  PASSWORD,
  /** Yes/no confirmation prompt */
  CONFIRMATION,
  /** Selection from a predefined list */
  LIST
}
/**
 * Represents an interactive input request sent to the user
 */
export class WorkerInput {
  /** Prompt text shown to the user */
  title: string;
  /** Regular expressions used to validate the user's answer */
  validators: RegExp[];
  /** Input type controlling how the prompt is rendered */
  type: WorkerInputType;
  /** Unique identifier for this input request */
  uuid: string;
  /** Value entered by the user once the input is fulfilled */
  value?: string;

  /**
   * Create a new input request
   * @param uuid - Unique identifier for this request
   * @param title - Prompt text shown to the user
   * @param type - Input type (STRING, PASSWORD, CONFIRMATION, LIST)
   * @param validators - Optional validators as strings or RegExp instances
   */
  constructor(
    uuid: string,
    title: string,
    type: WorkerInputType = WorkerInputType.STRING,
    validators: (string | RegExp)[] = []
  ) {
    this.uuid = uuid;
    this.title = title;
    this.validators = validators.map(v => {
      if (typeof v !== "string") {
        return v;
      }
      if (!v.endsWith("$")) {
        v += "$";
      }
      if (!v.startsWith("^")) {
        v = "^" + v;
      }
      return new RegExp(v);
    });
    this.type = type;
  }

  /**
   * Convert this input to a message format
   * @returns The WorkerInput instance itself
   */
  toMessage(): WorkerInput {
    return this;
  }

  /**
   * Serialize this input to JSON format
   * @returns A plain object representation suitable for JSON serialization
   */
  toJSON() {
    return {
      uuid: this.uuid,
      title: this.title,
      type: this.type,
      value: this.value,
      validators: this.validators.map(v => {
        const r = v.toString().substring(1);
        return r.substring(0, r.length - 1);
      })
    };
  }

  /**
   * Validate an input value against the configured validators
   * @param input - The string value to validate
   * @returns True if the input matches at least one validator, or if no validators are configured
   */
  validate(input: string): boolean {
    if (!this.validators.length) {
      return true;
    }
    for (const i in this.validators) {
      if (this.validators[i].exec(input)) {
        return true;
      }
    }
    return false;
  }
}

/**
 * Internal extension of WorkerInput that holds the promise infrastructure
 * needed to await the user's response
 */
class WorkerInputEmitter extends WorkerInput {
  /** Promise that resolves when the user provides an answer */
  promise?: Promise<string>;
  /** Resolver function for the promise */
  resolve?: (value: string) => void;
  /** Timeout handle that rejects the promise after a configurable delay */
  timeout?: NodeJS.Timeout;

  /**
   * Convert this emitter to a plain WorkerInput message, stripping promise-related fields.
   *
   * @returns a plain WorkerInput
   */
  toMessage(): WorkerInput {
    return new WorkerInput(this.uuid, this.title, this.type, this.validators);
  }
}

/**
 * LogLevel as ENUM to compare with integer values
 */
export enum WorkerLogLevelEnum {
  ERROR,
  WARN,
  INFO,
  DEBUG,
  TRACE
}

/**
 * LogLevel as intersection to compare with integer values
 */
export type WorkerLogLevel = "ERROR" | "WARN" | "INFO" | "DEBUG" | "TRACE";

/**
 * Ensure a string is a valid WorkerLogLevel
 * @param level - the string to check
 * @returns true if the string is a valid log level
 */
export function isWorkerLogLevel(level: string | undefined): level is WorkerLogLevel {
  return level !== undefined && ["ERROR", "WARN", "INFO", "DEBUG", "TRACE"].includes(level);
}

/**
 * Replacer of `JSON.stringify` for a log record: an object without a JSON form that chose what `util.inspect` shows is
 * written as that, and a big integer as a string
 * @param key - the key of the value
 * @param value - the value, or the result of its `toJSON()`
 * @returns the value to write
 */
export function logReplacer(this: any, key: string, value: any): any {
  if (typeof value === "bigint") {
    return value.toString();
  }
  const show = value?.[inspect.custom];
  return typeof show === "function" && typeof value.toJSON !== "function"
    ? show.call(value, 2, { ...inspect.defaultOptions, stylize: String }, inspect)
    : value;
}

/**
 * Represents a single log line captured by WorkerOutput
 */
export class WorkerLog {
  /** Severity level of this log entry */
  level: WorkerLogLevel;
  /** Arguments, as given until they are read */
  #args: any[];
  /** Whether the arguments went through the filter */
  #filtered: boolean = false;
  /** Filter to use in place of the default one */
  #redactor?: Redactor;

  /**
   * Create a new log entry
   * @param level - Severity level
   * @param args - Message arguments (strings, objects, errors, etc.)
   */
  constructor(level: WorkerLogLevel, ...args: any[]) {
    this.level = level;
    this.#args = args;
  }

  /**
   * Arguments passed to the log call, without the credentials and personal data the redaction filter finds
   *
   * They are filtered the first time they are read: a record no logger prints is never filtered
   * @returns the arguments to print
   */
  get args(): any[] {
    if (!this.#filtered) {
      this.#args = (this.#redactor ?? useRedactor()).redactArgs(this.#args);
      this.#filtered = true;
    }
    return this.#args;
  }

  /**
   * Replace the arguments: the new ones are filtered too
   */
  set args(args: any[]) {
    this.#args = args;
    this.#filtered = false;
  }

  /**
   * Use a filter in place of the default one
   * @param redactor - the filter
   * @returns this
   */
  setRedactor(redactor: Redactor | undefined): this {
    this.#redactor = redactor;
    return this;
  }

  /**
   * Filter an object attached to this record, with the filter of the record
   * @param value - the object
   * @returns the object to print
   */
  redact<T>(value: T): T {
    return (this.#redactor ?? useRedactor()).redact(value);
  }

  /**
   * Serialize this record
   * @returns its level and filtered arguments
   */
  toJSON() {
    return { level: this.level, args: this.args };
  }

  /**
   * What `util.inspect` shows
   * @returns its level and filtered arguments
   */
  [Symbol.for("nodejs.util.inspect.custom")]() {
    return this.toJSON();
  }
}

/**
 * Different types of message emitted by WorkerOutput
 */
export type WorkerMessageType =
  | "progress.start"
  | "progress.stop"
  | "progress.update"
  | "group.open"
  | "group.close"
  | "log"
  | "output"
  | "input.request"
  | "input.received"
  | "input.timeout"
  | "title.set";

/**
 * Error-like object that may expose a verror-style `cause()` method
 */
type ChainedError = { stack?: string; cause?: unknown; toString(): string };

/**
 * Dump long stack traces for exceptions that expose a `cause()` method.
 * Compatible with [verror](https://github.com/davepacheco/node-verror) and
 * [restify v2.0](https://github.com/mcavage/node-restify) error classes.
 *
 * Based on `dumpException` in
 * https://github.com/davepacheco/node-extsprintf/blob/master/lib/extsprintf.js
 * @param ex - The error whose full stack trace should be returned
 * @returns Multi-line stack trace string, including chained causes
 */
function getFullErrorStack(ex: ChainedError): string {
  let ret = ex.stack || ex.toString();
  if (ex.cause && typeof ex.cause === "function") {
    const cex = (ex.cause as () => ChainedError | undefined)();
    if (cex) {
      ret += "\nCaused by: " + getFullErrorStack(cex);
    }
  }
  return ret;
}

/**
 * Get the file and lines from the current stack trace
 * @returns An array of objects containing file, line, column, and function information
 */
export function getFileAndLines(): { file: string; line: number; column?: number; function?: string }[] {
  const err = new Error();
  const stacks: { file: string; line: number; column?: number; function?: string }[] = [];
  const matches = (err.stack ?? "").matchAll(
    /\s+at\s+(?<method>[^( ]+)([^(]+)?\((?<filename>.+):(?<line>\d+):(?<column>\d+)\)?$/gm
  );
  for (const match of matches) {
    /* v8 ignore start */
    if (!match.groups) {
      continue;
    }
    /* v8 ignore stop */
    stacks.push({
      file: match.groups.filename,
      line: parseInt(match.groups.line),
      column: parseInt(match.groups.column),
      function: match.groups.method
    });
  }
  return stacks;
}

/**
 * Get the caller line and filename
 * @returns the file and line info of the caller
 */
export function getFileAndLine(): { file: string; line: number; column?: number; function?: string } {
  return (
    getFileAndLines().find(s => !s.file.includes("/workout/") && !s.function?.includes(".log")) || {
      file: "unknown",
      line: 0
    }
  );
}

/**
 * Represents a message emitted by WorkerOutput and consumed by loggers
 */
export class WorkerMessage {
  /** Active log group stack at the time of emission */
  groups: string[];
  /** Discriminator that identifies the kind of event */
  type: WorkerMessageType;
  /** Snapshot of all active progress indicators at emission time */
  progresses: { [key: string]: WorkerProgress } = {};
  /** UID of the currently active progress (if any) */
  currentProgress?: string;
  /** Log entry attached to "log" messages */
  log?: WorkerLog;
  /** Raw program output attached to "output" messages */
  data?: string;
  /** Unix timestamp (ms) when the message was created */
  timestamp: number;
  /** PID of the process that emitted the message */
  pid: number;
  /** Additional arbitrary properties merged from `infos` */
  [key: string]: any;
  /** Input request/response attached to input-related messages */
  input?: WorkerInput;
  /** Context of the log call, as given until it is read */
  #context?: any;
  /** Whether the context went through the filter */
  #contextFiltered: boolean = false;

  /**
   * Context of the log call: its source location when addLogProducerLine is enabled, and what `logWithContext` got
   *
   * Like the arguments it is filtered the first time it is read
   * @returns the context to print
   */
  get context(): { file?: string; line?: number; column?: number; function?: string; [key: string]: any } | undefined {
    if (!this.#contextFiltered) {
      this.#contextFiltered = true;
      if (this.#context !== null && typeof this.#context === "object") {
        this.#context = (this.log instanceof WorkerLog ? this.log : useRedactor()).redact(this.#context);
      }
    }
    return this.#context;
  }

  /**
   * Set the context
   */
  set context(context: any) {
    this.#context = context;
    this.#contextFiltered = false;
  }

  /**
   * Serialize this message
   * @returns its properties, with the filtered context
   */
  toJSON() {
    const context = this.context;
    return context === undefined ? { ...this } : { ...this, context };
  }

  /**
   * Create a new WorkerMessage
   * @param type - Event type discriminator
   * @param workout - WorkerOutput instance whose current state is captured
   * @param infos - Additional properties to merge into the message
   */
  constructor(type: WorkerMessageType, workout?: WorkerOutput, infos: any = {}) {
    this.type = type;
    this.pid = process.pid;
    if (workout) {
      this.groups = workout.groups;
      this.progresses = workout.progresses;
      this.currentProgress = workout.currentProgress;
      this.timestamp = Date.now();
    }
    Object.assign(this, infos);
    if (infos instanceof WorkerMessage) {
      // An accessor is not copied by Object.assign
      this.context = infos.context;
    }
  }

  /**
   * Serialize a message, whatever it holds: a log record is never lost
   * @param msg - the message
   * @returns its JSON, with big integers as strings
   */
  static stringify(msg: WorkerMessage): string {
    try {
      return JSON.stringify(msg, logReplacer);
    } catch (err) {
      if (!msg.log) {
        throw err;
      }
      const { type, pid, timestamp } = msg;
      const args = ["[REDACTED:error] this record could not be serialized"];
      return JSON.stringify({ type, pid, timestamp, log: { level: msg.log.level, args } });
    }
  }

  /**
   * Deserialize a WorkerMessage from JSON
   * @param json - JSON string representation of a WorkerMessage
   * @returns A fully reconstructed WorkerMessage instance with proper types
   */
  static fromJSON(json: string): WorkerMessage {
    const obj = JSON.parse(json);
    let message: WorkerMessage;
    if (obj.type === "log") {
      message = new WorkerMessage(obj.type, undefined, { ...obj, log: new WorkerLog(obj.log.level, ...obj.log.args) });
    } else if (obj.type === "input.request" || obj.type === "input.received" || obj.type === "input.timeout") {
      obj.input.validators = (obj.input.validators || []).map((v: string) => new RegExp(v));
      const input = new WorkerInput(obj.input.uuid, obj.input.title, obj.input.type, obj.input.validators);
      input.value = obj.input.value;
      message = new WorkerMessage(obj.type, undefined, { input });
    } else {
      message = new WorkerMessage(obj.type, undefined, obj);
    }
    message.pid = obj.pid;
    return message;
  }
}

/**
 * This class allow you to abstract the output for your program
 *
 * You can send output, ask for input and depending if you are in terminal
 * It will show progress in the terminal, or send it via WebSockets or store it in a DB or in a logfile
 */
export class WorkerOutput extends EventEmitter {
  /** Optional title for the current output session */
  title?: string;
  /** Stack of currently open group names */
  groups: string[] = [];
  /** All active progress indicators keyed by UID */
  progresses: { [key: string]: WorkerProgress } = {};
  /** Ordered stack of active progress UIDs (last = current) */
  progressesStack: string[] = [];
  /** UID of the progress that receives increments by default */
  currentProgress?: string;
  /** Whether the output is connected to an interactive session capable of receiving user input */
  interactive: boolean = false;
  /** Pending input requests awaiting a user response, keyed by UUID */
  inputs: { [key: string]: WorkerInputEmitter } = {};
  /** When true, every log call records the caller's file/line/function in the message context */
  addLogProducerLine: boolean = false;
  /** Redaction filter of this output, the default one (see `useRedactor`) if not set */
  redactor?: Redactor;

  /**
   * Set the filter that removes credentials and personal data from the log records of this output
   * @param redaction - a filter, its options, or false to turn it off
   * @throws Error if a custom pattern cannot be used
   */
  setRedaction(redaction: Redactor | RedactionOptions | false): void {
    this.redactor = toRedactor(redaction);
  }

  /**
   * Send an event with default informations
   *
   * @param event - the message type to emit
   * @param infos - additional data for the message
   */
  protected emitMessage(event: WorkerMessageType, infos: any = {}): void {
    this.emit("message", new WorkerMessage(event, this, infos));
  }

  /**
   * Set the output title
   *
   * @param title to set
   */
  setTitle(title: string): void {
    this.emitMessage("title.set", { title });
  }

  /**
   * Start a new progress indicator
   *
   * @param uid - unique identifier for the progress
   * @param total - total number of steps
   * @param title - optional display title
   */
  startProgress(uid: string, total: number, title?: string): void {
    this.currentProgress = uid;
    this.progressesStack.push(uid);
    this.progresses[uid] = new WorkerProgress(uid, total, this.groups, title);
    this.emitMessage("progress.start", { progress: uid });
  }

  /**
   * Start an undetermined activity
   * @param title - optional display title
   * @param uid - unique identifier for the activity
   */
  startActivity(title?: string, uid: string = "activity") {
    if (this.progresses[uid]) {
      this.updateProgress(0, uid, title);
    } else {
      this.startProgress(uid, -1, title);
    }
  }

  /**
   * Stop an activity
   * @param status - final status of the activity
   * @param uid - unique identifier for the activity
   * @param title - optional display title to set on completion
   */
  stopActivity(status?: "info" | "error" | "success" | "warning", title?: string, uid: string = "activity") {
    if (this.progresses[uid]) {
      this.progresses[uid].status = status;
      this.progresses[uid].title = title ?? this.progresses[uid].title;
      this.updateProgress(-1, uid);
    }
  }

  /**
   * Increment to add to progress
   *
   * @param inc - amount to increment
   * @param uid - progress identifier
   * @param title - optional title to update
   */
  incrementProgress(inc: number = 1, uid: string | undefined = this.currentProgress, title?: string): void {
    if (uid === undefined || !this.progresses[uid]) {
      throw new Error("Unknown progress");
    }
    this.updateProgress(this.progresses[uid].current + inc, uid, title);
  }

  /**
   * Update a progress indicator
   *
   * @param current value
   * @param uid id of the progress or default one
   * @param title update title as well
   */
  updateProgress(current: number, uid: string | undefined = this.currentProgress, title?: string): void {
    if (uid === undefined || !this.progresses[uid]) {
      throw new Error("Unknown progress");
    }
    this.progresses[uid].title = title || this.progresses[uid].title;
    this.progresses[uid].updateProgress(current);
    if (this.progresses[uid].running) {
      this.emitMessage("progress.update", { progress: uid });
    } else {
      const status = this.progresses[uid].status;
      const title = this.progresses[uid].title;
      delete this.progresses[uid];
      this.progressesStack.splice(this.progressesStack.indexOf(uid), 1);
      if (uid === this.currentProgress) {
        this.currentProgress = this.progressesStack[this.progressesStack.length - 1];
      }
      this.emitMessage("progress.stop", { progress: uid, status, title });
    }
  }

  /**
   * Create a new group of output
   * Groups will stack
   *
   * @param name of group
   */
  openGroup(name: string = ""): void {
    this.groups.push(name);
    this.emitMessage("group.open", { group: name });
  }

  /**
   * Close a group of output
   */
  closeGroup(): void {
    if (this.groups.length === 0) {
      return;
    }
    const name = this.groups.pop();
    this.emitMessage("group.close", { group: name });
  }

  /**
   * Emit raw program output, such as a command result
   *
   * @param data the raw output
   */
  output(data: string): void {
    this.emitMessage("output", { data });
  }

  /**
   * Log something
   *
   * @param level of log to use with filtering
   * @param args anything you want to log
   */
  log(level: WorkerLogLevel, ...args: any[]): void {
    let context = undefined;
    if (this.addLogProducerLine) {
      context = getFileAndLine();
    }
    this.logWithContext(level, context, ...args);
  }

  /**
   * Get a Bunyan-compatible logger interface
   * @returns An object with Bunyan-style logging methods (info, trace, warn, debug, error, fatal)
   * @example
   * ```typescript
   * const logger = output.getBunyanLogger();
   * logger.info("App started");
   * logger.error(err, "Request failed");
   * ```
   */
  getBunyanLogger() {
    const bunyanFormatter = (level: WorkerLogLevel, ...args: any[]) => {
      if (args.length === 0) {
        // We cannot know which level is enabled
        return true;
      }
      let fields: any = {};
      if (args[0] instanceof Error) {
        // We do not handle fields for now
        fields.err = args.shift();
      } else if (typeof args[0] !== "string" && typeof args[0] !== "number") {
        // We do not handle fields for now
        fields = args.shift();
      }
      if (fields.err) {
        fields.err = {
          message: fields.err.message,
          name: fields.err.name,
          stack: getFullErrorStack(fields.err),
          code: fields.err.code,
          signal: fields.err.signal
        };
      }
      // The arguments are filtered before they are formatted: a key cannot be recognised in the text
      args = (this.redactor ?? useRedactor()).redactArgs(args);
      this.logWithContext(level, fields, format(args.shift() || "", ...args));
    };
    return {
      info: (...args: any[]): void | boolean => {
        return bunyanFormatter("INFO", ...args);
      },
      trace: (...args: any[]): void | boolean => {
        return bunyanFormatter("TRACE", ...args);
      },
      warn: (...args: any[]): void | boolean => {
        return bunyanFormatter("WARN", ...args);
      },
      debug: (...args: any[]): void | boolean => {
        return bunyanFormatter("DEBUG", ...args);
      },
      error: (...args: any[]): void | boolean => {
        return bunyanFormatter("ERROR", ...args);
      },
      fatal: (...args: any[]): void | boolean => {
        // Reroute fatal to error as we do not have FATAL
        return bunyanFormatter("ERROR", ...args);
      }
    };
  }

  /**
   * Log a message with additional context information
   * @param level - The log level (ERROR, WARN, INFO, DEBUG, TRACE)
   * @param context - Context object to attach to the log (can include file, line, column, function, etc.)
   * @param args - Message arguments to log
   */
  logWithContext(level: WorkerLogLevel, context: any, ...args: any[]): void {
    this.emitMessage("log", { log: new WorkerLog(level, ...args).setRedactor(this.redactor), context });
  }

  /**
   * Enable or disable interactive mode for user input
   * @param interactive - True to allow user input, false to disable
   */
  setInteractive(interactive: boolean): void {
    this.interactive = interactive;
  }

  /**
   * Request a user input
   *
   * @param title of the input
   * @param type - the input type
   * @param regexp to validate the input
   * @param waitFor call waitFor method
   * @param timeout before giving up on input
   * @returns the input request uuid if no waitFor or the input value
   */
  async requestInput(
    title: string,
    type: WorkerInputType = WorkerInputType.STRING,
    regexp: (string | RegExp)[] = [/.*/],
    waitFor: boolean = true,
    timeout: number = 0
  ): Promise<string> {
    if (!this.interactive) {
      throw new Error("No interactive session registered");
    }
    const uuid = randomUUID();
    this.inputs[uuid] = new WorkerInputEmitter(uuid, title, type, regexp);
    this.inputs[uuid].promise = new Promise<string>((resolve, reject) => {
      this.inputs[uuid].resolve = resolve;
      if (timeout > 0) {
        this.inputs[uuid].timeout = setTimeout(() => {
          this.emitMessage("input.timeout", { input: this.inputs[uuid].toMessage() });
          delete this.inputs[uuid];
          reject("Request input timeout");
        }, timeout);
      }
    });

    this.emitMessage("input.request", {
      input: this.inputs[uuid].toMessage()
    });
    if (waitFor) {
      return this.waitForInput(uuid);
    }
    return uuid;
  }

  /**
   * Forward an event from another WorkerOutput (typically from a forked process)
   * @param rawEvent - JSON string representation of a WorkerMessage
   */
  forwardEvent(rawEvent: string) {
    const event = WorkerMessage.fromJSON(rawEvent);
    if (event.pid === process.pid) {
      // Should not forward an event emitted by itself
      return;
    }
    if (event.input) {
      this.inputs[event.input.uuid] = event.input;
    }
    event.log?.setRedactor(this.redactor);
    this.emitMessage(event.type, event);
  }

  /**
   * Wait until an answer is provided
   *
   * @param uuid of input to wait for
   * @returns the user's input value
   */
  async waitForInput(uuid: string): Promise<string> {
    if (!this.interactive) {
      throw new Error("No interactive session registered");
    }
    if (!this.inputs[uuid]) {
      throw new Error("Unknown input");
    }
    const promise = this.inputs[uuid].promise;
    if (!promise) {
      // Inputs forwarded from another process are answered through returnInput, not awaited here
      throw new Error("Input cannot be awaited from this process");
    }
    return promise;
  }

  /**
   * Send the result of an input
   * To be used by the listeners
   *
   * @param uuid of input
   * @param value entered by user
   */
  returnInput(uuid: string, value: string): void {
    if (!this.inputs[uuid]) {
      throw new Error("Unknown input");
    }
    this.inputs[uuid].value = value;
    if (this.inputs[uuid].resolve) {
      this.inputs[uuid].resolve(value);
    }
    if (this.inputs[uuid].timeout) {
      clearTimeout(this.inputs[uuid].timeout);
    }
    this.emitMessage("input.received", { input: this.inputs[uuid].toMessage() });
    delete this.inputs[uuid];
  }
}
