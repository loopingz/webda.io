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
 * @param choices - each time both wait: 0 to go on with the same task, 1 to switch. Completed with 0
 * @param maxSwitches - number of switches after which the tasks run to their end
 * @returns the choices made, and the task of each step
 */
async function run(
  tasks: (() => Promise<unknown>)[],
  choices: number[],
  maxSwitches: number
): Promise<{ made: number[]; order: string }> {
  let last = 0;
  let switches = 0;
  let order = "";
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
      task = last;
      if (switches < maxSwitches) {
        const choice = choices[made.length] ?? 0;
        made.push(choice);
        if (choice) {
          task = 1 - last;
          switches++;
        }
      }
    }
    last = task;
    order += task;
    const go = waiting[task]!;
    waiting[task] = undefined;
    next(task);
    go();
  }
  const failed = (await all).find(result => result.status === "rejected");
  if (failed) throw (failed as PromiseRejectedResult).reason;
  return { made, order };
}

/**
 * Run two tasks once for every order their storage operations can have
 * @param prepare - put the storage in its initial state, returns the tasks
 * @param check - verify the state after the tasks, `order` is the task of each step
 * @param maxSwitches - only the orders that switch at most this number of times between tasks that could go on
 * @returns the number of orders
 */
export async function everyOrder(
  prepare: () => Promise<(() => Promise<unknown>)[]>,
  check: (order: string) => Promise<void>,
  maxSwitches: number = Infinity
): Promise<number> {
  let choices: number[] | undefined = [];
  let count = 0;
  while (choices) {
    const { made, order }: { made: number[]; order: string } = await run(await prepare(), choices, maxSwitches);
    await check(order);
    count++;
    const next = made.lastIndexOf(0);
    choices = next < 0 ? undefined : [...made.slice(0, next), 1];
  }
  return count;
}

/**
 * Make the reads and the writes of a repository wait for the turn of the current task, before and after
 * @param repository - the repository
 * @returns the repository
 */
export function takeTurns<T extends object>(repository: T): T {
  for (const name of ["get", "patch", "update"]) {
    const original = (repository as any)[name].bind(repository);
    (repository as any)[name] = async (...args: unknown[]) => {
      await turn();
      const result = await original(...args);
      await turn();
      return result;
    };
  }
  return repository;
}
