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
 * definition, the items compared. The clock comes first on a slow server
 */
export const MAX_VALIDATION_WORK = 1e7;

/**
 * Work of the validations that have no clock, which costs more than the validation of a small input
 */
export const FREE_VALIDATION_WORK = 2000;

/**
 * The same, times the size of the schema: the most that is really done
 */
const MAX_FREE_STEPS = 1e7;

/**
 * Characters of the names of the inputs that have no clock: they are in the path of each error below
 */
const MAX_FREE_NAME = 100;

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
 * What the current validation, which is synchronous, does and can do. It has no limit outside of {@link validateWithin}:
 * for the values of the application, and for the schemas, that Ajv validates when they are added
 */
const meter = {
  /**
   * The work it can do
   */
  left: Infinity,
  /**
   * What is thrown once it is done
   */
  over: TOO_MUCH_WORK
};

/**
 * Count the work of the current validation
 * @param work - the work it is about to do
 */
export function countWork(work: number): void {
  if ((meter.left -= work) < 0) throw meter.over;
}

/**
 * Count the work of the current validation on a name of an object
 * @param name - the name
 */
export function countName(name: string): void {
  countWork(name.length > MAX_FREE_NAME ? Math.max(name.length / 8, meter.over === NEEDS_CLOCK ? Infinity : 0) : 1);
}

/**
 * Measure the work a validation counts, without limit
 * @param validate - the compiled schema
 * @param value - the value to validate
 * @returns the work
 */
export function workOf(validate: ValidateFunction, value: unknown): number {
  const limit = 1e9;
  meter.left = limit;
  try {
    validate(value);
    return limit - meter.left;
  } finally {
    meter.left = Infinity;
  }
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
    // Each level of the value takes a part of the stack, and so does each place a pattern can go back to in a long text
    if (err instanceof RangeError) throw new ValidationTooComplex("The input is too deep or too long to validate");
    throw err;
  }
}

/**
 * What the validation of the inputs of a request can take, all together
 *
 * A small input spends nothing: see {@link validateWithin}.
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
   * Whether the request already validated something with a clock: the next inputs have less than the whole budget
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
    meter.left = this.work;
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
      this.work = Math.max(0, meter.left);
      meter.left = Infinity;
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
 * It has the clock of the request. Only a small input ends without, when nothing in the schema can be slow: it starts
 * again with the clock past a small work, as a validation changes nothing.
 * @param validate - the compiled schema
 * @param size - the most it does for each unit of work it counts, Infinity when it can be slow
 * @param value - the value to validate
 * @param getBudget - gives the budget of the request
 * @returns the errors, undefined when the value is valid
 * @throws ValidationTooComplex when it takes too much work
 * @throws ValidationTimeout when the clock expires first
 */
export function validateWithin(
  validate: ValidateFunction,
  size: number,
  value: unknown,
  getBudget: () => ValidationBudget
): Partial<ErrorObject>[] | undefined {
  if (size * FREE_VALIDATION_WORK <= MAX_FREE_STEPS) {
    meter.left = FREE_VALIDATION_WORK;
    meter.over = NEEDS_CLOCK;
    try {
      return run(validate, value);
    } catch (err) {
      if (err !== NEEDS_CLOCK) throw err;
    } finally {
      meter.left = Infinity;
      meter.over = TOO_MUCH_WORK;
    }
  }
  return getBudget().validate(validate, value);
}
