# @webda/amqp module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/amqp)](https://www.npmjs.com/package/@webda/amqp)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-amqp -->
[![Webda AMQP](https://i.ytimg.com/vi/sU9MRTbJU7w/hqdefault.jpg)](https://www.youtube.com/watch?v=sU9MRTbJU7w)
<!-- /webda-video -->

> RabbitMQ-backed Queue and Pub/Sub services for Webda — drop-in replacements for in-memory transports when you need durable, cross-process messaging.

## When to use it

- You need a durable task queue backed by RabbitMQ (or any AMQP 0-9-1 broker).
- You need fan-out pub/sub across multiple Webda instances via AMQP exchanges.
- You are replacing `MemoryQueue` / `MemoryPubSub` in a production deployment.

## Install

```bash
pnpm add @webda/amqp
```

## Configuration

### AMQPQueue

```json
{
  "services": {
    "taskQueue": {
      "type": "Webda/AMQPQueue",
      "url": "amqp://localhost:5672",
      "queue": "my-tasks"
    }
  }
}
```

| Parameter | Type | Default | Required | Description |
|---|---|---|---|---|
| `url` | string | — | Yes | AMQP broker connection URL (e.g. `amqp://user:pass@host:5672`) |
| `queue` | string | — | Yes | Name of the AMQP queue to assert and consume |
| `queueOptions` | object | — | No | Options forwarded to `channel.assertQueue()` (e.g. `{ durable: true }`) |
| `push` | boolean | `true` | No | `consume()` subscribes with `basic.consume` (prefetch `maxConsumers`); a failed message is requeued after the `workerDelayer` delay. `false` polls with `basic.get` |
| `confirm` | boolean | `true` | No | `sendMessage` resolves once the broker confirmed the message, and rejects when it did not. `false` sends without waiting |
| `persistent` | boolean | `true` | No | Send persistent messages: with a durable queue they survive a restart of the broker |

The parameters of every queue (`maxConsumers`, `workerParallelism`, `workerDelayer`, `idleDelayer`, `maxIdleDelay`) apply, see [Queues](../../docs/pages/Concepts/Services/Queues.md#worker-parameters).

### AMQPPubSubService

```json
{
  "services": {
    "eventBus": {
      "type": "Webda/AMQPPubSub",
      "url": "amqp://localhost:5672",
      "channel": "my-events",
      "exchange": { "type": "fanout", "durable": true }
    }
  }
}
```

| Parameter | Type | Default | Required | Description |
|---|---|---|---|---|
| `url` | string | — | Yes | AMQP broker connection URL |
| `channel` | string | — | Yes | Exchange name to publish/subscribe to |
| `subscription` | string | `""` | No | Subscription queue name (auto-generated exclusive queue if empty) |
| `exchange.type` | string | `"fanout"` | No | Exchange type (`fanout`, `direct`, `topic`, `headers`) |
| `exchange.durable` | boolean | `true` | No | Survive broker restarts |
| `exchange.autoDelete` | boolean | `false` | No | Delete when last binding is removed |
| `confirm` | boolean | `true` | No | `sendMessage` resolves once the broker confirmed the message, and rejects when it did not. `false` publishes without waiting |
| `persistent` | boolean | `true` | No | Publish persistent messages, kept by the durable queues bound to the exchange |

## Delivery guarantees

- **Sending.** Both services publish on a confirm channel: `await sendMessage()` returns once the broker took the message, and throws when the broker refused it or when the connection was lost first. Messages are persistent. With `confirm: false` a message sent just before the connection is lost disappears without an error.
- **Failed messages.** A message whose callback fails, or that cannot be read (its content is not JSON), is given back to the queue after the `workerDelayer` delay, with `push` or without, and delivered again. With `push` the delay grows with the failures of that message in the consumer, whatever happens to the other messages: `sendMessage` gives each message an id (`messageId`) for that, and a message another producer sent without one waits the first delay each time, as every message does without `push`. RabbitMQ does not limit the deliveries of a classic queue: to stop a message that always fails, declare a quorum queue with a delivery limit and a dead-letter exchange through `queueOptions`, for example `{ "arguments": { "x-queue-type": "quorum", "x-delivery-limit": 5 }, "deadLetterExchange": "dead" }`. See [Queues and poison messages](https://webda.io/docs/Modules/core/Queues).
- **Pub/sub.** A subscription is an exclusive queue that lives as long as its connection: what is published while an instance is disconnected is not delivered to it.

## Reconnection

A connection that the broker or the network closes is opened again, and so is a channel that the broker closes on an error. The first attempt is immediate, the next ones wait 500 ms, doubled each time, 30 s at most, until `stop()`.

- While disconnected, `sendMessage` and `receiveMessage` throw `AMQP_NOT_CONNECTED`. The consumers stay registered and subscribe again on the new connection; a consumer started meanwhile waits for it.
- The messages that were being processed when the connection was lost are delivered again by the broker. With `push: false`, deleting a message received before the reconnection throws `AMQP_RECEIPT_EXPIRED`: its receipt belongs to the lost channel.
- `AMQPPubSub` emits `PubSub.MessagesMissed` once it listens again, and `isConnected()` is false in between: a service that keeps a state up to date from the messages reads it again on this event.
- `size()` only reads: it declares no queue. For `AMQPPubSub` it counts the messages waiting in the subscriptions of this instance.

## Usage

```typescript
import { Queue } from "@webda/core";
import { Service } from "@webda/core";
import { Bean, Inject } from "@webda/core";

@Bean
export class OrderService extends Service {
  @Inject("taskQueue")
  queue: Queue<{ orderId: string }>;

  async placeOrder(orderId: string): Promise<void> {
    // Publish a task to RabbitMQ
    await this.queue.sendMessage({ orderId });
  }
}

// Consumer side: start a queue worker via AsyncJobService or
// by calling queue.consume(async (msg) => { ... })
```

## Reconnection

Both services open their connection again when the broker or the network closes it: nothing to configure.

- The first attempt is made as soon as the consumers are detached, then after 500 ms, doubled after each failure, 30 s
  at most between two attempts, for as long as the service runs. Each failure is logged at `ERROR`
  (`Cannot reconnect to AMQP, attempt <n>`), the loss itself at `WARN`.
- Meanwhile `sendMessage()` (and `receiveMessage()` of a queue) fails with a `WebdaError.CodeError` whose code is
  `AMQP_NOT_CONNECTED`: nothing is buffered, the caller decides whether to retry.
- The consumers started with `consume()` wait, and are subscribed again once the connection is back. A queue keeps
  its messages meanwhile. A pub/sub does not: a message published while a subscriber was away is lost for it, and
  `AMQPPubSub` does not emit `PubSub.MessagesMissed`. A subscriber that caches something reads it again on a
  schedule, or uses a queue.
- The delays are the `reconnectDelay(attempt)` method of the service: override it in a subclass to change them.

```typescript
import { useDynamicService, WebdaError } from "@webda/core";
import type { AMQPQueue } from "@webda/amqp";

async function enqueue(job: { id: string }): Promise<boolean> {
  try {
    await useDynamicService<AMQPQueue>("taskQueue").sendMessage(job);
    return true;
  } catch (err) {
    if (err instanceof WebdaError.CodeError && err.code === "AMQP_NOT_CONNECTED") {
      return false; // the broker is away: keep the job and send it later
    }
    throw err;
  }
}
```

## Reference

- API reference: [webda.io/typedoc/amqp](https://webda.io/typedoc/amqp/)
- Source: [`packages/amqp`](https://github.com/loopingz/webda.io/tree/main/packages/amqp)
- Related: [`@webda/core`](../core) for the `Queue` and `PubSubService` base classes, [`@webda/async`](../async) for job orchestration on top of a queue.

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
