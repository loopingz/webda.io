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
`ALTER TABLE <table> ADD COLUMN deliveries INTEGER NOT NULL DEFAULT 0`. `FileQueue` keeps it in a
`<message>.json.deliveries` file next to the message, and `ValkeyQueue` reads the delivery counter of the stream.

## Queues of a broker

The other queues leave it to their broker, which has its own setting:

| Queue             | Where to set it                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------- |
| `SQSQueue`        | The redrive policy of the SQS queue (`maxReceiveCount` and a dead-letter queue)                           |
| `AMQPQueue`       | `queueOptions`: a quorum queue with `x-delivery-limit`, and `deadLetterExchange` for the dropped messages |
| `GCP` queue       | The dead-letter policy of the Pub/Sub subscription (`maxDeliveryAttempts`)                                |
| Service Bus queue | `maxDeliveryCount` of the queue, which has a built-in dead-letter sub-queue                               |
