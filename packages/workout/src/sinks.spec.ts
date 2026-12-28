import * as assert from "assert";
import { fork } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, vi } from "vitest";
import { WorkerLog, WorkerMessage, WorkerOutput } from "./core.js";
import { ForkParentLogger } from "./fork.js";
import { DebugLogger } from "./loggers/debug.js";
import { FileLogger } from "./loggers/file.js";
import { MemoryLogger } from "./loggers/memory.js";

/** What a child process logs: every value to hide holds CANARY, or is a number to hide */
const CHILD = `
import { Fork, useLog, useLogWithContext } from ${JSON.stringify(new URL("../lib/index.js", import.meta.url).href)};
// These digits are in a time as often as in a number to hide
Date.now = () => 1798041116789;
class Account { name = "bob"; password = "CANARY"; }
class Masked { raw = "CANARY"; [Symbol.for("nodejs.util.inspect.custom")]() { return "***"; } }
class PrivateError extends Error { #detail = "CANARY"; password = "CANARY"; toJSON() { return { password: this.#detail }; } }
await Fork(async () => {
  useLog("INFO", "card 4111 1111 1111 1111 12/27", "ssn 123-45-6789", { list: [{ token: "CANARY" }] });
  useLog("INFO", new Account(), new Masked(), new PrivateError("Bearer CANARY123"));
  useLog("INFO", new Request("http://localhost/?code=CANARY", { headers: { "x-api-key": "CANARY" } }));
  useLog("INFO", 12n, { password: "CANARY", id: 13n });
  useLogWithContext("INFO", { authorization: "CANARY" }, "with context");
});
`;

describe("Sinks", () => {
  it("sends nothing to hide to a parent process, and loses no record", async () => {
    const dir = mkdtempSync(join(tmpdir(), "webda-ipc-"));
    try {
      const script = join(dir, "child.mjs");
      writeFileSync(script, CHILD);
      const raw: string[] = [];
      const output = new WorkerOutput();
      const memory = new MemoryLogger(output, "TRACE");
      const child = fork(script, [], { stdio: ["ignore", "ignore", "pipe", "ipc"], execArgv: [] });
      let stderr = "";
      child.stderr!.on("data", data => (stderr += data));
      child.on("message", (msg: string) => {
        raw.push(msg);
        output.forwardEvent(msg.substring("ForkParentLogger:".length));
      });
      const code = await new Promise(resolve => child.on("close", resolve));
      assert.strictEqual(code, 0, stderr);
      assert.strictEqual(raw.length, 5, raw.join("\n"));
      // Not the whole messages: their time can hold the same digits
      const sent = raw.map(text => JSON.parse(text.substring("ForkParentLogger:".length)));
      const said = JSON.stringify(sent.map(({ timestamp: _timestamp, pid: _pid, ...message }) => message));
      assert.doesNotMatch(said, /CANARY|4111|6789/);
      const logs = memory.getLogs();
      assert.strictEqual(logs.length, 5);
      assert.deepStrictEqual(logs[0].log!.args[2], { list: [{ token: "[REDACTED:secret]" }] });
      assert.deepStrictEqual(logs[1].log!.args.slice(0, 2), [{ name: "bob", password: "[REDACTED:secret]" }, "***"]);
      assert.deepStrictEqual(logs[3].log!.args, ["12", { password: "[REDACTED:secret]", id: "13" }]);
      assert.deepStrictEqual(logs[4].context, { authorization: "[REDACTED:secret]" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it("does not wait for a message that was not sent", async () => {
    const output = new WorkerOutput();
    const logger = new ForkParentLogger(output);
    const send = process.send;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      process.send = () => {
        throw new Error("closed");
      };
      output.log("INFO", "a");
      assert.strictEqual(logger.pending, 0);
      await logger.flush(50);
    } finally {
      process.send = send;
      error.mockRestore();
      logger.close();
    }
  });

  it("writes a record that JSON cannot hold", () => {
    /**
     * @returns never
     */
    const toJSON = () => {
      throw new Error("no");
    };
    const log = new WorkerMessage("log", undefined, { log: new WorkerLog("INFO", "a"), timestamp: 1 });
    Object.assign(log, { extra: { toJSON } });
    assert.deepStrictEqual(JSON.parse(WorkerMessage.stringify(log)).log, {
      level: "INFO",
      args: ["[REDACTED:error] this record could not be serialized"]
    });
    const other = new WorkerMessage("title.set", undefined, { extra: { toJSON } });
    assert.throws(() => WorkerMessage.stringify(other), /no/);
    // What an object shows in the logs is what is written, with or without the filter, unless it has a JSON form
    const custom = Symbol.for("nodejs.util.inspect.custom");
    const shown = { value: "hidden", [custom]: () => ({ kind: "shown" }) };
    const args = [shown, { list: [shown], size: 1n }, { [custom]: () => "text", toJSON: () => ({ a: 1 }) }, null];
    assert.deepStrictEqual(
      JSON.parse(WorkerMessage.stringify(<any>{ type: "log", log: { level: "INFO", args } })).log,
      {
        level: "INFO",
        args: [{ kind: "shown" }, { list: [{ kind: "shown" }], size: "1" }, { a: 1 }, null]
      }
    );
  });

  it("keeps canaries out of the files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "webda-files-"));
    try {
      const output = new WorkerOutput();
      const loggers = [
        new FileLogger(output, "INFO", join(dir, "app.log")),
        new DebugLogger(output, join(dir, "debug.log"))
      ];
      output.log("INFO", { password: "CANARY", id: 1n }, 2n, "4111111111111111 12/27");
      await Promise.all(loggers.map(l => new Promise<void>(resolve => l.outputStream!.end(resolve))));
      loggers.forEach(l => l.close());
      for (const file of ["app.log", "debug.log"]) {
        const text = readFileSync(join(dir, file), "utf8")
          .replace(/^.*?(?=\{)/, "")
          .replace(/"(?:timestamp|pid)":\d+/g, "");
        assert.match(text, /REDACTED:secret.*REDACTED:card/);
        assert.doesNotMatch(text, /CANARY|4111/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
