import { SecretString } from "@webda/core";
import { useLog } from "@webda/workout";
import pg, { ClientConfig } from "pg";

/**
 * Settings of the LISTEN connection that the configuration can replace. It only waits: without them a server that
 * accepts the connection but never answers, or that disappears without closing it, leaves the instance deaf for good
 */
const CONNECTION_DEFAULTS: ClientConfig = {
  connectionTimeoutMillis: 10000,
  query_timeout: 10000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 30000
};

/**
 * Default milliseconds between two checks of the LISTEN connection
 */
export const HEARTBEAT_INTERVAL = 15000;

/**
 * Options of a {@link PostgresListener}
 */
export interface PostgresListenerOptions {
  /**
   * Name used in the log messages: PostgresPubSub, PostgresQueue...
   */
  name: string;
  /**
   * Reconnect delay in milliseconds when the connection drops. A randomized jitter is added to keep crash-loop
   * reconnects from stampeding.
   */
  reconnectDelay: number;
  /**
   * Milliseconds between two checks of the connection, 0 to disable them. A check without an answer at the next one
   * closes the connection, and opens another
   * @default 15000
   */
  heartbeatInterval?: number;
  /**
   * Called with the payload of each notification of the channel
   */
  onNotification: (payload: string) => void;
  /**
   * Called once LISTEN is active again after a reconnection: notifications sent meanwhile were missed
   */
  onReconnect?: () => void;
  /**
   * Called when the connection drops
   */
  onDisconnect?: () => void;
}

/**
 * Close a connection without waiting for the server, which may not answer
 * @param client - the client, connected or not
 */
function closeNow(client: pg.Client): void {
  client.connection.stream.destroy();
}

/**
 * Long-lived LISTEN connection on one channel, shared by {@link PostgresPubSubService} and
 * {@link PostgresQueueService}
 *
 * It uses a dedicated `pg.Client` (NOT a pool — pools rotate connections, but each LISTEN is scoped to the
 * connection that issued it). Disconnects trigger a randomized-backoff reconnect so the listener survives
 * transient network or restart blips.
 */
export class PostgresListener {
  /**
   * Current connection, undefined while disconnected
   */
  client?: pg.Client;
  /**
   * Connection being opened, until LISTEN is active
   */
  protected opening?: pg.Client;
  /**
   * Checks of the current connection
   */
  protected heartbeat?: NodeJS.Timeout;
  /**
   * Next reconnection
   */
  protected reconnectTimer?: NodeJS.Timeout;
  /**
   * Set during {@link stop} so reconnect handlers don't try to come back after teardown.
   */
  protected stopping = false;

  /**
   * Create a new PostgresListener instance
   * @param config - connection settings forwarded to `pg.Client`
   * @param channel - channel to LISTEN to, must be a valid lowercase Postgres identifier
   * @param options - callbacks and reconnection settings
   */
  constructor(
    protected config: ClientConfig | undefined,
    protected channel: string,
    protected options: PostgresListenerOptions
  ) {}

  /**
   * Get true while LISTEN is active
   * @returns true while LISTEN is active
   */
  get connected(): boolean {
    return this.client !== undefined;
  }

  /**
   * Open a fresh client, run LISTEN, and wire the notification handler.
   *
   * After a failure the listener keeps trying by itself until {@link stop}: keep it to stop it.
   */
  async connect(): Promise<void> {
    // Validate the channel name before opening any connection: LISTEN
    // can't be parameterized so the channel name gets inlined into SQL,
    // which makes it a query-injection vector. Failing fast here keeps
    // the bad-input case independent of database reachability.
    const ch = this.channel;
    if (!/^[a-z_][a-z0-9_]*$/.test(ch)) {
      throw new Error(`Invalid channel name "${ch}" — must match /^[a-z_][a-z0-9_]*$/`);
    }
    const client = new pg.Client({ ...CONNECTION_DEFAULTS, ...SecretString.unwrap(this.config) });
    client.on("notification", (msg: pg.Notification) => {
      if (msg.channel !== ch) return;
      this.options.onNotification(msg.payload ?? "");
    });
    client.on("error", err => useLog("WARN", `${this.options.name} client error: ${err.message}`));
    client.on("end", () => this.handleDisconnect());
    this.opening = client;
    try {
      await client.connect();
      await client.query(`LISTEN ${ch}`);
      if (this.stopping) throw new Error(`${this.options.name} is stopped`);
      this.client = client;
      this.startHeartbeat(client);
    } catch (err) {
      // The reconnection waits for the end of this connection, which a server that is stopping may not close
      closeNow(client);
      throw err;
    } finally {
      this.opening = undefined;
    }
  }

  /**
   * Check that the server still answers: a proxy can keep the connection open, and acknowledge the TCP keep-alive, once
   * the server behind it is gone
   * @param client - the connection LISTEN is active on
   */
  protected startHeartbeat(client: pg.Client): void {
    const interval = this.options.heartbeatInterval ?? HEARTBEAT_INTERVAL;
    if (!interval) return;
    let answered = true;
    this.heartbeat = setInterval(() => {
      if (!answered) {
        clearInterval(this.heartbeat);
        useLog("WARN", `${this.options.name} connection does not answer anymore, reconnecting`);
        closeNow(client);
        return;
      }
      answered = false;
      client.query("SELECT 1").then(
        () => (answered = true),
        () => {
          // Closed by the next check, when it is not already
        }
      );
    }, interval);
    this.heartbeat.unref();
  }

  /**
   * Schedule a reconnect after a short randomized backoff.
   */
  protected handleDisconnect(): void {
    clearInterval(this.heartbeat);
    if (this.stopping) return;
    this.client = undefined;
    this.options.onDisconnect?.();
    const delay = this.options.reconnectDelay + Math.floor(Math.random() * 250);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.connect()
        .then(() => this.options.onReconnect?.())
        .catch(err => {
          if (!this.stopping) useLog("WARN", `${this.options.name} reconnect failed: ${(err as Error).message}`);
        });
    }, delay);
  }

  /**
   * Close the connection, which ends LISTEN, without reconnecting nor waiting for the server
   */
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.heartbeat);
    clearTimeout(this.reconnectTimer);
    if (this.opening) closeNow(this.opening);
    if (this.client) {
      const client = this.client;
      this.client = undefined;
      const ended = client.end();
      closeNow(client);
      await ended.catch(() => {
        /* already ended */
      });
    }
  }
}
