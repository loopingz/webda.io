import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import * as http from "node:http";
import * as http2 from "node:http2";
import * as net from "node:net";
import { Readable } from "node:stream";
import { HttpContext, installConfigurationFactories, useService, WebdaError } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { ProxyParameters, ProxyService } from "./proxy.service.js";

/**
 * A request parsed by the backend
 */
type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string; connection: number };

// Looks like a request, so a backend that does not take it for a body serves it
const PAYLOAD = "GET /other HTTP/1.1\r\nHost: x\r\n\r\n";
const CHUNKED = `${PAYLOAD.length.toString(16)}\r\n${PAYLOAD}\r\n0\r\n\r\n`;

/**
 * @param server - a server
 * @returns its port, once it listens on a free one
 */
async function listen(server: net.Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}

/**
 * @param type - type of an HTTP/2 frame
 * @param flags - its flags
 * @param payload - its content
 * @param id - its stream
 * @returns the frame
 */
function frame(type: number, flags: number, payload: Buffer = Buffer.alloc(0), id: number = 1): Buffer {
  const head = Buffer.alloc(9);
  head.writeUIntBE(payload.length, 0, 3);
  head[3] = type;
  head[4] = flags;
  head.writeUInt32BE(id, 5);
  return Buffer.concat([head, payload]);
}

/**
 * @param index - index of the name in the static table of HPACK
 * @param value - a short value
 * @returns the header, neither compressed nor remembered
 */
function field(index: number, value: string): Buffer {
  return Buffer.concat([Buffer.from([index, value.length]), Buffer.from(value)]);
}

/**
 * @param check - condition to wait for
 */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), "timed out");
}

const parser = http.createServer();
const PARSER_PORT = await listen(parser);
// What each backend connection received, byte for byte, before it is parsed
const received: string[] = [];
const recorder = net.createServer(socket => {
  const index = received.push("") - 1;
  const upstream = net.connect(PARSER_PORT, "127.0.0.1");
  upstream.on("connect", () => connections.set(upstream.localPort!, index));
  socket.on("data", chunk => (received[index] += chunk.toString("latin1")));
  socket.on("error", () => upstream.destroy()).on("close", () => upstream.destroy());
  upstream.on("error", () => socket.destroy()).on("close", () => socket.destroy());
  socket.pipe(upstream).pipe(socket);
});
const connections = new Map<number, number>();
const BACKEND_PORT = await listen(recorder);

@suite
class ProxyFramingTest extends WebdaApplicationTest {
  seen: Seen[] = [];
  started = 0;
  aborted = 0;
  malformed: string[] = [];
  port: number;
  http2Port: number;

  getTestConfiguration(): any {
    return {
      parameters: {},
      services: {
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        Http2: { type: "Webda/HttpServer", port: 0, h2c: true },
        Proxy: { type: "Webda/ProxyService", url: "/proxy", backend: `http://127.0.0.1:${BACKEND_PORT}/public` }
      }
    };
  }

  async tweakApp(app: any): Promise<void> {
    await super.tweakApp(app);
    installConfigurationFactories(ProxyService, ProxyParameters);
    app.addModda("Webda/ProxyService", ProxyService);
  }

  async beforeAll(): Promise<void> {
    await super.beforeAll();
    parser.on("clientError", (err: any, socket) => {
      // A connection closed inside a request is not a malformed one
      if (!["ECONNRESET", "HPE_INVALID_EOF_STATE"].includes(err.code)) this.malformed.push(err.code);
      socket.destroy();
    });
    parser.on("request", (req, res) => {
      this.started++;
      const connection = connections.get(req.socket.remotePort!)!;
      const seen: Seen = { method: req.method!, url: req.url!, headers: req.headers, body: "", connection };
      req.on("error", () => this.aborted++);
      if (req.url!.startsWith("/public/early")) {
        this.seen.push(seen);
        res.end("early");
        req.resume();
        return;
      }
      req.on("data", chunk => (seen.body += chunk.toString("latin1")));
      req.on("end", () => {
        this.seen.push(seen);
        res.end(`answer to ${req.url}`);
      });
    });
    for (const [name, property] of [
      ["HttpServer", "port"],
      ["Http2", "http2Port"]
    ] as const) {
      const server = useService(name as any) as any;
      await server.start("127.0.0.1", 0);
      this[property] = server.server.address().port;
    }
  }

  async afterAll(): Promise<void> {
    http.globalAgent.destroy();
    parser.closeAllConnections();
    await new Promise(resolve => parser.close(resolve));
    await new Promise(resolve => recorder.close(resolve));
    (useService("HttpServer" as any) as any).server.closeAllConnections();
    await super.afterAll();
  }

  /**
   * Send bytes as a client
   * @param data - what to send
   * @param cut - close the connection once it is sent, instead of waiting for an answer
   * @returns the status and the raw answer, status 0 without one
   */
  async raw(data: string, cut: boolean = false): Promise<{ status: number; text: string }> {
    const socket = net.connect(this.port, "127.0.0.1");
    let text = "";
    let closed = false;
    socket.on("data", chunk => {
      text = (text + chunk.toString("latin1")).replace(/^HTTP\/1.1 100 Continue\r\n\r\n/, "");
    });
    socket.on("error", () => {}).on("close", () => (closed = true));
    socket.write(data, "latin1");
    if (cut) {
      const started = this.started;
      // The backend request may start before the end of the body, or never when the headers are refused
      await until(() => this.started > started || closed || text !== "");
      socket.destroy();
      return { status: 0, text };
    }
    await until(() => closed || /^HTTP\/1.1 \d+.*\r\n\r\n/s.test(text));
    socket.destroy();
    return { status: Number(/^HTTP\/1.1 (\d+)/.exec(text)?.[1] ?? 0), text };
  }

  /**
   * Send a request on HTTP/2
   * @param method - its method
   * @param path - its path
   * @param body - its body
   * @param headers - its headers
   * @returns the status
   */
  async http2(method: string, path: string, body?: string, headers: http2.OutgoingHttpHeaders = {}): Promise<number> {
    const client = http2.connect(`http://127.0.0.1:${this.http2Port}`);
    client.on("error", () => {});
    try {
      return await new Promise((resolve, reject) => {
        const stream = client.request(
          { ...headers, ":method": method, ":path": path },
          { endStream: body === undefined }
        );
        let status = 0;
        stream
          .on("response", answer => (status = answer[":status"]!))
          .on("end", () => resolve(status))
          .on("error", reject);
        stream.resume();
        if (body !== undefined) stream.end(body);
      });
    } finally {
      client.destroy();
    }
  }

  /**
   * Check that another client is served after a request, on the same backend connection
   * @param label - the request before
   * @param connection - backend connection it used, undefined when it does not matter
   */
  async nextClientIsServed(label: string, connection?: number): Promise<void> {
    const count = this.seen.length;
    const next = await this.raw("GET /proxy/next HTTP/1.1\r\nHost: b\r\n\r\n");
    assert.strictEqual(next.status, 200, label);
    assert.ok(next.text.includes("answer to /public/next"), label);
    assert.deepStrictEqual(
      this.seen.slice(count).map(({ method, url, body }) => [method, url, body]),
      [["GET", "/public/next", ""]],
      label
    );
    if (connection !== undefined) {
      assert.strictEqual(this.seen[count].connection, connection, label);
    }
    assert.deepStrictEqual(this.malformed.splice(0), [], label);
  }

  @test({ timeout: 60000 } as any)
  async everyRequestIsOneBackendRequest() {
    const length = PAYLOAD.length;
    // Headers and body, then whether the server has to refuse it
    const variants: { [name: string]: [string, boolean?] } = {
      none: ["\r\n"],
      empty: ["Content-Length: 0\r\n\r\n"],
      length: [`Content-Length: ${length}\r\n\r\n${PAYLOAD}`],
      lengthInConnection: [`Connection: content-length\r\nContent-Length: ${length}\r\n\r\n${PAYLOAD}`],
      lengthInConnectionList: [`Connection: x, Content-LENGTH ,host\r\nContent-Length: ${length}\r\n\r\n${PAYLOAD}`],
      chunked: [`Transfer-Encoding: chunked\r\n\r\n${CHUNKED}`],
      chunkedInConnection: [`Connection: transfer-encoding\r\nTransfer-Encoding: chunked\r\n\r\n${CHUNKED}`],
      chunkedOddCase: [`tRANSFER-eNCODING: ChUnKeD\r\n\r\n${CHUNKED}`],
      chunkExtension: [`Transfer-Encoding: chunked\r\n\r\n${CHUNKED.replace("\r\n", ";a=b\r\n")}`],
      chunkedTrailer: [`Transfer-Encoding: chunked\r\nTrailer: X-T\r\n\r\n${CHUNKED.slice(0, -2)}X-T: 1\r\n\r\n`],
      underscoreLength: [`Content_Length: 3\r\nContent-Length: ${length}\r\n\r\n${PAYLOAD}`],
      underscoreOnly: ["Content_Length: 3\r\nTransfer_Encoding: chunked\r\n\r\n"],
      expect: [`Expect: 100-continue\r\nContent-Length: ${length}\r\n\r\n${PAYLOAD}`],
      longer: [`Content-Length: ${length}\r\n\r\n${PAYLOAD}GET /other HTTP/1.1\r\nHost: a\r\n\r\n`],
      both: [`Content-Length: ${length}\r\nTransfer-Encoding: chunked\r\n\r\n${CHUNKED}`, true],
      sameLengths: [`Content-Length: ${length}\r\nContent-Length: ${length}\r\n\r\n${PAYLOAD}`, true],
      otherLengths: [`Content-Length: 0\r\nContent-Length: ${length}\r\n\r\n${PAYLOAD}`, true],
      lengthList: [`Content-Length: ${length}, ${length}\r\n\r\n${PAYLOAD}`, true],
      signedLength: [`Content-Length: +${length}\r\n\r\n${PAYLOAD}`, true],
      chunkedNotLast: [`Transfer-Encoding: chunked, identity\r\n\r\n${CHUNKED}`, true]
    };
    // Accepted by the parser of the server or not, but never forwarded as another body
    const refusedOnBody = { codings: `Transfer-Encoding: gzip, chunked\r\n\r\n${CHUNKED}` };
    const withBody = ["POST", "PUT", "PATCH", "DELETE"];
    for (const method of [...withBody, "GET", "HEAD", "OPTIONS"]) {
      for (const [name, [rest, refused]] of Object.entries(variants)) {
        const label = `${method} ${name}`;
        const count = this.seen.length;
        const { status } = await this.raw(`${method} /proxy/a HTTP/1.1\r\nHost: a\r\n${rest}`);
        const seen = this.seen.slice(count);
        if (refused) {
          assert.strictEqual(status, 400, label);
          assert.strictEqual(seen.length, 0, label);
          await this.nextClientIsServed(label);
          continue;
        }
        if (["HEAD", "OPTIONS"].includes(method)) {
          assert.ok(seen.length <= 1, label);
        } else {
          assert.strictEqual(status, 200, label);
          assert.strictEqual(seen.length, 1, label);
        }
        for (const one of seen) {
          assert.deepStrictEqual([one.method, one.url], [method, "/public/a"], label);
          const hasBody = withBody.includes(method) && !["none", "empty", "underscoreOnly"].includes(name);
          assert.strictEqual(one.body, hasBody ? PAYLOAD : "", label);
          assert.strictEqual(one.headers.expect, undefined, label);
          assert.strictEqual(one.headers.host, `127.0.0.1:${BACKEND_PORT}`, label);
          const framing = [one.headers["content-length"], one.headers["transfer-encoding"]];
          if (hasBody) {
            assert.deepStrictEqual(
              framing,
              name.startsWith("chunk") ? [undefined, "chunked"] : [`${length}`, undefined],
              label
            );
          } else {
            assert.strictEqual(framing[1], undefined, label);
            assert.ok([undefined, "0"].includes(framing[0]), label);
          }
        }
        await this.nextClientIsServed(label, seen[0]?.connection);
      }
      const count = this.seen.length;
      const { status } = await this.raw(`${method} /proxy/a HTTP/1.1\r\nHost: a\r\n${refusedOnBody.codings}`);
      if (withBody.includes(method)) {
        assert.ok(status >= 400, `${method} codings ${status}`);
        assert.strictEqual(this.seen.length, count);
      }
      await this.nextClientIsServed(`${method} codings`);
    }
    // The bytes received, not only their parsing: an underscore name never reaches the backend
    assert.doesNotMatch(received.join(""), /^(content_length|transfer_encoding):/im);
    assert.ok(!this.seen.some(({ url }) => url === "/other"));
  }

  @test({ timeout: 60000 } as any)
  async aBodyShorterThanAnnouncedIsNotARequest() {
    for (const method of ["POST", "DELETE"]) {
      for (const rest of [
        `Content-Length: ${PAYLOAD.length + 10}\r\n\r\n${PAYLOAD}`,
        `Transfer-Encoding: chunked\r\n\r\n${(PAYLOAD.length + 10).toString(16)}\r\n${PAYLOAD}`,
        `Transfer-Encoding: chunked\r\n\r\n${CHUNKED.slice(0, -5)}`
      ]) {
        const count = this.seen.length;
        const { aborted } = this;
        await this.raw(`${method} /proxy/a HTTP/1.1\r\nHost: a\r\n${rest}`, true);
        await until(() => this.aborted > aborted);
        assert.strictEqual(this.seen.length, count);
        await this.nextClientIsServed(`${method} ${rest}`);
      }
    }
  }

  @test({ timeout: 60000 } as any)
  async anHttp2BodyThatIsResetIsNotComplete() {
    const data = frame(0, 0, Buffer.from(PAYLOAD));
    // After its answer too: the backend may still read the body
    for (const path of ["/proxy/a", "/proxy/early"]) {
      const leaves: [string, (socket: net.Socket) => void, boolean][] = [
        ["reset", socket => socket.write(frame(3, 0, Buffer.from([0, 0, 0, 8]))), false],
        [
          "data and reset",
          socket => socket.write(Buffer.concat([data, frame(3, 0, Buffer.from([0, 0, 0, 8]))])),
          false
        ],
        ["closed connection", socket => socket.destroy(), false],
        ["end", socket => socket.write(frame(0, 1)), true]
      ];
      for (const [name, leave, complete] of leaves) {
        const label = `${path} ${name}`;
        const request = new Promise<http.IncomingMessage>(resolve => parser.once("request", resolve));
        const socket = net.connect(this.http2Port, "127.0.0.1").on("error", () => {});
        let answer = "";
        socket.on("data", chunk => (answer += chunk.toString("latin1")));
        // The frames are written here: some versions of the client of Node.js end the body before they reset it
        socket.write(
          Buffer.concat([
            Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"),
            frame(4, 0, undefined, 0),
            frame(1, 4, Buffer.concat([field(2, "DELETE"), field(4, path), Buffer.from([0x86]), field(1, "a")])),
            data
          ])
        );
        const seen = await request;
        const connection = seen.socket;
        if (path === "/proxy/early") await until(() => answer.includes("early"));
        leave(socket);
        // Once it has answered, the backend only sees its connection close
        await until(() => seen.complete || connection.destroyed);
        assert.strictEqual(seen.complete, complete, label);
        socket.destroy();
        await this.nextClientIsServed(label);
      }
    }
  }

  @test
  async anEarlyAnswerLeavesTheConnectionUsable() {
    for (const method of ["GET", "DELETE", "POST"]) {
      for (const rest of [
        "Content-Length: 5\r\n\r\nhello",
        "Connection: content-length\r\nContent-Length: 5\r\n\r\nhello",
        "Transfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n"
      ]) {
        const label = `${method} ${rest}`;
        const answer = await this.raw(`${method} /proxy/early HTTP/1.1\r\nHost: a\r\n${rest}`);
        assert.strictEqual(answer.status, 200, label);
        await this.nextClientIsServed(label);
      }
    }
  }

  @test
  async http2RequestsAreFramed() {
    for (const method of ["DELETE", "POST", "PUT", "PATCH", "GET"]) {
      for (const headers of [{}, { "content-length": PAYLOAD.length }]) {
        const count = this.seen.length;
        const label = `${method} ${JSON.stringify(headers)}`;
        assert.strictEqual(await this.http2(method, "/proxy/a", PAYLOAD, headers), 200, label);
        assert.deepStrictEqual(
          this.seen.slice(count).map(one => [one.method, one.url, one.body]),
          [[method, "/public/a", method === "GET" ? "" : PAYLOAD]],
          label
        );
        await this.nextClientIsServed(label, this.seen[count].connection);
      }
      const count = this.seen.length;
      assert.strictEqual(await this.http2(method, "/proxy/a"), 200, method);
      assert.strictEqual(this.seen.length, count + 1);
      assert.strictEqual(this.seen[count].headers["transfer-encoding"], undefined, method);
      await this.nextClientIsServed(method, this.seen[count].connection);
    }
  }

  @test
  async dropsTheNamesABackendCouldReadAsOneOfTheProxy() {
    const names = [
      "X_Forwarded_For",
      "X-Forwarded_For",
      "X_Forwarded_Proto",
      "X_Forwarded_Host",
      "X_Forwarded_Port",
      "X_Forwarded_Prefix",
      "X_Real_IP",
      "X_Original_URL",
      "X_Rewrite_URL",
      "X.Forwarded.For",
      "X-Forwarded",
      "Proxy_Authorization",
      "Keep_Alive"
    ];
    const lines = names.map(name => `${name}: forged\r\n`).join("");
    const count = this.seen.length;
    assert.strictEqual((await this.raw(`GET /proxy/a HTTP/1.1\r\nHost: a\r\nX_Other: 1\r\n${lines}\r\n`)).status, 200);
    // Naming what the proxy sets in Connection does not remove it
    const connection = "Connection: host, x-forwarded-for, x-forwarded-host, x-forwarded-proto, x-rewrite-url\r\n";
    assert.strictEqual((await this.raw(`GET /proxy/a HTTP/1.1\r\nHost: a\r\n${connection}\r\n`)).status, 200);
    // An upgrade request is framed by the proxy too: the server left what follows it unread
    await this.raw(
      `GET /proxy/a HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nContent-Length: 5\r\n${lines}\r\n`
    );
    const requests = this.seen.slice(count);
    assert.strictEqual(requests.length, 3);
    for (const { headers } of requests) {
      assert.ok(!Object.values(headers).includes("forged"), JSON.stringify(headers));
      assert.strictEqual(headers["x-forwarded-for"], "127.0.0.1");
      assert.strictEqual(headers["x-forwarded-proto"], "http");
      assert.strictEqual(headers["x-rewrite-url"], "/proxy/a");
      assert.strictEqual(headers.host, `127.0.0.1:${BACKEND_PORT}`);
      assert.strictEqual(headers["content-length"], undefined);
    }
    assert.strictEqual(requests[0].headers["x_other"], "1");
    await this.nextClientIsServed("names");
  }

  /**
   * Proxy a request whose body a service of the application set
   * @param method - its method
   * @param body - its body
   * @param extra - headers given to rawProxy
   * @param headers - headers of the caller
   * @returns the status written, 200 when the backend answered
   */
  async proxied(method: string, body: any, extra: any = {}, headers: any = {}): Promise<number> {
    const service = useService("Proxy" as any) as any;
    const context = new HttpContext("app", method as any, "/proxy/a", "http", 80, headers);
    context.setBody(body);
    let status = 0;
    const ctx: any = {
      getHttpContext: () => context,
      hasFlushedHeaders: () => false,
      writeHead: (code: number) => (status = code)
    };
    const { forwardResponse, onError } = service;
    service.forwardResponse = async (res: http.IncomingMessage) => {
      status = res.statusCode!;
      res.resume();
    };
    service.onError = () => {};
    try {
      await service.rawProxy(ctx, `http://127.0.0.1:${BACKEND_PORT}/public`, "/a", extra);
    } finally {
      Object.assign(service, { forwardResponse, onError });
    }
    return status;
  }

  @test
  async theBodyOfTheApplicationDecidesTheFraming() {
    // The headers of the caller and of a subclass describe another body
    const stale = { "content-length": "3", "Transfer-Encoding": "chunked", Expect: "100-continue" };
    for (const method of ["GET", "HEAD", "OPTIONS", "DELETE", "POST"]) {
      for (const [body, framing] of [
        ["", []],
        [undefined, []],
        [PAYLOAD, [`${PAYLOAD.length}`, undefined]],
        [Readable.from([Buffer.from(PAYLOAD)]), [undefined, "chunked"]]
      ] as [any, any[]][]) {
        const count = this.seen.length;
        assert.strictEqual(await this.proxied(method, body, stale, stale), 200);
        const [one, ...others] = this.seen.slice(count);
        assert.deepStrictEqual(others, []);
        assert.strictEqual(one.body, framing.length ? PAYLOAD : "");
        if (framing.length) {
          assert.deepStrictEqual([one.headers["content-length"], one.headers["transfer-encoding"]], framing);
        }
        // Node.js closes the connection of a HEAD request by itself
        await this.nextClientIsServed(`${method} ${framing}`, method === "HEAD" ? undefined : one.connection);
      }
    }
    // A header the proxy or a subclass sets replaces the other spellings of the caller
    const count = this.seen.length;
    await this.proxied("GET", undefined, { "X-User": "alice" }, { x_user: "admin", "x-user": "admin" });
    assert.strictEqual(this.seen[count].headers["x-user"], "alice");
    assert.strictEqual(this.seen[count].headers["x_user"], undefined);
  }

  @test
  async aBodyThatIsNotAsAnnouncedIsRefused() {
    /**
     * @param headers - headers of the request
     * @param chunks - what is read from it
     * @returns a request as a server receives it
     */
    const incoming = (headers: http.IncomingHttpHeaders, ...chunks: string[]) => {
      const req = new http.IncomingMessage(new net.Socket());
      req.headers = headers;
      chunks.forEach(chunk => req.push(chunk));
      req.push(null);
      return req;
    };
    const count = this.seen.length;
    assert.strictEqual(await this.proxied("POST", incoming({ "content-length": "3" }, "abc", "def")), 400);
    // What is over the length is not sent
    await until(() => received.join("").includes("\r\n\r\nabc"));
    assert.ok(!received.join("").includes("abcdef"));
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(this.seen.slice(count).every(({ body }) => body === "abc"));
    this.seen.splice(count);
    assert.strictEqual(await this.proxied("POST", incoming({ "content-length": "9" }, "abc")), 400);
    // The client left while the request was authorized: its body ended early, without a length to tell it
    const reset = incoming({ "transfer-encoding": "chunked" }, "abc");
    (reset as any).aborted = true;
    assert.strictEqual(await this.proxied("POST", reset), 0);
    for (const length of ["1, 1", "-1", "0x1", "", "99999999999999999999"]) {
      await assert.rejects(
        () => this.proxied("POST", incoming({ "content-length": length }, "a")),
        WebdaError.BadRequest,
        length
      );
    }
    await assert.rejects(
      () => this.proxied("POST", incoming({ "transfer-encoding": "gzip, chunked" }, "a")),
      (err: any) => err.getResponseCode() === 501
    );
    assert.strictEqual(this.seen.length, count);
    await this.nextClientIsServed("mismatch");
  }
}
