import type { Mailer } from "../services/mailer.service";
import { helper } from "../services/helper";
import { Reporter } from '../services/reporter.service.js';

export * from "../services/mailer.service";

export type LazyReporter = import("../services/reporter.service.js").Reporter;

export async function notify(mailer: Mailer, reporter: Reporter) {
  const { Reporter: Lazy } = await import(`../services/reporter.service`);
  return [mailer, reporter, Lazy, helper()];
}
