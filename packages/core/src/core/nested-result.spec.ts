import { suite, test } from "@webda/test";
import * as assert from "assert";
import { WebdaApplicationTest } from "../test/index.js";
import { TestApplication } from "../test/objects.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { OperationContext } from "../contexts/operationcontext.js";
import { useContext } from "../contexts/execution.js";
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
      written: 0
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
