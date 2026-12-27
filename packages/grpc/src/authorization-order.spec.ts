import { suite, test } from "@webda/test";
import * as assert from "assert";
import { connect } from "node:http2";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import {
  OperationContext,
  registerOperationAuthorizer,
  unregisterOperationAuthorizer,
  useService,
  type OperationAuthorizer
} from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { GRPC_FIXTURE_SERVICES, GrpcFixtureService, registerGrpcFixture } from "../test/fixture.js";
import { GrpcStatus } from "./grpc-stream.js";
import { GrpcService } from "./grpcservice.service.js";

const protoFile = join(mkdtempSync(join(tmpdir(), "grpc-order-")), "app.proto");

/**
 * @param payload - the message
 * @param flag - the compression flag
 * @returns its frame
 */
function frame(payload: Buffer, flag = 0): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt8(flag, 0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

/**
 * @param text - the first field, a string
 * @returns the message
 */
const message = (text: string) => frame(Buffer.concat([Buffer.from([0x0a, text.length]), Buffer.from(text)]));

@suite
class GrpcAuthorizationOrderTest extends WebdaApplicationTest {
  port: number;
  decoded = 0;

  /** @returns the configuration */
  getTestConfiguration(): any {
    return {
      services: {
        ...GRPC_FIXTURE_SERVICES,
        HttpServer: { type: "Webda/HttpServer", port: 0, h2c: true },
        Grpc: { type: "Webda/GrpcService", protoFile, operations: ["Fixture.*"] }
      }
    };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/GrpcFixtureService", GrpcFixtureService);
    app.addModda("Webda/HttpServer", HttpServer);
    app.addModda("Webda/GrpcService", GrpcService);
  }

  /** Start the server, counting the messages it decodes */
  async beforeEach(): Promise<void> {
    await super.beforeEach();
    if (!this.port) {
      registerGrpcFixture();
      const service = useService("Grpc" as any) as unknown as GrpcService;
      await service.build();
      service.loadDefinitions();
      for (const definition of (service as any).rpcMethods.values()) {
        const decode = definition.requestDeserialize;
        definition.requestDeserialize = (data: Buffer) => {
          this.decoded++;
          return decode(data);
        };
      }
      const server = useService("HttpServer" as any) as any;
      await server.start("127.0.0.1", 0);
      for (let i = 0; i < 500 && !server.server?.listening; i++) await new Promise(r => setTimeout(r, 10));
      this.port = server.server.address().port;
    }
    this.decoded = 0;
  }

  /**
   * @param method - the RPC
   * @param data - what is sent
   * @param end - whether the request ends
   * @returns the status of the call
   */
  async call(method: string, data: Buffer, end = true): Promise<number> {
    const session = connect(`http://127.0.0.1:${this.port}`);
    try {
      const request = session.request(
        { ":method": "POST", ":path": `/webda.FixtureService/${method}`, "content-type": "application/grpc" },
        { endStream: false }
      );
      request.on("error", () => {});
      request.on("data", () => {});
      const status = new Promise<number>(resolve => {
        const found = (headers: any) => headers["grpc-status"] !== undefined && resolve(Number(headers["grpc-status"]));
        request.on("response", found);
        request.on("trailers", found);
      });
      request.write(data);
      if (end) request.end();
      return await status;
    } finally {
      session.destroy();
    }
  }

  @test
  async refusesBeforeTheMessages() {
    const authorizer: OperationAuthorizer = async () => "no";
    registerOperationAuthorizer(authorizer);
    const read = vi.spyOn(OperationContext.prototype, "getInput");
    try {
      for (const method of ["Echo", "Ticks", "Sum", "Connect"]) {
        for (const [name, data] of Object.entries({
          valid: message("hi"),
          empty: Buffer.alloc(0),
          undecodable: frame(Buffer.from([0x0f])),
          compressed: frame(Buffer.from("{}"), 1),
          huge: frame(Buffer.alloc(3 * 1024 * 1024, 0x0a))
        })) {
          assert.strictEqual(await this.call(method, data), GrpcStatus.PERMISSION_DENIED, `${method} ${name}`);
        }
        // The answer does not wait for the end of the message
        assert.strictEqual(await this.call(method, Buffer.from([0, 0]), false), GrpcStatus.PERMISSION_DENIED);
      }
      assert.strictEqual(this.decoded, 0);
      assert.strictEqual(read.mock.calls.length, 0, "no input was read");
    } finally {
      read.mockRestore();
      unregisterOperationAuthorizer(authorizer);
    }
  }

  @test
  async anAuthorizedCallerGetsTheSameAnswers() {
    assert.strictEqual(await this.call("Echo", message("hi")), GrpcStatus.OK);
    assert.strictEqual(this.decoded, 1);
    assert.strictEqual(await this.call("Echo", message("boom")), GrpcStatus.NOT_FOUND);
    assert.strictEqual(await this.call("Echo", frame(Buffer.from([0x0f]))), GrpcStatus.INVALID_ARGUMENT);
    assert.strictEqual(await this.call("Echo", frame(Buffer.from("{}"), 1)), GrpcStatus.UNIMPLEMENTED);
    assert.strictEqual(await this.call("Sum", Buffer.alloc(0)), GrpcStatus.OK);
  }
}
