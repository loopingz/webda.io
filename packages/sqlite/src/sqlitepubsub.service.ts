import { PubSubService, ServiceParameters } from "@webda/core";
import type { SQLDatabase } from "@webda/sql";
import { CancelablePromise, JSONUtils } from "@webda/utils";
import { useLog } from "@webda/workout";
import { bindArguments } from "./connection.js";
import type { SQLiteConnectionParameters, SQLitePersistence } from "./connection.js";
import { acquireDatabase, releaseDatabase } from "./dbregistry.js";
import type { SQLiteHandle } from "./dbregistry.js";

/**
 * Configuration for {@link SQLitePubSubService}
 */
export class SQLitePubSubParameters extends ServiceParameters implements SQLiteConnectionParameters {
  /**
   * Channel name (defaults to the service name lowercased)
   */
  channel?: string;
  /**
   * Table holding the message log
   * @default "webda_pubsub"
   * @pattern /^[a-zA-Z_][a-zA-Z0-9_]*$/
   */
  table?: string;
  /**
   * Poll interval in ms for messages written by other processes
   * @default 100
   */
  pollInterval?: number;
  /**
   * Seconds a message is kept for slow consumers before being purged
   * @default 60
   */
  retention?: number;
  /**
   * Max messages fetched per poll
   * @default 100
   */
  batchSize?: number;
  /**
   * Create the table on init
   * @default true
   */
  autoCreateTable?: boolean;
  /**
   * Omitted: in-process only (services sharing `database.name`); set: file shared by the processes of one host
   */
  persistence?: SQLitePersistence;
  /**
   * Services giving the same database name share one handle
   */
  database?: SQLDatabase;
  /**
   * PRAGMA busy_timeout in ms
   * @default 5000
   */
  busyTimeout?: number;
  /**
   * Extra PRAGMAs run on open
   */
  pragmas?: Record<string, string | number>;

  /**
   * @override
   * @param params - the input parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.table ??= "webda_pubsub";
    this.pollInterval ??= 100;
    this.retention ??= 60;
    this.batchSize ??= 100;
    this.autoCreateTable ??= true;
    this.busyTimeout ??= 5000;
    return this;
  }
}

/**
 * Subscriber interface
 */
interface Subscriber<T> {
  /**
   * Callback
   */
  callback: (event: T) => Promise<void>;
  /**
   * Proto
   */
  proto?: { new (): T };
  /**
   * Last delivered message id: only messages published after the subscription are delivered
   */
  cursor: number;
}

/**
 * Pub/sub on a SQLite message log read through per-subscriber cursors: SQLite has no LISTEN/NOTIFY.
 *
 * Publishers of this process wake the subscribers immediately through the shared handle; other processes on the
 * same host (file mode) are detected by polling `PRAGMA data_version` every `pollInterval`. Delivery is at-most-once
 * per subscriber while subscribed; a subscriber offline longer than `retention` misses messages (use SQLiteQueue
 * for guaranteed delivery). Not a network bus.
 *
 * @WebdaModda SQLitePubSub
 */
export default class SQLitePubSubService<
  T = any,
  K extends SQLitePubSubParameters = SQLitePubSubParameters
> extends PubSubService<T, K> {
  /**
   * Handle
   */
  protected handle?: SQLiteHandle;
  /**
   * Subscribers
   */
  protected subscribers: Set<Subscriber<T>> = new Set();
  /**
   * Timer
   */
  protected timer?: NodeJS.Timeout;
  /**
   * Data version
   */
  protected dataVersion?: number;
  /**
   * Last purge
   */
  protected lastPurge = 0;
  /**
   * Polling
   */
  protected polling = false;
  /**
   * Wake-up by a publisher of this process (the shared handle emits for every table)
   * @param table - the written table
   */
  protected onChanged = (table: string) => {
    if (table === this.table) {
      this.poll(true);
    }
  };
  /**
   * A transaction released the connection: deliver what it committed
   */
  protected onReleased = () => {
    this.poll(true);
  };

  /**
   * Get the validated table name
   * @returns the validated table name
   */
  protected get table(): string {
    return this.parameters.table!;
  }

  /**
   * Return the channel name
   * @returns the channel name
   */
  protected channel(): string {
    return this.parameters.channel ?? this.getName().toLowerCase();
  }

  /**
   * Current time in ms, overridable by tests
   * @returns epoch ms
   */
  protected now(): number {
    return Date.now();
  }

  /**
   * Get the client
   * @returns the client
   * @throws when the service is not initialized
   */
  protected get client() {
    if (!this.handle) {
      throw new Error("SQLitePubSub not connected");
    }
    return this.handle.client;
  }

  /**
   * @override
   */
  resolve(): this {
    super.resolve();
    this.parameters.with(params => {
      const { pollInterval } = params;
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = setInterval(() => this.poll(false), pollInterval);
      }
    });
    return this;
  }

  /**
   * Open the database of the parameters and prepare the table
   * @param params - the parameters, read to be followed
   * @returns what closes it
   */
  protected async connect(params: K): Promise<() => void> {
    const { table, autoCreateTable } = params;
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table!)) {
      throw new Error(`Invalid table name "${table}" — must match /^[a-zA-Z_][a-zA-Z0-9_]*$/`);
    }
    const handle = await acquireDatabase(params, this.getName());
    this.handle = handle;
    try {
      if (autoCreateTable) {
        // AUTOINCREMENT: a monotonic cursor, never reused after the purge
        await this.client.query(
          `CREATE TABLE IF NOT EXISTS ${table} (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL)`
        );
        await this.client.query(`CREATE INDEX IF NOT EXISTS ${table}_channel_idx ON ${table} (channel, id)`);
      }
      // The identifiers of another database or table are not the ones the subscribers have read up to
      if (this.subscribers.size) {
        const cursor = this.lastId();
        this.subscribers.forEach(sub => (sub.cursor = cursor));
      }
      this.dataVersion = undefined;
    } catch (err) {
      this.disconnect();
      throw err;
    }
    handle.events.on("changed", this.onChanged);
    handle.events.on("released", this.onReleased);
    return () => this.disconnect();
  }

  /**
   * Release the database: it closes when no other service uses it
   */
  protected disconnect(): void {
    if (this.handle) {
      this.handle.events.off("changed", this.onChanged);
      this.handle.events.off("released", this.onReleased);
      releaseDatabase(this.handle);
      this.handle = undefined;
    }
  }

  /**
   * Identifier of the last message of the table
   * @returns the identifier, 0 for an empty table
   */
  protected lastId(): number {
    return Number(this.client.db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM ${this.table}`).get()!.id);
  }

  /**
   * @override
   * @returns this service
   */
  async init(): Promise<this> {
    await super.init();
    await this.parameters.with(params => this.connect(params));
    return this;
  }

  /**
   * @override
   * @param event - the event to publish
   */
  async sendMessage(event: T): Promise<void> {
    const client = this.client;
    this.metrics?.messages_sent?.inc();
    const now = this.now();
    await client.query(`INSERT INTO ${this.table} (channel, payload, created_at) VALUES (?1, ?2, ?3)`, [
      this.channel(),
      JSONUtils.stringify(event),
      now
    ]);
    // Purge the messages older than the retention, at most every retention / 2
    const retentionMs = this.parameters.retention! * 1000;
    if (now - this.lastPurge >= retentionMs / 2) {
      this.lastPurge = now;
      await client.query(`DELETE FROM ${this.table} WHERE created_at < ?1`, [now - retentionMs]);
    }
    this.handle!.events.emit("changed", this.table);
  }

  /**
   * @override
   * @returns 0 — pub/sub is transient, no queueing
   */
  async size(): Promise<number> {
    return 0;
  }

  /**
   * @override
   * @param callback - invoked with each event received
   * @param eventPrototype - optional class to rehydrate JSON into
   * @param onBind - invoked once the subscription is registered
   * @returns a cancelable subscription handle
   */
  consume(
    callback: (event: T) => Promise<void>,
    eventPrototype?: { new (): T },
    onBind?: () => void
  ): CancelablePromise {
    // Like LISTEN: only the messages published after the subscription
    const cursor = this.lastId();
    const entry: Subscriber<T> = { callback, proto: eventPrototype, cursor };
    this.subscribers.add(entry);
    this.timer ??= setInterval(() => this.poll(false), this.parameters.pollInterval);
    onBind?.();
    return new CancelablePromise(
      resolve => resolve(),
      async () => {
        this.subscribers.delete(entry);
        if (this.subscribers.size === 0 && this.timer) {
          clearInterval(this.timer);
          this.timer = undefined;
        }
      }
    );
  }

  /**
   * Deliver the new messages of each subscriber
   *
   * Synchronous (DatabaseSync), so polls never overlap; the callbacks run asynchronously.
   * @param force - read even when PRAGMA data_version did not change (a write by this process is not reflected)
   */
  protected poll(force: boolean): void {
    // While a transaction holds the connection, its uncommitted messages would be read (and the cursor moved past ids
    // a rollback gives back): wait for its release
    if (!this.handle || this.polling || this.subscribers.size === 0 || this.handle.client.isHeld()) {
      return;
    }
    this.polling = true;
    try {
      if (!force) {
        const version = Number(this.handle.db.prepare("PRAGMA data_version").get()!.data_version);
        if (version === this.dataVersion) {
          return;
        }
        this.dataVersion = version;
      }
      const sql = `SELECT id, payload FROM ${this.table} WHERE channel = ?1 AND id > ?2 ORDER BY id LIMIT ?3`;
      const read = this.handle.db.prepare(sql);
      // A full batch may hide more rows (a burst from another process): read again until a batch is short
      let more = true;
      while (more) {
        more = false;
        for (const sub of [...this.subscribers]) {
          const rows = read.all(
            ...bindArguments(this.handle.db, sql, [this.channel(), sub.cursor, this.parameters.batchSize!])
          ) as unknown as {
            id: number;
            payload: string;
          }[];
          for (const row of rows) {
            sub.cursor = Number(row.id);
            this.dispatch(sub, row.payload);
          }
          more ||= rows.length >= this.parameters.batchSize!;
        }
      }
    } catch (err) {
      useLog("WARN", `SQLitePubSub poll failed: ${(err as Error).message}`);
    } finally {
      this.polling = false;
    }
  }

  /**
   * Decode a message and run a subscriber callback on it
   * @param sub - the subscriber
   * @param payload - the stored JSON
   */
  protected dispatch(sub: Subscriber<T>, payload: string): void {
    let raw: any;
    try {
      raw = JSONUtils.parse(payload);
    } catch (err) {
      this.metrics?.errors?.inc();
      useLog("WARN", `SQLitePubSub invalid payload: ${(err as Error).message}`);
      return;
    }
    this.metrics?.messages_received?.inc();
    const event = sub.proto && raw ? this.fillEvent(new sub.proto(), raw) : (raw as T);
    const start = Date.now();
    sub
      .callback(event)
      .catch(err => {
        this.metrics?.errors?.inc();
        useLog("WARN", `SQLitePubSub callback failed: ${(err as Error).message}`);
      })
      .finally(() => {
        this.metrics?.processing_duration?.observe((Date.now() - start) / 1000);
      });
  }

  /**
   * Release what a failed `init()` opened
   * @override
   */
  async retryInit(): Promise<this> {
    await this.stop();
    return this.init();
  }

  /**
   * @override
   */
  async stop(): Promise<void> {
    this.subscribers.clear();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.disconnect();
    await super.stop();
  }
}

export { SQLitePubSubService };
