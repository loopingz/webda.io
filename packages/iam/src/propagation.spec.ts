import { MemoryStore, OperationContext, unregisterOperationAuthorizer, useCore, useRegistry } from "@webda/core";
import { useRepository } from "@webda/models";
import { suite, test } from "@webda/test";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import * as assert from "assert";
import * as sinon from "sinon";
import { vi } from "vitest";
import { IAMTest } from "../test/fixture.js";
import { IAM_VERSION_ENTRY, IAMService, IAMServiceParameters } from "./iam.service.js";
import { IAMPolicy } from "./iampolicy.model.js";
import { IAMPolicyAttachment } from "./iampolicyattachment.model.js";

const OPERATION = "Tasks.Run";
const statements = (effect: string): any => [{ effect, operations: [OPERATION] }];

/** Context of a known user */
class UserContext extends OperationContext {
  /** @override */
  getCurrentUserId(): any {
    return "u1";
  }
  /** @override */
  async getCurrentUser(): Promise<any> {
    return { getGroups: (): string[] => [], getRoles: (): string[] => [] };
  }
}

/** The change of a policy on one instance, seen by the others */
@suite
class IAMPropagationTest extends IAMTest {
  instances: any[] = [];

  async beforeEach() {
    await super.beforeEach();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    await IAMPolicy.create({ name: "Allow", statements: statements("allow") } as any);
    await IAMPolicy.create({ name: "Deny", statements: statements("deny") } as any);
    await IAMPolicyAttachment.create({ principal: "user:u1", policy: "Allow" } as any);
  }

  async afterEach() {
    sinon.restore();
    for (const service of this.instances) {
      await service.stop();
      unregisterOperationAuthorizer(service.authorizer);
    }
    this.instances = [];
    vi.useRealTimers();
    // The store is shared by the tests
    for (const model of [IAMPolicy, IAMPolicyAttachment]) {
      for (const item of (await (model as any).query("")).results) await item.delete();
    }
    if (await useRegistry().exists(IAM_VERSION_ENTRY)) await useRegistry().delete(IAM_VERSION_ENTRY);
    await super.afterEach();
  }

  /**
   * Start an instance
   * @param params - its parameters
   * @param remote - true when it does not receive the events of the changes, made by another process
   * @returns the service
   */
  async instance(params: any = {}, remote: boolean = false): Promise<any> {
    const service: any = new IAMService(
      `IAM${this.instances.length}`,
      new IAMServiceParameters().load({ scope: ["Tasks.*"], ...params })
    );
    this.instances.push(service);
    service.resolve();
    const repositories = [(useRepository as any)(IAMPolicy), (useRepository as any)(IAMPolicyAttachment)];
    const stubs = remote ? repositories.map(repository => sinon.stub(repository, "on")) : [];
    try {
      await service.init();
    } finally {
      stubs.forEach(stub => stub.restore());
    }
    return service;
  }

  /**
   * Ask an instance for the operation
   * @param service - the instance
   * @returns true or the reason of the refusal
   */
  async ask(service: any): Promise<true | string> {
    const context = new UserContext();
    await context.init();
    return service.authorize(context, OPERATION, { probe: false });
  }

  /**
   * Make the stores of the version and of the policies fail for an instance
   * @param service - the instance
   * @returns the function that repairs them
   */
  breakStores(service: any): () => void {
    const stubs = ["readVersion", "build"].map(method => sinon.stub(service, method).rejects(new Error("store down")));
    return () => stubs.forEach(stub => stub.restore());
  }

  /**
   * Count the logs
   * @param logger - the logger
   * @param text - a part of the message
   * @returns the number of messages with it
   */
  count(logger: MemoryLogger, text: string): number {
    return logger.getLogs().filter(log => JSON.stringify(log).includes(text)).length;
  }

  @test
  async aChangeIsAppliedByTheOtherInstancesInSeconds() {
    const writer = await this.instance();
    const reader = await this.instance({}, true);
    const reload = sinon.spy(reader, "reload");
    await vi.advanceTimersByTimeAsync(20000);
    assert.strictEqual(reload.callCount, 0, "nothing is read again without a change");
    const denied = await IAMPolicyAttachment.create({ principal: "user:u1", policy: "Deny" } as any);
    assert.strictEqual(await this.ask(reader), true);
    await vi.advanceTimersByTimeAsync(5000);
    assert.notStrictEqual(await this.ask(writer), true);
    assert.notStrictEqual(await this.ask(reader), true);
    await denied.delete();
    await vi.advanceTimersByTimeAsync(5000);
    assert.strictEqual(await this.ask(reader), true);
    // An attribute removed without a whole write is a change too
    await IAMPolicyAttachment.create({ uuid: "partial", principal: "user:u1", policy: "Deny" } as any);
    await vi.advanceTimersByTimeAsync(5000);
    assert.notStrictEqual(await this.ask(reader), true);
    await (IAMPolicyAttachment.ref("partial") as any).removeAttribute("policy");
    await vi.advanceTimersByTimeAsync(5000);
    assert.strictEqual(await this.ask(reader), true);
  }

  @test
  async simultaneousChangesAreAllSeen() {
    const writers = [await this.instance(), await this.instance()];
    const reader = await this.instance({}, true);
    // The entry does not exist yet: both create it
    await Promise.all(writers.map(writer => writer.publishVersion()));
    await reader.check();
    const version = reader.version;
    assert.ok(version);
    // A change made while the policies are read is read at the next check
    const build = reader.build.bind(reader);
    sinon.stub(reader, "build").callsFake(async (partial: boolean) => {
      const built = await build(partial);
      reader.build.restore();
      await IAMPolicyAttachment.create({ principal: "user:u1", policy: "Deny" } as any);
      return built;
    });
    await writers[0].publishVersion();
    await reader.check();
    assert.strictEqual(await this.ask(reader), true);
    await reader.check();
    assert.notStrictEqual(await this.ask(reader), true);
  }

  @test
  async aSteadyFlowOfChangesDoesNotPutOffTheRebuild() {
    const service = await this.instance({ versionInterval: 0 });
    await IAMPolicyAttachment.create({ principal: "user:u1", policy: "Deny" } as any);
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(60);
      await IAMPolicy.create({ name: `Other${i}`, statements: statements("allow") } as any);
    }
    assert.notStrictEqual(await this.ask(service), true);
    // Without checks, the periodic rebuild also publishes what could not be
    const before = service.publishedChanges;
    service.changes++;
    await vi.advanceTimersByTimeAsync(300000);
    assert.ok(service.publishedChanges > before);
  }

  @test
  async theEventOfTheBusAsksToReadAgain() {
    const writer = await this.instance();
    const reader = await this.instance({ versionInterval: 0 }, true);
    assert.deepStrictEqual(reader.getClusterEvents(), ["PoliciesChanged"]);
    assert.deepStrictEqual(reader.getClientEvents(), []);
    const sent: any[] = [];
    writer.on("PoliciesChanged", (data: any) => sent.push(data));
    await IAMPolicyAttachment.create({ principal: "user:u1", policy: "Deny" } as any);
    assert.deepStrictEqual(sent, [{}], "no policy is sent");
    const { changes } = reader;
    // Its own event does nothing
    await reader.emit("PoliciesChanged", {});
    await vi.advanceTimersByTimeAsync(200);
    assert.strictEqual(await this.ask(reader), true);
    await reader.emit("PoliciesChanged", { emitterId: "other" });
    await vi.advanceTimersByTimeAsync(200);
    assert.notStrictEqual(await this.ask(reader), true);
    assert.strictEqual(reader.changes, changes, "a received change is not announced again");
    // The event of another change is lost
    for (const item of (await (IAMPolicyAttachment as any).query("")).results) {
      if (item.policy === "Deny") await item.delete();
    }
    await vi.advanceTimersByTimeAsync(200);
    assert.notStrictEqual(await this.ask(reader), true);
    await reader.clusterEventsMissed();
    await vi.advanceTimersByTimeAsync(200);
    assert.strictEqual(await this.ask(reader), true);
    // The events of the models can be shared as well
    const announced = writer.changes;
    await (useRepository as any)(IAMPolicy).emit("Updated", { emitterId: "other" });
    assert.strictEqual(writer.changes, announced);
  }

  @test
  async aStoreThatDoesNotAnswerIsBounded() {
    const logger = new MemoryLogger(useWorkerOutput(), "INFO");
    const service = await this.instance({ maxStale: 60 });
    const repair = this.breakStores(service);
    await vi.advanceTimersByTimeAsync(55000);
    assert.strictEqual(await this.ask(service), true);
    assert.strictEqual(this.count(logger, "keeping the previous policies for 60s"), 1);
    assert.strictEqual(service.isDegraded(), true);
    await vi.advanceTimersByTimeAsync(15000);
    assert.match(String(await this.ask(service)), /out of date/);
    assert.strictEqual(this.count(logger, "are refused until their store answers"), 1);
    repair();
    await vi.advanceTimersByTimeAsync(5000);
    assert.strictEqual(await this.ask(service), true);
    assert.strictEqual(this.count(logger, "answers again"), 1);
    assert.strictEqual(service.isDegraded(), false);
    logger.close();
  }

  @test
  async theVersionAloneRefusesNothing() {
    const logger = new MemoryLogger(useWorkerOutput(), "INFO");
    const read = sinon.stub(useRegistry() as any, "ref").throws(new Error("registry down"));
    // The start does not depend on it either
    const service = await this.instance({}, true);
    const build = sinon.spy(service, "build");
    await vi.advanceTimersByTimeAsync(600000);
    assert.strictEqual(await this.ask(service), true);
    assert.strictEqual(service.isDegraded(), false);
    assert.ok(build.callCount >= 15 && build.callCount <= 25, `${build.callCount} reads of the policies`);
    assert.strictEqual(this.count(logger, "version of the IAM policies cannot be read"), 1);
    // A change is still seen
    await IAMPolicyAttachment.create({ principal: "user:u1", policy: "Deny" } as any);
    await vi.advanceTimersByTimeAsync(35000);
    assert.notStrictEqual(await this.ask(service), true);
    read.restore();
    await vi.advanceTimersByTimeAsync(5000);
    assert.strictEqual(this.count(logger, "can be read again"), 1);
    // The same with a store that never answers
    sinon.stub(service, "readVersion").returns(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(600000);
    assert.strictEqual(service.isStale(), false);
    logger.close();
  }

  @test
  async aConfigurationAloneIsNeverRefused() {
    for (const item of (await (IAMPolicyAttachment as any).query("")).results) await item.delete();
    for (const item of (await (IAMPolicy as any).query("")).results) await item.delete();
    const logger = new MemoryLogger(useWorkerOutput(), "ERROR");
    const service = await this.instance({
      policies: [{ name: "Configured", statements: statements("allow") }],
      attachments: { "user:u1": ["Configured"] }
    });
    const repair = this.breakStores(service);
    await vi.advanceTimersByTimeAsync(3600000);
    assert.strictEqual(await this.ask(service), true);
    assert.strictEqual(this.count(logger, "none was stored"), 1);
    assert.strictEqual(service.isDegraded(), true);
    repair();
    // A new version tells that something was written, even when it cannot be read
    await vi.advanceTimersByTimeAsync(5000);
    const build = sinon.stub(service, "build").rejects(new Error("store down"));
    await service.reload();
    await vi.advanceTimersByTimeAsync(600000);
    assert.strictEqual(await this.ask(service), true, "a failure alone is not a change");
    await service.publishVersion();
    await vi.advanceTimersByTimeAsync(10000);
    assert.match(String(await this.ask(service)), /out of date/);
    build.restore();
    await vi.advanceTimersByTimeAsync(5000);
    assert.strictEqual(await this.ask(service), true);
    // Once something is stored, it can be out of date
    await IAMPolicyAttachment.create({ principal: "user:u1", policy: "Configured" } as any);
    await vi.advanceTimersByTimeAsync(5000);
    this.breakStores(service);
    await vi.advanceTimersByTimeAsync(3600000);
    assert.match(String(await this.ask(service)), /out of date/);
    logger.close();
  }

  @test
  async oneReadOfThePoliciesAtATime() {
    const service = await this.instance({ versionInterval: 0 }, true);
    const build = service.build.bind(service);
    let running = 0;
    let most = 0;
    const slow = sinon.stub(service, "build").callsFake(async (partial: boolean) => {
      most = Math.max(most, ++running);
      await new Promise(resolve => setTimeout(resolve, 2000));
      running--;
      return build(partial);
    });
    for (let i = 0; i < 1000; i++) {
      await service.emit("PoliciesChanged", { emitterId: "other" });
      await vi.advanceTimersByTimeAsync(10);
    }
    // The last change is read
    await IAMPolicyAttachment.create({ principal: "user:u1", policy: "Deny" } as any);
    await service.emit("PoliciesChanged", { emitterId: "other" });
    await vi.advanceTimersByTimeAsync(5000);
    assert.strictEqual(most, 1);
    assert.ok(slow.callCount <= 7, `${slow.callCount} reads`);
    assert.notStrictEqual(await this.ask(service), true);
  }

  @test
  async policiesThatCannotBeReadAreReadAgain() {
    const service = await this.instance();
    const build = sinon.stub(service, "build").rejects(new Error("store down"));
    await service.reload();
    assert.strictEqual(service.version, null);
    assert.strictEqual(await this.ask(service), true);
    build.restore();
    await service.check();
    assert.strictEqual(service.version, undefined);
    // A late failure changes nothing
    let fail: (err: Error) => void;
    sinon
      .stub(service, "build")
      .onFirstCall()
      .returns(new Promise((_, reject) => (fail = reject)))
      .callThrough();
    const late = service.reload();
    const next = service.reload();
    // Not held for ever by a read that does not answer
    await vi.advanceTimersByTimeAsync(30000);
    await next;
    fail!(new Error("store down"));
    await late;
    assert.strictEqual(service.outage, undefined);
  }

  @test
  async aReadThatNeverAnswersDoesNotPreventTheNext() {
    const service = await this.instance({ maxStale: 20 });
    const build = sinon.stub(service, "build").returns(new Promise(() => {}));
    await service.publishVersion();
    await vi.advanceTimersByTimeAsync(20000);
    assert.strictEqual(build.callCount, 1, "one read at a time");
    assert.strictEqual(await this.ask(service), true);
    await vi.advanceTimersByTimeAsync(5000);
    assert.match(String(await this.ask(service)), /out of date/);
    assert.strictEqual(service.outage, "expired");
    build.restore();
    await vi.advanceTimersByTimeAsync(45000);
    assert.strictEqual(await this.ask(service), true);
  }

  @test
  async aSuspendedInstanceChecksBeforeItAnswers() {
    await this.instance();
    const service = await this.instance({}, true);
    await IAMPolicyAttachment.create({ principal: "user:u1", policy: "Deny" } as any);
    vi.setSystemTime(Date.now() + 3600000);
    // Every call waits, not only the first
    const answers = await Promise.all([this.ask(service), this.ask(service)]);
    answers.forEach(answer => assert.match(String(answer), /denied|refused|deny/i));
    assert.strictEqual(service.resuming, undefined);
    // The wait is bounded, and the policies are not used
    sinon.stub(service, "readVersion").returns(new Promise(() => {}));
    vi.setSystemTime(Date.now() + 3600000);
    const answer = this.ask(service);
    await vi.advanceTimersByTimeAsync(2000);
    assert.match(String(await answer), /out of date/);
  }

  @test
  async anOldCheckDoesNotEndTheNewOne() {
    const service = await this.instance({}, true);
    const answers: ((version?: string) => void)[] = [];
    sinon.stub(service, "readVersion").callsFake(() => new Promise(resolve => answers.push(resolve)));
    // Suspended again while it waits for the first check
    for (let i = 0; i < 2; i++) {
      vi.setSystemTime(Date.now() + 3600000);
      service.check();
      await vi.advanceTimersByTimeAsync(0);
    }
    const { checking, resuming } = service;
    answers[0]();
    await vi.advanceTimersByTimeAsync(0);
    assert.ok(checking && resuming);
    assert.strictEqual(service.checking, checking);
    assert.strictEqual(service.resuming, resuming);
    answers[1]();
    await vi.advanceTimersByTimeAsync(0);
    assert.strictEqual(service.checking, undefined);
    assert.strictEqual(service.resuming, undefined);
  }

  @test
  async withoutReadsThePoliciesAreKept() {
    const service = await this.instance({ versionInterval: 0, reloadInterval: 0 });
    this.breakStores(service);
    await vi.advanceTimersByTimeAsync(3600000);
    assert.strictEqual(await this.ask(service), true);
  }

  @test
  async aClockThatGoesBackIsNotTrusted() {
    const service = await this.instance();
    vi.setSystemTime(Date.now() - 3600000);
    assert.strictEqual(service.isStale(), true);
    assert.strictEqual(await this.ask(service), true, "confirmed again by the store");
    assert.strictEqual(service.isStale(), false);
  }

  @test
  async aVersionThatCannotBeWrittenIsWrittenLater() {
    const writer = await this.instance();
    const reader = await this.instance({}, true);
    const put = sinon.stub(useRegistry(), "put").rejects(new Error("store down"));
    // The change itself is stored
    await IAMPolicyAttachment.create({ principal: "user:u1", policy: "Deny" } as any);
    assert.strictEqual(put.callCount, 2);
    put.restore();
    await writer.check();
    await reader.check();
    assert.notStrictEqual(await this.ask(reader), true);
    // Also by an instance that stops
    const { version } = (await useRegistry().get(IAM_VERSION_ENTRY)) as any;
    writer.changes++;
    await writer.stop();
    assert.notStrictEqual(((await useRegistry().get(IAM_VERSION_ENTRY)) as any).version, version);
  }

  @test
  async stoppedDuringACheck() {
    const service = await this.instance();
    for (const result of ["resolves", "rejects"] as const) {
      service.stopped = false;
      const read = sinon.stub(service, "readVersion").callsFake(async () => {
        service.stopped = true;
        if (result === "rejects") throw new Error("store down");
        return "other";
      });
      const reload = sinon.stub(service, "reload");
      await service.checkVersion(Date.now());
      assert.strictEqual(reload.callCount, 0);
      assert.strictEqual(service.outage, undefined);
      read.restore();
      reload.restore();
    }
    // Policies read when the service stops are dropped
    service.stopped = false;
    const { engine } = service;
    const build = service.build.bind(service);
    sinon.stub(service, "build").callsFake(async () => {
      const built = await build();
      service.stopped = true;
      return built;
    });
    await service.reload();
    assert.strictEqual(service.engine, engine);
  }

  @test
  async aRegistryThatIsNotSharedIsReported() {
    const logger = new MemoryLogger(useWorkerOutput(), "WARN");
    const reported = () => logger.getLogs().some(log => JSON.stringify(log).includes("is in memory"));
    const service = await this.instance();
    assert.strictEqual(reported(), false);
    const core: any = useCore();
    const getModelStore = core.getModelStore.bind(core);
    sinon.stub(core, "getModelStore").callsFake((model: any) => {
      const store = getModelStore(model);
      return model === IAMPolicy && store instanceof MemoryStore ? {} : store;
    });
    service.checkRegistry();
    assert.strictEqual(reported(), true);
    logger.close();
  }
}
