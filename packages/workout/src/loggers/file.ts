import * as fs from "fs";
import * as path from "path";
import { LogFilter, WorkerLog, WorkerLogLevel, WorkerMessage, WorkerOutput } from "../core.js";
import { WorkerLogger } from "./index.js";
import { ConsoleLogger } from "./console.js";

/**
 * Logger that writes formatted log messages to a file with automatic rotation
 * Supports size-based log rotation and custom format strings
 *
 * @example
 * ```typescript
 * const output = new WorkerOutput();
 * new FileLogger(output, "INFO", "/var/log/app.log", 50 * 1024 * 1024);
 * output.log("INFO", "Application started");
 * ```
 */
export class FileLogger extends WorkerLogger {
  /** Write stream for the log file */
  outputStream?: fs.WriteStream;
  /** Current size of the log file in bytes */
  outputCount: number = 0;
  /** Path to the log file */
  filepath: string;
  /** Maximum file size before rotation in bytes */
  sizeLimit: number;
  /** Format string for log messages */
  format: string;
  /** Permissions of the files this logger creates */
  mode: number;
  /** Whether a failure was already reported */
  protected failed: boolean = false;

  /**
   * Create a new file logger
   * @param output - WorkerOutput instance to listen to
   * @param level - Log level or function returning log level (default: "INFO")
   * @param filepath - Path to the log file (required)
   * @param sizeLimit - Maximum file size in bytes before rotation (default: 50MB)
   * @param format - Log format string (default: ConsoleLogger.defaultFormat)
   * @param mode - Permissions of the files it creates (default: readable and writable by their owner only)
   */
  constructor(
    output: WorkerOutput,
    level: WorkerLogLevel | (() => WorkerLogLevel) = "INFO",
    filepath: string,
    sizeLimit = 50 * 1024 * 1024, // 50Mb by default
    format = ConsoleLogger.defaultFormat,
    mode = 0o600
  ) {
    super(output, level);
    this.filepath = filepath;
    if (!filepath) {
      throw new Error("FileLogger: filepath is required");
    }
    this.sizeLimit = sizeLimit;
    this.format = format;
    this.mode = mode;
  }

  /**
   * Process a WorkerMessage and write it to the log file
   *
   * A file that cannot be written never fails the code that logs: the failure is reported once on stderr
   * @param msg - The message to process
   */
  onMessage(msg: WorkerMessage) {
    try {
      if (!this.filter(msg)) {
        return;
      }
      if (!this.outputStream) {
        if (fs.existsSync(this.filepath)) {
          this.outputCount += fs.lstatSync(this.filepath).size;
        } else {
          this.outputCount = 0;
        }
        this.outputStream = this.openStream();
        this.failed = false;
      }
      const line = this.getLine(msg);
      this.outputStream.write(line);
      this.outputCount += line.length;

      if (this.sizeLimit > 0 && this.outputCount >= this.sizeLimit) {
        this.rotateLogs(this.filepath);
      }
    } catch (err) {
      this.onFailure(err);
    }
  }

  /**
   * Open the log file, creating it with the permissions of this logger
   *
   * The file exists when this returns: it can be rotated after its first line
   * @returns the stream to write to
   * @throws Error if the file cannot be opened
   */
  protected openStream(): fs.WriteStream {
    const fd = fs.openSync(this.filepath, "a", this.mode);
    const stream = fs.createWriteStream(this.filepath, { fd });
    stream.on("error", err => {
      if (this.outputStream === stream) {
        this.outputStream = undefined;
      }
      this.onFailure(err);
    });
    return stream;
  }

  /**
   * Report that the log file cannot be written, once until it can be again
   * @param err - what failed
   */
  protected onFailure(err: unknown) {
    if (this.failed) {
      return;
    }
    this.failed = true;
    try {
      process.stderr.write(`FileLogger: cannot write to ${this.filepath}: ${(err as Error)?.message ?? err}\n`);
    } catch {
      // Nothing is left to report it to
    }
  }

  /**
   * Determine if a message should be logged based on its type and level
   * @param msg - The message to filter
   * @returns true if the message should be logged, false otherwise
   */
  filter(msg: WorkerMessage) {
    if (msg.type === "log") {
      return msg.log !== undefined && LogFilter(msg.log.level, this.level());
    } else if (msg.type === "title.set" && LogFilter("INFO", this.level())) {
      return true;
    }
    return false;
  }

  /**
   * Format a message into a log line with newline
   * @param msg - The message to format
   * @returns Formatted log line with newline character
   */
  getLine(msg: WorkerMessage) {
    if (msg.type === "title.set") {
      return (
        ConsoleLogger.format(
          new WorkerMessage("log", undefined, { timestamp: msg.timestamp, log: new WorkerLog("INFO", [msg.title]) }),
          this.format
        ) + "\n"
      );
    }
    return ConsoleLogger.format(msg, this.format) + "\n";
  }

  /**
   * Rotate the log file by renaming it with a numeric suffix
   * Creates a new empty log file at the original path. It never throws: if the file cannot be renamed, the logger keeps
   * writing to it
   * @param filepath - Path to the log file to rotate
   */
  rotateLogs(filepath: string) {
    this.outputCount = 0;
    try {
      const filename = path.basename(filepath);
      const dirname = path.dirname(filepath);
      const num = fs.readdirSync(dirname).filter(n => n.startsWith(filename)).length + 1;
      this.outputStream?.close();
      this.outputStream = undefined;
      fs.renameSync(filepath, path.join(dirname, filename + num));
    } catch (err) {
      // The current file keeps growing until the next attempt, one size limit later
      this.onFailure(err);
    }
    try {
      this.outputStream ??= this.openStream();
    } catch (err) {
      this.onFailure(err);
    }
  }
}
