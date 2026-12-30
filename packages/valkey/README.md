# @webda/valkey module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/valkey)](https://www.npmjs.com/package/@webda/valkey)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

> Queue and pub/sub on [Valkey](https://valkey.io) for Webda: messages shared by every instance of an application, with the server you may already run as a cache.

## When to use it

- You need a task queue that several instances work on, without a message broker to operate.
- You need every instance to receive an event (cache invalidation, live updates).
- You are replacing `MemoryQueue` or a single-process pub/sub in a deployment with more than one instance.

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

The messages are entries of a [stream](https://valkey.io/topics/streams-intro/). A message goes to one worker of the group, and is removed from the stream once the worker has processed it. A worker that stops before that leaves the message pending: after `visibilityTimeout` another worker takes it. So a message is delivered **at least once**, and a slow worker can see its message processed twice: set `visibilityTimeout` above the longest processing time, and make the processing safe to repeat.

`size()` counts the messages waiting and the ones being processed. The parameters of every queue (`maxConsumers`, `workerParallelism`, `workerDelayer`, `idleDelayer`) apply.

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
- Related: [`@webda/core`](../core) for the `Queue` and `PubSubService` base classes, [`@webda/amqp`](../amqp) for the same services on RabbitMQ.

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
