import { scanBudget, WebdaError } from "@webda/core";
import { keyOrderPaging, WEBDA_TEST } from "@webda/models";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ValkeyClient } from "./connection.js";

/**
 * What one operation of a repository sees of a table, and what it wants to write to it
 */
interface TableView {
  /** Every field of the table is in `loaded` */
  full: boolean;
  /** Fields read from the server, null for the ones it does not have */
  loaded: Map<string, string | null>;
  /** Fields the operation was told are missing, without asking the server */
  assumed: Set<string>;
  /** Fields the operation writes, null for the ones it deletes */
  writes: Map<string, string | null>;
  /** The operation lists the table: it runs again with every field */
  needsAll: boolean;
}

/**
 * Create a view
 * @param loaded - fields read from the server
 * @param full - whether they are every field of the table
 * @returns the view
 */
function newView(loaded: Map<string, string | null> = new Map(), full: boolean = false): TableView {
  return { full, loaded, assumed: new Set(), writes: new Map(), needsAll: false };
}

/**
 * Thrown to an operation that lists a table whose fields are not all loaded: it stops there and runs again
 */
class FullTableNeeded extends Error {}

/**
 * Checks that the fields an operation read are unchanged, then writes its changes: nothing is written otherwise
 *
 * ARGV: the number of checks, then three values for each check and each write: the field, `1` for a value or `0` for
 * no field, and the value
 */
const COMMIT = `
local n = tonumber(ARGV[1])
local i = 2
for _ = 1, n do
  local current = redis.call('HGET', KEYS[1], ARGV[i])
  if ARGV[i + 1] == '1' then
    if current ~= ARGV[i + 2] then return 0 end
  elseif current then
    return 0
  end
  i = i + 3
end
while i <= #ARGV do
  if ARGV[i + 1] == '1' then
    redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 2])
  else
    redis.call('HDEL', KEYS[1], ARGV[i])
  end
  i = i + 3
end
return 1
`;

/**
 * The fields of a table as a map, for the code that runs inside an operation
 */
class TableMap extends Map<string, string> {
  /** The fields are listed by name: a page of a query continues after the last field of the one before */
  readonly placeOf = keyOrderPaging.placeOf;
  /** See {@link placeOf} */
  readonly after = keyOrderPaging.after;

  /**
   * Create the map of a table
   * @param views - gives the view of the running operation
   */
  constructor(private readonly views: AsyncLocalStorage<TableView>) {
    super();
  }

  /**
   * The view of the running operation
   * @returns the view
   * @throws CodeError outside an operation
   */
  private view(): TableView {
    const view = this.views.getStore();
    if (!view) {
      throw new WebdaError.CodeError("VALKEY_NO_OPERATION", "A Valkey table is only read by its repositories");
    }
    return view;
  }

  /**
   * @override
   */
  get(key: string): string | undefined {
    const view = this.view();
    if (view.writes.has(key)) return view.writes.get(key) ?? undefined;
    if (view.loaded.has(key)) return view.loaded.get(key) ?? undefined;
    if (!view.full) view.assumed.add(key);
    return undefined;
  }

  /**
   * @override
   */
  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  /**
   * @override
   */
  set(key: string, value: string): this {
    this.view().writes.set(key, value);
    return this;
  }

  /**
   * @override
   */
  delete(key: string): boolean {
    const existed = this.has(key);
    this.view().writes.set(key, null);
    return existed;
  }

  /**
   * @override
   */
  clear(): void {
    for (const key of this.keys()) {
      this.delete(key);
    }
  }

  /**
   * The fields of the table, sorted so that the pages of a query follow each other
   * @override
   */
  keys(): MapIterator<string> {
    const view = this.view();
    if (!view.full) {
      view.needsAll = true;
      throw new FullTableNeeded();
    }
    const keys = new Set<string>();
    for (const [key, value] of [...view.loaded, ...view.writes]) {
      if (value === null) keys.delete(key);
      else keys.add(key);
    }
    return [...keys].sort().values();
  }

  /**
   * @override
   */
  [Symbol.iterator](): MapIterator<[string, string]> {
    return [...this.keys()].map(key => [key, this.get(key)!] as [string, string]).values();
  }
}

/**
 * A Valkey hash shared by the repositories of a store: one field for each object, holding its JSON
 *
 * A repository is the in-memory one. Each of its operations runs on its own view of the hash: it first runs without
 * any field, which tells the ones it reads; they are fetched and it runs again. Its writes are then sent with the values
 * it read, in a script that writes nothing when one of them changed: the operation runs again on the new values. So a
 * read-modify-write is atomic across the instances of an application, without a lock.
 *
 * An operation that lists the table (queries, bulk statements) reads the whole hash.
 */
export class ValkeyTable {
  /** The view of the running operation */
  private readonly views = new AsyncLocalStorage<TableView>();
  /** The storage to give to the repositories */
  readonly storage: Map<string, string> = new TableMap(this.views);
  /** Proxies of the repositories */
  private readonly shared = new WeakMap<object, object>();
  /** The operations of this process that lost a write wait for each other, not to lose again to one another */
  private turn: Promise<void> = Promise.resolve();
  /** The table was reported as larger than what a client query reads */
  private reported = false;

  /**
   * Create a table
   * @param client - gives the connection
   * @param key - gives the key of the hash
   * @param maxRetries - gives how many times an operation runs again when another writer changed what it read
   * @param warn - logs a warning
   */
  constructor(
    private readonly client: () => ValkeyClient,
    private readonly key: () => string,
    private readonly maxRetries: () => number,
    private readonly warn: (message: string) => void
  ) {}

  /**
   * Read fields
   * @param keys - the fields
   * @returns their values, null for the ones the table does not have
   */
  protected async read(keys: string[]): Promise<Map<string, string | null>> {
    const loaded = new Map<string, string | null>();
    if (keys.length) {
      const values = await this.client().hmget(this.key(), ...keys);
      keys.forEach((key, index) => loaded.set(key, values[index]));
    }
    return loaded;
  }

  /**
   * A view for another run of an operation
   * @param view - the view of the run before
   * @returns a view with the current values of what that run read and wrote, or of the whole table
   */
  protected async refresh(view: TableView): Promise<TableView> {
    if (view.full || view.needsAll) {
      const fields = new Map(Object.entries(await this.client().hgetall(this.key())));
      const limits = scanBudget()?.limits;
      // The budget of a client query counts the objects evaluated: it cannot bound the read of the hash
      if (limits && fields.size > limits.maxItems && !this.reported) {
        this.reported = true;
        this.warn(
          `The table '${this.key()}' holds ${fields.size} objects, more than a client query reads (${limits.maxItems}): ` +
            "each page of a query reads them all and an ORDER BY is refused. Move the models that clients query to a database"
        );
      }
      return newView(fields, true);
    }
    return newView(await this.read([...new Set([...view.loaded.keys(), ...view.assumed, ...view.writes.keys()])]));
  }

  /**
   * Write the changes of an operation, if what it read is unchanged
   * @param view - the view of the operation
   * @returns false when another writer changed a field it read: nothing is written
   */
  protected async commit(view: TableView): Promise<boolean> {
    // Without every field, a field that was not read is written whatever it holds
    const read = [...view.writes.keys()].filter(key => view.full || view.loaded.has(key));
    const checked = new Set([...read, ...view.assumed]);
    const args: string[] = [checked.size.toString()];
    const add = (key: string, value: string | null | undefined) =>
      args.push(key, typeof value === "string" ? "1" : "0", value ?? "");
    checked.forEach(key => add(key, view.loaded.get(key)));
    view.writes.forEach((value, key) => add(key, value));
    return (await this.client().eval(COMMIT, 1, this.key(), ...args)) === 1;
  }

  /**
   * Whether a run of an operation can be trusted: the fields it was told are missing are missing
   * @param view - the view of the run
   * @returns true when it can
   */
  protected async holds(view: TableView): Promise<boolean> {
    if (view.needsAll) return false;
    const values = await this.read([...view.assumed]);
    return [...values.values()].every(value => value === null);
  }

  /**
   * Run an operation until its result can be trusted and its writes are in the table
   * @param run - the operation, reading and writing the storage of this table
   * @param view - the view of its first run
   * @param first - its first run
   * @returns the result of the operation
   * @throws CodeError when other writers changed what the operation read at each of its runs
   */
  protected async settle<R>(run: () => R | Promise<R>, view: TableView, first: Promise<R>): Promise<R> {
    let pending: Promise<R> | undefined = first;
    let release: (() => void) | undefined;
    try {
      for (let conflicts = 0; conflicts <= this.maxRetries();) {
        let result: R | undefined;
        let failure: { error: unknown } | undefined;
        try {
          result = await (pending ?? this.views.run(view, async () => run()));
        } catch (error) {
          failure = { error };
        }
        pending = undefined;
        if (failure || !view.writes.size) {
          if (await this.holds(view)) {
            if (failure) throw failure.error;
            return result as R;
          }
        } else if (!view.needsAll && (await this.commit(view))) {
          return result as R;
        } else if (++conflicts === 1) {
          const before = this.turn;
          this.turn = new Promise(resolve => (release = resolve));
          await before;
        } else {
          // Another process wins each time when both write at the same pace
          await new Promise(resolve => setTimeout(resolve, Math.random() * Math.min(2 ** conflicts, 64)));
        }
        view = await this.refresh(view);
      }
    } finally {
      release?.();
    }
    throw new WebdaError.CodeError("VALKEY_CONFLICT", `Too many concurrent writes on the table '${this.key()}'`);
  }

  /**
   * Call a method of a repository as an operation on this table
   * @param target - the repository
   * @param method - the method
   * @param args - its arguments
   * @returns what the method returns, a promise when it does
   * @throws CodeError when a method that is not asynchronous uses the table
   */
  protected call(target: object, method: (...args: any[]) => any, args: any[]): any {
    const view = newView();
    const run = () => method.apply(target, args);
    let result: any;
    try {
      result = this.views.run(view, run);
    } catch (err) {
      if (!view.needsAll && !view.assumed.size) throw err;
      result = undefined;
    }
    if (typeof result?.then === "function") {
      return this.settle(run, view, result).then(value => this.shareResult(target, value));
    }
    if (view.needsAll || view.assumed.size || view.writes.size) {
      throw new WebdaError.CodeError("VALKEY_SYNCHRONOUS", "A Valkey table is only used by asynchronous methods");
    }
    return this.shareResult(target, result);
  }

  /**
   * Keep the repositories a method returns on this table: itself, or a view of it
   * @param target - the repository
   * @param result - what its method returned
   * @returns the shared repository, or the result as it is
   */
  protected shareResult(target: object, result: any): any {
    const repository =
      result !== null && typeof result === "object" && (result === target || target.isPrototypeOf(result));
    return repository ? this.share(result) : result;
  }

  /**
   * Empty the table
   */
  async clean(): Promise<void> {
    await this.client().del(this.key());
  }

  /**
   * Make each asynchronous method of a repository an operation on this table
   * @param repository - an in-memory repository on the {@link storage} of this table
   * @returns the repository to use
   */
  share<R extends object>(repository: R): R {
    let proxy = this.shared.get(repository) as R | undefined;
    if (proxy) return proxy;
    const wrappers = new WeakMap<object, (...args: any[]) => any>();
    proxy = new Proxy(repository, {
      get: (target, property, receiver) => {
        if (property === WEBDA_TEST) {
          return { clear: () => this.clean() };
        }
        const value: any = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        // A generator calls the methods of the repository between its values: each of them is an operation
        if (Object.prototype.toString.call(value) === "[object AsyncGeneratorFunction]") {
          return (...args: any[]) => value.apply(receiver, args);
        }
        if (receiver !== proxy) {
          // An object made from the repository to change some of its methods: the operation runs with them
          const changed = Object.create(target, Object.getOwnPropertyDescriptors(receiver));
          return (...args: any[]) => this.call(changed, value, args);
        }
        let wrapper = wrappers.get(value);
        if (!wrapper) {
          wrapper = (...args: any[]) => this.call(target, value, args);
          wrappers.set(value, wrapper);
        }
        return wrapper;
      }
    });
    this.shared.set(repository, proxy);
    return proxy;
  }
}
