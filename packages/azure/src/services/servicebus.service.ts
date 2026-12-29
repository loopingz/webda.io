import {
  ServiceBusAdministrationClient,
  ServiceBusClient,
  ServiceBusReceivedMessage,
  ServiceBusReceiver,
  ServiceBusSender
} from "@azure/service-bus";
import { MessageReceipt, PubSubService, Queue, QueueParameters, SecretString, WebdaError } from "@webda/core";
import { CancelablePromise, JSONUtils } from "@webda/utils";
import { randomUUID } from "node:crypto";
import {
  AzureParameters,
  AzureServiceParameters,
  getAzureCredential,
  loadAzureParameters
} from "./azure-parameters.js";
import { AzureContributor, AzureDeployerInfo, AzureResourceContribution } from "./contributors.js";

/**
 * Service bus settings interface
 */
interface ServiceBusSettings extends AzureServiceParameters {
  /**
   * Namespace
   */
  namespace: string;
  /**
   * Connection string
   */
  connectionString?: string | SecretString;
  /**
   * Whether create if not exists is enabled
   */
  createIfNotExists?: boolean;
}

/**
 * Construct SDK clients without performing network I/O.
 * @param params - Raw configuration parameters
 * @returns The clients result
 */
function createClients(params: ServiceBusSettings) {
  if (params.connectionString !== undefined) {
    const connection = SecretString.from(params.connectionString, "connectionString");
    return { client: new ServiceBusClient(connection), admin: new ServiceBusAdministrationClient(connection) };
  }
  const credential = getAzureCredential(params);
  return {
    client: new ServiceBusClient(params.namespace, credential),
    admin: new ServiceBusAdministrationClient(params.namespace, credential)
  };
}

/**
 * Describe an existing namespace's messaging entities and managed identity permissions.
 * @param params - Raw configuration parameters
 * @param deployer - Deployment scope and identity helpers
 * @param entity - Queue or topic name
 * @param topic - Whether the entity is a topic
 * @param subscription - Configured subscription name, if any
 * @returns The contribute result
 */
function contribute(
  params: ServiceBusSettings,
  deployer: AzureDeployerInfo,
  entity: string,
  topic: boolean,
  subscription?: string
): AzureResourceContribution {
  const namespace = params.namespace.split(".")[0];
  const entityType = topic ? "topics" : "queues";
  const name = `${namespace}/${entity}`;
  const scope = `/subscriptions/${deployer.resources.subscriptionId}/resourceGroups/${deployer.resources.resourceGroup}/providers/Microsoft.ServiceBus/namespaces/${name.replace("/", `/${entityType}/`)}`;
  const resources: Record<string, unknown>[] = [
    { type: `Microsoft.ServiceBus/namespaces/${entityType}`, apiVersion: "2024-01-01", name, properties: {} }
  ];
  if (topic && subscription)
    resources.push({
      type: "Microsoft.ServiceBus/namespaces/topics/subscriptions",
      apiVersion: "2024-01-01",
      name: `${name}/${subscription}`,
      dependsOn: [scope],
      properties: {}
    });
  const roles = ["69a216fc-b8fb-44d8-bc22-1f3c2cd27a39", "4f6d3b9b-027b-4f4c-9142-0e5a2a2247e0"];
  // Temporary subscriptions need management rights on the topic, in addition to data-plane access.
  if (topic && !subscription) roles.push("090c5cfd-751d-490a-894a-3ce6f1109419");
  return {
    resources,
    roleAssignments: roles.map(role => ({
      scope,
      roleDefinitionId: `/subscriptions/${deployer.resources.subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${role}`
    }))
  };
}

/** Service Bus work queue settings. */
export class ServiceBusQueueParameters extends QueueParameters implements ServiceBusSettings {
  /**
   * Namespace
   */
  namespace!: string;
  /**
   * Connection string
   */
  connectionString?: string | SecretString;
  /**
   * Create if not exists
   */
  createIfNotExists = false;
  /**
   * Queue
   */
  queue!: string;
  /**
   * Tenant ID
   */
  tenantId?: string;
  /**
   * Client ID
   */
  clientId?: string;
  /**
   * Client secret
   */
  clientSecret?: string | SecretString;
  /**
   * Subscription ID
   */
  subscriptionId?: string;
  /**
   * Endpoint
   */
  endpoint?: string;
  /**
   * Max messages
   */
  maxMessages = 10;
  /**
   * Max wait time in ms
   */
  maxWaitTimeInMs = 1000;
  /**
   * Max pending messages
   */
  maxPendingMessages = 1000;

  /**
   * Perform load.
   * @override
   */
  load(params: any = {}): this {
    super.load(params);
    return loadAzureParameters(this);
  }
}

/** Service Bus peek-lock queue. Receipts retain their exact SDK message until completion or expiry.
 * @WebdaModda
 */
export class ServiceBusQueue<T = any> extends Queue<T, ServiceBusQueueParameters> implements AzureContributor {
  /**
   * Parameters
   */
  static Parameters = ServiceBusQueueParameters;
  /**
   * Client
   */
  protected client!: ServiceBusClient;
  /**
   * Admin
   */
  protected admin!: ServiceBusAdministrationClient;
  /**
   * Sender
   */
  protected sender!: ServiceBusSender;
  /**
   * Receiver
   */
  protected receiver!: ServiceBusReceiver;
  /**
   * Pending
   */
  protected pending = new Map<string, ServiceBusReceivedMessage>();

  /**
   * Perform init.
   * @override
   */
  async init(): Promise<this> {
    await super.init();
    this.parameters.with(p => {
      if (
        !Number.isInteger(p.maxMessages) ||
        p.maxMessages < 1 ||
        !Number.isInteger(p.maxPendingMessages) ||
        p.maxPendingMessages < p.maxMessages
      ) {
        throw new WebdaError.BadRequest("Service Bus requires positive message limits");
      }
    });
    await this.parameters.with(p => this.connect(p));
    return this;
  }

  /**
   * Open the clients of the queue, and create it when `createIfNotExists` is set
   * @param p - Raw configuration parameters
   * @returns what closes them
   */
  protected async connect(p: ServiceBusQueueParameters): Promise<() => Promise<void>> {
    const { client, admin } = createClients(p);
    const { queue } = p;
    try {
      if (p.createIfNotExists && !(await admin.queueExists(queue))) await admin.createQueue(queue);
    } catch (error) {
      await client.close();
      throw error;
    }
    const sender = client.createSender(queue);
    const receiver = client.createReceiver(queue, { receiveMode: "peekLock" });
    Object.assign(this, { client, admin, sender, receiver });
    return () => this.disconnect({ client, sender, receiver });
  }

  /**
   * Close a receiver, a sender and their client. The pending messages are locked by the receiver: they are forgotten
   * @param connection - what to close
   * @param connection.client - the client
   * @param connection.sender - its sender
   * @param connection.receiver - its receiver
   */
  protected async disconnect(connection: {
    client?: ServiceBusClient;
    sender?: ServiceBusSender;
    receiver?: ServiceBusReceiver;
  }): Promise<void> {
    try {
      await connection.receiver?.close();
    } finally {
      this.pending.clear();
      try {
        await connection.sender?.close();
      } finally {
        await connection.client?.close();
      }
    }
  }

  /**
   * Perform send message.
   * @override
   */
  async sendMessage(event: T): Promise<void> {
    await this.sender.sendMessages({ body: JSONUtils.stringify(event), contentType: "application/json" });
    this.metrics.messages_sent.inc();
  }

  /**
   * Perform receive message.
   * @override
   */
  async receiveMessage<L>(proto?: new () => L): Promise<MessageReceipt<L>[]> {
    for (const [handle, message] of this.pending) {
      if (!message.lockedUntilUtc || message.lockedUntilUtc.getTime() <= Date.now()) this.pending.delete(handle);
    }
    const count = Math.min(this.parameters.maxMessages, this.parameters.maxPendingMessages - this.pending.size);
    if (!count) return [];
    const messages = await this.receiver.receiveMessages(count, { maxWaitTimeInMs: this.parameters.maxWaitTimeInMs });
    const receipts: MessageReceipt<L>[] = [];
    for (const message of messages) {
      try {
        const value = this.unserialize<L>(
          typeof message.body === "string" ? message.body : JSONUtils.stringify(message.body),
          proto
        );
        const handle = randomUUID();
        this.pending.set(handle, message);
        receipts.push({ Message: value, ReceiptHandle: handle });
      } catch {
        this.metrics.errors.inc();
        await this.receiver.abandonMessage(message);
      }
    }
    return receipts;
  }

  /**
   * Perform delete message.
   * @override
   */
  async deleteMessage(handle: string): Promise<void> {
    const message = this.pending.get(handle);
    if (!message) throw new WebdaError.NotFound("Service Bus receipt is unknown or expired");
    await this.receiver.completeMessage(message);
    this.pending.delete(handle);
  }

  /**
   * Perform size.
   * @override
   */
  async size(): Promise<number> {
    return (await this.admin.getQueueRuntimeProperties(this.parameters.queue)).activeMessageCount;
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
   * Perform stop.
   * @override
   */
  async stop(): Promise<void> {
    await this.disconnect({ client: this.client, sender: this.sender, receiver: this.receiver });
    await super.stop();
  }

  /**
   * Describe the Azure resources and identity permissions required by this service.
   * @param deployer - Deployment scope and identity helpers
   * @returns The azure resources result
   */
  getAzureResources(deployer: AzureDeployerInfo): AzureResourceContribution {
    return contribute(this.parameters, deployer, this.parameters.queue, false);
  }
}

/** Service Bus pub/sub settings. Omit subscription to create one temporary subscription per consumer. */
export class ServiceBusPubSubParameters extends AzureParameters implements ServiceBusSettings {
  /**
   * Namespace
   */
  namespace!: string;
  /**
   * Connection string
   */
  connectionString?: string | SecretString;
  /**
   * Create if not exists
   */
  createIfNotExists = false;
  /**
   * Topic
   */
  topic!: string;
  /**
   * Subscription
   */
  subscription?: string;
}

/** Service Bus topic with explicit completion after successful processing.
 * @WebdaModda
 */
export class ServiceBusPubSub<T = any>
  extends PubSubService<T, ServiceBusPubSubParameters>
  implements AzureContributor
{
  /**
   * Parameters
   */
  static Parameters = ServiceBusPubSubParameters;
  /**
   * Client
   */
  protected client!: ServiceBusClient;
  /**
   * Admin
   */
  protected admin!: ServiceBusAdministrationClient;
  /**
   * Sender
   */
  protected sender!: ServiceBusSender;
  /**
   * Consumers
   */
  protected consumers = new Set<CancelablePromise>();
  /**
   * What binds each consumer to the topic with the current client, and what unbinds it
   */
  protected bindings = new Map<CancelablePromise, { bind: () => void; unbind: () => Promise<void> }>();

  /**
   * Perform init.
   * @override
   */
  async init(): Promise<this> {
    await super.init();
    await this.parameters.with(p => this.connect(p));
    return this;
  }

  /**
   * Open the clients of the topic, create it when `createIfNotExists` is set, and bind the consumers to it
   * @param p - Raw configuration parameters
   * @returns what unbinds the consumers and closes the clients
   */
  protected async connect(p: ServiceBusPubSubParameters): Promise<() => Promise<void>> {
    const { client, admin } = createClients(p);
    const { topic } = p;
    try {
      if (p.createIfNotExists && !(await admin.topicExists(topic))) await admin.createTopic(topic);
    } catch (error) {
      await client.close();
      throw error;
    }
    const sender = client.createSender(topic);
    Object.assign(this, { client, admin, sender });
    for (const binding of this.bindings.values()) binding.bind();
    return async () => {
      try {
        await Promise.all([...this.bindings.values()].map(binding => binding.unbind()));
      } finally {
        try {
          await sender.close();
        } finally {
          await client.close();
        }
      }
    };
  }

  /**
   * Perform send message.
   * @override
   */
  async sendMessage(event: T): Promise<void> {
    await this.sender.sendMessages({ body: JSONUtils.stringify(event), contentType: "application/json" });
    this.metrics.messages_sent.inc();
  }

  /**
   * Perform size.
   * @override
   */
  async size(): Promise<number> {
    return this.parameters.subscription
      ? (await this.admin.getSubscriptionRuntimeProperties(this.parameters.topic, this.parameters.subscription))
          .activeMessageCount
      : 0;
  }

  /**
   * Perform consume.
   * @override
   */
  consume(callback: (event: T) => Promise<void>, proto?: new () => T, onBind?: () => void): CancelablePromise {
    let subscription = this.subscribe(callback, proto, onBind);
    let fail: (error: unknown) => void;
    const watch = ({ binding, cleanup }: typeof subscription) =>
      void binding.catch(async error => {
        await cleanup().catch(() => {});
        fail(error);
      });
    const unbind = async () => {
      await subscription.binding.catch(() => {});
      await subscription.cleanup();
    };
    const consumer = new CancelablePromise(
      (_resolve, reject) => {
        fail = reject;
        watch(subscription);
      },
      () => {
        this.bindings.delete(consumer);
        return unbind();
      }
    );
    this.consumers.add(consumer);
    this.bindings.set(consumer, {
      bind: () => watch((subscription = this.subscribe(callback, proto))),
      unbind
    });
    // The consumer remains pending until cancellation or failure; observe its rejection during shutdown.
    void consumer.catch(() => {
      this.consumers.delete(consumer);
      this.bindings.delete(consumer);
    });
    return consumer;
  }

  /**
   * Receive the messages of the topic with the current client.
   * @param callback - Message handler
   * @param proto - Optional prototype for deserialization
   * @param onBind - Called once the receiver is subscribed
   * @returns The pending binding, and what closes its receiver and deletes its temporary subscription
   */
  protected subscribe(
    callback: (event: T) => Promise<void>,
    proto?: new () => T,
    onBind?: () => void
  ): { binding: Promise<void>; cleanup: () => Promise<void> } {
    const { client, admin } = this;
    const topic = this.parameters.topic;
    const temporary = !this.parameters.subscription;
    const subscription = this.parameters.subscription ?? `webda-${randomUUID()}`;
    let receiver: ServiceBusReceiver | undefined;
    let created = false;
    let closing: Promise<void> | undefined;
    const cleanup = () =>
      (closing ??= (async () => {
        try {
          await receiver?.close();
        } finally {
          if (created) await admin.deleteSubscription(topic, subscription);
        }
      })());
    const binding = (async () => {
      if (temporary || (this.parameters.createIfNotExists && !(await admin.subscriptionExists(topic, subscription)))) {
        await admin.createSubscription(topic, subscription, temporary ? { autoDeleteOnIdle: "PT5M" } : {});
        created = temporary;
      }
      receiver = client.createReceiver(topic, subscription, { receiveMode: "peekLock" });
      receiver.subscribe(
        {
          processMessage: async message => {
            this.metrics.messages_received.inc();
            const end = this.metrics.processing_duration.startTimer();
            try {
              await callback(
                this.unserialize(
                  typeof message.body === "string" ? message.body : JSONUtils.stringify(message.body),
                  proto
                )
              );
              await receiver!.completeMessage(message);
            } catch {
              this.metrics.errors.inc();
              await receiver!.abandonMessage(message);
            } finally {
              end();
            }
          },
          processError: async () => {
            this.metrics.errors.inc();
          }
        },
        { autoCompleteMessages: false }
      );
      onBind?.();
    })();
    return { binding, cleanup };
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
   * Perform stop.
   * @override
   */
  async stop(): Promise<void> {
    try {
      await Promise.all([...this.consumers].map(consumer => consumer.cancel()));
    } finally {
      try {
        await this.sender?.close();
      } finally {
        await this.client?.close();
      }
    }
    await super.stop();
  }

  /**
   * Describe the Azure resources and identity permissions required by this service.
   * @param deployer - Deployment scope and identity helpers
   * @returns The azure resources result
   */
  getAzureResources(deployer: AzureDeployerInfo): AzureResourceContribution {
    return contribute(this.parameters, deployer, this.parameters.topic, true, this.parameters.subscription);
  }
}
