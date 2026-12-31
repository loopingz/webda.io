import { suite, test } from "@webda/test";
import * as assert from "assert";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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
}
