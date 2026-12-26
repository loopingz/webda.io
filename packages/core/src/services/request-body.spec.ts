import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as http from "node:http";
import * as http2 from "node:http2";
import { connect, type AddressInfo, type Socket } from "node:net";
import { useApplication } from "../application/hooks.js";
import { useContext } from "../contexts/execution.js";
import { SimpleOperationContext } from "../contexts/simplecontext.js";
import { WebContext } from "../contexts/webcontext.js";
import { useService } from "../core/hooks.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import { callOperation, registerOperation } from "../core/operations.js";
import { registerSchema } from "../schemas/hooks.js";
import type { TestApplication } from "../test/index.js";
import { WebdaApplicationTest } from "../test/index.js";
import { HttpServer } from "./httpserver.service.js";
import { Service } from "./service.js";
import { ServiceParameters } from "./serviceparameters.js";

/** Size limit of the server, far below what the clients send */
const LIMIT = 100 * 1024;
/** Time limit of the server, in milliseconds */
const TIMEOUT = 300;
/** What an oversized request sends */
const OVERSIZED = 64 * 1024 * 1024;

/** Calls received by the operations */
let calls: any[] = [];

/**
 * Operations with every kind of input
 */
class BodyService extends Service {
  /**
   * @override
   */
  static createConfiguration(params: any) {
    return new ServiceParameters().load(params);
  }

  /**
   * @override
   */
  static filterParameters(params: any) {
    return params;
  }

  /**
   * Record its arguments, without the context that an operation without input receives
   * @param args - the arguments
   */
  async run(...args: any[]) {
    calls.push(args.filter(arg => !(arg instanceof WebContext)));
  }

  /**
   * Record the raw body
   */
  async raw() {
    calls.push(await useContext<WebContext>().getRawInputAsString());
  }

  /**
   * Answer before reading the body
   */
  async early() {
    const context = useContext<WebContext>();
    await context.flushHeaders();
    await context.getRawInput().catch(err => calls.push(err.message));
  }
}

/** What a request got */
type Answer = { status: number; headers: http.IncomingHttpHeaders; body: string; elapsed: number; port: number };

/** A request to send */
type Sent = {
  path: string;
  body?: string;
  headers?: http.OutgoingHttpHeaders;
  agent?: http.Agent;
  /** Bytes to send in chunks, instead of `body` */
  size?: number;
};

@suite
class RequestBodyTest extends WebdaApplicationTest {
  port: number;
  sockets: Socket[] = [];

  getTestConfiguration(): any {
    const limits = { port: 0, requestLimit: LIMIT, requestTimeout: TIMEOUT };
    return {
      services: {
        Body: { type: "Webda/BodyService" },
        HttpServer: { type: "Webda/HttpServer", ...limits },
        Http2: { type: "Webda/HttpServer", ...limits, h2c: true },
        RESTService: { type: "Webda/RESTOperationsTransport" }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/BodyService", BodyService);
    app.addModda("Webda/HttpServer", HttpServer);
  }

  async beforeAll(init?: boolean) {
    await super.beforeAll(init);
    const name = { name: { type: "string" } };
    const schemas: Record<string, any> = {
      "Body.required": { type: "object", properties: name, required: ["name"] },
      "Body.optional": { type: "object", properties: name },
      "Body.url": { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      "Body.any": { type: "object" }
    };
    for (const [id, schema] of Object.entries(schemas)) {
      useApplication().getSchemas()[id] = schema;
      registerSchema(id, schema);
    }
    const method = "post";
    const service = "Body";
    registerOperation("Body.Required", {
      service,
      method: "run",
      input: "Body.required",
      rest: { method, path: "required" }
    });
    registerOperation("Body.Optional", {
      service,
      method: "run",
      input: "Body.optional",
      rest: { method, path: "optional" }
    });
    registerOperation("Body.Any", { service, method: "run", input: "Body.any", rest: { method, path: "any" } });
    registerOperation("Body.Undescribed", { service, method: "run", rest: { method, path: "undescribed" } });
    registerOperation("Body.Upload", {
      service,
      method: "raw",
      input: "Body.url",
      rest: { method, path: "upload/{id}" }
    });
    registerOperation("Body.Void", { service, method: "raw", input: "void", rest: { method, path: "void" } });
    const operations = useInstanceStorage().operations;
    const rest: any = useService("RESTService" as any);
    rest.exposeServiceOperations(
      Object.fromEntries(
        Object.keys(operations)
          .filter(id => id.startsWith("Body."))
          .map(id => [id, operations[id]])
      )
    );
    // A streamed answer, to a request that still has a body
    rest.addRoute("/early", ["POST"], () => useService<any>("Body").early());
    const server = useService<any>("HttpServer") as HttpServer;
    await server.start("127.0.0.1", 0);
    this.port = (server.address() as AddressInfo).port;
    server.server.on("connection", (socket: Socket) => this.sockets.push(socket));
  }

  async afterAll() {
    await (useService<any>("HttpServer") as HttpServer).stop();
    await (useService<any>("Http2") as HttpServer).stop();
    await super.afterAll();
  }

  async beforeEach() {
    await super.beforeEach();
    calls = [];
    this.sockets = [];
  }

  /**
   * Send a request, and stop sending once it is answered
   * @param sent - the request
   * @returns the answer
   */
  send({ path, body, headers = {}, agent, size }: Sent): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      let answered = false;
      const req = http.request(
        { host: "127.0.0.1", port: this.port, path, method: "POST", headers, agent: agent ?? false },
        res => {
          answered = true;
          const { localPort } = req.socket!;
          let text = "";
          res.on("data", chunk => (text += chunk));
          res.on("error", reject);
          res.on("end", () =>
            resolve({
              status: res.statusCode!,
              headers: res.headers,
              body: text,
              elapsed: Date.now() - started,
              port: localPort!
            })
          );
        }
      );
      // The server closes the connection while the client sends: what counts is that the answer came
      req.on("error", err => !answered && reject(err));
      if (size === undefined) {
        req.end(body);
        return;
      }
      const chunk = Buffer.alloc(64 * 1024, "a");
      let left = size;
      const write = () => {
        while (left > 0 && !answered) {
          left -= chunk.length;
          if (!req.write(chunk)) {
            req.once("drain", write);
            return;
          }
        }
        if (!answered) req.end();
      };
      write();
    });
  }

  /**
   * Wait for a condition
   * @param check - the condition
   */
  async until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 300 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(check(), "timed out");
  }

  @test
  async anOversizedBodyIsRefusedAtOnce() {
    for (const path of ["/required", "/optional", "/any", "/undescribed", "/upload/one", "/void"]) {
      for (const headers of [{ "content-length": OVERSIZED }, {}]) {
        const label = `${path} ${JSON.stringify(headers)}`;
        const answer = await this.send({ path, size: OVERSIZED, headers });
        assert.strictEqual(answer.status, 413, label);
        assert.match(answer.body, /Request oversized/, label);
        assert.strictEqual(answer.headers.connection, "close", label);
        assert.ok(answer.elapsed < 1000, `${label} answered in ${answer.elapsed}ms`);
      }
    }
    // The rest is not read, and the connections do not stay
    assert.strictEqual(this.sockets.length, 12);
    await this.until(() => this.sockets.every(socket => socket.destroyed));
    const read = this.sockets.map(socket => socket.bytesRead);
    assert.ok(Math.max(...read) < 2 * 1024 * 1024, `read ${read} bytes`);
    assert.deepStrictEqual(calls, []);
  }

  @test
  async aClientThatKeepsSendingGetsTheAnswer() {
    const socket = connect(this.port, "127.0.0.1");
    let received = "";
    socket.on("data", data => (received += data));
    socket.on("error", () => {});
    const closed = new Promise(resolve => socket.on("close", resolve));
    socket.write(`POST /optional HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${OVERSIZED}\r\n\r\n`);
    const sending = setInterval(() => socket.writable && socket.write(Buffer.alloc(256 * 1024)), 5);
    try {
      await this.until(() => /Request oversized/.test(received));
      await closed;
    } finally {
      clearInterval(sending);
    }
    assert.match(received, /^HTTP\/1\.1 413 /);
    assert.ok(this.sockets[0].bytesRead < 2 * 1024 * 1024, `read ${this.sockets[0].bytesRead} bytes`);
    assert.deepStrictEqual(calls, []);
  }

  @test
  async aRefusedBodyDoesNotBreakTheNextRequest() {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const ok = { path: "/optional", body: `{"name":"ok"}`, agent };
    try {
      const first = await this.send(ok);
      assert.strictEqual(first.status, 204);
      // Read to its end: the connection is kept
      const malformed = await this.send({ path: "/optional", body: "{", agent });
      assert.deepStrictEqual([malformed.status, malformed.port], [400, first.port]);
      const oversized = await this.send({ path: "/optional", size: OVERSIZED, agent });
      assert.deepStrictEqual([oversized.status, oversized.port], [413, first.port]);
      const last = await this.send(ok);
      assert.strictEqual(last.status, 204);
      assert.notStrictEqual(last.port, first.port);
    } finally {
      agent.destroy();
    }
    assert.deepStrictEqual(calls, [["ok"], ["ok"]]);
  }

  @test
  async aBodyAtTheLimitIsRead() {
    const name = "a".repeat(LIMIT - `{"name":""}`.length);
    assert.strictEqual((await this.send({ path: "/optional", body: JSON.stringify({ name }) })).status, 204);
    assert.deepStrictEqual(calls, [[name]]);
  }

  @test
  async aSlowBodyIsATimeout() {
    for (const path of ["/required", "/optional"]) {
      const req = http.request({ host: "127.0.0.1", port: this.port, path, method: "POST", agent: false });
      req.on("error", () => {});
      const started = Date.now();
      req.write(`{"name":`);
      const res = await new Promise<http.IncomingMessage>(resolve => req.on("response", resolve));
      assert.deepStrictEqual([res.statusCode, res.headers.connection], [408, "close"]);
      assert.ok(Date.now() - started < TIMEOUT + 1000);
      req.destroy();
    }
    assert.deepStrictEqual(calls, []);
  }

  @test
  async anAbortedBodyDoesNotRunTheOperation() {
    const errors: any[] = [];
    const server: any = useService<any>("HttpServer");
    const getContext = server.getContextFromRequest;
    server.getContextFromRequest = async function track(...args: any[]) {
      const context = await getContext.apply(this, args);
      const setExtension = context.setExtension.bind(context);
      context.setExtension = (name: string, value: any) => {
        if (name === "error") errors.push([value.getResponseCode(), value.message]);
        return setExtension(name, value);
      };
      return context;
    };
    try {
      for (const headers of [{ "content-length": 1000 }, {}]) {
        const req = http.request({ host: "127.0.0.1", port: this.port, path: "/optional", method: "POST", headers });
        req.on("error", () => {});
        req.write(`{"name":"cut"}`);
        const count = this.sockets.length;
        await this.until(() => this.sockets.length > count && this.sockets.at(-1)!.bytesRead > 100);
        req.destroy();
        await this.until(() => errors.length > 0);
        assert.deepStrictEqual(errors.splice(0), [[400, "Request aborted"]]);
      }
    } finally {
      server.getContextFromRequest = getContext;
    }
    assert.deepStrictEqual(calls, []);
  }

  @test
  async aBodyThatIsNotJsonIsNotAnAbsentOne() {
    const json = "application/json; charset=utf-8";
    const problem = "application/merge-patch+json";
    const form = "application/x-www-form-urlencoded";
    const expected: [string, string | undefined, string, number][] = [
      ["/required", json, "{", 400],
      ["/optional", json, "{", 400],
      ["/optional", problem, "{", 400],
      ["/optional", undefined, "{", 400],
      ["/optional", "text/plain", "{", 415],
      ["/optional", form, "name=a", 415],
      ["/optional", "application/json; charset=nope", "{}", 415],
      ["/any", json, "{", 400],
      ["/undescribed", json, "{", 400],
      ["/void", json, "{", 400]
    ];
    for (const [path, type, body, status] of expected) {
      const answer = await this.send({ path, body, headers: type ? { "content-type": type } : {} });
      assert.strictEqual(answer.status, status, `${path} ${type}: ${answer.body}`);
    }
    assert.deepStrictEqual(calls, []);

    // No body, a body that is JSON whatever its type, and the operations that read a raw body
    const accepted: [string, string | undefined, string, any][] = [
      ["/optional", json, "", [undefined]],
      ["/optional", json, " \n", [undefined]],
      ["/optional", "text/plain", `{"name":"a"}`, ["a"]],
      ["/optional", "application/octet-stream", "raw", [undefined]],
      ["/undescribed", form, "name=a", []],
      ["/upload/one", json, "{", "{"],
      ["/upload/one", "text/csv", "a,b", "a,b"],
      ["/void", undefined, "a,b", "a,b"]
    ];
    for (const [path, type, body, call] of accepted) {
      calls = [];
      const answer = await this.send({ path, body, headers: type ? { "content-type": type } : {} });
      assert.strictEqual(answer.status, 204, `${path} ${type}: ${answer.body}`);
      assert.deepStrictEqual(calls, [call], `${path} ${type}`);
    }
  }

  @test
  async anOperationCalledWithoutHttpNeedsJsonToo() {
    registerOperation("Direct.Optional", { service: "Body", method: "run", input: "Body.optional" });
    const context = new SimpleOperationContext().setInput(Buffer.from("{"));
    await context.init();
    await assert.rejects(
      () => callOperation(context, "Direct.Optional"),
      (err: any) => err.getResponseCode() === 400
    );
    assert.deepStrictEqual(calls, []);
    context.setInput(Buffer.from(`{"name":"direct"}`));
    await callOperation(context, "Direct.Optional");
    assert.deepStrictEqual(calls, [["direct"]]);
  }

  @test
  async anAnswerAlreadyStartedClosesTheConnection() {
    const agent = new http.Agent({ keepAlive: true });
    try {
      const answer = await this.send({ path: "/early", size: OVERSIZED, agent });
      assert.strictEqual(answer.status, 204);
      await this.until(() => this.sockets[0].destroyed);
    } finally {
      agent.destroy();
    }
    assert.deepStrictEqual(calls, ["Request oversized"]);
  }

  @test
  async aBodyReadAfterTheAnswerClosesTheConnection() {
    // As a log of the requests does
    const server: any = useService<any>("HttpServer");
    const getContext = server.getContextFromRequest;
    let read: Promise<string> | undefined;
    server.getContextFromRequest = async function track(req: http.IncomingMessage, res: http.ServerResponse) {
      const context = await getContext.call(this, req, res);
      read = new Promise(resolve =>
        res.once("finish", () =>
          context
            .getHttpContext()
            .getRawBody(10)
            .catch((err: Error) => resolve(err.message))
        )
      );
      return context;
    };
    const agent = new http.Agent({ keepAlive: true });
    try {
      const answer = await this.send({ path: "/unknown", body: "a".repeat(100), agent });
      assert.strictEqual(answer.status, 404);
      assert.match((await read)!, /Request oversized|Request aborted/);
      await this.until(() => this.sockets[0].destroyed);
    } finally {
      server.getContextFromRequest = getContext;
      agent.destroy();
    }
  }

  @test
  async http2StreamsAreClosedAlone() {
    const server = useService<any>("Http2") as HttpServer;
    await server.start("127.0.0.1", 0);
    const session = http2.connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const post = (headers: http2.OutgoingHttpHeaders = {}) => {
      const stream = session.request({ ":method": "POST", ":path": "/optional", ...headers });
      stream.on("error", () => {});
      const answer = new Promise<number>(resolve => stream.on("response", h => resolve(h[":status"]!)));
      const closed = new Promise<void>(resolve => stream.on("close", resolve));
      return { stream, answer, closed };
    };
    try {
      for (const headers of [{ "content-length": OVERSIZED }, {}]) {
        const { stream, answer, closed } = post(headers);
        stream.resume();
        const chunk = Buffer.alloc(64 * 1024, "a");
        const write = () => {
          while (stream.writable && stream.write(chunk));
        };
        stream.on("drain", write);
        write();
        assert.strictEqual(await answer, 413);
        await closed;
        assert.strictEqual(stream.rstCode, http2.constants.NGHTTP2_NO_ERROR);
      }
      // A stream its client resets
      const { stream, closed } = post();
      stream.write(`{"name":"cut"}`);
      await new Promise(resolve => setTimeout(resolve, 50));
      stream.close(http2.constants.NGHTTP2_CANCEL);
      await closed;
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.deepStrictEqual(calls, []);
      // The connection serves the next request
      const next = post();
      next.stream.resume();
      next.stream.end(`{"name":"next"}`);
      assert.strictEqual(await next.answer, 204);
      await next.closed;
      assert.deepStrictEqual(calls, [["next"]]);
    } finally {
      session.destroy();
    }
  }
}
