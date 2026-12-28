import { suite, test } from "@webda/test";
import * as assert from "assert";
import { connect, type ClientHttp2Session } from "node:http2";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, vi } from "vitest";
import * as protoLoader from "@grpc/proto-loader";
import { type WebContext, createSubnetChecker, useContext, useCoreEvents, useService } from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { GRPC_FIXTURE_SERVICES, GrpcFixtureService, fixtureState, registerGrpcFixture } from "../test/fixture.js";
import { GrpcStatus, parseGrpcTimeout } from "./grpc-stream.js";
import { GrpcService, GrpcServiceParameters } from "./grpcservice.service.js";

const protoFile = join(mkdtempSync(join(tmpdir(), "grpc-deadlines-")), "app.proto");

/**
 * Polls until a condition holds
 * @param check - the condition
 * @param ms - timeout
 */
async function until(check: () => boolean, ms = 15000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise(r => setTimeout(r, 10));
  }
}

/** What a client saw of a call */
type Call = { status?: string; message?: string; closed: boolean; messages: number; end(frame?: Buffer): void };

@suite
class GrpcDeadlinesTest extends WebdaApplicationTest {
  session: ClientHttp2Session;
  definition: any;

  getTestConfiguration(): any {
    return {
      services: {
        ...GRPC_FIXTURE_SERVICES,
        HttpServer: { type: "Webda/HttpServer", port: 0, h2c: true, maxConcurrentStreams: 300 },
        Grpc: {
          type: "Webda/GrpcService",
          protoFile,
          operations: ["Fixture.*"],
          requestTimeout: 200,
          streamIdleTimeout: 3000
        }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/GrpcFixtureService", GrpcFixtureService);
    app.addModda("Webda/HttpServer", HttpServer);
    app.addModda("Webda/GrpcService", GrpcService);
  }

  /** @returns the gRPC service */
  get service(): GrpcService {
    return useService("Grpc" as any) as unknown as GrpcService;
  }

  /**
   * Start the h2c server once and connect an HTTP/2 client: the calls are written frame by frame
   * @returns the client session
   */
  async connect(): Promise<ClientHttp2Session> {
    if (this.session) return this.session;
    registerGrpcFixture();
    await this.service.build();
    this.service.loadDefinitions();
    const http = useService("HttpServer" as any) as any;
    await http.start("127.0.0.1", 0);
    await until(() => http.server?.listening);
    this.definition = protoLoader.loadSync(protoFile, { keepCase: true, defaults: true, oneofs: false });
    this.session = connect(`http://127.0.0.1:${http.server.address().port}`);
    this.session.on("error", () => {});
    await new Promise(resolve => this.session.once("remoteSettings", resolve));
    return this.session;
  }

  async afterAll() {
    this.session?.destroy();
    await (useService("HttpServer" as any) as any)?.stop?.();
    await super.afterAll?.();
  }

  /**
   * A framed request message
   * @param method - the method
   * @param message - the message
   * @returns the frame
   */
  frame(method: string, message: any): Buffer {
    const body: Buffer = this.definition["webda.FixtureService"][method].requestSerialize(message);
    const header = Buffer.alloc(5);
    header.writeUInt32BE(body.length, 1);
    return Buffer.concat([header, body]);
  }

  /**
   * Open a call, sending its headers only
   * @param method - the method
   * @param metadata - the metadata of the call
   * @returns what the client sees of it
   */
  async open(method: string, metadata: Record<string, string> = {}): Promise<Call> {
    const session = await this.connect();
    const req = session.request({
      ":method": "POST",
      ":path": `/webda.FixtureService/${method}`,
      "content-type": "application/grpc",
      te: "trailers",
      ...metadata
    });
    const call: Call = { closed: false, messages: 0, end: frame => req.end(frame) };
    const read = (headers: any) => {
      call.status = headers["grpc-status"] ?? call.status;
      call.message = headers["grpc-message"] ?? call.message;
    };
    req.on("response", read);
    req.on("trailers", read);
    req.on("data", () => call.messages++);
    req.on("error", () => {});
    // The server ended its side: a gRPC client then resets a call it had not finished sending
    req.on("end", () => req.close());
    req.on("close", () => (call.closed = true));
    return call;
  }

  @test
  async aCallWithoutItsRequestMessageExpires() {
    const before = fixtureState.echoCalls;
    const calls: Call[] = [];
    for (let i = 0; i < 200; i++) calls.push(await this.open("Echo"));
    // Nothing more is sent: the server ends every call by itself
    await until(() => calls.every(call => call.closed));
    assert.deepStrictEqual([...new Set(calls.map(call => call.status))], [String(GrpcStatus.DEADLINE_EXCEEDED)]);
    assert.strictEqual(decodeURIComponent(calls[0].message!), "The request message was not received in time");
    assert.strictEqual(fixtureState.echoCalls, before, "the operation never ran");
    assert.strictEqual((this.service as any).calls, 0);
    // A call that sends its message is served
    const served = await this.open("Echo");
    served.end(this.frame("Echo", { text: "hi" }));
    await until(() => served.closed);
    assert.strictEqual(served.status, "0");
  }

  @test
  async theDeadlineOfTheClientIsHonoured() {
    fixtureState.ticksClosed = false;
    const call = await this.open("Ticks", { "grpc-timeout": "100m" });
    call.end(this.frame("Ticks", { n: 3 }));
    // The operation waits after its first tick: the deadline ends it
    await until(() => call.closed);
    assert.strictEqual(call.status, String(GrpcStatus.DEADLINE_EXCEEDED));
    assert.strictEqual(decodeURIComponent(call.message!), "Deadline exceeded");
    assert.strictEqual(call.messages, 1);
    // The operation is cancelled: it stops when it comes back from what it awaits
    fixtureState.open();
    await until(() => fixtureState.ticksClosed);
  }

  @test
  async aDeadlineAfterTheClientLeftAnswersNothing() {
    fixtureState.ticksClosed = false;
    const session = await this.connect();
    const req = session.request({
      ":method": "POST",
      ":path": "/webda.FixtureService/Ticks",
      "content-type": "application/grpc",
      te: "trailers",
      "grpc-timeout": "300m"
    });
    req.on("error", () => {});
    const received = new Promise(resolve => req.once("data", resolve));
    req.end(this.frame("Ticks", { n: 3 }));
    await received;
    // The client cancels while the operation waits: its deadline then passes on a call that is already over
    req.close();
    await new Promise(resolve => setTimeout(resolve, 2500));
    fixtureState.open();
    await until(() => fixtureState.ticksClosed);
    await until(() => (this.service as any).calls === 0);
  }

  @test
  async anIdleStreamExpires() {
    fixtureState.connectClosed = false;
    // A bidirectional call: the server greets, then nobody sends anything and the client never ends its side
    const call = await this.open("Connect");
    await until(() => call.closed);
    assert.strictEqual(call.status, String(GrpcStatus.DEADLINE_EXCEEDED));
    assert.strictEqual(decodeURIComponent(call.message!), "The stream stayed idle for too long");
    assert.strictEqual(call.messages, 1);
    await until(() => fixtureState.connectClosed);
    await until(() => (this.service as any).calls === 0);
  }

  @test
  async theCallsAreLimited() {
    const session = await this.connect();
    assert.strictEqual(session.remoteSettings.maxConcurrentStreams, 300);
    const parameters = this.service.getParameters();
    parameters.maxConcurrentCalls = 1;
    try {
      const held = await this.open("Ticks");
      held.end(this.frame("Ticks", { n: 2 }));
      await until(() => held.messages === 1);
      const refused = await this.open("Echo");
      refused.end(this.frame("Echo", { text: "hi" }));
      await until(() => refused.closed);
      assert.strictEqual(refused.status, String(GrpcStatus.RESOURCE_EXHAUSTED));
      assert.strictEqual(decodeURIComponent(refused.message!), "Too many calls in progress");
      fixtureState.open();
      await until(() => held.closed);
      assert.strictEqual(held.status, "0");
      // The place is free again
      const served = await this.open("Echo");
      served.end(this.frame("Echo", { text: "hi" }));
      await until(() => served.closed);
      assert.strictEqual(served.status, "0");
    } finally {
      parameters.maxConcurrentCalls = 10000;
    }
  }

  @test
  async theOriginComesFromTheConnection() {
    const seen: any[] = [];
    const off = useCoreEvents("Webda.BeforeOperation", () => {
      const http = useContext<WebContext>().getHttpContext();
      seen.push([http.getClientIp(), http.getProtocol(), http.getHostName(), http.getMethod()]);
    });
    const http = useService("HttpServer" as any) as any;
    const echo = async (metadata: Record<string, string>) => {
      const call = await this.open("Echo", metadata);
      call.end(this.frame("Echo", { text: "hi" }));
      await until(() => call.closed);
      return call.status;
    };
    try {
      assert.strictEqual(await echo({}), "0");
      assert.deepStrictEqual(seen.pop(), ["127.0.0.1", "http:", "127.0.0.1", "POST"]);
      // The headers of a proxy from a peer that is not one: refused, as the HTTP server does
      for (const name of ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port"]) {
        assert.strictEqual(await echo({ [name]: "198.51.100.4" }), String(GrpcStatus.PERMISSION_DENIED), name);
      }
      assert.deepStrictEqual(seen, []);
      // From a trusted proxy they are read
      http.subnetChecker = createSubnetChecker(["127.0.0.1"]);
      const forwarded = {
        "x-forwarded-for": "198.51.100.4",
        "x-forwarded-host": "api.example.com",
        "x-forwarded-proto": "https"
      };
      assert.strictEqual(await echo(forwarded), "0");
      assert.deepStrictEqual(seen.pop(), ["198.51.100.4", "https:", "api.example.com", "POST"]);
    } finally {
      http.subnetChecker = undefined;
      off();
    }
  }
}

describe("gRPC deadlines", () => {
  it("reads the grpc-timeout header", () => {
    assert.strictEqual(parseGrpcTimeout("2H"), 7_200_000);
    assert.strictEqual(parseGrpcTimeout("3M"), 180_000);
    assert.strictEqual(parseGrpcTimeout("4S"), 4000);
    assert.strictEqual(parseGrpcTimeout(["250m", "1S"]), 250);
    assert.strictEqual(parseGrpcTimeout("1500u"), 2);
    assert.strictEqual(parseGrpcTimeout("10n"), 1);
    for (const malformed of [undefined, "", "10", "S", "123456789S", "-1S", "1 S", "1s"]) {
      assert.strictEqual(parseGrpcTimeout(malformed), undefined, String(malformed));
    }
  });

  it("arms the deadlines of a call", () => {
    vi.useFakeTimers();
    try {
      const expired: string[] = [];
      const arm = (parameters: any, streaming: string, timeout?: string) =>
        (new GrpcService("grpc", new GrpcServiceParameters().load(parameters)) as any).armDeadlines(
          { headers: timeout ? { "grpc-timeout": timeout } : {} },
          streaming,
          (message: string) => expired.push(message)
        );
      // A unary call: its request message, then the longest duration
      let deadlines = arm({}, "none");
      vi.advanceTimersByTime(59_000);
      deadlines.received();
      vi.advanceTimersByTime(3_500_000);
      assert.deepStrictEqual(expired, []);
      vi.advanceTimersByTime(60_000);
      assert.deepStrictEqual(expired.splice(0), ["Deadline exceeded"]);
      deadlines.clear();
      deadlines = arm({}, "none");
      vi.advanceTimersByTime(60_000);
      assert.deepStrictEqual(expired.splice(0), ["The request message was not received in time"]);
      deadlines.clear();
      // The client asks for less than the server allows, or for more
      deadlines = arm({ requestTimeout: 0 }, "none", "5S");
      vi.advanceTimersByTime(5000);
      assert.deepStrictEqual(expired.splice(0), ["Deadline exceeded"]);
      deadlines = arm({ requestTimeout: 0, maxCallDuration: 1000 }, "none", "5S");
      vi.advanceTimersByTime(1000);
      assert.deepStrictEqual(expired.splice(0), ["Deadline exceeded"]);
      // A delay longer than a timer accepts does not expire the call at once
      deadlines = arm({ requestTimeout: 0, maxCallDuration: 0 }, "none", "99999999H");
      vi.advanceTimersByTime(100_000_000);
      assert.deepStrictEqual(expired, []);
      deadlines.clear();
      // No limit at all
      deadlines = arm({ requestTimeout: 0, maxCallDuration: 0, streamIdleTimeout: 0 }, "bidi");
      deadlines.active();
      vi.advanceTimersByTime(100_000_000);
      assert.deepStrictEqual(expired, []);
      // A stream: every message postpones the idle timeout; a server stream also waits for its request
      deadlines = arm({}, "client");
      for (let i = 0; i < 10; i++) {
        vi.advanceTimersByTime(200_000);
        deadlines.active();
      }
      assert.deepStrictEqual(expired, []);
      vi.advanceTimersByTime(300_000);
      assert.deepStrictEqual(expired.splice(0), ["The stream stayed idle for too long"]);
      deadlines.clear();
      deadlines = arm({}, "server");
      vi.advanceTimersByTime(60_000);
      assert.deepStrictEqual(expired.splice(0), ["The request message was not received in time"]);
      deadlines.clear();
      vi.advanceTimersByTime(100_000_000);
      assert.deepStrictEqual(expired, []);
      // A request without headers
      (new GrpcService("grpc", new GrpcServiceParameters().load({})) as any).armDeadlines({}, "none", () => {}).clear();
    } finally {
      vi.useRealTimers();
    }
  });
});
