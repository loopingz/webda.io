import { randomUUID } from "node:crypto";
import { rawOf, type Model } from "@webda/models";
import { runAsSystem } from "../contexts/execution.js";
import { isConditionFailure } from "../utils/throttle.js";

/** A behavior whose writes are ordered: each one is refused when another one happened since it was read */
export interface RevisedBehavior {
  /** Changed by every write, never output */
  __revision?: string;
}

/**
 * Write a behavior of a stored object, only if nothing wrote it since it was read
 * @param owner - the object holding the behavior
 * @param attribute - the attribute of the behavior
 * @param behavior - the behavior
 * @param write - writes it when an attribute of the stored object still holds a value
 * @returns false when the behavior was written since it was read: nothing changed in the store
 */
export async function writeRevised(
  owner: Model,
  attribute: string,
  behavior: RevisedBehavior,
  write: (field: string, expected: string | undefined) => Promise<unknown>
): Promise<boolean> {
  const read = behavior.__revision;
  behavior.__revision = randomUUID();
  try {
    await runAsSystem(() => write(`${attribute}.__revision`, read));
  } catch (err) {
    behavior.__revision = read;
    if (isConditionFailure(err)) {
      return false;
    }
    throw err;
  }
  // A repository that keeps objects in memory gave the behavior another parent
  (rawOf(owner) as any).__hydrateBehaviors?.();
  return true;
}
