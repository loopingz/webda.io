import { suite, test } from "@webda/test";
import { SecretString, useDynamicService, useModel } from "@webda/core";
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import { expect, vi } from "vitest";
import { addAzureModda, AzureTest } from "../test/fixture.js";
import { AzureBlobBinary, AzureBlobBinaryParameters } from "./services/blob.service.js";
import { CosmosStore, CosmosStoreParameters } from "./services/cosmos.service.js";
import { AzureFunctionServer, AzureFunctionServerParameters } from "./services/functionserver.service.js";
import { AzureKeyVault, AzureKeyVaultParameters } from "./services/keyvault.service.js";
import { AzureMonitorLogger, AzureMonitorLoggerParameters } from "./services/monitorlogger.service.js";
import {
  ServiceBusPubSub,
  ServiceBusPubSubParameters,
  ServiceBusQueue,
  ServiceBusQueueParameters
} from "./services/servicebus.service.js";

const sdk = vi.hoisted(() => ({
  created: vi.fn(async (..._args: any[]) => ({})),
  disposed: [] as any[],
  closed: [] as any[],
  receivers: [] as any[],
  subscriptions: vi.fn(async (..._args: any[]) => {}),
  deleted: vi.fn(async (..._args: any[]) => {})
}));
vi.mock("@azure/identity", () => ({
  ClientSecretCredential: class {
    constructor(
      public tenantId: string,
      public clientId: string
    ) {}
  },
  DefaultAzureCredential: class {}
}));
vi.mock("@azure/storage-blob", () => ({
  StorageSharedKeyCredential: class {},
  BlobSASPermissions: { parse: (value: string) => value },
  generateBlobSASQueryParameters: vi.fn(),
  newPipeline: (credential: any) => ({ credential, factories: [] }),
  BlobServiceClient: class {
    constructor(
      public url: string,
      public credential: any
    ) {}
    getContainerClient(container: string) {
      return { createIfNotExists: () => sdk.created("container", container) };
    }
  }
}));
vi.mock("@azure/cosmos", () => ({
  CosmosClient: class {
    constructor(public options: any) {}
    databases = { createIfNotExists: ({ id }: any) => sdk.created("database", id) };
    dispose() {
      sdk.disposed.push(this);
    }
    database(database: string) {
      return {
        containers: { createIfNotExists: ({ id }: any) => sdk.created("container", id) },
        container: (id: string) => ({ id, database, client: this })
      };
    }
  }
}));
vi.mock("@azure/service-bus", () => {
  const closeable = (kind: string, client: any, name: string, extra: any = {}) => ({
    kind,
    client,
    name,
    ...extra,
    async close() {
      sdk.closed.push(this);
    }
  });
  return {
    ServiceBusClient: class {
      constructor(public namespace: string) {}
      createSender(name: string) {
        return closeable("sender", this, name, { sendMessages: async () => {} });
      }
      createReceiver(name: string, subscription?: any) {
        const receiver = closeable("receiver", this, name, { subscription, subscribe: vi.fn() });
        sdk.receivers.push(receiver);
        return receiver;
      }
      async close() {
        sdk.closed.push(this);
      }
    },
    ServiceBusAdministrationClient: class {
      queueExists = async () => false;
      topicExists = async () => false;
      subscriptionExists = async () => true;
      createQueue = (name: string) => sdk.created("queue", name);
      createTopic = (name: string) => sdk.created("topic", name);
      createSubscription = sdk.subscriptions;
      deleteSubscription = sdk.deleted;
    }
  };
});
vi.mock("@azure/keyvault-secrets", () => ({
  SecretClient: class {
    constructor(
      public vaultUrl: string,
      public credential: any
    ) {}
  }
}));
vi.mock("@azure/monitor-ingestion", () => ({
  LogsIngestionClient: class {
    constructor(public endpoint: string) {}
    upload = vi.fn(async () => {});
  }
}));

/**
 * @param name - a service
 * @returns the service
 */
const service = (name: string): any => useDynamicService(name);

@suite
class AzureParameterChangesTest extends AzureTest {
  async tweakApp(app) {
    await super.tweakApp(app);
    addAzureModda(app, "Test/Blob", AzureBlobBinary, AzureBlobBinaryParameters);
    addAzureModda(app, "Test/Cosmos", CosmosStore, CosmosStoreParameters);
    addAzureModda(app, "Test/Function", AzureFunctionServer, AzureFunctionServerParameters);
    addAzureModda(app, "Test/Vault", AzureKeyVault, AzureKeyVaultParameters);
    addAzureModda(app, "Test/Monitor", AzureMonitorLogger, AzureMonitorLoggerParameters);
    addAzureModda(app, "Test/Queue", ServiceBusQueue, ServiceBusQueueParameters);
    addAzureModda(app, "Test/PubSub", ServiceBusPubSub, ServiceBusPubSubParameters);
    Object.assign(app.getCurrentConfiguration().services, {
      Blob: { type: "Test/Blob", account: "one", container: "files", models: {} },
      Cosmos: {
        type: "Test/Cosmos",
        endpoint: "https://one.documents.azure.com",
        database: "webda",
        container: "items",
        models: ["WebdaTest/Task"]
      },
      Function: { type: "Test/Function" },
      Vault: { type: "Test/Vault", vaultUrl: "https://one.vault.azure.net" },
      Monitor: {
        type: "Test/Monitor",
        endpoint: "https://one.ingest.monitor.azure.com",
        ruleId: "rule",
        streamName: "Custom-Webda"
      },
      Queue: { type: "Test/Queue", namespace: "one.servicebus.windows.net", queue: "work" },
      Topic: { type: "Test/PubSub", namespace: "one.servicebus.windows.net", topic: "events" }
    });
  }

  async afterEach() {
    await changeParameters({});
  }

  /**
   * What a service reads at its start without a `parameters.with()` callback: a change of it is applied with a
   * warning. A parameter that a service starts to read there has to be read in a callback, or to be listed here
   */
  @test whatIsOnlyReadAtTheStart() {
    // The core registers the content storage of the container once
    expect(getStartReads("Blob")).toEqual(["container", "contentStorage", "createContainer", "models"]);
    // The repositories read the partition key for each item
    expect(getStartReads("Cosmos")).toEqual(["aggregationFallback", "maxGroups", "models", "strict", "typeCheck"]);
    expect(getStartReads("Function")).toEqual([]);
    expect(getStartReads("Vault")).toEqual([]);
    expect(getStartReads("Monitor")).toEqual([]);
    expect(getStartReads("Queue")).toEqual([]);
    expect(getStartReads("Topic")).toEqual([]);
  }

  @test async blobClientIsCreatedAgain() {
    const blob = service("Blob");
    const client = blob.client;
    expect(client.url).toBe("https://one.blob.core.windows.net");
    expect(await changeParameters({ Blob: { account: "two" } })).toEqual([]);
    expect(blob.client.url).toBe("https://two.blob.core.windows.net");
    expect(
      await changeParameters({ Blob: { endpoint: "http://localhost:10000/dev", serviceVersion: "2024-11-04" } })
    ).toEqual([]);
    expect(blob.client.url).toBe("http://localhost:10000/dev");
    expect(blob.client.credential.factories.length).toBe(1);
    const identity = { tenantId: "t", clientId: "c", clientSecret: new SecretString("s", "test") };
    expect(await changeParameters({ Blob: identity })).toEqual([]);
    expect(blob.client.credential.clientId).toBe("c");
    // A client that cannot be created is refused: the service has a client of its former parameters
    expect((await changeParameters({ Blob: { ...identity, serviceVersion: "latest" } })).join()).toContain(
      "Invalid Azure Blob serviceVersion"
    );
    expect(blob.parameters.serviceVersion).toBeUndefined();
    expect(blob.client.credential.clientId).toBe("c");
    // A parameter that is not a setting of the client keeps it
    const current = blob.client;
    await changeParameters({ Blob: { ...identity, prefix: "other" } });
    expect(blob.parameters.prefix).toBe("other");
    expect(blob.client).toBe(current);
  }

  @test async cosmosClientIsCreatedAgain() {
    const store = service("Cosmos");
    const { repository } = store.getRepository(useModel("WebdaTest/Task"));
    const client = store.client;
    expect(repository.container().client).toBe(client);
    sdk.created.mockClear();
    expect(
      await changeParameters({
        Cosmos: { endpoint: "https://two.documents.azure.com", database: "other", createIfNotExists: true }
      })
    ).toEqual([]);
    expect(store.client).not.toBe(client);
    expect(store.client.options.endpoint).toBe("https://two.documents.azure.com");
    expect(sdk.disposed).toEqual([client]);
    expect(sdk.created.mock.calls).toEqual([
      ["database", "other"],
      ["container", "items"]
    ]);
    // The repositories read the client of the store
    expect(repository.container()).toMatchObject({ id: "items", database: "other", client: store.client });

    // A database that cannot be created gives the store its former parameters back, and a client created with them
    sdk.created.mockRejectedValueOnce(new Error("forbidden"));
    const messages = await changeParameters({ Cosmos: { database: "refused", createIfNotExists: true } });
    expect(messages.join()).toContain("forbidden");
    expect(store.parameters.database).toBe("other");
    expect(store.client.options.endpoint).toBe("https://two.documents.azure.com");
    expect(sdk.disposed).not.toContain(store.client);
  }

  @test async vaultAndMonitorClientsAreCreatedAgain() {
    const vault = service("Vault");
    expect(vault.client.vaultUrl).toBe("https://one.vault.azure.net");
    expect(await changeParameters({ Vault: { vaultUrl: "https://two.vault.azure.net" } })).toEqual([]);
    expect(vault.client.vaultUrl).toBe("https://two.vault.azure.net");

    const monitor = service("Monitor");
    const { client, timer } = monitor;
    const cleared = vi.spyOn(globalThis, "clearInterval");
    try {
      expect(
        await changeParameters({ Monitor: { endpoint: "https://two.ingest.monitor.azure.com", flushInterval: 1000 } })
      ).toEqual([]);
      expect(monitor.client).not.toBe(client);
      expect(monitor.client.endpoint).toBe("https://two.ingest.monitor.azure.com");
      expect(monitor.timer).not.toBe(timer);
      expect(cleared).toHaveBeenCalledWith(timer);
      // The level is read for each log
      expect(await changeParameters({ Monitor: { logLevel: "ERROR" } })).toEqual([]);
      monitor.buffer.length = 0;
      monitor.messageListener({ type: "log", log: { level: "WARN", args: ["ignored"] } });
      expect(monitor.buffer).toEqual([]);
      // Settings that the start refuses are refused
      expect((await changeParameters({ Monitor: { batchSize: 0 } })).join()).toContain("positive buffer settings");
      expect(monitor.parameters.batchSize).toBe(100);
    } finally {
      cleared.mockRestore();
    }
  }

  @test async functionServerFollowsItsProxies() {
    const server = service("Function");
    expect(server.isProxyTrusted("10.1.1.1")).toBe(false);
    expect(await changeParameters({ Function: { trustedProxies: ["10.0.0.0/8"] } })).toEqual([]);
    expect(server.isProxyTrusted("10.1.1.1")).toBe(true);
  }

  @test async queueIsOpenedAgain() {
    const queue = service("Queue");
    const { client, sender, receiver } = queue;
    queue.pending.set("handle", {});
    sdk.closed.length = 0;
    sdk.created.mockClear();
    expect(
      await changeParameters({
        Queue: { namespace: "two.servicebus.windows.net", queue: "other", createIfNotExists: true }
      })
    ).toEqual([]);
    expect(sdk.closed).toEqual([receiver, sender, client]);
    expect(queue.pending.size).toBe(0);
    expect(queue.client.namespace).toBe("two.servicebus.windows.net");
    expect(queue.sender).toMatchObject({ name: "other", client: queue.client });
    expect(queue.receiver).toMatchObject({ name: "other", client: queue.client });
    expect(sdk.created.mock.calls).toEqual([["queue", "other"]]);
    // Limits that the start refuses are refused
    const current = queue.client;
    expect((await changeParameters({ Queue: { maxMessages: 0 } })).join()).toContain("positive message limits");
    expect(queue.client).toBe(current);
  }

  @test async topicConsumersAreBoundAgain() {
    const topic = service("Topic");
    const { client, sender } = topic;
    const bound = vi.fn();
    const consumer = topic.consume(async () => {}, undefined, bound);
    await vi.waitFor(() => expect(bound).toHaveBeenCalled());
    const receiver = sdk.receivers.at(-1);
    expect(receiver).toMatchObject({ name: "events", client });
    const temporary = receiver.subscription;
    sdk.closed.length = 0;
    expect(await changeParameters({ Topic: { namespace: "two.servicebus.windows.net", topic: "other" } })).toEqual([]);
    expect(sdk.closed).toEqual([receiver, sender, client]);
    expect(sdk.deleted).toHaveBeenCalledWith("events", temporary);
    expect(topic.client.namespace).toBe("two.servicebus.windows.net");
    expect(topic.sender).toMatchObject({ name: "other", client: topic.client });
    await vi.waitFor(() => expect(sdk.receivers.at(-1)).toMatchObject({ name: "other", client: topic.client }));
    expect(sdk.receivers.at(-1).subscribe).toHaveBeenCalled();
    expect(bound).toHaveBeenCalledTimes(1);
    // The consumer stops what it was bound to last
    const last = sdk.receivers.at(-1);
    await consumer.cancel().catch(() => {});
    await consumer.catch(() => {});
    expect(sdk.closed).toContain(last);
    expect(topic.bindings.size).toBe(0);
  }
}
