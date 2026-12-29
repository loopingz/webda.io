import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import { SyncTest } from "../test/fixture.js";

@suite
class OfflineParameterChangesTest extends SyncTest {
  /**
   * A parameter that a service starts to read outside a `parameters.with()` callback has to be listed here, or to be
   * read in one
   */
  @test
  whatDoesNotFollowAChange() {
    assert.deepStrictEqual(getStartReads("sync"), ["models"]);
  }

  @test
  async aNewRetentionPrunes() {
    const prune = vi.spyOn(this.sync as any, "prune");
    try {
      assert.deepStrictEqual(await changeParameters({ sync: { retention: "2h" } }), []);
      assert.deepStrictEqual(prune.mock.calls, [["2h"]]);
      assert.deepStrictEqual(await changeParameters({ sync: { retention: "2h", pageSize: 10 } }), []);
      assert.strictEqual(prune.mock.calls.length, 1);
    } finally {
      prune.mockRestore();
      await changeParameters({});
    }
  }
}
