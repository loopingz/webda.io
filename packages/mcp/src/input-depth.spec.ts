import { suite, test } from "@webda/test";
import * as assert from "assert";
import { InputTooDeep, Session } from "@webda/core";
import { McpFixtureTest, registerFixture } from "../test/fixture.js";
import { errorToToolResult, runOperation } from "./invoke.js";

/**
 * The nesting of the arguments of a tool is limited, like the one of a REST body
 */
@suite
class McpInputDepthTest extends McpFixtureTest {
  /** The caller is told why its arguments are refused */
  @test
  async tooDeepArgumentsAreRefused() {
    registerFixture();
    const text = JSON.parse("[".repeat(1000) + "]".repeat(1000));
    await assert.rejects(
      () => runOperation("Fixture.Echo", { session: new Session(), input: { text } }),
      (err: any) => {
        assert.ok(err instanceof InputTooDeep);
        const { isError, content } = errorToToolResult(err);
        assert.strictEqual(isError, true);
        assert.match(JSON.stringify(content), /Input nests more than 1000 levels/);
        return true;
      }
    );
  }
}
export { McpInputDepthTest };
