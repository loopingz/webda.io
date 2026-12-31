import * as amqplib from "amqplib";

/**
 * What a service gives to its {@link AMQPLink}
 */
export interface AMQPLinkOptions {
  /**
   * AMQP connection url
   */
  url: string;
  /**
   * Open the main channel in confirm mode: a publication resolves once the broker took the message
   */
  confirm: boolean;
  /**
   * Declare what the service needs on a main channel that was just opened
   */
  setup: (channel: amqplib.Channel) => Promise<unknown>;
  /**
   * The connection is open, or lost when undefined
   */
  onConnection: (conn: amqplib.ChannelModel | undefined) => void;
  /**
   * The main channel is usable, or lost when undefined
   *
   * `again` is true for a channel that replaces a lost one: what happened on the broker meanwhile was not seen
   */
  onChannel: (channel: amqplib.Channel | undefined, again: boolean) => void;
  /**
   * Log through the service
   */
  log: (level: "WARN" | "ERROR", ...args: unknown[]) => void;
  /**
   * Delay before the next attempt to open a lost connection or channel
   */
  delay: (attempt: number) => number;
}

/**
 * Ignore the failure of a close: what is closed was already gone
 */
function ignore(): void {
  /* already closed */
}

/**
 * Publish a message
 *
 * In confirm mode the promise resolves once the broker confirmed the message, and rejects when it refuses it or when
 * the channel closes first: the caller then knows the message may be lost.
 * @param confirm - whether the channel is in confirm mode
 * @param send - sends the message, with the confirmation callback in confirm mode
 */
export async function publish(confirm: boolean, send: (confirmed?: (err: unknown) => void) => void): Promise<void> {
  if (!confirm) {
    send();
    return;
  }
  await new Promise<void>((resolve, reject) => {
    send(err => (err ? reject(err) : resolve()));
  });
}

/**
 * A connection to the broker with its main channel, opened again when the broker or the network closes one of them
 *
 * The first opening fails loudly; afterwards a lost connection or a lost channel is opened again with a growing
 * delay between two attempts, until {@link stop} is called.
 */
export class AMQPLink {
  /**
   * Current connection, undefined while it is lost
   */
  conn?: amqplib.ChannelModel;
  /**
   * Current main channel, undefined while it is lost
   */
  channel?: amqplib.Channel;
  /**
   * Set once the service gave up this link
   */
  protected stopped = false;
  /**
   * Pending attempt to open the connection or the channel again
   */
  protected timer?: NodeJS.Timeout;

  /**
   * Create a link, to be opened
   * @param options - what the service needs from this link
   */
  constructor(protected options: AMQPLinkOptions) {}

  /**
   * Open the connection and its main channel
   * @param again - true when it replaces a lost connection
   */
  async open(again: boolean = false): Promise<void> {
    const conn = await amqplib.connect(this.options.url);
    // Without a listener, an error of the connection is thrown in the process
    conn.on("error", err => this.options.log("WARN", `AMQP connection error: ${err?.message}`));
    conn.on("close", () => {
      // Closed by the service, or not the current one any more
      if (this.stopped || this.conn !== conn) return;
      this.options.log("WARN", "AMQP connection lost: reconnecting");
      // Its channels were closed just before: one of them may wait to be opened again
      clearTimeout(this.timer);
      this.conn = undefined;
      if (this.channel) {
        this.channel = undefined;
        this.options.onChannel(undefined, false);
      }
      this.options.onConnection(undefined);
      this.attempt(
        () => this.open(true),
        () => this.conn === undefined,
        1,
        "reconnect to AMQP"
      );
    });
    let channel: amqplib.Channel;
    try {
      channel = await this.openChannel(conn);
    } catch (err) {
      await conn.close().catch(ignore);
      throw err;
    }
    if (this.stopped) {
      // Given up by the service while a lost connection was being opened again
      await conn.close().catch(ignore);
      return;
    }
    this.conn = conn;
    this.channel = channel;
    this.options.onConnection(conn);
    this.options.onChannel(channel, again);
  }

  /**
   * Open a main channel on a connection
   *
   * The broker closes a channel on an error (a missing queue, a declaration that differs from the existing one,
   * an unknown delivery tag) and keeps the connection: the channel is then opened again.
   * @param conn - the connection
   * @returns the channel, with what the service needs declared on it
   */
  protected async openChannel(conn: amqplib.ChannelModel): Promise<amqplib.Channel> {
    const channel: amqplib.Channel = await (this.options.confirm ? conn.createConfirmChannel() : conn.createChannel());
    // Without a listener, an error of the channel is thrown in the process
    channel.on("error", err => this.options.log("WARN", `AMQP channel error: ${err?.message}`));
    channel.on("close", () => {
      // Closed by the service, or while it was being set up: its opening fails then
      if (this.stopped || this.channel !== channel) return;
      this.options.log("WARN", "AMQP channel closed: opening it again");
      this.channel = undefined;
      this.options.onChannel(undefined, false);
      const current = () => this.conn === conn && this.channel === undefined;
      this.attempt(
        async () => {
          const replacement = await this.openChannel(conn);
          if (this.stopped || !current()) {
            await replacement.close().catch(ignore);
            return;
          }
          this.channel = replacement;
          this.options.onChannel(replacement, true);
        },
        current,
        1,
        "open the AMQP channel again"
      );
    });
    try {
      await this.options.setup(channel);
    } catch (err) {
      await channel.close().catch(ignore);
      throw err;
    }
    return channel;
  }

  /**
   * Run an action, again after a growing delay while it fails
   * @param action - what to run
   * @param wanted - false once the action has no purpose any more
   * @param attempt - the attempts made, this one included
   * @param goal - what the action does, for the log
   */
  protected attempt(action: () => Promise<void>, wanted: () => boolean, attempt: number, goal: string): void {
    action().catch(err => {
      if (this.stopped || !wanted()) return;
      this.options.log("ERROR", `Cannot ${goal}, attempt ${attempt}`, err);
      // Cleared when the action has no purpose any more
      this.timer = setTimeout(() => this.attempt(action, wanted, attempt + 1, goal), this.options.delay(attempt));
    });
  }

  /**
   * Whether the main channel confirms the publications
   * @returns true in confirm mode
   */
  get confirm(): boolean {
    return this.options.confirm;
  }

  /**
   * Stop opening the connection again
   */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /**
   * Close the connection for good
   */
  async close(): Promise<void> {
    this.stop();
    const conn = this.conn;
    this.conn = undefined;
    this.channel = undefined;
    await conn?.close().catch(ignore);
  }
}
