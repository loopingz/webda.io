import {
  Gauge,
  getMachineId,
  Inject,
  PubSubService,
  Route,
  Service,
  ServiceParameters,
  Store,
  useApplication,
  useCore,
  useCoreEvents,
  WebContext
} from "@webda/core";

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
}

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
   * Pubsub
   * @default "PubSub"
   */
  pubsub: string;
  /**
   * TTL
   * @default 2*${keepAlive}
   */
  ttl: number;
  /**
   * Keep alive
   * @default 30000
   */
  keepAlive: number;
  /**
   * Display code alert when code is out of sync
   *
   * Can be disabled by setting it to false - in case different code is subscribing to
   * the same pubsub
   *
   * If undefined it will display the alert only once
   *
   * true will force it to display every time
   * @param params
   */
  unsyncCodeAlert?: boolean;

  /**
   * Load parameters with their defaults
   * @param params - raw configuration values
   * @returns this for chaining
   */
  load(params: any = {}): this {
    super.load(params);
    this.keepAlive ??= 30000;
    this.ttl ??= this.keepAlive * 2;
    this.pubsub ??= "PubSub";
    return this;
  }
}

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
export class ClusterService<T extends ClusterServiceParameters = ClusterServiceParameters> extends Service<T> {
  /**
   * Pub sub
   */
  @Inject("params:pubsub", "PubSub")
  pubSub: PubSubService<ClusterMessage>;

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
   * Emitter id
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
   * Subscription to the pub/sub
   */
  protected consumer?: ReturnType<PubSubService["consume"]>;
  /**
   * Node data to send to other nodes
   */
  nodeData: any = {};

  /**
   * Return cluster members including this node
   * @returns map of member IDs to their metadata and lastSeen timestamps
   */
  getMembers() {
    return { ...this.members, [this.emitterId]: { lastSeen: Date.now(), ...this.nodeData } };
  }

  /**
   * Add a prometheus gauge for members in the cluster
   */
  initMetrics() {
    super.initMetrics();
    this.metrics.members = this.getMetric(Gauge, { name: "members", help: "Number of members in the cluster" });
    this.metrics.members.inc();
  }

  /**
   * Subscribe to model, service, and store events for cross-instance replication
   * @returns this instance for chaining
   */
  async init() {
    await super.init();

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
      this.keepAliveTimer = setInterval(() => {
        this.updateCluster();
      }, this.parameters.keepAlive);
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
    // Those of a store are sent once, as events of a store
    return (emitter?.getClientEvents?.() ?? []).filter(
      (event: string) => type === "model" || !storeEvents.includes(event)
    );
  }

  /**
   * Receive the messages of the other members
   */
  protected subscribe(): void {
    this.consumer = this.pubSub.consume(this.handleMessage.bind(this));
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
    let time = Date.now();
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
   * @param ctx - incoming web context
   */
  @Route(".")
  readyEndpoint(ctx: WebContext) {
    if (!this._ready) {
      ctx.writeHead(503);
      return;
    }
    ctx.write({ ready: true });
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
    await this.pubSub.sendMessage(<ClusterMessage>{ ...message, emitterId: this.emitterId, time: Date.now() });
  }

  /**
   * Populate node metadata from package.json and CLUSTER_* environment variables
   * @returns this instance for chaining
   */
  resolve(): this {
    super.resolve();
    this.emitterId = getMachineId();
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
   * Dispatch a message received from the pub/sub to the appropriate local emitter
   *
   * Who can publish on the channel is trusted: only the shape of the message is checked, and that its event is one the
   * members share.
   * @param message - incoming cluster message with type, emitter, and event data
   */
  protected async handleMessage(message: ClusterMessage) {
    if (typeof message?.emitterId !== "string" || !message.emitterId) {
      this.log("WARN", "Ignore a message without emitter");
      return;
    }
    // Skip if we are the emitter
    if (message.emitterId === this.emitterId) {
      this.log("TRACE", "Skipping message: same emitter");
      return;
    }
    // If member is unknown
    if (!this.members[message.emitterId]) {
      this.log("INFO", `Add cluster member ${message.emitterId}`);
      this.metrics.members.inc();
      this.members[message.emitterId] = { lastSeen: Date.now() };
      this.broadcast(
        { type: "cluster", event: "ClusterService.MemberAdded", data: { emitterId: message.emitterId } },
        true
      );
    } else {
      // Update lastSeen
      this.members[message.emitterId].lastSeen = Date.now();
    }

    const { type, event, emitter } = message;
    // Skip if we are too old ?

    if (type === "cluster") {
      if (event === "ClusterService.MemberRemoved" && message.data?.emitterId === this.emitterId) {
        this.log("WARN", "Received a ClusterService.MemberRemoved for myself - sending a KeepAlive");
        this.updateCluster();
      } else if (event === "ClusterService.MemberKeepAlive") {
        this.members[message.emitterId] = { ...message.data, lastSeen: Date.now() };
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
