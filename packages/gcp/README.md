# @webda/gcp module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/gcp)](https://www.npmjs.com/package/@webda/gcp)

[![GitHub Discussions](https://img.shields.io/github/discussions/loopingz/webda.io)](https://github.com/loopingz/webda.io/discussions)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-gcp -->

[![Webda Google Cloud](https://i.ytimg.com/vi/qCatFx5sbsY/hqdefault.jpg)](https://www.youtube.com/watch?v=qCatFx5sbsY)
<!-- /webda-video -->

> Google Cloud Platform integration bundle for Webda — Firestore Store, Cloud Storage Binary, Cloud Pub/Sub, GCP Queue, and KMS encryption service in one package.

## When to use it

- You are deploying a Webda application on GCP and need cloud-native backing services.
- You want to replace `MemoryStore` / `FileBinary` / `MemoryQueue` with GCP-managed equivalents for production.
- You need envelope encryption via Google Cloud KMS for stored model data.

## Install

```bash
pnpm add @webda/gcp
```

## What's inside

- `GoogleCloudFireStore` — Firestore-backed Store for any Webda model ([source](https://github.com/loopingz/webda.io/tree/main/packages/gcp/src/services/firestore.service.ts))
- `GoogleCloudStorage` — Cloud Storage-backed Binary service for file uploads/downloads ([source](https://github.com/loopingz/webda.io/tree/main/packages/gcp/src/services/storage.service.ts))
- `GoogleCloudQueue` — Cloud Pub/Sub-backed Queue for reliable task delivery ([source](https://github.com/loopingz/webda.io/tree/main/packages/gcp/src/services/queue.service.ts))
- `GoogleCloudPubSub` — Cloud Pub/Sub fan-out pub/sub messaging ([source](https://github.com/loopingz/webda.io/tree/main/packages/gcp/src/services/pubsub.service.ts))
- `GoogleCloudKMS` — Cloud KMS-based encryption/decryption ([source](https://github.com/loopingz/webda.io/tree/main/packages/gcp/src/services/kms.service.ts)); also registers the `gcp` encrypter for [configuration secrets](https://webda.io/docs/Security/ConfigurationSecrets) (`encrypt:gcp:<value>`, key from `WEBDA_GCP_KMS_KEY`)

## Quick config example

```json
{
  "services": {
    "userStore": {
      "type": "GoogleCloudFireStore",
      "models": ["MyApp/User"],
      "collection": "users"
    },
    "uploads": {
      "type": "GoogleCloudStorage",
      "bucket": "my-app-uploads"
    },
    "taskQueue": {
      "type": "GoogleCloudQueue",
      "topic": "my-app-tasks",
      "subscription": "my-app-tasks-sub"
    }
  }
}
```

Authentication uses Application Default Credentials. Set `GOOGLE_APPLICATION_CREDENTIALS` to a service account key file for local development:

```bash
GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json webda serve
```

### Firestore `ORDER BY`

An `ORDER BY` gives the same results as in the other stores, a `null` or missing value first when ascending and last
when descending, with one difference: the documents with the same values come by key in the direction of the last
ordered field, as Firestore sorts them. After a descending field they come by descending key, where the other stores
give them by ascending key. The order is the same whether Firestore or the store sorts.

An order on one field needs no composite index: it is the query of Firestore, served by the index it keeps for each
field. As for any Firestore query, a composite index is needed once the query also filters on another field, orders
on several fields (declare it in `compoundIndexes`), or filters on `__type` in a collection shared by several models.

| Case                                                         | What the store does                                                                                                                                                                         | Cost                                                                                                                                                             |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Firestore has no index for the query                         | Reads every match and sorts them, and logs once a warning with the link of Firestore that creates the index                                                                                 | Every match is read for each page. The query of a client is refused past `maxItems` (`400`)                                                                      |
| First page of an order on a field without filter             | Counts the documents of the query, and the ones with the ordered fields: Firestore leaves the documents without an ordered field out of an ordered query                                    | Two count aggregations, billed one read per 1000 documents counted                                                                                               |
| Some documents lack the field, ascending order on one field  | Reads the documents without a value first, in the order of the keys, then the other ones as Firestore sorts them                                                                            | The first part reads every document of the query; within the limits of a client query, pages can be short or empty                                               |
| Some documents lack the field, descending order on one field | Reads the documents with a value as Firestore sorts them, then the ones without a value by descending key: Firestore has no descending scan of the keys, so all of them are read and sorted | The pages of the first part cost their documents. Each page of the last part reads every document of the query; the query of a client is refused past `maxItems` |
| Some documents lack a field, order on several ones           | Reads every match and sorts them                                                                                                                                                            | As without index                                                                                                                                                 |

To keep an ordered query at the cost of its page, write the field on every document, `null` included: a field set to
`null` is in the index, only a field that is not there is left out. A filter that Firestore applies on the ordered
field (`rank > 0 ORDER BY rank DESC`) also skips the count: no document without the field can match. The emulator
does not ask for composite indexes: a missing one only shows on Google Cloud, as the warning above.

Texts are sorted by Firestore on their UTF-8 bytes, which differs from the code units of the other stores for the
characters above `U+FFFF` only.

### Firestore pages

A page starts after the last document the page before read (`startAfter`), with or without `ORDER BY`: its
`continuationToken` holds the values of that document for the fields Firestore sorts the query by, and its key. A
document deleted or created between two pages neither hides nor repeats another one, and Firestore bills the documents
of the page, not the ones before it. A value of the token keeps its Firestore type (a timestamp, a number, a map…).

The token is the one of its query: sent with another filter or another order it is refused (`400`) when it does not
hold a value for each sorted field, and otherwise read as a place in that other query. The token of a query read in two
parts names the part (`n` or `v`), and is refused by a query that is not read that way.

Two kinds of pages still count documents:

- a query sorted by the store (without the index of its order, or when documents lack a field of an order on several
  ones) has a number of results as token, as in the other stores;
- a token issued by a version paging by offset (a number, after `n`, `v` or `t`) is read as before, as a number of
  documents to skip. The page it returns has a token of the new form.

The other parameters of `Webda/GoogleCloudFireStore`, `collections` and the ones of [every store](../../docs/pages/Modules/core/Stores.md):

<!-- webda-parameters: gcp Webda/GoogleCloudFireStore only=collections,aggregationFallback,groupReads,maxGroups,slowQueryLogLevel,slowQueryMaxLength,slowQueryThreshold,strict,typeCheck -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `aggregationFallback` | "allow" \| "warn" \| "deny" | `"warn"` | What to do when an aggregation on this store cannot run natively and must stream every matching object through memory |
| `collections` | object | `{}` | Collections |
| `groupReads` | boolean | `true` | Read with one request the links and references to the models of this store that are resolved in the same tick |
| `maxGroups` | number | `10000` | Maximum number of groups an aggregation may produce without LIMIT (or in memory) |
| `slowQueryLogLevel` | "ERROR" \| "WARN" \| "INFO" \| "DEBUG" \| "TRACE" | `"WARN"` | Log level used for slow queries |
| `slowQueryMaxLength` | number | `1024` | Maximum length of the query string written to logs / events (longer queries are truncated) |
| `slowQueryThreshold` | number | `30000` | Duration in ms above which a query is considered slow. Set to 0 to disable slow query detection. |
| `strict` | boolean | `false` | Allow to load object that does not have the type data |
| `typeCheck` | object | — | Startup check of the stored types: one WARN listing the legacy, untyped and unknown types found |

<!-- /webda-parameters -->

### Storage emulator

The GCS client authenticates every request, even on a custom `endpoint`. With an emulator such as
[fake-gcs-server](https://github.com/fsouza/fake-gcs-server), the token exchange of fake credentials fails before the
emulator is reached (`invalid_grant`). Set `unauthenticated` to send the requests as they are:

```json
{
  "uploads": {
    "type": "GoogleCloudStorage",
    "bucket": "my-app-uploads",
    "endpoint": "http://127.0.0.1:4443",
    "projectId": "local",
    "unauthenticated": true
  }
}
```

The credentials, when there are some, are still used to sign URLs. Without credentials, set `projectId`: it cannot
be detected. Never enable `unauthenticated` against Google Cloud Storage. In your own code, pass
`authClient: new UnauthenticatedGoogleAuth()` to a `GCSFinder` or to a GCS client to get the same behavior.

The other parameters of `Webda/GoogleCloudStorage`:

<!-- webda-parameters: gcp Webda/GoogleCloudStorage only=allowedEndpoints,contentStorage,credentialProfiles,credentials,keyFilename,maxBinaries,maxFileSize,maxUploadSize,prefix,urlExpiry -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `allowedEndpoints` | string[] | — | Allowlist of endpoints selectable through `?endpoint=` in content URLs. URL-selected endpoints are rejected unless matched against this list. |
| `contentStorage` | object | — | Content storage |
| `credentialProfiles` | object | — | Named credentials selectable through `?credential=<name>` in content URLs. |
| `credentials` | object | — | Default service account credentials, otherwise application default credentials are used. |
| `keyFilename` | string | — | Path to the default service account key file. |
| `maxBinaries` | number | `100` | Maximum number of binaries a collection attribute (`Binaries`) holds, when the attribute of the model does not declare its own with `@maxItems` |
| `maxFileSize` | string \| number | `"10 MB"` | Define the maximum filesize to accept as direct upload (in bytes, or a size string like `"10M"` / `"10 MB"`) |
| `maxUploadSize` | string \| number | `"100 MB"` | Maximum size accepted for a direct-to-bucket upload (in bytes, or a size string like `"2 GB"`): the challenge must then announce a `size` within it |
| `prefix` | string | `""` | Prefix |
| `urlExpiry` | number | `30` | Lifetime in seconds of the signed URLs |

<!-- /webda-parameters -->

## Pub/Sub queue

`Webda/GoogleCloudQueue` publishes to a topic and reads one subscription that all the workers share: a message goes
to one of them. The service creates neither: create the topic and the subscription before it starts.

A message whose callback fails, or that cannot be read, is given back to Pub/Sub at once (`nack`), without any delay
of the service. **Set a retry policy on the subscription**: without one Pub/Sub delivers the message again
immediately, and a message that always fails is processed in a tight loop. A dead-letter topic bounds the number of
deliveries:

```bash
gcloud pubsub subscriptions create my-app-tasks-sub --topic=my-app-tasks \
  --ack-deadline=60 --min-retry-delay=10s --max-retry-delay=600s \
  --dead-letter-topic=my-app-tasks-dead --max-delivery-attempts=5
```

| Parameter      | Type   | Default      | Required | Description                                                                                  |
| -------------- | ------ | ------------ | -------- | -------------------------------------------------------------------------------------------- |
| `topic`        | string | —            | Yes      | Topic the messages are published to                                                          |
| `subscription` | string | —            | Yes      | Subscription the workers read                                                                |
| `mode`         | string | `"consumer"` | No       | `consumer` for `consume()`, `receiver` to call `receiveMessage()` yourself, one message at a time |
| `timeout`      | number | —            | No       | In `receiver` mode, milliseconds before `receiveMessage()` answers without a message         |
| `maxConsumers` | number | `10`         | No       | Messages processed at once by `consume()`                                                    |

The parameters that `Webda/GoogleCloudQueue` has as [every queue](../../docs/pages/Concepts/Services/Queues.md#worker-parameters):

<!-- webda-parameters: gcp Webda/GoogleCloudQueue only=idleDelayer,maxIdleDelay,workerDelayer,workerParallelism -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `idleDelayer` | object | `{"interval":50,"type":"exponential"}` | Delayer between two receives of the main consumer while the queue returns no message |
| `maxIdleDelay` | number | `250` | Maximum delay between two receives while the queue stays empty, in milliseconds |
| `workerDelayer` | object | — | Delayer between two failed attempts to process messages |
| `workerParallelism` | boolean | `true` | Define if worker should process multi message received in // |

<!-- /webda-parameters -->

An error of the subscription (it was deleted, the credentials are refused) is logged as an `ERROR` and closes it.
The promise returned by `consume()` is rejected with it: call `consume()` again to open the subscription again. In
`receiver` mode the `receiveMessage()` in progress is rejected, the next call opens the subscription again, and the
messages received and not yet deleted are delivered again by Pub/Sub.

## Pub/Sub fan-out

`Webda/GoogleCloudPubSub` publishes to a Pub/Sub topic and delivers each message to every instance: an instance creates
its own subscription, named `<service name>-<machine id>`, when it starts to consume. Use `GoogleCloudQueue` when one
worker only must process a message.

```json
{
  "services": {
    "ClusterPubSub": {
      "type": "Webda/GoogleCloudPubSub",
      "topic": "my-app-events"
    }
  }
}
```

| Parameter             | Type   | Default | Required | Description                                                                    |
| --------------------- | ------ | ------- | -------- | ------------------------------------------------------------------------------ |
| `topic`               | string | —       | Yes      | Topic the messages are published to                                            |
| `subscriptionOptions` | object | —       | No       | Options of the subscriptions the service creates (`CreateSubscriptionOptions`) |

## Cloud KMS

The package registers the `gcp` [encrypter](../../docs/pages/Security/ConfigurationSecrets.md#encrypters) of the
configuration secrets when it is installed: no service is needed to decrypt a `crypt:gcp:...` value. Declare
`Webda/GoogleCloudKMS` to encrypt and decrypt from your code, with `encrypt(data, key?)` and `decrypt(data)`.

```json
{
  "services": {
    "KMS": {
      "type": "Webda/GoogleCloudKMS",
      "defaultKey": "projects/my-project/locations/global/keyRings/my-ring/cryptoKeys/my-key"
    }
  }
}
```

| Parameter     | Type     | Default             | Required | Description                                                                               |
| ------------- | -------- | ------------------- | -------- | ----------------------------------------------------------------------------------------- |
| `defaultKey`  | string   | `WEBDA_GCP_KMS_KEY` | No       | Key used by `encrypt()` when it is given none                                             |
| `allowedKeys` | string[] | —                   | No       | Additional KMS key resource names permitted during `decrypt()` (for key rotation pinning) |

## Reference

- API reference: [webda.io/typedoc/gcp](https://webda.io/typedoc/gcp/)
- Source: [`packages/gcp`](https://github.com/loopingz/webda.io/tree/main/packages/gcp)
- Related: [`@webda/core`](../core) for the `Store`, `Binary`, and `Queue` base classes; [`@webda/async`](../async) for job orchestration on top of GCPQueue; [`@webda/aws`](../aws) for the AWS equivalent.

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
