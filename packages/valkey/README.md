# @webda/valkey module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/valkey)](https://www.npmjs.com/package/@webda/valkey)

[![GitHub Discussions](https://img.shields.io/github/discussions/loopingz/webda.io)](https://github.com/loopingz/webda.io/discussions)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

> Store, queue and pub/sub on [Valkey](https://valkey.io) for Webda: objects and messages shared by every instance of an application, with the server you may already run as a cache.

## When to use it

- You need a task queue that several instances work on, without a message broker to operate.
- You need every instance to receive an event (cache invalidation, live updates).
- You need sessions, or another small table, that every instance reads and writes.
- You are replacing `MemoryStore`, `MemoryQueue` or a single-process pub/sub in a deployment with more than one instance.

Any server that speaks the Valkey protocol works, Redis 7 and later included. The client is [`iovalkey`](https://github.com/valkey-io/iovalkey).

## Install

```bash
pnpm add @webda/valkey
```

## Connection

Every service of the package takes the same three parameters:

| Parameter | Type    | Default | Required | Description                                                                                                                                                      |
| --------- | ------- | ------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`     | string  | —       | Yes      | `valkey://[user:password@]host[:port][/database]`, `valkeys://` over TLS (`redis://` and `rediss://` are accepted). Can be encrypted with `webda config encrypt` |
| `cluster` | boolean | `false` | No       | The address is the one of a node of a Valkey Cluster: the other nodes are discovered from it                                                                     |
| `options` | object  | —       | No       | Given as they are to `iovalkey`: timeouts, TLS, retry strategy, key prefix                                                                                       |

The client connects again by itself when the server goes away; the errors of the connection are logged.

## ValkeyStore

```json
{
  "services": {
    "sessions": {
      "type": "Webda/ValkeyStore",
      "url": "valkey://localhost:6379",
      "models": ["MyApp/Session"]
    }
  }
}
```

| Parameter    | Type   | Default          | Required | Description                                                               |
| ------------ | ------ | ---------------- | -------- | ------------------------------------------------------------------------- |
| `table`      | string | the service name | No       | Key of the hash that holds the objects                                    |
| `maxRetries` | number | `10`             | No       | Times a write runs again when another writer changed the object meanwhile |

The parameters that `Webda/ValkeyStore` has as [every store](../../docs/pages/Modules/core/Stores.md):

<!-- webda-parameters: valkey Webda/ValkeyStore only=aggregationFallback,groupReads,maxGroups,slowQueryLogLevel,slowQueryMaxLength,slowQueryThreshold,strict,typeCheck -->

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

The objects of every model of the store are the fields of one [hash](https://valkey.io/topics/hashes/): the key of an object is the field, its JSON the value, in the format of `MemoryStore` and `FileStore`. The parameters of every store (`models`, `strict`, the slow query log) apply.

- **By key** (`get`, `exists`, `create`, `patch`, `delete`, increments, collections): the store reads and writes the fields of the objects involved, in one or two commands.
- **Writes are atomic across instances.** A write is sent with the values it read, in a script that writes nothing when one of them changed; it then runs again on the new values, up to `maxRetries` times, and fails with `VALKEY_CONFLICT` after that. So conditions, increments and `create` on a taken key behave as in the other stores, without a lock.
- **Queries read the whole hash** and are evaluated in the process, like `FileStore`: filters, sorting, aggregations and bulk statements all work, at the cost of the size of the table. Keep the store for sessions, caches and small tables, and use a database for the large ones. Each page of a query costs one `HGETALL` of the hash, whatever its `LIMIT` and for the query of a client too: its limits (`maxItems`, `maxTime`) stop the evaluation of the objects, not that read. A warning is logged the first time a client query reads a table holding more than `maxItems` objects.
- With a Valkey Cluster the hash is one key: it lives on one node.

The server keeps the data as its [persistence](https://valkey.io/topics/persistence/) is configured: without it, a restart of the server empties the store.

## ValkeyQueue

```json
{
  "services": {
    "taskQueue": {
      "type": "Webda/ValkeyQueue",
      "url": "valkey://localhost:6379",
      "queue": "my-tasks"
    }
  }
}
```

| Parameter           | Type   | Default   | Required | Description                                                                          |
| ------------------- | ------ | --------- | -------- | ------------------------------------------------------------------------------------ |
| `queue`             | string | —         | Yes      | Key of the stream that holds the messages                                            |
| `group`             | string | `"webda"` | No       | Consumer group: the workers of a group share the messages, each group gets them all  |
| `visibilityTimeout` | number | `30`      | No       | Seconds a worker has to delete a message it received, before another worker takes it |
| `maxMessages`       | number | `10`      | No       | Most messages one receive returns                                                    |
| `maxDeliveries`     | number | `0`       | No       | Deliveries of a message before it is moved to `deadLetterQueue`, `0` for no limit    |
| `deadLetterQueue`   | string | —         | No       | Queue service that receives the messages delivered `maxDeliveries` times             |

The messages are entries of a [stream](https://valkey.io/topics/streams-intro/). A message goes to one worker of the group, and is removed from the stream once the worker has processed it. A worker that stops before that leaves the message pending: after `visibilityTimeout` another worker takes it. So a message is delivered **at least once**, and a slow worker can see its message processed twice: set `visibilityTimeout` above the longest processing time, and make the processing safe to repeat. A message that always fails is delivered forever unless `maxDeliveries` is set: see [Queues and poison messages](https://webda.io/docs/Modules/core/Queues).

`size()` counts the messages waiting and the ones being processed. The parameters of [every queue](../../docs/pages/Concepts/Services/Queues.md#worker-parameters) apply:

<!-- webda-parameters: valkey Webda/ValkeyQueue only=idleDelayer,maxConsumers,maxIdleDelay,workerDelayer,workerParallelism -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `idleDelayer` | object | `{"interval":50,"type":"exponential"}` | Delayer between two receives of the main consumer while the queue returns no message |
| `maxConsumers` | number | `10` | Max number of queue consumers Queue will auto increase to this max number if queue is loaded and it will decrease to just one consumer if no messages are available |
| `maxIdleDelay` | number | `250` | Maximum delay between two receives while the queue stays empty, in milliseconds |
| `workerDelayer` | object | — | Delayer between two failed attempts to process messages |
| `workerParallelism` | boolean | `true` | Define if worker should process multi message received in // |

<!-- /webda-parameters -->

## ValkeyPubSub

```json
{
  "services": {
    "eventBus": {
      "type": "Webda/ValkeyPubSub",
      "url": "valkey://localhost:6379",
      "channel": "my-events"
    }
  }
}
```

| Parameter | Type   | Default | Required | Description                                             |
| --------- | ------ | ------- | -------- | ------------------------------------------------------- |
| `channel` | string | —       | Yes      | Channel the messages are published to and received from |

Every instance that consumes receives each message. A channel keeps nothing: an instance that is not connected when a message is published never gets it, so delivery is **at most once**. When its subscription comes back after a lost connection, the service emits `PubSub.MessagesMissed`: listen to it to reload what the messages keep up to date.

## Usage

```typescript
import { Bean, Inject, PubSubService, Queue, Service } from "@webda/core";

@Bean
export class OrderService extends Service {
  @Inject("taskQueue")
  queue: Queue<{ orderId: string }>;
  @Inject("eventBus")
  bus: PubSubService<{ type: string; orderId: string }>;

  async placeOrder(orderId: string): Promise<void> {
    // One worker will process it
    await this.queue.sendMessage({ orderId });
    // Every instance hears about it
    await this.bus.sendMessage({ type: "placed", orderId });
  }
}
```

## Tests

The tests need a server: `podman run -p 6379:6379 valkey/valkey:8`, or another address in `VALKEY_URL`.

## Reference

- Source: [`packages/valkey`](https://github.com/loopingz/webda.io/tree/main/packages/valkey)
- Related: [`@webda/core`](../core) for the `Store`, `Queue` and `PubSubService` base classes, [`@webda/amqp`](../amqp) for the same services on RabbitMQ.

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
