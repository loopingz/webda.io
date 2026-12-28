import { suite, test } from "@webda/test";
import * as assert from "assert";
import { connect } from "node:http2";
import { connect as connectSocket } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import {
  OperationContext,
  registerOperation,
  registerOperationAuthorizer,
  registerSchema,
  unregisterOperationAuthorizer,
  useApplication,
  useCoreEvents,
  useService,
  type OperationAuthorizer
} from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { GRPC_FIXTURE_SERVICES, GrpcFixtureService, fixtureState, registerGrpcFixture } from "../test/fixture.js";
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
      // Every field is optional: an empty message is valid
      const optional: any = { type: "object", properties: { text: { type: "string" } } };
      useApplication().getSchemas()["Fixture.Optional.input"] = optional;
      registerSchema("Fixture.Optional.input", optional);
      for (const [id, input] of [
        ["Fixture.Optional", "Fixture.Optional.input"],
        ["Fixture.Nothing", "void"]
      ]) {
        registerOperation(id, { service: "Fixture", method: "echo", input, output: "Fixture.Echo.output" });
      }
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

  /**
   * Send the start of a call then RST_STREAM, frame by frame: Node's client may end the request before it resets it
   * @param method - the RPC
   * @param data - what is sent before the cancellation
   */
  async cancel(method: string, data: Buffer): Promise<void> {
    const http2Frame = (type: number, flags: number, stream: number, payload: Buffer) => {
      const header = Buffer.alloc(9);
      header.writeUIntBE(payload.length, 0, 3);
      header.writeUInt8(type, 3);
      header.writeUInt8(flags, 4);
      header.writeUInt32BE(stream, 5);
      return Buffer.concat([header, payload]);
    };
    // HPACK literals, neither indexed nor compressed
    const text = (value: string) => Buffer.concat([Buffer.from([value.length]), Buffer.from(value)]);
    const headers = Object.entries({
      ":method": "POST",
      ":scheme": "http",
      ":path": `/webda.FixtureService/${method}`,
      ":authority": "localhost",
      "content-type": "application/grpc"
    }).map(([name, value]) => Buffer.concat([Buffer.from([0]), text(name), text(value)]));
    const socket = connectSocket(this.port, "127.0.0.1");
    socket.on("error", () => {});
    socket.resume();
    socket.write(
      Buffer.concat([
        Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"),
        http2Frame(4, 0, 0, Buffer.alloc(0)), // SETTINGS
        http2Frame(1, 4, 1, Buffer.concat(headers)), // HEADERS, END_HEADERS
        http2Frame(0, 0, 1, data) // DATA
      ])
    );
    await new Promise(resolve => setTimeout(resolve, 50));
    socket.write(http2Frame(3, 0, 1, Buffer.from([0, 0, 0, 8]))); // RST_STREAM, CANCEL
    await new Promise(resolve => setTimeout(resolve, 20));
    socket.destroy();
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
  async aMessageThatFailedNeverRunsTheOperation() {
    fixtureState.echoCalls = 0;
    const failures: [Buffer, number][] = [
      [frame(Buffer.from([0x0f])), GrpcStatus.INVALID_ARGUMENT],
      [frame(Buffer.from("{}"), 1), GrpcStatus.UNIMPLEMENTED],
      [Buffer.from([0, 0x7f, 0, 0, 0]), GrpcStatus.RESOURCE_EXHAUSTED],
      // The request ends in the middle of a message: in its header, then in its content
      [Buffer.from([0]), GrpcStatus.INTERNAL],
      [message("hi").subarray(0, 7), GrpcStatus.INTERNAL]
    ];
    // An authorizer that reads the input itself does not change it
    const reader: OperationAuthorizer = async context => {
      await context.getInput();
      return true;
    };
    for (const authorizer of [undefined, reader]) {
      if (authorizer) registerOperationAuthorizer(authorizer);
      try {
        for (const method of ["Optional", "Nothing"]) {
          for (const [data, status] of failures) {
            assert.strictEqual(await this.call(method, data), status, method);
          }
          // The client leaves before its message
          const ended = new Promise<void>(resolve => {
            const off = useCoreEvents("Webda.OperationFailure", () => {
              off();
              resolve();
            });
          });
          await this.cancel(method, Buffer.from([0]));
          await ended;
        }
        assert.strictEqual(fixtureState.echoCalls, 0);
      } finally {
        if (authorizer) unregisterOperationAuthorizer(authorizer);
      }
    }
    // A stream whose first message already failed
    const summed = vi.spyOn(useService("Fixture" as any) as any, "sum");
    const slow: OperationAuthorizer = async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
      return true;
    };
    registerOperationAuthorizer(slow);
    try {
      for (const [data, status] of failures) {
        assert.strictEqual(await this.call("Sum", data), status);
      }
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.strictEqual(summed.mock.calls.length, 0);
    } finally {
      unregisterOperationAuthorizer(slow);
      summed.mockRestore();
    }
    // An empty message is an empty input, no message is none
    assert.strictEqual(await this.call("Optional", message("hi")), GrpcStatus.OK);
    assert.strictEqual(await this.call("Optional", frame(Buffer.alloc(0))), GrpcStatus.OK);
    assert.strictEqual(await this.call("Optional", Buffer.alloc(0)), GrpcStatus.UNIMPLEMENTED);
    assert.strictEqual(fixtureState.echoCalls, 2);
  }

  @test
  async anAuthorizerCanReadTheInputItself() {
    const texts: any[] = [];
    // Does not check `probe`
    const reader: OperationAuthorizer = async context => {
      const [first, second] = await Promise.all([context.getInput(), context.getInput()]);
      texts.push(first.text, second.text);
      return first.text !== "no";
    };
    registerOperationAuthorizer(reader);
    try {
      assert.strictEqual(await this.call("Echo", message("hi")), GrpcStatus.OK);
      assert.deepStrictEqual(texts, ["hi", "hi", "hi", "hi"]);
      assert.strictEqual(await this.call("Echo", message("no")), GrpcStatus.PERMISSION_DENIED);
    } finally {
      unregisterOperationAuthorizer(reader);
    }
  }

  @test
  async randomAuthorizersRefuseWhatTheyRefusedOnTheWholeInput() {
    // Each authorizer, and whether it allows an input when it is asked once the input is there
    const authorizers: [OperationAuthorizer, (text?: string) => boolean][] = [
      [async () => true, () => true],
      [async () => "no", () => false],
      [async (_context, _id, _operation, { probe }) => probe || "late", () => false],
      [async (_c, _i, _o, { probe, input }) => probe || input.text !== "no" || "no", text => text !== "no"],
      [async context => (await context.getInput()).text !== "no" || "no", text => text !== "no"],
      [
        async () => {
          await new Promise(resolve => setTimeout(resolve, 2));
          return true;
        },
        () => true
      ],
      [Object.assign(async () => true as const, { needsInput: false }), () => true],
      [Object.assign(async () => "no" as const, { needsInput: false }), () => false]
    ];
    const messages: { data: Buffer; text?: string; failure?: number }[] = [
      { data: message("hi"), text: "hi" },
      { data: message("no"), text: "no" },
      { data: frame(Buffer.alloc(0)) },
      { data: Buffer.alloc(0), failure: GrpcStatus.UNIMPLEMENTED },
      { data: frame(Buffer.from([0x0f])), failure: GrpcStatus.INVALID_ARGUMENT },
      { data: frame(Buffer.from("{}"), 1), failure: GrpcStatus.UNIMPLEMENTED },
      { data: Buffer.from([0, 0x7f, 0, 0, 0]), failure: GrpcStatus.RESOURCE_EXHAUSTED }
    ];
    let seed = 7;
    const pick = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * max);
    };
    for (let i = 0; i < 300; i++) {
      const chosen = Array.from({ length: pick(4) }, () => authorizers[pick(authorizers.length)]);
      const { data, text, failure } = messages[pick(messages.length)];
      const allowed = chosen.every(([, allows]) => allows(text));
      chosen.forEach(([authorizer]) => registerOperationAuthorizer(authorizer));
      fixtureState.echoCalls = 0;
      try {
        const status = await this.call("Optional", data);
        const label = `case ${i}`;
        assert.strictEqual(fixtureState.echoCalls, allowed && failure === undefined ? 1 : 0, label);
        if (failure === undefined) {
          assert.strictEqual(status, allowed ? GrpcStatus.OK : GrpcStatus.PERMISSION_DENIED, label);
        } else {
          assert.ok([failure, GrpcStatus.PERMISSION_DENIED].includes(status), label);
        }
      } finally {
        chosen.forEach(([authorizer]) => unregisterOperationAuthorizer(authorizer));
      }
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
