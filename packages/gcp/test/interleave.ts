import { AsyncLocalStorage } from "node:async_hooks";

const turns = new AsyncLocalStorage<() => Promise<void>>();

/**
 * Wait for the turn of the current task: to call at the start of every operation of a fake storage
 */
export async function turn(): Promise<void> {
  await turns.getStore()?.();
}

/**
 * Run two tasks with the operations of their fake storage in one order
 * @param tasks - the tasks
 * @param choices - task to let go each time both wait, completed with 0
 * @returns the choices made
 */
async function run(tasks: (() => Promise<unknown>)[], choices: number[]): Promise<number[]> {
  const made: number[] = [];
  const waiting: ((() => void) | undefined)[] = [];
  const paused: Promise<void>[] = [];
  const pause: (() => void)[] = [];
  const next = (i: number) => (paused[i] = new Promise<void>(resolve => (pause[i] = resolve)));
  const results = tasks.map((task, i) => {
    next(i);
    const wait = () =>
      new Promise<void>(resolve => {
        waiting[i] = resolve;
        pause[i]();
      });
    return turns.run(wait, () => task().finally(() => pause[i]()));
  });
  const all = Promise.allSettled(results);
  for (;;) {
    await Promise.all(paused);
    const ready = tasks.map((_, i) => i).filter(i => waiting[i]);
    if (!ready.length) break;
    let task = ready[0];
    if (ready.length > 1) {
      task = choices[made.length] ?? 0;
      made.push(task);
    }
    const go = waiting[task]!;
    waiting[task] = undefined;
    next(task);
    go();
  }
  const failed = (await all).find(result => result.status === "rejected");
  if (failed) throw (failed as PromiseRejectedResult).reason;
  return made;
}

/**
 * Run two tasks once for every order their storage operations can have
 * @param prepare - put the storage in its initial state, returns the tasks
 * @param check - verify the state after the tasks, `order` tells which task went first at each step
 * @returns the number of orders
 */
export async function everyOrder(
  prepare: () => Promise<(() => Promise<unknown>)[]>,
  check: (order: string) => Promise<void>
): Promise<number> {
  let choices: number[] | undefined = [];
  let count = 0;
  while (choices) {
    const made: number[] = await run(await prepare(), choices);
    await check(made.join(""));
    count++;
    const last = made.lastIndexOf(0);
    choices = last < 0 ? undefined : [...made.slice(0, last), 1];
  }
  return count;
}
