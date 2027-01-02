import { suite, test } from "@webda/test";
import * as assert from "assert";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { vi } from "vitest";

const state = vi.hoisted(() => ({
  child: undefined as any,
  spawnArgs: undefined as any[] | undefined,
  hasLocalCli: true,
  compileCache: [] as string[]
}));

vi.mock("node:child_process", () => ({
  spawn: (...args: any[]) => {
    state.spawnArgs = args;
    return state.child;
  }
}));
vi.mock("node:module", async importOriginal => ({
  ...(await importOriginal<typeof import("node:module")>()),
  createRequire: () => ({ resolve: () => "/app/node_modules/@webda/core/lib/index.js" }),
  enableCompileCache: (directory: string) => {
    state.compileCache.push(directory);
    return { status: 1, directory };
  }
}));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    existsSync: (path: string) =>
      path.replace(/\\/g, "/").endsWith("/lib/bin/cli.js") ? state.hasLocalCli : fs.existsSync(path)
  };
});

@suite
class LauncherTest {
  handlers: Record<string, () => void>;
  exits: number[];

  /**
   * Run the launcher script against a fake child process, capturing process.on and process.exit
   * @param stopOnExit - end the script on process.exit, as Node does
   * @returns the fake child
   */
  async launch(stopOnExit = false): Promise<EventEmitter & { kill: ReturnType<typeof vi.fn> }> {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    state.child = child;
    state.spawnArgs = undefined;
    this.handlers = {};
    this.exits = [];
    const on = vi.spyOn(process, "on").mockImplementation(((signal: string, handler: () => void) => {
      this.handlers[signal] = handler;
      return process;
    }) as any);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => {
      this.exits.push(code);
      if (stopOnExit) {
        throw new Error("exit");
      }
    }) as any);
    const error = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      vi.resetModules();
      await import("./launcher.js").catch(err => {
        if (!stopOnExit) {
          throw err;
        }
      });
    } finally {
      on.mockRestore();
      error.mockRestore();
    }
    // Keep process.exit mocked for the child "exit" events
    child.on("exit", () => {});
    this.restoreExit = () => exit.mockRestore();
    return child;
  }

  restoreExit: () => void = () => {};
  env: NodeJS.ProcessEnv;
  argv: string[];
  stateHome: string;

  beforeEach() {
    this.env = { ...process.env };
    this.argv = process.argv;
    this.stateHome = mkdtempSync(join(tmpdir(), "webda-launcher-"));
    process.env.XDG_STATE_HOME = this.stateHome;
    delete process.env.NODE_COMPILE_CACHE;
    delete process.env.NODE_DISABLE_COMPILE_CACHE;
    delete process.env.WEBDA_COMPILE_CACHE;
    state.compileCache = [];
  }

  afterEach() {
    this.restoreExit();
    state.hasLocalCli = true;
    process.env = this.env;
    process.argv = this.argv;
    rmSync(this.stateHome, { recursive: true, force: true });
  }

  @test
  async completesOnlyInAFolderAlreadyUsed() {
    const completion = [...this.argv.slice(0, 2), "--get-yargs-completions", "webda", ""];
    process.argv = completion;
    await this.launch(true);
    this.restoreExit();
    // Nothing of the folder runs, nothing is written
    assert.deepStrictEqual(this.exits, [0]);
    assert.strictEqual(state.spawnArgs, undefined);
    assert.deepStrictEqual(state.compileCache, []);
    assert.deepStrictEqual(readdirSync(this.stateHome), []);

    process.argv = [...this.argv.slice(0, 2), "serve"];
    await this.launch();
    this.restoreExit();
    process.argv = completion;
    await this.launch();
    assert.deepStrictEqual(state.spawnArgs?.[1].slice(1), ["--get-yargs-completions", "webda", ""]);
  }

  @test
  async writesNothingOutsideAWebdaProject() {
    state.hasLocalCli = false;
    await this.launch(true);
    assert.deepStrictEqual(this.exits, [1]);
    assert.deepStrictEqual(state.compileCache, []);
    assert.deepStrictEqual(readdirSync(this.stateHome), []);
  }

  @test
  async delegatesToTheLocalCli() {
    await this.launch();
    assert.strictEqual(state.spawnArgs[0], process.execPath);
    assert.strictEqual(state.spawnArgs[1][0], resolve("/app/node_modules/@webda/core/lib/bin/cli.js"));
    assert.deepStrictEqual(state.spawnArgs[2].stdio, "inherit");
    assert.deepStrictEqual(this.exits, []);
  }

  @test
  async enablesTheCompileCacheForTheCli() {
    await this.launch();
    const directory = join(process.cwd(), ".webda", "compile-cache");
    assert.deepStrictEqual(state.compileCache, [directory]);
    // The CLI child inherits the environment
    assert.strictEqual(state.spawnArgs[2].env, undefined);
    assert.strictEqual(process.env.NODE_COMPILE_CACHE, directory);
  }

  @test
  async compileCacheOptOut() {
    process.env.WEBDA_COMPILE_CACHE = "false";
    await this.launch();
    assert.deepStrictEqual(state.compileCache, []);
    assert.strictEqual(process.env.NODE_COMPILE_CACHE, undefined);
  }

  @test
  async forwardsStopSignalsToTheChild() {
    const child = await this.launch();
    assert.deepStrictEqual(Object.keys(this.handlers).sort(), ["SIGHUP", "SIGINT", "SIGTERM"]);
    this.handlers.SIGTERM();
    this.handlers.SIGINT();
    this.handlers.SIGHUP();
    assert.deepStrictEqual(
      child.kill.mock.calls.map(c => c[0]),
      ["SIGTERM", "SIGINT", "SIGHUP"]
    );
  }

  @test
  async exitsWithTheChildCode() {
    const child = await this.launch();
    child.emit("exit", 3, null);
    // Killed by a signal: conventional 128 + signal number
    child.emit("exit", null, "SIGTERM");
    child.emit("exit", null, "SIGUNKNOWN");
    child.emit("exit", null, null);
    assert.deepStrictEqual(this.exits, [3, 143, 128, 0]);
  }

  @test
  async failsOutsideAWebdaProject() {
    state.hasLocalCli = false;
    await this.launch();
    assert.strictEqual(this.exits[0], 1);
  }
}
