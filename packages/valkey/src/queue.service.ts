import {
  type CountedMessage,
  CountedQueue,
  CountedQueueParameters,
  type MessageReceipt,
  SecretString
} from "@webda/core";
import { JSONUtils } from "@webda/utils";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  closeValkey,
  connectValkey,
  requireValkey,
  type ValkeyClient,
  type ValkeyConnectionParameters
} from "./connection.js";

/**
 * Configuration for {@link ValkeyQueue}
 */
export class ValkeyQueueParameters extends CountedQueueParameters implements ValkeyConnectionParameters {
  /**
   * Address of the server: `valkey://[user:password@]host[:port][/database]`, `valkeys://` over TLS
   *
   * Can be encrypted with `webda config encrypt`
   * @example "valkey://localhost:6379"
   */
  url: string | SecretString;
  /**
   * The address is the one of a node of a Valkey Cluster
   *
   * @default false
   */
  cluster?: boolean;
  /**
   * Options given as they are to the client (`iovalkey`)
   */
  options?: { [key: string]: any };
  /**
   * Key of the stream that holds the messages
   */
  queue: string;
  /**
   * Consumer group: the workers of a group share the messages, each group gets them all
   *
   * @default "webda"
   */
  group?: string;
  /**
   * Seconds a worker has to delete a message it received, before the message is given to another worker
   *
   * @default 30
   */
  visibilityTimeout?: number;
  /**
   * Most messages one receive returns
   *
   * @default 10
   */
  maxMessages?: number;

  /**
   * @override
   * @param params - the input parameters
   * @returns this
   */
  load(params: any = {}): this {
    super.load(params);
    this.group ??= "webda";
    this.visibilityTimeout ??= 30;
    this.maxMessages ??= 10;
    return this;
  }
}

/** An entry of a stream as the server returns it: its id, then its fields and values in turn */
type StreamEntry = [id: string, fields: string[]];

/**
 * Queue on a Valkey stream
 *
 * A message is given to one worker of the consumer group, and deleted from the stream once it is processed. A worker
 * that stops before that leaves it pending: after `visibilityTimeout` another worker takes it, so a message can be
 * received more than once.
 *
 * @WebdaModda ValkeyQueue
 */
export default class ValkeyQueue<T = any, K extends ValkeyQueueParameters = ValkeyQueueParameters> extends CountedQueue<
  T,
  K
> {
  /**
   * Connection
   */
  client?: ValkeyClient;
  /**
   * Name of this worker in the consumer group
   */
  protected consumer = `${hostname()}-${process.pid}-${randomUUID()}`;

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
   * Open the connection and declare the consumer group
   * @param params - the service parameters
   * @returns what closes the connection
   */
  protected async connect(params: K): Promise<() => Promise<void>> {
    this.client = connectValkey(params, err => this.log("ERROR", "Valkey connection", err.message));
    try {
      await this.createGroup();
    } catch (err) {
      await this.disconnect();
      throw err;
    }
    return () => this.disconnect();
  }

  /**
   * Get the connection
   * @returns the client
   * @throws CodeError when the service is not connected
   */
  protected getClient(): ValkeyClient {
    return requireValkey(this.client);
  }

  /**
   * Create the stream and its consumer group when they do not exist
   */
  protected async createGroup(): Promise<void> {
    const { queue, group } = this.parameters as Required<ValkeyQueueParameters>;
    await this.getClient()
      .call("XGROUP", "CREATE", queue, group, "0", "MKSTREAM")
      .catch(err => {
        if (!String(err?.message).startsWith("BUSYGROUP")) throw err;
      });
  }

  /**
   * Close the connection
   */
  protected async disconnect(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    await closeValkey(client);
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
    await this.disconnect();
    await super.stop();
  }

  /**
   * @override
   * @param event - the event to send
   */
  async sendMessage(event: T): Promise<void> {
    this.metrics.messages_sent.inc();
    await this.getClient().xadd(this.parameters.queue, "*", "data", JSONUtils.stringify(event));
  }

  /**
   * Messages waiting for a worker or being processed by one
   * @returns their number
   */
  async size(): Promise<number> {
    return this.getClient().xlen(this.parameters.queue);
  }

  /**
   * Take messages: first the ones another worker received and did not delete in time, then the new ones
   * @param proto - optional class to rehydrate the messages into
   * @returns the messages, none when the queue has nothing to give
   */
  async receiveMessage<L>(proto?: { new (): L }): Promise<MessageReceipt<L>[]> {
    const { queue, group, visibilityTimeout, maxMessages } = this.parameters as Required<ValkeyQueueParameters>;
    const client = this.getClient();
    const [, late] = (await client.call(
      "XAUTOCLAIM",
      queue,
      group,
      this.consumer,
      visibilityTimeout * 1000,
      "0",
      "COUNT",
      maxMessages
    )) as [string, StreamEntry[]];
    const entries = [...late];
    if (entries.length < maxMessages) {
      const fresh = (await client.call(
        "XREADGROUP",
        "GROUP",
        group,
        this.consumer,
        "COUNT",
        maxMessages - entries.length,
        "STREAMS",
        queue,
        ">"
      )) as [string, StreamEntry[]][] | null;
      entries.push(...(fresh?.[0]?.[1] ?? []));
    }
    // An entry read for the first time is at its first delivery; the stream counts the next ones
    const counted = this.parameters.maxDeliveries! > 0 ? await this.countDeliveries(late) : new Map<string, number>();
    const messages: CountedMessage[] = entries
      // An entry deleted while it was pending comes back without its fields
      .filter(([, fields]) => fields)
      .map(([id, fields]) => ({
        receipt: id,
        deliveries: counted.get(id) ?? 1,
        body: fields[fields.indexOf("data") + 1]
      }));
    return this.deliver<L>(messages, proto);
  }

  /**
   * Read how many times the stream delivered pending entries
   * @param entries - entries just claimed
   * @returns the deliveries of each entry, the claim included
   */
  protected async countDeliveries(entries: StreamEntry[]): Promise<Map<string, number>> {
    const { queue, group } = this.parameters as Required<ValkeyQueueParameters>;
    const client = this.getClient();
    const pending = (await Promise.all(entries.map(([id]) => client.call("XPENDING", queue, group, id, id, 1)))) as [
      id: string,
      consumer: string,
      idle: number,
      deliveries: number
    ][][];
    return new Map(pending.flat().map(([id, , , count]) => [id, Number(count)]));
  }

  /**
   * Delete a message that was processed
   * @param id - the receipt handle of the message
   */
  async deleteMessage(id: string): Promise<void> {
    const { queue, group } = this.parameters as Required<ValkeyQueueParameters>;
    await this.getClient().multi().xack(queue, group, id).xdel(queue, id).exec();
  }

  /**
   * Empty the queue
   */
  async __clean(): Promise<void> {
    await this.getClient().del(this.parameters.queue);
    await this.createGroup();
  }
}

export { ValkeyQueue };
