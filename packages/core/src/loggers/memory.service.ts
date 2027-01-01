import { MemoryLogger } from "@webda/workout";
import { useWorkerOutput } from "./ilogger.js";
import { MemoryLoggerServiceParameters } from "./params.js";
import { LoggerService } from "./logger.js";

/**
 * Store logs within memory
 *
 * Useful for test and other last logs
 * @WebdaModda Webda/MemoryLogger
 */
export class MemoryLoggerService<
  T extends MemoryLoggerServiceParameters = MemoryLoggerServiceParameters
> extends LoggerService<T> {
  /**
   * Workout logger
   */
  workoutLogger: MemoryLogger;

  /**
   * Resolve dependencies and create the underlying MemoryLogger
   * @returns the result
   */
  resolve() {
    this.parameters.with(params => {
      const logger = new MemoryLogger(useWorkerOutput(), params.logLevel, params.limit);
      const kept = this.workoutLogger?.getMessages() ?? [];
      const limit = params.limit ?? 0;
      logger.getMessages().push(...(limit > 0 ? kept.slice(-limit) : kept));
      this.workoutLogger = logger;
      return () => logger.close();
    });
    return super.resolve();
  }
}
