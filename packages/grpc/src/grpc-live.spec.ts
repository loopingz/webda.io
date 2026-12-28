import { suite, test } from "@webda/test";
import * as assert from "assert";
import { EventEmitter } from "node:events";
import { connect, constants, type Http2ServerRequest } from "node:http2";
import { createConnection } from "node:net";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import {
  FeatureFlagProvider,
  HttpContext,
  InputTimeout,
  RevokedAccess,
  Session,
  type BearerTokenResolver,
  type OperationAuthorizer,
  type WebContext,
  WebdaError,
  registerBearerResolver,
  registerFeatureFlagProvider,
  callOperation,
  checkModelPermission,
  registerOperation,
  registerOperationAuthorizer,
  registerUserResolver,
  unregisterBearerResolver,
  unregisterFeatureFlagProvider,
  unregisterOperationAuthorizer,
  useContext,
  useCoreEvents,
  useInstanceStorage,
  useRouter,
  useService
} from "@webda/core";
import { HttpServer } from "@webda/core/lib/services/httpserver.service.js";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { GRPC_FIXTURE_SERVICES, GrpcFixtureService, fixtureState, registerGrpcFixture } from "../test/fixture.js";
import { GrpcOperationContext, toGrpcMessage } from "./grpc-context.js";
import { GrpcService } from "./grpcservice.service.js";

const protoFile = join(mkdtempSync(join(tmpdir(), "grpc-live-")), "app.proto");

/**
 * Polls until a condition holds
 * @param check - the condition
 * @param ms - timeout
 */
async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise(r => setTimeout(r, 10));
  }
}

@suite
class GrpcLiveTest extends WebdaApplicationTest {
  client: any;

  getTestConfiguration(): any {
    return {
      services: {
        ...GRPC_FIXTURE_SERVICES,
        HttpServer: { type: "Webda/HttpServer", port: 0, h2c: true },
        Grpc: {
          type: "Webda/GrpcService",
          protoFile,
          operations: ["Fixture.*"],
          maxQueuedMessages: 5,
          maxQueuedBytes: 1000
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

  /** Registers the fixture, writes and loads its proto, starts the h2c server once, and connects a client. */
  async connect(): Promise<any> {
    if (this.client) return this.client;
    registerGrpcFixture();
    const service = useService("Grpc" as any) as unknown as GrpcService;
    await service.build();
    service.loadDefinitions();
    const http = useService("HttpServer" as any) as any;
    await http.start("127.0.0.1", 0);
    await until(() => http.server?.listening);
    const definition = protoLoader.loadSync(protoFile, {
      keepCase: true,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: false // the client would add `_field` markers for proto3 optional fields
    });
    const pkg: any = grpc.loadPackageDefinition(definition).webda;
    this.client = new pkg.FixtureService(`127.0.0.1:${http.server.address().port}`, grpc.credentials.createInsecure());
    return this.client;
  }

  async afterAll() {
    this.client?.close();
    await super.afterAll?.();
  }

  @test
  async unaryCallsSeeTheMetadata() {
    const client = await this.connect();
    const metadata = new grpc.Metadata();
    metadata.set("authorization", "Bearer u1");
    const out = await new Promise<any>((resolve, reject) =>
      client.Echo({ text: "hi" }, metadata, (err: Error, res: any) => (err ? reject(err) : resolve(res)))
    );
    assert.deepStrictEqual(out, { text: "hi", authorization: "Bearer u1" });
  }

  @test
  async checksAndListenersRunAsTheCaller() {
    const client = await this.connect();
    const seen: string[] = [];
    const record = (name: string) => {
      const context = useContext<WebContext>();
      const caller = context.isGlobalContext()
        ? "system"
        : context.getHttpContext().getUniqueHeader("authorization", "none");
      seen.push(`${name} ${caller}`);
    };
    const authorizer: OperationAuthorizer = async () => {
      record("authorizer");
      return true;
    };
    const unsubscribe = useCoreEvents("Webda.BeforeOperation", () => record("listener"));
    registerOperationAuthorizer(authorizer);
    try {
      const metadata = new grpc.Metadata();
      metadata.set("authorization", "Bearer c1");
      await new Promise<any>((resolve, reject) =>
        client.Echo({ text: "hi" }, metadata, (err: Error, res: any) => (err ? reject(err) : resolve(res)))
      );
    } finally {
      unregisterOperationAuthorizer(authorizer);
      unsubscribe();
    }
    // The authorizer is asked before the message is read, then with it
    assert.deepStrictEqual(seen, ["authorizer Bearer c1", "authorizer Bearer c1", "listener Bearer c1"]);
  }

  @test
  async aDisabledOperationIsNotFound() {
    const client = await this.connect();
    const calls = fixtureState.echoCalls;
    const err: any = await new Promise(resolve => client.Hidden({ text: "hi" }, (e: Error) => resolve(e)));
    assert.strictEqual(err.code, grpc.status.NOT_FOUND);
    assert.match(err.details, /Fixture.Hidden Unknown/);
    assert.strictEqual(fixtureState.echoCalls, calls);
    // The same call once a provider turns the flag on
    const provider: FeatureFlagProvider = { isEnabled: flag => (flag === "grpc-hidden" ? true : undefined) };
    registerFeatureFlagProvider(provider);
    try {
      const out = await new Promise<any>((resolve, reject) =>
        client.Hidden({ text: "hi" }, (e: Error, res: any) => (e ? reject(e) : resolve(res)))
      );
      assert.strictEqual(out.text, "hi");
    } finally {
      unregisterFeatureFlagProvider(provider);
    }
  }

  @test
  async unaryErrorsBeforeAnyMessageAreStatuses() {
    const client = await this.connect();
    const err: any = await new Promise(resolve => client.Echo({ text: "boom" }, (e: Error) => resolve(e)));
    assert.strictEqual(err.code, grpc.status.NOT_FOUND);
    assert.match(err.details, /Nothing to echo/);
  }

  @test
  async aFailedStreamIsNotCalledOrWrittenTo() {
    await this.connect();
    const http = useService("HttpServer" as any) as any;
    const session = connect(`http://127.0.0.1:${http.server.address().port}`);
    const request = session.request({
      ":method": "POST",
      ":path": "/webda.FixtureService/Echo",
      "content-type": "application/grpc"
    });
    const trailers = new Promise<any>(resolve => request.on("trailers", resolve));
    const headers = new Promise<any>(resolve => request.on("response", resolve));
    request.on("data", () => {});
    // A compressed frame: the stream fails with UNIMPLEMENTED and then sees the end of the request
    request.end(Buffer.from([1, 0, 0, 0, 2, 123, 125]));
    const received = { ...(await headers), ...(await Promise.race([trailers, new Promise(r => setTimeout(r, 200))])) };
    session.close();
    assert.strictEqual(received["grpc-status"], String(grpc.status.UNIMPLEMENTED));
  }

  @test
  async serverStreamingIsLive() {
    const client = await this.connect();
    fixtureState.ticksClosed = false;
    const got: number[] = [];
    const call = client.Ticks({ n: 3 });
    call.on("data", (m: any) => got.push(m.index));
    const ended = new Promise(resolve => call.on("status", resolve));
    await until(() => got.length === 1);
    await new Promise(r => setTimeout(r, 50));
    assert.deepStrictEqual(got, [1]); // the generator is still waiting at its gate
    fixtureState.open();
    const status: any = await ended;
    assert.strictEqual(status.code, grpc.status.OK);
    assert.deepStrictEqual(got, [1, 2, 3]);
    assert.strictEqual(fixtureState.ticksClosed, true);
  }

  @test
  async clientStreamingSums() {
    const client = await this.connect();
    const total = await new Promise<number>((resolve, reject) => {
      const call = client.Sum((err: Error, res: any) => (err ? reject(err) : resolve(res.total)));
      call.write({ value: 2 });
      call.write({ value: 3 });
      call.end();
    });
    assert.strictEqual(total, 5);
  }

  @test
  async authorizersGateClientStreaming() {
    const client = await this.connect();
    const asked: string[] = [];
    const refuse = async (_ctx: unknown, operationId: string): Promise<false> => {
      asked.push(operationId);
      return false;
    };
    registerOperationAuthorizer(refuse);
    try {
      const err: any = await new Promise(resolve => {
        const call = client.Sum((e: Error, res: any) => resolve(e ?? res));
        call.on("error", () => {});
        call.write({ value: 2 });
        call.end();
      });
      assert.strictEqual(err.code, grpc.status.PERMISSION_DENIED);
      assert.deepStrictEqual(asked, ["Fixture.Sum"]);
    } finally {
      unregisterOperationAuthorizer(refuse);
    }
  }

  @test
  async bidiIsLongLivedAndSeesTheMetadata() {
    const client = await this.connect();
    fixtureState.connectClosed = false;
    const metadata = new grpc.Metadata();
    metadata.set("authorization", "Bearer t1");
    const call = client.Connect(metadata);
    const got: string[] = [];
    call.on("data", (m: any) => got.push(m.frame));
    const status = new Promise<any>(resolve => call.on("status", resolve));
    await until(() => got.length === 1);
    call.write({ frame: "a" });
    await until(() => got.length === 2);
    call.write({ frame: "b" });
    await until(() => got.length === 3);
    assert.deepStrictEqual(got, ["hello Bearer t1", "echo a Bearer t1", "echo b Bearer t1"]);
    call.end(); // half-close: the input stream ends, the generator finishes
    assert.strictEqual((await status).code, grpc.status.OK);
    assert.strictEqual(fixtureState.connectClosed, true);
  }

  @test
  async cancelClosesTheGenerator() {
    const client = await this.connect();
    fixtureState.connectClosed = false;
    const call = client.Connect(new grpc.Metadata());
    const got: string[] = [];
    call.on("data", (m: any) => got.push(m.frame));
    call.on("error", () => {}); // CANCELLED, expected
    await until(() => got.length === 1);
    call.cancel();
    await until(() => fixtureState.connectClosed);
  }

  @test
  async streamedMessagesAreSanitizedLikeAUnaryInput() {
    const client = await this.connect();
    const note = {
      title: "<b>t</b>",
      body: "<b>b</b><script>s</script>",
      source: "a <i>b</i> & [c](javascript:d)",
      raw: "<b>r</b>",
      tags: ["<u>1</u>"]
    };
    const received = async (send: (done: (err: Error | null, res?: any) => void) => void) => {
      fixtureState.notes = [];
      await new Promise<void>((resolve, reject) => send(err => (err ? reject(err) : resolve())));
      return JSON.parse(JSON.stringify(fixtureState.notes[0]));
    };
    const unary = await received(done => client.Save({ note }, done));
    assert.deepStrictEqual(unary, {
      title: "t",
      body: "<b>b</b>",
      source: "a &lt;i>b&lt;/i> & [c](#)",
      raw: "<b>r</b>",
      tags: ["1"]
    });
    assert.deepStrictEqual(await received(done => client.SaveAll(done).end(note)), unary);
    const each = await received(done => {
      const call = client.SaveEach();
      call.on("error", done);
      call.on("data", () => call.end());
      call.on("end", () => done(null));
      call.write(note);
    });
    assert.deepStrictEqual(each, unary);
    // A message refused by the sanitization ends the call as an invalid one does, and never reaches the operation
    fixtureState.notes = [];
    const err: any = await new Promise(resolve => client.SaveAll(resolve).end({ ...note, source: ">".repeat(1000) }));
    assert.strictEqual(err.code, grpc.status.INVALID_ARGUMENT);
    assert.match(err.details, /source: Markdown nests more than 100/);
    assert.deepStrictEqual(fixtureState.notes, []);
  }

  @test
  async errorsBecomeStatuses() {
    const client = await this.connect();
    const call = client.Connect(new grpc.Metadata());
    const error = new Promise<any>(resolve => call.on("error", resolve));
    call.on("data", () => {});
    call.write({ frame: "fail" });
    const err = await error;
    assert.strictEqual(err.code, grpc.status.NOT_FOUND);
    assert.match(err.details, /No such frame/);
  }

  @test
  async internalErrorMessagesAreHidden() {
    const client = await this.connect();
    const err: any = await new Promise(resolve => client.Leak({ text: "x" }, (e: Error) => resolve(e)));
    assert.strictEqual(err.code, grpc.status.INTERNAL);
    assert.ok(!/secret/.test(err.details), err.details);
    assert.match(err.details, /Internal server error/);
    // A client error keeps its message
    const notFound: any = await new Promise(resolve => client.Echo({ text: "boom" }, (e: Error) => resolve(e)));
    assert.strictEqual(notFound.code, grpc.status.NOT_FOUND);
    assert.match(notFound.details, /Nothing to echo/);
  }

  @test
  async requestFiltersApplyToCalls() {
    const client = await this.connect();
    useRouter().registerRequestFilter({
      checkRequest: async ctx => ctx.getHttpContext().getUniqueHeader("x-block") !== "yes"
    });
    fixtureState.echoCalls = 0;
    const blocked = new grpc.Metadata();
    blocked.set("x-block", "yes");
    const err: any = await new Promise(resolve => client.Echo({ text: "hi" }, blocked, (e: Error) => resolve(e)));
    assert.strictEqual(err.code, grpc.status.PERMISSION_DENIED);
    assert.strictEqual(fixtureState.echoCalls, 0, "the operation must not run");
    const out = await new Promise<any>((resolve, reject) =>
      client.Echo({ text: "hi" }, (e: Error, res: any) => (e ? reject(e) : resolve(res)))
    );
    assert.strictEqual(out.text, "hi");
    assert.strictEqual(fixtureState.echoCalls, 1);
  }

  @test
  async floodingAnOperationThatDoesNotReadFailsWithResourceExhausted() {
    const client = await this.connect();
    fixtureState.floodClosed = false;
    const call = client.Flood(new grpc.Metadata());
    call.on("data", () => {});
    const error = new Promise<any>(resolve => call.on("error", resolve));
    for (let i = 0; i < 50; i++) call.write({ frame: `f${i}` });
    const err = await error;
    assert.strictEqual(err.code, grpc.status.RESOURCE_EXHAUSTED);
    await until(() => fixtureState.floodClosed);
  }

  @test
  async floodingBytesUnderTheMessageCapFailsWithResourceExhausted() {
    const client = await this.connect();
    fixtureState.floodClosed = false;
    const call = client.Flood(new grpc.Metadata());
    call.on("data", () => {});
    const error = new Promise<any>(resolve => call.on("error", resolve));
    // 3 messages of 600 bytes: under the 5 messages cap, over the 1000 bytes one
    for (let i = 0; i < 3; i++) call.write({ frame: "x".repeat(600) });
    const err = await error;
    assert.strictEqual(err.code, grpc.status.RESOURCE_EXHAUSTED);
    assert.match(err.details, /queued bytes/);
    await until(() => fixtureState.floodClosed);
  }

  @test
  async contextWaitsForDrainAndStopsOnCancel() {
    const response = new EventEmitter() as any;
    const sent: unknown[] = [];
    const stream = { send: (m: unknown) => (sent.push(m), false) } as any;
    const ctx = new GrpcOperationContext(new HttpContext("localhost", "POST", "/x"), stream, response);
    ctx.setExtension("operationStreaming", true);
    // Like a model: sent as its public form
    assert.strictEqual(ctx.write({ hidden: 2, toDTO: () => ({ a: 1 }) }), false);
    assert.deepStrictEqual(sent, [{ a: 1 }]);
    const drained = ctx.drained();
    response.emit("drain");
    await drained;
    ctx.cancel();
    assert.throws(() => ctx.write({ a: 2 }), WebdaError.OperationCancelledError);
    await assert.rejects(() => ctx.drained(), WebdaError.OperationCancelledError);
  }

  @test
  async anOperationCancellationWithAConnectedClientEndsWithCancelled() {
    const client = await this.connect();
    const err: any = await new Promise(resolve => client.Abort({ text: "x" }, (e: Error) => resolve(e)));
    assert.strictEqual(err.code, grpc.status.CANCELLED);
  }

  @test
  async aStreamFailingMidCallEndsTheOperation() {
    await this.connect();
    fixtureState.connectClosed = false;
    const http = useService("HttpServer" as any) as any;
    const session = connect(`http://127.0.0.1:${http.server.address().port}`);
    const request = session.request({
      ":method": "POST",
      ":path": "/webda.FixtureService/Connect",
      "content-type": "application/grpc"
    });
    const received: Record<string, any> = {};
    request.on("response", headers => Object.assign(received, headers));
    request.on("trailers", trailers => Object.assign(received, trailers));
    request.on("data", () => {});
    const closed = new Promise(resolve => request.on("end", resolve)); // the response is over; the request side stays open
    request.write(Buffer.from([0, 0, 0, 0, 3, 0x0a, 0x01, 0x61])); // { frame: "a" }
    await new Promise(r => setTimeout(r, 100));
    request.write(Buffer.from([1, 0, 0, 0, 0])); // compressed: the stream fails
    await closed;
    session.close();
    assert.strictEqual(received["grpc-status"], String(grpc.status.UNIMPLEMENTED));
    await until(() => fixtureState.connectClosed);
  }

  /**
   * Open a call with a raw HTTP/2 client, that can leave it unfinished
   * @param method - the method of the fixture
   * @param headers - more headers
   * @returns the request, the status headers received and the session to close
   */
  async rawCall(method: string, headers: Record<string, string> = {}) {
    await this.connect();
    const http = useService("HttpServer" as any) as any;
    const session = connect(`http://127.0.0.1:${http.server.address().port}`);
    const request = session.request({
      ":method": "POST",
      ":path": `/webda.FixtureService/${method}`,
      "content-type": "application/grpc",
      ...headers
    });
    const received: Record<string, any> = {};
    request.on("response", headers => Object.assign(received, headers));
    request.on("trailers", trailers => Object.assign(received, trailers));
    request.on("error", () => {});
    request.resume();
    return { request, received, session };
  }

  @test
  async aStreamedInputCutBeforeItsEndFails() {
    // { value: 1 } as a double or a float, whatever the generated type is
    const definition: any = protoLoader.loadSync((await this.connect(), protoFile), { keepCase: true });
    const message = definition["webda.FixtureService"].Sum.requestSerialize({ value: 1 });
    const frame = Buffer.concat([Buffer.from([0, 0, 0, 0, message.length]), message]);
    const run = async (leave: (request: any) => void) => {
      fixtureState.sums = [];
      const { request, session, received } = await this.rawCall("Sum");
      request.write(frame);
      await new Promise(r => setTimeout(r, 200));
      leave(request);
      await until(() => fixtureState.sums.length > 0);
      session.close();
      return { sums: fixtureState.sums, status: received["grpc-status"] };
    };
    const cut = ["cut after 1: OperationCancelledError"];
    assert.deepStrictEqual((await run(request => request.end())).sums, ["complete 1"]);
    // In the middle of a message, by the loss of the connection
    assert.deepStrictEqual(await run(request => request.end(frame.subarray(0, 7))), {
      sums: cut,
      status: String(grpc.status.INTERNAL)
    });
    assert.deepStrictEqual((await run(request => request.session.destroy())).sums, cut);
  }

  @test
  async aStreamedInputFailsWhenItsSessionEnds() {
    const definition: any = protoLoader.loadSync((await this.connect(), protoFile), { keepCase: true });
    const message = definition["webda.FixtureService"].Sum.requestSerialize({ value: 1 });
    const part = (value: any) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const resolver: BearerTokenResolver = {
      resolveBearer: async () => {
        const session = new Session();
        session.login("carol", "carol");
        return session;
      }
    };
    registerBearerResolver(resolver);
    try {
      fixtureState.sums = [];
      const exp = Math.ceil(Date.now() / 1000) + 1;
      const authorization = `Bearer ${part({ alg: "none", typ: "JWT" })}.${part({ exp })}.x`;
      const { request, received, session } = await this.rawCall("Sum", { authorization });
      request.write(Buffer.concat([Buffer.from([0, 0, 0, 0, message.length]), message]));
      await until(() => fixtureState.sums.length > 0, 15000);
      await until(() => received["grpc-status"] !== undefined);
      session.close();
      assert.deepStrictEqual(fixtureState.sums, ["cut after 1: OperationCancelledError"]);
      assert.strictEqual(received["grpc-status"], String(grpc.status.UNAUTHENTICATED));
    } finally {
      unregisterBearerResolver(resolver);
    }
  }

  @test
  async aResetCutsTheInputEvenAfterTheEndOfTheStream() {
    await this.connect();
    const { port } = (useService("HttpServer" as any) as any).server.address();
    const definition: any = protoLoader.loadSync(protoFile, { keepCase: true });
    const message = definition["webda.FixtureService"].Sum.requestSerialize({ value: 1 });
    // The frames are written by hand: what a client sends when it cancels depends on its version of Node.js
    const frame = (type: number, flags: number, payload: Buffer = Buffer.alloc(0), id = 1) => {
      const header = Buffer.alloc(9);
      header.writeUIntBE(payload.length, 0, 3);
      header[3] = type;
      header[4] = flags;
      header.writeUInt32BE(id, 5);
      return Buffer.concat([header, payload]);
    };
    const headers = Object.entries({
      ":method": "POST",
      ":scheme": "http",
      ":path": "/webda.FixtureService/Sum",
      ":authority": "localhost",
      "content-type": "application/grpc"
    }).flatMap(([name, value]) => [
      Buffer.from([0, name.length]),
      Buffer.from(name),
      Buffer.from([value.length, ...Buffer.from(value)])
    ]);
    const end = frame(0, 1);
    const reset = frame(3, 0, Buffer.from([0, 0, 0, constants.NGHTTP2_CANCEL]));
    const run = async (last: Buffer) => {
      fixtureState.sums = [];
      const socket = createConnection(port, "127.0.0.1");
      socket.on("error", () => {});
      socket.resume();
      socket.write(
        Buffer.concat([
          Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"),
          frame(4, 0, undefined, 0),
          frame(1, 4, Buffer.concat(headers)),
          frame(0, 0, Buffer.concat([Buffer.from([0, 0, 0, 0, message.length]), message]))
        ])
      );
      await new Promise(resolve => setTimeout(resolve, 200));
      socket.write(last);
      await until(() => fixtureState.sums.length > 0);
      socket.destroy();
      return fixtureState.sums;
    };
    assert.deepStrictEqual(await run(end), ["complete 1"]);
    assert.deepStrictEqual(await run(reset), ["cut after 1: OperationCancelledError"]);
    assert.deepStrictEqual(await run(Buffer.concat([end, reset])), ["cut after 1: OperationCancelledError"]);
  }

  @test
  async theCancellationsOfAnotherProcessCutTheInput() {
    await this.connect();
    const { server } = useService("HttpServer" as any) as any;
    fixtureState.connects = [];
    const calls = 150;
    // The client ended the stream before its reset: only then may the input look complete, when the reset is late
    let ended = 0;
    const count = (req: Http2ServerRequest) =>
      req.on("end", () => {
        // A reset alone ends the request too, once the stream is aborted
        if (!req.stream.aborted) ended++;
      });
    server.on("request", count);
    const script = `
      import * as grpc from "@grpc/grpc-js";
      import * as protoLoader from "@grpc/proto-loader";
      const [file, address] = process.argv.slice(1);
      const { webda } = grpc.loadPackageDefinition(protoLoader.loadSync(file, { keepCase: true, oneofs: false }));
      const client = new webda.FixtureService(address, grpc.credentials.createInsecure());
      for (let i = 0; i < ${calls}; i++) {
        await new Promise(resolve => {
          const call = client.Connect();
          call.on("error", () => resolve());
          // The echo of the message: the operation reads its input
          call.on("data", ({ frame }) => frame.startsWith("echo") && setTimeout(() => call.cancel(), 5));
          call.write({ frame: "a" });
        });
      }
      client.close();`;
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script, protoFile, `127.0.0.1:${server.address().port}`],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "ignore", "pipe"] }
    );
    let errors = "";
    child.stderr.on("data", data => (errors += data));
    try {
      const code = await new Promise(resolve => child.on("close", resolve));
      assert.strictEqual(code, 0, errors);
      await until(() => fixtureState.connects.length === calls);
    } finally {
      child.kill();
      server.off("request", count);
    }
    const cut = fixtureState.connects.filter(end => end === "OperationCancelledError").length;
    const complete = fixtureState.connects.filter(end => end === "complete").length;
    assert.strictEqual(cut + complete, calls, String(new Set(fixtureState.connects)));
    assert.ok(complete <= ended, `${complete} complete inputs, ${ended} ended streams`);
  }

  @test
  async aUnaryCallWithoutMessageDoesNotRun() {
    const client = await this.connect();
    fixtureState.echoCalls = 0;
    const { request, received, session } = await this.rawCall("Touch");
    const over = new Promise(resolve => request.on("close", resolve));
    request.end();
    await over;
    const reset = await this.rawCall("Touch");
    const left = new Promise(resolve => reset.request.on("close", resolve));
    await new Promise(r => setTimeout(r, 200));
    reset.request.close(constants.NGHTTP2_CANCEL);
    await left;
    // An empty message is one
    const out = await new Promise<any>((resolve, reject) =>
      client.Touch({}, (err: Error, res: any) => (err ? reject(err) : resolve(res)))
    );
    session.close();
    reset.session.close();
    assert.strictEqual(fixtureState.echoCalls, 1);
    assert.strictEqual(out.text, "none");
    assert.strictEqual(received["grpc-status"], String(grpc.status.UNIMPLEMENTED));
  }

  @test
  async drainedLeavesNoListenerAndStopsWhenTheResponseIsOver() {
    const response = new EventEmitter() as any;
    const ctx = new GrpcOperationContext(
      new HttpContext("localhost", "POST", "/x"),
      { send: () => true } as any,
      response
    );
    const baseline = ["drain", "close", "error"].map(name => response.listenerCount(name));
    for (let i = 0; i < 25; i++) {
      const wait = ctx.drained();
      response.emit("drain");
      await wait;
    }
    assert.deepStrictEqual(
      ["drain", "close", "error"].map(name => response.listenerCount(name)),
      baseline
    );
    const closing = ctx.drained();
    response.destroyed = true;
    response.emit("close");
    await assert.rejects(() => closing, WebdaError.OperationCancelledError);
    await assert.rejects(() => ctx.drained(), WebdaError.OperationCancelledError);
    ctx.setExtension("operationStreaming", true);
    assert.throws(() => ctx.write({ a: 1 }), WebdaError.OperationCancelledError);
  }

  @test
  async drainedRejectsWithACancellationOnResponseError() {
    const response = new EventEmitter() as any;
    const ctx = new GrpcOperationContext(
      new HttpContext("localhost", "POST", "/x"),
      { send: () => true } as any,
      response
    );
    const wait = ctx.drained();
    response.emit("error", new Error("boom"));
    await assert.rejects(() => wait, WebdaError.OperationCancelledError);
  }

  @test
  messagesAreObjectsInTheirPublicForm() {
    assert.deepStrictEqual(toGrpcMessage(3), { value: 3 });
    assert.deepStrictEqual(toGrpcMessage("a"), { value: "a" });
    assert.deepStrictEqual(toGrpcMessage([1]), { value: [1] });
    assert.deepStrictEqual(toGrpcMessage({ a: 1, c: { d: 1, toDTO: () => ({ e: 2 }) } }), { a: 1, c: { e: 2 } });
    const sent: unknown[] = [];
    const ctx = new GrpcOperationContext(
      new HttpContext("localhost", "POST", "/x"),
      { send: (m: unknown) => (sent.push(m), true) } as any,
      new EventEmitter() as any
    );
    ctx.setExtension("operationStreaming", true);
    ctx.write(7);
    assert.deepStrictEqual(sent, [{ value: 7 }]);
  }

  @test
  unaryResponsesAreWrapped() {
    const service: any = Object.create(GrpcService.prototype);
    assert.deepStrictEqual(service.unaryResponse(undefined), {});
    assert.deepStrictEqual(service.unaryResponse(""), {});
    assert.deepStrictEqual(service.unaryResponse('{"a":1,"__h":2}'), { a: 1, __h: 2 });
    assert.deepStrictEqual(service.unaryResponse("12"), { value: 12 });
    assert.deepStrictEqual(service.unaryResponse("not json"), { value: "not json" });
  }

  @test
  async contextWithoutMessageReadsAnEmptyObject() {
    const ctx = new GrpcOperationContext(
      new HttpContext("localhost", "POST", "/x"),
      { send: () => true } as any,
      new EventEmitter() as any
    );
    // No message was set yet
    assert.strictEqual((await ctx.getRawInput()).toString(), "{}");
    ctx.setMessage({ a: 1 });
    assert.strictEqual((await ctx.getRawInput()).toString(), '{"a":1}');
    // Cut, it would be another message
    await assert.rejects(() => ctx.getRawInput(4), /Request oversized/);
    // A missing message is an empty one
    assert.strictEqual(ctx.setMessage(undefined), ctx);
    assert.strictEqual((await ctx.getRawInput()).toString(), "{}");
  }

  /**
   * Status and message of a unary Echo call whose operation throws the given error
   * @param error - the error thrown by the operation
   * @returns the gRPC error seen by the client
   */
  async echoFailingWith(error: Error): Promise<any> {
    const client = await this.connect();
    const fixture = useService("Fixture" as any) as any;
    fixture.echo = () => {
      throw error;
    };
    try {
      return await new Promise(resolve => client.Echo({ text: "x" }, (e: Error) => resolve(e)));
    } finally {
      delete fixture.echo;
    }
  }

  @test
  async errorsWithoutMessageGetADefaultOne() {
    const notFound: any = await this.echoFailingWith(new WebdaError.NotFound(""));
    assert.strictEqual(notFound.code, grpc.status.NOT_FOUND);
    assert.strictEqual(notFound.details, "Bad request");

    const cancelled: any = await this.echoFailingWith(
      Object.assign(new WebdaError.OperationCancelledError(), { message: "" })
    );
    assert.strictEqual(cancelled.code, grpc.status.CANCELLED);
    assert.strictEqual(cancelled.details, "Operation cancelled");
  }

  @test
  async anInputTheServerHadNoTimeToReadCanBeSentAgain() {
    const late: any = await this.echoFailingWith(new InputTimeout("Too long to validate"));
    assert.strictEqual(late.code, grpc.status.UNAVAILABLE);
    assert.strictEqual(late.details, "Too long to validate");
  }

  @test
  async aUnaryCallEndedWithoutAMessageIsRefused() {
    await this.connect();
    const fixture = useService("Fixture" as any) as any;
    const inputs: unknown[] = [];
    fixture.echo = (text: unknown) => {
      inputs.push(text);
      return { text: "empty" };
    };
    const http = useService("HttpServer" as any) as any;
    const session = connect(`http://127.0.0.1:${http.server.address().port}`);
    try {
      const request = session.request({
        ":method": "POST",
        ":path": "/webda.FixtureService/Echo",
        "content-type": "application/grpc"
      });
      const received: Record<string, any> = {};
      request.on("response", headers => Object.assign(received, headers));
      request.on("trailers", trailers => Object.assign(received, trailers));
      request.on("data", () => {});
      const closed = new Promise(resolve => request.on("end", resolve));
      // Half-close without any frame
      request.end();
      await closed;
      assert.strictEqual(received["grpc-status"], String(grpc.status.UNIMPLEMENTED));
      assert.match(decodeURIComponent(received["grpc-message"]), /no request message/);
      assert.deepStrictEqual(inputs, []);
    } finally {
      delete fixture.echo;
      session.close();
    }
  }

  /**
   * Log a new user in
   * @param credential - what its calls carry
   * @returns the user and the metadata of its calls
   */
  async login(credential: "cookie" | "bearer"): Promise<{ user: string; metadata: grpc.Metadata }> {
    const user = `grpc-${credential}-${Date.now()}-${Math.random()}`;
    const metadata = new grpc.Metadata();
    if (credential === "bearer") {
      const session = new Session();
      session.login(user, `${user}:email`);
      metadata.set("authorization", `Bearer ${(await useService("TokenService").issue(session)).accessToken}`);
    } else {
      const context = await this.newContext<WebContext>();
      const manager = useService("SessionManager");
      const session = await manager.load(context);
      session.login(user, `${user}:email`);
      await manager.save(context, session);
      metadata.set("cookie", `webda=${context.getResponseCookies()["webda"].value}`);
    }
    return { user, metadata };
  }

  /**
   * The end of a call whose session is ended by another instance once it runs
   * @param call - the running call
   * @param user - its user
   * @returns the error the client gets
   */
  async endOf(call: any, user: string): Promise<any> {
    const received: any[] = [];
    call.on("data", (message: any) => received.push(message));
    const ended = new Promise<any>(resolve => call.on("error", resolve));
    await until(() => received.length === 1);
    await RevokedAccess.create({
      key: `user:${user}`,
      notBefore: Date.now() + 1,
      expiresAt: Date.now() + 3600000
    } as any);
    let timer: NodeJS.Timeout;
    const late = new Promise<any>(resolve => (timer = setTimeout(() => resolve({ code: "still open" }), 12000)));
    try {
      return await Promise.race([ended, late]);
    } finally {
      clearTimeout(timer!);
      call.cancel();
    }
  }

  @test({ timeout: 90000 })
  async whatStillRunsIsRefusedOnceTheSessionIsOver() {
    const client = await this.connect();
    const fixture: any = useService("Fixture" as any);
    const parameters: any = useService("SessionManager").getParameters();
    const tokens = useService("TokenService").getParameters();
    const { connectionCheckInterval } = parameters;
    const { revocationCacheTtl } = tokens;
    const { ticks, connect } = fixture;
    parameters.connectionCheckInterval = 1;
    tokens.revocationCacheTtl = 1;
    fixture.nested = async () => {};
    registerOperation("Fixture.Nested", { service: "Fixture", method: "nested", input: "void", output: "void" });
    const document = { canAct: () => true };
    let work: string[] = [];
    const run = (first: any) =>
      async function* running() {
        const mine = work;
        const context = useContext<any>();
        yield first;
        const attempt = (call: () => Promise<unknown>) =>
          call().then(
            () => "accepted",
            (error: any) => error.message
          );
        while (mine === work) {
          mine.push(await attempt(() => callOperation(context, "Fixture.Nested")));
          mine.push(await attempt(() => checkModelPermission(document, context, "get")));
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      };
    fixture.ticks = run({ index: 1 });
    fixture.connect = run({ frame: "ready" });
    try {
      for (const method of ["Ticks", "Connect"]) {
        for (const first of ["session", "client"]) {
          const { user, metadata } = await this.login("bearer");
          work = [];
          const call = method === "Ticks" ? client.Ticks({ n: 1 }, metadata) : client.Connect(metadata);
          if (first === "session") {
            assert.strictEqual((await this.endOf(call, user)).code, grpc.status.UNAUTHENTICATED);
          } else {
            call.on("error", () => {});
            call.on("data", () => {});
            await until(() => work.length > 4);
            call.cancel();
            await new Promise(resolve => setTimeout(resolve, 100));
            assert.ok(work.every(result => result === "accepted"));
            await RevokedAccess.create({
              key: `user:${user}`,
              notBefore: Date.now() + 1,
              expiresAt: Date.now() + 3600000
            } as any);
          }
          await until(() => work.at(-1) === "Session ended" && work.at(-2) === "Session ended");
          work.length = 0;
          await until(() => work.length > 20);
          assert.deepStrictEqual([...new Set(work)], ["Session ended"], `${method}, ${first} first`);
        }
      }
    } finally {
      work = [];
      Object.assign(fixture, { ticks, connect });
      delete fixture.nested;
      delete useInstanceStorage().operations!["Fixture.Nested"];
      parameters.connectionCheckInterval = connectionCheckInterval;
      tokens.revocationCacheTtl = revocationCacheTtl;
    }
  }

  @test({ timeout: 90000 })
  async aQuietStreamEndsWithTheRightToCallIt() {
    const client = await this.connect();
    const parameters: any = useService("SessionManager").getParameters();
    const { connectionCheckInterval } = parameters;
    const operations: any = useInstanceStorage().operations;
    const names = ["Fixture.Ticks", "Fixture.Connect"];
    let current = ["admin"];
    registerUserResolver({
      resolve: async () => {
        const roles = current;
        return { getRoles: () => roles } as any;
      }
    });
    parameters.connectionCheckInterval = 1;
    try {
      names.forEach(name => (operations[name] = { ...operations[name], permission: "roles CONTAINS 'admin'" }));
      fixtureState.connectClosed = false;
      const calls = [
        client.Ticks({ n: 3 }, (await this.login("cookie")).metadata),
        client.Connect((await this.login("bearer")).metadata)
      ];
      const ends = calls.map(call => new Promise<any>(resolve => call.on("error", resolve)));
      await Promise.all(calls.map(call => new Promise(resolve => call.once("data", resolve))));
      current = [];
      for (const [i, end] of ends.entries()) {
        const { code, details } = await end;
        assert.strictEqual(code, grpc.status.PERMISSION_DENIED);
        assert.strictEqual(details, `${names[i]} PermissionDenied`);
      }
      // The operation that was waiting for a message is over too
      await until(() => fixtureState.connectClosed);
    } finally {
      names.forEach(name => delete operations[name].permission);
      parameters.connectionCheckInterval = connectionCheckInterval;
      registerUserResolver(undefined);
    }
  }

  @test
  async aStreamThatCannotBeCheckedIsUnavailable() {
    const client = await this.connect();
    const manager = useService("SessionManager");
    const parameters: any = manager.getParameters();
    const { connectionCheckInterval, connectionGrace } = parameters;
    Object.assign(parameters, { connectionCheckInterval: 1, connectionGrace: 0 });
    manager.isActive = async () => {
      throw new Error("store is down");
    };
    try {
      const call = client.Ticks({ n: 3 });
      call.on("data", () => {});
      const error = await new Promise<any>(resolve => call.on("error", resolve));
      assert.strictEqual(error.code, grpc.status.UNAVAILABLE);
      assert.strictEqual(error.details, "Session cannot be verified");
    } finally {
      delete (manager as any).isActive;
      Object.assign(parameters, { connectionCheckInterval, connectionGrace });
    }
  }

  @test({ timeout: 90000 })
  async runningStreamsEndWithTheirSession() {
    const client = await this.connect();
    const parameters: any = useService("SessionManager").getParameters();
    const tokens = useService("TokenService").getParameters();
    const { connectionCheckInterval } = parameters;
    const { revocationCacheTtl } = tokens;
    parameters.connectionCheckInterval = 1;
    tokens.revocationCacheTtl = 1;
    try {
      for (const credential of ["cookie", "bearer"] as const) {
        const server = await this.login(credential);
        const ticks = await this.endOf(client.Ticks({ n: 3 }, server.metadata), server.user);
        assert.strictEqual(ticks.code, grpc.status.UNAUTHENTICATED, `server stream, ${credential}`);
        assert.strictEqual(ticks.details, "Session ended");

        const bidi = await this.login(credential);
        fixtureState.connectClosed = false;
        const connected = await this.endOf(client.Connect(bidi.metadata), bidi.user);
        assert.strictEqual(connected.code, grpc.status.UNAUTHENTICATED, `bidirectional stream, ${credential}`);
        await until(() => fixtureState.connectClosed);
      }
    } finally {
      parameters.connectionCheckInterval = connectionCheckInterval;
      tokens.revocationCacheTtl = revocationCacheTtl;
    }
  }
}
