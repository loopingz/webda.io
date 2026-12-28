import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { isFolderUsed, markFolderUsed } from "./usedfolders.js";

vi.mock("node:os", async importOriginal => {
  const os = await importOriginal<typeof import("node:os")>();
  return { ...os, homedir: vi.fn(os.homedir) };
});

@suite
class UsedFoldersTest {
  root: string;

  beforeEach() {
    this.root = mkdtempSync(join(tmpdir(), "webda-used-folders-"));
    vi.mocked(homedir).mockReturnValue(join(this.root, "home"));
    mkdirSync(join(this.root, "app"));
  }

  afterEach() {
    vi.mocked(homedir).mockReset();
    rmSync(this.root, { recursive: true, force: true });
  }

  @test
  remembersAFolder() {
    const env = { XDG_STATE_HOME: join(this.root, "state") };
    const app = join(this.root, "app");
    assert.strictEqual(isFolderUsed(app, env), false);
    markFolderUsed(app, env);
    markFolderUsed(app, env);
    assert.strictEqual(isFolderUsed(app, env), true);
    // The parent is another folder, and nothing is written in the folder itself
    assert.strictEqual(isFolderUsed(this.root, env), false);
    assert.deepStrictEqual(readdirSync(app), []);
    assert.strictEqual(readdirSync(join(this.root, "state", "webda", "folders")).length, 1);
  }

  @test
  usesTheHomeByDefault() {
    const app = join(this.root, "app");
    markFolderUsed(app, {});
    assert.strictEqual(isFolderUsed(app, {}), true);
    assert.strictEqual(readdirSync(join(this.root, "home", ".local", "state", "webda", "folders")).length, 1);
  }

  @test
  ignoresARelativeStateFolder() {
    // Relative to the current folder, a project could bring its own list
    const app = join(this.root, "app");
    markFolderUsed(app, { XDG_STATE_HOME: "state" });
    assert.strictEqual(readdirSync(join(this.root, "home", ".local", "state", "webda", "folders")).length, 1);
    assert.strictEqual(isFolderUsed(app, { XDG_STATE_HOME: "other" }), true);
  }

  @test
  neverFails() {
    // The state folder cannot be created, the folder does not exist
    writeFileSync(join(this.root, "state"), "");
    const env = { XDG_STATE_HOME: join(this.root, "state") };
    markFolderUsed(join(this.root, "app"), env);
    assert.strictEqual(isFolderUsed(join(this.root, "app"), env), false);
    markFolderUsed(join(this.root, "missing"), env);
    assert.strictEqual(isFolderUsed(join(this.root, "missing"), env), false);
  }
}
