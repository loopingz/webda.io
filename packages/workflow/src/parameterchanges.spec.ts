import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getStartReads } from "@webda/core/lib/test/index.js";
import { WorkflowTestBase } from "../test/fixture.js";

@suite
class WorkflowParameterChangesTest extends WorkflowTestBase {
  /**
   * A parameter that a service starts to read outside a `parameters.with()` callback has to be listed here, or to be
   * read in one
   */
  @test
  whatDoesNotFollowAChange() {
    assert.deepStrictEqual(getStartReads("WorkflowService"), ["flows", "syncInterval", "syncPubSub", "worker"]);
  }
}
