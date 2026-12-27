import * as assert from "assert";
import { fork } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test } from "@webda/test";
import { build } from "./schema-backend.js";

/** The entry of `webdac`, as it is run by an application */
const SHELL = join(dirname(fileURLToPath(import.meta.url)), "..", "lib", "shell.js");

const VALID = "export const value: number = 1;\n";

@suite
class SyntaxErrorsTest {
  dir: string;
  output: string = "";

  /**
   * Create an application
   */
  beforeEach() {
    this.output = "";
    this.dir = realpathSync(mkdtempSync(join(tmpdir(), "webdac-syntax-")));
    mkdirSync(join(this.dir, "src"));
    writeFileSync(join(this.dir, "package.json"), JSON.stringify({ name: "syntax", type: "module" }));
    writeFileSync(
      join(this.dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { target: "es2022", module: "nodenext", outDir: "lib", rootDir: "src", types: [] },
        include: ["src"]
      })
    );
    this.write("index.ts", VALID);
  }

  /**
   * Remove the application
   */
  afterEach() {
    rmSync(this.dir, { recursive: true, force: true });
  }

  /**
   * Write a source
   * @param name - its name
   * @param text - its content
   */
  write(name: string, text: string) {
    writeFileSync(join(this.dir, "src", name), text);
  }

  /**
   * Run `webdac build`
   * @param args - more arguments
   * @returns the process and its exit code, once it has ended
   */
  webdac(...args: string[]) {
    const { NODE_OPTIONS: _options, NODE_CHANNEL_FD: _channel, FORCE_COLOR: _color, ...env } = process.env;
    // With a channel to its parent, the build runs in the process itself and sends it the logs
    const child = fork(SHELL, ["build", ...args], { cwd: this.dir, env, silent: true });
    const add = (text: unknown) => (this.output += `${String(text)}\n`);
    child.on("message", add);
    child.stderr!.on("data", add);
    child.stdout!.resume();
    return { child, code: new Promise<number | null>(resolve => child.on("close", resolve)) };
  }

  /**
   * The errors printed
   * @returns their file, position and code
   */
  errors(): string[] {
    return [...this.output.matchAll(/src\/\S+\(\d+,\d+\): error TS\d+/g)].map(match => match[0]);
  }

  @test
  async theBuildFails() {
    this.write("index.ts", `const a = ;\nexport const b: number = "not reported before the syntax is right";\n`);
    // A model: what is generated for it is not reported
    this.write(
      "task.model.ts",
      `class Model {}\nexport class Task extends Model {\n  at: Date;\n  find() {\n    return 1 +;\n  }\n}\n`
    );
    this.write("valid.ts", VALID);
    assert.strictEqual(await this.webdac().code, 1);
    // The ones of tsc
    assert.deepStrictEqual(this.errors(), [
      "src/index.ts(1,11): error TS1109",
      "src/task.model.ts(5,15): error TS1109"
    ]);
    assert.ok(!existsSync(join(this.dir, "lib")), "nothing is emitted, for any file");
  }

  @test
  async theWatchGoesOn() {
    this.write("index.ts", "const a = ;\n");
    const { child, code } = this.webdac("--watch");
    /**
     * Wait for something to be printed
     * @param condition - whether it is
     */
    const until = async (condition: () => boolean) => {
      while (!condition()) {
        assert.strictEqual(child.exitCode, null, this.output);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    };
    try {
      await until(() => this.errors().length === 1);
      assert.ok(!existsSync(join(this.dir, "lib")));
      this.write("index.ts", VALID);
      await until(() => existsSync(join(this.dir, "lib", "index.js")));
      assert.strictEqual(this.errors().length, 1);
    } finally {
      child.kill();
      await code;
    }
  }

  @test
  aModuleThatCannotBeGeneratedDoesNotHideTheErrors() {
    const worker = join(this.dir, "worker.mjs");
    const answer = (emit: object | undefined) =>
      writeFileSync(
        worker,
        `process.stdout.write(${JSON.stringify(JSON.stringify({ results: { emit }, errors: { module: "no module" } }))});`
      );
    const previous = process.env.WEBDA_SCHEMA_WORKER;
    process.env.WEBDA_SCHEMA_WORKER = worker;
    try {
      const report = {
        diagnostics: "src/index.ts(1,11): error TS1109",
        diagnosticCount: 1,
        written: 0,
        editCounts: {}
      };
      answer(report);
      assert.deepStrictEqual(build(this.dir), { emit: report, module: undefined });
      answer({ ...report, diagnosticCount: 0 });
      assert.throws(() => build(this.dir), /module: no module/);
      answer(undefined);
      assert.throws(() => build(this.dir), /module: no module/);
    } finally {
      if (previous === undefined) delete process.env.WEBDA_SCHEMA_WORKER;
      else process.env.WEBDA_SCHEMA_WORKER = previous;
    }
  }
}
