import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import {
  CoreModel,
  installConfigurationFactories,
  PubSubService,
  Service,
  ServiceParameters,
  useRouter,
  useService
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { ClusterMessage, ClusterService, ClusterServiceParameters } from "./cluster.service.js";

/**
 * Delivers every message to every subscriber, serialized as a real one does
 */
class MemoryPubSub extends PubSubService<ClusterMessage> {
  sent: ClusterMessage[] = [];
  subscribers: Set<(event: ClusterMessage) => Promise<void>> = new Set();
  rejects: ((reason: any) => void)[] = [];
  failure?: Error;
  failed: ClusterMessage[] = [];

  /** @override */
  async sendMessage(event: ClusterMessage): Promise<void> {
    if (this.failure) {
      this.failed.push(event);
      throw this.failure;
    }
    const message = JSON.stringify(event);
    this.sent.push(JSON.parse(message));
    for (const subscriber of this.subscribers) await subscriber(JSON.parse(message));
  }

  /** @override */
  async size(): Promise<number> {
    return 0;
  }

  /** @override */
  consume(callback: (event: ClusterMessage) => Promise<void>): any {
    this.subscribers.add(callback);
    let cancel: any;
    const subscription = new Promise((_, reject) => {
      this.rejects.push(reject);
      cancel = async () => {
        this.subscribers.delete(callback);
        reject("Cancelled");
      };
    });
    return Object.assign(subscription, { cancel });
  }
}

/**
 * A service sharing its events
 */
class Forwarding extends Service {
  /** @override */
  getClientEvents(): string[] {
    return ["shared", "Store.PartialUpdated"];
  }
}

/**
 * Another member of the cluster, in the same process
 */
class OtherMember extends ClusterService {
  /** @override */
  resolve(): this {
    super.resolve();
    this.emitterId = "other";
    return this;
  }
}

/**
 * A model sharing its events
 */
class SharedModel extends CoreModel {
  /** @returns the events sent to the other members */
  static getClientEvents(): string[] {
    return ["Shared"];
  }
}

/**
 * @param check - condition to wait for
 */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), "timed out");
}

/** An application with one or two members on the same pub/sub */
abstract class ClusterTest extends WebdaApplicationTest {
  /** @returns the cluster services */
  abstract members(): any;

  getTestConfiguration(): any {
    return {
      parameters: {},
      services: {
        PubSub: { type: "Test/PubSub" },
        Forwarding: { type: "Test/Forwarding" },
        Models: { type: "Webda/MemoryStore" },
        ...this.members()
      }
    };
  }

  async tweakApp(app: any): Promise<void> {
    await super.tweakApp(app);
    installConfigurationFactories(ClusterService, ClusterServiceParameters);
    installConfigurationFactories(OtherMember, ClusterServiceParameters);
    installConfigurationFactories(MemoryPubSub, ServiceParameters);
    installConfigurationFactories(Forwarding, ServiceParameters);
    app.addModda("Webda/ClusterService", ClusterService);
    app.addModda("Test/OtherMember", OtherMember);
    app.addModda("Test/PubSub", MemoryPubSub);
    app.addModda("Test/Forwarding", Forwarding);
    app.addModel("Test/SharedModel", SharedModel, {
      ...app.getModel("Webda/User").Metadata,
      Identifier: "Test/SharedModel",
      Plural: "SharedModels",
      Subclasses: [],
      Relations: {},
      Schemas: {},
      Actions: {}
    });
    (SharedModel as any).registerSerializer(true, "Test/SharedModel");
  }

  async beforeAll(): Promise<void> {
    process.env.CLUSTER_ZONE = "a";
    try {
      await super.beforeAll();
    } finally {
      delete process.env.CLUSTER_ZONE;
    }
    useRouter().remapRoutes();
  }

  get pubSub(): MemoryPubSub {
    return useService("PubSub" as any) as any;
  }
  get cluster(): any {
    return useService("Cluster" as any);
  }
  get other(): any {
    return useService("Other" as any);
  }

  /**
   * @param message - what a member called "remote" sends
   */
  async receive(message: Partial<ClusterMessage>): Promise<void> {
    await this.cluster.handleMessage({ emitterId: "remote", emitter: "", time: Date.now(), data: {}, ...message });
  }
}

@suite
class ClusterServiceTest extends ClusterTest {
  members() {
    return {
      Cluster: { type: "Webda/ClusterService", keepAlive: 100000, url: "/ready" },
      Other: { type: "Test/OtherMember", keepAlive: 100000 }
    };
  }

  @test
  async membersKnowEachOther() {
    const { emitterId } = this.cluster;
    await this.cluster.updateCluster();
    await this.other.updateCluster();
    assert.deepStrictEqual(Object.keys(this.cluster.getMembers()).sort(), [emitterId, "other"].sort());
    assert.strictEqual(this.other.members[emitterId].ZONE, "a");
    assert.strictEqual(this.other.members[emitterId].id, emitterId);

    this.cluster.setMemberInfo({ plop: true });
    assert.strictEqual(this.cluster.nodeData.ZONE, "a");
    await this.cluster.updateCluster();
    assert.strictEqual(this.other.members[emitterId].plop, true);
    this.cluster.setMemberInfo({ only: true }, true);
    await this.cluster.updateCluster();
    const { lastSeen, ...info } = this.other.members[emitterId];
    assert.deepStrictEqual(info, { only: true });
    assert.ok(lastSeen > 0);
    this.cluster.setMemberInfo();
    assert.deepStrictEqual(this.cluster.nodeData, { only: true });
  }

  @test
  async aLostMemberComesBackWhenItIsAlive() {
    const { emitterId } = this.cluster;
    await this.other.updateCluster();
    await this.cluster.updateCluster();
    const gauge = async () => (await this.cluster.metrics.members.get()).values[0].value;
    const count = await gauge();
    this.cluster.members.lost = { lastSeen: 1 };
    this.pubSub.sent.length = 0;
    await this.cluster.updateCluster();
    assert.strictEqual(this.cluster.members.lost, undefined);
    assert.ok(this.cluster.members.other);
    assert.strictEqual(await gauge(), count - 1);
    assert.deepStrictEqual(
      this.pubSub.sent.filter(m => m.event === "ClusterService.MemberRemoved").map(m => [m.emitterId, m.data]),
      [[emitterId, { emitterId: "lost" }]]
    );

    // A member that is told lost answers
    this.other.members[emitterId].lastSeen = 1;
    this.pubSub.sent.length = 0;
    await this.other.updateCluster();
    await until(() => this.other.members[emitterId] !== undefined);
    assert.ok(
      this.pubSub.sent.some(m => m.emitterId === emitterId && m.event === "ClusterService.MemberKeepAlive"),
      "keep alive sent again"
    );
  }

  @test
  async eventsReachTheOtherMembersOnce() {
    await this.other.updateCluster();
    await this.cluster.updateCluster();
    const received: any[] = [];
    const service: any = useService("Forwarding" as any);
    const store: any = useService("Models" as any);
    const repository: any = (SharedModel as any).getRepository();
    service.on("shared", (data: any) => received.push(["service", data]));
    store.on("Store.Updated", (data: any) => received.push(["store", data]));
    repository.on("Shared", (data: any) => received.push(["model", data]));
    for (const [type, emitter, event] of [
      ["service", service, "shared"],
      ["store", store, "Store.Updated"],
      ["model", repository, "Shared"]
    ] as [string, any, string][]) {
      received.length = 0;
      this.pubSub.sent.length = 0;
      await emitter.emit(event, { id: 1 });
      // Each member forwards what was emitted here, and gives what the other one sent: never forwarded again
      await until(() => received.length === 3);
      assert.deepStrictEqual(
        received.filter(([, data]) => !data.emitterId),
        [[type, { id: 1 }]]
      );
      assert.deepStrictEqual(
        received
          .map(([, data]) => data.emitterId)
          .filter(Boolean)
          .sort(),
        [this.cluster.emitterId, "other"].sort()
      );
      assert.deepStrictEqual(
        this.pubSub.sent.map(m => [m.type, m.event]),
        Array(2).fill([type, event])
      );
    }
    // The events of the stores are not forwarded a second time as those of a service
    this.pubSub.sent.length = 0;
    await service.emit("Store.PartialUpdated", { id: 2 });
    assert.deepStrictEqual(this.pubSub.sent, []);

    // Nobody to tell
    const { members } = this.cluster;
    this.cluster.members = {};
    await this.cluster.sendMessage({ type: "service", event: "shared", data: {} });
    assert.deepStrictEqual(this.pubSub.sent, []);
    await this.cluster.sendMessage({ type: "service", event: "shared" }, true);
    assert.deepStrictEqual(this.pubSub.sent[0].data, {});
    this.cluster.members = members;
  }

  @test
  async aMessageOfAnotherVersionOnlyShowsTheMember() {
    this.pubSub.sent.length = 0;
    await this.receive({ emitterId: "newer", type: "unknown" as any, event: "a" });
    assert.ok(this.cluster.getMembers().newer.lastSeen > 0);
    assert.deepStrictEqual(
      this.pubSub.sent.map(m => m.event),
      ["ClusterService.MemberAdded"]
    );
    delete this.cluster.members.newer;
  }

  @test
  async anUnknownEmitterIsReported() {
    const { log } = this.cluster;
    const warnings: string[] = [];
    this.cluster.log = (level: string, message: string) => level === "WARN" && warnings.push(message);
    try {
      for (const type of ["Model", "Store", "Service"]) {
        const message = { type: type.toLowerCase() as any, emitter: "Unknown", event: "a" };
        const warning = `${type} not found Unknown - code is probably out of sync`;
        for (const [alert, expected] of [
          [undefined, [warning]],
          [true, [warning, warning]],
          [false, []]
        ] as [boolean | undefined, string[]][]) {
          warnings.length = 0;
          this.cluster.hasCodeSyncAlert = false;
          this.cluster.getParameters().unsyncCodeAlert = alert;
          await this.receive(message);
          await this.receive(message);
          assert.deepStrictEqual(warnings, expected, `${type} ${alert}`);
        }
      }
    } finally {
      this.cluster.log = log;
      this.cluster.getParameters().unsyncCodeAlert = undefined;
    }
  }

  /**
   * @param run - what to run with the messages of the service recorded
   * @returns the messages logged, with their level
   */
  async logged(run: () => Promise<any>): Promise<any[][]> {
    const { log } = this.cluster;
    const lines: any[][] = [];
    this.cluster.log = (...args: any[]) => lines.push(args);
    try {
      await run();
    } finally {
      this.cluster.log = log;
    }
    return lines;
  }

  @test
  async aFailureOfThePubSubIsLogged() {
    await this.other.updateCluster();
    await this.cluster.updateCluster();
    const failures = [
      ["ClusterService.MemberKeepAlive", () => this.cluster.updateCluster()],
      ["ClusterService.MemberRemoved", () => this.cluster.updateCluster()],
      ["ClusterService.MemberAdded", () => this.receive({ emitterId: "added", type: "cluster", event: "a" })],
      ["Store.Updated", () => (useService("Models" as any) as any).emit("Store.Updated", {})],
      ["shared", () => (useService("Forwarding" as any) as any).emit("shared", {})],
      ["Shared", () => (SharedModel as any).getRepository().emit("Shared", {})],
      [
        "ClusterService.MemberKeepAlive",
        () =>
          this.receive({
            type: "cluster",
            event: "ClusterService.MemberRemoved",
            data: { emitterId: this.cluster.emitterId }
          })
      ]
    ] as [string, () => Promise<any>][];
    const failure = new Error("Connection lost");
    const unhandled: any[] = [];
    const onUnhandled = (err: any) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    this.pubSub.failure = failure;
    try {
      for (const [event, send] of failures) {
        this.cluster.members.lost = { lastSeen: 1 };
        this.pubSub.failed.length = 0;
        const lines = await this.logged(async () => {
          await send();
          await until(() => this.pubSub.failed.some(m => m.event === event && m.emitterId === this.cluster.emitterId));
          await new Promise(resolve => setTimeout(resolve, 20));
        });
        assert.ok(
          lines.some(([level, , err]) => level === "ERROR" && err === failure),
          event
        );
      }
      // What the message is built from can fail too
      const { getKeepAliveMessage } = this.cluster;
      this.cluster.getKeepAliveMessage = async () => {
        throw failure;
      };
      const lines = await this.logged(() => this.cluster.updateCluster());
      this.cluster.getKeepAliveMessage = getKeepAliveMessage;
      assert.ok(lines.some(([level]) => level === "ERROR"));
    } finally {
      delete this.pubSub.failure;
      process.off("unhandledRejection", onUnhandled);
    }
    assert.deepStrictEqual(unhandled, []);
    // The members are cleaned, and the next messages are sent
    assert.strictEqual(this.cluster.members.lost, undefined);
    this.pubSub.sent.length = 0;
    await this.cluster.updateCluster();
    assert.ok(this.pubSub.sent.length > 0);
    delete this.cluster.members.added;
    delete this.cluster.members.remote;
  }

  @test
  async aFailingListenerIsReportedToThePubSub() {
    const service: any = useService("Forwarding" as any);
    const listener = async () => {
      throw new Error("Listener failed");
    };
    service.on("shared", listener);
    try {
      await assert.rejects(
        () => this.receive({ type: "service", emitter: "Forwarding", event: "shared" }),
        /Listener failed/
      );
    } finally {
      service.removeListener("shared", listener);
      delete this.cluster.members.remote;
    }
  }

  @test
  async onlyTheSharedEventsAreAccepted() {
    const received: any[] = [];
    const service: any = useService("Forwarding" as any);
    const store: any = useService("Models" as any);
    const repository: any = (SharedModel as any).getRepository();
    const events: [any, string, string, string][] = [
      [service, "service", "Forwarding", "private"],
      [service, "service", "Forwarding", "Store.PartialUpdated"],
      [store, "store", "Models", "Store.Other"],
      [repository, "model", "Test/SharedModel", "Deleted"]
    ];
    for (const [emitter, , , event] of events) emitter.on(event, () => received.push(event));
    this.cluster.getParameters().unsyncCodeAlert = true;
    try {
      const lines = await this.logged(async () => {
        for (const [, type, emitter, event] of events) await this.receive({ type: type as any, emitter, event });
        for (const type of ["model", "store", "service"] as any[]) {
          await this.receive({ type, emitter: "constructor", event: "a" });
        }
        await this.receive({ type: "constructor" as any, emitter: "name", event: "a" });
      });
      assert.deepStrictEqual(
        lines.filter(([level]) => level === "WARN").map(([, message]) => message.split(" - ")[0]),
        [
          "Service Forwarding does not share the event private",
          "Service Forwarding does not share the event Store.PartialUpdated",
          "Store Models does not share the event Store.Other",
          "Model Test/SharedModel does not share the event Deleted",
          "Model not found constructor",
          "Store not found constructor",
          "Service not found constructor"
        ]
      );
    } finally {
      this.cluster.getParameters().unsyncCodeAlert = undefined;
      delete this.cluster.members.remote;
    }
    assert.deepStrictEqual(received, []);
  }

  @test
  async aMessageWithoutEmitterIsIgnored() {
    const members = Object.keys(this.cluster.members);
    const lines = await this.logged(async () => {
      for (const message of [null, {}, { emitterId: "" }, { emitterId: 1 }, { emitterId: { id: "a" } }]) {
        await this.cluster.handleMessage(message);
      }
    });
    assert.deepStrictEqual(lines, Array(5).fill(["WARN", "Ignore a message without emitter"]));
    assert.deepStrictEqual(Object.keys(this.cluster.members), members);
    // Any string is a member, whatever its name, and a message can have no data
    for (const emitterId of ["__proto__", "constructor"]) {
      await this.receive({ emitterId, type: "cluster", event: "ClusterService.MemberKeepAlive", data: null });
      await this.receive({ emitterId, type: "cluster", event: "ClusterService.MemberRemoved", data: null });
      assert.ok(Object.hasOwn(this.cluster.getMembers(), emitterId), emitterId);
      delete this.cluster.members[emitterId];
    }
    assert.strictEqual(({} as any).lastSeen, undefined);
    assert.strictEqual((Object as any).lastSeen, undefined);
  }

  @test
  async theEndpointTellsWhenItIsReady() {
    const context: any = await this.newContext();
    assert.deepStrictEqual(await this.http({ url: "/ready", context }), { ready: true });
    assert.strictEqual(this.cluster.ready(), true);
    this.cluster._ready = false;
    await this.http({ url: "/ready", context });
    assert.strictEqual(context.statusCode, 503);
    this.cluster._ready = true;
  }

  @test
  parameters() {
    const params = new ClusterServiceParameters().load();
    assert.deepStrictEqual([params.keepAlive, params.ttl, params.pubsub], [30000, 60000, "PubSub"]);
    assert.strictEqual(new ClusterServiceParameters().load({ keepAlive: 10 }).ttl, 20);
  }
}

@suite
class ClusterServiceStopTest extends ClusterTest {
  members() {
    return { Cluster: { type: "Webda/ClusterService", keepAlive: 10 } };
  }

  @test
  async nothingRunsAfterStop() {
    const keepAlives = () => this.pubSub.sent.filter(m => m.event === "ClusterService.MemberKeepAlive").length;
    await until(() => keepAlives() > 3);
    await this.cluster.stop();
    assert.strictEqual(this.pubSub.subscribers.size, 0);
    assert.strictEqual(this.cluster.ready(), false);
    const count = keepAlives();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.strictEqual(keepAlives(), count);
  }

  @test
  async aServiceThatDidNotStartIsSkipped() {
    const core: any = this.webda;
    const { getServices } = core;
    core.getServices = () => ({ Missing: undefined });
    const service = new ClusterService("Second", new ClusterServiceParameters().load());
    try {
      await service.init();
    } finally {
      core.getServices = getServices;
    }
    assert.deepStrictEqual([service.services, service.stores], [{ Missing: undefined }, {}]);
    assert.strictEqual(service.ready(), false);
  }

  @test
  async aBrokenSubscriptionIsLogged() {
    const errors: any[] = [];
    const service: any = new ClusterService("Failing", new ClusterServiceParameters().load({ keepAlive: 10 }));
    assert.strictEqual(await service.stop(), undefined, "stopped before it started");
    const { log } = this.cluster;
    this.cluster.log = (...args: any[]) => errors.push(args);
    this.cluster.subscribe();
    this.pubSub.rejects.at(-1)!(new Error("Connection lost"));
    await until(() => errors.some(([level]) => level === "ERROR"));
    this.cluster.log = log;
    await this.cluster.stop();
  }
}

export { ClusterServiceStopTest, ClusterServiceTest };
