import type { Mailer } from "../services/mailer";
import { helper } from "../services/helper";
import { Reporter } from '../services/reporter.js';

export * from "../services/mailer";

export type LazyReporter = import("../services/reporter.js").Reporter;

export async function notify(mailer: Mailer, reporter: Reporter) {
  const { Reporter: Lazy } = await import(`../services/reporter`);
  return [mailer, reporter, Lazy, helper()];
}
