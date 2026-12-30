import { RedactionOptions, WorkerLogLevel } from "@webda/workout";
import { ServiceParameters } from "../services/serviceparameters.js";
import { useLog } from "./hooks.js";

/** Base parameters for logger services, including log level and producer line info */
export class LoggerServiceParameters extends ServiceParameters {
  /**
   * Specify the log level of this service
   *
   * @default the `LOG_LEVEL` environment variable, `INFO` without it
   */
  logLevel: WorkerLogLevel;
  /**
   * Add file and line number of the log producer (if possible)
   */
  addLogProducerLine?: boolean;
  /**
   * Filter that removes credentials and personal data from the log records, on by default
   *
   * It is shared by all the loggers of the process: set it on one of them. `false` turns it off
   */
  redaction?: RedactionOptions | false;

  /**
   * @override
   */
  load(params: any = {}): this {
    super.load(params);
    this.logLevel ??= (process.env["LOG_LEVEL"] || "INFO").toUpperCase() as WorkerLogLevel;
    const levels: WorkerLogLevel[] = ["DEBUG", "INFO", "WARN", "ERROR", "TRACE"];
    if (!levels.includes(this.logLevel)) {
      useLog("WARN", "Invalid log level", this.logLevel, "fallback to INFO");
      this.logLevel = "INFO";
    }
    return this;
  }
}

/** Parameters for MemoryLoggerService, adding a memory size limit */
export class MemoryLoggerServiceParameters extends LoggerServiceParameters {
  /**
   * Max size of the logs in memory
   */
  limit?: number;
}

/** Parameters for ConsoleLoggerService, adding output format configuration */
export class ConsoleLoggerServiceParameters extends LoggerServiceParameters {
  /**
   * Format of the logs
   */
  format?: string;
}

/** Parameters for FileLoggerService, adding file path, format, and size limit */
export class FileLoggerServiceParameters extends LoggerServiceParameters {
  /**
   * Format of the logs
   */
  format?: string;
  /**
   * File to log into
   */
  file: string;
  /**
   * Limit of the file
   */
  sizeLimit?: number;
  /**
   * Permissions of the log files, in octal
   *
   * @default "600"
   */
  mode?: string;
}
