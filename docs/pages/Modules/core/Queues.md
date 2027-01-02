---
sidebar_position: 13
sidebar_label: Queues and poison messages
---

# Queues and poison messages

A `Queue` service delivers each message to one worker. `consume(callback)` runs the callback for each message and
deletes the message once the callback succeeds. A message whose callback fails, or whose worker dies, is not deleted:
the queue delivers it again later. So a message is delivered **at least once**: make the processing safe to repeat.

A message that always fails (a _poison_ message) is delivered again forever, unless the queue limits its deliveries.

## Limit the deliveries

`MemoryQueue`, `FileQueue`, `SQLiteQueue`, `PostgresQueue` and `ValkeyQueue` count the deliveries of each message and
take two parameters:

| Parameter         | Default | Description                                                                                         |
| ----------------- | ------- | --------------------------------------------------------------------------------------------------- |
| `maxDeliveries`   | `0`     | Number of times a message is delivered before it is moved to `deadLetterQueue`. `0` means no limit  |
| `deadLetterQueue` | —       | Name of the queue service that receives the messages delivered `maxDeliveries` times, never deleted |

```json
{
  "services": {
    "jobs": {
      "type": "Webda/PostgresQueue",
      "table": "jobs",
      "maxDeliveries": 5,
      "deadLetterQueue": "deadJobs"
    },
    "deadJobs": {
      "type": "Webda/PostgresQueue",
      "table": "jobs_dead"
    }
  }
}
```

- A delivery is counted each time a receiver gets the message, whether the callback then fails, takes longer than the
  visibility timeout, or the worker dies. Set the visibility timeout (`visibilityTimeout`, or `expire` for
  `MemoryQueue` and `FileQueue`) above the longest processing time, or a slow message is counted as a failing one.
- A message delivered `maxDeliveries` times is not delivered again: at its next turn it is sent to `deadLetterQueue`,
  then deleted from the queue, and an `ERROR` is logged with its receipt. When the dead-letter queue cannot take it,
  the message stays in the queue and the move is tried again at its next turn.
- `maxDeliveries` without `deadLetterQueue` is refused when the service starts. So is a `deadLetterQueue` that is not
  the name of a queue service, that names the queue itself, or that leads back to it through the dead-letter queues of
  the other queues (`jobs` → `deadJobs` → `jobs`): the error names the chain.
- The dead-letter queue is a queue like any other, of any type: read it with a worker, or by hand, to inspect or to send
  the messages again. Nothing consumes it by default.
- A message that cannot be read (its content is not JSON) is logged and skipped, so the rest of its batch is delivered.
  It is counted like the others, and moved to the dead-letter queue as its raw text.
- Without `maxDeliveries` nothing changes: a message is delivered until it is deleted.

`PostgresQueue` and `SQLiteQueue` keep the count in a `deliveries` column, added to an existing table when the service
starts with `autoCreateTable` (the default). With `autoCreateTable: false`, add it before upgrading:
`ALTER TABLE <table> ADD COLUMN deliveries INTEGER NOT NULL DEFAULT 0`. `FileQueue` keeps it in the name of the lock
of the message, `<message>.json.lock.<n>` for its delivery `n`, and `ValkeyQueue` reads the delivery counter of the
stream.

Several processes can receive from the folder of a `FileQueue`: a receiver takes a message by creating the lock of
its next delivery, which one of them only can do, and the message is locked while that lock is younger than `expire`.

## Stop of a consumer

Cancelling a consumer (`consumer.cancel()`, or SIGINT and SIGTERM for a command that consumes a queue, `webda async worker` for instance) stops its receives, then waits
for the messages being processed: their callbacks end and the messages are deleted before the services are stopped.
The wait lasts the `stopTimeout` application parameter at most (30 seconds by default, `0` for no limit): after it
an `ERROR` is logged and the shutdown goes on. The message of a callback that was cut is delivered again once its
visibility timeout ends.

- The receive in progress is not waited for, and the callback is not called for the messages it returns after the
  cancel: nothing would wait for it, and the services it uses may be stopping. They are given back to the queue
  (`messageReleased()`): a `MemoryQueue` delivers them again at once, a polled `AMQPQueue` after its
  `workerDelayer` delay, the other polled queues once their visibility timeout ends, and a queue that counts its
  deliveries counts that one (the `MemoryQueue` does not). A `GCPQueue` is always pushed its messages: it has no
  receive in progress. Override `messageReleased()` in a queue of yours that can make a message visible again.
- The promise of the consumer resolves once its receives in progress are over. Await it before you consume the
  queue with another callback: until then a message can still go to the former one.
- A callback can cancel its own consumer: the cancel does not wait for that callback.
- The consumers that are pushed their messages wait the same way: the `push` mode of an `AMQPQueue`, the `consumer`
  mode of a `GCPQueue` and the subscriptions of an `AMQPPubSubService`, a `GCPPubSubService` and a `ValkeyPubSub`.
- The consumers of a `SocketPubSubService`, a `PostgresPubSubService` and a `SQLitePubSubService` are not
  cancelable processes: `cancel()` only unsubscribes, at once. The `stop()` of their service waits for the callbacks
  in progress, for `stopTimeout` at most, so they end before the stores are stopped.
- A pub/sub does not deliver again the message of a callback that was cut.
- The services, then the stores, stop after this wait, each within `stopTimeout` too: a process that consumes a
  queue can take three times `stopTimeout` to stop, 90 seconds by default. Give it that time
  (`terminationGracePeriodSeconds` on Kubernetes, 30 seconds by default) or lower `stopTimeout`, or a long
  callback is killed before the wait ends. See
  [Health and graceful stop](../../Deployments/Production.md#health-and-graceful-stop).

## Queues of a broker

The other queues leave it to their broker, which has its own setting:

| Queue             | Where to set it                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------- |
| `SQSQueue`        | The redrive policy of the SQS queue (`maxReceiveCount` and a dead-letter queue)                           |
| `AMQPQueue`       | `queueOptions`: a quorum queue with `x-delivery-limit`, and `deadLetterExchange` for the dropped messages |
| `GCP` queue       | The dead-letter policy of the Pub/Sub subscription (`maxDeliveryAttempts`)                                |
| Service Bus queue | `maxDeliveryCount` of the queue, which has a built-in dead-letter sub-queue                               |
