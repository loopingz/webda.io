import { describe, it, beforeEach, vi } from "vitest";
import * as assert from "assert";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "fs";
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

  it("rotates a first line longer than the limit without a failure, and keeps the order", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const logger = new FileLogger(output, "INFO", "./test-file-long.log", 5, "%(m)s");
      const streams: any[] = [];
      for (let i = 1; i <= 3; i++) {
        output.log("INFO", `line number ${i}`);
        streams.push(logger.outputStream!);
      }
      logger.close();
      await new Promise<void>(resolve => logger.outputStream!.end(resolve));
      await vi.waitFor(() => {
        const content = ["2", "3", "4"].map(n => readFileSync(`./test-file-long.log${n}`, "utf8"));
        assert.deepStrictEqual(content, ["line number 1\n", "line number 2\n", "line number 3\n"]);
      });
      assert.strictEqual(stderr.mock.calls.length, 0);
    } finally {
      stderr.mockRestore();
      clean();
    }
  });

  it("reports a failure again once the file could be written", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dir = "./test-file-directory";
    try {
      const logger = new FileLogger(output, "INFO", `${dir}/app.log`);
      output.log("INFO", "a");
      output.log("INFO", "b");
      assert.strictEqual(stderr.mock.calls.length, 1);
      mkdirSync(dir);
      output.log("INFO", "c");
      await new Promise<void>(resolve => logger.outputStream!.end(resolve));
      assert.match(readFileSync(`${dir}/app.log`, "utf8"), /c\n$/);
      logger.outputStream = undefined;
      rmSync(dir, { recursive: true, force: true });
      output.log("INFO", "d");
      assert.strictEqual(stderr.mock.calls.length, 2);
      logger.close();
    } finally {
      stderr.mockRestore();
      rmSync(dir, { recursive: true, force: true });
      clean();
    }
  });

  it("never fails the code that logs", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const logger = new FileLogger(output, "INFO", "./test-file-missing-directory/app.log", 10);
      // The directory does not exist: the file cannot be opened, nor rotated
      output.log("INFO", "a line longer than the size limit");
      assert.strictEqual(logger.outputStream, undefined);
      output.log("INFO", "another line longer than the size limit");
      logger.rotateLogs(logger.filepath);
      assert.strictEqual(logger.outputStream, undefined);
      assert.strictEqual(stderr.mock.calls.length, 1);
      assert.match(String(stderr.mock.calls[0][0]), /FileLogger: cannot write to .*app\.log: /);
      logger.close();

      // A disk that fails later: the next line opens the file again
      const later = new FileLogger(output, "INFO", "./test-file-later.log");
      output.log("INFO", "a");
      const first = later.outputStream!;
      first.destroy(new Error("disk full"));
      await once(first, "error");
      assert.strictEqual(later.outputStream, undefined);
      assert.strictEqual(stderr.mock.calls.length, 2);
      output.log("INFO", "b");
      // A stream that fails after it was replaced leaves the current one alone
      const second = later.outputStream!;
      later.outputStream = undefined;
      output.log("INFO", "c");
      const third = later.outputStream!;
      second.destroy(new Error("disk full"));
      await once(second, "error");
      assert.strictEqual(later.outputStream, third);
      later.close();
      const ended = once(third, "close");
      third.close();
      await ended;
      stderr.mockClear();

      // A failure that is not an Error, with nothing left to report it to
      stderr.mockImplementation(() => {
        throw new Error("closed");
      });
      const failing = new FileLogger(output, "INFO", "./test-file-failing.log");
      failing.getLine = () => {
        throw "not an error";
      };
      output.log("INFO", "line");
      assert.strictEqual(stderr.mock.calls.length, 1);
      assert.match(String(stderr.mock.calls[0][0]), /not an error/);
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
