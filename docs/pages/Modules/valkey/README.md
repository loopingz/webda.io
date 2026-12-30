---
sidebar_label: "@webda/valkey"
---

# valkey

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
