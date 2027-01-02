import {
  Operation,
  OperationContext,
  Service,
  ServiceParameters,
  WebdaError,
  InputTimeout,
  MarkdownTooComplex,
  ValidationTooComplex,
  assertFilterOnly,
  checkModelParent,
  checkModelLinks,
  checkModelPermission,
  getMarkdownBudget,
  checkModelReparent,
  checkParentPresence,
  createModel,
  getParentRelation,
  isInstanceRestricted,
  isModelRestricted,
  mergePermissionQuery,
  modelDTO,
  assertVisibleFields,
  serializeSubjectKey,
  parseSubjectKey,
  prepareCreateInput,
  useApplication,
  useModel,
  runWithScanBudget,
  ScanBudget,
  ScanLimitError,
  runWithQueryBudget,
  useModelId,
  useContext,
  useModelMetadata,
  useRepository,
  sanitizeModelInput,
  keepNestedProtected,
  sanitizeModelText,
  sanitizeQueryLiterals,
  sealContinuationToken,
  unsealContinuationToken,
  validateModelSchema,
  askCoreEvent,
  emitCoreEvent,
  isOperationCallEnabled,
  listOperationAuthorizers,
  maskArguments,
  getOperationRefusal,
  addOperationRenewal,
  renewOperationAccess,
  resolveDryRun,
  useInstanceStorage,
  waitCoreEvent
} from "@webda/core";
import type { OperationSubject, ReadOnly } from "@webda/core";
import { patch as applyDelta, VersioningBudget, VersioningError } from "@webda/versioning";
import { escape, QueryValidator } from "@webda/ql";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { SyncChange, type Tombstone } from "./syncchange.model.js";
import { isJsonValue, TombstoneGuard } from "./tombstone.js";
import { parseDuration } from "./duration.js";
import { BUSY, refId } from "../protocol/index.js";
import type {
  Mutation,
  MutationResult,
  PullResponse,
  PushResponse,
  SnapshotResponse,
  SyncedObject,
  SyncRef,
  SyncScope,
  WatchEvent
} from "../protocol/index.js";

/**
 * Parameters of the SyncService
 */
export class SyncServiceParameters extends ServiceParameters {
  /**
   * Models clients can sync; each must implement `Syncable`
   * @default []
   */
  models: string[];
  /**
   * How long change-log entries are kept, with what they hold of the deleted objects; older cursors trigger a resync
   * @default "30d"
   */
  retention: string;
  /**
   * How long a client syncs from its changes at most before it is made to resync: the time within which it drops an
   * object it was not told about, deleted or no longer readable. Each resync takes place at a random time in the
   * second half of the interval, so the clients do not resync together. At least 10 minutes: a client has to end its
   * snapshots before the next resync.
   * @default "1d"
   */
  resyncInterval: string;
  /**
   * Maximum scopes per request
   * @default 20
   */
  maxScopes: number;
  /**
   * Maximum length of a scope query
   * @default 1024
   */
  maxQueryLength: number;
  /**
   * Maximum change-log entries or objects returned per Sync.Pull / Sync.Snapshot page
   * @default 500
   */
  pageSize: number;
  /**
   * Maximum mutations accepted per Sync.Push request (clients batch with `pushBatchSize`, 100 by default)
   * @default 100
   */
  maxMutations: number;
  /**
   * Window re-read by the next pull, covering clock skew between servers
   * @default "5s"
   */
  overlap: string;
  /**
   * Debounce of the watch hints, in milliseconds
   * @default 250
   */
  watchDebounce: number;
  /**
   * Interval of the heartbeats yielded by an idle Sync.Watch, in milliseconds (0 disables them).
   * They let the transport notice a closed client and release the watcher.
   * @default 25000
   */
  watchKeepAlive: number;
}

/**
 * Return true when both have the same JSON representation
 * @param a - first value
 * @param b - second value
 * @returns true when both have the same JSON representation
 */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
}

/**
 * Copy a parsed JSON value without the keys that reach a prototype (`__proto__`, `constructor`, `prototype`), at
 * any depth: what the sanitization of the operation input removes, for a value read from the request body
 * @param value - the parsed JSON value
 * @returns the copy
 */
function withoutUnsafeKeys(value: any): any {
  if (Array.isArray(value)) {
    return value.map(withoutUnsafeKeys);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !["__proto__", "constructor", "prototype"].includes(key))
        .map(([key, item]) => [key, withoutUnsafeKeys(item)])
    );
  }
  return value;
}

/**
 * The methods of the model operations a sync stands for
 */
const MODEL_METHODS = ["modelCreate", "modelPatch", "modelUpdate", "modelDelete", "modelGet", "modelQuery"];

/**
 * The model operation of each kind of mutation: a patch is `<Model>.Patch`, `<Model>.Update` for a model that has none
 */
const MUTATION_METHODS: Record<string, string[]> = {
  create: ["modelCreate"],
  patch: ["modelPatch", "modelUpdate"],
  delete: ["modelDelete"]
};

/**
 * Error code of a mutation that passed every check and is not applied: its model operation runs dry
 */
const DRY_RUN = "DRY_RUN";

/**
 * What a request asked of the model operations: each of them is asked once for what does not depend on the input
 */
type OperationGate = {
  /**
   * The registered model operations, by synced model and method (`<model> <method>`)
   */
  ids: Map<string, string>;
  /**
   * The synced models a service registered operations for
   */
  exposed: Set<string>;
  /**
   * What each operation answered before the input: the error of a caller that may not call it
   */
  access: Map<string, Promise<Error | undefined>>;
  /**
   * Whether an authorizer decides on the input: only then is each mutation submitted to the authorizers
   */
  needsInput: boolean;
};

/**
 * How a mutation went through its model operation, for the events of that operation
 */
type MutationCall = {
  /**
   * The model operation the mutation stands for, undefined when no service registered one
   */
  operationId?: string;
  /**
   * What the operation would be called with, once known
   */
  arguments?: unknown[];
  /**
   * Why the mutation was not applied, when an error tells
   */
  error?: Error;
  /**
   * Whether a feature flag turns the operation off: as for a call, it is not a failure of the operation
   */
  disabled?: boolean;
  /**
   * Whether the operation runs dry
   */
  dry?: boolean;
  /**
   * Whether there is nothing to tell: the mutation was applied by a previous request, which sent its events, or it
   * deletes an object that is already gone
   */
  silent?: boolean;
};

/**
 * Deleted objects remembered between the `Delete` and `Deleted` events of a repository, at most
 */
const MAX_PENDING_DELETES = 1000;

/**
 * Shortest `resyncInterval`, in milliseconds
 */
const MIN_RESYNC_INTERVAL = 600000;

/**
 * Time between two warnings about a change log its store reads for each pull, in milliseconds
 */
const LOG_SCAN_WARNING_PERIOD = 3600000;

/**
 * Seq width: epoch milliseconds zero-padded to 15 digits
 */
const SEQ_WIDTH = 15;

/**
 * Sync service implementation
 * @WebdaModda SyncService
 *
 * Offline sync of models: maintains the `_rev` of the configured models, records every write in the
 * `SyncChange` log and exposes `Sync.Pull`, `Sync.Snapshot`, `Sync.Push` and `Sync.Watch`.
 */
export class SyncService extends Service<SyncServiceParameters> {
  /**
   * Emits "change" ({ model, key, seq }) when an entry is appended
   */
  protected changes = new EventEmitter().setMaxListeners(0);
  /**
   * Write payloads whose `_rev` was already set by the service
   */
  protected revved = new WeakSet<object>();
  /**
   * `_rev` increments the service issued itself (not logged again)
   */
  protected ownBumps = new WeakSet<object>();
  /**
   * The Sync.Push write in progress: only the events it raises carry its mutationId, and the first write of the
   * pushed object is conditioned on `rev`, the revision the mutation was checked against
   */
  protected pushContext = new AsyncLocalStorage<{
    id: string;
    mutationId: string;
    key?: string;
    rev?: any;
    logged?: boolean;
  }>();
  /**
   * Repositories whose writes are logged, and conditioned during a Sync.Push
   */
  protected hooked = new WeakSet<object>();
  /**
   * Objects being deleted, by reference id: what the tombstone keeps to tell who could read them
   */
  protected deleting = new Map<string, Tombstone>();
  /**
   * Accesses already reported as refused on the tombstones of a model
   */
  protected refusedWarned = new Set<string>();
  /**
   * What is left to apply the deltas of the Sync.Push in progress
   */
  protected deltaBudget = new AsyncLocalStorage<VersioningBudget>();
  /**
   * Instance id used in seq
   */
  protected instanceId = randomUUID().substring(0, 8);
  /**
   * Last ms
   */
  protected lastMs = 0;
  /**
   * Counter
   */
  protected counter = 0;
  /**
   * When {@link warnLogScan} last warned, for each kind of request, and when a push last told the log is too long
   */
  protected logScanWarned: { pull?: number; push?: number; tooLong?: number } = {};
  /**
   * Hourly retention pruning
   */
  protected pruneTimer?: NodeJS.Timeout;
  /**
   * Remove the repository listeners
   */
  protected unsubscribers: (() => void)[] = [];
  /**
   * Models already warned about bulk operations
   */
  protected bulkWarned = new Set<string>();

  /**
   * Refuse a resync interval that is too short
   * @returns this
   * @throws FatalInitError for an interval under the minimum
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(({ resyncInterval }) => {
      if (parseDuration(resyncInterval) < MIN_RESYNC_INTERVAL) {
        throw new WebdaError.FatalInitError(
          `SyncService: resyncInterval must be at least ${MIN_RESYNC_INTERVAL / 60000}m`
        );
      }
    });
    return this;
  }

  /**
   * Check the configured models, then hook their repositories
   * @returns this
   * @throws FatalInitError for a model that cannot be synced: its snapshots would be served
   */
  async init(): Promise<this> {
    await super.init();
    this.unsubscribers.splice(0).forEach(unsubscribe => unsubscribe());
    for (const id of this.parameters.models) {
      let model: any;
      try {
        model = useModel(id);
      } catch (err) {
        throw new WebdaError.FatalInitError(`SyncService: ${(err as Error).message}`, { cause: err });
      }
      const schema: any = useApplication().getSchema(id);
      if (schema && !schema.properties?._rev) {
        throw new WebdaError.FatalInitError(`SyncService: model ${id} must declare _rev (implement Syncable)`);
      }
      // Pulls and snapshots are a query then a read of each object
      const restricted = ["get", "query"].filter(operation => isModelRestricted(model, operation));
      if (restricted.length) {
        throw new WebdaError.FatalInitError(
          `SyncService: model ${id} cannot be synced, its @Restrict covers ${restricted.join(" and ")}`
        );
      }
      if (typeof (model as any).prototype?.getTombstoneAttributes !== "function") {
        this.log(
          "WARN",
          `${id} has no getTombstoneAttributes(): clients are not told when an object is deleted, they drop it when they resync, within ${ServiceParameters.untracked(() => this.parameters.resyncInterval)}`
        );
      }
      this.hook(id, useRepository(model));
    }
    await this.parameters.with(async ({ retention }) => {
      try {
        await this.prune(retention);
      } catch (err) {
        // Retention keeps working: the hourly prune retries, pulls compute their horizon from the clock
        this.log("ERROR", "SyncService: startup prune failed", err);
      }
    });
    clearInterval(this.pruneTimer);
    this.pruneTimer = setInterval(() => this.prune().catch(err => this.log("ERROR", "Prune failed", err)), 3600000);
    this.pruneTimer.unref?.();
    return this;
  }

  /**
   * Stop operation
   * @returns nothing
   */
  async stop(): Promise<void> {
    clearInterval(this.pruneTimer);
    for (const off of this.unsubscribers.splice(0)) off();
    this.changes.removeAllListeners();
    await super.stop();
  }

  /**
   * Return the smallest seq of that millisecond
   * @param ms - epoch milliseconds
   * @returns the smallest seq of that millisecond
   */
  seqAt(ms: number): string {
    return String(Math.max(0, Math.floor(ms))).padStart(SEQ_WIDTH, "0");
  }

  /**
   * Return a seq greater than every seq this process generated before
   * @returns a seq greater than every seq this process generated before
   */
  nextSeq(): string {
    const now = Date.now();
    if (now <= this.lastMs) {
      this.counter++;
    } else {
      this.lastMs = now;
      this.counter = 0;
    }
    return `${this.seqAt(this.lastMs)}-${String(this.counter).padStart(6, "0")}-${this.instanceId}`;
  }

  /**
   * Return its primary key fields
   * @param modelId - the model identifier
   * @returns its primary key fields
   */
  protected pkFields(modelId: string): string[] {
    return useModelMetadata(useModel(modelId))?.PrimaryKey ?? ["uuid"];
  }

  /**
   * Load an object by canonical key
   * @param modelId - the model identifier
   * @param key - the canonical key
   * @returns the object, undefined when missing
   */
  protected async load(modelId: string, key: string): Promise<any | undefined> {
    const pk = parseSubjectKey(this.pkFields(modelId), key);
    if (pk === undefined) return undefined;
    try {
      return (await (useModel(modelId) as any).ref(pk).get()) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Log writes the repository events cannot see (bulk updateMany/deleteMany)
   * @param modelId - the model identifier
   * @param keys - primary keys (scalars or key objects)
   */
  async touch(modelId: string, keys: unknown[]): Promise<void> {
    const fields = this.pkFields(modelId);
    for (const key of keys) {
      const canonical = serializeSubjectKey(fields, key);
      if (canonical === undefined) continue;
      const object = await this.load(modelId, canonical);
      await this.append(modelId, canonical, object ? "upsert" : "delete", object?._rev);
    }
  }

  /**
   * Remove what the change log keeps of a deleted object, without waiting for the retention
   *
   * Call it to carry out an erasure request. The entries stay, with the key of the object: a client that did not
   * pull since the delete is not told about it and drops the object at its next resync, within `resyncInterval`.
   * @param modelId - the synced model, also for an object of a subclass
   * @param key - the primary key (scalar or key object)
   * @returns the number of deletes that were cleared
   */
  async forget(modelId: string, key: unknown): Promise<number> {
    if (!this.parameters.models.includes(modelId)) {
      throw new WebdaError.CodeError("SYNC_NOT_SYNCED", `Model ${modelId} is not synced`);
    }
    const canonical = serializeSubjectKey(this.pkFields(modelId), key);
    if (canonical === undefined) {
      throw new WebdaError.CodeError("SYNC_MISSING_KEY", "Cannot forget an object without a complete primary key");
    }
    const { pageSize } = this.parameters;
    let cleared = 0;
    let last: string | undefined;
    let page: ReadOnly<SyncChange>[];
    do {
      // Every entry first, with no empty text to compare `seq` with: a store may refuse one on the key of an index
      const query =
        last === undefined
          ? escape(
              ["subjectModel = ", " AND subjectKey = ", ` AND op = 'delete' ORDER BY seq ASC LIMIT ${pageSize}`],
              [modelId, canonical]
            )
          : escape(
              [
                "subjectModel = ",
                " AND subjectKey = ",
                " AND op = 'delete' AND seq > ",
                ` ORDER BY seq ASC LIMIT ${pageSize}`
              ],
              [modelId, canonical, last]
            );
      page = this.inOrder((await SyncChange.query(query as any)).results);
      for (const entry of page) {
        last = entry.seq;
        if (!entry.tombstone) continue;
        await (useRepository(SyncChange) as any).removeAttribute(entry.getPrimaryKey(), "tombstone");
        cleared++;
      }
    } while (page.length === pageSize);
    return cleared;
  }

  /**
   * A page of the change log, checked to be in the order it was asked in
   *
   * A cursor moves to the last entry of a page: with a store that returns a page in another order, every entry of a
   * lower `seq` left for the next page would never be sent.
   * @param entries - the page, read with `ORDER BY seq ASC`
   * @returns the page
   * @throws WebdaError.CodeError `SYNC_UNORDERED_LOG` when the store did not sort the page
   */
  protected inOrder<E extends { seq: string }>(entries: E[]): E[] {
    if (entries.some((entry, i) => i > 0 && entry.seq < entries[i - 1].seq)) {
      throw new WebdaError.CodeError(
        "SYNC_UNORDERED_LOG",
        "The store of the change log did not sort a page by seq: it cannot hold the change log"
      );
    }
    return entries;
  }

  /**
   * The first entries of the change log after a seq, for some models
   *
   * One query per model, with an `=` on the model and a range on `seq`, sorted by it: a store answers it from an index
   * on (`subjectModel`, `seq`) without reading the rest of the log. The queries share one scan budget, so a store that
   * has to read the log stops when it is spent: the page then ends where the first model stopped.
   * @param models - the models
   * @param since - the seq to read after
   * @param pageSize - most entries to return
   * @returns the entries by seq, and whether more follow
   *
   * A store that reads far more of the log than it returns is one without that index: a warning tells so before the
   * log is too large for any pull to be answered.
   * @throws WebdaError.CodeError `SYNC_LOG_SCAN` when the budget is spent before an entry is reached
   */
  protected async readChanges(
    models: string[],
    since: string,
    pageSize: number
  ): Promise<{ entries: ReadOnly<SyncChange>[]; hasMore: boolean }> {
    const unreachable = () =>
      new WebdaError.CodeError(
        "SYNC_LOG_SCAN",
        "The store of the change log reads too many entries to find the ones of a pull: index subjectModel and seq"
      );
    const budget = new ScanBudget();
    let found = 0;
    let entries: ReadOnly<SyncChange>[] = [];
    // The lowest seq at which the read of a model stopped before its page was full
    let reached: string | undefined;
    for (const model of models) {
      const results: ReadOnly<SyncChange>[] = [];
      let token: string | undefined;
      // A store may end a page before it is full with budget left: only a spent budget stops the read of a model
      do {
        const left = pageSize - results.length;
        const query = token
          ? escape(
              ["subjectModel = ", " AND seq > ", ` ORDER BY seq ASC LIMIT ${left} OFFSET `, ""],
              [model, since, token]
            )
          : escape(["subjectModel = ", " AND seq > ", ` ORDER BY seq ASC LIMIT ${left}`], [model, since]);
        const page = await runWithScanBudget<Promise<any>>(budget, () => SyncChange.query(query as any)).catch(err => {
          throw err instanceof ScanLimitError ? unreachable() : err;
        });
        results.push(...page.results);
        token = page.continuationToken;
      } while (token && results.length < pageSize && !budget.exhausted);
      entries.push(...this.inOrder(results));
      found += results.length;
      if (results.length < pageSize && token) {
        const stopped = results[results.length - 1]?.seq ?? since;
        if (reached === undefined || stopped < reached) reached = stopped;
      }
    }
    this.warnLogScan("pull", Math.max(budget.used, budget.sorted) - found, budget.limits.maxItems);
    entries.sort((a, b) => (a.seq < b.seq ? -1 : 1));
    if (reached !== undefined) {
      const until = reached;
      entries = entries.filter(entry => entry.seq <= until);
      if (!entries.length) {
        throw unreachable();
      }
    }
    return { entries: entries.slice(0, pageSize), hasMore: reached !== undefined || entries.length >= pageSize };
  }

  /**
   * Warn, once an hour, that the store of the change log reads it to answer a pull or to find a pushed mutation: past
   * `maxItems` entries kept by the `retention`, it cannot answer
   * @param request - `pull` or `push`
   * @param read - entries the store read beside the ones it returned
   * @param maxItems - most entries a request may read
   */
  protected warnLogScan(request: "pull" | "push", read: number, maxItems: number): void {
    if (read <= maxItems / 2 || Date.now() - (this.logScanWarned[request] ?? -Infinity) < LOG_SCAN_WARNING_PERIOD) {
      return;
    }
    this.logScanWarned[request] = Date.now();
    const [failure, index] =
      request === "pull"
        ? ["every pull fails with SYNC_LOG_SCAN", "subjectModel and seq"]
        : ["every pushed mutation is rejected with BUSY", "mutationId"];
    this.log(
      "WARN",
      `SyncService: the store of Webda/SyncChange read ${read} entries of the change log beside the ones of a ` +
        `${request}, over half of the ${maxItems} (maxItems) past which ${failure}: index ${index} in this store, ` +
        "or keep fewer entries with a shorter retention"
    );
  }

  /**
   * The entry of the change log a pushed mutation left when it was applied, read within the scan limits of a client
   * query: a store without index on `mutationId` reads the log for each mutation
   * @param mutationId - the mutation
   * @returns the entry, undefined when the mutation was not applied, null when the log is too long to tell
   */
  protected async appliedMutation(mutationId: string): Promise<ReadOnly<SyncChange> | undefined | null> {
    const budget = new ScanBudget();
    let token: string | undefined;
    do {
      const query = token
        ? escape(["mutationId = ", " LIMIT 1 OFFSET ", ""], [mutationId, token])
        : escape(["mutationId = ", " LIMIT 1"], [mutationId]);
      let page: { results: ReadOnly<SyncChange>[]; continuationToken?: string };
      try {
        page = await runWithScanBudget<Promise<any>>(budget, () => SyncChange.query(query as any));
      } catch (err) {
        if (err instanceof ScanLimitError) return null;
        throw err;
      }
      if (page.results.length) {
        this.warnLogScan("push", budget.used, budget.limits.maxItems);
        return page.results[0];
      }
      token = page.continuationToken;
    } while (token && !budget.exhausted);
    if (token) return null;
    this.warnLogScan("push", budget.used, budget.limits.maxItems);
    return undefined;
  }

  /**
   * Append a change-log entry and notify the watchers
   * @param modelId - the model identifier
   * @param key - the canonical key
   * @param op - the kind of write
   * @param rev - the revision after the write, when known
   * @param tombstone - what is kept of the object a delete removed
   */
  protected async append(
    modelId: string,
    key: string,
    op: "upsert" | "delete",
    rev?: number,
    tombstone?: Tombstone
  ): Promise<void> {
    const id = refId({ model: modelId, key });
    const store = this.pushContext.getStore();
    const mutationId = store?.id === id ? store.mutationId : undefined;
    if (store?.id === id) store.logged = true;
    const seq = this.nextSeq();
    await SyncChange.create({
      seq,
      subjectModel: modelId,
      subjectKey: key,
      rev,
      op,
      mutationId,
      tombstone,
      timestamp: new Date()
    } as any);
    this.changes.emit("change", { model: modelId, key, seq });
  }

  /**
   * Run an after-event step without ever throwing into the caller's committed write
   * @param modelId - the model identifier
   * @param key - the canonical key
   * @param step - the step to run
   */
  protected async safely(
    modelId: string,
    key: string | undefined,
    step: (key: string) => Promise<void>
  ): Promise<void> {
    try {
      if (key === undefined) {
        throw new WebdaError.CodeError("SYNC_MISSING_KEY", "Cannot log a sync change without a complete primary key");
      }
      await step(key);
    } catch (err) {
      this.log("ERROR", `SyncService: change-log entry lost for ${modelId} ${key}`, err);
    }
  }

  /**
   * Maintain `_rev` and log every write of a synced model
   *
   * Called for the repository of each synced model, then for the one of a subclass the first time a Sync.Push
   * writes one of its objects: the model writes with its own repository.
   * @param modelId - the model identifier
   * @param repo - the repository
   */
  protected hook(modelId: string, repo: any): void {
    if (this.hooked.has(repo)) return;
    this.hooked.add(repo);
    this.unsubscribers.push(() => this.hooked.delete(repo));
    const fields = this.pkFields(modelId);
    const keyOf = (pk: unknown) => serializeSubjectKey(fields, pk);
    const currentRev = async (pk: unknown) => {
      try {
        return (await repo.get(pk))?._rev ?? 0;
      } catch {
        return 0;
      }
    };
    const listeners: Record<string, (evt: any) => Promise<void>> = {
      Create: async ({ object }) => {
        if (!this.revved.has(object)) object._rev = 1;
      },
      Update: async ({ object_id, object }) => {
        if (!this.revved.has(object)) object._rev = (await currentRev(object_id)) + 1;
      },
      Patch: async ({ object_id, object }) => {
        object._rev = (await currentRev(object_id)) + 1;
      },
      PartialUpdate: async ({ partial_update }) => {
        const increments = partial_update?.increments;
        if (!increments || this.ownBumps.has(increments) || this.revved.has(increments)) return;
        if (Array.isArray(increments)) increments.push({ property: "_rev", value: 1 });
        else increments._rev = 1;
        this.revved.add(increments);
      },
      Created: ({ object_id, object }) =>
        this.safely(modelId, keyOf(object_id), key => this.append(modelId, key, "upsert", object?._rev)),
      Updated: ({ object_id, object }) =>
        this.safely(modelId, keyOf(object_id), key => this.append(modelId, key, "upsert", object?._rev)),
      Patched: ({ object_id, object }) =>
        this.safely(modelId, keyOf(object_id), key => this.append(modelId, key, "upsert", object?._rev)),
      PartialUpdated: async ({ object_id, partial_update }) => {
        if (this.ownBumps.has(partial_update?.increments)) return;
        await this.safely(modelId, keyOf(object_id), async key => {
          if (!partial_update?.increments) {
            const bump = [{ property: "_rev", value: 1 }];
            this.ownBumps.add(bump);
            await repo.incrementAttributes(object_id, bump);
          }
          await this.append(modelId, key, "upsert");
        });
      },
      Delete: async ({ object_id }) => {
        const key = keyOf(object_id);
        if (key === undefined) return;
        const id = refId({ model: modelId, key });
        this.deleting.delete(id);
        // Nothing to delete is nothing to keep
        const object = await Promise.resolve(repo.get(object_id)).catch(() => undefined);
        try {
          const tombstone = object && this.toTombstone(object, fields);
          if (tombstone) this.deleting.set(id, tombstone);
        } catch (err) {
          // The delete goes on: nobody is told before a resync
          this.log("ERROR", `SyncService: nothing kept of the deleted ${modelId} ${key}`, err);
        }
        // A delete that failed never reaches Deleted: its entry leaves with the oldest ones
        while (this.deleting.size > MAX_PENDING_DELETES) {
          this.deleting.delete(this.deleting.keys().next().value as string);
        }
      },
      Deleted: ({ object_id }) =>
        this.safely(modelId, keyOf(object_id), key => {
          const id = refId({ model: modelId, key });
          const tombstone = this.deleting.get(id);
          this.deleting.delete(id);
          return this.append(modelId, key, "delete", undefined, tombstone);
        })
    };
    for (const [event, listener] of Object.entries(listeners)) {
      repo.on(event, listener);
      this.unsubscribers.push(() => repo.off(event, listener));
    }
    this.condition(repo, fields);
    for (const method of ["deleteMany", "updateMany"]) {
      const original = repo[method];
      if (typeof original !== "function") continue;
      repo[method] = async (...args: any[]) => {
        if (!this.bulkWarned.has(modelId)) {
          this.bulkWarned.add(modelId);
          this.log(
            "WARN",
            `${method} on synced model ${modelId} is not logged: call SyncService.touch() or clients only see it after a resync`
          );
        }
        return original.apply(repo, args);
      };
      this.unsubscribers.push(() => (repo[method] = original));
    }
  }

  /**
   * Make the first write a Sync.Push mutation does to its object conditional on the revision it was checked against
   *
   * The mutation is applied by the `patch()` or `delete()` of the model, which know nothing of revisions: the
   * condition is added where they reach the repository, so a change made meanwhile by someone else is a conflict
   * and never overwritten. `setAttribute`, `upsert` and `incrementAttribute` reach the repository through these
   * methods. The writes to the items of a collection have no condition on the object: a model starting with one is
   * written as its own operation would be.
   * @param repo - the repository of the model
   * @param fields - the primary key fields of the model
   */
  protected condition(repo: any, fields: string[]): void {
    // Position of `conditionField` in the arguments, `condition` follows it
    const conditions = { patch: 2, delete: 1, update: 1, incrementAttributes: 2, removeAttribute: 2 };
    for (const [method, at] of Object.entries(conditions)) {
      const original = repo[method];
      repo[method] = (...args: any[]) => {
        const store = this.pushContext.getStore();
        if (store?.key !== undefined && !args[at]) {
          const pk = method === "update" ? repo.getPrimaryKey(args[0]) : args[0];
          if (serializeSubjectKey(fields, pk) === store.key) {
            args[at] = "_rev";
            args[at + 1] = store.rev;
            // The first write only: what the model writes next follows its own change
            store.key = undefined;
          }
        }
        return original.apply(repo, args);
      };
      this.unsubscribers.push(() => (repo[method] = original));
    }
    for (const method of ["upsertItemToCollection", "deleteItemFromCollection"]) {
      const original = repo[method];
      repo[method] = (...args: any[]) => {
        const store = this.pushContext.getStore();
        if (store?.key !== undefined && serializeSubjectKey(fields, args[0]) === store.key) {
          // The increment of `_rev` that follows is not the first write
          store.key = undefined;
        }
        return original.apply(repo, args);
      };
      this.unsubscribers.push(() => (repo[method] = original));
    }
  }

  /**
   * Cursors below this seq may have missed pruned entries: computed from the clock, so every instance agrees
   * whichever of them pruned
   * @param retention - the retention, the configured one by default
   * @returns the retention horizon
   */
  protected horizon(retention: string = this.parameters.retention): string {
    return this.seqAt(Date.now() - parseDuration(retention));
  }

  /**
   * Build the cursor of a pull: where to read the change log from, when the client last resynced, and where to come
   * back to once its pages are read
   * @param since - the seq to read from
   * @param origin - the time of the last resync
   * @param back - the settle point of the first page that went above it, while the pages that follow it are read
   * @returns the cursor
   */
  protected formatCursor(since: string, origin: string, back?: string): string {
    return back === undefined ? `${since}~${origin}` : `${since}~${origin}~${back}`;
  }

  /**
   * Read the cursor of a pull
   * @param cursor - the cursor the client sent
   * @returns its parts, no `since` for an absent or malformed cursor: the client has to resync
   */
  protected parseCursor(cursor?: string): { since?: string; origin: string; back?: string } {
    // `seqAt()` or `nextSeq()`, then the time, then the settle point to come back to
    const match = /^(\d{15}(?:-[^~]*)?)(?:~(\d{15})(?:~(\d{15}))?)?$/.exec(cursor ?? "");
    // A cursor of a former version has no time: these clients all come back after the upgrade, and resync over a
    // whole interval
    return { since: match?.[1], origin: match?.[2] ?? this.randomOrigin(1), back: match?.[3] };
  }

  /**
   * Random number, to spread the resyncs
   * @returns a number from 0 included to 1 excluded
   */
  protected random(): number {
    return Math.random();
  }

  /**
   * Choose the time a client is considered to have resynced: in the past, so its next resync comes before the end of
   * `resyncInterval` and not at the same time as the one of the other clients
   * @param part - the part of the interval to choose in
   * @returns the time
   */
  protected randomOrigin(part: number): string {
    return this.seqAt(Date.now() - this.random() * part * parseDuration(this.parameters.resyncInterval));
  }

  /**
   * Whether the last resync of a client is older than `resyncInterval`
   * @param origin - the time of the resync
   * @returns true when the client has to resync
   */
  protected isExpired(origin: string): boolean {
    return origin <= this.seqAt(Date.now() - parseDuration(this.parameters.resyncInterval));
  }

  /**
   * Delete the entries older than the retention
   * @param retention - the retention, the configured one by default
   */
  protected async prune(retention?: string): Promise<void> {
    await (useRepository(SyncChange) as any).deleteMany(escape(["DELETE WHERE seq < ", ""], [this.horizon(retention)]));
  }

  /**
   * Validate client scopes
   *
   * The string literals of a scope query are sanitized like the texts of the model they are compared with
   * (`sanitizeQueryLiterals`), as for a query on the model operations.
   * @param scopes - the scopes
   * @returns the scopes with their compiled filter
   */
  protected async validateScopes(
    scopes: SyncScope[]
  ): Promise<{ model: string; query: string; validator: QueryValidator }[]> {
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new WebdaError.BadRequest("At least one scope is required");
    }
    if (scopes.length > this.parameters.maxScopes) {
      throw new WebdaError.BadRequest(`At most ${this.parameters.maxScopes} scopes are accepted`);
    }
    const validated: { model: string; query: string; validator: QueryValidator }[] = [];
    for (const scope of scopes) {
      if (!scope || !this.parameters.models.includes(scope.model)) {
        throw new WebdaError.BadRequest(`Model ${scope?.model} is not synced`);
      }
      const query = scope.query ?? "";
      if (typeof query !== "string" || query.length > this.parameters.maxQueryLength) {
        throw new WebdaError.BadRequest("Scope query is too long");
      }
      let validator: QueryValidator;
      try {
        validator = new QueryValidator(query);
      } catch {
        throw new WebdaError.BadRequest("Query syntax error");
      }
      assertFilterOnly(validator);
      assertVisibleFields(validator, useModel(scope.model));
      const parsed: any = validator.getQuery();
      if (parsed.limit !== undefined || parsed.continuationToken || parsed.orderBy?.length) {
        throw new WebdaError.BadRequest("Scope query cannot contain LIMIT, OFFSET or ORDER BY");
      }
      const sanitized = await sanitizeQueryLiterals(useModel(scope.model), validator);
      validated.push({ model: scope.model, query: sanitized ? validator.toString() : query, validator });
    }
    return validated;
  }

  /**
   * Whether the class of an object, a subclass of the synced model, leaves it readable: a sync is a query and a read
   * @param object - the object
   * @param modelId - the model it is reached through
   * @returns false when its `@Restrict` covers `get` or `query`
   */
  protected isServed(object: any, modelId: string): boolean {
    return !["get", "query"].some(operation => isInstanceRestricted(object, operation, useModel(modelId)));
  }

  /**
   * Check whether read
   * @param object - the object
   * @param modelId - the model it is reached through
   * @returns true when the current caller may read it
   */
  protected async canRead(object: any, modelId: string): Promise<boolean> {
    if (!this.isServed(object, modelId)) return false;
    try {
      await checkModelPermission(object, useContext<OperationContext>(), "get", useModel(modelId));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Convert to synced
   * @param modelId - the model identifier
   * @param object - the object
   * @returns the object as sent to clients
   */
  protected async toSynced(modelId: string, object: any): Promise<SyncedObject> {
    const key = serializeSubjectKey(this.pkFields(modelId), object);
    if (key === undefined) {
      throw new WebdaError.CodeError("SYNC_MISSING_KEY", "Cannot sync an object without a complete primary key");
    }
    const dto = typeof object.toDTO === "function" ? await modelDTO(object) : object;
    return { ref: { model: modelId, key }, rev: object._rev ?? 0, object: dto };
  }

  /**
   * What to keep of an object being deleted: its key and the attributes its read permission needs
   * @param object - the object
   * @param fields - the primary key fields of the model
   * @returns the tombstone, undefined when the model does not say what its permission needs
   * @throws Error when it does not give a list of names
   */
  protected toTombstone(object: any, fields: string[]): Tombstone | undefined {
    const model = useModelId(object);
    if (!model || typeof object.getTombstoneAttributes !== "function") return undefined;
    const declared: unknown = object.getTombstoneAttributes();
    if (!Array.isArray(declared) || !declared.every(name => typeof name === "string")) {
      throw new WebdaError.CodeError(
        "OFFLINE_ERROR",
        `getTombstoneAttributes() of ${model} must return a list of attribute names`
      );
    }
    const names = [...new Set<string>([...fields, ...declared])].filter(name => {
      if (isJsonValue(object[name])) return true;
      this.log("ERROR", `SyncService: '${name}' of ${model} cannot be kept in a tombstone, it has no JSON form`);
      return false;
    });
    return {
      model,
      attributes: JSON.parse(JSON.stringify(Object.fromEntries(names.map(name => [name, object[name]])))),
      names
    };
  }

  /**
   * Whether the current caller could read an object a delete removed, from what its tombstone keeps
   *
   * The permission is asked on an object that refuses every access to something else than what was kept: see
   * `TombstoneGuard`.
   * @param modelId - the model identifier
   * @param tombstone - what was kept, undefined when the delete was not seen (a bulk delete), when the model does not
   * say what its permission needs, or when it was forgotten
   * @returns true when the caller could read it: only then is it told the object is gone
   */
  protected async couldRead(modelId: string, tombstone?: Tombstone): Promise<boolean> {
    if (!tombstone) return false;
    try {
      const guard = new TombstoneGuard(new Set(tombstone.names));
      const ghost = new (useModel(tombstone.model) as any)();
      ghost.load(tombstone.attributes);
      const readable = await this.canRead(guard.wrap(ghost), modelId);
      // Also when the permission caught the error
      if (guard.refused !== undefined) {
        this.warnRefused(tombstone.model, guard.refused);
        return false;
      }
      return readable;
    } catch {
      return false;
    }
  }

  /**
   * Tell once that the read permission of a model needs something its tombstones do not keep
   * @param modelId - the model identifier
   * @param access - what the permission accessed
   */
  protected warnRefused(modelId: string, access: string): void {
    const id = `${modelId} ${access}`;
    if (this.refusedWarned.has(id)) return;
    this.refusedWarned.add(id);
    this.log(
      "WARN",
      `The read permission of ${modelId} uses ${access}, which a deleted object does not have: clients only drop it when they resync. It can only read the attributes getTombstoneAttributes() returns`
    );
  }

  /**
   * Start what a request asks of the model operations
   *
   * The operations are found in one pass over the registered ones, whatever the number of mutations or scopes.
   * @returns the gate of the request
   */
  protected openGate(): OperationGate {
    const models = new Map<unknown, string>(this.parameters.models.map(id => [useModel(id), id]));
    const ids = new Map<string, string>();
    const exposed = new Set<string>();
    for (const [id, operation] of Object.entries<any>(useInstanceStorage().operations!)) {
      const modelId = models.get(operation.context?.model);
      if (modelId === undefined) continue;
      exposed.add(modelId);
      if (MODEL_METHODS.includes(operation.method)) {
        ids.set(`${modelId} ${operation.method}`, id);
      }
    }
    return {
      ids,
      exposed,
      access: new Map(),
      needsInput: listOperationAuthorizers().some(authorizer => authorizer.needsInput !== false)
    };
  }

  /**
   * Ask a model operation whether the caller may call it, as a call of the operation does: its feature flags, its
   * `permission`, the freshness of the second factor and the authorizers
   *
   * A refusal emits `Webda.OperationRefused`, a disabled operation `Webda.OperationDisabled`.
   * @param operationId - the model operation
   * @param options - what to ask
   * @param options.step - `access` for what is decided without the input, `input` for the authorizers that read it
   * @param options.input - the input of the `input` step
   * @returns undefined when the caller may call it, otherwise the error of the operation: NotFound when it is disabled,
   * the `HttpError` an authorizer threw (a 429 of fail2ban), or Forbidden
   */
  protected async askOperation(
    operationId: string,
    options: { step: "access" | "input"; input?: any }
  ): Promise<Error | undefined> {
    const context = useContext<OperationContext>();
    const operation = useInstanceStorage().operations![operationId];
    if (options.step === "access" && !(await isOperationCallEnabled(context, operationId, operation))) {
      return new WebdaError.NotFound(`${operationId} Unknown`);
    }
    // The error of the operation: the second factor and a ban are told apart from a missing permission
    return getOperationRefusal(context, operationId, options);
  }

  /**
   * Ask a model operation what it decides without the input, once per request
   * @param gate - the gate of the request
   * @param operationId - the model operation
   * @returns undefined when the caller may call it, otherwise the error of the operation
   */
  protected askAccess(gate: OperationGate, operationId: string): Promise<Error | undefined> {
    let asked = gate.access.get(operationId);
    if (!asked) {
      asked = this.askOperation(operationId, { step: "access" });
      gate.access.set(operationId, asked);
    }
    return asked;
  }

  /**
   * Ask the `Get` and `Query` operations of the models of the scopes, when a service registered them: a sync reads a
   * model with a query, then each object
   *
   * `Query` is asked with the query of each scope, `Get` without a key. A refusal is the one of the model operation,
   * for the whole request, and is reported as a failure of that operation.
   * @param scopes - the validated scopes
   * @throws NotFound for an operation a feature flag turns off
   * @throws Forbidden, or the error of the second factor, for a caller that may not call one of them
   */
  protected async authorizeRead(scopes: { model: string; query: string }[]): Promise<void> {
    const gate = this.openGate();
    const context = useContext<OperationContext>();
    const refuse = async (operationId: string, error: Error | undefined) => {
      if (!error) return;
      // A disabled operation does not exist for this caller: as for a call, it is not a failure
      if (!WebdaError.isNotFound(error)) {
        await waitCoreEvent("Webda.OperationFailure", { context, operationId, error, duration: 0 });
      }
      throw error;
    };
    for (const scope of scopes) {
      const query = gate.ids.get(`${scope.model} modelQuery`);
      const get = gate.ids.get(`${scope.model} modelGet`);
      if (query) {
        await refuse(query, await this.askAccess(gate, query));
        if (gate.needsInput) {
          await refuse(query, await this.askOperation(query, { step: "input", input: { query: scope.query } }));
        }
      }
      if (get) {
        await refuse(get, await this.askAccess(gate, get));
      }
    }
  }

  /**
   * Changes of the scoped objects since `cursor`
   *
   * A caller only learns about objects it may read: an object it may read is an upsert when it is in a scope and
   * an eviction otherwise, a deleted object is an eviction when the caller could read it, and an object it may not
   * read is left out, whatever happened to it. What it is not told about is settled by a resync, asked for at the
   * latest `resyncInterval` after the previous one, however often it pulls.
   * @param scopes - the sync scopes
   * @param cursor - the cursor of the previous pull, absent for the first one
   * @param limit - page size (capped by pageSize)
   * @returns the page of changes
   */
  @Operation({
    id: "Sync.Pull",
    input: "SyncService.pull.input",
    output: "SyncService.pull.output",
    rest: { method: "post", path: "sync/pull" }
  })
  async pull(scopes: SyncScope[], cursor?: string, limit?: number): Promise<PullResponse> {
    const validated = await this.validateScopes(scopes);
    await this.authorizeRead(validated);
    // Bare millisecond: sorts before every seq of it, so a resync cursor never skips a write of the current ms
    const settle = this.seqAt(Date.now() - parseDuration(this.parameters.overlap));
    const { since, origin, back } = this.parseCursor(cursor);
    if (since === undefined || since < this.horizon() || this.isExpired(origin)) {
      const resynced = this.formatCursor(settle, this.randomOrigin(0.5));
      return { upserts: [], evicts: [], cursor: resynced, hasMore: false, resync: true };
    }
    const pageSize = Math.min(
      Math.max(Math.floor(Number(limit)) || this.parameters.pageSize, 1),
      this.parameters.pageSize
    );
    const models = [...new Set(validated.map(s => s.model))];
    const { entries, hasMore } = await this.readChanges(models, since, pageSize);
    const latest = new Map<string, ReadOnly<SyncChange>>();
    for (const entry of entries) {
      latest.set(refId({ model: entry.subjectModel, key: entry.subjectKey }), entry);
    }
    const upserts: SyncedObject[] = [];
    const evicts: SyncRef[] = [];
    for (const entry of latest.values()) {
      const ref = { model: entry.subjectModel, key: entry.subjectKey };
      const object = await this.load(ref.model, ref.key);
      if (!object) {
        if (await this.couldRead(ref.model, entry.tombstone)) evicts.push(ref);
        continue;
      }
      if (!(await this.canRead(object, ref.model))) {
        continue;
      }
      // Kept by its model but deleted for its operations
      if (object.isDeleted?.()) {
        evicts.push(ref);
        continue;
      }
      const synced = await this.toSynced(ref.model, object);
      const inScope = runWithQueryBudget(useContext(), () =>
        validated.some(s => s.model === ref.model && s.validator.eval(synced.object))
      );
      if (inScope) {
        upserts.push(synced);
      } else {
        evicts.push(ref);
      }
    }
    const last = entries[entries.length - 1]?.seq ?? since;
    // An entry above the settle point may be followed by one of a lower seq, whose write is not over. The settle
    // point of the first page that went above it is kept while the pages after it are read
    const reread = back ?? (last < settle ? undefined : settle);
    if (hasMore) {
      // A full page always moves forward
      return { upserts, evicts, cursor: this.formatCursor(last, origin, reread), hasMore };
    }
    // Last page: the window above that settle point is read again next time
    return { upserts, evicts, cursor: this.formatCursor(reread ?? last, origin), hasMore };
  }

  /**
   * Every object of a scope, paged: used by clients to resync
   * @param scope - the scope
   * @param continuationToken - token of the previous page
   * @returns the page of objects
   */
  @Operation({
    id: "Sync.Snapshot",
    input: "SyncService.snapshot.input",
    output: "SyncService.snapshot.output",
    rest: { method: "post", path: "sync/snapshot" }
  })
  async snapshot(scope: SyncScope, continuationToken?: string): Promise<SnapshotResponse> {
    const [valid] = await this.validateScopes([scope]);
    await this.authorizeRead([valid]);
    const context = useContext<OperationContext>();
    const model: any = useModel(valid.model);
    // The filter of the model for this caller, as a query of the model: without it a page of objects the caller
    // cannot read would still give a token, which tells that they match the scope
    const readable = mergePermissionQuery(valid.query, model.getPermissionQuery?.(context));
    let query = `${readable} LIMIT ${this.parameters.pageSize}`;
    // The token of a store names or counts objects, readable or not: the client gets it sealed, for this scope and user
    const binding = {
      model: `Sync.Snapshot:${valid.model}`,
      query: valid.query,
      user: context.getCurrentUserId() || "anonymous"
    };
    if (continuationToken) {
      query += escape([" OFFSET ", ""], [await unsealContinuationToken(continuationToken, binding)]);
    }
    // Not queryModelWithPermissions: it drops the token when its scan budget finds no readable row
    const res = await runWithScanBudget<Promise<any>>(new ScanBudget(), () =>
      runWithQueryBudget<Promise<any>>(context, () => model.query(query))
    );
    const objects: SyncedObject[] = [];
    for (const object of res.results) {
      if (!object.isDeleted?.() && (await this.canRead(object, valid.model))) {
        objects.push(await this.toSynced(valid.model, object));
      }
    }
    return {
      objects,
      continuationToken: res.continuationToken
        ? await sealContinuationToken(String(res.continuationToken), binding)
        : undefined
    };
  }

  /**
   * Apply client mutations, each on its own, in order
   *
   * It stops at the first mutation that only lacks what the ones before it used of the limits of the request. A
   * mutation without a result is not applied: the client keeps it and sends it again. The first one always has a result.
   * @param mutations - the mutations
   * @returns one result per mutation handled, in order
   */
  @Operation({
    id: "Sync.Push",
    input: "SyncService.push.input",
    output: "SyncService.push.output",
    rest: { method: "post", path: "sync/push" }
  })
  async push(mutations: Mutation[]): Promise<PushResponse> {
    if (!Array.isArray(mutations)) {
      throw new WebdaError.BadRequest("mutations must be an array");
    }
    if (mutations.length > this.parameters.maxMutations) {
      throw new WebdaError.BadRequest(`At most ${this.parameters.maxMutations} mutations are accepted`);
    }
    const results: MutationResult[] = [];
    const gate = this.openGate();
    // One budget for the deltas of the request
    await this.deltaBudget.run(new VersioningBudget(), async () => {
      for (const mutation of await this.withSentPatches(mutations)) {
        const result = await this.handleMutation(mutation, gate);
        // Neither the next ones: they can depend on it
        if (!result) break;
        results.push(result);
        // No time is left for the next ones
        if (result.status === "rejected" && result.error.code === BUSY) break;
      }
    });
    return { results };
  }

  /**
   * Give each mutation the `patch` the client sent, before the HTML sanitization of the operation input
   *
   * The operation input is sanitized as a whole, but a patch holds model data: its texts follow the rules of the
   * model (`@sanitize none` attributes are kept as sent, see `sanitizeModelText`), like the input of the model's
   * own operations, and a `@webda/versioning` delta must be applied as it was computed. Only `patch` is taken from
   * the request body, a free-form value the input schema does not constrain: every other field is the validated one.
   * When the body cannot be read (the method was called directly), the mutations are used as given.
   * @param mutations - the validated mutations
   * @returns the mutations, with their patch as sent
   */
  protected async withSentPatches(mutations: Mutation[]): Promise<Mutation[]> {
    let sent: any;
    try {
      sent = JSON.parse(await useContext<OperationContext>().getRawInputAsString())?.mutations;
    } catch {
      // No JSON body to read
    }
    if (!Array.isArray(sent) || sent.length !== mutations.length) {
      return mutations;
    }
    return mutations.map((mutation, i) =>
      mutation && typeof mutation === "object" && sent[i]?.patch !== undefined
        ? { ...mutation, patch: withoutUnsafeKeys(sent[i].patch) }
        : mutation
    );
  }

  /**
   * HTML-sanitize the attributes a patch changed, with the rules of the model
   *
   * The attributes it left alone keep their stored value: only what the client wrote is client input.
   * @param model - the model class
   * @param before - the object before the patch
   * @param after - the object after the patch
   * @returns the object after the patch, its changed texts sanitized
   */
  protected async sanitizeChanges(model: any, before: any, after: any): Promise<any> {
    if (!after || typeof after !== "object" || Array.isArray(after)) {
      return after;
    }
    const changed = Object.fromEntries(Object.entries(after).filter(([key, value]) => !sameJson(value, before?.[key])));
    return { ...after, ...(await sanitizeModelText(model, changed)) };
  }

  /**
   * Return a rejected result
   * @param mutationId - the mutation
   * @param code - error code
   * @param message - error message
   * @returns a rejected result
   */
  protected rejected(mutationId: string, code: string, message: string): MutationResult {
    return { mutationId, status: "rejected", error: { code, message } };
  }

  /**
   * The result of a mutation whose caller is asked to come back later (429): the mutation is not wrong
   *
   * It tells the client that it is a refusal, which lasts as long as the one who refuses decides, and the delay the
   * refusal set as `Retry-After` on the response of the request, when it did.
   * @param mutationId - the mutation
   * @param error - the error of the refusal
   * @returns a `BUSY` rejection the client sends again, however many times
   */
  protected comeBackLater(mutationId: string, error: Error): MutationResult {
    const header = Object.entries(useContext<OperationContext>().getResponseHeaders()).find(
      ([name]) => name.toLowerCase() === "retry-after"
    )?.[1];
    const retryAfter = Number(header);
    return {
      mutationId,
      status: "rejected",
      error: {
        code: BUSY,
        message: error.message,
        refused: true,
        ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfter } : {})
      }
    };
  }

  /**
   * Return a conflict result
   * @param mutationId - the mutation
   * @param modelId - the model
   * @param object - the current server object, undefined when deleted
   * @returns a conflict result
   */
  protected async conflict(mutationId: string, modelId: string, object?: any): Promise<MutationResult> {
    if (!object) return { mutationId, status: "conflict", rev: 0, object: null };
    const synced = await this.toSynced(modelId, object);
    return { mutationId, status: "conflict", rev: synced.rev, object: synced.object };
  }

  /**
   * Return the result for an object the caller cannot read: indistinguishable from a missing one
   * @param mutationId - the mutation
   * @returns the result for an object the caller cannot read: indistinguishable from a missing one
   */
  protected hidden(mutationId: string): MutationResult {
    return this.rejected(mutationId, "NOT_FOUND", "Object not found");
  }

  /**
   * A conflict that never carries an object the caller cannot read
   * @param mutationId - the mutation
   * @param modelId - the model
   * @param object - the current server object, undefined when deleted
   * @returns the conflict, or a NOT_FOUND rejection
   */
  protected async guardedConflict(mutationId: string, modelId: string, object?: any): Promise<MutationResult> {
    if (object?.isDeleted?.()) return this.conflict(mutationId, modelId);
    if (object && !(await this.canRead(object, modelId))) return this.hidden(mutationId);
    return this.conflict(mutationId, modelId, object);
  }

  /**
   * Return a conflict when readable, KEY_IN_USE otherwise (no content)
   * @param mutationId - the mutation
   * @param modelId - the model
   * @param existing - the object already stored under the key
   * @returns a conflict when readable, KEY_IN_USE otherwise (no content)
   */
  protected async keyInUse(mutationId: string, modelId: string, existing: any): Promise<MutationResult> {
    return !existing.isDeleted?.() && (await this.canRead(existing, modelId))
      ? this.conflict(mutationId, modelId, existing)
      : this.rejected(mutationId, "KEY_IN_USE", "Key already in use");
  }

  /**
   * Validate a candidate object against the model schema
   * @param modelId - the model
   * @param candidate - the full object
   * @returns undefined when valid, the error message otherwise
   * @throws ValidationTooComplex when it takes too much work
   * @throws ValidationTimeout when it takes too much time
   */
  protected invalid(modelId: string, candidate: any): string | undefined {
    try {
      const res: any = validateModelSchema(modelId, candidate);
      return res === true || res === null || res === undefined ? undefined : String(res?.message ?? res);
    } catch (err) {
      // It takes too much to validate: whether it can be sent again depends on the other mutations
      if (err instanceof WebdaError.HttpError) throw err;
      return (err as Error).message;
    }
  }

  /**
   * The result of a mutation its model operation refuses
   * @param m - the mutation
   * @param call - how the mutation goes through its model operation
   * @param error - the error of the operation
   * @returns a `FORBIDDEN` rejection: the one of `@Restrict` for a disabled operation. `BUSY` for a caller that is
   * asked to come back later (429), see {@link comeBackLater}
   */
  protected refused(m: Mutation, call: MutationCall, error: Error): MutationResult {
    call.error = error;
    call.disabled = WebdaError.isNotFound(error);
    if (WebdaError.getErrorStatus(error) === 429) return this.comeBackLater(m.mutationId, error);
    return this.rejected(
      m.mutationId,
      "FORBIDDEN",
      call.disabled ? `Operation ${m.op} is not available on ${m.ref.model}` : error.message
    );
  }

  /**
   * What the model operation of a mutation asks once its input is known, right before the write: the authorizers that
   * read the input, the `Webda.BeforeOperation` listeners, then the dry mode of the operation
   * @param m - the mutation
   * @param gate - the gate of the request
   * @param call - how the mutation goes through its model operation
   * @param input - the input of the operation: the key fields and the attributes written
   * @param args - what the operation would be called with
   * @returns the result of a mutation that is not written, undefined to write it
   * @throws what a `Webda.BeforeOperation` listener threw
   */
  protected async beforeWrite(
    m: Mutation,
    gate: OperationGate,
    call: MutationCall,
    input: any,
    args: unknown[]
  ): Promise<MutationResult | undefined> {
    const operationId = call.operationId;
    if (!operationId) return undefined;
    call.arguments = args;
    const context = useContext<OperationContext>();
    if (gate.needsInput) {
      const error = await this.askOperation(operationId, { step: "input", input });
      if (error) return this.refused(m, call, error);
    }
    const dry = resolveDryRun(context, operationId);
    await askCoreEvent("Webda.BeforeOperation", { context, operationId, dryRun: dry || undefined });
    if (!dry) return undefined;
    call.dry = true;
    const masked = maskArguments(args, useModel(m.ref.model));
    this.log("INFO", `DRY RUN ${operationId}`, ...masked);
    const subject: OperationSubject = { model: m.ref.model, key: m.ref.key };
    emitCoreEvent("Webda.OperationDryRun", { context, operationId, arguments: masked, subject });
    return this.rejected(m.mutationId, DRY_RUN, `${operationId} runs dry: the change is not applied`);
  }

  /**
   * The error of a mutation that was not applied, for the failure of its model operation
   * @param result - the result of the mutation
   * @returns the error the operation would answer
   */
  protected toOperationError(result: MutationResult & { status: "conflict" | "rejected" }): Error {
    if (result.status === "conflict") {
      return new WebdaError.Conflict("The object changed since the revision of the mutation");
    }
    const { code, message } = result.error;
    if (code === "NOT_FOUND") return new WebdaError.NotFound(message);
    if (code === "KEY_IN_USE") return new WebdaError.Conflict(message);
    return new WebdaError.BadRequest(message);
  }

  /**
   * Apply one mutation, and tell how it went as its model operation does: `Webda.OperationSuccess` once it is
   * applied, `Webda.OperationFailure` when it is not
   *
   * Nothing is sent for a model without operations, for a mutation that is malformed, already applied by a previous
   * request or left for the next one, for the delete of an object that is already gone, nor for a disabled operation.
   * @param m - the mutation
   * @param gate - the gate of the request
   * @returns its result, undefined when it is not applied but could be in a request of its own
   */
  protected async handleMutation(m: Mutation, gate: OperationGate): Promise<MutationResult | undefined> {
    const call: MutationCall = {};
    const started = performance.now();
    const result = await this.applyMutation(m, gate, call);
    const operationId = call.operationId;
    if (!result || !operationId || call.silent || call.disabled) {
      return result;
    }
    const subject: OperationSubject = { model: m.ref.model, key: m.ref.key };
    let masked: unknown[] | undefined;
    const event = Object.defineProperty(
      {
        context: useContext<OperationContext>(),
        operationId,
        duration: Math.round(performance.now() - started),
        subject,
        dryRun: call.dry || undefined
      },
      "arguments",
      // Masked when a listener reads them
      {
        get: () => (masked ??= call.arguments && maskArguments(call.arguments, useModel(m.ref.model))),
        enumerable: true
      }
    );
    if (result.status === "ok" || call.dry) {
      await waitCoreEvent("Webda.OperationSuccess", event);
    } else {
      await waitCoreEvent("Webda.OperationFailure", { ...event, error: call.error ?? this.toOperationError(result) });
    }
    return result;
  }

  /**
   * Apply one mutation
   * @param m - the mutation
   * @param gate - the gate of the request
   * @param call - filled with how the mutation goes through its model operation
   * @returns its result, undefined when it is not applied but could be in a request of its own
   */
  protected async applyMutation(
    m: Mutation,
    gate: OperationGate,
    call: MutationCall
  ): Promise<MutationResult | undefined> {
    const mutationId = typeof m?.mutationId === "string" ? m.mutationId : "";
    if (!mutationId || !m.ref || typeof m.ref.key !== "string") {
      return this.rejected(mutationId, "INVALID", "mutationId and ref are required");
    }
    const modelId = m.ref.model;
    if (!this.parameters.models.includes(modelId)) {
      return this.rejected(mutationId, "NOT_SYNCED", `Model ${modelId} is not synced`);
    }
    const model: any = useModel(modelId);
    if (
      (["create", "patch", "delete"].includes(m.op) && isModelRestricted(model, m.op)) ||
      (m.op === "create" && useModelMetadata(model)?.Abstract === true)
    ) {
      return this.rejected(mutationId, "FORBIDDEN", `Operation ${m.op} is not available on ${modelId}`);
    }
    const fields = this.pkFields(modelId);
    const pk = parseSubjectKey(fields, m.ref.key);
    if (pk === undefined) {
      return this.rejected(mutationId, "INVALID_KEY", "Invalid key");
    }
    call.operationId = (MUTATION_METHODS[m.op] ?? [])
      .map(method => gate.ids.get(`${modelId} ${method}`))
      .find(id => id !== undefined);
    if (call.operationId) {
      // Before anything is read: a caller its operation refuses learns nothing
      const error = await this.askAccess(gate, call.operationId);
      if (error) return this.refused(m, call, error);
    } else if (gate.exposed.has(modelId)) {
      // The service that exposes the model does not offer this write: its rules cannot be asked, it is not offered here
      return this.rejected(mutationId, "FORBIDDEN", `Operation ${m.op} is not available on ${modelId}`);
    }
    const context = useContext<OperationContext>();
    // Read before the mutation: what it uses itself is not to blame on the others
    const budget = getMarkdownBudget(context);
    const budgetShared = budget.spent || budget.validation.spent;
    const id = refId(m.ref);
    const keyFields = typeof pk === "object" ? pk : { [fields[0] ?? "uuid"]: pk };
    try {
      // Replay of a mutation already applied (lost response)
      const done = await this.appliedMutation(mutationId);
      if (done === null) {
        // Every mutation is rejected from then on: one line an hour tells it
        if (Date.now() - (this.logScanWarned.tooLong ?? -Infinity) >= LOG_SCAN_WARNING_PERIOD) {
          this.logScanWarned.tooLong = Date.now();
          this.log("WARN", "Sync.Push: the change log is too long to be searched for a mutation, index mutationId");
        }
        return this.rejected(mutationId, BUSY, "The change log is too long to tell whether the mutation was applied");
      }
      if (done && done.subjectModel === modelId && done.subjectKey === m.ref.key) {
        call.silent = true;
        const object = await this.load(modelId, m.ref.key);
        if (!object || object.isDeleted?.()) return { mutationId, status: "ok", rev: 0 };
        if (!(await this.canRead(object, modelId))) return this.hidden(mutationId);
        return {
          mutationId,
          status: "ok",
          rev: object._rev ?? 0,
          object: (await this.toSynced(modelId, object)).object
        };
      }
      const stored = await this.load(modelId, m.ref.key);
      // A soft-deleted object is a missing one, as for the operations of the model
      const current = stored?.isDeleted?.() ? undefined : stored;
      // The model writes, with the events of this mutation and the revision it was checked against
      const write = async (action: () => Promise<unknown>) => {
        const store = { id, mutationId, key: m.ref.key, rev: current?._rev, logged: false };
        await this.pushContext.run(store, action);
        if (!store.logged) {
          // Written by a repository that raises no event: the change is logged all the same
          const object = await this.load(modelId, m.ref.key);
          await this.pushContext.run(store, () =>
            this.append(modelId, m.ref.key, object ? "upsert" : "delete", object?._rev)
          );
        }
      };
      if (m.op === "create") {
        if (stored) return this.keyInUse(mutationId, modelId, stored);
        // As the create operation of the model does, with the key the client chose
        const input = {
          ...prepareCreateInput(model, await sanitizeModelText(model, m.patch ?? {}), context),
          ...keyFields
        };
        const candidate = new model();
        candidate["load"](input);
        await checkModelParent(model, input[getParentRelation(model)?.attribute ?? ""], context);
        await candidate.prepareCreate?.(context);
        await checkModelPermission(candidate, context, "create", model);
        await checkModelLinks(model, input, context);
        const error = this.invalid(modelId, { ...input, _rev: 1 });
        if (error) return this.rejected(mutationId, "VALIDATION", error);
        // On the candidate: `prepareCreate` may have set the parent
        checkParentPresence(model, candidate);
        const unwritten = await this.beforeWrite(m, gate, call, input, [input]);
        if (unwritten) return unwritten;
        try {
          await this.pushContext.run({ id, mutationId }, () => createModel(candidate));
        } catch (err) {
          const existing = await this.load(modelId, m.ref.key);
          if (existing) return this.keyInUse(mutationId, modelId, existing);
          throw err;
        }
      } else if (m.op === "patch" || m.op === "delete") {
        if (!current || !this.isServed(current, modelId)) {
          call.silent = m.op === "delete";
          return m.op === "delete" ? { mutationId, status: "ok", rev: 0 } : this.conflict(mutationId, modelId);
        }
        await checkModelPermission(current, context, m.op === "patch" ? "update" : "delete", model, m.op);
        if ((current._rev ?? 0) !== m.baseRev) {
          return this.guardedConflict(mutationId, modelId, current);
        }
        // An object of a subclass is written by its own repository
        this.hook(modelId, current.getRepository());
        if (m.op === "delete") {
          const unwritten = await this.beforeWrite(m, gate, call, keyFields, Object.values(keyFields));
          if (unwritten) return unwritten;
          try {
            // The model decides what a delete is: it can keep the object and mark it
            await write(() => current.delete());
          } catch (err) {
            const reloaded = await this.load(modelId, m.ref.key);
            if (!reloaded) return { mutationId, status: "ok", rev: 0 };
            if ((reloaded._rev ?? 0) !== m.baseRev) return this.guardedConflict(mutationId, modelId, reloaded);
            throw err;
          }
          const kept = await this.load(modelId, m.ref.key);
          // Still there when its model only marks it
          return {
            mutationId,
            status: "ok",
            rev: kept && !kept.isDeleted?.() ? (await this.toSynced(modelId, kept)).rev : 0
          };
        }
        const before = (await this.toSynced(modelId, current)).object;
        let patched: typeof before;
        try {
          patched = applyDelta(before, m.patch, { budget: this.deltaBudget.getStore() });
        } catch (err) {
          if (!(err instanceof VersioningError)) throw err;
          this.log("DEBUG", "Sync.Push delta refused", err.message);
          return this.rejected(mutationId, "INVALID", err.message);
        }
        const after = await this.sanitizeChanges(model, before, patched);
        // Server-managed attributes keep their stored value; client-writable ones come from `after`
        const writable = sanitizeModelInput(model, after, context);
        const writableBefore = sanitizeModelInput(model, before, context);
        await checkModelLinks(model, writable, context, current);
        const managed = Object.fromEntries(Object.entries(before).filter(([key]) => !(key in writableBefore)));
        const data: any = { ...managed, ...writable, ...keyFields, _rev: m.baseRev + 1 };
        const error = this.invalid(modelId, data);
        if (error) {
          return this.rejected(mutationId, "VALIDATION", error);
        }
        // Moving the object to another parent needs the right to read that parent
        await checkModelReparent(model, current, writable, context);
        // Only the attributes the mutation changed are written (an untouched Date stays a Date, not its DTO
        // string); removed attributes are cleared explicitly.
        const removed = Object.fromEntries(
          Object.keys(writableBefore)
            .filter(key => !(key in data))
            .map(key => [key, undefined])
        );
        const changed = Object.fromEntries(
          Object.entries(data).filter(([key, value]) => !sameJson(value, before[key]))
        );
        // What a client cannot write below an attribute it replaces stays as stored
        const payload: any = { ...removed, ...keepNestedProtected(model, changed, current), _rev: m.baseRev + 1 };
        // The patch of a model reads a key with a dot as a path, below attributes that were not checked
        if (Object.keys(payload).some(key => key.includes("."))) {
          return this.rejected(mutationId, "INVALID", "A key of the patch is a path: a patch names attributes");
        }
        const unwritten = await this.beforeWrite(m, gate, call, { ...payload, ...keyFields }, [
          ...Object.values(keyFields),
          payload
        ]);
        if (unwritten) return unwritten;
        try {
          // The patch of the model, as its patch operation calls it
          await write(() => current.patch(payload));
        } catch (err) {
          const reloaded = await this.load(modelId, m.ref.key);
          if ((reloaded?._rev ?? 0) !== m.baseRev) return this.guardedConflict(mutationId, modelId, reloaded);
          throw err;
        }
      } else {
        return this.rejected(mutationId, "INVALID", `Unknown op ${(m as any).op}`);
      }
      const saved = await this.load(modelId, m.ref.key);
      return {
        mutationId,
        status: "ok",
        rev: saved?._rev ?? 0,
        object: saved && (await this.toSynced(modelId, saved)).object
      };
    } catch (err) {
      call.error = err as Error;
      if (WebdaError.isNotFound(err)) return this.rejected(mutationId, "NOT_FOUND", "Object not found");
      if (err instanceof WebdaError.Forbidden) return this.rejected(mutationId, "FORBIDDEN", err.message);
      // Asked to come back later, by a `Webda.BeforeOperation` listener for example
      if (WebdaError.getErrorStatus(err) === 429) return this.comeBackLater(mutationId, err as Error);
      if (budgetShared && (err instanceof MarkdownTooComplex || err instanceof ValidationTooComplex) && err.shared) {
        return undefined;
      }
      if (err instanceof InputTimeout) {
        // Alone, it must have a result: the client would send it first, and nothing after it, forever
        return budgetShared ? undefined : this.rejected(mutationId, BUSY, err.message);
      }
      // The client can correct it: a text that takes too much to parse, an input that nests too much...
      if (err instanceof WebdaError.BadRequest) return this.rejected(mutationId, "VALIDATION", err.message);
      this.log("ERROR", "Sync.Push mutation failed", err);
      return this.rejected(mutationId, "INTERNAL", "Internal error");
    }
  }

  /**
   * Stream of hints telling the client to pull: only a cursor, never object data
   *
   * A hint follows any write to a watched model, whether or not the caller may read the object: it tells that
   * something changed and when, not what. The pull applies the permissions. The caller must be allowed to read the
   * models as for a pull: their `Get` and `Query` operations are asked before the stream is given, so that a refusal
   * is the one of a call on every transport, then at each renewal of its authorization.
   * @param scopes - the sync scopes
   * @param _cursor - the client cursor (reserved)
   * @returns the hints
   */
  @Operation({
    id: "Sync.Watch",
    input: "SyncService.watch.input",
    output: "SyncService.watch.output",
    rest: { method: "post", path: "sync/watch" }
  })
  async watch(scopes: SyncScope[], _cursor?: string): Promise<AsyncGenerator<WatchEvent>> {
    const validated = await this.validateScopes(scopes);
    await this.authorizeRead(validated);
    const context = useContext<OperationContext>();
    // The system is not asked
    if (!context.isGlobalContext()) addOperationRenewal(context, () => this.renewRead(validated));
    return this.hints(new Set(validated.map(s => s.model)));
  }

  /**
   * Ask the `Get` and `Query` operations of the models of the scopes again for a watch that is still open, as
   * {@link authorizeRead} asked them when it opened
   * @param scopes - the validated scopes
   * @throws Forbidden, or the error of an authorizer, for a caller that lost the right to call one of them
   */
  protected async renewRead(scopes: { model: string; query: string }[]): Promise<void> {
    const gate = this.openGate();
    const context = useContext<OperationContext>();
    for (const scope of scopes) {
      const query = gate.ids.get(`${scope.model} modelQuery`);
      const get = gate.ids.get(`${scope.model} modelGet`);
      if (query) await renewOperationAccess(context, query, { input: { query: scope.query } });
      if (get) await renewOperationAccess(context, get, { step: "access" });
    }
  }

  /**
   * The hints of a watch
   * @param models - the models watched
   * @returns a hint after the writes to one of them, and the heartbeats
   */
  protected async *hints(models: Set<string>): AsyncGenerator<WatchEvent> {
    let pending: string | undefined;
    let last: string | undefined;
    let wake: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    const listener = (evt: { model: string; seq: string }) => {
      if (!models.has(evt.model)) return;
      pending = evt.seq;
      wake?.();
    };
    this.changes.on("change", listener);
    try {
      while (true) {
        if (!pending) {
          const keepAlive = this.parameters.watchKeepAlive;
          const beat = await new Promise<boolean>(resolve => {
            wake = () => resolve(false);
            if (keepAlive > 0) {
              timer = setTimeout(() => resolve(true), keepAlive);
              timer.unref?.();
            }
          });
          clearTimeout(timer);
          wake = undefined;
          if (beat) {
            yield { cursor: last ?? this.seqAt(Date.now() - parseDuration(this.parameters.overlap)), heartbeat: true };
            continue;
          }
        }
        await new Promise(resolve => setTimeout(resolve, this.parameters.watchDebounce));
        const cursor = pending;
        if (cursor === undefined) continue;
        pending = undefined;
        last = cursor;
        yield { cursor };
      }
    } finally {
      clearTimeout(timer);
      this.changes.off("change", listener);
    }
  }
}
