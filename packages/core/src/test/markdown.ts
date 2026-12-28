import { MarkdownBudget } from "../contexts/markdownbudget.js";

/**
 * Run with a clock of the Markdown budgets that cannot expire: only the estimate refuses a text, whatever the speed of
 * the machine
 * @param callback - what to run
 * @returns what the callback returns
 */
export async function withoutMarkdownClock<T>(callback: () => T | Promise<T>): Promise<T> {
  const { parse } = MarkdownBudget.prototype;
  MarkdownBudget.prototype.parse = function parseWithoutClock(this: MarkdownBudget, ...args: any[]) {
    // The longest timeout of `node:vm`
    this["time"] = 2 ** 31 - 1;
    return parse.apply(this, args);
  } as typeof parse;
  try {
    return await callback();
  } finally {
    MarkdownBudget.prototype.parse = parse;
  }
}
