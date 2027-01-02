# Queues

Webda offer an abstraction to queue system.

It has a `worker` mechanism that is a queue consumer.
As queue systems like SQS can return multiple messages at once, you can define
if you want to process them in parallel or serial

## Current implementation

- SQS
- Memory
- File
- GCP PubSub
- RabbitMQ
- Azure Service Bus
- PostgreSQL
- SQLite
- Valkey

## MemoryQueue

`Webda/MemoryQueue` is a FIFO queue kept in the memory of the process: another process does not see its messages.
Its parameters:

<!-- webda-parameters: core Webda/MemoryQueue -->

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `deadLetterQueue` | string | — | Name of the queue service that receives the messages delivered `maxDeliveries` times without being deleted |
| `expire` | number | `30` | Number of seconds before droping message |
| `idleDelayer` | object | `{"interval":50,"type":"exponential"}` | Delayer between two receives of the main consumer while the queue returns no message |
| `maxConsumers` | number | `10` | Max number of queue consumers Queue will auto increase to this max number if queue is loaded and it will decrease to just one consumer if no messages are available |
| `maxDeliveries` | number | `0` | Number of times a message is delivered before it is moved to `deadLetterQueue`, 0 for no limit |
| `maxIdleDelay` | number | `250` | Maximum delay between two receives while the queue stays empty, in milliseconds |
| `timeout` | number | — | Number of seconds to wait for receiving new message |
| `workerDelayer` | object | — | Delayer between two failed attempts to process messages |
| `workerParallelism` | boolean | `true` | Define if worker should process multi message received in // |

<!-- /webda-parameters -->

## Worker parameters

Every queue service takes these parameters, with the ones of its own that its module page lists:

| Parameter           | Default                                    | Description                                                                                                                                  |
| ------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxConsumers`      | `10`                                       | Most consumers of a worker: it adds some while the queue returns messages, and goes back to one when it is empty                            |
| `workerParallelism` | `true`                                     | Process the messages of one receive together. `false` processes them one after the other                                                     |
| `workerDelayer`     | `{ "type": "exponential", "interval": 1000 }` | Wait between two failed attempts to process messages: `type` is `exponential` or `linear`, `interval` is in milliseconds                                      |
| `idleDelayer`       | `{ "type": "exponential", "interval": 50 }` | Wait between two receives that return no message, for the queues that answer at once when they are empty. The time spent in the receive is deducted |
| `maxIdleDelay`      | `250`                                      | Most milliseconds of this wait: the delay of the first message after an idle period                                                          |

`MemoryQueue`, `FileQueue`, `SQLiteQueue`, `PostgresQueue` and `ValkeyQueue` also take `maxDeliveries` and
`deadLetterQueue`, to stop delivering a message that always fails: see
[Limit the deliveries](../../Modules/core/Queues.md#limit-the-deliveries). The queues of a broker (SQS, RabbitMQ,
Pub/Sub, Service Bus) leave it to the broker, see
[Queues of a broker](../../Modules/core/Queues.md#queues-of-a-broker).
