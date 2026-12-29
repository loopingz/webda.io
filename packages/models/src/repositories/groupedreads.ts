import type { Repository } from "./repository.js";

/**
 * Reads of a repository asked in the same tick and in the same scope
 */
interface ReadGroup {
  /**
   * What the callers share, see {@link setReadGroupScope}
   */
  scope: readonly unknown[];
  /**
   * The key of each caller
   */
  keys: unknown[];
  /**
   * The object of each caller, undefined for one to read alone
   */
  objects: Promise<unknown[]>;
}

/**
 * The groups still open, by repository
 */
const groups = new WeakMap<object, ReadGroup[]>();
/**
 * The repositories whose reads are never grouped
 */
const ungrouped = new WeakSet<object>();

let scopeOf: (() => readonly unknown[]) | undefined;

/**
 * Set what two reads must share to be grouped (`@webda/core` does: the execution context and the transaction)
 *
 * A group is read where its first caller asked: the values are compared one by one, with `===`.
 * @param scope - returns the values of the current caller, undefined to group every read of a repository
 */
export function setReadGroupScope(scope?: () => readonly unknown[]): void {
  scopeOf = scope;
}

/**
 * Turn on or off the grouping of the reads of a repository
 *
 * Off, every `get()` of a link or of a reference is its own read of the store, as `repository.get()` is.
 * @param repository - the repository, as `useRepository()` returns it
 * @param enabled - false to read one by one
 */
export function setReadGrouping(repository: Repository<any>, enabled: boolean): void {
  if (enabled) {
    ungrouped.delete(repository);
  } else {
    ungrouped.add(repository);
  }
}

/**
 * Whether the reads of a repository are grouped
 * @param repository - the repository
 * @returns false when it was turned off, or when the repository cannot read several keys
 */
export function hasReadGrouping(repository: Repository<any>): boolean {
  return !ungrouped.has(repository) && typeof repository.getMany === "function";
}

/**
 * Run once the callers of this tick have asked: after the promise jobs already queued
 * @param run - what to run
 */
function afterTick(run: () => void): void {
  const { nextTick } = (globalThis as { process?: { nextTick?: (callback: () => void) => void } }).process ?? {};
  queueMicrotask(() => (nextTick ? nextTick(run) : setTimeout(run, 0)));
}

/**
 * Find the open group of the caller, or open one
 * @param repository - the repository
 * @returns the group
 */
function join(repository: Repository<any>): ReadGroup {
  const scope = scopeOf?.() ?? [];
  let open = groups.get(repository);
  if (!open) {
    groups.set(repository, (open = []));
  }
  let group = open.find(
    ({ scope: other }) => other.length === scope.length && other.every((value, i) => value === scope[i])
  );
  if (!group) {
    const opened: ReadGroup = { scope, keys: [], objects: undefined as never };
    opened.objects = new Promise(resolve =>
      afterTick(() => {
        open.splice(open.indexOf(opened), 1);
        // A read alone stays the one of get()
        resolve(
          opened.keys.length > 1 ? Promise.resolve(opened.keys).then(keys => repository.getMany(keys as any[])) : []
        );
      })
    );
    open.push((group = opened));
  }
  return group;
}

/**
 * Read an object by its primary key, with the other reads of its repository asked in the same tick
 *
 * Answers and fails as `repository.get()`: the reads become one `getMany`, and the one that finds nothing, or whose
 * group could not be read, is done again alone with `get()`. Each caller gets its own object.
 * @param repository - the repository
 * @param primaryKey - the primary key
 * @returns the object
 * @throws ModelNotFoundError when it does not exist
 */
export async function groupedGet(repository: Repository<any>, primaryKey: unknown): Promise<any> {
  if (!hasReadGrouping(repository) || !isKey(repository, primaryKey)) {
    return repository.get(primaryKey as any);
  }
  const group = join(repository);
  const index = group.keys.push(primaryKey) - 1;
  let found: any;
  try {
    found = (await group.objects)[index];
  } catch {
    // Read below: each caller gets the error of its own read
  }
  return found ?? repository.get(primaryKey as any);
}

/**
 * Whether a key can be read with others: a key that a repository refuses fails its own read only
 * @param repository - the repository
 * @param primaryKey - the primary key
 * @returns false for a key the repository refuses
 */
function isKey(repository: Repository<any>, primaryKey: unknown): boolean {
  const { checkKey } = repository as { checkKey?: (primaryKey: unknown) => unknown };
  try {
    checkKey?.call(repository, primaryKey);
    return true;
  } catch {
    return false;
  }
}
