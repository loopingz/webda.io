import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpContext } from "../contexts/httpcontext.js";
import { emitCoreEvent } from "../events/events.js";
import { WebdaApplicationTest } from "../test/index.js";
import { TestApplication } from "../test/objects.js";
import { RequestProfiler, type ProfilerSession } from "./requestprofiler.service.js";

/**
 * A profiler that records nothing: the profiler of V8 would disturb the coverage of the tests. The real one is
 * exercised in `requestprofiler-v8.spec.ts`
 */
class RecordedProfiler extends RequestProfiler {
  commands: string[] = [];

  protected newSession(): ProfilerSession {
    const commands = this.commands;
    return {
      connect: () => void commands.push("connect"),
      disconnect: () => void commands.push("disconnect"),
      post: async (method: string) => {
        commands.push(method);
        return { profile: { nodes: [{ id: 1 }], startTime: 1, endTime: 2 } };
      }
    } as ProfilerSession;
  }
}

@suite
class RequestProfilerTest extends WebdaApplicationTest {
  folder: string;
  profilers: RecordedProfiler[] = [];

  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/RequestProfiler", RecordedProfiler);
  }

  async beforeEach(): Promise<void> {
    await super.beforeEach();
    this.folder = mkdtempSync(join(tmpdir(), "webda-profiles-"));
  }

  async afterEach(): Promise<void> {
    for (const profiler of this.profilers.splice(0)) await profiler.stop();
    rmSync(this.folder, { recursive: true, force: true });
    await super.afterEach();
  }

  /**
   * @param params - the parameters of the profiler
   * @returns a started profiler
   */
  async profiler(params: any = {}): Promise<RecordedProfiler> {
    const profiler = this.registerService(
      new RecordedProfiler("Profiler", { token: "s3cret", folder: this.folder, ...params } as any)
    );
    this.profilers.push(profiler);
    profiler.resolve();
    await profiler.init();
    return profiler;
  }

  /**
   * @param headers - the headers of the request
   * @returns the context of a request
   */
  request(headers: Record<string, string> = {}) {
    return this.newWebContext<any>(new HttpContext("test.webda.io", "GET", "/work", "https", 443, headers));
  }

  /**
   * Run a request from its start to its result
   * @param context - the request
   * @param work - what the request does
   * @returns the identifier of its profile, if any
   */
  async run(context: any, work: () => unknown = () => {}): Promise<string | undefined> {
    emitCoreEvent("Webda.Request", { context });
    await work();
    emitCoreEvent("Webda.Result", { context });
    return context.getResponseHeaders()["x-webda-profile-id"];
  }

  @test
  async profilesTheRequestThatAsks() {
    const profiler = await this.profiler();
    // Without the header, or with another token, nothing is recorded
    assert.strictEqual(await this.run(await this.request()), undefined);
    assert.strictEqual(await this.run(await this.request({ "x-webda-profile": "guess" })), undefined);
    assert.strictEqual(await this.run(await this.request({ "x-webda-profile": "s3cre" })), undefined);

    const asked = await this.request({ "x-webda-profile": "s3cret" });
    const id = await this.run(asked, async () => {
      // Another request that asks meanwhile is told that the profiler is busy, and its end changes nothing
      const other = await this.request({ "x-webda-profile": "s3cret" });
      assert.strictEqual(await this.run(other), undefined);
      assert.strictEqual(other.getResponseHeaders()["x-webda-profile"], "busy");
    });
    assert.match(id!, /^[0-9a-f-]{36}$/);
    await profiler.flush();
    assert.deepStrictEqual(readdirSync(this.folder), [`${id}.cpuprofile`]);
    const profile = JSON.parse(readFileSync(join(this.folder, `${id}.cpuprofile`), "utf8"));
    assert.deepStrictEqual(profile, { nodes: [{ id: 1 }], startTime: 1, endTime: 2 });
    assert.deepStrictEqual(profiler.commands, [
      "connect",
      "Profiler.enable",
      "Profiler.start",
      "Profiler.stop",
      "disconnect"
    ]);

    // The next one is recorded too
    const next = await this.run(await this.request({ "x-webda-profile": "s3cret" }));
    await profiler.flush();
    assert.deepStrictEqual(readdirSync(this.folder).sort(), [`${id}.cpuprofile`, `${next}.cpuprofile`].sort());
  }

  @test
  async withoutTokenNothingIsProfiled() {
    const profiler = await this.profiler({ token: undefined });
    assert.strictEqual(await this.run(await this.request({ "x-webda-profile": "" })), undefined);
    assert.strictEqual(await this.run(await this.request({ "x-webda-profile": "undefined" })), undefined);
    await profiler.flush();
    assert.deepStrictEqual(readdirSync(this.folder), []);
  }

  @test
  async aRequestThatLastsIsSavedAndSoIsTheOneRunningAtTheStop() {
    const profiler = await this.profiler({ header: "x-profile", maxDuration: 20 });
    const lasting = await this.request({ "x-profile": "s3cret" });
    emitCoreEvent("Webda.Request", { context: lasting });
    const id = lasting.getResponseHeaders()["x-profile-id"];
    await new Promise(resolve => setTimeout(resolve, 60));
    await profiler.flush();
    assert.deepStrictEqual(readdirSync(this.folder), [`${id}.cpuprofile`]);
    // Its result comes after: nothing more to save
    emitCoreEvent("Webda.Result", { context: lasting });

    const running = await this.request({ "x-profile": "s3cret" });
    emitCoreEvent("Webda.Request", { context: running });
    await profiler.stop();
    assert.strictEqual(readdirSync(this.folder).length, 2);
    // Stopped: it does not listen anymore
    assert.strictEqual(await this.run(await this.request({ "x-profile": "s3cret" })), undefined);
  }

  @test
  async aProfileThatCannotBeWrittenIsReported() {
    // A file where the folder should be
    const profiler = await this.profiler({ folder: join(this.folder, "taken") });
    writeFileSync(join(this.folder, "taken"), "");
    const logs: any[][] = [];
    (profiler as any).log = (...args: any[]) => logs.push(args);
    await this.run(await this.request({ "x-webda-profile": "s3cret" }));
    await profiler.flush();
    assert.deepStrictEqual(
      logs.map(([level, message]) => [level, String(message).replace(/[0-9a-f-]{36}/, "<id>")]),
      [["ERROR", `Cannot write the profile ${join(this.folder, "taken", "<id>.cpuprofile")}`]]
    );
  }
}
