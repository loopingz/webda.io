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
    if (this.parameters.file === undefined) {
      throw new Error("You must specify a file to log into");
    }
    this.workoutLogger = new FileLogger(
      useWorkerOutput(),
      this.parameters.logLevel,
      this.parameters.file,
      this.parameters.sizeLimit,
      this.parameters.format,
      this.parameters.mode === undefined ? undefined : parseInt(this.parameters.mode, 8)
    );
    return super.resolve();
  }
}
