import { getInputLimit } from "./inputlimit.js";
import { AsyncQueue } from "../core/asyncqueue.js";
import { BadRequest, OperationCancelledError } from "../errors/errors.js";
import { excerpt } from "../errors/excerpt.js";
import { ValidationBudget } from "../schemas/validationbudget.js";
import { InputTimeout, runWithin } from "./clock.js";
import type { Context } from "./icontext.js";
import { measureMarkdown } from "./markdowncost.js";

/**
 * Block quotes and list items a line of Markdown can be in: real documents have less than 10
 */
export const MAX_MARKDOWN_DEPTH = 100;

/**
 * Characters of one Markdown text when `parameters.maxMarkdownLength` does not say otherwise. The limits below are the
 * ones for this length, and grow with it
 */
export const DEFAULT_MAX_MARKDOWN_LENGTH = 256 * 1024;

/**
 * Work of the parser for all the Markdown texts of a request, in the units of `measureMarkdown`: less than a second. A
 * text that is edited is parsed, and counted, again
 */
export const MAX_MARKDOWN_WORK = 1.25e8;

/**
 * Bytes the parser can keep for one Markdown text, released before the next one
 */
export const MAX_MARKDOWN_MEMORY = 1e8;

/**
 * Milliseconds the Markdown texts of a request can take to parse: a last resort, above what the limit on the work
 * accepts
 */
export const MAX_MARKDOWN_TIME = 2000;

/**
 * Milliseconds a stream of messages takes to earn the budget of one request
 */
export const MARKDOWN_STREAM_PERIOD = 5000;

/**
 * Milliseconds the streams of messages can keep the event loop before the other requests get their turn
 */
const MAX_STREAM_TURN = 10;

/**
 * The longest timeout `node:vm` takes, in milliseconds
 */
const MAX_TIMEOUT = 2 ** 31 - 1;

/**
 * Length under which a text is parsed directly: `node:vm` would take longer than the parse, which cannot last
 */
const SHORT_MARKDOWN = 1024;

/**
 * A Markdown text of a client input takes too much work to parse
 */
export class MarkdownTooComplex extends BadRequest {
  /**
   * Create a new MarkdownTooComplex
   * @param reason - what is wrong with the text
   * @param attribute - the dotted path of the text in the input
   * @param shared - it is refused on what is left of the budget of the request: it can pass in a request of its own
   */
  constructor(
    readonly reason: string,
    readonly attribute?: string,
    readonly shared: boolean = false
  ) {
    super(attribute ? `${excerpt(attribute)}: ${reason}` : reason);
  }

  /**
   * Run the sanitization of a text, and name its attribute when it is refused
   * @param attribute - gives the dotted path of the text in the input
   * @param sanitize - the sanitization
   * @returns the sanitized text
   */
  static async at<T>(attribute: string | undefined, sanitize: () => Promise<T>): Promise<T> {
    try {
      return await sanitize();
    } catch (err) {
      throw atMarkdownAttribute(err, attribute);
    }
  }
}

/**
 * The clock stopped the parse of a Markdown text that the estimate accepts: the server is slow, the text is not wrong.
 * The same request can pass later
 */
export class MarkdownTimeout extends InputTimeout {
  /**
   * Create a new MarkdownTimeout
   * @param reason - what took too long
   * @param attribute - the dotted path of the text in the input
   */
  constructor(
    readonly reason: string,
    readonly attribute?: string
  ) {
    super(attribute ? `${excerpt(attribute)}: ${reason}` : reason);
  }
}

/**
 * Name the attribute of a Markdown text that was not parsed
 * @param err - what the sanitization threw
 * @param attribute - the dotted path of the text in the input
 * @returns the same error with the attribute, any other error as it is
 */
export function atMarkdownAttribute(err: unknown, attribute: string | undefined): unknown {
  if (err instanceof MarkdownTooComplex) return new MarkdownTooComplex(err.reason, attribute, err.shared);
  if (err instanceof MarkdownTimeout) return new MarkdownTimeout(err.reason, attribute);
  return err;
}

/**
 * What the Markdown texts of a request can take to parse, all together
 */
export class MarkdownBudget {
  /**
   * The characters of one text
   */
  private readonly maxLength: number = getInputLimit("maxMarkdownLength", DEFAULT_MAX_MARKDOWN_LENGTH);
  /**
   * What the other limits are multiplied by: a request can hold several short texts, so a lower length keeps them
   */
  private readonly scale: number = Math.max(1, this.maxLength / DEFAULT_MAX_MARKDOWN_LENGTH);
  /**
   * The work left, in the units of `measureMarkdown`
   */
  private work: number = MAX_MARKDOWN_WORK * this.scale;
  /**
   * The milliseconds the texts can take
   */
  private readonly maxTime: number = Math.min(MAX_TIMEOUT, Math.ceil(MAX_MARKDOWN_TIME * this.scale));
  /**
   * The milliseconds left
   */
  private time: number = this.maxTime;
  /**
   * What the validation of the inputs of the request can take, apart from the Markdown texts
   */
  readonly validation: ValidationBudget = new ValidationBudget();

  /**
   * Whether the request already parsed a text: the next ones have less than the whole budget
   * @returns true when it did
   */
  get spent(): boolean {
    return this.work < MAX_MARKDOWN_WORK * this.scale;
  }

  /**
   * Parse a text, unless it takes too much
   *
   * It is refused before the parse on what it holds, so the answer is always the same. The clock only covers what the
   * estimate misses.
   * @param value - the text
   * @param parse - the synchronous parser
   * @returns what the parser returns
   * @throws MarkdownTooComplex when the text, or the request with it, takes too much
   * @throws MarkdownTimeout when the clock expires first
   */
  parse<T>(value: string, parse: (value: string) => T): T {
    if (value.length > this.maxLength) {
      throw new MarkdownTooComplex(`Markdown is longer than ${this.maxLength} characters`);
    }
    const { depth, work, memory } = measureMarkdown(value, MAX_MARKDOWN_DEPTH);
    if (depth > MAX_MARKDOWN_DEPTH) {
      throw new MarkdownTooComplex(`Markdown nests more than ${MAX_MARKDOWN_DEPTH} block quotes and lists on a line`);
    }
    if (work > MAX_MARKDOWN_WORK * this.scale || memory > MAX_MARKDOWN_MEMORY * this.scale) {
      throw new MarkdownTooComplex("Markdown has too many lists, lines or delimiters");
    }
    // Nothing is spent by a text that is refused: the next ones of the request can still be parsed
    if (work > this.work) {
      throw new MarkdownTooComplex("The Markdown texts of the request are too long to parse together", undefined, true);
    }
    this.work -= work;
    // A timeout of `node:vm` is a positive integer
    const timeout = Math.ceil(this.time);
    if (timeout <= 0) {
      throw this.outOfTime();
    }
    const start = performance.now();
    try {
      return value.length < SHORT_MARKDOWN
        ? parse(value)
        : runWithin(
            timeout,
            () => parse(value),
            () => this.outOfTime()
          );
    } finally {
      this.time -= performance.now() - start;
    }
  }

  /**
   * The part of the budget that is spent
   * @returns 0 when nothing was parsed nor validated with a clock, 1 or a little more when nothing is left
   */
  get usage(): number {
    const parsed = Math.max(1 - this.work / (MAX_MARKDOWN_WORK * this.scale), 1 - this.time / this.maxTime);
    return Math.max(parsed, this.validation.usage);
  }

  /**
   * The error of a request without time left
   * @returns the error
   */
  private outOfTime(): MarkdownTimeout {
    // The timer can expire a fraction of a millisecond early
    this.time = 0;
    return new MarkdownTimeout(`The Markdown texts of the request take more than ${this.maxTime} ms to parse`);
  }
}

// Test are transpiling and creating several instances of this file
const webdaProcess = process as NodeJS.Process & { webdaMarkdownBudgets?: WeakMap<object, MarkdownBudget> };
webdaProcess.webdaMarkdownBudgets ??= new WeakMap<object, MarkdownBudget>();
const budgets: WeakMap<object, MarkdownBudget> = webdaProcess.webdaMarkdownBudgets;

/**
 * The budget of the request a context runs
 * @param context - the context
 * @returns the budget, created on first use; a new one each time for a global context, which outlives the requests
 */
export function getMarkdownBudget(context: object): MarkdownBudget {
  if ((context as Partial<Context>).isGlobalContext?.()) {
    return new MarkdownBudget();
  }
  let budget = budgets.get(context);
  if (!budget) {
    budget = new MarkdownBudget();
    budgets.set(context, budget);
  }
  return budget;
}

/**
 * Make a context spend the Markdown budget of another one: the context of an operation run for a wider client request
 * @param context - the context of the operation
 * @param parent - the context of the client request
 */
export function shareMarkdownBudget(context: object, parent: object): void {
  budgets.set(context, getMarkdownBudget(parent));
}

/**
 * Give a context a new Markdown budget: a context that outlives a request (a subscription) starts another unit of work
 * @param context - the context
 */
export function renewMarkdownBudget(context: object): void {
  budgets.delete(context);
}

/**
 * The pace at which the messages of a streamed input are sanitized
 *
 * Each message has the budget of a request, so the same text is accepted or refused on every transport, however long the
 * stream lasts. A stream that spends more than one budget per {@link MARKDOWN_STREAM_PERIOD} is slowed down: its next
 * message waits until what the previous ones spent is earned back.
 */
export class MarkdownPace {
  /**
   * Milliseconds all the streams kept the event loop since its last turn
   */
  private static busy: number = 0;
  /**
   * The last turn asked: one stream runs in each
   */
  private static turns: Promise<void> = Promise.resolve();
  /**
   * The budgets earned and not spent, one at most; negative while the next message has to wait
   */
  private available: number = 1;
  /**
   * When `available` was computed
   */
  private updated: number = performance.now();
  /**
   * Milliseconds the messages of a client that closed its stream can still wait, all together
   */
  private grace: number = MARKDOWN_STREAM_PERIOD;

  /**
   * Create the pace of a stream
   * @param context - the context of the call, whose budget is renewed for each message
   * @param queue - the queue the messages come from
   */
  constructor(
    private readonly context: object & { isCancelled?: boolean },
    private readonly queue: Pick<AsyncQueue<unknown>, "sleep"> = new AsyncQueue()
  ) {
    renewMarkdownBudget(context);
  }

  /**
   * Sanitize a message once it can be, with a new budget
   *
   * What the operation itself spent with the context since the last message counts too.
   * @param sanitize - the sanitization of the message
   * @returns what it returns
   * @throws OperationCancelledError when the client is gone, instead of a wait that lasts
   */
  async run<T>(sanitize: () => Promise<T>): Promise<T> {
    const now = performance.now();
    const earned = this.available + (now - this.updated) / MARKDOWN_STREAM_PERIOD;
    const spent = budgets.get(this.context)?.usage ?? 0;
    this.available = Math.min(1, earned) - spent;
    this.updated = now;
    if (spent > 0) renewMarkdownBudget(this.context);
    await this.queue.sleep(0);
    if (this.available < 0) {
      await this.wait(Math.ceil(-this.available * MARKDOWN_STREAM_PERIOD));
      await this.nextTurn();
    } else if (MarkdownPace.busy > MAX_STREAM_TURN) {
      await this.nextTurn();
    }
    const start = performance.now();
    try {
      return await sanitize();
    } finally {
      MarkdownPace.busy += performance.now() - start;
    }
  }

  /**
   * Wait until what was spent is earned back
   * @param ms - the milliseconds it takes
   */
  private async wait(ms: number): Promise<void> {
    if (this.context.isCancelled) {
      if (ms > this.grace) throw new OperationCancelledError();
      this.grace -= ms;
    }
    await this.queue.sleep(ms);
  }

  /**
   * Let the event loop turn, a time for each stream that asks: the waits that end together would run in one piece
   */
  private async nextTurn(): Promise<void> {
    await (MarkdownPace.turns = MarkdownPace.turns.then(() => new Promise(resolve => setImmediate(resolve))));
    MarkdownPace.busy = 0;
    // The queue may have been cut meanwhile
    await this.queue.sleep(0);
  }
}
