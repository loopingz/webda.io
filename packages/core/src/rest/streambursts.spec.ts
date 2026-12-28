import { suite, test } from "@webda/test";
import * as assert from "assert";
import { spawn } from "node:child_process";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { registerOperation, useService } from "../index.js";
import { useApplication } from "../application/hooks.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import { registerSchema } from "../schemas/hooks.js";
import { HttpServer } from "../services/httpserver.service.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { WebdaApplicationTest } from "../test/index.js";
import { withExpiredMarkdownClock, withoutMarkdownClock } from "../test/markdown.js";
import { TestApplication } from "../test/objects.js";

/** What the last import received */
const state = { rows: 0, ordered: true, end: undefined as string | undefined };

/** Reads rows as fast as they come */
class ImportService extends Service {
  /**
   * @param params - raw parameters
   * @returns the parameters
   */
  static createConfiguration(params: any) {
    return new ServiceParameters().load(params);
  }

  /**
   * @param params - raw parameters
   * @returns the same ones
   */
  static filterParameters(params: any) {
    return params;
  }

  /**
   * Count the rows, up to the last one
   * @param rows - the rows
   * @yields their number
   */
  async *import(rows: AsyncIterable<{ index: number; last?: boolean }>) {
    try {
      for await (const row of rows) {
        state.ordered &&= row.index === state.rows;
        state.rows++;
        if (row.last) yield { rows: state.rows };
      }
      state.end = "complete";
    } catch (err) {
      state.end = (err as Error).name;
      throw err;
    }
  }
}

/** A client in its own process: it does not share the event loop of the server */
const CLIENT = `
import WebSocket from "ws";
const [url, count, text, leave] = process.argv.slice(1);
const ws = new WebSocket(url);
ws.on("error", () => {});
ws.on("open", () => {
  for (let index = 0; index < count; index++) {
    const row = { index, last: !leave && index === count - 1 };
    if (text) row.source = text;
    ws.send(JSON.stringify(row));
  }
  if (leave === "close") ws.close();
  if (leave === "exit") process.stdin.once("data", () => process.exit());
});
ws.on("message", data => {
  process.stdout.write(String(data));
  ws.close();
});
ws.on("close", (code, reason) => {
  process.stdout.write(" " + code + " " + reason);
  process.stdin.destroy();
});
`;

const MARKDOWN = "Some *text* with a [link](https://webda.io)";
/** 3,000 of them take more than what a stream can spend at once: the server makes the client wait */
const LONGER_MARKDOWN = `${MARKDOWN}\n\n`.repeat(5);
/** Accepted, and slow to parse: a few of them spend the budget of a stream */
const SLOW_MARKDOWN = "a\n=\n".repeat(2000);

/** An operation that keeps up receives every message a client sends, however fast */
@suite
class StreamBurstsTest extends WebdaApplicationTest {
  static address: string;

  /** @returns the application configuration, with the default limits */
  getTestConfiguration(): any {
    return {
      services: {
        Import: { type: "Webda/ImportService" },
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        RESTService: { type: "Webda/RESTOperationsTransport" }
      }
    };
  }

  /**
   * Register the services
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/ImportService", ImportService);
    app.addModda("Webda/HttpServer", HttpServer);
  }

  /** Expose the operation and start the server */
  async beforeAll(): Promise<void> {
    await super.beforeAll();
    const row = {
      type: "object",
      properties: {
        index: { type: "number" },
        last: { type: "boolean" },
        source: { type: "string", "x-webda-sanitize": "markdown" }
      },
      "x-webda-stream": true
    };
    const imported = { type: "object", properties: { rows: { type: "number" } }, "x-webda-stream": true };
    for (const [name, schema] of Object.entries({ "Import.Row": row, "Import.Rows": imported })) {
      useApplication().getSchemas()[name] = schema as any;
      registerSchema(name, schema);
    }
    registerOperation("Import.Import", {
      service: "Import",
      method: "import",
      input: "Import.Row",
      output: "Import.Rows"
    });
    (useService("RESTService" as any) as any).exposeServiceOperations({
      "Import.Import": useInstanceStorage().operations["Import.Import"]
    });
    const http = useService("HttpServer" as any) as any;
    await http.start("127.0.0.1", 0);
    StreamBurstsTest.address = `ws://127.0.0.1:${http.server.address().port}/import/import`;
  }

  /** Stop the server */
  async afterAll(): Promise<void> {
    await (useService("HttpServer" as any) as any).stop();
    await super.afterAll();
  }

  /**
   * Send rows at once
   * @param count - their number
   * @param text - the text of each
   * @param leave - how the client leaves without the answer: `close` or `exit`
   * @param when - when it exits
   * @returns what the client received, once it is gone
   */
  async send(count: number, text: string = "", leave: string = "", when: () => boolean = () => true): Promise<string> {
    Object.assign(state, { rows: 0, ordered: true, end: undefined });
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", CLIENT, StreamBurstsTest.address, String(count), text, leave],
      { cwd: fileURLToPath(new URL("../..", import.meta.url)), stdio: ["pipe", "pipe", "inherit"] }
    );
    let output = "";
    child.stdout.on("data", data => (output += data));
    try {
      const closed = new Promise(resolve => child.on("close", resolve));
      if (leave === "exit") {
        await this.until(when);
        child.stdin.write("leave");
      }
      await closed;
      return output;
    } finally {
      child.kill();
    }
  }

  /**
   * Wait as long as it takes: only the limit of the test stops it
   * @param condition - what to wait for
   */
  async until(condition: () => boolean): Promise<void> {
    while (!condition()) await new Promise(resolve => setTimeout(resolve, 10));
  }

  @test({ timeout: 300000 })
  async everyRowIsReceived() {
    for (const [count, text] of [
      [10000, ""],
      [3000, LONGER_MARKDOWN]
    ] as [number, string][]) {
      const output = await withoutMarkdownClock(() => this.send(count, text));
      assert.strictEqual(output, `{"rows":${count}} 1005 `, `${count} ${text}`);
      assert.ok(state.ordered);
    }
  }

  @test({ timeout: 300000 })
  async aClientThatClosesLeavesItsMessages() {
    await withoutMarkdownClock(async () => {
      await this.send(3000, MARKDOWN, "close");
      await this.until(() => state.end !== undefined);
    });
    assert.deepStrictEqual(state, { rows: 3000, ordered: true, end: "complete" });
  }

  @test({ timeout: 300000 })
  async aServerTooBusyAsksToTryAgain() {
    const output = await withExpiredMarkdownClock(() => this.send(1, "a"));
    assert.match(output, /^ 4503 source: The Markdown texts of the request take more than/);
  }

  @test({ timeout: 300000 })
  async nothingIsParsedForAClientThatIsGone() {
    let received = 0;
    (useService("HttpServer" as any) as any).server.once("upgrade", (_req: IncomingMessage, socket: Socket) => {
      socket.once("close", () => (received = state.rows));
    });
    await withoutMarkdownClock(async () => {
      // The next ones wait: the first two took more than what a stream can spend at once
      await this.send(400, SLOW_MARKDOWN, "exit", () => state.rows >= 2);
      await this.until(() => state.end !== undefined);
    });
    assert.strictEqual(state.end, "OperationCancelledError");
    assert.ok(state.rows - received <= 1, `${state.rows - received} rows after the end of the client`);
  }
}
