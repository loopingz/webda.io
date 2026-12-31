import { suite, test } from "@webda/test";
import * as assert from "assert";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { behaviorParent } from "./tracking";
import { settable } from "./types";

@suite
class PublicTypingTest {
  /**
   * The specs are not type-checked: `*.typecheck.ts` holds what an application writes, compiled here in strict mode
   */
  @test({ timeout: 120000 })
  typecheckFilesCompile() {
    const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
    const project = join(dirname(fileURLToPath(import.meta.url)), "..", "tsconfig.typecheck.json");
    const result = spawnSync(process.execPath, [tsc, "-p", project], { encoding: "utf8" });
    assert.strictEqual(result.status, 0, `${result.stdout}${result.stderr}`);
  }

  /**
   * `settable()` only changes the type: the setter of the attribute converts the value
   */
  @test
  settableReturnsItsValue() {
    const key = { uuid: "a" };
    assert.strictEqual(settable<unknown>(key), key);
    assert.strictEqual(settable<Date>("2020-01-01"), "2020-01-01");
  }

  /**
   * `behaviorParent()` reads the `parent` getter that the compiler writes in a behavior
   */
  @test
  behaviorParentReadsTheGetter() {
    const model = { uuid: "a" };
    const held = {
      /**
       * As the compiler writes it
       * @returns the model and the attribute
       */
      get parent() {
        return { instance: model, attribute: "mfa" };
      }
    };
    assert.strictEqual(behaviorParent<{ uuid: string }>(held)?.instance.uuid, "a");
    assert.strictEqual(behaviorParent(held)?.attribute, "mfa");
    assert.strictEqual(behaviorParent({}), undefined);
  }
}
