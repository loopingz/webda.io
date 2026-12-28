import { useRedactor, useWorkerOutput } from "@webda/workout";
import { Service } from "../services/service.js";
import { LoggerServiceParameters } from "./params.js";

/**
 * LoggerService is useful for inheritance
 */
export class LoggerService<T extends LoggerServiceParameters = LoggerServiceParameters> extends Service<T> {
  /**
   * Whether this service set the redaction of the outputs
   */
  private redacting = false;

  /**
   * Ensure that if addLogProducerLine is set, we set it on the output, and apply the redaction options
   * @override
   */
  computeParameters(): void {
    super.computeParameters();
    if (this.parameters.addLogProducerLine) {
      useWorkerOutput().addLogProducerLine = true;
    }
    const { redaction } = this.parameters;
    if (redaction !== undefined || this.redacting) {
      // Without the parameter anymore, the default redaction is back
      useRedactor(redaction ?? {});
      this.redacting = redaction !== undefined;
    }
  }
}
