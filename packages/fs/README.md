# @webda/fs module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/fs)](https://www.npmjs.com/package/@webda/fs)

[![GitHub Discussions](https://img.shields.io/github/discussions/loopingz/webda.io)](https://github.com/loopingz/webda.io/discussions)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-fs -->
[![Webda FS](https://i.ytimg.com/vi/ADxrJ1hvaPM/hqdefault.jpg)](https://www.youtube.com/watch?v=ADxrJ1hvaPM)
<!-- /webda-video -->

> Filesystem-backed Store, Binary, and Queue implementations for Webda — ideal for local development, testing, or single-instance deployments where you want persistence without an external database.

## When to use it

- You are developing or running unit tests locally and need a zero-config persistent store without spinning up a database.
- You need to store file uploads on local disk (e.g. a blog system or a small self-hosted app) using `FileBinary`.
- You want a file-backed queue (`FileQueue`) for sequential task processing in a single-process scenario.

## Install

```bash
pnpm add @webda/fs
```

## Configuration

```json
{
  "services": {
    "postStore": {
      "type": "Webda/FileStore",
      "models": ["MyApp/Post"],
      "folder": "./data/posts"
    },
    "uploads": {
      "type": "Webda/FileBinary",
      "folder": "./data/uploads",
      "maxSize": 10485760,
      "models": { "MyApp/Post": ["cover"] }
    },
    "fileQueue": {
      "type": "Webda/FileQueue",
      "folder": "./data/queue"
    }
  }
}
```

### FileStore parameters

| Parameter  | Type             | Default | Required | Description                                                                                                             |
| ---------- | ---------------- | ------- | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| `folder`   | string           | —       | Yes      | Directory where each model instance is stored as one `<key>.json` file (see below)                                      |
| `beautify` | string \| number | —       | No       | Indentation passed to `JSON.stringify` for the files written (e.g. `2` for pretty-print). Without it a file is one line |

A file holds the `@webda/serialize` envelope of the instance, not a plain object:
`{"$serializer": {...}, "value": {...}, "__type": "MyApp/Post"}`. The fields are under `value`, and `$serializer` keeps the
types (dates, sets, binaries...) needed to load it back. Read and write the files through the model API
(`Post.ref(uuid).get()`), not by hand.

The parameters that `Webda/FileStore` has as [every store](../../docs/pages/Modules/core/Stores.md):

<!-- webda-parameters: fs Webda/FileStore only=aggregationFallback,groupReads,maxGroups,slowQueryLogLevel,slowQueryMaxLength,slowQueryThreshold,strict,typeCheck -->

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

### FileBinary parameters

| Parameter | Type   | Default    | Required | Description                                                                                                                                                                                                                                                                   |
| --------- | ------ | ---------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `folder`  | string | —          | Yes      | Directory where uploaded binaries are stored                                                                                                                                                                                                                                  |
| `maxSize` | number | `10485760` | No       | Largest content accepted by the upload route (`url`), in bytes (default 10 MB). An upload is also limited by `maxUploadSize` and by the `size` its challenge announced: the token is checked first, then the body is read up to that size and refused when it has another one |
| `url`     | string | —          | No       | URL prefix for direct-download links                                                                                                                                                                                                                                          |

A challenge (`attachChallenge`) stores nothing for the hash it announces: the folder of a content is created by the
upload, once the token is checked and the bytes match the announced hash. Content uploaded for an object that was
deleted meanwhile is removed when no other object uses it.

The other parameters of `Webda/FileBinary`:

<!-- webda-parameters: fs Webda/FileBinary only=contentStorage,maxBinaries,maxFileSize,maxUploadSize,prefix,urlExpiry -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `contentStorage` | object | — | Content storage |
| `maxBinaries` | number | `100` | Maximum number of binaries a collection attribute (`Binaries`) holds, when the attribute of the model does not declare its own with `@maxItems` |
| `maxFileSize` | string \| number | `"10 MB"` | Define the maximum filesize to accept as direct upload (in bytes, or a size string like `"10M"` / `"10 MB"`) |
| `maxUploadSize` | string \| number | `"100 MB"` | Maximum size accepted for a direct-to-bucket upload (in bytes, or a size string like `"2 GB"`): the challenge must then announce a `size` within it |
| `prefix` | string | `""` | Prefix |
| `urlExpiry` | number | `30` | Lifetime in seconds of the signed URLs |

<!-- /webda-parameters -->

### FileQueue parameters

<!-- webda-parameters: fs Webda/FileQueue -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `deadLetterQueue` | string | — | Name of the queue service that receives the messages delivered `maxDeliveries` times without being deleted |
| `expire` | number | `30` | Number of seconds before dropping message |
| `folder` | string | required | Where to store the queue |
| `idleDelayer` | object | `{"interval":50,"type":"exponential"}` | Delayer between two receives of the main consumer while the queue returns no message |
| `maxConsumers` | number | `10` | Max number of queue consumers Queue will auto increase to this max number if queue is loaded and it will decrease to just one consumer if no messages are available |
| `maxDeliveries` | number | `0` | Number of times a message is delivered before it is moved to `deadLetterQueue`, 0 for no limit |
| `maxIdleDelay` | number | `250` | Maximum delay between two receives while the queue stays empty, in milliseconds |
| `pollInterval` | number | `100` | Interval between two checks of the folder while waiting for a message, in milliseconds |
| `timeout` | number | `10` | Number of seconds to wait for a message when the queue is empty, before returning no message |
| `workerDelayer` | object | — | Delayer between two failed attempts to process messages |
| `workerParallelism` | boolean | `true` | Define if worker should process multi message received in // |

<!-- /webda-parameters -->

### SocketPubSub

`Webda/SocketPubSub` is a pub/sub between the processes of one host, over a unix-domain socket: the workers of a
cluster of Node.js processes, or a server and its command line. The first process that binds the socket is the broker
and delivers each message to every process, the publisher included. When the broker stops, the others connect again
after `reconnectDelay` and one of them takes its place. It does not cross hosts: use the pub/sub of a database or a
broker for several machines.

```json
{
  "services": {
    "ClusterPubSub": {
      "type": "Webda/SocketPubSub",
      "path": "/var/run/myapp/pubsub.sock"
    }
  }
}
```

| Parameter        | Type   | Default | Required | Description                                                                       |
| ---------------- | ------ | ------- | -------- | --------------------------------------------------------------------------------- |
| `path`           | string | —       | Yes      | Path of the socket. Every process of the application must be able to write there  |
| `reconnectDelay` | number | `100`   | No       | Milliseconds before a client connects again when the broker stops, plus a jitter  |


## Usage

```typescript
import { Bean, Binary, CoreModel, Service } from "@webda/core";
import type { ReadOnly } from "@webda/models";

export class Post extends CoreModel {
  title: string;

  cover: Binary;
}

// In webda.config.json: configure FileStore (model storage) and FileBinary (uploads)
// Webda auto-wires them — no extra service code required.

// Programmatic usage
@Bean
export class PostService extends Service {
  async createPost(title: string): Promise<Post> {
    return Post.create({ title });
  }

  // A query returns read-only objects: getForUpdate() gives the editable form of one
  async listPosts(): Promise<ReadOnly<Post>[]> {
    return (await Post.query("")).results;
  }
}
```

## Reference

- API reference: [webda.io/typedoc/fs](https://webda.io/typedoc/fs/)
- Source: [`packages/fs`](https://github.com/loopingz/webda.io/tree/main/packages/fs)
- Related: [`@webda/aws`](../aws) for `DynamoStore` and `S3Binary` as cloud-native replacements; [`@webda/mongo`](../mongodb) for a MongoDB-backed store; [`@webda/core`](../core) for the `Store`, `Binary`, and `Queue` base classes.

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
