import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { randomUUID } from "node:crypto";
import {
  CoreModel,
  getMachineId,
  installConfigurationFactories,
  PubSubService,
  Service,
  ServiceParameters,
  useCrypto,
  useRouter,
  useService
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import { ClusterMessage, ClusterService, ClusterServiceParameters } from "./cluster.service.js";

/**
 * Delivers every message to every subscriber, serialized as a real one does
 */
class MemoryPubSub extends PubSubService<ClusterMessage> {
  /** What was sent, once read */
  sent: ClusterMessage[] = [];
  /** What was sent */
  raw: any[] = [];
  subscribers: Set<(event: ClusterMessage) => Promise<void>> = new Set();
  rejects: ((reason: any) => void)[] = [];
  failure?: Error;
  failed: ClusterMessage[] = [];

  /** @override */
  async sendMessage(event: any): Promise<void> {
    if (this.failure) {
      this.failed.push(JSON.parse(event.payload));
      throw this.failure;
    }
    const message = JSON.stringify(event);
    this.raw.push(JSON.parse(message));
    this.sent.push(JSON.parse(event.payload));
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

  /** @override */
  getClusterEvents(): string[] {
    return ["instances"];
  }

  /** Times it was told that events are lost */
  missed: number = 0;

  /** @override */
  async clusterEventsMissed(): Promise<void> {
    this.missed++;
    throw new Error("Cannot read again");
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
   * @returns the complete message
   */
  complete(message: Partial<ClusterMessage>): ClusterMessage {
    return {
      emitterId: "remote",
      emitter: "",
      time: this.cluster.now(),
      id: randomUUID(),
      data: {},
      ...message
    } as ClusterMessage;
  }

  /**
   * @param message - what a member called "remote" sends
   * @param key - the key to sign with, the current one by default
   * @returns the signed message
   */
  async sign(message: any, key?: string): Promise<{ payload: string; signature: string }> {
    const payload = JSON.stringify(message && this.complete(message));
    return { payload, signature: await useCrypto().hmac(`webda:ClusterService:message:1\n${payload}`, key) };
  }

  /**
   * @param message - what a member called "remote" sends, signed
   */
  async receive(message: Partial<ClusterMessage>): Promise<void> {
    await this.cluster.handleMessage(await this.sign(message));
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

  /**
   * Record the updates that reach the listeners of a store
   * @param run - what to run
   * @returns the ids of the updated objects
   */
  async updates(run: () => Promise<any>): Promise<any[]> {
    const received: any[] = [];
    const store: any = useService("Models" as any);
    const listener = (data: any) => received.push(data.id);
    store.on("Store.Updated", listener);
    try {
      await run();
    } finally {
      store.removeListener("Store.Updated", listener);
    }
    return received;
  }
}

/** An update of a store */
const update = (id: any = 1): Partial<ClusterMessage> => ({
  type: "store",
  emitter: "Models",
  event: "Store.Updated",
  data: { id }
});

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
  async theIdIsTheOneOfTheProcess() {
    // Several processes of one host, or containers of one image, share the id of the machine
    assert.notStrictEqual(this.cluster.emitterId, getMachineId());
    assert.match(this.cluster.emitterId, new RegExp(`-${process.pid}-[0-9a-f-]{36}$`));
  }

  @test
  async anInterruptionOfThePubSubIsReported() {
    let missed = 0;
    const listener = async () => {
      missed++;
      throw new Error("Cannot read again");
    };
    this.cluster.on("ClusterService.MessagesMissed", listener);
    const keepAlives = () =>
      this.pubSub.sent.filter(
        m => m.event === "ClusterService.MemberKeepAlive" && m.emitterId === this.cluster.emitterId
      ).length;
    try {
      const before = keepAlives();
      // A failing listener does not break the pub/sub
      await (this.pubSub as any).messagesMissed();
      assert.strictEqual(missed, 1);
      assert.strictEqual(keepAlives(), before + 1);
      // Told by each of the two members of this process
      assert.strictEqual((useService("Forwarding" as any) as any).missed, 2);
    } finally {
      this.cluster.off("ClusterService.MessagesMissed", listener);
    }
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
    await until(() => this.pubSub.sent.some(m => m.event === "ClusterService.MemberRemoved"));
    // Received by the other member, that sees this one again
    await new Promise(resolve => setImmediate(resolve));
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
    await until(() =>
      this.pubSub.sent.some(m => m.emitterId === emitterId && m.event === "ClusterService.MemberKeepAlive")
    );
    assert.ok(this.other.members[emitterId]);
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
    service.on("instances", (data: any) => received.push(["service", data]));
    store.on("Store.Updated", (data: any) => received.push(["store", data]));
    repository.on("Shared", (data: any) => received.push(["model", data]));
    for (const [type, emitter, event] of [
      ["service", service, "shared"],
      ["service", service, "instances"],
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
      for (const emitterId of [null, undefined, "", 1, { id: "a" }] as any[]) await this.receive({ emitterId });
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
    const interrupted: any = await this.newContext();
    this.pubSub.isConnected = () => false;
    const connected = async () => (await this.cluster.metrics.pubsub_connected.get()).values[0].value;
    try {
      // The other instances are in the same case, and this one still serves
      const answer = await this.http({ url: "/ready", context: interrupted });
      assert.deepStrictEqual(answer, { ready: true, degraded: true });
      assert.strictEqual(interrupted.statusCode, 200);
      assert.strictEqual(await connected(), 0);
      // The health check of the HttpServer tells it too
      assert.strictEqual(this.cluster.isDegraded(), true);
    } finally {
      delete (this.pubSub as any).isConnected;
    }
    assert.strictEqual(await connected(), 1);
  }

  @test
  async anInterruptionIsReportedBeforeAnyPublication() {
    let missed = 0;
    const listener = () => void missed++;
    this.cluster.on("ClusterService.MessagesMissed", listener);
    // Never accepted
    this.pubSub.sendMessage = () => new Promise(() => {});
    try {
      void (this.pubSub as any).messagesMissed();
      assert.strictEqual(missed, 1);
    } finally {
      delete (this.pubSub as any).sendMessage;
      this.cluster.off("ClusterService.MessagesMissed", listener);
    }
  }

  @test
  parameters() {
    const params = new ClusterServiceParameters().load();
    assert.deepStrictEqual([params.keepAlive, params.ttl, params.pubsub], [30000, 60000, "PubSub"]);
    assert.deepStrictEqual([params.messageWindow, params.maxMembers, params.acceptUnsigned], [30000, 1000, false]);
    assert.strictEqual(new ClusterServiceParameters().load({ keepAlive: 10 }).ttl, 20);
  }
}

@suite
class ClusterSignatureTest extends ClusterTest {
  /** The clock of the members */
  time = Date.now();

  members() {
    return {
      Cluster: { type: "Webda/ClusterService", keepAlive: 100000, maxMembers: 3 },
      Other: { type: "Test/OtherMember", keepAlive: 100000 }
    };
  }

  async beforeEach(): Promise<void> {
    await super.beforeEach();
    this.cluster.now = this.other.now = () => this.time;
    for (const member of [this.cluster, this.other]) {
      member.members = Object.create(null);
      member.seen.clear();
      member.seenUntil = 0;
      member.warnings.clear();
      Object.assign(member.getParameters(), { acceptUnsigned: false, messageWindow: 30000 });
    }
    await this.other.stop();
    await this.settle();
  }

  /** Let the answers be sent, and forget them */
  async settle(): Promise<void> {
    await new Promise(resolve => setImmediate(resolve));
    this.pubSub.sent.length = 0;
    this.pubSub.raw.length = 0;
  }

  /**
   * Check that nothing comes from messages
   * @param messages - what is received
   * @param warning - the only warning
   */
  async refused(messages: any[], warning: string): Promise<void> {
    let lines: any[][] = [];
    const known = Object.keys(this.cluster.members);
    const received = await this.updates(async () => {
      lines = await this.logged(async () => {
        for (const message of messages) await this.cluster.handleMessage(message);
        await new Promise(resolve => setImmediate(resolve));
      });
    });
    assert.deepStrictEqual(received, []);
    assert.deepStrictEqual(Object.keys(this.cluster.members), known);
    assert.deepStrictEqual(this.pubSub.sent, [], "no answer");
    assert.deepStrictEqual(
      lines.map(([level, message]) => [level, message]),
      [["WARN", warning]]
    );
  }

  @test
  async whatIsSentIsSigned() {
    await this.other.updateCluster();
    const [message] = this.pubSub.raw;
    assert.deepStrictEqual(Object.keys(message).sort(), ["payload", "signature"]);
    assert.ok(await useCrypto().hmacVerify(`webda:ClusterService:message:1\n${message.payload}`, message.signature));
    assert.ok(this.cluster.members.other);
  }

  @test
  async aStrangerIsNotHeard() {
    await this.refused(
      [
        null,
        undefined,
        {},
        "a",
        ...Array.from({ length: 50 }, (_, i) => this.complete({ ...update(), emitterId: `m${i}` }))
      ],
      "Ignore a message without signature"
    );
    const { emitterId } = this.cluster;
    this.cluster.warnings.clear();
    const removed = { type: "cluster", event: "ClusterService.MemberRemoved", data: { emitterId } } as const;
    await this.refused(Array(50).fill(this.complete(removed)), "Ignore a message without signature");
  }

  @test
  async everyFieldIsSigned() {
    const signed = await this.sign(update());
    const { payload, signature } = signed;
    const message = JSON.parse(payload);
    const changed = Object.entries({
      type: "service",
      event: "Store.Deleted",
      emitter: "Other",
      emitterId: "another",
      time: message.time + 1,
      data: { id: 2 },
      id: "another"
    }).map(([field, value]) => ({ payload: JSON.stringify({ ...message, [field]: value }), signature }));
    const [key, mac] = signature.split(".");
    await this.refused(
      [
        ...changed,
        { payload, signature: `${key}.${"0".repeat(64)}` },
        { payload, signature: `unknown.${mac}` },
        { payload, signature: "" },
        { payload },
        { signature },
        { payload: message, signature },
        { payload, signature: [signature] },
        // Signed by the application, for something else
        { payload, signature: await useCrypto().hmac(payload) }
      ],
      "Ignore a message with a wrong signature"
    );
    // The message itself, whatever is beside it
    const received = await this.updates(() => this.cluster.handleMessage({ ...signed, ...update(3), emitterId: "x" }));
    assert.deepStrictEqual(received, [1]);
    assert.deepStrictEqual(Object.keys(this.cluster.members), ["remote"]);
  }

  @test
  async aFailureOfTheCheckRefusesTheMessage() {
    const crypto: any = useCrypto();
    const message = await this.sign(update());
    crypto.hmacVerify = async () => {
      throw new Error("Registry lost");
    };
    try {
      await this.refused([message], "Ignore a message whose signature cannot be checked");
    } finally {
      delete crypto.hmacVerify;
    }
  }

  @test
  async theKeysCanRotate() {
    const crypto: any = useCrypto();
    const { id } = await crypto.getCurrentKeys();
    const before = await this.sign(update("before"));
    const next = "zzzzzz";
    crypto.keys[next] = { ...crypto.generateAsymetricKeys(), symetric: crypto.generateSymetricKey() };
    crypto.current = next;
    try {
      // A member that has not rotated yet still signs with the previous key
      const received = await this.updates(async () => {
        await this.cluster.handleMessage(before);
        await this.cluster.handleMessage(await this.sign(update("late"), id));
        await this.receive(update("after"));
      });
      assert.deepStrictEqual(received, ["before", "late", "after"]);
      const late = await this.sign(update("removed"), id);
      const removed = crypto.keys[id];
      delete crypto.keys[id];
      await this.settle();
      try {
        await this.refused([late], "Ignore a message with a wrong signature");
      } finally {
        crypto.keys[id] = removed;
      }
    } finally {
      crypto.current = id;
      delete crypto.keys[next];
    }
  }

  @test
  async onlyARecentMessageIsHandled() {
    const at = (offset: any) => this.sign({ ...update(offset), time: this.time + offset });
    const received = await this.updates(async () => {
      for (const offset of [-30000, 0, 30000]) await this.cluster.handleMessage(await at(offset));
    });
    assert.deepStrictEqual(received, [-30000, 0, 30000]);
    await this.settle();
    await this.refused(
      [
        await at(-30001),
        await at(30001),
        await this.sign({ ...update(), time: undefined }),
        await this.sign({ ...update(), time: "now" })
      ],
      "Ignore a message too old, or from an instance whose clock is wrong"
    );
  }

  @test
  async theInstanceWithAWrongClockIsNamed() {
    const wrong = { ...update(), emitterId: "late", time: this.time - 40000 };
    const text = "Ignore a message too old, or from an instance whose clock is wrong";
    const signed = await this.sign(wrong);
    assert.deepStrictEqual(await this.logged(() => this.cluster.handleMessage(signed)), [
      ["WARN", text, "sent by late, -40000 ms from the clock of this one"]
    ]);
    // Anyone can write a name without signature
    this.cluster.warnings.clear();
    this.cluster.getParameters().acceptUnsigned = true;
    assert.deepStrictEqual(await this.logged(() => this.cluster.handleMessage(this.complete(wrong))), [["WARN", text]]);
  }

  /**
   * A parameter that the service reads when it starts is read in a `parameters.with()` callback, or is listed here: its
   * change is applied with a warning
   */
  @test
  whatIsOnlyReadAtTheStart() {
    // The pub/sub is injected once
    assert.deepStrictEqual(getStartReads("Cluster"), ["pubsub", "url"]);
  }

  @test
  async whoIsHeardFollowsTheConfiguration() {
    const heard = async (message: any) => (await this.updates(() => this.cluster.handleMessage(message))).length === 1;
    const plain = (id: string) => this.complete(update(id));
    const old = (id: string) => this.sign({ ...update(id), time: this.time - 20000 });
    try {
      assert.ok(!(await heard(plain("p1"))));
      assert.ok(await heard(await old("o1")));
      assert.deepStrictEqual(await changeParameters({ Cluster: { acceptUnsigned: true, messageWindow: 10000 } }), [
        "WARN [Cluster] acceptUnsigned: whoever can publish on the pub/sub is trusted. Remove it once every instance signs its messages"
      ]);
      assert.ok(await heard(plain("p2")));
      assert.ok(!(await heard(await old("o2"))));
      assert.deepStrictEqual(await changeParameters({ Cluster: { acceptUnsigned: false } }), []);
      assert.ok(!(await heard(plain("p3"))));
      assert.ok(await heard(await old("o3")));
    } finally {
      await changeParameters({});
    }
  }

  @test
  async aCircularEventIsSent() {
    const data: any = { id: "circular" };
    data.self = data;
    for (const acceptUnsigned of [false, true]) {
      this.cluster.getParameters().acceptUnsigned = acceptUnsigned;
      await this.settle();
      await this.cluster.sendMessage({ ...update(), data }, true);
      const [{ payload, signature, ...message }] = this.pubSub.raw;
      // The text that is sent is the one that is signed
      assert.ok(await useCrypto().hmacVerify(`webda:ClusterService:message:1\n${payload}`, signature));
      assert.deepStrictEqual(JSON.parse(payload).data, { id: "circular" });
      assert.deepStrictEqual(message, acceptUnsigned ? JSON.parse(payload) : {});
      this.other.members = {};
      assert.deepStrictEqual(await this.updates(() => this.other.handleMessage({ payload, signature })), ["circular"]);
    }
  }

  @test
  async aMessageIsHandledOnce() {
    const message = await this.sign(update());
    const received = await this.updates(() =>
      Promise.all([this.cluster.handleMessage(message), this.cluster.handleMessage(message)])
    );
    assert.deepStrictEqual(received, [1]);
    await this.settle();
    this.cluster.warnings.clear();
    this.time += 30000;
    await this.refused([message], "Ignore a message already received");
    this.time += 1;
    await this.refused([message], "Ignore a message too old, or from an instance whose clock is wrong");
    // Nothing is remembered longer than needed
    await this.receive(update());
    assert.strictEqual(this.cluster.seen.size, 1);
  }

  @test
  async aFailedMessageCanBeDeliveredAgain() {
    const store: any = useService("Models" as any);
    const message = await this.sign(update());
    const failing = async () => {
      throw new Error("Listener failed");
    };
    store.on("Store.Updated", failing);
    try {
      await assert.rejects(() => this.cluster.handleMessage(message), /Listener failed/);
    } finally {
      store.removeListener("Store.Updated", failing);
    }
    assert.deepStrictEqual(await this.updates(() => this.cluster.handleMessage(message)), [1]);
    await this.settle();
    await this.refused([message], "Ignore a message already received");
  }

  @test
  async whatIsRememberedIsBounded() {
    const { cluster } = this;
    const first = await this.sign(update("first"));
    await cluster.handleMessage(first);
    this.time += 10;
    for (let i = 0; i < 50000; i++) assert.ok(cluster.isNew({ id: `${i}`, time: this.time }));
    assert.strictEqual(cluster.seen.size, 50000);
    await this.settle();
    // Forgotten, but still refused, like what is as old
    const late = await this.sign({ ...update("late"), time: this.time - 10 });
    await this.refused(
      [first, late],
      "Ignore a message that may be already received: more than 50000 messages came in a short time"
    );
    assert.deepStrictEqual(await this.updates(() => this.receive({ ...update("next"), time: this.time + 1 })), [
      "next"
    ]);
    assert.strictEqual(cluster.seen.size, 50000);
  }

  @test
  async theNumberOfMembersIsLimited() {
    const lines = await this.logged(async () => {
      const received = await this.updates(async () => {
        for (let i = 0; i < 10; i++) {
          await this.receive({ ...update(i), emitterId: `m${i}` });
          await this.receive({ emitterId: `m${i}`, type: "cluster", event: "ClusterService.MemberKeepAlive" });
        }
      });
      // An event of another instance is not lost
      assert.deepStrictEqual(received, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    });
    assert.deepStrictEqual(Object.keys(this.cluster.members), ["m0", "m1", "m2"]);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(this.pubSub.sent.filter(m => m.event === "ClusterService.MemberAdded").length, 3);
    const warning = "maxMembers is reached: a new member of the cluster is not added";
    assert.deepStrictEqual(
      lines.filter(([level]) => level === "WARN"),
      [["WARN", warning]]
    );
    // Told again later
    this.time += 60000;
    const later = await this.logged(() => this.receive({ ...update(), emitterId: "m11" }));
    assert.ok(later.some(([, message]) => message === warning));
  }

  @test
  async aRollingUpdateAcceptsBothForms() {
    this.cluster.getParameters().acceptUnsigned = true;
    const received = await this.updates(async () => {
      // As sent by an instance that does not sign
      const { id, ...message } = this.complete(update("unsigned"));
      await this.cluster.handleMessage(message);
      await this.receive(update("signed"));
    });
    assert.deepStrictEqual(received, ["unsigned", "signed"]);
    await this.settle();
    // An id without signature is not remembered, and a wrong signature is not read as none
    await this.cluster.handleMessage(this.complete({ ...update(), id: "unsigned" }));
    assert.ok(!this.cluster.seen.has("unsigned"));
    await this.refused(
      [{ ...this.complete(update()), payload: "{}", signature: "a.b" }],
      "Ignore a message with a wrong signature"
    );
    await this.refused(
      [this.complete({ ...update(), time: this.time - 30001 })],
      "Ignore a message too old, or from an instance whose clock is wrong"
    );
    // What it sends can be read by both
    await this.settle();
    await this.cluster.sendMessage(update("sent"), true);
    const [{ payload, signature, ...message }] = this.pubSub.raw;
    assert.deepStrictEqual(message, JSON.parse(payload));
    assert.deepStrictEqual([message.emitterId, message.data], [this.cluster.emitterId, { id: "sent" }]);
    assert.ok(signature);
  }

  @test
  async theStartWarnsWhenUnsignedMessagesAreAccepted() {
    for (const acceptUnsigned of [true, false]) {
      const service: any = new ClusterService("Rolling", new ClusterServiceParameters().load({ acceptUnsigned }));
      const lines: any[][] = [];
      service.log = (...args: any[]) => lines.push(args);
      await service.init();
      assert.strictEqual(lines.filter(([level]) => level === "WARN").length, acceptUnsigned ? 1 : 0);
    }
  }
}

@suite
class ClusterServiceStopTest extends ClusterTest {
  members() {
    return { Cluster: { type: "Webda/ClusterService", keepAlive: 10 } };
  }

  @test
  async theKeepAliveFollowsTheConfiguration() {
    const keepAlives = () => this.pubSub.sent.filter(m => m.event === "ClusterService.MemberKeepAlive").length;
    await until(() => keepAlives() > 1);
    try {
      assert.deepStrictEqual(await changeParameters({ Cluster: { keepAlive: 100000 } }), []);
      const count = keepAlives();
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.strictEqual(keepAlives(), count);
    } finally {
      await changeParameters({});
    }
    const count = keepAlives();
    await until(() => keepAlives() > count + 1);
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

export { ClusterServiceStopTest, ClusterServiceTest, ClusterSignatureTest };
