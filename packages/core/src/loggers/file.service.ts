import { FileLogger } from "@webda/workout";
import { FileLoggerServiceParameters } from "./params.js";
import { LoggerService } from "./logger.js";
import { useWorkerOutput } from "./ilogger.js";

/**
 * Save logs into a file
 *
 * Can define rotation etc
 *
 * @see `@webda/workout FileLogger`
 * @WebdaModda FileLogger
 */
export class FileLoggerService<
  T extends FileLoggerServiceParameters = FileLoggerServiceParameters
> extends LoggerService<T> {
  /**
   * Workout logger
   */
  workoutLogger: FileLogger;
  /**
   * The logger is created with them
   * @override
   */
  getStartParameters(): string[] {
    return [...super.getStartParameters(), "logLevel", "file", "sizeLimit", "format"];
  }

  /**
   * Resolve operation
   * @returns the result
   */
  resolve() {
    if (this.parameters.file === undefined) {
      throw new Error("You must specify a file to log into");
    }
    this.workoutLogger = new FileLogger(
      useWorkerOutput(),
      this.parameters.logLevel,
      this.parameters.file,
      this.parameters.sizeLimit,
      this.parameters.format,
      this.getMode()
    );
    return super.resolve();
  }

  /**
   * Get the permissions of the files
   * @returns the mode, undefined for the default one
   * @throws Error if the parameter is not octal digits
   */
  protected getMode(): number | undefined {
    const { mode } = this.parameters;
    if (mode === undefined) {
      return undefined;
    }
    const digits = /^(?:0o?)?([0-7]{3})$/.exec(String(mode))?.[1];
    if (!digits) {
      throw new Error(`FileLogger: 'mode' must be three octal digits such as "640", not "${mode}"`);
    }
    return parseInt(digits, 8);
  }
}
