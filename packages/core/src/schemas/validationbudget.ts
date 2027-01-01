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
 * Work of the validations that list all the errors: an input that needs more only has the first one, as millions of
 * errors would fill the memory
 */
export const LISTED_VALIDATION_WORK = 1e5;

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
 * Thrown by a validation that lists all the errors of a large input: it starts again, and stops at the first one
 */
const TOO_LARGE_TO_LIST = new Error("The validation cannot list all the errors");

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
 * End the current validation when it has no clock: what comes next can be long, whatever is counted
 */
export function askClock(): void {
  if (meter.over === NEEDS_CLOCK) throw NEEDS_CLOCK;
}

/**
 * Count the work of the current validation on a name of an object
 * @param name - the name
 */
export function countName(name: string): void {
  if (name.length > MAX_FREE_NAME) askClock();
  countWork(name.length > MAX_FREE_NAME ? name.length / 8 : 1);
}

/**
 * A compiled schema, and the functions that keep errors
 */
export interface CompiledFunction {
  /**
   * Validates a value
   */
  validate: ValidateFunction;
  /**
   * The functions it is made of: each keeps its last errors
   */
  functions: ValidateFunction[];
}

/**
 * A schema ready to validate the inputs
 */
export interface CompiledSchema extends CompiledFunction {
  /**
   * Whether a small input is validated without clock
   */
  free: boolean;
  /**
   * The work of the inputs whose errors are all listed
   */
  listed: number;
  /**
   * Gives the same schema, compiled to stop at the first error
   */
  getFirstError: () => CompiledFunction;
}

/**
 * Forget the last errors of a schema: they, and the input, would stay in memory until its next validation
 * @param compiled - the compiled schema
 */
function forgetErrors(compiled: CompiledFunction): void {
  for (const validate of compiled.functions) validate.errors = null;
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
    return validate(value) ? undefined : validate.errors!;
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
   * The part of the budget that is spent
   * @returns 0 when nothing was validated with a clock, 1 or a little more when nothing is left
   */
  get usage(): number {
    return Math.max(1 - this.work / this.maxWork, 1 - this.time / this.maxTime);
  }

  /**
   * Validate a value with a clock
   * @param schema - the compiled schema
   * @param value - the value to validate
   * @returns the errors, only the first one for a large value; undefined when the value is valid
   * @throws ValidationTooComplex when it takes too much work, always for the same request
   * @throws ValidationTimeout when the clock expires first
   */
  validate(schema: CompiledSchema, value: unknown): Partial<ErrorObject>[] | undefined {
    const shared = this.spent;
    try {
      if (schema.listed >= this.work) return this.run(schema, value, this.work, TOO_MUCH_WORK);
      if (schema.listed > 0) {
        const { work } = this;
        try {
          return this.run(schema, value, schema.listed, TOO_LARGE_TO_LIST);
        } catch (err) {
          if (err !== TOO_LARGE_TO_LIST) throw err;
          this.work = work;
        }
        forgetErrors(schema);
      }
      // Compiled the first time: the client does not pay for it
      const first = schema.getFirstError();
      try {
        return this.run(first, value, this.work, TOO_MUCH_WORK);
      } finally {
        forgetErrors(first);
      }
    } catch (err) {
      if (err !== TOO_MUCH_WORK) throw err;
      throw shared
        ? new ValidationTooComplex("The inputs of the request take too much work to validate together", true)
        : new ValidationTooComplex("The input takes too much work to validate");
    }
  }

  /**
   * Run a compiled schema with a clock
   * @param compiled - the compiled schema
   * @param value - the value to validate
   * @param limit - the work it can do
   * @param over - what is thrown past it
   * @returns the errors, undefined when the value is valid
   */
  private run(
    compiled: CompiledFunction,
    value: unknown,
    limit: number,
    over: Error
  ): Partial<ErrorObject>[] | undefined {
    const timeout = Math.ceil(this.time);
    if (timeout <= 0) throw this.outOfTime();
    const start = performance.now();
    meter.left = limit;
    meter.over = over;
    try {
      return runWithin(
        timeout,
        () => run(compiled.validate, value),
        () => this.outOfTime()
      );
    } finally {
      this.time -= performance.now() - start;
      this.work -= limit - Math.max(0, meter.left);
      meter.left = Infinity;
      meter.over = TOO_MUCH_WORK;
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
 * @param schema - the compiled schema
 * @param value - the value to validate
 * @param getBudget - gives the budget of the request
 * @returns the errors, only the first one for a large value; undefined when the value is valid
 * @throws ValidationTooComplex when it takes too much work
 * @throws ValidationTimeout when the clock expires first
 */
export function validateWithin(
  schema: CompiledSchema,
  value: unknown,
  getBudget: () => ValidationBudget
): Partial<ErrorObject>[] | undefined {
  // The clock ends what it stops without its `finally` blocks: the errors are forgotten here
  try {
    if (schema.free) {
      meter.left = FREE_VALIDATION_WORK;
      meter.over = NEEDS_CLOCK;
      try {
        return run(schema.validate, value);
      } catch (err) {
        if (err !== NEEDS_CLOCK) throw err;
      } finally {
        meter.left = Infinity;
        meter.over = TOO_MUCH_WORK;
      }
    }
    return getBudget().validate(schema, value);
  } finally {
    forgetErrors(schema);
  }
}
