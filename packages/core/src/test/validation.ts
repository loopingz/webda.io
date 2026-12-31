import { useApplication } from "../application/hooks.js";
import { ValidationBudget } from "../schemas/validationbudget.js";

/**
 * Run without checking what the operations answer against their output schema, which the tests do by default
 * (`operationOutputValidation: "error"`): for a test whose objects or stubs hold what the schema does not describe
 * @param callback - what to run
 * @returns what the callback returns
 */
export async function withUncheckedOutputs<T>(callback: () => T | Promise<T>): Promise<T> {
  const config = useApplication().getConfiguration();
  const parameters: { operationOutputValidation?: string } = (config.parameters ??= {});
  const previous = parameters.operationOutputValidation;
  parameters.operationOutputValidation = "off";
  try {
    return await callback();
  } finally {
    parameters.operationOutputValidation = previous;
  }
}

/**
 * Run with a clock of the validations the test controls: it cannot expire by itself, whatever the speed of the machine
 * @param callback - what to run
 * @param time - gives the milliseconds left to a validation that has a clock, the longest timeout by default
 * @returns what the callback returns
 */
export async function withValidationClock<T>(
  callback: () => T | Promise<T>,
  time: (value: unknown) => number = () => 2 ** 31 - 1
): Promise<T> {
  const { validate } = ValidationBudget.prototype;
  ValidationBudget.prototype.validate = function validateWithTime(this: ValidationBudget, schema, value) {
    this["time"] = time(value);
    return validate.call(this, schema, value);
  };
  try {
    return await callback();
  } finally {
    ValidationBudget.prototype.validate = validate;
  }
}
