import type { ErrorObject, ValidateFunction } from "ajv";
import { InputTimeout, runWithin } from "../contexts/clock.js";
import { getInputLimit } from "../contexts/inputlimit.js";
import { BadRequest } from "../errors/errors.js";

/**
 * Milliseconds the validation of the inputs of a request can take when `parameters.maxValidationTime` does not say
 * otherwise
 */
export const DEFAULT_MAX_VALIDATION_TIME = 1000;

/**
 * Work the validation of the inputs of a request can take with the default time: the values checked against a
 * definition, the errors, the items compared. It takes less than half of the time on a recent laptop
 */
export const MAX_VALIDATION_WORK = 1e7;

/**
 * Errors a validation can hold in memory
 */
export const MAX_COLLECTED_ERRORS = 100_000;

/**
 * Work under which a validation has no clock, which costs more than the validation of a small input: less than a
 * millisecond
 */
export const FREE_VALIDATION_WORK = 10_000;

/**
 * The longest timeout `node:vm` takes, in milliseconds
 */
const MAX_TIMEOUT = 2 ** 31 - 1;

/**
 * The validation of a client input takes too much work
 */
export class ValidationTooComplex extends BadRequest {
  /**
   * Create a new ValidationTooComplex
   * @param message - what is wrong with the input
   * @param shared - it is refused on what is left of the budget of the request: it can pass in a request of its own
   */
  constructor(
    message: string,
    readonly shared: boolean = false
  ) {
    super(message);
  }
}

/**
 * The clock stopped the validation of a client input that the limits accept. The same request can pass later, unless a
 * pattern of the schema backtracks on it
 */
export class ValidationTimeout extends InputTimeout {}

/**
 * Thrown by a validation without clock that is not a short one: it starts again, with a clock
 */
const NEEDS_CLOCK = new Error("The validation needs a clock");

/**
 * Thrown when the validation takes more work than it can
 */
const TOO_MUCH_WORK = new Error("The validation takes too much work");

/**
 * What a validation does, and can do
 */
type Meter = {
  /**
   * The work done
   */
  work: number;
  /**
   * The work it can do
   */
  maxWork: number;
  /**
   * The errors in memory: the ones of a refused branch of a union are released
   */
  errors: number;
  /**
   * The errors it can hold
   */
  maxErrors: number;
  /**
   * Whether it runs without clock
   */
  free: boolean;
};

/**
 * The meter of the current validation, which is synchronous. It has no limit outside of {@link validateWithin}: for the
 * values of the application, and for the schemas, that Ajv validates when they are added
 */
const meter: Meter = { work: 0, maxWork: Infinity, errors: 0, maxErrors: Infinity, free: false };

/**
 * Length up to which escaping a name costs less than remembering it
 */
const SHORT_NAME = 64;

/**
 * The long names escaped by the current validation
 */
const escapedNames = new Map<string, string>();

/**
 * Give limits to the next validation
 * @param maxWork - the work it can do
 * @param maxErrors - the errors it can hold
 * @param free - whether it runs without clock
 */
function startMeter(maxWork: number, maxErrors: number, free: boolean): void {
  meter.work = 0;
  meter.maxWork = maxWork;
  meter.errors = 0;
  meter.maxErrors = maxErrors;
  meter.free = free;
}

/**
 * Remove the limits, and what the validation remembers. The clock does not let the validation it stops do it
 * @returns the work the validation did
 */
function stopMeter(): number {
  const { work } = meter;
  if (escapedNames.size > 0) escapedNames.clear();
  startMeter(Infinity, Infinity, false);
  return work;
}

/**
 * Count the work of the current validation
 * @param work - the work it is about to do
 */
export function countWork(work: number): void {
  if ((meter.work += work) > meter.maxWork) throw meter.free ? NEEDS_CLOCK : TOO_MUCH_WORK;
}

/**
 * Count the work of a pattern that can backtrack: an overestimate, that never refuses an input but asks for a clock
 * @param work - the most work it can do
 */
export function countPatternWork(work: number): void {
  if (meter.free) countWork(work);
}

/**
 * Count the errors the current validation adds, or releases when negative
 * @param errors - their number
 */
export function countErrors(errors: number): void {
  if ((meter.errors += errors) > meter.maxErrors) {
    throw new ValidationTooComplex(`The input has more than ${meter.maxErrors} validation errors`);
  }
}

/**
 * Escape a name for a JSON pointer: once in a validation when it is long, as each error and each reference below asks
 * for it
 * @param name - the name
 * @returns the escaped name
 */
export function escapeName(name: string): string {
  if (name.length <= SHORT_NAME) return name.replace(/~/g, "~0").replace(/\//g, "~1");
  let escaped = escapedNames.get(name);
  if (escaped === undefined) {
    countWork(name.length / 10);
    escaped = /[~/]/.test(name) ? name.replace(/~/g, "~0").replace(/\//g, "~1") : name;
    escapedNames.set(name, escaped);
  }
  return escaped;
}

/**
 * Run a compiled schema
 * @param validate - the compiled schema
 * @param value - the value to validate
 * @returns the errors, undefined when the value is valid
 */
function run(validate: ValidateFunction, value: unknown): Partial<ErrorObject>[] | undefined {
  try {
    if (validate(value)) return undefined;
    const { errors } = validate;
    // The input would stay in memory
    validate.errors = null;
    return errors;
  } catch (err) {
    // A pattern keeps the places it can go back to on a stack, that a long text fills
    if (err instanceof RangeError) throw new ValidationTooComplex("The input is too long to validate");
    throw err;
  }
}

/**
 * What the validation of the inputs of a request can take, all together
 *
 * A short validation spends nothing: see {@link validateWithin}.
 */
export class ValidationBudget {
  /**
   * The milliseconds they can take
   */
  private readonly maxTime: number = Math.min(
    MAX_TIMEOUT,
    Math.ceil(getInputLimit("maxValidationTime", DEFAULT_MAX_VALIDATION_TIME))
  );
  /**
   * The milliseconds left
   */
  private time: number = this.maxTime;
  /**
   * The work they can take
   */
  private readonly maxWork: number = MAX_VALIDATION_WORK * (this.maxTime / DEFAULT_MAX_VALIDATION_TIME);
  /**
   * The work left
   */
  private work: number = this.maxWork;

  /**
   * Whether the request already validated something long: the next inputs have less than the whole budget
   * @returns true when it did
   */
  get spent(): boolean {
    return this.time < this.maxTime || this.work < this.maxWork;
  }

  /**
   * Give the whole budget again: a message of a stream is another unit of work
   */
  renew(): void {
    this.time = this.maxTime;
    this.work = this.maxWork;
  }

  /**
   * Run a compiled schema with a clock
   * @param validate - the compiled schema
   * @param value - the value to validate
   * @returns the errors, undefined when the value is valid
   * @throws ValidationTooComplex when it takes too much work, always for the same request
   * @throws ValidationTimeout when the clock expires first
   */
  validate(validate: ValidateFunction, value: unknown): Partial<ErrorObject>[] | undefined {
    const timeout = Math.ceil(this.time);
    if (timeout <= 0) throw this.outOfTime();
    const shared = this.spent;
    const start = performance.now();
    startMeter(this.work, MAX_COLLECTED_ERRORS, false);
    try {
      return runWithin(
        timeout,
        () => run(validate, value),
        () => this.outOfTime()
      );
    } catch (err) {
      if (err !== TOO_MUCH_WORK) throw err;
      throw shared
        ? new ValidationTooComplex("The inputs of the request take too much work to validate together", true)
        : new ValidationTooComplex("The input takes too much work to validate");
    } finally {
      this.time -= performance.now() - start;
      this.work = Math.max(0, this.work - stopMeter());
    }
  }

  /**
   * The error of a request without time left
   * @returns the error
   */
  private outOfTime(): ValidationTimeout {
    // The timer can expire a fraction of a millisecond early
    this.time = 0;
    return new ValidationTimeout(`The inputs of the request take more than ${this.maxTime} ms to validate`);
  }
}

/**
 * Validate a value that can come from a client
 *
 * It starts without clock, and starts again with the one of the request when it is not a short one: a validation changes
 * nothing.
 * @param validate - the compiled schema
 * @param value - the value to validate
 * @param getBudget - gives the budget of the request
 * @returns the errors, undefined when the value is valid
 * @throws ValidationTooComplex when it takes too much work
 * @throws ValidationTimeout when the clock expires first
 */
export function validateWithin(
  validate: ValidateFunction,
  value: unknown,
  getBudget: () => ValidationBudget
): Partial<ErrorObject>[] | undefined {
  startMeter(FREE_VALIDATION_WORK, Infinity, true);
  try {
    return run(validate, value);
  } catch (err) {
    if (err !== NEEDS_CLOCK) throw err;
  } finally {
    stopMeter();
  }
  return getBudget().validate(validate, value);
}
