import { PubSubService, ServiceParameters } from "@webda/core";
import { CancelablePromise, JSONUtils } from "@webda/utils";
import { useLog } from "@webda/workout";
import pg, { ClientConfig, PoolConfig } from "pg";
import { acquirePool, releasePool } from "./pgpool.js";
import { HEARTBEAT_INTERVAL, PostgresListener } from "./pglisten.js";

/**
 * NOTIFY's payload limit is 8000 bytes (the underlying NAMEDATALEN /
 * NOTIFY_PAYLOAD_LIMIT). We keep a small safety margin to leave room for
 * the protocol overhead.
 */
const NOTIFY_PAYLOAD_MAX = 7900;

/**
 * Configuration for {@link PostgresPubSubService}.
 */
export class PostgresPubSubParameters extends ServiceParameters {
  /**
   * Channel name passed to LISTEN / NOTIFY. Must be a valid Postgres
   * identifier (lowercased, no quoting). Defaults to the service name.
   * @pattern ^[a-z_][a-z0-9_]*$
   * @example "myapp_events"
   * @example "user_notifications"
   * @example "cache_invalidation"
   * @example "orders"
   */
  channel?: string;
  /**
   * Connection settings forwarded to `pg.Client`. By default `pg` reads
   * standard PG* environment variables.
   *
   * Can be encrypted with `webda config encrypt`
   * @secret password,connectionString
   */
  postgresqlServer?: ClientConfig;
  /**
   * Reconnect delay in milliseconds when the LISTEN connection drops. A
   * randomized jitter is added to keep crash-loop reconnects from
   * stampeding.
   *
   * @default 500
   */
  reconnectDelay?: number;
  /**
   * Milliseconds between two checks of the LISTEN connection, 0 to disable them
   *
   * A server that does not answer until the next check is given up: the service connects again. The connection can
   * stay open without it, behind a proxy for example.
   *
   * @default 15000
   */
  heartbeatInterval?: number;
  /**
   * Milliseconds after which a message that PostgreSQL did not accept fails: it may still be sent
   *
   * @default 10000
   */
  publishTimeout?: number;

  /**
   * @override
   * @param params - the input parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.heartbeatInterval ??= HEARTBEAT_INTERVAL;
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
}

/**
 * Pub/sub backed by Postgres' native LISTEN / NOTIFY. A long-lived
 * `pg.Client` (NOT a pool — pools rotate connections, but each LISTEN is
 * scoped to the connection that issued it) holds the subscription;
 * publishes go through `pg_notify(channel, payload)`. The 8 kB NOTIFY
 * payload cap is enforced in {@link sendMessage} — for larger payloads,
 * stash them in a row and notify the row id.
 *
 * Disconnects trigger a randomized-backoff reconnect so the listener
 * survives transient network or restart blips. PostgreSQL keeps no message for
 * it: `PubSub.MessagesMissed` is then emitted.
 *
 * @WebdaModda PostgresPubSub
 */
export default class PostgresPubSubService<
  T = any,
  K extends PostgresPubSubParameters = PostgresPubSubParameters
> extends PubSubService<T, K> {
  /**
   * Long-lived LISTEN connection. One per service instance because LISTEN is
   * scoped to the connection that issued it — a pool would silently rotate
   * and drop the subscription.
   */
  protected listener?: PostgresListener;
  /**
   * Shared pool used for the publish side (`pg_notify`). Acquired from
   * the per-config pool registry so multiple services that target the
   * same database share connections instead of each spinning up their
   * own pool. Subscribe-only services skip this and never publish.
   */
  protected publishPool?: pg.Pool;
  /**
   * The server {@link publishPool} is acquired for, and released with
   */
  protected publishServer?: PoolConfig;
  /**
   * Local callback registrations. Notifications dispatch to all of them.
   */
  protected callbacks: Set<Subscriber<T>> = new Set();
  /**
   * Channel name used for LISTEN/NOTIFY. Resolved at init time so we can
   * default to the service's name when not configured.
   * @returns the channel name
   */
  protected channel(): string {
    return this.parameters.channel ?? this.getName().toLowerCase();
  }

  /**
   * @override
   * @returns this service
   */
  async init(): Promise<this> {
    await super.init();
    let reconnection = false;
    await this.parameters.with(async params => {
      await this.connect(params);
      // PostgreSQL kept no message while the listener was replaced
      if (reconnection) void this.messagesMissed();
      reconnection = true;
      return () => this.disconnect();
    });
    return this;
  }

  /**
   * Open the LISTEN connection, reconnecting on disconnects.
   * @param params - the parameters, read to be followed
   */
  protected async connect(params: K): Promise<void> {
    const server = params.postgresqlServer;
    const listener = new PostgresListener(server, params.channel ?? this.getName().toLowerCase(), {
      name: "PostgresPubSub",
      reconnectDelay: params.reconnectDelay!,
      heartbeatInterval: params.heartbeatInterval,
      onNotification: payload => this.dispatch(payload),
      onReconnect: () => void this.messagesMissed()
    });
    // Kept before it connects: a stop meanwhile closes it, and it reconnects by itself after a failure
    this.listener = listener;
    this.publishServer = server as PoolConfig;
    await listener.connect();
  }

  /**
   * Replace the listener of the failed `init()`: with both, each message would arrive twice. The subscriptions made
   * meanwhile are kept
   *
   * @override
   * @returns this service
   */
  async retryInit(): Promise<this> {
    await this.disconnect();
    return this.init();
  }

  /**
   * Close the LISTEN connection and release the pool of the publications
   */
  protected async disconnect(): Promise<void> {
    const listener = this.listener;
    this.listener = undefined;
    await listener?.stop();
    if (this.publishPool) {
      this.publishPool = undefined;
      await releasePool(this.publishServer);
    }
  }

  /**
   * @override
   * @returns whether the LISTEN connection is open
   */
  isConnected(): boolean {
    return this.listener?.connected === true;
  }

  /**
   * Decode a notification payload and run every registered callback
   * against it.
   * @param payload - the raw NOTIFY payload string
   */
  protected dispatch(payload: string): void {
    let raw: any;
    try {
      raw = payload === "" ? undefined : JSONUtils.parse(payload);
    } catch (err) {
      this.metrics?.errors?.inc();
      useLog("WARN", `PostgresPubSub invalid payload: ${(err as Error).message}`);
      return;
    }
    this.metrics?.messages_received?.inc();
    for (const sub of this.callbacks) {
      const event = sub.proto && raw ? this.fillEvent(new sub.proto(), raw) : (raw as T);
      const start = Date.now();
      const work = sub
        .callback(event)
        .catch(err => {
          this.metrics?.errors?.inc();
          useLog("ERROR", `PostgresPubSub callback failed: ${(err as Error).message}`);
        })
        .finally(() => {
          this.metrics?.processing_duration?.observe((Date.now() - start) / 1000);
        });
      this.trackCallback(work);
    }
  }

  /**
   * @override
   * @param event - the event to publish
   */
  async sendMessage(event: T): Promise<void> {
    if (!this.isConnected()) throw new Error("PostgresPubSub not connected");
    const payload = JSONUtils.stringify(event);
    if (Buffer.byteLength(payload, "utf-8") > NOTIFY_PAYLOAD_MAX) {
      throw new Error(
        `PostgresPubSub payload exceeds Postgres' 8 kB NOTIFY limit. Stash large payloads in a row and notify the row id instead.`
      );
    }
    this.metrics?.messages_sent?.inc();
    // Lazily acquire a shared publish pool: subscribe-only services never
    // call sendMessage and so never pay the connection cost. Acquired
    // pools are reference-counted in the registry, so multiple postgres
    // services pointing at the same database share connections.
    if (!this.publishPool) {
      this.publishPool = acquirePool(this.publishServer);
    }
    await this.publish(this.publishPool, payload);
  }

  /**
   * Send a payload, at most during `publishTimeout`
   * @param pool - the pool
   * @param payload - the payload
   */
  protected async publish(pool: pg.Pool, payload: string): Promise<void> {
    const timeout = this.parameters.publishTimeout!;
    let timer: NodeJS.Timeout;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`PostgresPubSub message not accepted after ${timeout}ms: it may be lost`);
        this.metrics?.errors?.inc();
        this.log("ERROR", err.message);
        reject(err);
      }, timeout);
    });
    // `query_timeout` closes the connection that does not answer, the timer also covers the wait for a connection
    const query: pg.QueryConfig & { query_timeout: number } = {
      text: "SELECT pg_notify($1, $2)",
      values: [this.channel(), payload],
      query_timeout: timeout
    };
    try {
      await Promise.race([pool.query(query), expired]);
    } finally {
      clearTimeout(timer!);
    }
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
   * @returns a subscription handle, already settled: its `cancel()` unsubscribes, and the `stop()` of the service
   * waits for the callbacks in progress
   */
  consume(
    callback: (event: T) => Promise<void>,
    eventPrototype?: { new (): T },
    onBind?: () => void
  ): CancelablePromise {
    const entry: Subscriber<T> = { callback, proto: eventPrototype };
    this.callbacks.add(entry);
    onBind?.();
    return new CancelablePromise(
      resolve => resolve(),
      async () => {
        this.callbacks.delete(entry);
      }
    );
  }

  /**
   * @override
   */
  async stop(): Promise<void> {
    this.callbacks.clear();
    await this.waitForTrackedCallbacks();
    await this.disconnect();
    await super.stop();
  }
}

export { PostgresPubSubService };
