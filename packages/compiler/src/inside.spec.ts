import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isInside, requireInside } from "./inside.js";

@suite
class InsideTest {
  @test
  resolvesTheLinks() {
    const root = mkdtempSync(join(tmpdir(), "webda-inside-"));
    try {
      const app = join(root, "app");
      mkdirSync(join(app, "lib"), { recursive: true });
      mkdirSync(join(root, "other"));
      writeFileSync(join(root, "other", "file.ts"), "");
      // Folder links are junctions on Windows, they need no permission
      symlinkSync(join(root, "other"), join(app, "out"), "junction");
      symlinkSync(join(app, "lib"), join(app, "in"), "junction");
      symlinkSync(join(root, "missing"), join(app, "nowhere"), "junction");

      assert.strictEqual(isInside(app, app), true);
      assert.strictEqual(isInside(app, join(app, "new", "folder", "file.ts")), true);
      assert.strictEqual(isInside(app, join(app, "in", "file.ts")), true);
      assert.strictEqual(isInside(app, join(app, "..name")), true);
      for (const file of [
        join(app, "out", "file.ts"),
        join(app, "out", "new", "file.ts"),
        join(app, "nowhere"),
        join(root, "other", "file.ts"),
        root
      ]) {
        assert.strictEqual(isInside(app, file), false, file);
        assert.throws(() => requireInside(app, file), /not written/);
      }
      assert.strictEqual(requireInside(app, join(app, "a.json")), join(app, "a.json"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}
