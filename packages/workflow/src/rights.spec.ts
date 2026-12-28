// organize-imports-ignore
import { suite, test } from "@webda/test";
import {
  callOperation,
  CronService,
  loadModelForAction,
  queryModelWithPermissions,
  runAsSystem,
  runWithContext,
  Session,
  SimpleOperationContext,
  useInstanceStorage
} from "@webda/core";
import { useRepository } from "@webda/models";
import * as assert from "assert";
import { vi } from "vitest";
import type { Stmt } from "./graph.js";
import { Public } from "./authoring.js";
import { Workflow } from "./models/workflow.model.js";
import { WorkflowInstance } from "./models/workflowinstance.model.js";
import { WorkflowSignal } from "./models/workflowsignal.model.js";
import { WorkflowTask } from "./models/workflowtask.model.js";
import { task } from "../test/fixture.js";
import { SignalTargetsTestBase } from "../test/targets.js";

const HOUR = 3600_000;

@suite
class RightsTest extends SignalTargetsTestBase {
  count = 0;

  /**
   * Run as a workflow admin
   * @param run - what to run
   * @param session - the limits of the session
   * @returns the result
   */
  async asAdmin<T>(run: () => Promise<T>, session: Partial<Session> = {}): Promise<T> {
    const ctx = await this.userContext("admin");
    Object.assign(ctx.getSession(), { roles: ["workflow-admin"], ...session });
    return runWithContext(ctx, run);
  }

  /**
   * Save a stored workflow
   * @param data - its fields
   * @param session - the limits of the session
   * @returns the workflow
   */
  save(data: any = {}, session: Partial<Session> = {}): Promise<Workflow> {
    return this.asAdmin(
      () =>
        Workflow.create({
          name: `Rights.Flow${++this.count}`,
          params: [],
          input: { type: "object", properties: {} },
          body: [],
          ...data
        } as any) as Promise<any>,
      session
    );
  }

  /**
   * Launch a flow as a caller who is not signed in
   * @param id - the flow id
   * @returns the instance uuid
   */
  async launchAnonymous(id: string): Promise<string> {
    const ctx = new SimpleOperationContext();
    ctx.setSession(new Session());
    ctx.setInput(Buffer.from("{}"));
    await ctx.init();
    await callOperation(ctx, id);
    return JSON.parse(ctx.getOutput()).uuid;
  }

  /**
   * Run the cron of a flow
   * @param name - the flow id
   * @returns the instance, once its tasks ran
   */
  async runCron(name: string): Promise<WorkflowInstance> {
    const cron = useInstanceStorage().crons.find(c => c.operationId === name);
    await CronService.execute(cron, true);
    await this.drain();
    return (await WorkflowInstance.query(`flowId = '${name}'`)).results[0] as WorkflowInstance;
  }

  @test
  async cronKeepsTheLimitsOfTheSession() {
    const data = {
      crons: [{ cron: "0 3 * * *" }],
      body: [task("c/who", "FlowTest.WhoAmI", { lit: {} }, "me"), { kind: "return", id: "c/ret", value: { var: "me" } }]
    };
    const limited = await this.save(data, { scopes: ["Workflow.Create"], clientId: "app" });
    let instance = await this.runCron(limited.name);
    assert.deepStrictEqual({ ...instance.launcher }, { userId: "admin", scopes: ["Workflow.Create"], clientId: "app" });
    assert.strictEqual(instance.error?.code, "Forbidden");
    assert.strictEqual(this.ops.calls.whoAmI, undefined);
    // A save by the system keeps them, one by a full session lifts them, without any other change
    await runAsSystem(() => Workflow.ref(limited.uuid).patch({ params: ["x"] } as any));
    assert.deepStrictEqual(this.service.storedRunAs(limited.name)!.scopes, ["Workflow.Create"]);
    await this.asAdmin(() => Workflow.ref(limited.uuid).patch({ params: ["x"] } as any) as Promise<any>);
    assert.strictEqual(this.service.storedRunAs(limited.name)!.scopes, undefined);
    const full = await this.save(data);
    const warn = vi.spyOn(this.service as any, "log");
    instance = await this.runCron(full.name);
    assert.strictEqual(instance.output, "admin");
    assert.strictEqual(warn.mock.calls.filter(c => c[0] === "WARN").length, 0);
    // Saved since by a replica that does not record the limits: they are the ones of somebody else
    await (useRepository(Workflow as any) as any).repository.patch(limited.uuid, { updatedBy: "bob" });
    await this.service["reloadStored"]();
    assert.strictEqual(this.service.storedRunAs(limited.name)!.userId, "bob");
    assert.strictEqual(warn.mock.calls.filter(c => c[0] === "WARN").length, 1);
    warn.mockClear();
    // Saved before the limits were recorded
    const old = await this.save(data);
    await (useRepository(Workflow as any) as any).repository.patch(old.uuid, { updatedAs: null });
    await this.service["reloadStored"]();
    instance = await this.runCron(old.name);
    assert.strictEqual(instance.output, "admin");
    assert.match(String(warn.mock.calls.find(c => c[0] === "WARN")?.[1]), new RegExp(old.name));
    warn.mockRestore();
  }

  @test
  async launcherMigratesToTheCurrentVersionOnly() {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    const sleep = task("m/sleep", "Workflow.Sleep", { lit: { duration: "1h" } });
    const pay = task("m/pay", "FlowTest.WhoAmI", { lit: {} }, "who", { useSystem: true });
    const v1 = this.flow([sleep, pay]);
    const old = this.service.getFlow(v1.id)!.version;
    const approve = task("m/ok", "Wait.ForEvent", { lit: { name: "approve", key: "k", allow: ["boss"] } });
    this.service.registerFlow({ ...v1, version: "", body: [sleep, approve, pay] });
    const current = this.service.getFlow(v1.id)!;
    const uuid = await this.launch(current, {}, "alice");
    await assert.rejects(() => this.act("alice", uuid, "migrate", old), /only the system/);
    await assert.rejects(() => this.act("alice", uuid, "migrate", "nope"), /only the system/);
    await this.act("alice", uuid, "migrate", current.version);
    vi.setSystemTime(1_000_000 + HOUR);
    await this.drain();
    assert.strictEqual((await this.instance(uuid)).status, "WAITING");
    assert.strictEqual(this.ops.calls.whoAmI, undefined);
    // The system may choose
    const other = await this.launch(current, {}, "alice");
    await this.act(undefined, other, "migrate", old);
    assert.strictEqual((await this.instance(other)).version, old);
  }

  @test
  async versionsOfADeletedWorkflowAreGone() {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    const body = (value: string) => [
      task("d/sleep", "Workflow.Sleep", { lit: { duration: "1h" } }),
      { kind: "return", id: "d/ret", value: { lit: value } }
    ];
    const wf = await this.save({ body: body("v1") });
    const uuid = await this.launch(this.service.getFlow(wf.name)!, {}, "alice");
    await this.asAdmin(() => Workflow.ref(wf.uuid).patch({ body: body("v2") } as any) as Promise<any>);
    assert.ok(this.service.getFlowVersion(wf.name, wf.version));
    await runAsSystem(() => Workflow.ref(wf.uuid).delete());
    assert.strictEqual(this.service.getFlowVersion(wf.name, wf.version), undefined);
    await assert.rejects(() => this.act(undefined, uuid, "migrate", wf.version), /unknown version/);
    await assert.rejects(() => this.launch({ id: wf.name } as any, {}, "alice"));
    vi.setSystemTime(1_000_000 + HOUR);
    await this.drain();
    assert.strictEqual((await this.instance(uuid)).output, "v1");
  }

  @test
  async signalNamesItsLauncherOrItsInstance() {
    const def = this.waiting();
    const other = await this.launch(def, { order: "o1" }, "mallory");
    // Kept for the one it is for, who does not wait yet
    assert.deepStrictEqual(await this.signal(undefined, "paid", "o1", 1, { launcher: "alice" }), { delivered: 0 });
    const early = await this.launch(def, { order: "o1" }, "alice");
    assert.strictEqual((await this.instance(early)).output, 1);
    // Without a name, nobody gets it; naming the launcher is enough
    const first = await this.launch(def, { order: "o1" }, "alice");
    const log = vi.spyOn(this.service as any, "log");
    assert.deepStrictEqual(await this.signal(undefined, "paid", "o1", 2), { delivered: 0, needsName: true });
    assert.match(String(log.mock.calls.find(c => c[0] === "WARN")?.[1]), /name the launcher or the instance/);
    log.mockRestore();
    await WorkflowSignal.ref((await WorkflowSignal.query("")).results[0].uuid).delete();
    assert.deepStrictEqual(await this.signal(undefined, "paid", "o1", 2, { launcher: "alice" }), { delivered: 1 });
    assert.strictEqual((await this.instance(first)).output, 2);
    const second = await this.launch(def, { order: "o1" }, "alice");
    const third = await this.launch(def, { order: "o1" }, "alice");
    await this.signal(undefined, "paid", "o1", 3, { instance: third });
    assert.strictEqual((await this.instance(third)).output, 3);
    assert.strictEqual((await this.instance(second)).status, "WAITING");
    assert.strictEqual((await this.instance(other)).status, "WAITING");
    assert.strictEqual((await WorkflowSignal.query("")).results.length, 0);
    // Every instance of one launcher gets it
    const fourth = await this.launch(def, { order: "o1" }, "alice");
    assert.deepStrictEqual(await this.signal("alice", "paid", "o1", 4), { delivered: 2 });
    assert.strictEqual((await this.instance(fourth)).output, 4);
  }

  @test
  async aBufferedSignalIsOnlyForTheOneItNames() {
    await this.signal(undefined, "paid", "o1", 1, { launcher: "alice" });
    const def = this.waiting();
    const other = await this.launch(def, { order: "o1" }, "mallory");
    assert.strictEqual((await this.instance(other)).status, "WAITING");
    const uuid = await this.launch(def, { order: "o1" }, "alice");
    assert.strictEqual((await this.instance(uuid)).output, 1);
    // Checked again when it is consumed
    const signal = (await runAsSystem(() =>
      WorkflowSignal.create({
        event: "paid",
        key: "o1",
        senderId: "bob",
        createdAt: Date.now(),
        expiresAt: Date.now() + HOUR
      } as any)
    )) as WorkflowSignal;
    const [wait] = await this.tasks(other);
    const consume = async () => this.service["consumeSignal"](signal, await this.instance(other), wait, true);
    assert.strictEqual(await consume(), false);
    signal.targetLauncher = "mallory";
    assert.strictEqual(await consume(), false);
  }

  @test
  async aSignalTheWaitDidNotTakeStaysBuffered() {
    const consume = vi.spyOn(this.service as any, "consumeSignal").mockResolvedValue(false);
    const original = this.service["bufferSignal"].bind(this.service);
    this.service["bufferSignal"] = async (...args: Parameters<typeof original>) => {
      const signal = await original(...args);
      await this.launch(this.waiting(), { order: "o1" }, "alice");
      return signal;
    };
    try {
      assert.deepStrictEqual(await this.signal("alice", "paid", "o1", 1), { delivered: 0 });
    } finally {
      delete this.service["bufferSignal"];
      consume.mockRestore();
    }
    assert.strictEqual((await WorkflowSignal.query("")).results.length, 1);
  }

  @test
  async aKeyTakenFirstDoesNotLoseTheSignalOfALauncher() {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    const def = this.waiting({}, [task("w/sleep", "Workflow.Sleep", { lit: { duration: "1h" } })]);
    await this.launch(this.waiting(), { order: "o1" }, "mallory");
    const uuid = await this.launch(def, { order: "o1" }, "alice");
    assert.deepStrictEqual(await this.signal("alice", "paid", "o1", 1), { delivered: 0 });
    vi.setSystemTime(1_000_000 + HOUR);
    await this.drain();
    assert.strictEqual((await this.instance(uuid)).output, 1);
  }

  @test
  async anUnnamedSignalPassesOverTheWaitsOfTheUsers() {
    const secret = { card: "4242" };
    const other = await this.launch(this.waiting(), { order: "o1" }, "mallory");
    // An anonymous launcher is nobody the system can mean
    const open = this.flow([task("w/wait", "Wait.ForEvent", { lit: { name: "paid", key: "o1" } })], [], {
      public: true
    });
    const anonymous = await this.launchAnonymous(open.id);
    assert.deepStrictEqual(await this.signal(undefined, "paid", "o1", secret), { delivered: 0, needsName: true });
    // It is kept for the instance of the system, whatever waits before
    const kept = await this.launch(this.waiting(), { order: "o1" });
    assert.deepStrictEqual((await this.instance(kept)).output, secret);
    // The waits of the users neither take it nor refuse it
    const system = await this.launch(this.waiting(), { order: "o1" });
    assert.deepStrictEqual(await this.signal(undefined, "paid", "o1", secret), { delivered: 1 });
    assert.deepStrictEqual((await this.instance(system)).output, secret);
    for (const uuid of [other, anonymous]) assert.strictEqual((await this.instance(uuid)).status, "WAITING");
    assert.deepStrictEqual(await this.signal(undefined, "paid", "o1", 1, { instance: anonymous }), { delivered: 1 });
    assert.deepStrictEqual(await this.signal("mallory", "paid", "o1", 1), { delivered: 1 });
    // Nobody waits: nothing to name
    assert.deepStrictEqual(await this.signal(undefined, "paid", "o1", 1), { delivered: 0 });
  }

  @test
  async anApproverNamesTheLauncher() {
    const def = this.waiting({ allow: { lit: ["boss"] } });
    const uuid = await this.launch(def, { order: "o1" }, "mallory");
    const log = vi.spyOn(this.service as any, "log");
    const warnings = () => log.mock.calls.filter(c => c[0] === "WARN").length;
    // Only the answer to a user the waits accept tells of them
    assert.deepStrictEqual(await this.signal("bob", "paid", "o1", 1), { delivered: 0 });
    assert.strictEqual(warnings(), 0);
    assert.deepStrictEqual(await this.signal("boss", "paid", "o1", 1), { delivered: 0, needsName: true });
    assert.strictEqual(warnings(), 1);
    // An empty name is a mistake of the sender, not a name
    for (const target of [{ launcher: "" }, { instance: "" }]) {
      await assert.rejects(() => this.signal("boss", "paid", "o1", 1, target), /empty/);
    }
    // Nor does a wait that comes later take it
    const later = await this.launch(def, { order: "o1" }, "mallory");
    assert.strictEqual(warnings(), 2);
    log.mockRestore();
    for (const id of [uuid, later]) assert.strictEqual((await this.instance(id)).status, "WAITING");
    assert.deepStrictEqual(await this.signal("boss", "paid", "o1", 1, { launcher: "mallory" }), { delivered: 2 });
    // The wait of an instance that ended needs nothing
    const ended = await this.launch(def, { order: "o2" }, "mallory");
    await WorkflowInstance.ref(ended).patch({ status: "ERROR" } as any);
    assert.deepStrictEqual(await this.signal(undefined, "paid", "o2", 1), { delivered: 0 });
  }

  @test
  async aSignalForTheSystemAndItsSenderNamesOne() {
    const def = this.waiting({ allow: { lit: ["boss"] } });
    await this.launch(def, { order: "o1" });
    const own = await this.launch(this.waiting(), { order: "o1" }, "boss");
    await assert.rejects(() => this.signal("boss", "paid", "o1", 1), /yours/);
    assert.deepStrictEqual(await this.signal("boss", "paid", "o1", 1, { launcher: "boss" }), { delivered: 1 });
    assert.strictEqual((await this.instance(own)).output, 1);
    // The same when they start to wait while the signal is being kept
    const consume = vi.spyOn(this.service as any, "consumeBuffered").mockResolvedValue(false);
    const original = this.service["bufferSignal"].bind(this.service);
    this.service["bufferSignal"] = async (...args: Parameters<typeof original>) => {
      const signal = await original(...args);
      await this.launch(def, { order: "o3" });
      await this.launch(this.waiting(), { order: "o3" }, "boss");
      return signal;
    };
    try {
      await assert.rejects(() => this.signal("boss", "paid", "o3", 1), /yours/);
    } finally {
      delete this.service["bufferSignal"];
      consume.mockRestore();
    }
    assert.strictEqual((await WorkflowSignal.query("")).results.length, 0);
  }

  @test
  async aTargetBehindAPageOfWaits() {
    this.smallPages();
    try {
      await this.behindOthers();
    } finally {
      vi.restoreAllMocks();
    }
  }

  @test
  async oneLaunchHasALimitedTreeOfFlows() {
    this.service.getParameters().maxDescendants = 2;
    await this.startsFour();
    // The same on a store that refuses to count
    const count = vi
      .spyOn(WorkflowInstance, "count")
      .mockRejectedValue(Object.assign(new Error("no count"), { code: "AGGREGATION_NOT_NATIVE" }));
    this.service.getParameters().maxDescendants = 2;
    await this.startsFour();
    assert.ok(count.mock.calls.length > 0);
    count.mockRestore();
    // A flow that awaits itself
    this.service.getParameters().maxDescendants = 1000;
    this.service.getParameters().maxDepth = 3;
    const self = `Flows.Test${this.flowCount + 1}`;
    const uuid = await this.launch(this.flow([task("s", self)]), {}, "alice");
    const tree = (await WorkflowInstance.query(`flowId = '${self}'`)).results as WorkflowInstance[];
    assert.strictEqual((await this.instance(uuid)).error?.code, "TreeLimit");
    assert.deepStrictEqual(tree.map(i => i.depth ?? 0).sort(), [0, 1, 2, 3]);
    assert.ok(tree.every(i => i.uuid === uuid || i.root === uuid));
  }

  @test
  async finishedFlowsDoNotCount() {
    this.service.getParameters().maxDescendants = 3;
    this.service.getParameters().maxDepth = 2;
    // A flow that launches its successor and ends
    const next = `Flows.Test${this.flowCount + 1}`;
    const turn = await this.launch(this.flow([task("s", "Workflow.Start", { lit: { flow: next } })]), {}, "alice");
    const turns = async () => (await WorkflowInstance.query(`flowId = '${next}'`)).results as WorkflowInstance[];
    for (let i = 0; i < 20; i++) await this.service["tick"]();
    const chain = await turns();
    assert.strictEqual(chain.length, 21);
    assert.ok(chain.every(i => !i.error && (i.uuid === turn || i.root === turn)));
    await this.service["cancelTree"](chain.find(i => i.status !== "SUCCESS")!.uuid);
    // A loop of children, awaited then started
    const child = this.flow([{ kind: "return", id: "c", value: { lit: 1 } }]);
    const items = { lit: [1, 2, 3, 4, 5, 6, 7, 8] };
    const loop = this.flow([
      {
        kind: "forOf",
        id: "f",
        item: "i",
        items,
        body: [task("f/a", child.id), task("f/s", "Workflow.Start", { lit: { flow: child.id } })]
      }
    ]);
    const uuid = await this.launch(loop, {}, "alice");
    await this.drain();
    assert.strictEqual((await this.instance(uuid)).status, "SUCCESS");
    assert.strictEqual((await WorkflowInstance.query(`flowId = '${child.id}'`)).results.length, 16);
  }

  @test
  async aFailureOfTheStoreIsNotTheErrorOfTheStep() {
    const child = this.flow([{ kind: "return", id: "c", value: { lit: 1 } }]);
    const parent = this.flow([task("p", child.id, { lit: {} }, "r"), { kind: "return", id: "r", value: { var: "r" } }]);
    const { maxDescendants } = this.service.getParameters();
    this.service.getParameters().maxDescendants = 0;
    const count = vi.spyOn(WorkflowInstance, "count").mockRejectedValueOnce(new Error("connection lost"));
    await assert.rejects(() => this.launch(parent, {}, "alice"), /connection lost/);
    count.mockRestore();
    this.service.getParameters().maxDescendants = maxDescendants;
    const [instance] = (await WorkflowInstance.query(`flowId = '${parent.id}'`)).results as WorkflowInstance[];
    assert.strictEqual(instance.status, "RUNNING");
    await WorkflowInstance.ref(instance.uuid).patch({ updatedAt: 1 } as any);
    await this.service["sweep"]();
    await this.drain();
    assert.strictEqual((await this.instance(instance.uuid)).output, 1);
  }

  @test
  async theStoreIsScannedOnceTheLimitCanBeReached() {
    this.service.getParameters().maxDescendants = 2;
    const child = this.flow([{ kind: "return", id: "c", value: { lit: 1 } }]);
    const count = vi.spyOn(WorkflowInstance, "count");
    const tasks = ["a", "b"].map(id => task(id, child.id));
    const uuid = await this.launch(this.flow(tasks), {}, "alice");
    assert.strictEqual((await this.instance(uuid)).status, "SUCCESS");
    assert.strictEqual(count.mock.calls.length, 0);
    assert.ok(!("descendants" in (await this.instance(uuid)).toDTO()));
    await this.launch(this.flow([...tasks, task("c", child.id)]), {}, "alice");
    assert.strictEqual(count.mock.calls.length, 1);
    // The first instance was removed: nothing else tells how many run
    const orphan = await this.launch(
      this.flow([task("s", "Workflow.Start", { lit: { flow: child.id } })]),
      {},
      "alice"
    );
    await WorkflowInstance.ref(orphan).patch({ root: "removed" } as any);
    await this.drain();
    assert.strictEqual(count.mock.calls.length, 2);
    count.mockRestore();
  }

  @test
  async anotherAttemptFindsTheChild() {
    const child = this.flow([]);
    const uuid = await this.launch(this.flow([task("a", "Workflow.Start", { lit: { flow: child.id } })]), {}, "alice");
    const [row] = await this.tasks(uuid);
    await this.drain();
    await this.service["runTask"](row, await this.instance(uuid), new AbortController());
    assert.strictEqual((await WorkflowInstance.query(`flowId = '${child.id}'`)).results.length, 1);
  }

  @test
  async anApplicationMayLaunch() {
    const child = this.flow([{ kind: "return", id: "c/ret", value: { lit: 1 } }]);
    const def = this.flow([
      task("a/child", child.id, { lit: {} }),
      task("a/who", "FlowTest.WhoAmI", { lit: {} }, "me"),
      { kind: "return", id: "a/ret", value: { var: "me" } }
    ]);
    const ctx = new SimpleOperationContext();
    const session = new Session();
    session.loginApplication({ principal: "ci", issuer: "https://issuer", subject: "job" });
    ctx.setSession(session);
    ctx.setInput(Buffer.from("{}"));
    await ctx.init();
    await callOperation(ctx, def.id);
    const { uuid } = JSON.parse(ctx.getOutput());
    await this.drain();
    const instance = await this.instance(uuid);
    assert.deepStrictEqual({ ...instance.launcher }, { application: "ci" });
    assert.strictEqual(instance.status, "SUCCESS");
    assert.strictEqual(instance.output ?? undefined, undefined);
  }

  @test
  async allowExcludesTheLauncher() {
    const uuid = await this.launch(this.waiting({ allow: { lit: ["boss"] } }), { order: "o1" }, "alice");
    assert.deepStrictEqual(await this.signal("alice", "paid", "o1", 1), { delivered: 0 });
    // Nor with a signal sent before the wait
    const next = await this.launch(this.waiting({ allow: { lit: ["boss"] } }), { order: "o1" }, "alice");
    assert.strictEqual((await this.instance(next)).status, "WAITING");
    await this.signal("boss", "paid", "o1", 2, { instance: uuid });
    assert.strictEqual((await this.instance(uuid)).output, 2);
    // A list that is missing does not open the wait to the launcher
    for (const allow of [{ var: "unknown" }, { lit: "alice" }, { lit: [null] }]) {
      const closed = await this.launch(this.waiting({ allow }), { order: "o2" }, "alice");
      assert.deepStrictEqual((await this.tasks(closed))[0].allow, []);
      assert.deepStrictEqual(await this.signal("alice", "paid", "o2", 1), { delivered: 0 });
      assert.strictEqual((await this.signal(undefined, "paid", "o2", 3, { launcher: "alice" })).delivered, 1);
      assert.strictEqual((await this.instance(closed)).output, 3);
    }
  }

  @test
  async launcherReadsStateOutputAndSteps() {
    const def = this.flow([
      task("o/sys", "FlowTest.WhoAmI", { lit: { apiKey: "LITERAL" } }, "s", { useSystem: true }),
      task("o/add", "FlowTest.Add", { obj: { a: { lit: 1 }, b: { lit: 2 }, c: { var: "s" } } }, "sum"),
      { kind: "return", id: "o/ret", value: { var: "sum" } }
    ]);
    const uuid = await this.launch(def, {}, "alice");
    await this.drain();
    const instance = await this.instance(uuid);
    const ctx = await this.userContext("alice", { uuid });
    ctx.write(await loadModelForAction(WorkflowInstance, uuid, ctx, "get"));
    const read = JSON.parse(ctx.getOutput());
    assert.strictEqual(read.status, "SUCCESS");
    assert.strictEqual(read.output, 3);
    assert.deepStrictEqual(read.steps, [
      { key: "o/sys@", operation: "FlowTest.WhoAmI", status: "SUCCESS", at: instance.journal["o/sys@"].at },
      { key: "o/add@", operation: "FlowTest.Add", status: "SUCCESS", at: instance.journal["o/add@"].at }
    ]);
    for (const hidden of ["definition", "journal", "input"]) assert.ok(!(hidden in read), hidden);
    for (const row of await this.tasks(uuid)) {
      const dto = row.toDTO();
      assert.strictEqual(dto.status, "SUCCESS");
      for (const hidden of ["input", "output", "options", "owner", "leaseUntil"]) assert.ok(!(hidden in dto), hidden);
    }
    // Nor through the rows a query matches
    for (const [model, field] of [
      [WorkflowInstance, "journal.x"],
      [WorkflowInstance, "input.x"],
      [WorkflowInstance, "error.message"],
      [WorkflowTask, "output"],
      [WorkflowTask, "error.message"]
    ] as [any, string][]) {
      await assert.rejects(() => queryModelWithPermissions(model, `${field} = 'system'`, ctx), /Unknown field/);
    }
    // The server code reads everything
    assert.strictEqual(instance.journal["o/sys@"]["result"], "system");
    assert.deepStrictEqual((new WorkflowInstance() as any).toDTO().steps, []);
  }

  @test
  async stepsAreInOrderAndErrorsOfTheSystemHaveNoMessage() {
    const failing = (options?: any) => this.flow([task("e/fail", "FlowTest.Fail", { lit: {} }, undefined, options)]);
    const read = async (uuid: string) => (await this.instance(uuid)).toDTO();
    const own = await this.launch(failing(), {}, "alice");
    const system = failing({ useSystem: true });
    const hidden = await this.launch(system, {}, "alice");
    // Through a child flow, and an error thrown again
    const parent = this.flow([
      {
        kind: "try",
        id: "p/try",
        body: [task("p/child", system.id, { lit: {} })],
        catchVar: "e",
        catch: [{ kind: "throw", id: "p/throw", value: { var: "e" } }]
      }
    ]);
    const nested = await this.launch(parent, {}, "alice");
    await this.drain();
    const dto = await read(own);
    assert.deepStrictEqual(dto.error, { code: "Error", operation: "FlowTest.Fail" });
    assert.strictEqual(dto.errorMessage, "boom");
    assert.deepStrictEqual(
      dto.steps.map(s => s.status),
      ["ERROR"]
    );
    for (const uuid of [hidden, nested]) {
      const res = await read(uuid);
      assert.strictEqual(res.status, "ERROR");
      assert.strictEqual(res.error?.code, "Error");
      assert.ok(!JSON.stringify(res).includes("boom"));
      for (const row of await this.tasks(uuid)) assert.ok(!JSON.stringify(row.toDTO()).includes("boom"));
    }
    // Errors stored before they were marked: hidden when the step ran as the system, or when nothing tells
    const boom = { code: "Error", message: "boom", operation: "FlowTest.Fail" };
    const shown = (stmt: any, options?: any, entry: any = boom) => {
      const instance = new WorkflowInstance();
      const definition = { body: [{ kind: "task", id: "a", ...stmt }], options };
      Object.assign(instance, { definition, journal: { "a@": { error: entry }, "b@": { result: 1 } }, error: boom });
      return (instance.toDTO() as any).errorMessage;
    };
    const fail = { operation: "FlowTest.Fail" };
    assert.strictEqual(shown(fail), "boom");
    assert.strictEqual(shown({ ...fail, options: { useSystem: true } }), undefined);
    assert.strictEqual(shown(fail, { useSystem: true }), undefined);
    assert.strictEqual(shown({ ...fail, options: { useSystem: false } }, { useSystem: true }), "boom");
    assert.strictEqual(shown({ operation: system.id }), undefined);
    assert.strictEqual(shown({ id: "removed" }), undefined);
    assert.strictEqual(shown({ operation: system.id }, {}, { ...boom, system: false }), "boom");
    for (const [options, message] of [
      [{ useSystem: true }, undefined],
      [{}, "boom"]
    ] as const) {
      const row = new WorkflowTask();
      Object.assign(row, { operation: "FlowTest.Fail", options, error: boom });
      assert.strictEqual((row.toDTO() as any).errorMessage, message);
    }
    // Entries of older versions of the engine
    const old = new WorkflowInstance();
    Object.assign(old, {
      definition: { body: [] },
      journal: { "a@": { result: 1, at: 2 }, "b@": { result: 1 }, "c@": { result: 1, at: 1 } }
    });
    assert.deepStrictEqual(
      old.toDTO().steps.map((s: any) => s.key),
      ["b@", "c@", "a@"]
    );
  }

  @test
  async signedInUserUnlessPublic() {
    const body: Stmt[] = [{ kind: "return", id: "z/ret", value: { lit: 1 } }];
    const code = this.flow(body);
    const stored = await this.save({ body });
    await assert.rejects(() => this.launchAnonymous(code.id), /authenticated/);
    await assert.rejects(() => this.launchAnonymous(stored.name), /authenticated/);
    assert.strictEqual((await WorkflowInstance.query("")).results.length, 0);
    const open = this.flow(body, [], { public: true });
    assert.strictEqual((await this.instance(await this.launchAnonymous(open.id))).output, 1);
    // A change of `public` alone applies at once
    await assert.rejects(() => this.save({ public: "false" }), /public must be a boolean/);
    await this.asAdmin(() => Workflow.ref(stored.uuid).patch({ public: true } as any) as Promise<any>);
    await this.launchAnonymous(stored.name);
    await this.asAdmin(() => Workflow.ref(stored.uuid).patch({ public: false } as any) as Promise<any>);
    await assert.rejects(() => this.launchAnonymous(stored.name), /authenticated/);
    // A public flow does not open the flows it starts
    const parent = this.flow([task("p/child", code.id, { lit: {} })], [], { public: true });
    assert.strictEqual((await this.instance(await this.launchAnonymous(parent.id))).error?.code, "Forbidden");
    const method = () => {};
    assert.strictEqual(Public()(method, undefined as any), method);
  }

  @test
  async instanceHasOneBudgetOfSteps() {
    const items = { lit: Array(100).fill(0) };
    const loop = (id: string, body: Stmt[]): Stmt => ({ kind: "forOf", id, item: id, items, body });
    const wf = await this.save({ body: [loop("a", [loop("b", [loop("c", [])])])] });
    let uuid = await this.launch(this.service.getFlow(wf.name)!, {}, "alice");
    assert.strictEqual((await this.instance(uuid)).error?.code, "StepLimit");
    // The steps before a task count after it
    this.service.getParameters().maxSteps = 150;
    const half = (id: string) => loop(id, []);
    const def = this.flow([half("a"), task("f/A", "FlowTest.Add", { lit: { a: 1, b: 1 } }), half("b")]);
    uuid = await this.launch(def, {}, "alice");
    await this.drain();
    assert.strictEqual(this.ops.calls.add, 1);
    assert.strictEqual((await this.instance(uuid)).error?.code, "StepLimit");
  }

  @test
  async whatIsStoredIsMeasured() {
    const limit = 2000;
    this.service.getParameters().maxContextSize = limit;
    const doubling: any[] = [{ kind: "assign", id: "x", name: "x", value: { lit: ["0123456789"] } }];
    for (let i = 0; i < 20; i++) {
      doubling.push({ kind: "assign", id: `x${i}`, name: "x", value: { arr: [{ var: "x" }, { var: "x" }] } });
    }
    const wf = await this.save({ body: [...doubling, { kind: "return", id: "r", value: { var: "x" } }] });
    const text = "é".repeat(limit / 2);
    const large = [
      this.service.getFlow(wf.name)!,
      // Bytes, not characters
      this.flow([{ kind: "return", id: "r", value: { lit: text } }]),
      this.flow([{ kind: "throw", id: "t", value: { lit: text } }]),
      this.flow([task("f/A", "FlowTest.Add", { obj: { a: { lit: text } } })]),
      // The output with the journal
      this.flow([
        task("f/big", "FlowTest.Big", { lit: {} }, "b"),
        { kind: "return", id: "r", value: { arr: [{ var: "b" }, { var: "b" }, { var: "b" }] } }
      ])
    ];
    for (const def of large) {
      const uuid = await this.launch(def, {}, "alice");
      await this.drain();
      const instance = await this.instance(uuid);
      assert.strictEqual(instance.error?.code, "ContextTooLarge");
      assert.ok(Buffer.byteLength(JSON.stringify([instance.input, instance.journal, instance.output])) < limit);
    }
    await assert.rejects(() => this.launch(this.flow([], ["x"]), { x: text }, "alice"), /over 2000/);
    // A result refused by the instance is not kept on the row of the task
    this.service.getParameters().maxContextSize = 100;
    const uuid = await this.launch(this.flow([task("f/big", "FlowTest.Big")]), {}, "alice");
    await this.drain();
    const [row] = await this.tasks(uuid);
    assert.strictEqual(row.status, "CANCELLED");
    assert.strictEqual(row.output ?? undefined, undefined);
  }
}
