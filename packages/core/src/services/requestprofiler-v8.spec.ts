import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpContext } from "../contexts/httpcontext.js";
import { emitCoreEvent } from "../events/events.js";
import { WebdaApplicationTest } from "../test/index.js";
import { RequestProfiler } from "./requestprofiler.service.js";

/**
 * The profiler of V8, in a file of its own: it disturbs the coverage of what runs in the same process
 */
@suite
class RequestProfilerV8Test extends WebdaApplicationTest {
  @test
  async recordsAProfileThatDevToolsOpens() {
    const folder = mkdtempSync(join(tmpdir(), "webda-profiles-"));
    const profiler = this.registerService(new RequestProfiler("Profiler", { token: "s3cret", folder } as any));
    try {
      profiler.resolve();
      await profiler.init();
      const context = await this.newWebContext<any>(
        new HttpContext("test.webda.io", "GET", "/work", "https", 443, { "x-webda-profile": "s3cret" })
      );
      emitCoreEvent("Webda.Request", { context });
      let total = 0;
      for (let i = 0; i < 1e6; i++) total += Math.sqrt(i);
      assert.ok(total > 0);
      emitCoreEvent("Webda.Result", { context });
      await profiler.flush();
      const id = context.getResponseHeaders()["x-webda-profile-id"];
      assert.deepStrictEqual(readdirSync(folder), [`${id}.cpuprofile`]);
      const profile = JSON.parse(readFileSync(join(folder, `${id}.cpuprofile`), "utf8"));
      assert.ok(Array.isArray(profile.nodes) && profile.nodes.length > 0);
      assert.ok(profile.endTime > profile.startTime);
    } finally {
      await profiler.stop();
      rmSync(folder, { recursive: true, force: true });
    }
  }
}
