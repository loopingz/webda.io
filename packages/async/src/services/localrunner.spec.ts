import { suite, test } from "@webda/test";
import * as assert from "assert";
import { EventEmitter } from "node:events";
import { nextTick } from "node:process";
import { spy, stub } from "sinon";
import { AsyncTest } from "../../test/fixture.js";
import { AsyncAction } from "../asyncaction.model.js";
import { LocalRunner, LocalRunnerParameters } from "./localrunner.service.js";
import { Runner } from "./runner.service.js";

/**
 * Runner without implementation
 */
class FakeRunner extends Runner {
  /**
   * @returns never
   */
  launchAction(): Promise<any> {
    throw new Error("Method not implemented.");
  }
}

/**
 * Fake child process
 */
class FakeChildProcess extends EventEmitter {
  pid: number = 666;
  stdout: EventEmitter = new EventEmitter();
  stderr: EventEmitter = new EventEmitter();

  send(type: string, ...args: any[]) {
    this.emit(type, ...args);
  }
}

@suite
class LocalRunnerTest extends AsyncTest {
  /**
   * Create a LocalRunner
   * @param params - the parameters
   * @returns the runner
   */
  newRunner(params: any = {}): LocalRunner {
    return new LocalRunner("runner", new LocalRunnerParameters().load(params));
  }

  @test
  async spawnsWithDefaultAndExplicitOptions() {
    const runner = await this.addService(LocalRunner, {});
    for (const options of [undefined, { stdio: "ignore" as const }]) {
      const child = runner.spawn(process.execPath, ["-e", "process.exit(0)"], options);
      assert.strictEqual(
        await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", resolve);
        }),
        0
      );
    }
  }

  /**
   * Create a stored action
   * @returns the action
   */
  async newAction(): Promise<AsyncAction> {
    return new AsyncAction({ status: "STARTING", logs: [] }).save();
  }

  @test
  cov() {
    const empty = this.newRunner();
    assert.deepStrictEqual(empty.getParameters().options, { env: {} });
    const runner = this.newRunner({ actions: ["plop"], options: { env: { OK: "test" } } });
    assert.strictEqual(runner.handleType("plop"), true);
    assert.strictEqual(runner.handleType("plop2"), false);
    assert.strictEqual(runner.runsInWorker(), false);
    const fake = new FakeRunner("fake", new LocalRunnerParameters().load({}));
    assert.deepStrictEqual(fake.getParameters().actions, []);
    assert.strictEqual(fake.handleType("plop"), false);
    // Parameters set without going through load
    fake.getParameters().actions = undefined;
    assert.strictEqual(fake.handleType("plop"), false);
  }

  getJobInfo(action: AsyncAction) {
    return {
      JOB_HOOK: "",
      JOB_ID: action.uuid,
      JOB_ORCHESTRATOR: "test",
      JOB_SECRET_KEY: action.__secretKey
    };
  }

  @test
  async launchAction() {
    const runner = this.newRunner();
    // @ts-expect-error
    const spawn = stub(runner, "spawn").returns(Object.assign(new FakeChildProcess(), { pid: "fake" }));
    try {
      const action = await this.newAction();

      const job = await runner.launchAction(action, this.getJobInfo(action));

      assert.strictEqual(spawn.calledOnce, true);
      assert.strictEqual(job.pid, "fake");
      await action.refresh();
      assert.strictEqual(action.status, "STARTING");
      runner.getParameters().args = ["test"];
      await runner.launchAction(action, this.getJobInfo(action));
    } finally {
      spawn.restore();
    }
  }

  @test
  async startedProcessIsNotLaunchedAgain() {
    const child = new FakeChildProcess();
    const runner = this.newRunner({ autoStatus: true });
    // @ts-expect-error
    stub(runner, "spawn").returns(child);
    const log = stub(runner, "log");
    const action = await this.newAction();
    const patch = stub(action.getRepository(), "patch").rejects(new Error("store unavailable"));
    try {
      const job = await runner.launchAction(action, this.getJobInfo(action));
      assert.strictEqual(job.pid, 666);
      child.emit("exit", 0);
      await this.sleep(10);
    } finally {
      patch.restore();
    }
    const errors = log.getCalls().filter(c => c.args[0] === "ERROR");
    assert.deepStrictEqual(
      errors.map(c => c.args[3]),
      ["cannot save the status RUNNING", "cannot save the status SUCCESS"]
    );
    // The process ends before its first status is saved
    const launched = runner.launchAction(action, this.getJobInfo(action));
    child.emit("exit", 0);
    await launched;
    await this.sleep(10);
    await action.refresh();
    assert.strictEqual(action.status, "SUCCESS");
  }

  @test
  async launchMissingCommand() {
    const runner = await this.addService(LocalRunner, { command: "webda-command-that-does-not-exist" });
    const spawn = spy(runner, <any>"spawn");
    const action = await this.newAction();
    await assert.rejects(() => runner.launchAction(action, this.getJobInfo(action)), /Cannot run webda-command-that/);
    // The process reports its error later: it must have a listener
    const child = <EventEmitter>(<any>spawn.firstCall.returnValue);
    assert.strictEqual(child.listenerCount("error"), 1);
    await new Promise(resolve => child.once("error", resolve));
  }

  @test
  async launchActionAutoStatus() {
    const child = new FakeChildProcess();
    const runner = this.newRunner({ autoStatus: true });
    // @ts-expect-error
    const spawn = stub(runner, "spawn").returns(child);
    try {
      const action = await this.newAction();

      const job = await runner.launchAction(action, this.getJobInfo(action));

      assert.strictEqual(spawn.calledOnce, true);
      assert.strictEqual(job.pid, 666);

      await action.refresh();
      assert.strictEqual(action.status, "RUNNING");
      assert.deepStrictEqual(action.logs, []);
      child.stdout.emit("data", "stdout output");
      child.stderr.emit("data", "stderr output");
      await new Promise(resolve => nextTick(resolve));
      await this.sleep(10);
      await action.refresh();
      assert.strictEqual(action.status, "RUNNING");
      assert.deepStrictEqual(action.logs, ["stdout output", "stderr output"]);
      child.emit("exit", 1);
      await new Promise(resolve => nextTick(resolve));
      await action.refresh();
      assert.strictEqual(action.status, "ERROR");
      child.emit("exit", 0);
      await new Promise(resolve => nextTick(resolve));
      await action.refresh();
      assert.strictEqual(action.status, "SUCCESS");
    } finally {
      spawn.restore();
    }
  }

  @test
  async logChunkPersistFailureIsLogged() {
    const child = new FakeChildProcess();
    const runner = this.newRunner({ autoStatus: true });
    // @ts-expect-error
    const spawn = stub(runner, "spawn").returns(child);
    const log = stub(runner, "log");
    const action = await this.newAction();
    const upsert = stub(action.getRepository(), "upsertItemToCollection");
    upsert.onFirstCall().rejects(new Error("log write failed"));
    upsert.callThrough();
    try {
      await runner.launchAction(action, this.getJobInfo(action));
      child.stdout.emit("data", "lost chunk");
      child.stdout.emit("data", "kept chunk");
      await this.sleep(20);
      await action.refresh();
      assert.deepStrictEqual(action.logs, ["kept chunk"]);
      assert.ok(log.getCalls().some(c => c.args[0] === "WARN" && c.args[3] === "failed to persist log chunk"));
    } finally {
      upsert.restore();
      log.restore();
      spawn.restore();
    }
  }
}
