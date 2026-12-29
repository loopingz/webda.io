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
   * Resolve operation
   * @returns the result
   */
  resolve() {
    this.parameters.with(params => {
      if (params.file === undefined) {
        throw new Error("You must specify a file to log into");
      }
      const logger = new FileLogger(
        useWorkerOutput(),
        params.logLevel,
        params.file,
        params.sizeLimit,
        params.format,
        this.getMode(params.mode)
      );
      this.workoutLogger = logger;
      return () => {
        logger.close();
        logger.outputStream?.close();
      };
    });
    return super.resolve();
  }

  /**
   * Get the permissions of the files
   * @param mode - the parameter
   * @returns the mode, undefined for the default one
   * @throws Error if the parameter is not octal digits
   */
  protected getMode(mode: T["mode"]): number | undefined {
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
