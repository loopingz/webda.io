---
sidebar_label: "@webda/gcp"
---
# gcp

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

## Reference

- API reference: see the auto-generated typedoc at `docs/pages/Modules/gcp/`.
- Source: [`packages/gcp`](https://github.com/loopingz/webda.io/tree/main/packages/gcp)
- Related: [`@webda/core`](https://github.com/loopingz/webda.io/tree/main/packages/core) for the `Store`, `Binary`, and `Queue` base classes; [`@webda/async`](https://github.com/loopingz/webda.io/tree/main/packages/async) for job orchestration on top of GCPQueue; [`@webda/aws`](https://github.com/loopingz/webda.io/tree/main/packages/aws) for the AWS equivalent.
