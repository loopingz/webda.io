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
   * Resolve dependencies and create the underlying ConsoleLogger
   * @returns the result
   */
  resolve() {
    this.parameters.with(params => {
      const logger = new ConsoleLogger(useWorkerOutput(), params.logLevel, params.format);
      this.workoutLogger = logger;
      return () => logger.close();
    });
    return super.resolve();
  }
}
