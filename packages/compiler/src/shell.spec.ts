import * as assert from "assert";
import { fork, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test } from "@webda/test";

/** The entry of `webdac`, as it is run by an application */
const SHELL = join(dirname(fileURLToPath(import.meta.url)), "..", "lib", "shell.js");
/** Number of errors: more than what is sent at once to the parent process */
const COUNT = 1000;

/**
 * Environment of a `webdac` run by hand
 * @returns the variables, without the ones of the test runner
 */
function environment(): NodeJS.ProcessEnv {
  const { NODE_OPTIONS: _options, NODE_CHANNEL_FD: _channel, FORCE_COLOR: _color, ...env } = process.env;
  return { ...env, NO_COLOR: "1" };
}

/**
 * The lines with an error, once each
 * @param output - what was printed
 * @returns the line numbers
 */
function errorLines(output: string): number[] {
  return [...output.matchAll(/src\/index\.ts\((\d+),\d+\): error TS2322/g)].map(match => Number(match[1]));
}

const ALL_LINES = Array.from({ length: COUNT }, (_, index) => index + 1);

@suite
class ShellBuildTest {
  dir: string;

  /**
   * Create an application whose only file has many errors
   */
  beforeEach() {
    this.dir = realpathSync(mkdtempSync(join(tmpdir(), "webdac-build-")));
    mkdirSync(join(this.dir, "src"));
    writeFileSync(join(this.dir, "package.json"), JSON.stringify({ name: "many-errors", type: "module" }));
    writeFileSync(
      join(this.dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { target: "es2022", module: "nodenext", outDir: "lib", rootDir: "src", types: [] },
        include: ["src"]
      })
    );
    this.write(ALL_LINES.map(line => `export const v${line}: number = "text ${line}";`).join("\n"));
  }

  /**
   * Remove the application
   */
  afterEach() {
    rmSync(this.dir, { recursive: true, force: true });
  }

  /**
   * Write the source
   * @param text - its content
   */
  write(text: string) {
    writeFileSync(join(this.dir, "src", "index.ts"), text);
  }

  /**
   * Collect what a process prints until it ends
   * @param child - the process
   * @param printed - called with all the output when there is more
   * @returns its output and exit code
   */
  async run(
    child: ChildProcess,
    printed: (output: string) => void = () => {}
  ): Promise<{ output: string; code: number | null }> {
    let output = "";
    /**
     * Add to the output
     * @param text - what is printed
     */
    const add = (text: string) => printed((output += text));
    child.stdout!.on("data", chunk => add(String(chunk)));
    child.stderr!.on("data", chunk => add(String(chunk)));
    child.on("message", message => add(`${String(message)}\n`));
    const code = await new Promise<number | null>(resolve => child.on("close", resolve));
    return { output, code };
  }

  @test
  async everyErrorIsPrinted() {
    const { output, code } = await this.run(
      spawn(process.execPath, [SHELL, "build"], { cwd: this.dir, env: environment() })
    );
    assert.deepStrictEqual(errorLines(output), ALL_LINES);
    assert.strictEqual(code, 1);
    // The errors say it all
    assert.ok(!output.includes("Fork catch"), output.slice(-500));
  }

  @test
  async everyErrorIsSentToAParentProcess() {
    // With a channel to its parent, the build runs in the process itself and sends it the logs
    const { output, code } = await this.run(
      fork(SHELL, ["build"], { cwd: this.dir, env: environment(), silent: true })
    );
    assert.deepStrictEqual(errorLines(output), ALL_LINES);
    assert.strictEqual(code, 1);
  }

  @test
  async aBuildWithoutErrorSucceeds() {
    this.write("export const value: number = 1;\n");
    const { output, code } = await this.run(
      spawn(process.execPath, [SHELL, "build"], { cwd: this.dir, env: environment() })
    );
    assert.strictEqual(code, 0, output);
  }

  @test
  async aTypeDeclaredByTwoDependenciesFailsTheBuild() {
    // The application would not start: same rule as when it loads its modules
    this.write("export const value: number = 1;\n");
    writeFileSync(
      join(this.dir, "package.json"),
      JSON.stringify({ name: "conflict", type: "module", dependencies: { first: "*", second: "*" } })
    );
    writeFileSync(join(this.dir, "webda.config.json"), JSON.stringify({ version: 4 }));
    for (const name of ["first", "second"]) {
      mkdirSync(join(this.dir, "node_modules", name), { recursive: true });
      writeFileSync(join(this.dir, "node_modules", name, "package.json"), JSON.stringify({ name }));
      writeFileSync(
        join(this.dir, "node_modules", name, "webda.module.json"),
        JSON.stringify({
          $schema: "https://webda.io/schemas/webda.module.v4.json",
          moddas: { "Shared/Service": { Import: "lib/index:Service" } }
        })
      );
    }
    const { output, code } = await this.run(
      spawn(process.execPath, [SHELL, "build"], { cwd: this.dir, env: environment() })
    );
    assert.ok(
      output.includes("The modda 'Shared/Service' is declared by the packages 'first' and 'second'"),
      output.slice(-1000)
    );
    assert.strictEqual(code, 1);
  }

  @test
  async theWatchGoesOnAfterErrors() {
    // With a channel, there is one process to stop
    const child = fork(SHELL, ["build", "--watch"], { cwd: this.dir, env: environment(), silent: true });
    let output = "";
    const ended = this.run(child, text => (output = text));
    /**
     * Wait for something to be printed
     * @param condition - whether it is
     */
    const until = async (condition: () => boolean) => {
      while (!condition()) {
        assert.strictEqual(child.exitCode, null, output.slice(-500));
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    };
    try {
      await until(() => errorLines(output).length === COUNT);
      this.write("export const value: number = 1;\n");
      await until(() => output.includes("Watching for file changes"));
      assert.strictEqual(child.exitCode, null);
    } finally {
      child.kill();
      await ended;
    }
  }
}
