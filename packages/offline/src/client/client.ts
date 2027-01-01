import type { MergeResult, Resolution, VersioningConfig } from "@webda/versioning";
import { refId, serializeKey, type SyncRef, type SyncScope } from "../protocol/index.js";
import { Collection } from "./collection.js";
import { settleConflict, strategyResolutions } from "./conflicts.js";
import { Emitter } from "./emitter.js";
import { clone, deepEqual, type LocalRecord } from "./record.js";
import type { SealedOptions } from "./sealed.js";
import { ServerBusyError, SyncEngine } from "./sync.js";
import type { StorageAdapter } from "./storage/storage.js";
import type { Transport } from "./transport/transport.js";

/**
 * Sync status type definition
 */
export type SyncStatus = "idle" | "syncing" | "offline" | "error";

/**
 * Change event interface
 */
export interface ChangeEvent {
  /**
   * Ref
   */
  ref: SyncRef;
  /**
   * Object
   */
  object: any | null;
  /**
   * Origin
   */
  origin: "local" | "remote";
}

/**
 * Conflict info interface
 */
export interface ConflictInfo {
  /**
   * Ref
   */
  ref: SyncRef;
  /** Common ancestor, null when the object was created on both sides */
  ancestor: any | null;
  /** Local value, null for a local delete */
  ours: any | null;
  /** Server value, null when deleted on the server */
  theirs: any | null;
  /**
   * Result
   */
  result: MergeResult<any>;
}

/**
 * Conflict strategy type definition
 */
export type ConflictStrategy =
  "manual" | "server-wins" | "client-wins" | ((info: ConflictInfo) => Promise<Map<string, Resolution> | "defer">);

/**
 * Offline client options interface
 */
export interface OfflineClientOptions {
  /**
   * Storage
   */
  storage: StorageAdapter;
  /**
   * Transport
   */
  transport: Transport;
  /**
   * Scopes
   */
  scopes: SyncScope[];
  /**
   * On conflict
   * @default "manual"
   */
  onConflict?: ConflictStrategy;
  /** Milliseconds between automatic syncs, 0 disables the timer @default 30000 */
  syncInterval?: number;
  /** Primary key fields per model @default ["uuid"] */
  primaryKeys?: Record<string, string[]>;
  /** `@webda/versioning` config (arrayId, string strategies) */
  versioning?: VersioningConfig;
  /** Retry backoff in milliseconds (sync retries and watch reconnections) @default { base: 1000, max: 60000 } */
  retry?: { base: number; max: number };
  /** Mutations per push request, at most the server `maxMutations` @default 100 */
  pushBatchSize?: number;
  /** Sealed fields opened on read with an unlocked vault (`@webda/sealed-client`), kept sealed in the local storage */
  sealed?: SealedOptions;
}

/**
 * Offline-first replica of the SyncService scopes
 */
export class OfflineClient extends Emitter<{
  change: ChangeEvent;
  status: SyncStatus;
  conflict: ConflictInfo;
  error: unknown;
}> {
  /**
   * Storage
   */
  readonly storage: StorageAdapter;
  /**
   * Options
   */
  readonly options: Required<Omit<OfflineClientOptions, "versioning" | "sealed">> & {
    versioning: VersioningConfig;
    sealed?: SealedOptions;
  };
  /**
   * Collections
   */
  protected collections = new Map<string, Collection<any>>();

  /**
   * Create a new OfflineClient instance
   * @param options - client options
   */
  constructor(options: OfflineClientOptions) {
    super();
    this.options = {
      storage: options.storage,
      transport: options.transport,
      scopes: options.scopes,
      onConflict: options.onConflict ?? "manual",
      syncInterval: options.syncInterval ?? 30000,
      primaryKeys: options.primaryKeys ?? {},
      versioning: options.versioning ?? {},
      retry: options.retry ?? { base: 1000, max: 60000 },
      pushBatchSize: options.pushBatchSize ?? 100,
      sealed: options.sealed
    };
    this.storage = options.storage;
  }

  /**
   * Return its primary key fields
   * @param model - model identifier
   * @returns its primary key fields
   */
  pkFields(model: string): string[] {
    return this.options.primaryKeys[model] ?? ["uuid"];
  }

  /**
   * Return the canonical key
   * @param model - model identifier
   * @param key - scalar key or object holding the key fields
   * @returns the canonical key
   */
  keyOf(model: string, key: unknown): string {
    const canonical = serializeKey(this.pkFields(model), key);
    if (canonical === undefined) {
      throw new Error(`Invalid key for ${model}: ${JSON.stringify(key)}`);
    }
    return canonical;
  }

  /**
   * Return the collection of that model
   * @param model - model identifier
   * @returns the collection of that model
   */
  collection<T = any>(model: string): Collection<T> {
    if (!this.collections.has(model)) this.collections.set(model, new Collection<T>(this, model));
    return this.collections.get(model)!;
  }

  /**
   * Emit a change event (used by collections and the sync engine)
   * @param event - the change
   */
  notify(event: ChangeEvent): void {
    this.emit("change", event);
  }

  /**
   * Emit an error event (used by collections: a sealed value that does not open)
   * @param error - the error
   */
  fail(error: unknown): void {
    this.emit("error", error);
  }

  /**
   * Engine
   */
  protected engine = new SyncEngine(this);
  /**
   * Running
   */
  protected running?: Promise<void>;
  /**
   * Again
   */
  protected again = false;

  /**
   * Effective scopes: the last `setScopes()` call wins until the constructor scopes change (an app update shipping
   * new scopes replaces them), otherwise the constructor scopes
   * @returns the current scopes
   */
  async getScopes(): Promise<SyncScope[]> {
    const explicit = await this.storage.getMeta<SyncScope[]>("scopes");
    if (explicit === undefined) return this.options.scopes;
    const declared = await this.storage.getMeta<SyncScope[]>("declaredScopes");
    return declared === undefined || deepEqual(declared, this.options.scopes) ? explicit : this.options.scopes;
  }

  /**
   * Replace the scopes: the next sync resyncs every scope. They are persisted and win over the constructor scopes
   * until the app is started with different constructor scopes.
   * @param scopes - the new scopes
   */
  async setScopes(scopes: SyncScope[]): Promise<void> {
    const previous = (await this.storage.getMeta<SyncScope[]>("syncedScopes")) ?? (await this.getScopes());
    await this.storage.setMeta("declaredScopes", this.options.scopes);
    await this.storage.setMeta("scopes", scopes);
    await this.switchScopes(previous, scopes);
  }

  /**
   * Run the scope change of `setScopes()` when the effective scopes differ from the ones the replica was synced with
   * (constructor scopes changed by an app update, or a replica written before the scopes were recorded)
   */
  protected async reconcileScopes(): Promise<void> {
    const effective = await this.getScopes();
    const declared = await this.storage.getMeta<SyncScope[]>("declaredScopes");
    if (!deepEqual(declared, this.options.scopes)) {
      // New constructor scopes replace any explicit ones
      if (declared !== undefined) await this.storage.setMeta("scopes", undefined);
      await this.storage.setMeta("declaredScopes", this.options.scopes);
    }
    const synced = await this.storage.getMeta<SyncScope[]>("syncedScopes");
    if (deepEqual(synced, effective)) return;
    if (synced === undefined && (await this.storage.getMeta("cursor")) === undefined) {
      // Fresh replica: nothing to reset
      await this.storage.setMeta("syncedScopes", effective);
      return;
    }
    await this.switchScopes(synced ?? [], effective);
  }

  /**
   * Move the replica to new scopes: bump the epoch, reset the cursor, drop synced records of models no scope covers
   * @param previous - the scopes the replica was synced with
   * @param scopes - the new scopes
   */
  protected async switchScopes(previous: SyncScope[], scopes: SyncScope[]): Promise<void> {
    const kept = new Set(scopes.map(s => s.model));
    // Bump the epoch first: a running pull stops persisting its cursor
    await this.storage.setMeta("scopesEpoch", ((await this.storage.getMeta<number>("scopesEpoch")) ?? 0) + 1);
    await this.storage.setMeta("syncedScopes", scopes);
    await this.storage.setMeta("cursor", undefined);
    // Synced records of models no scope covers any more are dropped, local changes are kept
    for (const model of new Set(previous.map(s => s.model))) {
      if (kept.has(model)) continue;
      for (const record of await this.storage.scan(model)) {
        await this.exclusive(async () => {
          if ((await this.storage.getRecord(record.id))?.state !== "synced") return;
          await this.storage.deleteRecords([record.id]);
          this.notify({ ref: record.ref, object: null, origin: "remote" });
        });
      }
    }
  }

  /**
   * Push then pull; concurrent calls share one run (and trigger one more if needed).
   * A push refused by the server (non-zero status) does not block the pull: the push error is thrown after it.
   * @returns resolves when the replica is up to date, rejects with the first push or pull error
   */
  sync(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.reconcileScopes();
          try {
            await this.engine.push();
          } catch (err) {
            const status = (err as any)?.status;
            // Network failures stop here; a refusal (403 for a read-only user...) must not freeze the replica
            if (typeof status === "number" && status !== 0) await this.engine.pull();
            throw err;
          }
          await this.engine.pull();
        } while (this.again);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  /**
   * Status
   */
  protected _status: SyncStatus = "idle";
  /**
   * Timer
   */
  protected timer?: ReturnType<typeof setInterval>;
  /**
   * Retry timer
   */
  protected retryTimer?: ReturnType<typeof setTimeout>;
  /**
   * Failures
   */
  protected failures = 0;
  /**
   * Watch abort
   */
  protected watchAbort?: AbortController;
  /**
   * Stopped
   */
  protected stopped = true;
  /**
   * Starting
   */
  protected starting?: Promise<void>;
  /**
   * Generation
   */
  protected generation = 0;
  /**
   * Online listener
   * @returns the result
   */
  protected onlineListener = () => void this.run();

  /**
   * Get the current sync status
   * @returns the current sync status
   */
  get status(): SyncStatus {
    return this._status;
  }

  /**
   * Set the status
   * @param status - the new status
   */
  protected setStatus(status: SyncStatus): void {
    if (status === this._status) return;
    this._status = status;
    this.emit("status", status);
  }

  /**
   * Sync with status tracking and backoff; never throws
   */
  protected async run(): Promise<void> {
    clearTimeout(this.retryTimer);
    this.setStatus("syncing");
    try {
      await this.sync();
      this.failures = 0;
      this.setStatus("idle");
    } catch (err) {
      this.failures++;
      const status = (err as any)?.status;
      this.setStatus(status === undefined || status === 0 ? "offline" : "error");
      this.emit("error", err);
      if (this.stopped) return;
      const { base, max } = this.options.retry;
      // Changes the server asked to send later are not due before the time it gave
      const wait = err instanceof ServerBusyError ? err.retryAfter : 0;
      this.retryTimer = setTimeout(
        () => void this.run(),
        Math.max(Math.min(base * 2 ** (this.failures - 1), max), wait)
      );
    }
  }

  /**
   * Initial sync, then the timer, `online` events and watch hints; concurrent calls share one start
   * @returns resolves after the initial sync (a failed one is retried, never rejected)
   */
  start(): Promise<void> {
    if (!this.starting) {
      this.stopped = false;
      this.starting = this.doStart(this.generation);
    }
    return this.starting;
  }

  /**
   * Perform do start
   * @param generation - start generation, stale once stop() was called
   */
  protected async doStart(generation: number): Promise<void> {
    await this.run();
    if (generation !== this.generation) return;
    if (this.options.syncInterval > 0) {
      this.timer = setInterval(() => void this.run(), this.options.syncInterval);
    }
    (globalThis as any).addEventListener?.("online", this.onlineListener);
    if (this.options.transport.watch) {
      this.watchAbort = new AbortController();
      void this.watchLoop(this.watchAbort.signal);
    }
  }

  /**
   * Pull on every watch hint (heartbeats excepted), reconnecting with the retry backoff when the stream ends.
   * The backoff resets after a connection that yielded an event; 401, 403 and 404 stop the loop (polling goes on).
   * @param signal - stops the loop
   */
  protected async watchLoop(signal: AbortSignal): Promise<void> {
    let attempts = 0;
    while (!signal.aborted) {
      try {
        for await (const hint of this.options.transport.watch!({ scopes: await this.getScopes() }, signal)) {
          if (signal.aborted) return;
          attempts = 0;
          // Heartbeats only keep the connection alive
          if (hint.heartbeat) continue;
          await this.run();
        }
      } catch (err) {
        if (signal.aborted) return;
        if ([401, 403, 404].includes((err as any)?.status)) {
          // Retrying cannot succeed: report it, polling still keeps the replica correct
          this.emit("error", err);
          return;
        }
      }
      if (signal.aborted) return;
      const { base, max } = this.options.retry;
      const delay = Math.min(base * 2 ** attempts++, max);
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(wait);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const wait = setTimeout(done, delay);
        signal.addEventListener("abort", done);
      });
    }
  }

  /**
   * Stop the timers and the watch stream
   */
  stop(): void {
    this.stopped = true;
    this.generation++;
    this.starting = undefined;
    clearInterval(this.timer);
    clearTimeout(this.retryTimer);
    this.watchAbort?.abort();
    (globalThis as any).removeEventListener?.("online", this.onlineListener);
  }

  /**
   * Return the conflict description
   * @param record - a record in conflict state
   * @returns the conflict description
   */
  protected info(record: LocalRecord): ConflictInfo {
    return {
      ref: record.ref,
      ancestor: clone(record.conflict!.ancestor),
      ours: clone(record.current),
      theirs: clone(record.base),
      result: clone(record.conflict!.result)
    };
  }

  /**
   * Store a rebased record, applying the conflict strategy when it is in conflict
   * @param record - the rebased record, null to remove it
   * @returns the stored record, null when removed
   */
  async applyConflictStrategy(record: LocalRecord | null): Promise<LocalRecord | null> {
    return this.storeOutcome(record, await this.resolveStrategy(record));
  }

  /**
   * Run the conflict strategy on a rebased record without storing anything
   * @param record - the rebased record, null when it is to be removed
   * @param apply - false skips the strategy (conflict stays open and is announced)
   * @returns the record to store, null to remove it
   */
  async resolveStrategy(record: LocalRecord | null, apply: boolean = true): Promise<LocalRecord | null> {
    if (record?.state !== "conflict") return record;
    const info = this.info(record);
    const resolutions = apply ? await strategyResolutions(this.options.onConflict, info) : "defer";
    if (resolutions === "defer") {
      this.emit("conflict", info);
      return record;
    }
    return settleConflict(record, resolutions);
  }

  /**
   * Write the outcome of a rebase
   * @param record - the rebased record (identifies the stored one)
   * @param out - the record to store, null to remove
   * @returns the stored record, null when removed
   */
  async storeOutcome(record: LocalRecord | null, out: LocalRecord | null): Promise<LocalRecord | null> {
    if (out === null) {
      if (record) {
        await this.storage.deleteRecords([record.id]);
        this.notify({ ref: record.ref, object: null, origin: "remote" });
      }
      return null;
    }
    await this.storage.putRecords([out]);
    this.notify({ ref: out.ref, object: clone(out.current), origin: "remote" });
    return out;
  }

  /**
   * Return the open conflicts
   * @returns the open conflicts
   */
  async conflicts(): Promise<ConflictInfo[]> {
    return (await this.storage.scanPending()).filter(r => r.state === "conflict").map(r => this.info(r));
  }

  /**
   * The last change of the storage started
   */
  private lastChange: Promise<unknown> = Promise.resolve();

  /**
   * Read records then write them without another change in between: the application edits objects during a sync. The
   * storage has no transaction over a read and a write
   * @param change - the reads and the writes; it must not wait for the application, the server, nor another change
   * @returns what it returns
   */
  exclusive<R>(change: () => Promise<R>): Promise<R> {
    const run = this.lastChange.then(change);
    this.lastChange = run.catch(() => {});
    return run;
  }

  /**
   * Resolve an open conflict; the record is pushed by the next sync
   * @param ref - the object
   * @param resolutions - path → resolution for every conflict ("" for a delete-modify on the whole object)
   * @returns resolves when the change is stored
   */
  async resolve(ref: SyncRef, resolutions: Map<string, Resolution>): Promise<void> {
    return this.exclusive(async () => {
      const record = await this.storage.getRecord(refId(ref));
      if (record?.state !== "conflict") throw new Error(`No open conflict on ${refId(ref)}`);
      const settled = settleConflict(record, resolutions);
      if (settled === null) {
        await this.storage.deleteRecords([record.id]);
        this.notify({ ref, object: null, origin: "local" });
        return;
      }
      await this.storage.putRecords([settled]);
      this.notify({ ref, object: clone(settled.current), origin: "local" });
    });
  }

  /**
   * Drop local changes of an object (error or conflict): back to the last server value.
   * A never-confirmed create is forgotten; when it was already sent (its response may have been lost) a
   * tombstone is kept instead, so the next sync deletes the object the server may have created.
   * @param ref - the object
   * @returns resolves when the change is stored
   */
  async discard(ref: SyncRef): Promise<void> {
    return this.exclusive(async () => {
      const record = await this.storage.getRecord(refId(ref));
      if (!record) return;
      if (record.base === null && record.pendingMutationId !== undefined) {
        await this.storage.putRecords([
          { ...record, current: null, state: "deleted", conflict: undefined, error: undefined }
        ]);
        this.notify({ ref, object: null, origin: "local" });
        return;
      }
      if (record.base === null) {
        await this.storage.deleteRecords([record.id]);
        this.notify({ ref, object: null, origin: "local" });
        return;
      }
      await this.storage.putRecords([
        { id: record.id, ref, base: record.base, baseRev: record.baseRev, current: clone(record.base), state: "synced" }
      ]);
      this.notify({ ref, object: clone(record.base), origin: "local" });
    });
  }
}
