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
   * Whether this service asked for the line of the callers
   */
  private addingLine = false;

  /**
   * Ensure that if addLogProducerLine is set, we set it on the output, and apply the redaction options
   * @override
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(params => {
      const addLine = params.addLogProducerLine === true;
      // Another logger may have asked for it
      if (addLine || this.addingLine) {
        useWorkerOutput().addLogProducerLine = addLine;
        this.addingLine = addLine;
      }
      const { redaction } = params;
      if (redaction !== undefined || this.redacting) {
        // Without the parameter anymore, the default redaction is back
        useRedactor(redaction ?? {});
        this.redacting = redaction !== undefined;
      }
    });
    return this;
  }
}
