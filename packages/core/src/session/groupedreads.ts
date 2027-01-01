import { GET_MANY_SIZE } from "@webda/models";
import { randomInt } from "node:crypto";

/**
 * For how long (ms) the first read of a group may last, and the ones that look for the key at fault
 */
const GROUP_TIMEOUT = 5000;
const RETRY_TIMEOUT = 1000;

/**
 * Most reads of a call that are waited for at the same time
 */
const PARALLEL = 4;

/**
 * Failures in a row after which single keys are read, to tell bad keys from a store that is down, and after which
 * nothing more is read
 */
const SUSPECT = 4;
const DOWN = 8;

/**
 * Wait for an answer
 * @param ask - asks
 * @param timeout - longest wait (ms)
 * @returns the answer
 * @throws Error when it does not come
 */
export async function inTime<R>(ask: () => Promise<R>, timeout: number): Promise<R> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      ask(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`No answer after ${timeout}ms`)), timeout);
        timer.unref();
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Shuffle keys
 * @param keys - left as they are
 * @returns the same keys in a random order
 */
function shuffle(keys: string[]): string[] {
  const shuffled = [...keys];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

/**
 * Read keys by groups: a key that cannot be read does not fail the others
 *
 * A group that fails, or is too slow, is read again in halves, after the groups not read yet. Once the store looks
 * down, the keys left fail without being read. The order is random, so that these are not the same ones at each call.
 * @param keys - what to read, without duplicates
 * @param load - reads some of the keys, in the same order
 * @returns the answer for each key, available as soon as its group is read
 */
export function readInGroups<V>(keys: string[], load: (keys: string[]) => Promise<V[]>): Map<string, Promise<V>> {
  const answers = new Map<string, Promise<V>>();
  const pending = new Map<string, { resolve: (value: V) => void; reject: (error: unknown) => void }>();
  for (const key of keys) {
    const answer = new Promise<V>((resolve, reject) => pending.set(key, { resolve, reject }));
    // It may be asked for later, or never
    answer.catch(() => {});
    answers.set(key, answer);
  }
  const queue: { keys: string[]; timeout: number }[] = [];
  const order = shuffle(keys);
  for (let i = 0; i < order.length; i += GET_MANY_SIZE) {
    queue.push({ keys: order.slice(i, i + GET_MANY_SIZE), timeout: GROUP_TIMEOUT });
  }
  let failures = 0;
  let error: unknown;
  const work = async () => {
    while (queue.length) {
      const task = queue.shift()!;
      const group = task.keys;
      if (failures >= DOWN) {
        group.forEach(key => pending.get(key)?.reject(error));
        continue;
      }
      if (failures >= SUSPECT && group.length > 1) {
        queue.unshift({ keys: group.splice(1), timeout: task.timeout });
        task.timeout = RETRY_TIMEOUT;
      }
      try {
        const values = await inTime(async () => load(group), task.timeout);
        failures = 0;
        group.forEach((key, i) => pending.get(key)?.resolve(values[i]));
      } catch (err) {
        failures++;
        error = err ?? new Error("Cannot read the store");
        if (group.length === 1) {
          pending.get(group[0])?.reject(error);
        } else {
          const half = Math.ceil(group.length / 2);
          queue.push(
            { keys: group.slice(0, half), timeout: RETRY_TIMEOUT },
            { keys: group.slice(half), timeout: RETRY_TIMEOUT }
          );
        }
      }
    }
  };
  for (let i = 0; i < PARALLEL; i++) {
    void work();
  }
  return answers;
}
