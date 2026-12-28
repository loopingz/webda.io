import { ValidationBudget } from "../schemas/validationbudget.js";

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
