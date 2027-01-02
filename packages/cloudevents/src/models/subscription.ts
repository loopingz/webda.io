import { WebdaError } from "@webda/core";
import { checkOutboundUrl, type OutboundPolicy, outboundRequest } from "@webda/utils";
import { CloudEvent, EmitterFunction, emitterFor, type Message } from "cloudevents";
import { Filter, FilterImplementation, FiltersHelper, serializeFilters } from "./filters/index.js";
import { randomUUID } from "crypto";
import { setImmediate as nextTurn } from "node:timers/promises";

/**
 * For HTTP, the following settings properties SHOULD be supported by all implementations.
 */
export interface HttpSettings {
  /**
   * A set of key/value pairs that is copied into the HTTP request as custom headers.
   */
  headers?: { [key: string]: string };
  /**
   * The HTTP method to use for sending the message. This defaults to POST if not set.
   */
  method?: "POST" | "PUT";
}

/**
 * All implementations that support MQTT MUST support the topicname settings.
 * All other settings SHOULD be supported.
 */
export interface MQTTSettings {
  /**
   * The name of the MQTT topic to publish to.
   */
  topicname: string;
  /**
   * MQTT quality of service (QoS) level: 0 (at most once), 1 (at least once), or 2 (exactly once).
   * This defaults to 1 if not set.
   *
   * @default 1
   */
  qos?: number;
  /**
   * MQTT retain flag: true/false. This defaults to false if not set.
   *
   * @default false
   */
  retain?: boolean;
  /**
   * MQTT expiry interval, in seconds. This value has no default value and the message will not expire
   * if the setting is absent. This setting only applies to MQTT 5.0.
   */
  expiry?: number;
  /**
   * A set of key/value pairs that are copied into the MQTT PUBLISH packet's user property section.
   * This setting only applies to MQTT 5.0.
   */
  userproperties?: { [key: string]: string };
}

/**
 * For AMQP, the address property MUST be supported by all implementations and other settings
 * properties SHOULD be supported by all implementations.
 */
export interface AMQPSettings {
  /**
   * The link target node in the AMQP container identified by the sink URI, if not expressed in the
   * sink URI's path portion.
   */
  address?: string;
  /**
   * Name to use for the AMQP link. If not set, a random link name is used.
   */
  linkname?: string;
  /**
   * Allows to control the sender's settlement mode, which determines whether transfers are performed
   * "settled" (without acknowledgement) or "unsettled" (with acknowledgement).
   *
   * @default "unsettled"
   */
  sendersettlementmode?: "settled" | "unsettled";
  /**
   * A set of key/value pairs that are copied into link properties for the send link.
   */
  linkproperties?: { [key: string]: string };
}

/**
 * All implementations that support Apache Kafka MUST support the topicname settings.
 * All other settings SHOULD be supported.
 */
export interface KafkaSettings {
  /**
   * The name of the Kafka topic to publish to.
   */
  topicname?: string;
  /**
   * A partition key extractor expression per the CloudEvents Kafka transport binding specification.
   */
  partitionkeyextractor?: string;
  /**
   * Clientid
   */
  clientid?: string;
  /**
   * Acks
   */
  acks?: string;
}

/**
 * Nats settings interface
 */
export interface NATSSettings {
  /**
   * The name of the NATS subject to publish to.
   */
  subject: string;
}

/**
 * A subscription manager manages a collection of subscriptions. The upper limit on how many
 * subscriptions are supported is implementation specific.
 *
 * To help explain the subscription resource, the following non-normative pseudo json shows its
 * basic structure:
 *
 */
export default interface Subscription {
  /**
   * Unique identifier
   */
  id: string;
  /**
   * Indicates the source to which the subscription is related. When present on a subscribe request,
   * all events generated due to this subscription MUST have a CloudEvents source property that
   * matches this value. If this property is not present on a subscribe request then there are no
   * constraints placed on the CloudEvents source property for the events generated.
   *
   * If present, MUST be a non-empty URI
   */
  source?: string;
  /**
   * Indicates which types of events the subscriber is interested in receiving. When present on a
   * subscribe request, all events generated due to this subscription MUST have a CloudEvents type
   * property that matches one of these values.
   *
   * If present, any value present MUST a non-empty string
   *
   * @example com.github.pull_request.opened
   * @example com.example.object.deleted
   */
  types?: string[];
  /**
   * A set of key/value pairs that modify the configuration of of the subscription related to the
   * event generation process. While this specification places no constraints on the data type of
   * the map values. When there is a Discovery Enpoint Service definition defined for the subscription
   * manager, then the key MUST be one of the subscriptionconfig keys specified in the Discovery
   * Endpoint Service definition. The value MUST conform to the data type specified by the value in
   * the subscriptionconfig entry for the key
   *
   * If present, any "key" used in the map MUST be a non-empty string
   */
  config?: { [key: string]: string };
  /**
   * Identifier of a delivery protocol. Because of WebSocket tunneling options for AMQP, MQTT and
   * other protocols, the URI scheme is not sufficient to identify the protocol. The protocols with
   * existing CloudEvents bindings are identified as AMQP, MQTT3, MQTT5, HTTP, KAFKA, and NATS.
   * An implementation MAY add support for further protocols.
   *
   * Value comparisons are case sensitive.
   */
  protocol: "HTTP" | "MQTT" | "WEBDA";
  /**
   * A set of settings specific to the selected delivery protocol provider. Options for these
   * settings are listed in the following subsection. An subscription manager MAY offer more options.
   * See the Protocol Settings section for future details.
   */
  protocolsettings?: HttpSettings | MQTTSettings | AMQPSettings | KafkaSettings | NATSSettings;
  /**
   * The address to which events MUST be sent. The format of the address MUST be valid for the
   * protocol specified in the protocol property, or one of the protocol's own transport bindings
   * (e.g. AMQP over WebSockets).
   *
   * @required
   */
  sink: string;
  /**
   * An array of filter expressions that evaluates to true or false. If any filter expression in the
   * array evaluates to false, the event MUST NOT be sent to the sink. If all the filter expressions
   * in the array evaluates to true, the event MUST be attempted to be delivered. Absence of a filter
   * or empty array implies a value of true.
   *
   * Each filter dialect MUST have a name that is unique within the scope of the subscription manager.
   * Each dialect will define the semantics and syntax of the filter expression language. See the
   * Filters section for more information.
   *
   * If a subscription manager does not support filters, or the filter dialect specified in a
   * subscription request, then it MUST generate an error and reject the subscription create or
   * update request.
   */
  filters: Filter[];
}

/**
 * A definition once built: its filter, or why it is refused
 */
type CompiledFilters = { filter?: FilterImplementation<Filter>; error?: unknown };

/**
 * Characters of the definitions kept in {@link compiledFilters} at most
 */
const MAX_COMPILED_SIZE = 262144;
/**
 * The filters built last, by definition, the oldest used first
 *
 * An application can load its subscriptions from the store for each event: they are not built again. They are kept
 * outside of the objects, so they are neither stored nor serialized with them.
 */
const compiledFilters = new Map<string, CompiledFilters>();
/**
 * Characters of the definitions in {@link compiledFilters}
 */
let compiledSize = 0;

/**
 * Get the implementation of the filters of a subscription
 * @param filters - the filters
 * @returns the implementation
 * @throws Error when the definition is refused
 */
function compile(filters: Filter[]): FilterImplementation<Filter> {
  const definition = serializeFilters(filters);
  let compiled = compiledFilters.get(definition);
  if (compiled) {
    compiledFilters.delete(definition);
  } else {
    compiled = {};
    try {
      // From the text: the filters keep their definition, and the subscription can change its own
      compiled.filter = FiltersHelper.get({ all: JSON.parse(definition) });
    } catch (error) {
      compiled.error = error;
    }
    compiledSize += definition.length;
  }
  compiledFilters.set(definition, compiled);
  for (const oldest of compiledFilters.keys()) {
    if (compiledSize <= MAX_COMPILED_SIZE) break;
    compiledFilters.delete(oldest);
    compiledSize -= oldest.length;
  }
  if (!compiled.filter) {
    throw compiled.error;
  }
  return compiled.filter;
}

/**
 * The last evaluation asked by `emit()`
 */
let evaluation: Promise<unknown> = Promise.resolve();

/**
 * Evaluate the filters of a subscription in its own turn of the event loop
 *
 * One evaluation is bounded, the number of subscriptions an event is emitted to is not: whether the application emits
 * to them one by one or all at once, the other work of the process runs between two of them.
 * @param match - the evaluation
 * @returns its result
 */
function inTurn(match: () => boolean): Promise<boolean> {
  const result = evaluation.then(() => nextTurn()).then(match);
  evaluation = result.catch(() => {});
  return result;
}

/**
 * Subscription Mixin to add default behavior to a subscription
 *
 * Each subscription matches with its own `filters` and delivers to its own `sink`, with its own
 * `protocolsettings`. The sink is an address chosen by the subscriber: it is reached under the
 * {@link OutboundPolicy} of `getSinkPolicy()`, `https` and public addresses only by default.
 *
 * @param clazz - the base class to extend
 * @returns the extended class with subscription behavior
 */
export function SubscriptionMixIn(clazz: any) {
  return class extends clazz implements Subscription {
    /**
     * Unique identifier
     */
    id: string;
    /**
     * Source
     */
    source?: string;
    /**
     * Types
     */
    types?: string[];
    /**
     * Configuration
     */
    config?: { [key: string]: string };
    /**
     * Protocol
     */
    protocol: "HTTP" | "MQTT" | "WEBDA" = "HTTP";
    /**
     * Protocolsettings
     */
    protocolsettings?: HttpSettings | MQTTSettings | AMQPSettings | KafkaSettings | NATSSettings;
    /**
     * Sink
     */
    sink: string = "";
    /**
     * Filters
     */
    filters: Filter[] = [];

    /** Create a new SubscriptionParameters. */
    constructor() {
      super();
      this.id ??= randomUUID();
    }

    /**
     * Verify that an event match its filters
     *
     * The work is bounded, see `FilterBudget`: over it the event does not match. Prefer `emit()` for many
     * subscriptions: it leaves the event loop between two of them, a loop on `match()` does not.
     * @param event - the cloud event to check
     * @returns true if the event matches all filters
     */
    match(event: CloudEvent<unknown>): boolean {
      // Need to filter first on types
      if (this.types && !this.types.includes(event.type)) {
        return false;
      }
      return compile(this.filters ?? []).match(event);
    }

    /**
     * What the sink of the subscription is allowed to be
     *
     * The sink is typed by the subscriber and requested by the server: by default it must be an
     * `https` URL of a public address. Override it to accept more, for sinks inside a private
     * network: `{ protocols: ["http:", "https:"], allowedNetworks: ["10.0.0.0/8"] }`, or less, with
     * `allowedHosts`.
     *
     * Give a constant, and call `checkOutboundPolicy()` of `@webda/utils` on it in the `init()` of the service that
     * delivers the events: a mistake in it then stops the application instead of every delivery.
     *
     * @returns the policy
     */
    getSinkPolicy(): OutboundPolicy {
      return {};
    }

    /**
     * Check the sink against the policy, as far as it can be without resolving its name
     *
     * Call it when the subscription is created or updated to refuse it early; the address the name
     * resolves to is checked on every delivery.
     *
     * An error with the code `POLICY_INVALID` is a mistake of `getSinkPolicy()`, and names the network that is wrong:
     * do not show it to the subscriber.
     *
     * @throws OutboundError when the protocol is not supported or the policy refuses the sink
     */
    checkSink(): void {
      if (this.protocol !== "HTTP") {
        throw new WebdaError.CodeError("CLOUDEVENTS_ERROR", "Unsupported protocol");
      }
      checkOutboundUrl(this.sink, this.getSinkPolicy());
    }

    /**
     * Whether the subscription may receive an event, on top of its filters
     *
     * The filters are written by the subscriber: they say what the subscriber wants, not what it is
     * allowed to see. Override it to ask the permission of the owner of the subscription on what the
     * event is about; an event refused here is not delivered.
     *
     * @param _event - the event about to be delivered
     * @returns true to deliver the event
     */
    async canReceive(_event: CloudEvent<unknown>): Promise<boolean> {
      return true;
    }

    /**
     * Create the emitter for the subscription
     * @returns the emitter function for the configured protocol
     */
    createEmitter(): EmitterFunction {
      this.checkSink();
      const sink = this.sink;
      const policy = this.getSinkPolicy();
      const settings: HttpSettings = { ...(this.protocolsettings as HttpSettings) };
      return emitterFor((message: Message) =>
        outboundRequest(
          sink,
          {
            method: settings.method === "PUT" ? "PUT" : "POST",
            // The headers of the event win over the ones of the subscription
            headers: { ...settings.headers, ...(message.headers as Record<string, string>) },
            body: message.body as string,
            discardBody: true
          },
          policy
        )
      );
    }

    /**
     * Emit a cloudevent
     * @param event - the cloud event to emit
     */
    async emit(event: CloudEvent<unknown>) {
      // Ensure the subscription match the event
      if (!(await inTurn(() => this.match(event))) || !(await this.canReceive(event))) {
        return;
      }
      await this.createEmitter()(event);
    }
  };
}

export { Subscription };
