import {
  Gauge,
  Inject,
  JSONUtils,
  PubSubService,
  Route,
  Service,
  ServiceParameters,
  Store,
  useApplication,
  useCore,
  useCoreEvents,
  useCrypto,
  WebContext
} from "@webda/core";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

/**
 * Message going through our pub/sub
 */
export interface ClusterMessage {
  /**
   * Event name
   */
  event: string;
  /**
   * Event data
   */
  data: any;
  /**
   * Emitter id
   */
  emitterId: string;
  /**
   * Emitter name
   */
  emitter: string;
  /**
   * Time of the event
   */
  time: number;
  /**
   * Type of event
   */
  type: "model" | "service" | "cluster" | "store";
  /**
   * Unique id of a signed message
   */
  id?: string;
}

/**
 * What goes through the pub/sub
 */
export interface SignedClusterMessage {
  /**
   * The {@link ClusterMessage} in JSON: signed, and read, as this text
   */
  payload: string;
  /**
   * HMAC of the CryptoService
   */
  signature: string;
}

/**
 * Start of what is signed: a signature made for something else is not one of a message
 */
const SIGNATURE_PURPOSE = "webda:ClusterService:message:1\n";

/**
 * Messages remembered to refuse them a second time
 */
const MAX_SEEN_MESSAGES = 50000;

/**
 * Id of this process: the processes of one host, or of containers that share a machine id, are different members
 */
const PROCESS_ID = `${process.env.HOSTNAME || hostname()}-${process.pid}-${randomUUID()}`;

/**
 * Milliseconds between two warnings of the same kind about the messages received
 */
const WARNING_INTERVAL = 60000;

/**
 * Get an object by its own name
 * @param objects - models, services or stores by name
 * @param name - a name, that can come from another member
 * @returns the object, undefined for a name inherited from `Object`
 */
function lookup<T>(objects: { [key: string]: T }, name: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(objects, name) ? objects[name] : undefined;
}

const storeEvents = ["Store.PartialUpdated", "Store.Saved", "Store.PatchUpdated", "Store.Updated", "Store.Deleted"];

/**
 * Configuration parameters for ClusterService
 */
export class ClusterServiceParameters extends ServiceParameters {
  /**
   * Name of the pub/sub service the instances exchange their messages on
   * @default "PubSub"
   */
  pubsub: string;
  /**
   * Milliseconds after its last keep alive a member is removed from the members (defaults to twice `keepAlive`)
   * @default 2*${keepAlive}
   */
  ttl: number;
  /**
   * Milliseconds between two keep alive messages of this instance
   * @default 30000
   */
  keepAlive: number;
  /**
   * Warn when a message names a service, a model or an event this instance does not have: once when not set, at
   * each message with `true`, never with `false`
   *
   * Set it to false when applications with different code share the pub/sub
   */
  unsyncCodeAlert?: boolean;
  /**
   * Milliseconds between the time of a message and the clock of the instance that receives it, before or after: a
   * message outside is refused. It covers the difference between the clocks and the delay of the pub/sub
   * @default 30000
   * @minimum 1
   */
  messageWindow: number;
  /**
   * Other members known at most: the next ones are not listed, their events are still handled
   * @default 1000
   * @minimum 1
   */
  maxMembers: number;
  /**
   * Accept the messages without signature, and send messages that the instances that do not sign can read
   *
   * Only for a rolling update from such a version: whoever can publish on the pub/sub is trusted meanwhile
   * @default false
   */
  acceptUnsigned: boolean;

  /**
   * Load parameters with their defaults
   * @param params - raw configuration values
   * @returns this for chaining
   */
  load(params: any = {}): this {
    super.load(params);
    this.ttl ??= this.keepAlive * 2;
    return this;
  }
}

/**
 * Events of the ClusterService
 */
export type ClusterEvents = {
  /**
   * The events of the other members may be lost, after the pub/sub was interrupted: read again what they keep up to date
   */
  "ClusterService.MessagesMissed": {};
};

/**
 * Cluster service
 *
 * It will listen to all events and forward them to the pubsub
 * so all others instances can be notified
 * It will emit the event locally received from the pubsub
 *
 * It will also invalidates cache based on these events
 *
 * @WebdaModda
 */
export class ClusterService<T extends ClusterServiceParameters = ClusterServiceParameters> extends Service<
  T,
  ClusterEvents
> {
  /**
   * Pub sub
   */
  @Inject("params:pubsub", "PubSub")
  pubSub: PubSubService<SignedClusterMessage | ClusterMessage>;

  /**
   * If code is out of sync and warning has been displayed
   */
  hasCodeSyncAlert: boolean = false;

  /**
   * Cluster member, without prototype: the keys come from the other members
   */
  members: {
    [key: string]: {
      lastSeen: number;
      /**
       * Any data you want to store on the member
       */
      [key: string]: any;
    };
  } = Object.create(null);
  /**
   * Emitter id, unique per process
   */
  emitterId: string;

  /**
   * Models defined in the app
   */
  models: {
    /**
     * A model forwards the events of its static `getClientEvents()`, none without this method
     */
    [key: string]: any;
  };
  /**
   * Services defined in the app
   */
  services: { [key: string]: any };

  /**
   * Stores defined in the app
   */
  stores: { [key: string]: Store };

  /**
   * Metrics
   */
  metrics: {
    members: Gauge;
    pubsub_connected: Gauge;
  };
  /**
   * If service is ready
   *
   * Sent the welcome message
   */
  _ready: boolean = false;
  /**
   * Timer of the keep alive
   */
  protected keepAliveTimer?: ReturnType<typeof setInterval>;
  /**
   * Listener of the interruptions of the pub/sub
   */
  protected onMissed = async (): Promise<void> => {
    this.log("WARN", "The pub/sub was interrupted: the events of the other instances may be lost");
    // The subscribers first: the keep alive waits for the pub/sub
    await Promise.all([
      this.emit("ClusterService.MessagesMissed", {}),
      ...Object.entries(this.services).map(async ([name, service]) => {
        try {
          await service?.clusterEventsMissed();
        } catch (err) {
          this.log("ERROR", `${name} could not read again what the lost events keep up to date`, err);
        }
      }),
      this.updateCluster()
    ]);
  };
  /**
   * Subscription to the pub/sub
   */
  protected consumer?: ReturnType<PubSubService["consume"]>;
  /**
   * Node data to send to other nodes
   */
  nodeData: any = {};
  /**
   * Time of the messages received inside the window, by id
   */
  protected seen: Map<string, number> = new Map();
  /**
   * The messages until this time are refused: some of them are not remembered anymore
   */
  protected seenUntil: number = 0;
  /**
   * When a warning about a message was last logged
   */
  protected warnings: Map<string, number> = new Map();

  /**
   * Get the current time
   * @returns the milliseconds since the epoch
   */
  protected now(): number {
    return Date.now();
  }

  /**
   * Return cluster members including this node
   * @returns map of member IDs to their metadata and lastSeen timestamps
   */
  getMembers() {
    return { ...this.members, [this.emitterId]: { lastSeen: this.now(), ...this.nodeData } };
  }

  /**
   * Add a prometheus gauge for members in the cluster
   */
  initMetrics() {
    super.initMetrics();
    this.metrics.members = this.getMetric(Gauge, { name: "members", help: "Number of members in the cluster" });
    this.metrics.members.inc();
    this.metrics.pubsub_connected = this.getMetric(Gauge, {
      name: "pubsub_connected",
      help: "1 when the messages of the other members are received, 0 during an interruption",
      collect: () => this.metrics.pubsub_connected.set(this.pubSub?.isConnected() ? 1 : 0)
    });
  }

  /**
   * Subscribe to model, service, and store events for cross-instance replication
   * @returns this instance for chaining
   */
  async init() {
    await super.init();
    this.parameters.with(({ acceptUnsigned }) => {
      if (acceptUnsigned) {
        this.log(
          "WARN",
          "acceptUnsigned: whoever can publish on the pub/sub is trusted. Remove it once every instance signs its messages"
        );
      }
    });

    this.models = useApplication().getModels();
    for (const i in this.models) {
      // Only the models that ask for it: an event emitted again runs the listeners of every instance
      for (const event of this.sharedEvents("model", this.models[i])) {
        this.models[i].getRepository().on(<any>event, (data: unknown) => {
          this.broadcast({ event, data, type: "model", emitter: i });
        });
      }
    }
    this.services = useCore().getServices();
    for (const i in this.services) {
      for (const event of this.sharedEvents("service", this.services[i])) {
        this.services[i].on(<any>event, (data: any) => {
          this.broadcast({ event, data, type: "service", emitter: i });
        });
      }
    }
    // Store could have been treated like a normal service with emitter/listener
    // Kept the specific because stores are probably quite chatty
    this.stores = Object.fromEntries(Object.entries(useCore().getServices()).filter(([, s]) => s instanceof Store)) as {
      [key: string]: Store;
    };
    for (const i in this.stores) {
      for (const event of storeEvents) {
        this.stores[i].on(<any>event, (data: any) => {
          this.broadcast({ event, data, type: "store", emitter: i });
        });
      }
    }
    // Once all services are initialized start using the pub/sub
    useCoreEvents("Webda.Init.Services", async () => {
      this.subscribe();
      await this.updateCluster();
      this.parameters.with(({ keepAlive }) => {
        const timer = setInterval(() => {
          this.updateCluster();
        }, keepAlive);
        this.keepAliveTimer = timer;
        return () => clearInterval(timer);
      });
      this._ready = true;
    });
    return this;
  }

  /**
   * The events shared with the other members: what is sent to them, and accepted from them
   * @param type - the type of the emitter
   * @param emitter - the model, the service or the store
   * @returns the names of the events
   */
  protected sharedEvents(type: "model" | "service" | "store", emitter: any): string[] {
    if (type === "store") {
      return storeEvents;
    }
    if (type === "model") {
      return emitter?.getClientEvents?.() ?? [];
    }
    const events = new Set<string>([...(emitter?.getClientEvents?.() ?? []), ...(emitter?.getClusterEvents?.() ?? [])]);
    // Those of a store are sent once, as events of a store
    return [...events].filter(event => !storeEvents.includes(event));
  }

  /**
   * Receive the messages of the other members
   */
  protected subscribe(): void {
    this.consumer = this.pubSub.consume(this.handleMessage.bind(this));
    this.pubSub.on("PubSub.MessagesMissed", this.onMissed);
    this.consumer.catch(err => {
      if (err !== "Cancelled") this.log("ERROR", "Cannot receive the messages of the cluster", err);
    });
  }

  /**
   * Leave the pub/sub and stop the keep alive
   */
  async stop(): Promise<void> {
    this._ready = false;
    clearInterval(this.keepAliveTimer);
    this.pubSub?.off("PubSub.MessagesMissed", this.onMissed);
    await this.consumer?.cancel();
    await super.stop();
  }

  /**
   * Allow to set some data on the member
   * @param data - key-value pairs to attach to this node's member info
   * @param erase - if true, replaces all existing data instead of merging
   */
  setMemberInfo(data: any = {}, erase?: boolean) {
    this.nodeData = erase ? data : { ...this.nodeData, ...data };
  }

  /**
   * Return the keep alive message to be sent
   *
   * Useful to override to add some dynamic data
   * If the data is static you can use setMemberInfo
   * @returns partial cluster message to broadcast as keep-alive
   */
  async getKeepAliveMessage(): Promise<Partial<ClusterMessage>> {
    return {
      event: "ClusterService.MemberKeepAlive",
      data: {
        ...this.nodeData
      },
      type: "cluster"
    };
  }

  /**
   * Send a keep alive on pub/sub and remove any member that we haven't seen in the last 64s -> missed 2 ttl
   */
  async updateCluster(): Promise<void> {
    let time = this.now();
    await this.broadcast(() => this.getKeepAliveMessage(), true);
    // Clean members
    time -= this.parameters.ttl;
    for (const i in this.members) {
      if (this.members[i].lastSeen <= time) {
        this.log("INFO", `Lost cluster member ${i} ${Math.floor((time - this.members[i].lastSeen) / 1000)}s ago`);
        this.metrics.members.dec();
        delete this.members[i];
        this.broadcast({ type: "cluster", event: "ClusterService.MemberRemoved", data: { emitterId: i } }, true);
      }
    }
  }

  /**
   * Health-check endpoint returning 503 until the cluster is ready
   *
   * An interruption of the pub/sub only adds `degraded`, still with a 200: every instance has it at the same time, and
   * each one still serves
   * @param ctx - incoming web context
   */
  @Route(".")
  readyEndpoint(ctx: WebContext) {
    if (!this._ready) {
      ctx.writeHead(503);
      return;
    }
    ctx.write(this.isDegraded() ? { ready: true, degraded: true } : { ready: true });
  }

  /**
   * @override
   * @returns whether the events of the other members are not received
   */
  isDegraded(): boolean {
    return this._ready && !this.pubSub.isConnected();
  }

  /**
   * Whether this cluster node has completed initialization and sent its welcome
   * @returns true if the service has joined the cluster
   */
  ready(): boolean {
    // Could have some state sync
    return this._ready;
  }

  /**
   * Send a message to the other members: a failure is logged, the instance goes on without them
   *
   * Never rejects: it can be called without waiting for the pub/sub.
   * @param message - the message, or what builds it
   * @param force - send even if no other members are known
   */
  protected async broadcast(
    message: Partial<ClusterMessage> | (() => Promise<Partial<ClusterMessage>>),
    force?: boolean
  ): Promise<void> {
    try {
      await this.sendMessage(typeof message === "function" ? await message() : message, force);
    } catch (err) {
      this.log("ERROR", "Cannot send a message to the cluster", err);
    }
  }

  /**
   * Broadcast a message to other cluster members via pub/sub
   * @param message - partial cluster message to send
   * @param force - send even if no other members are known
   */
  async sendMessage(message: Partial<ClusterMessage>, force?: boolean): Promise<void> {
    // If no other member no point to use the pub/sub
    if (!force && Object.keys(this.members).length === 0) {
      return;
    }
    message.data ??= {};
    // Skip if it's a forwarded event: a cluster message has the id of the member it is about
    if (message.type !== "cluster" && message.data.emitterId) {
      this.log("DEBUG", "Skip emitted message");
      return;
    }
    const sent = <ClusterMessage>{ ...message, emitterId: this.emitterId, time: this.now(), id: randomUUID() };
    // Like the pub/sub services do: an event can hold circular references
    const payload = JSONUtils.stringify(sent, undefined, 0);
    const signature = await useCrypto().hmac(SIGNATURE_PURPOSE + payload);
    // An instance that does not know the signatures reads the message itself
    await this.pubSub.sendMessage({
      ...(this.parameters.acceptUnsigned ? JSON.parse(payload) : {}),
      payload,
      signature
    });
  }

  /**
   * Populate node metadata from package.json and CLUSTER_* environment variables
   * @returns this instance for chaining
   */
  resolve(): this {
    super.resolve();
    this.emitterId = PROCESS_ID;
    this.log("DEBUG", `Cluster emitterId ${this.emitterId}`);
    const packageInfo = useApplication().getPackageDescription();
    // By default we will send the package name and version and any CLUSTER_* variables
    this.nodeData = {
      version: packageInfo.version,
      packageName: packageInfo.name,
      id: this.emitterId,
      name: process.env.HOSTNAME || process.env.HOST || "unknown",
      ...Object.keys(process.env)
        .filter(key => key.startsWith("CLUSTER_"))
        .reduce(
          (acc, key) => {
            acc[key.substring(8)] = process.env[key];
            return acc;
          },
          {} as Record<string, string | undefined>
        )
    };
    return this;
  }

  /**
   * Report an emitter or an event that this instance does not have
   * @param reason - what is missing
   */
  protected alertUnsyncCode(reason: string): void {
    if (this.parameters.unsyncCodeAlert ?? !this.hasCodeSyncAlert) {
      this.hasCodeSyncAlert = true;
      this.log("WARN", `${reason} - code is probably out of sync`);
    }
  }

  /**
   * Log a warning about what was received, once in a while: anyone who can publish can send many messages
   * @param warning - the warning, one of a few
   * @param args - what to log with it
   */
  protected warnOnce(warning: string, ...args: unknown[]): void {
    const now = this.now();
    if (now - (this.warnings.get(warning) ?? -Infinity) >= WARNING_INTERVAL) {
      this.warnings.set(warning, now);
      this.log("WARN", warning, ...args);
    }
  }

  /**
   * Report a refused message
   * @param reason - why it is refused
   * @param args - what to log with it
   * @returns undefined
   */
  protected refuse(reason: string, ...args: unknown[]): undefined {
    this.warnOnce(`Ignore a message ${reason}`, ...args);
    return undefined;
  }

  /**
   * Check the signature of what the pub/sub gives, before anything else of it is read
   *
   * The key can be any one the CryptoService still accepts: the members do not rotate at the same time.
   * @param received - what was received
   * @returns the message, undefined when it is refused
   */
  protected async openMessage(received: SignedClusterMessage | ClusterMessage): Promise<ClusterMessage | undefined> {
    const { payload, signature } = (received ?? {}) as SignedClusterMessage;
    if (payload === undefined && signature === undefined) {
      return this.parameters.acceptUnsigned
        ? // Its id proves nothing: it must not take the place of a signed one
          { ...(received as ClusterMessage), id: undefined }
        : this.refuse("without signature");
    }
    if (typeof payload !== "string" || typeof signature !== "string") {
      return this.refuse("with a wrong signature");
    }
    try {
      if (!(await useCrypto().hmacVerify(SIGNATURE_PURPOSE + payload, signature))) {
        return this.refuse("with a wrong signature");
      }
    } catch (err) {
      return this.refuse("whose signature cannot be checked", err);
    }
    return JSON.parse(payload);
  }

  /**
   * Check that a message is recent and received for the first time, and remember it
   *
   * When too many are remembered, the oldest is forgotten and every message until its time is refused: a message is
   * never accepted twice.
   * @param message - a message
   * @returns whether it is accepted
   */
  protected isNew(message: ClusterMessage): boolean {
    const { id, time } = message;
    const now = this.now();
    const oldest = now - this.parameters.messageWindow;
    if (!(time >= oldest && time <= now + this.parameters.messageWindow)) {
      // Without signature, the name of the instance proves nothing
      const sender =
        id === undefined ? [] : [`sent by ${message.emitterId}, ${time - now} ms from the clock of this one`];
      this.refuse("too old, or from an instance whose clock is wrong", ...sender);
      return false;
    }
    // A message without signature has no id
    if (id === undefined) return true;
    if (this.seen.has(id)) {
      this.refuse("already received");
      return false;
    }
    if (time <= this.seenUntil) {
      this.refuse(`that may be already received: more than ${MAX_SEEN_MESSAGES} messages came in a short time`);
      return false;
    }
    for (const [other, otherTime] of this.seen) {
      if (otherTime >= oldest) {
        if (this.seen.size < MAX_SEEN_MESSAGES) break;
        this.seenUntil = Math.max(this.seenUntil, otherTime);
      }
      this.seen.delete(other);
    }
    this.seen.set(id, time);
    return true;
  }

  /**
   * Dispatch a message received from the pub/sub to the appropriate local emitter
   * @param received - what was received: only a signed and recent message is handled, once
   */
  protected async handleMessage(received: SignedClusterMessage | ClusterMessage) {
    const message = await this.openMessage(received);
    if (!message) return;
    try {
      await this.dispatch(message);
    } catch (err) {
      // The pub/sub can deliver it again
      this.seen.delete(message.id!);
      throw err;
    }
  }

  /**
   * Handle a message whose signature is checked
   * @param message - incoming cluster message with type, emitter, and event data
   */
  protected async dispatch(message: ClusterMessage) {
    if (typeof message?.emitterId !== "string" || !message.emitterId) {
      this.log("WARN", "Ignore a message without emitter");
      return;
    }
    // Skip if we are the emitter
    if (message.emitterId === this.emitterId) {
      this.log("TRACE", "Skipping message: same emitter");
      return;
    }
    if (!this.isNew(message)) return;
    if (this.members[message.emitterId]) {
      // Update lastSeen
      this.members[message.emitterId].lastSeen = this.now();
    } else if (Object.keys(this.members).length >= this.parameters.maxMembers) {
      // Its events are still handled
      this.warnOnce("maxMembers is reached: a new member of the cluster is not added");
    } else {
      this.log("INFO", `Add cluster member ${message.emitterId}`);
      this.metrics.members.inc();
      this.members[message.emitterId] = { lastSeen: this.now() };
      this.broadcast(
        { type: "cluster", event: "ClusterService.MemberAdded", data: { emitterId: message.emitterId } },
        true
      );
    }

    const { type, event, emitter } = message;
    if (type === "cluster") {
      if (event === "ClusterService.MemberRemoved" && message.data?.emitterId === this.emitterId) {
        this.log("WARN", "Received a ClusterService.MemberRemoved for myself - sending a KeepAlive");
        this.updateCluster();
      } else if (event === "ClusterService.MemberKeepAlive" && this.members[message.emitterId]) {
        this.members[message.emitterId] = { ...message.data, lastSeen: this.now() };
      }
      return;
    }
    const emitters = { model: this.models, store: this.stores, service: this.services };
    const candidates = lookup<{ [key: string]: any }>(emitters, type);
    if (!candidates) {
      return;
    }
    const target = lookup(candidates, emitter);
    const label = type[0].toUpperCase() + type.substring(1);
    if (!target) {
      this.alertUnsyncCode(`${label} not found ${emitter}`);
      return;
    }
    if (!this.sharedEvents(type, target).includes(event)) {
      this.alertUnsyncCode(`${label} ${emitter} does not share the event ${event}`);
      return;
    }
    // Store will emit the event but manage the cache first
    await (type === "model" ? target.getRepository() : target).emit(event, {
      ...message.data,
      emitterId: message.emitterId
    });
  }
}
