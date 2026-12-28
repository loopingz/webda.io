import { suite, test } from "@webda/test";
import * as assert from "assert";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { registerOperation, useService } from "../index.js";
import { useApplication } from "../application/hooks.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import { registerSchema } from "../schemas/hooks.js";
import { HttpServer } from "../services/httpserver.service.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { WebdaApplicationTest } from "../test/index.js";
import { withExpiredMarkdownClock } from "../test/markdown.js";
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
    Object.assign(state, { rows: 0, ordered: true, end: undefined });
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
  if (leave === "exit") setTimeout(() => process.exit(), 1500);
});
ws.on("message", data => {
  process.stdout.write(String(data));
  ws.close();
});
ws.on("close", (code, reason) => process.stdout.write(" " + code + " " + reason));
`;

const MARKDOWN = "Some *text* with a [link](https://webda.io)";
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
   * @returns what the client received, once it is gone
   */
  async send(count: number, text: string = "", leave: string = ""): Promise<string> {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", CLIENT, StreamBurstsTest.address, String(count), text, leave],
      { cwd: fileURLToPath(new URL("../..", import.meta.url)), stdio: ["ignore", "pipe", "inherit"] }
    );
    let output = "";
    child.stdout.on("data", data => (output += data));
    try {
      await new Promise(resolve => child.on("close", resolve));
      return output;
    } finally {
      child.kill();
    }
  }

  /** Wait for the end of the operation */
  async over(): Promise<void> {
    for (let i = 0; i < 1000 && !state.end; i++) await new Promise(resolve => setTimeout(resolve, 10));
  }

  @test({ timeout: 90000 })
  async everyRowIsReceived() {
    for (const [count, text] of [
      [2000, ""],
      [10000, ""],
      [30000, ""],
      [2000, MARKDOWN],
      [10000, MARKDOWN],
      [30000, MARKDOWN]
    ] as [number, string][]) {
      assert.strictEqual(await this.send(count, text), `{"rows":${count}} 1005 `, `${count} ${text}`);
      assert.ok(state.ordered);
    }
  }

  @test({ timeout: 90000 })
  async aClientThatClosesLeavesItsMessages() {
    await this.send(3000, MARKDOWN, "close");
    await this.over();
    assert.deepStrictEqual(state, { rows: 3000, ordered: true, end: "complete" });
  }

  @test({ timeout: 90000 })
  async aServerTooBusyAsksToTryAgain() {
    const output = await withExpiredMarkdownClock(() => this.send(1, "a"));
    assert.match(output, /^ 4503 source: The Markdown texts of the request take more than/);
  }

  @test({ timeout: 90000 })
  async nothingIsParsedForAClientThatIsGone() {
    await this.send(800, SLOW_MARKDOWN, "exit");
    const received = state.rows;
    await this.over();
    assert.strictEqual(state.end, "OperationCancelledError");
    assert.ok(state.rows - received <= 2, `${state.rows - received} rows after the end of the client`);
  }
}
