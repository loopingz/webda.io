# @webda/gcp module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/gcp)](https://www.npmjs.com/package/@webda/gcp)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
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
- `GoogleCloudKMS` — Cloud KMS-based encryption/decryption ([source](https://github.com/loopingz/webda.io/tree/main/packages/gcp/src/services/kms.service.ts)); also registers the `gcp` encrypter for [configuration secrets](https://docs.webda.io/Security/ConfigurationSecrets) (`encrypt:gcp:<value>`, key from `WEBDA_GCP_KMS_KEY`)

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

| Parameter             | Type   | Default | Required | Description                                                                   |
| --------------------- | ------ | ------- | -------- | ----------------------------------------------------------------------------- |
| `topic`               | string | —       | Yes      | Topic the messages are published to                                           |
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

| Parameter    | Type   | Default             | Required | Description                                    |
| ------------ | ------ | ------------------- | -------- | ---------------------------------------------- |
| `defaultKey` | string | `WEBDA_GCP_KMS_KEY` | No       | Key used by `encrypt()` when it is given none  |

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
