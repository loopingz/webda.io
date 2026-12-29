import { suite, test } from "@webda/test";
import { streamToBuffer } from "@webda/utils";
import * as assert from "assert";
import * as sinon from "sinon";
import { Readable } from "node:stream";
import * as http from "node:http";
import * as http2 from "node:http2";
import { connect, type AddressInfo, type Socket } from "node:net";
import { useApplication } from "../application/hooks.js";
import { runWithContext, useContext } from "../contexts/execution.js";
import { HttpContext } from "../contexts/httpcontext.js";
import { SimpleOperationContext } from "../contexts/simplecontext.js";
import { WebContext } from "../contexts/webcontext.js";
import { useService } from "../core/hooks.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import { callOperation, registerOperation } from "../core/operations.js";
import { registerSchema } from "../schemas/hooks.js";
import type { TestApplication } from "../test/index.js";
import { changeParameters, getStartReads, WebdaApplicationTest } from "../test/index.js";
import { HttpServer, HttpServerParameters } from "./httpserver.service.js";
import { WEBDA_STORAGE } from "@webda/models";
import { BinariesImpl, BinaryService } from "./binary.service.js";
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
   * Answer without reading the body, once the client sends it
   */
  async later() {
    await new Promise(resolve => setTimeout(resolve, 50));
    calls.push("later");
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

/** Size limit of the uploads, over the one of the server */
const MAX_FILE = 4 * LIMIT;

/**
 * Binary service that only receives files
 */
class UploadService extends BinaryService {
  /**
   * Record the received file
   */
  async attach() {
    const file = await this.getFile(useContext<WebContext>());
    calls.push((await streamToBuffer(await file.get())).length);
  }

  /**
   * @override
   */
  async store(): Promise<void> {}

  /**
   * @override
   */
  async getUsageCount(): Promise<number> {
    return 0;
  }

  /**
   * @override
   */
  async delete(): Promise<void> {}

  /**
   * @override
   */
  async _get(): Promise<Readable> {
    return Readable.from([]);
  }

  /**
   * @override
   */
  async cascadeDelete(): Promise<void> {}
}

/** Types of the HTTP/2 frames sent by the tests */
const FRAMES = { DATA: 0, HEADERS: 1, RST_STREAM: 3, SETTINGS: 4 };

/**
 * Build an HTTP/2 frame
 * @param type - its type
 * @param flags - its flags
 * @param payload - its content
 * @param stream - its stream, 0 for the connection
 * @returns the bytes to send
 */
function frame(type: keyof typeof FRAMES, flags: number, payload: Buffer | string, stream: number = 1): Buffer {
  const content = Buffer.from(payload as string);
  const header = Buffer.alloc(9);
  header.writeUIntBE(content.length, 0, 3);
  header.writeUInt8(FRAMES[type], 3);
  header.writeUInt8(flags, 4);
  header.writeUInt32BE(stream, 5);
  return Buffer.concat([header, content]);
}

/**
 * Encode the headers of an HTTP/2 POST, without compression
 * @param path - the path
 * @returns the content of the HEADERS frame
 */
function headersBlock(path: string): Buffer {
  const headers = { ":method": "POST", ":scheme": "http", ":authority": "localhost", ":path": path };
  return Buffer.concat(
    Object.entries(headers).map(([name, value]) =>
      Buffer.from(`\0${String.fromCharCode(name.length)}${name}${String.fromCharCode(value.length)}${value}`)
    )
  );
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
        Upload: { type: "Webda/UploadService", maxFileSize: MAX_FILE },
        HttpServer: { type: "Webda/HttpServer", ...limits },
        Http2: { type: "Webda/HttpServer", ...limits, h2c: true },
        RESTService: { type: "Webda/RESTOperationsTransport" },
        ById: { type: "Webda/OperationsTransport" }
      }
    };
  }

  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/BodyService", BodyService);
    app.addModda("Webda/UploadService", UploadService);
    app.addModda("Webda/HttpServer", HttpServer);
  }

  async beforeAll(init?: boolean) {
    await super.beforeAll(init);
    const name = { name: { type: "string" } };
    const schemas: Record<string, any> = {
      "Body.required": { type: "object", properties: name, required: ["name"] },
      "Body.optional": { type: "object", properties: name },
      "Body.url": { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      "Body.any": { type: "object" },
      "Body.empty": { type: "object", properties: {} },
      "Body.filter": { type: "object", properties: { id: { type: "string" }, note: { type: "string" } } }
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
    registerOperation("Body.File", {
      service: "Upload",
      method: "attach",
      input: "Body.url",
      rest: { method, path: "files/{id}{?size?}" }
    });
    registerOperation("Body.Archive", {
      service: "Upload",
      method: "attach",
      input: "Body.empty",
      rest: { method, path: "archive" }
    });
    registerOperation("Body.Later", { service, method: "later", input: "Body.empty", rest: { method, path: "later" } });
    registerOperation("Body.Filter", {
      service,
      method: "run",
      input: "Body.filter",
      rest: { method, path: "filter{?id?,note?}" }
    });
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
  async anUploadHasItsOwnLimit() {
    const types = [
      "application/pdf",
      "text/csv",
      "application/json",
      "text/plain",
      "image/png",
      "application/octet-stream"
    ];
    for (const type of types) {
      for (const path of ["/files/one", "/archive"]) {
        const headers = { "content-type": type };
        calls = [];
        // Over the limit of the server
        const accepted = await this.send({ path, body: "a".repeat(MAX_FILE), headers });
        assert.strictEqual(accepted.status, 204, `${path} ${type}: ${accepted.body}`);
        assert.deepStrictEqual(calls, [MAX_FILE], `${path} ${type}`);
        const refused = await this.send({ path, body: "a".repeat(MAX_FILE + 1), headers });
        assert.strictEqual(refused.status, 413, `${path} ${type}: ${refused.body}`);
        assert.ok(refused.elapsed < 1000);
        assert.deepStrictEqual(calls, [MAX_FILE], `${path} ${type}`);
      }
    }
    // What the client says of the size only reduces it
    calls = [];
    for (const [size, status] of [
      ["10", 413],
      ["abc", 400],
      [String(MAX_FILE + 1), 400],
      ["100", 204]
    ] as const) {
      const answer = await this.send({ path: `/files/one?size=${size}`, body: "a".repeat(100) });
      assert.strictEqual(answer.status, status, `${size}: ${answer.body}`);
    }
    assert.deepStrictEqual(calls, [100]);
  }

  @test
  theServerAndTheTransportsReadFewParametersOnlyAtTheirStart() {
    assert.deepStrictEqual(getStartReads("HttpServer"), []);
    assert.deepStrictEqual(getStartReads("RESTService"), ["exposeOpenAPI", "operations"]);
    assert.deepStrictEqual(getStartReads("ById"), ["openapi", "url"]);
  }

  @test
  async theLimitsFollowTheConfiguration() {
    const status = async (path: string, size: number) =>
      (await this.send({ path, body: "a".repeat(size), headers: { "content-type": "text/plain" } })).status;
    const upload: any = useService("Upload" as any);
    const attribute = "files";
    const instance: any = { getUUID: () => "u", patch: async () => {}, [attribute]: [{ hash: "a" }] };
    const collection: any = new BinariesImpl();
    collection.push({ hash: "a" });
    collection[WEBDA_STORAGE] = { service: upload, __parent__: { instance, attribute } };
    const challenge = () =>
      runWithContext(new WebContext(new HttpContext("test.webda.io", "PUT", "/")), () =>
        collection.attachChallenge({ hash: "0c", challenge: "0d", name: "x", mimetype: "a/b", size: 100 })
      );
    upload.putRedirectUrl = async () => ({ url: "https://signed.example/up" });
    try {
      assert.strictEqual(await status("/upload/one", LIMIT), 204);
      assert.strictEqual(await status("/files/one", MAX_FILE), 204);
      await challenge();
      assert.deepStrictEqual(
        await changeParameters({ HttpServer: { requestLimit: 10 }, Upload: { maxFileSize: 20, maxUploadSize: 99 } }),
        []
      );
      assert.deepStrictEqual([await status("/upload/one", 11), await status("/upload/one", 10)], [413, 204]);
      assert.deepStrictEqual([await status("/files/one", 21), await status("/files/one", 20)], [413, 204]);
      await assert.rejects(challenge, /File too big/);
      upload.checkBinariesCount(instance, attribute, 1);
      assert.deepStrictEqual(await changeParameters({ Upload: { maxBinaries: 1 } }), []);
      await assert.rejects(challenge, /holds at most 1/);
      assert.strictEqual(await status("/files/one", MAX_FILE), 204);
    } finally {
      delete upload.putRedirectUrl;
      await changeParameters({});
    }
  }

  @test
  async anOperationCalledByIdHasItsInputInItsBody() {
    const post = (id: string, body: string) => this.send({ path: `/operations/${id}`, body });
    assert.strictEqual((await post("Body.Filter", `{"id":"one"}`)).status, 204);
    assert.deepStrictEqual(calls, [["one", undefined]]);
    assert.strictEqual((await post("Body.Filter", "{")).status, 400);
    assert.strictEqual((await post("Body.Filter", JSON.stringify({ id: "a".repeat(LIMIT) }))).status, 413);
    assert.deepStrictEqual(calls, [["one", undefined]]);
    // By its URL, its body is not its input
    calls = [];
    assert.strictEqual((await this.send({ path: "/filter?id=url", body: `{"note":"body"}` })).status, 204);
    assert.deepStrictEqual(calls, [["url", undefined]]);
  }

  @test
  async aRequestPipelinedBehindARefusedBodyDoesNotRun() {
    const name = "a".repeat(LIMIT);
    const request = (body: string) =>
      `POST /optional HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
    const pipeline = async (...bodies: string[]) => {
      const socket = connect(this.port, "127.0.0.1");
      let received = "";
      socket.on("data", data => (received += data));
      socket.on("error", () => {});
      socket.write(bodies.map(request).join(""));
      return { socket, statuses: () => [...received.matchAll(/HTTP\/1\.1 (\d+)/g)].map(match => Number(match[1])) };
    };
    const refused = await pipeline(JSON.stringify({ name }), `{"name":"second"}`, `{"name":"third"}`);
    await this.until(() => refused.socket.destroyed);
    assert.deepStrictEqual(refused.statuses(), [413]);
    assert.deepStrictEqual(calls, []);
    // They run one after the other when the connection is kept
    const accepted = await pipeline(`{"name":"first"}`, "{", `{"name":"third"}`);
    await this.until(() => accepted.statuses().length === 3);
    accepted.socket.destroy();
    assert.deepStrictEqual(accepted.statuses(), [204, 400, 204]);
    assert.deepStrictEqual(calls, [["first"], ["third"]]);
  }

  @test
  async aBodyThatNobodyReadsIsBounded() {
    const chunk = `10000\r\n${"a".repeat(0x10000)}\r\n`;
    const head = (path: string, header: string) => `POST ${path} HTTP/1.1\r\nHost: localhost\r\n${header}\r\n\r\n`;
    const endless = "Transfer-Encoding: chunked";
    for (const [path, header, status] of [
      ["/filter?id=one", endless, 204],
      ["/filter?id=one", `Content-Length: ${OVERSIZED}`, 204],
      ["/unknown", endless, 404]
    ] as const) {
      this.sockets = [];
      const socket = connect(this.port, "127.0.0.1");
      let received = "";
      socket.on("data", data => (received += data));
      socket.on("error", () => {});
      let closed = false;
      socket.on("close", () => (closed = true));
      const write = () => {
        while (socket.writable && socket.write(chunk));
      };
      socket.on("drain", write);
      socket.write(head(path, header));
      write();
      await this.until(() => closed);
      const label = `${path} ${header}`;
      assert.match(received, new RegExp(`^HTTP/1\\.1 ${status} `), label);
      await this.until(() => this.sockets[0].destroyed);
      const { bytesRead } = this.sockets[0];
      assert.ok(bytesRead < LIMIT + 1024 * 1024, `${label} read ${bytesRead} bytes`);
    }
    assert.deepStrictEqual(calls.splice(0), [
      ["one", undefined],
      ["one", undefined]
    ]);
    assert.strictEqual((await this.send({ path: "/filter?id=next" })).status, 204);

    // Under the limit it is read to its end, and the connection kept
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const answers = [];
      for (let i = 0; i < 3; i++) {
        answers.push(await this.send({ path: "/filter?id=one", body: "a".repeat(LIMIT), agent }));
      }
      assert.deepStrictEqual(
        answers.map(answer => answer.status),
        [204, 204, 204]
      );
      assert.strictEqual(new Set(answers.map(answer => answer.port)).size, 1);
    } finally {
      agent.destroy();
    }
  }

  @test
  async anUpgradeWaitsForItsConnection() {
    const server = (useService<any>("HttpServer") as HttpServer).server;
    const upgrades: string[] = [];
    const accept = (req: http.IncomingMessage, socket: Socket) => {
      upgrades.push(req.url!);
      socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n");
    };
    const upgrade = (path: string) =>
      `GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n`;
    const post = (body: string) =>
      `POST /optional HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
    const exchange = async (...messages: string[]) => {
      const socket = connect(this.port, "127.0.0.1");
      let received = "";
      let closed = false;
      socket.on("data", data => (received += data));
      socket.on("error", () => {});
      socket.on("close", () => (closed = true));
      const statuses = () => [...received.matchAll(/HTTP\/1\.1 (\d+)/g)].map(match => Number(match[1]));
      for (const [i, message] of messages.entries()) {
        socket.write(message);
        if (i < messages.length - 1) await this.until(() => statuses().length > i);
      }
      await this.until(() => closed || statuses().includes(404));
      socket.destroy();
      return statuses();
    };
    const oversized = post(JSON.stringify({ name: "a".repeat(LIMIT) }));
    // Without listener, a request as any other
    assert.deepStrictEqual(await exchange(upgrade("/none")), [404]);
    server.on("upgrade", accept);
    try {
      // Behind a refused body, sent at once or while the connection is closing
      assert.deepStrictEqual(await exchange(oversized + upgrade("/at-once")), [413]);
      assert.deepStrictEqual(await exchange(oversized, upgrade("/closing")), [413]);
      // Behind a request that is not answered yet
      assert.deepStrictEqual(await exchange(post("{}") + upgrade("/pending")), [204, 404]);
      assert.deepStrictEqual(upgrades, []);
      assert.deepStrictEqual(await exchange(upgrade("/first")), [101]);
      assert.deepStrictEqual(await exchange(post("{}"), upgrade("/next")), [204, 101]);
      assert.deepStrictEqual(upgrades, ["/first", "/next"]);
    } finally {
      server.off("upgrade", accept);
    }
  }

  @test
  async aRequestOfferingHttp2IsAnsweredAsAnyOther() {
    const server = (useService<any>("HttpServer") as HttpServer).server;
    const upgrades: string[] = [];
    const accept = (req: http.IncomingMessage) => upgrades.push(req.url!);
    server.on("upgrade", accept);
    try {
      const status = await new Promise((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1",
          port: this.port,
          path: "/none",
          headers: { connection: "Upgrade, HTTP2-Settings", upgrade: "h2c", "http2-settings": "AAMAAABkAAQAAP__" },
          agent: false
        });
        req.on("response", res => resolve(res.resume().statusCode));
        req.on("error", reject);
        req.end();
      });
      assert.strictEqual(status, 404);
      assert.deepStrictEqual(upgrades, []);
    } finally {
      server.off("upgrade", accept);
    }
  }

  @test
  async aRequestPipelinedBehindAGoneClientDoesNotRun() {
    const server: any = useService<any>("HttpServer");
    const answered = new http.ServerResponse({ method: "POST" } as http.IncomingMessage);
    const socket: any = { destroyed: true, writable: false };
    const handle = sinon.stub(server, "handleWebRequest").resolves();
    try {
      server.lastResponses.set(socket, answered);
      await server.handleRequest({ httpVersionMajor: 1, socket, url: "/optional", headers: {} }, answered);
      assert.strictEqual(handle.callCount, 0);
    } finally {
      handle.restore();
    }
  }

  @test
  async theTimeLimitCanBeRemoved() {
    const server = useService<any>("HttpServer") as HttpServer;
    for (const requestTimeout of [0, 3e9, 600000]) {
      const other = new HttpServer("Other", new HttpServerParameters().load({ port: 0, requestTimeout }));
      this.registerService(other);
      await other.start("127.0.0.1", 0);
      try {
        // The one of Node.js follows
        assert.strictEqual((other.server as http.Server).requestTimeout, Math.min(requestTimeout, 2 ** 31 - 1));
      } finally {
        await other.stop();
      }
    }
    assert.strictEqual((server.server as http.Server).requestTimeout, 300000);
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
  async anHttp2ResetIsNotTheEndOfTheBody() {
    const server: any = useService<any>("Http2");
    const contexts: any[] = [];
    const errors: string[] = [];
    const getContext = server.getContextFromRequest;
    server.getContextFromRequest = async function track(...args: any[]) {
      const context = await getContext.apply(this, args);
      const setExtension = context.setExtension.bind(context);
      context.setExtension = (name: string, value: any) => {
        if (name === "error") errors.push(value.message);
        return setExtension(name, value);
      };
      contexts.push(context);
      return context;
    };
    const received = () => Buffer.concat(contexts[0]?.getHttpContext().chunks ?? []).toString();
    await server.start("127.0.0.1", 0);
    const body = `{"name":"cut"}`;
    // The frames are written here: the HTTP/2 client of Node.js, up to 26.15.0, ends the body before it resets the stream
    const head = [frame("HEADERS", 0x4, headersBlock("/optional"))];
    const reset = frame("RST_STREAM", 0, Buffer.from([0, 0, 0, http2.constants.NGHTTP2_CANCEL]));
    try {
      for (const [label, pieces] of Object.entries({
        "once the server has read a body that is valid JSON": [[...head, frame("DATA", 0, body)], [reset]],
        "with the last bytes": [[...head, frame("DATA", 0, body), reset]],
        "between two pieces": [
          [...head, frame("DATA", 0, body.slice(0, 5))],
          [frame("DATA", 0, body.slice(5)), reset]
        ]
      })) {
        contexts.length = 0;
        const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
        socket.on("error", () => {});
        socket.write(Buffer.concat([Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"), frame("SETTINGS", 0, "", 0)]));
        const sent = label.startsWith("between") ? body.slice(0, 5) : body;
        for (const [index, piece] of pieces.entries()) {
          // The server has read what comes before
          if (index > 0) await this.until(() => received() === sent);
          socket.write(Buffer.concat(piece));
        }
        await this.until(() => errors.length > 0 || calls.length > 0);
        assert.deepStrictEqual(calls, [], label);
        assert.deepStrictEqual(errors.splice(0), ["Request aborted"], label);
        socket.destroy();
      }
      // A client that ends the body then resets the stream sent all of it
      const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
      socket.on("error", () => {});
      socket.write(
        Buffer.concat([Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"), frame("SETTINGS", 0, "", 0), ...head])
      );
      socket.write(frame("DATA", 0x1, `{"name":"whole"}`));
      await this.until(() => calls.length > 0);
      socket.write(reset);
      assert.deepStrictEqual(calls, [["whole"]]);
      socket.destroy();
    } finally {
      server.getContextFromRequest = getContext;
      await server.stop();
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
      // A body that nobody reads
      const unread = post({ ":path": "/later" });
      unread.stream.resume();
      let sent = 0;
      const send = () => {
        const chunk = Buffer.alloc(64 * 1024, "a");
        do sent += chunk.length;
        while (unread.stream.writable && unread.stream.write(chunk));
      };
      unread.stream.on("drain", send);
      send();
      assert.strictEqual(await unread.answer, 204);
      await unread.closed;
      assert.strictEqual(unread.stream.rstCode, http2.constants.NGHTTP2_NO_ERROR);
      assert.ok(sent > LIMIT, `sent ${sent} bytes`);
      assert.ok(sent < 2 * 1024 * 1024, `sent ${sent} bytes`);
      assert.deepStrictEqual(calls.splice(0), ["later"]);
      // Nothing stays open on the server
      const [connection] = (server as any).sessions;
      const open: any[] = [
        ...connection[Object.getOwnPropertySymbols(connection).find(s => s.description === "state")!].streams
      ];
      assert.deepStrictEqual(open, []);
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
