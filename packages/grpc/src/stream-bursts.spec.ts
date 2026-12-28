import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { useService } from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { withExpiredMarkdownClock, withoutMarkdownClock } from "@webda/core/lib/test/markdown.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { GRPC_FIXTURE_SERVICES, GrpcFixtureService, fixtureState, registerGrpcFixture } from "../test/fixture.js";
import { GrpcService } from "./grpcservice.service.js";

const protoFile = join(mkdtempSync(join(tmpdir(), "grpc-bursts-")), "app.proto");

/** A client in its own process: it does not share the event loop of the server */
const CLIENT = `
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
const [file, address, method, count, source, leave] = process.argv.slice(1);
const definition = protoLoader.loadSync(file, { keepCase: true });
const { FixtureService } = grpc.loadPackageDefinition(definition).webda;
const client = new FixtureService(address, grpc.credentials.createInsecure());
const done = (err, res) => {
  process.stdout.write(err ? err.code + " " + err.details : String(res.total));
  client.close();
  process.stdin.destroy();
};
if (method === "Save") client.Save({ note: { title: "row", body: "", source, raw: "", tags: ["a"] } }, done);
const call = method === "Save" ? { write() {}, end() {} } : client[method](done);
for (let i = 0; i < count; i++) {
  call.write(method === "Sum" ? { value: 1 } : { title: "row " + i, body: "", source, raw: "", tags: ["a"] });
}
if (leave) process.stdin.once("data", () => (leave === "cancel" ? call.cancel() : process.exit()));
else call.end();
`;

const MARKDOWN = "Some *text* with a [link](https://webda.io)";
/** 3,000 of them take more than what a stream can spend at once: the server makes the client wait */
const LONGER_MARKDOWN = `${MARKDOWN}\n\n`.repeat(5);
/** Accepted, and slow to parse: a few of them spend the budget of a stream */
const SLOW_MARKDOWN = "a\n=\n".repeat(2000);

/** An operation that keeps up receives every message a client sends, however fast */
@suite
class GrpcStreamBurstsTest extends WebdaApplicationTest {
  static address: string;

  /** @returns the application configuration, with the default limits */
  getTestConfiguration(): any {
    return {
      services: {
        ...GRPC_FIXTURE_SERVICES,
        HttpServer: { type: "Webda/HttpServer", port: 0, h2c: true },
        Grpc: { type: "Webda/GrpcService", protoFile, operations: ["Fixture.*"] }
      }
    };
  }

  /**
   * Register the services
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/GrpcFixtureService", GrpcFixtureService);
    app.addModda("Webda/HttpServer", HttpServer);
    app.addModda("Webda/GrpcService", GrpcService);
  }

  /** Expose the fixture and start the server */
  async beforeAll(): Promise<void> {
    await super.beforeAll();
    registerGrpcFixture();
    const service = useService("Grpc" as any) as unknown as GrpcService;
    await service.build();
    service.loadDefinitions();
    const http = useService("HttpServer" as any) as any;
    await http.start("127.0.0.1", 0);
    GrpcStreamBurstsTest.address = `127.0.0.1:${http.server.address().port}`;
  }

  /** Stop the server */
  async afterAll(): Promise<void> {
    await (useService("HttpServer" as any) as any).stop();
    await super.afterAll();
  }

  /**
   * Send messages at once, from another process
   * @param method - `Sum` for numbers, `SaveAll` for notes, `Save` for a unary call with one
   * @param count - their number
   * @param source - the Markdown text of each note
   * @param leave - how the client leaves without ending its stream: `cancel` or `exit`
   * @param when - when it leaves
   * @returns the total or the error it received
   */
  async send(
    method: string,
    count: number,
    source: string = "",
    leave: string = "",
    when: () => boolean = () => true
  ): Promise<string> {
    fixtureState.notes = [];
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        CLIENT,
        protoFile,
        GrpcStreamBurstsTest.address,
        method,
        String(count),
        source,
        leave
      ],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["pipe", "pipe", "inherit"] }
    );
    let output = "";
    child.stdout.on("data", data => (output += data));
    try {
      const closed = new Promise(resolve => child.on("close", resolve));
      if (leave) {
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
  async everyMessageIsReceived() {
    assert.strictEqual(await this.send("Sum", 10000), "10000");
    for (const [count, source] of [
      [10000, ""],
      [3000, LONGER_MARKDOWN]
    ] as [number, string][]) {
      const output = await withoutMarkdownClock(() => this.send("SaveAll", count, source));
      assert.strictEqual(output, String(count), `${count} ${source}`);
      assert.ok(fixtureState.notes.every((note, index) => note.title === `row ${index}`));
    }
  }

  @test({ timeout: 300000 })
  async aServerTooBusyAsksToTryAgain() {
    for (const method of ["Save", "SaveAll"]) {
      const output = await withExpiredMarkdownClock(() => this.send(method, 1, "a"));
      // UNAVAILABLE
      assert.match(output, /^14 (note\.)?source: The Markdown texts of the request take more than/, method);
    }
  }

  @test({ timeout: 300000 })
  async nothingIsParsedForAClientThatIsGone() {
    const fixture = useService("Fixture" as any) as any;
    const http = useService("HttpServer" as any) as any;
    for (const leave of ["cancel", "exit"]) {
      let end: string | undefined;
      let received = 0;
      http.server.once("request", (req: IncomingMessage) => {
        req.once("close", () => (received = fixtureState.notes.length));
      });
      const save = vi.spyOn(fixture, "saveAll").mockImplementation(async (notes: any) => {
        try {
          return await GrpcFixtureService.prototype.saveAll.call(fixture, notes);
        } catch (err) {
          end = (err as Error).name;
          throw err;
        }
      });
      try {
        await withoutMarkdownClock(async () => {
          // The next ones wait: the first two took more than what a stream can spend at once
          await this.send("SaveAll", 400, SLOW_MARKDOWN, leave, () => fixtureState.notes.length >= 2);
          await this.until(() => end !== undefined);
        });
      } finally {
        save.mockRestore();
      }
      assert.strictEqual(end, "OperationCancelledError", leave);
      const late = fixtureState.notes.length - received;
      assert.ok(late <= 1, `${late} messages after the end of the client, ${leave}`);
    }
  }
}
