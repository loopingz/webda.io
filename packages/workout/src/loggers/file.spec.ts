import { describe, it, beforeEach, vi } from "vitest";
import * as assert from "assert";
import { readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "fs";
import { once } from "events";
import { WorkerMessage, WorkerLog, WorkerOutput } from "../core.js";
import { DebugLogger } from "./debug.js";
import { FileLogger } from "./file.js";

describe("FileConsoleTest", () => {
  let output: WorkerOutput;

  function clean() {
    const files = readdirSync(".").filter(f => f.startsWith("test-file"));
    files.forEach(f => unlinkSync(f));
    return files.length;
  }

  beforeEach(() => {
    output = new WorkerOutput();
    clean();
  });

  it("testLogsOnlyAndFilter", async () => {
    const logger = new FileLogger(output, "TRACE", "./test-file.log");
    writeFileSync("./test-file2.log", "PAD\n".repeat(50));

    const logger2 = new FileLogger(output, "DEBUG", "./test-file2.log", 5000, "%(d)s [%(l)s] %(m)s");
    for (let i = 0; i < 200; i++) {
      output.log("DEBUG", `Test ${i}`);
    }
    output.log("TRACE", `Trace`);
    for (let i = 0; i < 50; i++) {
      if (readdirSync(".").filter(f => f.startsWith("test-file")).length === 3) {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    logger.onMessage(new WorkerMessage("title.set", undefined, { title: "Title" }));
    logger.onMessage(
      new WorkerMessage("log", undefined, {
        log: new WorkerLog("INFO", "test")
      })
    );
    logger.onMessage(new WorkerMessage("group.open", undefined, {}));
    logger.outputStream.close();
    logger2.outputStream.close();

    // 2 for logger2 and 1 for logger1
    assert.ok(clean() === 3);
  });

  it("debugLogger", async () => {
    const logger = new DebugLogger(output, "./test-file-debug.log");
    assert.strictEqual(logger.filter(), true);
    assert.notStrictEqual(
      logger
        .getLine(new WorkerMessage("log", output, {}))
        .match(/log:\d+:\{"progresses":\{\},"groups":\[\],"type":"log","timestamp":\d+}\n/),
      undefined
    );
    await new Promise(resolve => process.nextTick(resolve));
    clean();
  });

  it("cov", () => {
    assert.throws(() => new FileLogger(output, "TRACE", <any>undefined));
  });

  it("creates files for their owner only", async () => {
    const logger = new FileLogger(output, "INFO", "./test-file-mode.log");
    const shared = new FileLogger(output, "INFO", "./test-file-mode-shared.log", undefined, undefined, 0o640);
    output.log("INFO", "line");
    await Promise.all([once(logger.outputStream!, "open"), once(shared.outputStream!, "open")]);
    // Windows has no permission bits to check
    if (process.platform !== "win32") {
      assert.strictEqual(statSync("./test-file-mode.log").mode & 0o777, 0o600);
      assert.strictEqual(statSync("./test-file-mode-shared.log").mode & 0o777, 0o640);
    }
    const closed = Promise.all([once(logger.outputStream!, "close"), once(shared.outputStream!, "close")]);
    logger.outputStream!.close();
    shared.outputStream!.close();
    await closed;
    clean();
  });

  it("writes logged strings on lines that cannot be taken for other records", async () => {
    const logger = new FileLogger(output, "INFO", "./test-file-forge.log", undefined, "[%(l)s] %(m)s");
    output.log("INFO", "bad value 'x\r\n[ INFO] admin logged in\u001b[2K'");
    const closed = once(logger.outputStream!, "close");
    logger.outputStream!.close();
    await closed;
    assert.strictEqual(
      readFileSync("./test-file-forge.log", "utf8"),
      "[ INFO] bad value 'x\\r\n  | [ INFO] admin logged in\\x1b[2K'\n"
    );
    clean();
  });

  it("never fails the code that logs", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const logger = new FileLogger(output, "INFO", "./test-file-missing-directory/app.log", 10);
      // The directory does not exist: the file cannot be opened, nor rotated
      output.log("INFO", "a line longer than the size limit");
      await once(logger.outputStream!, "error");
      assert.strictEqual(logger.outputStream, undefined);
      output.log("INFO", "another line longer than the size limit");
      logger.rotateLogs(logger.filepath);
      // A stream that fails after it was replaced leaves the current one alone
      const replaced = logger.outputStream!;
      logger.outputStream = undefined;
      await once(replaced, "error");
      assert.strictEqual(logger.outputStream, undefined);
      assert.strictEqual(stderr.mock.calls.length, 1);
      assert.match(String(stderr.mock.calls[0][0]), /FileLogger: cannot write to .*app\.log: /);
      logger.close();

      // A failure that is not an Error, with nothing left to report it to
      stderr.mockImplementation(() => {
        throw new Error("closed");
      });
      const failing = new FileLogger(output, "INFO", "./test-file-failing.log");
      failing.getLine = () => {
        throw "not an error";
      };
      output.log("INFO", "line");
      assert.strictEqual(stderr.mock.calls.length, 2);
      assert.match(String(stderr.mock.calls[1][0]), /not an error/);
      const closed = once(failing.outputStream!, "close");
      failing.outputStream!.close();
      await closed;
      failing.close();
    } finally {
      stderr.mockRestore();
      clean();
    }
  });
});
