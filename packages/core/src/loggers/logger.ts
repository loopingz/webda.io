import { useRedactor, useWorkerOutput } from "@webda/workout";
import { Service } from "../services/service.js";
import { LoggerServiceParameters } from "./params.js";

/**
 * LoggerService is useful for inheritance
 */
export class LoggerService<T extends LoggerServiceParameters = LoggerServiceParameters> extends Service<T> {
  /**
   * Ensure that if addLogProducerLine is set, we set it on the output, and apply the redaction options
   * @returns the result
   */
  resolve() {
    if (this.parameters.addLogProducerLine) {
      useWorkerOutput().addLogProducerLine = true;
    }
    if (this.parameters.redaction !== undefined) {
      useRedactor(this.parameters.redaction);
    }
    return super.resolve();
  }
}
