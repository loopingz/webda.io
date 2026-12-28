import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test/index.js";
import { AzureBlobBinary } from "./services/blob.service.js";
import { AzureFunctionServer } from "./services/functionserver.service.js";
import { AzureKeyVault } from "./services/keyvault.service.js";
import { AzureMonitorLogger } from "./services/monitorlogger.service.js";
import { CosmosStore } from "./services/cosmos.service.js";
import { ServiceBusPubSub } from "./services/servicebus.service.js";
import { ServiceBusQueue } from "./services/servicebus.service.js";

@suite
class AzureParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      [
        "Webda/AzureBlobBinary",
        AzureBlobBinary,
        ["account", "connectionString", "endpoint", "serviceVersion", "tenantId", "clientId", "clientSecret"],
        ["container", "contentStorage", "createContainer", "models", "pendingTimeout", "prefix", "subscriptionId"]
      ],
      ["Webda/AzureFunctionServer", AzureFunctionServer, [], []],
      ["Webda/AzureKeyVault", AzureKeyVault, [], ["subscriptionId"]],
      [
        "Webda/AzureMonitorLogger",
        AzureMonitorLogger,
        ["endpoint", "flushInterval", "logLevel", "tenantId", "clientId", "clientSecret"],
        ["batchSize", "maxBufferedLogs", "ruleId", "streamName", "subscriptionId"]
      ],
      [
        "Webda/CosmosStore",
        CosmosStore,
        [
          "models",
          "strict",
          "endpoint",
          "key",
          "database",
          "container",
          "partitionKey",
          "tenantId",
          "clientId",
          "clientSecret"
        ],
        ["aggregationFallback", "createIfNotExists", "maxGroups", "noCache", "subscriptionId", "throughput"]
      ],
      [
        "Webda/ServiceBusPubSub",
        ServiceBusPubSub,
        ["namespace", "connectionString", "endpoint", "topic", "tenantId", "clientId", "clientSecret"],
        ["createIfNotExists", "subscription", "subscriptionId"]
      ],
      [
        "Webda/ServiceBusQueue",
        ServiceBusQueue,
        ["namespace", "connectionString", "endpoint", "queue", "tenantId", "clientId", "clientSecret"],
        ["createIfNotExists", "maxConsumers", "maxMessages", "maxPendingMessages", "maxWaitTimeInMs", "subscriptionId"]
      ]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}
