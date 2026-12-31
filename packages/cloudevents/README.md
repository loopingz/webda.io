# @webda/cloudevents module

This module is part of Webda Application Framework that allows you to quickly develop applications with all modern prerequisites: Security, Extensibility, GraphQL, REST, CloudNative [https://webda.io](https://webda.io)

<img src="https://webda.io/img/webda.svg" width="128" />

![CI](https://github.com/loopingz/webda.io/workflows/CI/badge.svg)
[![npm](https://img.shields.io/npm/v/@webda/cloudevents)](https://www.npmjs.com/package/@webda/cloudevents)

[![Join the chat at https://gitter.im/loopingz/webda](https://badges.gitter.im/loopingz/webda.svg)](https://gitter.im/loopingz/webda?utm_source=badge&utm_medium=badge&utm_campaign=pr-badge&utm_content=badge)
[![codecov](https://codecov.io/gh/loopingz/webda.io/branch/main/graph/badge.svg?token=8N9DNM3K3O)](https://codecov.io/gh/loopingz/webda.io)
[![SonarCloud.io](https://sonarcloud.io/api/project_badges/measure?project=loopingz_webda.io&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=loopingz_webda.io)
![CodeQL](https://github.com/loopingz/webda.io/workflows/CodeQL/badge.svg)

<!-- README_HEADER -->

<!-- webda-video:webda-cloudevents -->

[![Webda CloudEvents](https://i.ytimg.com/vi/1WjYG0GWJew/hqdefault.jpg)](https://www.youtube.com/watch?v=1WjYG0GWJew)
<!-- /webda-video -->

> CloudEvents v1.0 producer and consumer utilities for Webda — receive CloudEvents over HTTP (`CloudEventsReceiver`), publish and consume through a Knative Eventing Broker (`KnativeBrokerPubSub`), validate, emit and subscribe with the `Subscription` filters.

## When to use it

- You need to publish events from a Webda store save/update as CloudEvents to an external sink (webhook, AMQP broker, MQTT).
- You want to receive and validate incoming CloudEvents from third-party producers, or from a Knative `Trigger`.
- You deploy on Knative and want a `PubSubService` backed by its Broker.
- You are building an event-driven integration that must conform to the CNCF CloudEvents v1.0 specification.

## Install

```bash
pnpm add @webda/cloudevents
```

## Configuration

The module registers two services; the `CloudEvent`, `Subscription`, filters and `isCloudEvent` helpers are also exported for custom services.

```jsonc title="webda.config.jsonc"
{
  "services": {
    "CloudEventsReceiver": {
      "type": "Webda/CloudEventsReceiver",
      "url": "/cloudevents",
      "strict": false,
      "filters": [{ "prefix": { "type": "com.acme." } }],
      "dedupe": true,
      "bearerToken": "encrypt:local:<token>"
    },
    "Events": {
      "type": "Webda/KnativeBrokerPubSub",
      "namespace": "apps",
      "broker": "default",
      "receiver": "CloudEventsReceiver"
    }
  }
}
```

### `Webda/CloudEventsReceiver`

A `POST` route receiving CloudEvents in the binary (`ce-*` headers), structured (`application/cloudevents+json`) and batch (`application/cloudevents-batch+json`) HTTP content modes, dispatched to handlers registered by exact `type` or predicate.

| Parameter               | Default        | Description                                                                                                                          |
| ----------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `url`                   | `/cloudevents` | Path of the route                                                                                                                    |
| `strict`                | `false`        | `specversion` must be `1.0`, required attributes non-empty, `time` RFC3339, plus the SDK schema (`dataschema` URI, ...)              |
| `filters`               | —              | CloudEvents Subscriptions filters (`exact`, `prefix`, `suffix`, `all`, `any`, `sql`), non-matching events are acknowledged unhandled |
| `dedupe`                | `false`        | Acknowledge an event already handled with the same `source` and `id` (in-memory, per replica)                                        |
| `dedupeTtl`             | `3600000`      | Milliseconds an entry is remembered                                                                                                  |
| `dedupeSize`            | `10000`        | Entries kept, the oldest are evicted                                                                                                 |
| `bearerToken`           | —              | Shared secret the sender presents in `Authorization: Bearer <token>`                                                                 |
| `requireAuthentication` | `false`        | Require an authenticated Webda session: any signed-in user is then a sender                                                          |
| `allowedUsers`          | —              | Identifiers of the only users allowed to post events, implies `requireAuthentication`                                                |
| `allowAnonymous`        | `false`        | Accept events from anybody who reaches the route                                                                                     |

#### Who may send events

An event runs its handlers, and the consumers of a `KnativeBrokerPubSub`, whoever posted it. The receiver therefore
refuses to start until the configuration says who the sender is:

- `bearerToken`: a shared secret, for a sender that is a service (a producer, a webhook). It is compared in constant
  time; a request without it answers 401 before its body is read. Keep it in a
  [configuration secret](https://docs.webda.io/Security/ConfigurationSecrets).
- `requireAuthentication`, or `allowedUsers` to name the accounts: the request carries a Webda session. A user that is
  not listed answers 403.
- `allowAnonymous: true`: nobody is checked. Use it only when the route cannot be reached by anything but the trusted
  sender. A Knative `Trigger` cannot add a header to its deliveries: with a Trigger, set `allowAnonymous` and keep the
  Service off the external ingress (`visibility: "cluster-local"` of the `Webda/KnativeDeployer`), or serve the route
  from a deployment that is not exposed.

When several are set, every one must pass. Override `authorize(context)` to add a check of your own (a role, a signature
of the sender).

Response contract: `202` acknowledges (`200` with the reply CloudEvent when a handler returns one), `400` refuses a malformed or invalid event (no retry), `500` when a handler throws (the sender retries; a thrown `WebdaError.HttpError` keeps its status). Delivery is at-least-once: keep the handlers idempotent. The `CloudEvents.Received`, `CloudEvents.Handled` and `CloudEvents.Failed` events are emitted around the dispatch.

### `Webda/KnativeBrokerPubSub`

A `PubSubService<CloudEvent>` on a Knative Eventing Broker: `sendMessage` posts the event to `brokerUrl` (`http://broker-ingress.knative-eventing.svc.cluster.local/<namespace>/<broker>`, with `headers` and `timeout`) and fails on a non-2xx answer; `consume` registers on the `receiver` (`CloudEventsReceiver`) since Knative pushes through a `Trigger` (see `Webda/KnativeDeployer` `triggers`); `size()` is unsupported and returns 0.

### Filters

`exact`, `prefix`, `suffix`, `all`, `any` and `sql` (CloudEvents SQL). The filters of a subscription are written by the
subscriber, so they are bounded: a `sql` expression holds at most 4096 characters, 512 tokens and 32 levels of
parentheses or chained `NOT`; `all` and `any` hold at most 100 filters and nest at most 8 levels, and a definition holds
at most 1000 filters and 16384 characters in total. A `LIKE` pattern holds at most 256 characters, a run of `%` counting
for one. A filter outside of these bounds, of an unknown dialect or calling an unknown function is refused when it is
built: build the filters (`FiltersHelper.get({ all: filters })`) when a subscription is created to refuse it there.

In a `LIKE` pattern, `%` is any run of characters, `_` exactly one character, `\%` and `\_` the characters themselves.
Only a string is `LIKE` a pattern. An expression that fails on an event (a function called on a missing attribute, a
`LIKE` on a value of more than 65536 characters, a function that would produce a longer string, a string of more than 32
characters where a number is expected) does not match it,
whether the condition is negated or not. An attribute that is not a string, a number or a boolean, such as an object in
`data`, has no value in an expression.

**The work done for one event is bounded.** All the filters of a definition share a budget of one million steps
(`FilterBudget.MAX_STEPS`), a step being about one character read or compared. `LIKE`, the functions, the comparisons
and each token of an expression draw from it. A function pays for the whole length of the strings it receives, so an
expression that gives a function an attribute of more than one million characters does not match. When it runs out, the whole definition does not match the event, and a
warning is logged once. On a recent laptop the budget is about 5 ms of processor time, and the first event of a
definition also pays to build its filters, up to about 70 ms for the largest one. The filters built last are kept by
definition (262144 characters in total), so subscriptions loaded from the store for each event are not built again.

### Subscriptions

`SubscriptionMixIn(Base)` adds the CloudEvents Subscription attributes to a class with `match(event)` and
`emit(event)`. The package stores and exposes nothing: your model decides who may create a subscription, and your code
calls `emit` for the events of your application. Each subscription matches with its own `filters` and `types`, and
delivers to its own `sink` with its own `protocolsettings` (`headers`, and `method`: `POST` or `PUT`).

**The sink is an address typed by a subscriber and requested by your server.** `emit` reaches it under an outbound
policy:

- `https` only, and no credentials in the URL;
- every address the host resolves to must be public: loopback, link-local (the cloud metadata services), private,
  carrier-grade NAT and reserved addresses are refused, and the connection is made to the address that was checked;
- a redirection is not followed, the request carries only the event and the `headers` of the subscription, the exchange
  is bounded to 10 seconds and the response body is not read.

Override `getSinkPolicy()` to accept more or less, and call `checkSink()` when a subscription is created or updated to
refuse a sink early (the resolved address is checked again on every delivery):

```typescript fragment
import { Service } from "@webda/core";
import { checkOutboundPolicy, type OutboundPolicy } from "@webda/utils";

// Sinks inside the cluster network, on top of the public ones
const SINK_POLICY: OutboundPolicy = { protocols: ["http:", "https:"], allowedNetworks: ["10.0.0.0/8"] };
// Or only the hosts of known partners: { allowedHosts: ["hooks.partner.com", "*.example.com"] }

class WebhookSubscription extends SubscriptionMixIn(UuidModel) {
  getSinkPolicy(): OutboundPolicy {
    return SINK_POLICY;
  }

  // The filters say what the subscriber wants, not what it may see: decide it here
  async canReceive(event: CloudEvent): Promise<boolean> {
    const owner = await this.owner.get();
    return (await Order.ref(event.subject).get())?.canAct(owner, "get") === true;
  }
}

// The service that delivers the events
class WebhookService extends Service {
  async init(): Promise<this> {
    // A mistake in the policy stops the application here, instead of refusing every delivery
    checkOutboundPolicy(SINK_POLICY);
    return super.init();
  }
}
```

An error of `checkSink()` with the code `POLICY_INVALID` is a mistake of your policy: do not show it to the subscriber.

`emit` evaluates the filters of each subscription in its own turn of the event loop, whether you call it for one
subscription after the other or for all of them at once, so the process keeps serving between two evaluations. A loop on
`match(event)` does not do that. The total work of an event still grows with the number of subscriptions: limit how many
a subscriber may create. The evaluations share one queue, so the costly subscriptions of one subscriber delay the
deliveries of the others.

Nothing asks the owner of a sink whether it agrees to receive events. When the subscribers are not trusted, restrict
`allowedHosts`, or verify that the subscriber owns the sink before you store the subscription.

`canReceive(event)` is asked for every event that matches, before the delivery; it accepts everything unless you
override it. The policy and the request are `outboundRequest` and `checkOutboundUrl` of `@webda/utils`: use them for any
other request to an address your application did not choose.

## Usage

```typescript fragment
import {
  CloudEventHandler,
  CloudEventsReceiver,
  isCloudEvent,
  KnativeBrokerPubSub,
  SubscriptionMixIn
} from "@webda/cloudevents";
import { CloudEvent, emitterFor, httpTransport } from "cloudevents";

// Handle a type on any service: discovered by the receiver when it initializes
class Orders extends Service {
  @CloudEventHandler("com.acme.order.created")
  async onCreated(event: CloudEvent<Order>) {
    // A returned CloudEvent is the reply, a thrown error answers 500 (retried)
  }
}

// Or register at runtime, by type or predicate; the returned function unsubscribes
useDynamicService<CloudEventsReceiver>("CloudEventsReceiver").subscribe(
  event => event.type.startsWith("com.acme."),
  async event => {}
);

// Publish to the Knative Broker
await useDynamicService<KnativeBrokerPubSub>("Events").sendMessage(
  new CloudEvent({ type: "com.acme.order.created", source: "/orders", data: { id } })
);

// Validate an incoming payload
const body = await ctx.getRequestBody();
if (!isCloudEvent(body, true /* strict */)) {
  throw new Error("Invalid CloudEvent");
}

// Publish a CloudEvent via HTTP to an external sink
const event = new CloudEvent({
  type: "com.myapp.order.created",
  source: "/orders",
  data: { orderId: "abc-123" }
});
const emit = emitterFor(httpTransport("https://sink.example.com/events"));
await emit(event);

// Add the Subscription behavior (filters, emit to its sink) to a class
class WebhookSubscription extends SubscriptionMixIn(Object) {}
const sub = new WebhookSubscription();
sub.sink = "https://receiver.example.com/hook";
sub.types = ["com.myapp.order.created"];
sub.checkSink(); // throws when the sink policy refuses the address
await sub.emit(event as CloudEvent); // sent only when the event matches types and filters, and canReceive accepts it
```

## Reference

- API reference: [webda.io/typedoc/cloudevents](https://webda.io/typedoc/cloudevents/)
- Source: [`packages/cloudevents`](https://github.com/loopingz/webda.io/tree/main/packages/cloudevents)
- Related: [`@webda/amqp`](../amqp) for AMQP-based event delivery; [`@webda/core`](../core) for the base `CoreModel` and store integration; [cloudevents SDK](https://github.com/cloudevents/sdk-javascript) which this package builds on.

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
