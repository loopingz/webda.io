import { suite, test } from "@webda/test";
import * as assert from "assert";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { useService } from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { withExpiredMarkdownClock } from "@webda/core/lib/test/markdown.js";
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
};
if (method === "Save") client.Save({ note: { title: "row", body: "", source, raw: "", tags: ["a"] } }, done);
const call = method === "Save" ? { write() {}, end() {} } : client[method](done);
for (let i = 0; i < count; i++) {
  call.write(method === "Sum" ? { value: 1 } : { title: "row " + i, body: "", source, raw: "", tags: ["a"] });
}
if (leave) setTimeout(() => (leave === "cancel" ? call.cancel() : process.exit()), 1500);
else call.end();
`;

const MARKDOWN = "Some *text* with a [link](https://webda.io)";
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
   * @returns the total or the error it received
   */
  async send(method: string, count: number, source: string = "", leave: string = ""): Promise<string> {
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
      { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "pipe", "inherit"] }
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

  @test({ timeout: 90000 })
  async everyMessageIsReceived() {
    for (const count of [2000, 10000, 30000]) {
      assert.strictEqual(await this.send("Sum", count), String(count));
      for (const source of ["", MARKDOWN]) {
        assert.strictEqual(await this.send("SaveAll", count, source), String(count), `${count} ${source}`);
        assert.ok(fixtureState.notes.every((note, index) => note.title === `row ${index}`));
      }
    }
  }

  @test({ timeout: 90000 })
  async aServerTooBusyAsksToTryAgain() {
    for (const method of ["Save", "SaveAll"]) {
      const output = await withExpiredMarkdownClock(() => this.send(method, 1, "a"));
      // UNAVAILABLE
      assert.match(output, /^14 (note\.)?source: The Markdown texts of the request take more than/, method);
    }
  }

  @test({ timeout: 90000 })
  async nothingIsParsedForAClientThatIsGone() {
    for (const leave of ["cancel", "exit"]) {
      await this.send("SaveAll", 800, SLOW_MARKDOWN, leave);
      const received = fixtureState.notes.length;
      assert.ok(received > 0);
      // Longer than a message waits
      await new Promise(resolve => setTimeout(resolve, 8000));
      assert.ok(fixtureState.notes.length - received <= 1, `${fixtureState.notes.length - received} more, ${leave}`);
    }
  }
}
