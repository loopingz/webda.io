import { MarkdownBudget } from "../contexts/markdownbudget.js";

/**
 * Run with a clock of the Markdown budgets that cannot expire: only the estimate refuses a text, whatever the speed of
 * the machine
 * @param callback - what to run
 * @returns what the callback returns
 */
export function withoutMarkdownClock<T>(callback: () => T | Promise<T>): Promise<T> {
  // The longest timeout of `node:vm`
  return withMarkdownClock(2 ** 31 - 1, callback);
}

/**
 * Run with a clock of the Markdown budgets that already expired, as on a server too busy to parse anything
 * @param callback - what to run
 * @returns what the callback returns
 */
export function withExpiredMarkdownClock<T>(callback: () => T | Promise<T>): Promise<T> {
  return withMarkdownClock(0, callback);
}

/**
 * Run with another time left in the Markdown budgets
 * @param time - the milliseconds left for each text
 * @param callback - what to run
 * @returns what the callback returns
 */
async function withMarkdownClock<T>(time: number, callback: () => T | Promise<T>): Promise<T> {
  const { parse } = MarkdownBudget.prototype;
  MarkdownBudget.prototype.parse = function parseWithClock(this: MarkdownBudget, ...args: Parameters<typeof parse>) {
    this["time"] = time;
    return parse.apply(this, args);
  } as typeof parse;
  try {
    return await callback();
  } finally {
    MarkdownBudget.prototype.parse = parse;
  }
}
