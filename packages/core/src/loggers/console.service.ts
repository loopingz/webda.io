import { ConsoleLogger } from "@webda/workout";
import { LoggerService } from "./logger.js";
import { ConsoleLoggerServiceParameters } from "./params.js";
import { useWorkerOutput } from "./ilogger.js";

/**
 * Log to the console
 *
 * Send logs to stdout
 *
 * @see @webda/workout.ConsoleLogger
 * @WebdaModda ConsoleLogger
 */
export class ConsoleLoggerService<
  T extends ConsoleLoggerServiceParameters = ConsoleLoggerServiceParameters
> extends LoggerService<T> {
  /**
   * Workout logger
   */
  workoutLogger: ConsoleLogger;
  /**
   * The logger is created with them
   * @override
   */
  getStartParameters(): string[] {
    return [...super.getStartParameters(), "logLevel", "format"];
  }

  /**
   * Resolve dependencies and create the underlying ConsoleLogger
   * @returns the result
   */
  resolve() {
    this.workoutLogger = new ConsoleLogger(useWorkerOutput(), this.parameters.logLevel, this.parameters.format);
    return super.resolve();
  }
}
