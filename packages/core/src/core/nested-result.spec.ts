import { suite, test } from "@webda/test";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import * as assert from "assert";
import { WebdaApplicationTest } from "../test/index.js";
import { TestApplication } from "../test/objects.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { OperationContext } from "../contexts/operationcontext.js";
import { runAsSystem, useContext } from "../contexts/execution.js";
import { useApplication } from "../application/hooks.js";
import { callOperation, registerOperation, type CallOperationOptions } from "./operations.js";

/**
 * Service whose `outer` operation calls another one the way the test says
 */
class NestingService extends Service {
  /** The operation `outer` calls */
  inner = "Nest.Inner";
  /** The options of the nested call */
  options: (taken: unknown[]) => CallOperationOptions = () => ({});
  /** The context of the nested call, the one of the caller by default */
  context?: OperationContext;
  /** What the nested calls handed to `takeResult` */
  taken: unknown[] = [];
  /** Number of times the method of `Nest.Write` ran */
  written = 0;

  static createConfiguration(params: any) {
    return new ServiceParameters().load(params);
  }

  static filterParameters(params: any) {
    return params;
  }

  async outer(): Promise<unknown> {
    await callOperation(this.context ?? useContext<OperationContext>(), this.inner, this.options(this.taken));
    return { from: "outer" };
  }

  async delegate(): Promise<void> {
    await callOperation(useContext<OperationContext>(), this.inner, { writeResult: true });
  }

  async read(): Promise<unknown> {
    return { from: "inner" };
  }

  /** What each `Nest.Slow*` operation read on its context, before and after it waited */
  seen: { [operationId: string]: unknown[] } = {};
  /** Resolved once both `Nest.Slow*` operations run */
  bothStarted?: { count: number; promise: Promise<void>; resolve: () => void };

  async both(): Promise<unknown> {
    const context = useContext<OperationContext>();
    let resolve: () => void;
    const promise = new Promise<void>(done => (resolve = done));
    this.bothStarted = { count: 0, promise, resolve };
    // What the operation keeps on its context is not cleared by the ones it calls
    context.setExtension("event", "kept");
    await Promise.all([callOperation(context, "Nest.SlowA"), callOperation(context, "Nest.SlowB")]);
    // A call made once both returned is still one of this operation
    await callOperation(context, "Nest.Inner");
    return {
      from: context.getExtension("operation"),
      context: context.getExtension("operationContext"),
      event: context.getExtension("event")
    };
  }

  async slow(): Promise<unknown> {
    const context = useContext<OperationContext>();
    const operationId = context.getExtension<string>("operation");
    const read = () => [context.getExtension("operation"), context.getExtension("operationContext").name];
    this.seen[operationId] = read();
    if (++this.bothStarted.count === 2) this.bothStarted.resolve();
    await this.bothStarted.promise;
    this.seen[operationId].push(...read());
    return { from: operationId };
  }

  async quiet(): Promise<void> {
    await callOperation(useContext<OperationContext>(), this.inner, this.options(this.taken));
  }

  async throughSystem(): Promise<void> {
    await runAsSystem(() => callOperation(useContext<OperationContext>(), "Nest.Relay", { takeResult: () => {} }));
  }

  async relay(): Promise<unknown> {
    await callOperation(this.context, "Nest.Inner");
    return { from: "relay" };
  }

  async write(): Promise<unknown> {
    this.written++;
    return { from: "write" };
  }

  async *stream(): AsyncGenerator<string> {
    yield "a";
    yield "b";
  }
}

/**
 * An operation called by another one on the context of its caller does not answer for it
 */
@suite
class NestedOperationResultTest extends WebdaApplicationTest {
  getTestConfiguration() {
    return { services: { Nest: { type: "NestingService" } } };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    app.addModda("Webda/NestingService", NestingService);
  }

  async beforeEach() {
    await super.beforeEach();
    for (const [id, method, extra] of [
      ["Nest.Outer", "outer", {}],
      ["Nest.Delegate", "delegate", {}],
      ["Nest.Inner", "read", {}],
      ["Nest.Both", "both", { context: { name: "both" } }],
      ["Nest.SlowA", "slow", { context: { name: "a" } }],
      ["Nest.SlowB", "slow", { context: { name: "b" } }],
      ["Nest.Quiet", "quiet", {}],
      ["Nest.ThroughSystem", "throughSystem", {}],
      ["Nest.Relay", "relay", {}],
      ["Nest.Write", "write", {}],
      ["Nest.Stream", "stream", { generator: true }]
    ] as const) {
      registerOperation(id, { service: "Nest", method, input: "void", output: "void", ...extra } as any);
    }
    useApplication().getConfiguration().parameters.dryRun = { enforce: ["Nest.Write"] };
    Object.assign(this.service, {
      inner: "Nest.Inner",
      options: () => ({}),
      context: undefined,
      taken: [],
      written: 0,
      seen: {}
    });
  }

  async afterEach() {
    delete useApplication().getConfiguration().parameters.dryRun;
    await super.afterEach();
  }

  /**
   * @returns the service of the test
   */
  get service(): NestingService {
    return this.getService<NestingService>("Nest");
  }

  /**
   * @param operationId - the operation
   * @returns what the call wrote on its context
   */
  async call(operationId: string): Promise<unknown> {
    const ctx = new OperationContext();
    await ctx.init();
    await callOperation(ctx, operationId);
    const output = ctx.getOutput();
    return output === undefined ? undefined : JSON.parse(output);
  }

  @test
  async theCallerAnswersForItself() {
    assert.deepStrictEqual(await this.call("Nest.Outer"), { from: "outer" });
    assert.deepStrictEqual(this.service.taken, []);
  }

  @test
  async theNestedResultGoesToTakeResult() {
    this.service.options = taken => ({ takeResult: result => taken.push(result) });
    assert.deepStrictEqual(await this.call("Nest.Outer"), { from: "outer" });
    assert.deepStrictEqual(this.service.taken, [{ from: "inner" }]);
  }

  @test
  async theNestedResultIsWrittenWhenAsked() {
    assert.deepStrictEqual(await this.call("Nest.Delegate"), { from: "inner" });
  }

  @test
  async aNestedDryCallWritesNothing() {
    this.service.inner = "Nest.Write";
    assert.deepStrictEqual(await this.call("Nest.Outer"), { from: "outer" });
    this.service.options = taken => ({ takeResult: result => taken.push(result) });
    assert.deepStrictEqual(await this.call("Nest.Outer"), { from: "outer" });
    assert.deepStrictEqual(this.service.taken, [{ dryRun: true, operationId: "Nest.Write", arguments: [] }]);
    // Asked to answer for its caller, it answers what a dry call answers
    assert.deepStrictEqual(await this.call("Nest.Delegate"), {
      dryRun: true,
      operationId: "Nest.Write",
      arguments: []
    });
    assert.strictEqual(this.service.written, 0);
  }

  @test
  async aDryCallHandsItsReportToTakeResult() {
    const ctx = new OperationContext();
    await ctx.init();
    const taken: unknown[] = [];
    await callOperation(ctx, "Nest.Write", { takeResult: (result, info) => void taken.push(result, info) });
    // The caller is told that it is a report, not what the method returns
    assert.deepStrictEqual(taken, [{ dryRun: true, operationId: "Nest.Write", arguments: [] }, { dryRun: true }]);
    assert.strictEqual(ctx.getOutput(), undefined);
    assert.strictEqual(this.service.written, 0);
  }

  @test
  async concurrentNestedCallsKeepTheirOwnState() {
    assert.deepStrictEqual(await this.call("Nest.Both"), {
      from: "Nest.Both",
      context: { name: "both" },
      event: "kept"
    });
    assert.deepStrictEqual(this.service.seen, {
      "Nest.SlowA": ["Nest.SlowA", "a", "Nest.SlowA", "a"],
      "Nest.SlowB": ["Nest.SlowB", "b", "Nest.SlowB", "b"]
    });
  }

  /**
   * @param fn - what to run
   * @returns the warnings about a dropped result logged meanwhile
   */
  async droppedResults(fn: () => Promise<unknown>): Promise<string[]> {
    const logger = new MemoryLogger(useWorkerOutput(), "WARN");
    try {
      await fn();
    } finally {
      logger.close();
    }
    return logger
      .getLogs()
      .map(message => JSON.stringify(message))
      .filter(line => line.includes("drops the result of"));
  }

  @test
  async anAnswerLostInANestedCallIsReportedOnce() {
    const logs = await this.droppedResults(async () => {
      assert.strictEqual(await this.call("Nest.Quiet"), undefined);
      assert.strictEqual(await this.call("Nest.Quiet"), undefined);
    });
    assert.strictEqual(logs.length, 1);
    assert.match(logs[0], /Operation Nest\.Quiet answers nothing and drops the result of Nest\.Inner.*writeResult/);
    // A dry report that went nowhere is one too
    this.service.inner = "Nest.Write";
    const dry = await this.droppedResults(() => this.call("Nest.Quiet"));
    assert.strictEqual(dry.length, 1);
    assert.match(dry[0], /drops the result of Nest\.Write/);
  }

  @test
  async aResultThatIsUsedIsNotReported() {
    const logs = await this.droppedResults(async () => {
      // The caller answers
      await this.call("Nest.Outer");
      // The caller reads the result
      this.service.inner = "Nest.Read2";
      registerOperation("Nest.Read2", { service: "Nest", method: "read", input: "void", output: "void" } as any);
      this.service.options = taken => ({ takeResult: result => taken.push(result) });
      await this.call("Nest.Quiet");
    });
    assert.deepStrictEqual(logs, []);
  }

  @test
  async aCallThroughAnotherContextIsStillNested() {
    const ctx = new OperationContext();
    await ctx.init();
    this.service.context = ctx;
    const logs = await this.droppedResults(() => callOperation(ctx, "Nest.ThroughSystem"));
    // Nest.Inner ran on the context of Nest.ThroughSystem, two calls below it: it did not answer for it
    assert.strictEqual(ctx.getOutput(), undefined);
    assert.strictEqual(logs.length, 1);
    assert.match(logs[0], /Operation Nest\.ThroughSystem answers nothing and drops the result of Nest\.Inner/);
  }

  @test
  async aNestedStreamNeedsAContextToWriteOn() {
    this.service.inner = "Nest.Stream";
    await assert.rejects(() => this.call("Nest.Outer"), /Nest\.Stream streams its result.*writeResult/);
    const ctx = new OperationContext();
    await ctx.init();
    await callOperation(ctx, "Nest.Delegate");
    assert.strictEqual(ctx.getOutput(), "ab");
  }

  @test
  async aCallWithAnotherContextWritesOnThatContext() {
    const other = new OperationContext();
    await other.init();
    this.service.context = other;
    assert.deepStrictEqual(await this.call("Nest.Outer"), { from: "outer" });
    assert.deepStrictEqual(JSON.parse(other.getOutput()), { from: "inner" });
  }
}
