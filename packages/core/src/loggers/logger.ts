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
   * @override
   */
  getLiveParameters(): string[] {
    return [...super.getLiveParameters(), "addLogProducerLine", "redaction"];
  }

  /**
   * Ensure that if addLogProducerLine is set, we set it on the output, and apply the redaction options
   * @override
   */
  computeParameters(): void {
    super.computeParameters();
    const addLine = this.parameters.addLogProducerLine === true;
    // Another logger may have asked for it
    if (addLine || this.addingLine) {
      useWorkerOutput().addLogProducerLine = addLine;
      this.addingLine = addLine;
    }
    const { redaction } = this.parameters;
    if (redaction !== undefined || this.redacting) {
      // Without the parameter anymore, the default redaction is back
      useRedactor(redaction ?? {});
      this.redacting = redaction !== undefined;
    }
  }
}
