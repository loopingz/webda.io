import { suite, test } from "@webda/test";
import * as assert from "assert";
import { AzureBlobBinary, AzureBlobBinaryParameters } from "./blob.service.js";
import { CosmosStore, CosmosStoreParameters } from "./cosmos.service.js";
import { AzureFunctionServer, AzureFunctionServerParameters } from "./functionserver.service.js";
import { AzureKeyVault, AzureKeyVaultParameters } from "./keyvault.service.js";
import { AzureMonitorLogger, AzureMonitorLoggerParameters } from "./monitorlogger.service.js";
import {
  ServiceBusPubSub,
  ServiceBusPubSubParameters,
  ServiceBusQueue,
  ServiceBusQueueParameters
} from "./servicebus.service.js";

/**
 * @param type - a service
 * @param params - its parameters
 * @returns the parameters that a change of configuration does not apply
 */
const start = (type: any, params: any): string[] => new type("Test", params).getStartParameters();

@suite
class AzureConfigurationChangeTest {
  @test
  whatWaitsForTheNextStart() {
    assert.deepStrictEqual(start(AzureBlobBinary, new AzureBlobBinaryParameters()), [
      "account",
      "connectionString",
      "endpoint",
      "serviceVersion",
      "tenantId",
      "clientId",
      "clientSecret"
    ]);
    assert.deepStrictEqual(start(CosmosStore, new CosmosStoreParameters()), [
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
    ]);
    assert.deepStrictEqual(start(AzureMonitorLogger, new AzureMonitorLoggerParameters()), [
      "endpoint",
      "flushInterval",
      "logLevel",
      "tenantId",
      "clientId",
      "clientSecret"
    ]);
    assert.deepStrictEqual(start(ServiceBusQueue, new ServiceBusQueueParameters()), [
      "namespace",
      "connectionString",
      "endpoint",
      "queue",
      "tenantId",
      "clientId",
      "clientSecret"
    ]);
    assert.deepStrictEqual(start(ServiceBusPubSub, new ServiceBusPubSubParameters()), [
      "namespace",
      "connectionString",
      "endpoint",
      "topic",
      "tenantId",
      "clientId",
      "clientSecret"
    ]);
  }

  @test
  whatFollowsTheConfiguration() {
    const server = new AzureFunctionServer("Server", new AzureFunctionServerParameters().load({}));
    server.computeParameters();
    assert.strictEqual(server["isProxyTrusted"]("10.1.1.1"), false);
    server.getParameters().load({ trustedProxies: ["10.0.0.0/8"] });
    server.computeParameters();
    assert.strictEqual(server["isProxyTrusted"]("10.1.1.1"), true);

    const vault = new AzureKeyVault("Vault", new AzureKeyVaultParameters());
    vault.getParameters().vaultUrl = "https://a.vault.azure.net";
    vault.computeParameters();
    assert.strictEqual(vault["client"], undefined, "created by the start");
    vault["client"] = <any>{};
    vault.getParameters().vaultUrl = "https://b.vault.azure.net";
    vault.computeParameters();
    assert.strictEqual(vault["client"].vaultUrl, "https://b.vault.azure.net");
  }
}
