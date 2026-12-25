import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { Operation, Service, useService } from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { GrpcStatus } from "./grpc-stream.js";
import { GrpcService } from "./grpcservice.service.js";

const directory = mkdtempSync(join(tmpdir(), "grpc-exposure-"));
const generatedFile = join(directory, "generated.proto");
const writtenFile = join(directory, "written.proto");

/** Operations called, in order */
const calls: string[] = [];

/** A served operation, and those kept out of gRPC */
class TasksService extends Service {
  /** An operation every transport serves */
  @Operation()
  async open(): Promise<void> {
    calls.push("open");
  }

  /** An operation no transport serves */
  @Operation({ hidden: true })
  async internal(): Promise<void> {
    calls.push("internal");
  }

  /** An operation the other transports serve */
  @Operation({ grpc: false })
  async restOnly(): Promise<void> {
    calls.push("restOnly");
  }

  /** A server stream every transport serves */
  @Operation()
  async *watch(): AsyncGenerator<{ index: number }> {
    calls.push("watch");
    yield { index: 1 };
  }

  /** A server stream no transport serves */
  @Operation({ hidden: true })
  async *internalWatch(): AsyncGenerator<{ index: number }> {
    calls.push("internalWatch");
    yield { index: 1 };
  }

  /** A server stream the other transports serve */
  @Operation({ grpc: false })
  async *restOnlyWatch(): AsyncGenerator<{ index: number }> {
    calls.push("restOnlyWatch");
    yield { index: 1 };
  }
}

/**
 * Call a method without a gRPC client, which replaces what the server sends when a call is refused before any message
 * @param port - the port of the server
 * @param method - the method of the service
 * @returns the status and the message the server sends, in the headers or in the trailers
 */
async function answerOf(port: number, method: string): Promise<{ status: unknown; message: string }> {
  const session = connect(`http://127.0.0.1:${port}`);
  try {
    return await new Promise((resolve, reject) => {
      const request = session.request({
        ":method": "POST",
        ":path": `/webda.TasksService/${method}`,
        "content-type": "application/grpc",
        te: "trailers"
      });
      const received: Record<string, unknown> = {};
      request.on("response", headers => Object.assign(received, headers));
      request.on("trailers", headers => Object.assign(received, headers));
      request.on("error", reject);
      request.on("end", () =>
        resolve({
          status: received["grpc-status"],
          message: decodeURIComponent(String(received["grpc-message"] ?? ""))
        })
      );
      request.resume();
      // An empty message
      request.end(Buffer.from([0, 0, 0, 0, 0]));
    });
  } finally {
    session.close();
  }
}

/** What the proto file names does not decide what is served: the operations do */
@suite
class GrpcExposureTest extends WebdaApplicationTest {
  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        Tasks: { type: "Webda/TasksService" },
        HttpServer: { type: "Webda/HttpServer", port: 0, h2c: true },
        Grpc: { type: "Webda/GrpcService", protoFile: writtenFile }
      }
    };
  }

  /**
   * Register the services, and write a proto file that names every operation
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/TasksService", TasksService);
    app.addModda("Webda/HttpServer", HttpServer);
    app.addModda("Webda/GrpcService", GrpcService);
    writeFileSync(
      writtenFile,
      `syntax = "proto3";
package webda;
message Nothing {}
message Tick { double index = 1; }
service TasksService {
  rpc Open(Nothing) returns (Nothing);
  rpc Internal(Nothing) returns (Nothing);
  rpc RestOnly(Nothing) returns (Nothing);
  rpc Unknown(Nothing) returns (Nothing);
  rpc Watch(Nothing) returns (stream Tick);
  rpc InternalWatch(Nothing) returns (stream Tick);
  rpc RestOnlyWatch(Nothing) returns (stream Tick);
  rpc UnknownWatch(Nothing) returns (stream Tick);
}
`
    );
  }

  @test
  async theGeneratedFileOnlyHasTheServedOperations() {
    const service = new GrpcService("Generator", GrpcService.createConfiguration({ protoFile: generatedFile }));
    await service.build();
    const methods = [...readFileSync(generatedFile, "utf-8").matchAll(/rpc (\w+)\(/g)].map(match => match[1]);
    assert.deepStrictEqual(
      methods.filter(method => /Open|Internal|RestOnly|Watch/.test(method)),
      ["Open", "Watch"]
    );
  }

  @test
  async anExcludedOperationIsAnUnknownMethodWhateverTheFileNames() {
    const http = useService("HttpServer" as any) as any;
    await http.start("127.0.0.1", 0);
    const { port } = http.server.address();
    calls.length = 0;
    try {
      assert.deepStrictEqual(await answerOf(port, "Open"), { status: "0", message: "" });
      assert.deepStrictEqual(await answerOf(port, "Watch"), { status: "0", message: "" });
      assert.deepStrictEqual(calls, ["open", "watch"]);
      // The answer names the method called, and nothing tells an excluded operation from one that does not exist
      for (const method of ["Unknown", "Internal", "RestOnly", "UnknownWatch", "InternalWatch", "RestOnlyWatch"]) {
        assert.deepStrictEqual(await answerOf(port, method), {
          status: String(GrpcStatus.UNIMPLEMENTED),
          message: `Method not found: /webda.TasksService/${method}`
        });
      }
      assert.deepStrictEqual(calls, ["open", "watch"]);
    } finally {
      await http.stop();
    }
  }

  @test
  async aClientGetsTheErrorOfAnUnknownMethod() {
    const http = useService("HttpServer" as any) as any;
    await http.start("127.0.0.1", 0);
    const pkg: any = grpc.loadPackageDefinition(protoLoader.loadSync(writtenFile)).webda;
    const client = new pkg.TasksService(`127.0.0.1:${http.server.address().port}`, grpc.credentials.createInsecure());
    /**
     * Read a server stream to its end
     * @param method - its name
     * @returns the messages, and the code of the error if any
     */
    const read = (method: string) =>
      new Promise<{ messages: number; code?: number }>(resolve => {
        let messages = 0;
        const stream = client[method]({});
        stream.on("data", () => messages++);
        stream.on("error", (err: grpc.ServiceError) => resolve({ messages, code: err.code }));
        stream.on("end", () => resolve({ messages }));
      });
    calls.length = 0;
    try {
      assert.deepStrictEqual(await read("Watch"), { messages: 1 });
      const unknown = await read("UnknownWatch");
      assert.strictEqual(unknown.messages, 0);
      assert.deepStrictEqual(await read("InternalWatch"), unknown);
      assert.deepStrictEqual(await read("RestOnlyWatch"), unknown);
      assert.deepStrictEqual(calls, ["watch"]);
    } finally {
      client.close();
      await http.stop();
    }
  }
}
