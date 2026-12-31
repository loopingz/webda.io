# PubSub

Webda offer an abstraction to publish/subscribe system: `PubSubService`.

A message sent is delivered to every subscriber. Queues are built on top of it, a queue message is consumed by one worker only, see [Queues](./Queues.md).

## Current implementation

- GCP PubSub
- RabbitMQ
- Azure Service Bus
- PostgreSQL
- Knative Broker (CloudEvents)
- Socket (`@webda/fs`)

## Lost messages

A pub/sub keeps no message for an instance that is not connected. PostgreSQL and the socket emit
`PubSub.MessagesMissed` once connected again after an interruption. So does any pub/sub whose server did not
answer at the start, once it is initialized. A subscriber that caches something reads it again:

```typescript fragment
pubsub.on("PubSub.MessagesMissed", () => this.reload());
```

`AMQPPubSub` opens a lost connection again and subscribes its consumers again, but does not emit
`PubSub.MessagesMissed`: see [Reconnection](../../Modules/amqp/README.md#reconnection).

`isConnected()` tells whether the messages are received now.

For a message that must not be lost, use a [queue](./Queues.md), or read the data at an interval too.
