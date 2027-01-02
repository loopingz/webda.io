# @webda/azure module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/azure)](https://www.npmjs.com/package/@webda/azure)

[![GitHub Discussions](https://img.shields.io/github/discussions/loopingz/webda.io)](https://github.com/loopingz/webda.io/discussions)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-azure -->
[![Webda Azure](https://i.ytimg.com/vi/pvKNyG_2C4Q/hqdefault.jpg)](https://www.youtube.com/watch?v=pvKNyG_2C4Q)
<!-- /webda-video -->

Azure Blob storage, Cosmos DB, Service Bus, Key Vault, Monitor logging, Container Apps and Functions integrations for Webda.

## Install

```sh
pnpm add @webda/azure
```

## Credentials

`getAzureCredential(params)` returns an Azure SDK `TokenCredential`. Complete service-principal parameters select `ClientSecretCredential`; other configurations use `DefaultAzureCredential`, including Azure CLI, managed identity and workload identity authentication.

```typescript
import { getAzureCredential, loadAzureParameters } from "@webda/azure";

const params = loadAzureParameters({ endpoint: "http://127.0.0.1:10000/devstoreaccount1" });
const credential = getAzureCredential(params);
// Pass credential to your Azure SDK client. Use params.endpoint for the service's emulator endpoint.
```

| Parameter        | Environment fallback    | Purpose                                               |
| ---------------- | ----------------------- | ----------------------------------------------------- |
| `tenantId`       | `AZURE_TENANT_ID`       | Microsoft Entra tenant                                |
| `clientId`       | `AZURE_CLIENT_ID`       | Service principal or user-assigned identity client    |
| `clientSecret`   | `AZURE_CLIENT_SECRET`   | Service principal secret (`string` or `SecretString`) |
| `subscriptionId` | `AZURE_SUBSCRIPTION_ID` | Resource subscription                                 |
| `endpoint`       | —                       | Service-specific endpoint, such as Azurite            |

Service parameter classes implementing `AzureServiceParameters` can call `loadAzureParameters(this)` from `load()`. It fills absent fields and returns the same object, preserving explicit values and encrypted `SecretString` instances. `getAzureCredential` resolves defaults in a copy, so it preserves its input. It forwards the configured tenant/client to the default chain's managed and workload identity options; the SDK also honors its standard authentication environment variables.

Use managed or workload identity for deployed applications, or `az login` for development. To configure a service principal, supply all three of `tenantId`, `clientId` and `clientSecret`. Secrets decrypted by Webda remain wrapped until the SDK constructor needs their plain value. Clear-text secrets emit the existing `SecretString.from` warning, which names the field and never logs its value. Creating a credential performs no token request; the SDK acquires a token when a client needs one.

See Microsoft's [Azure Identity documentation](https://learn.microsoft.com/en-us/javascript/api/overview/azure/identity-readme?view=azure-node-latest) for the SDK's credential chain and environment variables.

## Resource contributions

Services implement `AzureContributor` to describe their ARM resources, container environment, outputs and managed-identity roles. Deployers merge the returned contribution and grant its roles to the application's managed identity.

```typescript
import type { AzureContributor, AzureDeployerInfo, AzureResourceContribution } from "@webda/azure";

class StorageContribution implements AzureContributor {
  getAzureResources(deployer: AzureDeployerInfo): AzureResourceContribution {
    const account = "myappstorage";
    const scope = `[resourceId('Microsoft.Storage/storageAccounts', '${account}')]`;
    return {
      resources: [
        {
          type: "Microsoft.Storage/storageAccounts",
          apiVersion: "2023-05-01",
          name: account,
          location: deployer.resources.location,
          tags: deployer.getDefaultTags(),
          sku: { name: "Standard_LRS" },
          kind: "StorageV2"
        }
      ],
      env: { STORAGE_ACCOUNT: account, STORAGE_KEY: { secretRef: "storage-key" } },
      outputs: { storageAccountId: { type: "string", value: scope } },
      roleAssignments: [
        {
          roleDefinitionId:
            "[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')]",
          scope
        }
      ]
    };
  }
}
```

`AzureDeployerInfo` exposes `resources.resourceGroup`, `resources.location`, `resources.subscriptionId`, `getDefaultTags(tags?)` and `getAppPrincipalId()`. Contributors describe resources synchronously; the deployer performs Azure operations. Environment secrets use `{ secretRef }` references to secrets supplied by the deployer.

## Runtime services

Declare these services in `webda.config.jsonc`. All use the credentials above and create SDK clients during initialization.

```jsonc
{
  "services": {
    "Files": {
      "type": "Webda/AzureBlobBinary",
      "account": "myappstorage",
      "container": "files",
      "models": { "MyApp/Document": ["attachments"] }
    },
    "Database": {
      "type": "Webda/CosmosStore",
      "endpoint": "https://myapp.documents.azure.com",
      "database": "webda",
      "container": "models",
      "models": ["MyApp/Document"]
    },
    "Work": { "type": "Webda/ServiceBusQueue", "namespace": "myapp.servicebus.windows.net", "queue": "work" },
    "Events": {
      "type": "Webda/ServiceBusPubSub",
      "namespace": "myapp.servicebus.windows.net",
      "topic": "events",
      "subscription": "api"
    },
    "Vault": { "type": "Webda/AzureKeyVault", "vaultUrl": "https://myapp.vault.azure.net" }
  }
}
```

### Blob binaries and content

`AzureBlobBinary` implements `CloudBinary` and registers `azure://container/key` and `azblob://container/key` content URLs. `getContent`, `putContent`, `headContent` and `deleteContent` support streaming, byte ranges, metadata and conditional creation. `prefix` scopes binary keys. `connectionString` accepts a `SecretString`; `endpoint` overrides the configured storage endpoint. `createContainer` defaults to `false`.

Files use `<prefix>/<md5>/data` and exact model/attribute/owner markers. A direct upload has three steps:

1. Send the normal binary challenge (`hash`, `challenge`, `size`, name and MIME type). A verified matching proof attaches an existing file immediately.
2. PUT bytes to the returned SAS URL with **all returned headers**, including `x-ms-blob-type: BlockBlob` and `Content-MD5`. This SAS only creates an isolated staging blob; it cannot replace shared content.
3. POST the binary's `complete/{hash}` action. Webda checks the staged bytes, size and proof before publishing and attaching the file. An unfinished or invalid upload never grants access to existing data.

SAS URLs use a shared key when the connection string contains one, or an Entra user delegation key otherwise. The contributor grants Blob Data Contributor on the container and Blob Delegator on the account for signing. Signed URLs and proof values are never logged. `urlExpiry` controls SAS lifetime; `pendingTimeout` limits completion time. Configure a storage lifecycle policy to expire `_staging/` and `_pending/` objects older than that timeout, allowing for the SAS lifetime.

For Azurite, use `connectionString: "UseDevelopmentStorage=true"`, `createContainer: true`, and `serviceVersion: "2023-11-03"` when its supported API version predates the SDK. Development connection strings may also provide a `BlobEndpoint`. Keep the container private.

The other parameters of `Webda/AzureBlobBinary`:

<!-- webda-parameters: azure Webda/AzureBlobBinary only=contentStorage,maxBinaries,maxFileSize,maxUploadSize -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `contentStorage` | object | — | Content storage |
| `maxBinaries` | number | `100` | Maximum number of binaries a collection attribute (`Binaries`) holds, when the attribute of the model does not declare its own with `@maxItems` |
| `maxFileSize` | string \| number | `"10 MB"` | Define the maximum filesize to accept as direct upload (in bytes, or a size string like `"10M"` / `"10 MB"`) |
| `maxUploadSize` | string \| number | `"100 MB"` | Maximum size accepted for a direct-to-bucket upload (in bytes, or a size string like `"2 GB"`): the challenge must then announce a `size` within it |

<!-- /webda-parameters -->

### Cosmos DB

`CosmosStore` uses the NoSQL API and a serializer envelope to preserve dates, behaviors and concrete model types. `key` accepts a `SecretString`; without it the SDK uses Entra authentication. `createIfNotExists` defaults to `false`; `throughput` optionally configures container RU/s when creating it.

The default partition key (`partitionKey`) is `/id`, with the model primary key encoded as a Cosmos-safe identifier. A custom partition such as `/tenant` must be a top-level field included in the model's primary key. It is immutable with that key. A container's partition definition must match the service setting.

Replace, delete and patches use ETags; a condition that does not hold raises `UpdateConditionFailError`, a missing record `StoreNotFoundError` and a taken key `AlreadyExistsError`. Patch, increment and remove operations use atomic Cosmos Patch. A change requiring more than ten patch operations fails before writing; use `update()` for larger replacements. A write that meets an ETag conflict is read and sent again after a random wait that grows with the attempts, whatever the number of writers of the record: only a record that still changes after `conflictTimeout` (`30000` milliseconds by default) fails with `UpdateConditionFailError`.

Supported WebdaQL filters are `=`, `!=`, `<`, `<=`, `>`, `>=`, `IN`, array `CONTAINS`, `LIKE`, `IS NULL`, `IS NOT NULL`, and nested `AND`/`OR`, plus `ORDER BY`, parameters, page limits and opaque continuation tokens. Query values are bound parameters. A query sorted on one field is sorted by Cosmos DB: the documents without the field, or with `null` in it, are read by a query of their own (first when ascending, last when descending), since the default indexing policy leaves the ones without the field out of an `ORDER BY`. Cosmos DB gives the documents with the same value in no order of their keys, and sorting them by key in the database would need a composite index for each sorted field: the store sorts the ones of a page, and reads by key, with one more query for each page, the ones of the last value of the page, which may go on in the next one. Once they are read, the sorted query goes on after that value with a condition on the sorted field, so no document is read twice. It does so for a model with one key attribute and a sorted value that is a text, a number or a boolean; the documents of a model with a composite key, or with the same list or object as sorted value, keep the order of Cosmos DB. A query sorted on several fields would need a composite index: its matches are read and sorted by the store, which is refused for the query of a client past `maxItems`. A continuation token holds the one of Cosmos DB, and the sorted value with the key the page stopped on among its documents, encoded as URL-safe text. Aggregation uses the repository fallback policy; bulk UPDATE and DELETE are explicitly unsupported.

The resource contributor creates the SQL database/container under the account named by `endpoint` and assigns the **Cosmos data-plane** Built-in Data Contributor role. Provision the account itself separately or through the deployer's `customResources`.

The parameters that `Webda/CosmosStore` has as [every store](../../docs/pages/Modules/core/Stores.md):

<!-- webda-parameters: azure Webda/CosmosStore only=aggregationFallback,groupReads,maxGroups,slowQueryLogLevel,slowQueryMaxLength,slowQueryThreshold,strict,typeCheck -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `aggregationFallback` | "allow" \| "warn" \| "deny" | `"warn"` | What to do when an aggregation on this store cannot run natively and must stream every matching object through memory |
| `groupReads` | boolean | `true` | Read with one request the links and references to the models of this store that are resolved in the same tick |
| `maxGroups` | number | `10000` | Maximum number of groups an aggregation may produce without LIMIT (or in memory) |
| `slowQueryLogLevel` | "ERROR" \| "WARN" \| "INFO" \| "DEBUG" \| "TRACE" | `"WARN"` | Log level used for slow queries |
| `slowQueryMaxLength` | number | `1024` | Maximum length of the query string written to logs / events (longer queries are truncated) |
| `slowQueryThreshold` | number | `30000` | Duration in ms above which a query is considered slow. Set to 0 to disable slow query detection. |
| `strict` | boolean | `false` | Allow to load object that does not have the type data |
| `typeCheck` | object | — | Startup check of the stored types: one WARN listing the legacy, untyped and unknown types found |

<!-- /webda-parameters -->

### Service Bus

Both services accept `namespace`, optional `connectionString` (`SecretString`), and `createIfNotExists` (default `false`). Queue settings include `queue`, `maxMessages` (10), `maxWaitTimeInMs` (1000), and `maxPendingMessages` (1000).

`ServiceBusQueue` receives in peek-lock mode. Each opaque receipt retains the exact SDK message; `deleteMessage(receipt)` completes it. Failed processing leaves the message available after lock expiry. The pending receipt map is bounded and expired receipts are removed on subsequent receives. Size reports active messages. Long-running manual consumers must finish within the configured Service Bus lock duration.

`ServiceBusPubSub` publishes JSON to `topic`. A configured `subscription` is shared and is never deleted by shutdown. Omitting it creates a unique temporary subscription per consumer with five-minute idle expiry. Successful callbacks complete messages; failed callbacks abandon them. Cancellation waits for receiver creation and closes it, then deletes only its own temporary subscription.

Contributors create messaging entities in an existing namespace and grant Data Sender/Data Receiver. Temporary subscriptions also need topic-scoped Data Owner for their management operations. Runtime `createIfNotExists` needs management privileges; production deployments normally create entities through ARM instead.

The parameters that `Webda/ServiceBusQueue` has as [every queue](../../docs/pages/Concepts/Services/Queues.md#worker-parameters):

<!-- webda-parameters: azure Webda/ServiceBusQueue only=idleDelayer,maxConsumers,maxIdleDelay,workerDelayer,workerParallelism -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `idleDelayer` | object | `{"interval":50,"type":"exponential"}` | Delayer between two receives of the main consumer while the queue returns no message |
| `maxConsumers` | number | `10` | Max number of queue consumers Queue will auto increase to this max number if queue is loaded and it will decrease to just one consumer if no messages are available |
| `maxIdleDelay` | number | `250` | Maximum delay between two receives while the queue stays empty, in milliseconds |
| `workerDelayer` | object | — | Delayer between two failed attempts to process messages |
| `workerParallelism` | boolean | `true` | Define if worker should process multi message received in // |

<!-- /webda-parameters -->

### Key Vault configuration and encryption

`AzureKeyVault.getSecret(name)` returns a masked `SecretString`. To load a JSON configuration document, configure `ConfigurationService.sources` as `["Vault:configuration-secret"]`. Within that document, a whole value such as `"${keyvault:database-password}"` resolves to the named secret. Embedded string interpolation is deliberately not supported, so secret wrappers remain intact. ConfigurationService polls for changes.

The module registers the `azure` configuration encrypter before services are created:

```jsonc
{
  "parameters": {
    "configurationEncryption": {
      "default": "azure",
      "encrypters": { "azure": { "keyId": "https://myapp.vault.azure.net/keys/configuration" } }
    }
  },
  "services": { "Database": { "key": "encrypt:azure:replace-this" } }
}
```

Run `webda config encrypt` to replace the marker with an `crypt:azure:` value. `WEBDA_AZURE_KEY_ID` is the fallback key URL. A random AES-256-GCM key encrypts the value locally and Key Vault wraps that key with RSA-OAEP-256. The envelope pins the vault key version, and tampered values fail authentication. Keep previous key versions enabled while their envelopes remain in use. Decrypted service values stay wrapped until the SDK needs them. The contributor grants Key Vault Secrets User and Crypto User on an existing vault.

### Monitor logs and OpenTelemetry

Container Apps already forwards stdout to Log Analytics. `AzureMonitorLogger` is optional when a custom table is needed:

```json
{
  "type": "Webda/AzureMonitorLogger",
  "endpoint": "https://my-dce.ingest.monitor.azure.com",
  "ruleId": "dcr-immutable-id",
  "streamName": "Custom-Webda",
  "logLevel": "INFO",
  "batchSize": 100,
  "flushInterval": 5000,
  "maxBufferedLogs": 10000
}
```

Follow Microsoft's [Logs ingestion setup](https://learn.microsoft.com/en-us/azure/azure-monitor/logs/tutorial-logs-ingestion-portal) to create a Log Analytics custom table, a DCR and (when needed) a DCE. Use the DCR's **immutable** ID, its ingestion stream name, and the DCE or direct DCR ingestion endpoint. Grant the application identity **Monitoring Metrics Publisher** on the DCR. The stream and target table need these columns:

```json
[
  { "name": "TimeGenerated", "type": "datetime" },
  { "name": "Level", "type": "string" },
  { "name": "Message", "type": "string" }
]
```

The logger filters levels, sends serial batches, retains failed records for retry and flushes on stop. Its bounded buffer drops new records when full (`droppedLogs` records the count). Delivery is at least once; retries can duplicate records. `lastDeliveryFailed` is available for health checks, and a failed final flush raises an error after listeners are detached.

For traces and metrics, reuse `@webda/otel` and an OTLP collector with Azure Monitor ingestion. The current Webda OTEL service selects console or OTLP exporters; it does not accept an Azure exporter instance in its configuration. A separately configured Azure Monitor OpenTelemetry SDK/exporter is another option, but avoid initializing competing global SDKs. See Microsoft's [Azure Monitor OpenTelemetry options](https://learn.microsoft.com/en-us/azure/azure-monitor/containers/opentelemetry-options). This package adds no second tracing or metrics implementation.

## Deployers

`Webda/AzureContainerAppsDeployer` builds an OCI image and deploys its digest with ARM. `Webda/AzureFunctionsPackager` creates a deterministic Functions archive, and `Webda/AzureFunctionsDeployer` deploys it to Node 22 Flex Consumption through OneDeploy. See the [Azure deployment guide](https://webda.io/docs/Deployments/Azure).

The parameters of `Webda/AzureContainerAppsDeployer`:

<!-- webda-parameters: azure Webda/AzureContainerAppsDeployer -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `allowedRegistryHosts` | string[] | — | Hosts, other than a registry, that it may redirect to or name as its token service: an exact name, or `*.example.com` for the sub-domains of a name |
| `allowedRegistryNetworks` | string[] | — | Networks those hosts may be in on top of the public addresses, in CIDR notation: `10.0.0.0/8` |
| `baseImage` | string | `"node:26-slim"` | Base image, `scratch` for none |
| `clientId` | string | — | Client ID |
| `clientSecret` | string | — | Client secret |
| `cmd` | string[] | `["serve","--bind","0.0.0.0"]` | Command of the image, the arguments of the entrypoint |
| `containerApp` | object | — | Container app |
| `createResourceGroup` | boolean | `false` | Create resource group |
| `credentials` | object | `{}` | Credentials per registry host, they take precedence over `~/.docker/config.json` |
| `crons` | boolean | `true` | Crons |
| `customDomains` | object[] | — | Custom domains |
| `customResources` | object[] \| object | — | Custom resources |
| `deploymentName` | string | — | Deployment name |
| `endpoint` | string | — | Endpoint |
| `entrypoint` | string[] | — | Entrypoint of the image (defaults to `["node", "<workdir>/node_modules/@webda/core/lib/bin/cli.js"]`) |
| `env` | object | `{"NODE_ENV":"production"}` | Environment variables |
| `environment` | object | — | Environment |
| `exposedPorts` | string[] | `["18080/tcp"]` | Exposed ports |
| `image` | string | — | Repository to push to, without tag: `ghcr.io/my-org/my-app` |
| `insecureRegistries` | string[] | `[]` | Registries reached over plain http, `localhost` and `127.0.0.1` always are |
| `labels` | object | `{}` | Labels, added to the default OCI ones (version, revision, source, title) |
| `location` | string | `"westeurope"` | Location |
| `logAnalytics` | boolean \| object | — | Log analytics |
| `mtime` | number | — | Modification time of the files and creation time of the image, in seconds (defaults to the `SOURCE_DATE_EPOCH` environment variable, or `0`) |
| `output` | string | — | Output of `container build`: an OCI layout folder, or a tar archive when ending with `.tar` |
| `package` | object | `{}` | Options of the application packaging |
| `platforms` | string[] | `["linux/amd64"]` | Platforms to build, several platforms produce a multi-platform index |
| `registry` | string | — | Registry |
| `registryAuth` | "aad" \| "identity" \| "none" | `"aad"` | Registry auth |
| `resourceGroup` | string | required | Resource group |
| `resourceTags` | object | — | Resource tags |
| `secrets` | object | — | Secrets |
| `subscriptionId` | string | required | Subscription ID |
| `tags` | string[] | `["${git.version}"]` | Tags of the image |
| `templateOutput` | string | — | Template output |
| `tenantId` | string | — | Tenant ID |
| `user` | string | `"1000:1000"` | User the container runs as; set to `""` to keep the base image user |
| `workdir` | string | `"/app"` | Folder of the application in the image |

<!-- /webda-parameters -->

The parameters of `Webda/AzureFunctionsPackager`:

<!-- webda-parameters: azure Webda/AzureFunctionsPackager -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `package` | object | — | Package |
| `triggers` | object[] | — | Triggers |
| `zipPath` | string | `"dist/azure-functions.zip"` | Zip path |

<!-- /webda-parameters -->

The parameters of `Webda/AzureFunctionsDeployer`:

<!-- webda-parameters: azure Webda/AzureFunctionsDeployer -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `allowedRegistryHosts` | string[] | — | Hosts, other than a registry, that it may redirect to or name as its token service: an exact name, or `*.example.com` for the sub-domains of a name |
| `allowedRegistryNetworks` | string[] | — | Networks those hosts may be in on top of the public addresses, in CIDR notation: `10.0.0.0/8` |
| `appSettings` | object | — | App settings |
| `baseImage` | string | `"node:26-slim"` | Base image, `scratch` for none |
| `clientId` | string | — | Client ID |
| `clientSecret` | string | — | Client secret |
| `cmd` | string[] | `["serve","--bind","0.0.0.0"]` | Command of the image, the arguments of the entrypoint |
| `createResourceGroup` | boolean | `false` | Create resource group |
| `credentials` | object | `{}` | Credentials per registry host, they take precedence over `~/.docker/config.json` |
| `customResources` | object[] \| object | — | Custom resources |
| `deploymentName` | string | — | Deployment name |
| `deploymentTimeout` | number | `600000` | Milliseconds the deployer waits for the package to be deployed |
| `endpoint` | string | — | Endpoint |
| `entrypoint` | string[] | — | Entrypoint of the image (defaults to `["node", "<workdir>/node_modules/@webda/core/lib/bin/cli.js"]`) |
| `env` | object | `{"NODE_ENV":"production"}` | Environment variables |
| `exposedPorts` | string[] | `["18080/tcp"]` | Exposed ports |
| `functionApp` | string | required | Function app |
| `image` | string | — | Repository to push to, without tag: `ghcr.io/my-org/my-app` |
| `insecureRegistries` | string[] | `[]` | Registries reached over plain http, `localhost` and `127.0.0.1` always are |
| `labels` | object | `{}` | Labels, added to the default OCI ones (version, revision, source, title) |
| `location` | string | `"westeurope"` | Location |
| `maximumInstanceCount` | number | — | Maximum instance count |
| `memory` | number | — | Memory |
| `mtime` | number | — | Modification time of the files and creation time of the image, in seconds (defaults to the `SOURCE_DATE_EPOCH` environment variable, or `0`) |
| `output` | string | — | Output of `container build`: an OCI layout folder, or a tar archive when ending with `.tar` |
| `package` | object | `{}` | Options of the application packaging |
| `plan` | string | — | Plan |
| `platforms` | string[] | `["linux/amd64"]` | Platforms to build, several platforms produce a multi-platform index |
| `resourceGroup` | string | required | Resource group |
| `resourceTags` | object | — | Resource tags |
| `storageAccount` | string | required | Storage account |
| `subscriptionId` | string | required | Subscription ID |
| `tags` | string[] | `["${git.version}"]` | Tags of the image |
| `templateOutput` | string | — | Template output |
| `tenantId` | string | — | Tenant ID |
| `triggers` | object[] | — | Triggers |
| `user` | string | `"1000:1000"` | User the container runs as; set to `""` to keep the base image user |
| `workdir` | string | `"/app"` | Folder of the application in the image |
| `zipPath` | string | `"dist/azure-functions.zip"` | Zip path |

<!-- /webda-parameters -->

The parameters of `Webda/AzureFunctionServer`, the service that serves the requests of a function app:

<!-- webda-parameters: azure Webda/AzureFunctionServer -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `hostHeader` | string | — | Header the `trustedProxies` give the public host in. The proxy must write it on every request, over what the client sent. Without it the host is the one of the gateway: `X-Forwarded-Host` is never read by default, as a proxy may pass on the one of its client |
| `requestIdHeader` | string | `"x-request-id"` | Response header that carries the id of the Functions invocation, none when empty |
| `requestLimit` | string \| number | `"10M"` | Refuse to read a request bigger than this, once decoded (bytes, or a size string like `"10M"` / `"10 MB"`) |
| `schemeHeader` | string | — | Header the `trustedProxies` give the scheme of the client in, instead of `X-Forwarded-Proto`. The proxy must write it on every request, over what the client sent |
| `trustedProxies` | string[] | `[]` | Proxies in front of the gateway (addresses or CIDRs): their `X-Forwarded-For` and `X-Forwarded-Proto` headers give the address and the scheme of the client. From any other peer these headers are ignored |

<!-- /webda-parameters -->

## Emulator tests

The `Azure emulators` workflow runs Blob uploads against Azurite and Cosmos repository conformance against the Linux emulator. Unit tests use SDK mocks and need no cloud credentials. To run the emulator tests locally, start their containers, trust the Cosmos emulator certificate with `NODE_EXTRA_CA_CERTS`, then run:

```sh
AZURE_EMULATOR_TESTS=true pnpm --filter @webda/azure exec vitest run src/services/emulators.spec.ts --coverage.enabled=false
```

Only that test process trusts the emulator certificate; TLS verification remains enabled. The documented emulator account keys are development credentials only.

## Validation

```sh
pnpm --filter @webda/azure build
pnpm --filter @webda/azure test
pnpm --filter @webda/azure lint
pnpm --filter @webda/azure format
```

<!-- README_FOOTER -->

## Sponsors

<!--
Support this project by becoming a sponsor. Your logo will show up here with a link to your website. [Become a sponsor](mailto:sponsor@webda.io)
-->

Arize AI is a machine learning observability and model monitoring platform. It helps you visualize, monitor, and explain your machine learning models. [Learn more](https://arize.com)

[<img src="https://webda.io/img/sponsors/arize.svg" width="200">](https://arize.com)

Loopingz is a software development company that provides consulting and development services. [Learn more](https://loopingz.com)

[<img src="https://webda.io/img/sponsors/loopingz.png" width="200">](https://loopingz.com)

Tellae is an innovative consulting firm specialized in cities transportation issues. We provide our clients, both public and private, with solutions to support your strategic and operational decisions. [Learn more](https://tellae.fr)

[<img src="https://webda.io/img/sponsors/tellae.svg" width="200">](https://tellae.fr)
