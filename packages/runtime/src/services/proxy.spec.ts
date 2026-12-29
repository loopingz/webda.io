import { suite, test } from "@webda/test";
import * as assert from "assert";
import { EventEmitter } from "node:events";
import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import {
  emitCoreEvent,
  HttpContext,
  installConfigurationFactories,
  useCoreEvents,
  useInstanceStorage,
  useService,
  WebdaError
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { getStartReads } from "@webda/core/lib/test/index.js";
import { ProxyParameters, ProxyService, resolveBackendUrl } from "./proxy.service.js";

/**
 * @param server - a server
 * @returns its port, once it listens on a free one
 */
async function listen(server: net.Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}

const backendServer = http.createServer();
const rawServer = net.createServer();
const prefixBackendServer = http.createServer();
const closedServer = net.createServer();
const BACKEND_PORT = await listen(backendServer);
const RAW_PORT = await listen(rawServer);
const PREFIX_BACKEND_PORT = await listen(prefixBackendServer);
// A port nothing listens on
const CLOSED_PORT = await listen(closedServer);
await new Promise(resolve => closedServer.close(resolve));
// Port of the application under test
let PORT = 0;
const BACKEND = `http://127.0.0.1:${BACKEND_PORT}`;
const UPGRADE = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-version": "13",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ=="
};

type Answer = { status: number; headers: http.IncomingHttpHeaders; rawHeaders: string[]; body: string };

/**
 * @param path - request target, sent as is
 * @param options - method, headers and body
 * @returns the answer of the application
 */
function request(
  path: string,
  options: { method?: string; headers?: http.OutgoingHttpHeaders; body?: string } = {}
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: PORT, path, method: options.method ?? "GET", headers: options.headers, agent: false },
      res => {
        let body = "";
        res.on("data", chunk => (body += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode!, headers: res.headers, rawHeaders: res.rawHeaders, body })
        );
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

/**
 * @param path - request target
 * @param headers - request headers
 * @param method - request method
 * @returns the answer to an upgrade request that is not accepted, "upgraded" otherwise
 */
function upgrade(
  path: string,
  headers: http.OutgoingHttpHeaders = UPGRADE,
  method: string = "GET"
): Promise<Answer | "upgraded"> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, path, method, headers, agent: false }, res => {
      let body = "";
      res.on("data", chunk => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, rawHeaders: res.rawHeaders, body }));
      res.on("error", reject);
    });
    req.on("upgrade", (_, socket) => {
      socket.destroy();
      resolve("upgraded");
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * @param path - request target
 * @returns a raw connection that sent a WebSocket upgrade request, and what it received
 */
function rawUpgrade(path: string): { socket: net.Socket; received: () => string } {
  const socket = net.connect(PORT, "127.0.0.1");
  let received = "";
  socket.on("data", chunk => (received += chunk.toString("latin1"))).on("error", () => {});
  socket.write(
    `GET ${path} HTTP/1.1\r\nHost: app\r\n${Object.entries(UPGRADE)
      .map(([k, v]) => `${k}: ${v}`)
      .join("\r\n")}\r\n\r\n`
  );
  return { socket, received: () => received };
}

/**
 * @param text - payload
 * @returns a masked WebSocket text frame, as a client sends it
 */
function frame(text: string): Buffer {
  const mask = [1, 2, 3, 4];
  return Buffer.from([0x81, 0x80 | text.length, ...mask, ...Buffer.from(text).map((byte, i) => byte ^ mask[i % 4])]);
}

/**
 * @param ws - client socket
 * @returns its messages, and promises of its opening and of its close code
 */
function watch(ws: WebSocket) {
  const messages: string[] = [];
  ws.on("message", data => messages.push(String(data)));
  const opened = new Promise<void>((resolve, reject) => ws.on("open", resolve).on("error", reject));
  const closed = new Promise<number>(resolve => ws.on("close", resolve));
  return { messages, opened, closed };
}

/**
 * @param check - condition
 */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !check(); i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(check(), "timed out");
}

@suite
class ProxyServiceTest extends WebdaApplicationTest {
  backend: http.Server;
  seen: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  upgrades: { url: string; headers: http.IncomingHttpHeaders; closed: boolean; ended: boolean; socket: Duplex }[] = [];
  wss: WebSocketServer;
  raw: net.Server;
  streams: { closed: boolean }[] = [];
  unhandled: unknown[] = [];
  onUnhandled = (err: unknown) => this.unhandled.push(err);

  getTestConfiguration(): any {
    return {
      parameters: {},
      services: {
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        Proxy: { type: "Webda/ProxyService", url: "/proxy", backend: `${BACKEND}/public/` },
        Root: { type: "Webda/ProxyService", url: "/root", backend: BACKEND },
        Members: {
          type: "Webda/ProxyService",
          url: "/members",
          backend: `${BACKEND}/public`,
          requireAuthentication: true
        },
        Down: { type: "Webda/ProxyService", url: "/down", backend: `http://127.0.0.1:${CLOSED_PORT}` },
        Slow: { type: "Webda/ProxyService", url: "/slow", backend: `${BACKEND}/public`, timeout: 300 },
        Odd: { type: "Webda/ProxyService", url: "/odd", backend: `http://127.0.0.1:${RAW_PORT}` },
        Broken: { type: "Webda/ProxyService", url: "/broken", backend: "not a url" },
        Trusted: {
          type: "Webda/ProxyService",
          url: "/trusted",
          backend: `${BACKEND}/public`,
          forwardCredentials: true
        },
        Cred: {
          type: "Webda/ProxyService",
          url: "/cred",
          backend: `http://user:secret@127.0.0.1:${BACKEND_PORT}/public`
        }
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
    process.on("unhandledRejection", this.onUnhandled);
    // Stands for a session cookie: the caller named by the header is logged in
    useCoreEvents("Webda.Request", ({ context }) => {
      const user = context.getHttpContext().getUniqueHeader("x-test-user");
      if (user) context.getSession<any>().login(user, user);
    });
    this.backend = backendServer.on("request", (req, res) => this.serve(req, res));
    this.wss = new WebSocketServer({ noServer: true });
    // A backend that answers with a status line no HTTP server can send back
    this.raw = rawServer.on("connection", socket => {
      socket.on("error", () => {}).on("data", () => socket.end("HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n"));
    });
    this.backend.on("upgrade", (req, socket, head) => this.serveUpgrade(req, socket, head));
    const server = useService("HttpServer" as any) as any;
    await server.start("127.0.0.1", 0);
    await until(() => server.server?.listening);
    PORT = server.server.address().port;
  }

  async afterAll(): Promise<void> {
    process.off("unhandledRejection", this.onUnhandled);
    assert.deepStrictEqual(this.unhandled, []);
    this.upgrades.forEach(u => u.socket.destroy());
    this.backend.closeAllConnections();
    await new Promise(resolve => this.raw.close(resolve));
    (useService("HttpServer" as any) as any).server.closeAllConnections();
    await new Promise(resolve => this.backend.close(resolve));
    await super.afterAll();
  }

  /**
   * The backend: records what it receives and echoes the request body
   * @param req - request from the proxy
   * @param res - its response
   */
  serve(req: http.IncomingMessage, res: http.ServerResponse): void {
    let body = "";
    req.on("data", chunk => (body += chunk));
    if (req.url === "/public/upload") {
      const record = { closed: false };
      this.streams.push(record);
      req.on("close", () => (record.closed = true));
    }
    req.on("end", () => {
      this.seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      if (req.url === "/public/hang") {
        return;
      } else if (req.url === "/public/headers") {
        res.writeHead(200, {
          connection: "keep-alive, x-internal",
          "keep-alive": "timeout=77",
          "proxy-authenticate": "Basic realm=backend",
          "x-internal": "1",
          "x-backend": "1",
          "access-control-allow-origin": "*",
          "access-control-allow-credentials": "true",
          vary: "Accept",
          "set-cookie": ["webda=forged; Path=/", "webda2=more; Path=/", "webdarling=1", "other=1; Path=/"]
        });
        res.end("headers");
      } else if (req.url === "/public/missing") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("nothing here");
      } else if (req.url === "/public/redirect") {
        res.writeHead(302, { location: "http://elsewhere.example/next" });
        res.end();
      } else if (req.url === "/public/stream") {
        const record = { closed: false };
        this.streams.push(record);
        res.on("close", () => (record.closed = true));
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("first");
      } else if (req.url === "/public/truncate") {
        res.writeHead(200, { "content-length": "100" });
        res.write("partial", () => res.destroy());
      } else {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(body || "ok");
      }
    });
  }

  /**
   * @param path - request target
   * @returns a raw connection that asked for an upgrade, and the request the backend got for it
   */
  async pendingUpgrade(path: string) {
    const count = this.upgrades.length;
    const client = rawUpgrade(path);
    await until(() => this.upgrades.length > count);
    return { ...client, backend: this.upgrades[count] };
  }

  /**
   * @param name - proxy service
   * @returns the number of requests it is proxying
   */
  async inFlight(name: string): Promise<number> {
    return (await (useService(name as any) as any).metrics.http_request_in_flight.get()).values[0]?.value ?? 0;
  }

  /**
   * Collect what a proxy reports through onError while a test runs
   * @param name - proxy service
   * @param run - the test
   * @returns the errors
   */
  async errorsOf(name: string, run: () => Promise<void>): Promise<any[]> {
    const service = useService(name as any) as any;
    const errors: any[] = [];
    const onError = service.onError;
    service.onError = (err: unknown) => errors.push(err);
    try {
      await run();
    } finally {
      service.onError = onError;
    }
    return errors;
  }

  /**
   * The backend for upgrade requests
   * @param req - upgrade request from the proxy
   * @param socket - its socket
   * @param head - first bytes after the request
   */
  serveUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const record = { url: req.url!, headers: req.headers, closed: false, ended: false, socket };
    socket.on("end", () => (record.ended = true));
    this.upgrades.push(record);
    socket.on("close", () => (record.closed = true)).on("error", () => {});
    if (req.url!.startsWith("/public/ws/echo")) {
      this.wss.handleUpgrade(req, socket, head, ws => {
        ws.send("hello");
        ws.on("message", data => ws.send(`echo:${data}`));
      });
    } else if (req.url === "/public/ws/late") {
      setTimeout(
        () => this.wss.handleUpgrade(req, socket, head, ws => ws.on("message", data => ws.send(`echo:${data}`))),
        150
      );
    } else if (req.url === "/public/ws/deaf") {
      // Accepts, then never closes its side
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      socket.resume();
    } else if (req.url === "/public/ws/refuse") {
      socket.end(
        "HTTP/1.1 403 Forbidden\r\nContent-Length: 6\r\nX-Reason: no\r\nAccess-Control-Allow-Origin: *\r\n\r\ndenied"
      );
    } else if (req.url === "/public/ws/cut") {
      socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 100\r\n\r\npartial", () => socket.destroy());
    } else if (req.url === "/public/ws/cut-reset") {
      socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 100\r\n\r\npartial", () =>
        setTimeout(() => (socket as net.Socket).resetAndDestroy(), 50)
      );
    } else if (req.url === "/public/ws/drop") {
      socket.destroy();
    } else if (req.url === "/public/ws/close") {
      this.wss.handleUpgrade(req, socket, head, ws => ws.close(4001));
    } else if (req.url === "/public/ws/reset") {
      this.wss.handleUpgrade(req, socket, head, () => (socket as net.Socket).resetAndDestroy());
    } else {
      // Never answers, and reads to see the proxy leave
      socket.resume().on("end", () => socket.destroy());
    }
  }

  /**
   * @param path - request target
   * @returns the answer and the request the backend got for it, if any
   */
  async through(path: string): Promise<Answer & { backend?: (typeof this.seen)[0] }> {
    const before = this.seen.length;
    const answer = await request(path);
    assert.ok(this.seen.length - before <= 1);
    return { ...answer, backend: this.seen[before] };
  }

  /**
   * A parameter that the service reads when it starts is read in a `parameters.with()` callback, or is listed here: its
   * change is applied with a warning
   */
  @test
  whatIsOnlyReadAtTheStart() {
    assert.deepStrictEqual(getStartReads("Proxy"), ["url"]);
  }

  @test
  async forwardsUnderTheBackendBase() {
    for (const [path, expected] of [
      ["/proxy/file.txt?x=1&y=a/b", "/public/file.txt?x=1&y=a/b"],
      ["/proxy", "/public/"],
      ["/proxy?x=1", "/public/?x=1"],
      ["/proxy/a%2Fb%20c/%C3%A9", "/public/a%2Fb%20c/%C3%A9"],
      [
        "/proxy/100%25/a%5cb/a%3f/%E2%82%AC/%F0%9F%98%80/%E0%A4%B9%D0%90/x%2520y",
        "/public/100%25/a%5cb/a%3f/%E2%82%AC/%F0%9F%98%80/%E0%A4%B9%D0%90/x%2520y"
      ],
      ["/proxy/a.b/..c/.hidden/d..", "/public/a.b/..c/.hidden/d.."],
      ["/proxy/x?next=../../up&u=%2e%2e", "/public/x?next=../../up&u=%2e%2e"],
      ["/root/file.txt", "/file.txt"]
    ]) {
      const answer = await this.through(path);
      assert.strictEqual(answer.status, 200, path);
      assert.strictEqual(answer.backend?.url, expected, path);
    }
    const posted = await request("/proxy/echo", { method: "POST", body: "payload" });
    assert.strictEqual(posted.body, "payload");
  }

  @test
  async refusesPathsLeavingTheBackendBase() {
    for (const path of [
      "/proxy/../admin/secret",
      "/proxy/%2e%2e/admin/secret",
      "/proxy/.%2E/%2e./internal",
      "/proxy/a/../../admin",
      "/proxy/a/..",
      "/proxy/./a",
      "/proxy/a/%2e",
      "/proxy/%2e%2e%2fadmin",
      "/proxy/%2E%2E%5Cadmin",
      "/proxy/..\\admin",
      "/proxy/a\\..\\..\\admin",
      "/proxy/%252e%252e/admin",
      "/proxy/%25252e%25252e%25252fadmin",
      "/proxy/..;/admin",
      "/proxy/..;v=1/admin",
      "/root/../admin",
      "/root/%2e%2e/admin",
      // Escapes whose own digits are escaped, and what a lenient or legacy decoder reads as a dot
      "/proxy/%25%32%65%25%32%65/admin",
      "/proxy/%25%32%65%25%32%65%25%32%66admin",
      "/proxy/.%25%32%65/admin",
      "/proxy/%%32%65%%32%65/admin",
      "/proxy/%2%65%2%65/admin",
      "/proxy/..%00/admin",
      "/proxy/..%09/admin",
      "/proxy/%c0%ae%c0%ae/admin",
      "/proxy/%e0%80%ae%e0%80%ae/admin",
      "/proxy/%f0%80%80%ae/admin",
      "/proxy/%u002e%u002e/admin",
      "/proxy/%25u002e%25u002e/admin",
      "/proxy/..%3bx/admin",
      "/proxy/x/..%3fx",
      "/proxy/..%23/admin",
      "/proxy/..%20/admin",
      "/proxy/100%"
    ]) {
      const answer = await this.through(path);
      assert.strictEqual(answer.status, 400, path);
      assert.strictEqual(answer.backend, undefined, path);
    }
  }

  @test
  async neverTakesTheBackendHostFromTheRequest() {
    for (const path of [
      "/proxy//evil.example/x",
      "/proxy/http://evil.example/x",
      "/proxy/@evil.example/x",
      "/proxy/:8080@evil.example/x",
      "/root//evil.example/x",
      "/root/@evil.example/x",
      "/root/http://evil.example/x"
    ]) {
      const answer = await this.through(path);
      assert.strictEqual(answer.status, 200, path);
      assert.strictEqual(answer.backend?.headers.host, `127.0.0.1:${BACKEND_PORT}`, path);
      const sub = path.substring(path.indexOf("/", 1));
      assert.strictEqual(answer.backend?.url, path.startsWith("/proxy") ? `/public${sub}` : sub, path);
    }
  }

  @test
  resolveBackendUrl() {
    assert.strictEqual(
      resolveBackendUrl("http://backend:8080/base/", "/a/b?c=d").href,
      "http://backend:8080/base/a/b?c=d"
    );
    assert.strictEqual(resolveBackendUrl("http://backend:8080/base", "a").href, "http://backend:8080/base/a");
    assert.strictEqual(resolveBackendUrl("https://backend").href, "https://backend/");
    assert.strictEqual(resolveBackendUrl("https://backend", "?q=1").href, "https://backend/?q=1");
    // The credentials of the configured backend are kept, the query and fragment of its URL are not
    assert.strictEqual(
      resolveBackendUrl("https://user:secret@backend/api?token=1#top", "/x").href,
      "https://user:secret@backend/api/x"
    );
    // A request never selects the host, the port, the scheme or the credentials
    for (const sub of [
      "@evil.example/x",
      "//evil.example/x",
      ":81/x",
      "/..evil",
      "http://evil.example",
      "?@evil.example"
    ]) {
      for (const backend of ["http://backend:8080", "http://backend:8080/", "http://backend:8080/base"]) {
        const target = resolveBackendUrl(backend, sub);
        assert.strictEqual(target.origin, "http://backend:8080", sub);
        assert.strictEqual(target.username + target.password, "", sub);
        assert.ok(target.pathname.startsWith(new URL(backend).pathname), sub);
      }
    }
    for (const sub of ["/a\tb", "/a\nb", "/a b", "/a#b", "/\u0000", "/a\u007f", "/x?q=\t"]) {
      assert.throws(() => resolveBackendUrl("http://backend", sub), WebdaError.BadRequest, JSON.stringify(sub));
    }
    // More encoding layers than any client needs
    assert.throws(() => resolveBackendUrl("http://backend", "/%" + "25".repeat(8) + "2e"), WebdaError.BadRequest);
    assert.strictEqual(resolveBackendUrl("http://backend", "/100%2525").pathname, "/100%2525");
    assert.throws(() => resolveBackendUrl("not a url", "/x"), /Invalid/);
  }

  @test
  async metricsAndLogsAreBoundedAndHoldNoQuery() {
    const service = useService("Cred" as any) as any;
    const logs: string[] = [];
    const log = service.log;
    service.log = (...args: any[]) => logs.push(args.join(" "));
    try {
      for (let i = 0; i < 20; i++) {
        assert.strictEqual((await request(`/cred/item/${i}?token=secret-${i}`)).status, 200);
      }
      assert.strictEqual((await request("/cred/item/../up?token=secret-x")).status, 400);
    } finally {
      service.log = log;
    }
    assert.strictEqual(this.seen[this.seen.length - 1].headers.authorization, "Basic dXNlcjpzZWNyZXQ=");
    for (const name of [
      "http_request_total",
      "http_request_in_flight",
      "http_request_duration_milliseconds",
      "http_errors"
    ]) {
      const values = (await service.metrics[name].get()).values;
      assert.deepStrictEqual(
        [...new Set(values.map((v: any) => JSON.stringify(v.labels)))].filter(l => l.includes("handler")),
        name === "http_request_total"
          ? [
              JSON.stringify({
                method: "GET",
                handler: "/cred",
                host: `http://127.0.0.1:${BACKEND_PORT}`,
                statuscode: 200
              })
            ]
          : [],
        name
      );
    }
    assert.strictEqual(logs.length, 20);
    assert.ok(
      logs.every(l => !l.includes("secret") && !l.includes("?")),
      logs[0]
    );
    assert.ok(logs[0].includes(`GET http://127.0.0.1:${BACKEND_PORT}/public/item/0`), logs[0]);
    // A service used without a route is labelled by its name
    const unrouted: any = Object.create(ProxyService.prototype);
    unrouted.parameters = {};
    unrouted.name = "legacy";
    const context: any = { getHttpContext: () => ({ getMethod: () => "PUT" }) };
    assert.deepStrictEqual(unrouted.getMetricLabels(context, new URL("https://u:p@backend:8443/a?b=c")), {
      method: "PUT",
      handler: "legacy",
      host: "https://backend:8443"
    });
  }

  @test
  async relaysAWebSocket() {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/proxy/ws/echo?room=1`, {
      headers: { cookie: "webda=session", authorization: "Bearer token", "x-custom": "kept" }
    });
    const { messages, opened, closed } = watch(ws);
    await opened;
    ws.send("ping");
    await until(() => messages.length === 2);
    assert.deepStrictEqual(messages, ["hello", "echo:ping"]);
    const backend = this.upgrades[this.upgrades.length - 1];
    assert.strictEqual(backend.url, "/public/ws/echo?room=1");
    assert.strictEqual(backend.headers.host, `127.0.0.1:${BACKEND_PORT}`);
    assert.strictEqual(backend.headers["x-custom"], "kept");
    assert.strictEqual(backend.headers["x-forwarded-for"], "127.0.0.1");
    assert.strictEqual(backend.headers.cookie, undefined);
    assert.strictEqual(backend.headers.authorization, undefined);
    ws.close(1000);
    assert.strictEqual(await closed, 1000);
    await until(() => backend.closed);
    // The credentials of the backend URL are sent on an upgrade as on a request
    const cred = watch(new WebSocket(`ws://127.0.0.1:${PORT}/cred/ws/echo`));
    await until(() => cred.messages.length === 1);
    const last = this.upgrades[this.upgrades.length - 1];
    assert.strictEqual(last.headers.authorization, "Basic dXNlcjpzZWNyZXQ=");
    this.wss.clients.forEach(client => client.terminate());
    assert.strictEqual(await cred.closed, 1006);
    assert.deepStrictEqual(this.unhandled, []);
  }

  @test
  async forwardsWhatTheClientSendsBeforeTheBackendAccepts() {
    // In the packet of the upgrade request
    const socket = net.connect(PORT, "127.0.0.1");
    let received = "";
    socket.on("data", chunk => (received += chunk.toString("latin1")));
    socket.write(
      Buffer.concat([
        Buffer.from(
          `GET /proxy/ws/echo HTTP/1.1\r\nHost: app\r\n${Object.entries(UPGRADE)
            .map(([k, v]) => `${k}: ${v}`)
            .join("\r\n")}\r\n\r\n`
        ),
        frame("early")
      ])
    );
    await until(() => received.includes("echo:early"));
    assert.match(received, /^HTTP\/1.1 101 Switching Protocols\r\n/);
    assert.match(received, /sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=\r\n/i);
    const backend = this.upgrades[this.upgrades.length - 1];
    socket.destroy();
    await until(() => backend.closed);
    // After it, while the backend has not answered
    const late = await this.pendingUpgrade("/proxy/ws/late");
    late.socket.write(frame("waiting"));
    await until(() => late.received().includes("echo:waiting"));
    late.socket.destroy();
  }

  @test
  async closesAClientThatSendsTooMuchOrEndsBeforeTheBackendAccepts() {
    const errors = await this.errorsOf("Proxy", async () => {
      const flooding = await this.pendingUpgrade("/proxy/ws/hang");
      let closed = false;
      flooding.socket.on("close", () => (closed = true));
      flooding.socket.write(Buffer.alloc(70000));
      await until(() => closed && flooding.backend.closed);
      const ending = await this.pendingUpgrade("/proxy/ws/hang");
      ending.socket.end();
      await until(() => ending.backend.closed);
    });
    assert.deepStrictEqual(errors, []);
  }

  @test
  async closesWithTheBackend() {
    const graceful = watch(new WebSocket(`ws://127.0.0.1:${PORT}/proxy/ws/close`));
    assert.strictEqual(await graceful.closed, 4001);
    const reset = watch(new WebSocket(`ws://127.0.0.1:${PORT}/proxy/ws/reset`));
    assert.strictEqual(await reset.closed, 1006);
    assert.deepStrictEqual(this.unhandled, []);
  }

  @test
  async stopsTheBackendRequestWhenTheClientLeaves() {
    const errors = await this.errorsOf("Proxy", async () => {
      const { socket, backend } = await this.pendingUpgrade("/proxy/ws/hang");
      socket.resetAndDestroy();
      await until(() => backend.closed);
    });
    // A client that leaves is not a backend failure
    assert.deepStrictEqual(errors, []);
  }

  @test
  async refusesAnUpgradeItCannotProxy() {
    const before = this.upgrades.length;
    const status = async (...args: Parameters<typeof upgrade>) => ((await upgrade(...args)) as Answer).status;
    // The backend answer is relayed when it refuses the upgrade
    const refused = (await upgrade("/proxy/ws/refuse")) as Answer;
    assert.strictEqual(refused.status, 403);
    assert.strictEqual(refused.body, "denied");
    assert.strictEqual(refused.headers["x-reason"], "no");
    assert.strictEqual(refused.headers["access-control-allow-origin"], undefined);
    assert.strictEqual(refused.headers.connection, "close");
    await assert.rejects(() => upgrade("/proxy/ws/cut"), /aborted|socket hang up|ECONNRESET/);
    const errors = await this.errorsOf("Proxy", async () => {
      await assert.rejects(() => upgrade("/proxy/ws/cut-reset"), /aborted|socket hang up|ECONNRESET/);
    });
    assert.strictEqual(errors[0].code, "ECONNRESET");
    assert.strictEqual(await status("/proxy/ws/drop"), 502);
    assert.strictEqual(await status("/down/ws"), 502);
    assert.strictEqual(await status("/slow/ws/hang"), 504);
    assert.strictEqual(this.upgrades.length, before + 5);
    // What an HTTP request is refused for
    assert.strictEqual(await status("/proxy/../ws/echo"), 400);
    assert.strictEqual(await status("/proxy/%2e%2e/ws/echo"), 400);
    assert.strictEqual(await status("/proxy/ws/echo", UPGRADE, "POST"), 400);
    assert.strictEqual(await status("/proxy/ws/echo", { ...UPGRADE, upgrade: "foo" }), 400);
    assert.strictEqual(await status("/proxy/%25%32%65%25%32%65/ws/echo"), 400);
    assert.strictEqual(await status("/members/ws/echo"), 401);
    assert.strictEqual((await request("/members/file")).status, 401);
    assert.strictEqual(
      await status("/members/ws/echo", { ...UPGRADE, "x-test-user": "u1", origin: "http://evil.example" }),
      403
    );
    assert.strictEqual(
      (
        await request("/members/file", {
          method: "POST",
          headers: { "x-test-user": "u1", origin: "http://evil.example" }
        })
      ).status,
      403
    );
    assert.strictEqual(this.upgrades.length, before + 5);
    assert.strictEqual(await upgrade("/members/ws/echo", { ...UPGRADE, "x-test-user": "u1" }), "upgraded");
    assert.strictEqual((await request("/members/file", { headers: { "x-test-user": "u1" } })).status, 200);
    assert.deepStrictEqual(this.unhandled, []);
  }

  @test
  async leavesTheOtherUpgradesAndListensOncePerServer() {
    const server = (useService("HttpServer" as any) as any).server as http.Server;
    const listeners = server.listenerCount("upgrade");
    const proxies = Object.values((this.webda as any).getServices()).filter(s => s instanceof ProxyService);
    assert.ok(proxies.length > 1);
    assert.strictEqual(listeners, 1);
    // With no other listener nothing else can answer
    assert.strictEqual(((await upgrade("/other")) as Answer).status, 404);
    assert.strictEqual(((await upgrade("/proxyfoo/ws")) as Answer).status, 404);
    const other = (req: http.IncomingMessage, socket: Duplex) => {
      if (!req.url!.startsWith("/proxy/")) socket.end("HTTP/1.1 418 Teapot\r\nContent-Length: 0\r\n\r\n");
    };
    server.on("upgrade", other);
    try {
      for (const path of ["/proxyfoo/ws", "/proxy.evil.example/ws", "/proxy@evil.example/ws", "/other"]) {
        assert.strictEqual(((await upgrade(path)) as Answer).status, 418, path);
      }
    } finally {
      server.off("upgrade", other);
    }
    for (const name of ["Proxy", "Root"]) {
      (useService(name as any) as any).resolve();
    }
    await emitCoreEvent("Webda.Init.Http" as any, server as any);
    assert.strictEqual(server.listenerCount("upgrade"), listeners);
    // A stopped proxy no longer serves upgrades, and the listener leaves with the last one
    const services = proxies as any[];
    for (const service of services) {
      await service.stop();
    }
    assert.strictEqual(server.listenerCount("upgrade"), 0);
    const count = this.upgrades.length;
    assert.notStrictEqual(await upgrade("/proxy/ws/echo"), "upgraded");
    assert.strictEqual(this.upgrades.length, count);
    for (const service of services) {
      service.resolve();
    }
    await emitCoreEvent("Webda.Init.Http" as any, server as any);
    assert.strictEqual(server.listenerCount("upgrade"), 1);
    assert.strictEqual(await upgrade("/proxy/ws/echo"), "upgraded");
  }

  @test
  async upgradeWithoutAnHttpServerOrAUrl() {
    const service = useService("Proxy" as any) as any;
    const fake = () => {
      const socket: any = new EventEmitter();
      socket.written = "";
      socket.end = (data: string = "") => (socket.written += data);
      socket.destroy = () => (socket.destroyed = true);
      return socket;
    };
    // An upgrade from a server this application does not serve
    const unknown = fake();
    await service.proxyWS({ url: "/proxy/ws", method: "GET", headers: UPGRADE }, unknown, Buffer.alloc(0), {});
    assert.match(unknown.written, /^HTTP\/1.1 400 Bad Request\r\n/);
    // A failure while the upgrade is checked closes the socket
    const failing = fake();
    const errors: unknown[] = [];
    const { onError, authorize } = service;
    service.onError = (err: unknown) => errors.push(err);
    service.authorize = async () => {
      throw new Error("authorizer failure");
    };
    try {
      const listener = new EventEmitter();
      service.attachUpgrade(listener, useInstanceStorage());
      const server = (useService("HttpServer" as any) as any).server;
      const request: any = Object.assign(new EventEmitter(), {
        url: "/proxy/ws",
        method: "GET",
        headers: UPGRADE,
        socket: server.address() && { remoteAddress: "127.0.0.1", address: () => server.address() }
      });
      const proxyWS = service.proxyWS;
      service.proxyWS = (req: any, socket: any, head: any) => proxyWS.call(service, req, socket, head, server);
      listener.emit("upgrade", request, failing, Buffer.alloc(0));
      await until(() => failing.destroyed);
      service.proxyWS = proxyWS;
      assert.strictEqual((errors[0] as Error).message, "authorizer failure");
      // A refusal with a status that has no reason phrase
      service.authorize = async () => {
        throw new WebdaError.HttpError("custom", 499);
      };
      const custom = fake();
      await service.proxyWS(request, custom, Buffer.alloc(0), server);
      assert.match(custom.written, /^HTTP\/1.1 499 Refused\r\n/);
    } finally {
      Object.assign(service, { onError, authorize });
    }
    // A proxy without a URL serves no upgrade and strips nothing from the URL of its route
    const unrouted: any = Object.create(ProxyService.prototype);
    unrouted.parameters = { backend: `${BACKEND}/public` };
    const untouched = fake();
    await unrouted.proxyWS({ url: "/proxy/ws", method: "GET", headers: UPGRADE }, untouched, Buffer.alloc(0));
    await service.proxyWS({ method: "GET", headers: UPGRADE }, untouched, Buffer.alloc(0));
    assert.strictEqual(untouched.written + untouched.listenerCount("error"), "0");
    let proxied: any[] = [];
    unrouted.proxy = async (...args: any[]) => (proxied = args);
    await unrouted.proxyRoute({ getHttpContext: () => new HttpContext("app", "GET", "/any") });
    assert.deepStrictEqual(proxied.slice(1), [`${BACKEND}/public`, ""]);
  }

  @test
  async answersForAFailingBackend() {
    for (const [name, path, status] of [
      ["Down", "/down/file", 502],
      ["Slow", "/slow/hang", 504],
      ["Odd", "/odd/file", 502],
      ["Broken", "/broken/file", 502]
    ] as const) {
      const errors = await this.errorsOf(name, async () => {
        assert.strictEqual((await request(path)).status, status, path);
      });
      assert.strictEqual(errors.length, 1, path);
      assert.strictEqual(await this.inFlight(name), 0, path);
    }
    const failures = (await (useService("Down" as any) as any).metrics.http_errors.get()).values;
    assert.deepStrictEqual(failures[0].labels, {
      method: "GET",
      handler: "/down",
      host: `http://127.0.0.1:${CLOSED_PORT}`,
      statuscode: -1
    });
    // An error status of the backend is its answer: relayed, and counted
    const missing = await request("/proxy/missing");
    assert.deepStrictEqual([missing.status, missing.body], [404, "nothing here"]);
    const counted = (await (useService("Proxy" as any) as any).metrics.http_errors.get()).values;
    assert.ok(counted.some((v: any) => v.labels.statuscode === undefined && v.value >= 1));
    // A response cut by the backend is cut for the client, not completed
    const errors = await this.errorsOf("Proxy", async () => {
      await assert.rejects(() => request("/proxy/truncate"), /aborted|socket hang up|ECONNRESET/);
    });
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(await this.inFlight("Proxy"), 0);
    assert.deepStrictEqual(this.unhandled, []);
  }

  @test
  async stopsTheBackendRequestWhenTheHttpClientLeaves() {
    const errors = await this.errorsOf("Proxy", async () => {
      // While the response is streamed
      const streaming = http.get({ host: "127.0.0.1", port: PORT, path: "/proxy/stream", agent: false });
      const response = await new Promise<http.IncomingMessage>(resolve => streaming.on("response", resolve));
      await new Promise(resolve => response.once("data", resolve));
      assert.strictEqual(await this.inFlight("Proxy"), 1);
      const stream = this.streams[this.streams.length - 1];
      response.on("error", () => {});
      streaming.destroy();
      await until(() => stream.closed);
      // While the request body is sent
      const upload = http.request({
        host: "127.0.0.1",
        port: PORT,
        path: "/proxy/upload",
        method: "POST",
        headers: { "content-length": 1000 },
        agent: false
      });
      upload.on("error", () => {});
      upload.write("start");
      await until(() => this.streams[this.streams.length - 1] !== stream);
      upload.destroy();
      await until(() => this.streams[this.streams.length - 1].closed);
      // While the backend has not answered
      const waiting = http.get({ host: "127.0.0.1", port: PORT, path: "/proxy/hang", agent: false });
      waiting.on("error", () => {});
      await until(() => this.seen[this.seen.length - 1].url === "/public/hang");
      waiting.destroy();
    });
    for (let i = 0; i < 500 && (await this.inFlight("Proxy")) !== 0; i++) await new Promise(r => setTimeout(r, 10));
    assert.strictEqual(await this.inFlight("Proxy"), 0);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(this.unhandled, []);
  }

  @test
  async filtersTheBackendResponseHeaders() {
    const answer = await request("/proxy/headers", { headers: { origin: "http://other.example" } });
    assert.strictEqual(answer.body, "headers");
    assert.strictEqual(answer.headers["x-backend"], "1");
    for (const name of ["keep-alive", "proxy-authenticate", "x-internal", "access-control-allow-origin"]) {
      assert.ok(!answer.rawHeaders.some(h => h.toLowerCase() === name && h !== "Keep-Alive"), name);
    }
    assert.notStrictEqual(answer.headers["keep-alive"], "timeout=77");
    assert.strictEqual(answer.headers["access-control-allow-credentials"], undefined);
    // The backend does not write the session cookie of the application, which has no session to write here
    const cookies = answer.headers["set-cookie"]!;
    assert.deepStrictEqual(cookies.sort(), ["other=1; Path=/", "webdarling=1"]);
    assert.match(String(answer.headers.vary), /Origin/);
    assert.match(String(answer.headers.vary), /Accept/);
    // A backend trusted with the credentials receives them and sets what it wants
    const trusted = await request("/trusted/headers", {
      headers: { cookie: "webda=session", authorization: "Bearer t" }
    });
    assert.ok(trusted.headers["set-cookie"]!.includes("webda=forged; Path=/"));
    assert.ok(trusted.headers["set-cookie"]!.includes("webda2=more; Path=/"));
    const received = this.seen[this.seen.length - 1].headers;
    assert.strictEqual(received.cookie, "webda=session");
    assert.strictEqual(received.authorization, "Bearer t");
    const credentials = { cookie: "webda=session", authorization: "Bearer t" };
    // The forwarded headers of a client that is not a trusted proxy never reach the backend
    const count = this.seen.length;
    assert.strictEqual((await request("/proxy/file", { headers: { "x-forwarded-for": "10.9.9.9" } })).status, 400);
    assert.strictEqual(this.seen.length, count);
    await request("/proxy/file", {
      headers: { ...credentials, host: "app.example", connection: "x-hop", "x-hop": "1" }
    });
    const untrusted = this.seen[this.seen.length - 1].headers;
    assert.strictEqual(untrusted["x-forwarded-for"], "127.0.0.1");
    assert.strictEqual(untrusted["x-forwarded-host"], `app.example:${PORT}`);
    assert.strictEqual(untrusted["x-hop"], undefined);
    assert.strictEqual(untrusted.cookie, undefined);
    assert.strictEqual(untrusted.authorization, undefined);
    assert.strictEqual(untrusted.host, `127.0.0.1:${BACKEND_PORT}`);
    // A redirect of the backend is passed to the client, never followed
    const before = this.seen.length;
    const redirect = await request("/proxy/redirect");
    assert.strictEqual(redirect.status, 302);
    assert.strictEqual(redirect.headers.location, "http://elsewhere.example/next");
    assert.strictEqual(this.seen.length, before + 1);
    // Without a session manager or a session cookie, every cookie of the backend is kept
    const service = useService("Proxy" as any) as any;
    const services = (this.webda as any).getServices();
    const manager = services.SessionManager;
    const backendCookies = { "set-cookie": ["webda=1", "other=2"] };
    assert.deepStrictEqual(service.filterHeaders(backendCookies), { "set-cookie": ["other=2"] });
    const getParameters = manager.getParameters;
    try {
      manager.getParameters = () => ({});
      assert.deepStrictEqual(service.filterHeaders(backendCookies), backendCookies);
      services.SessionManager = null;
      assert.deepStrictEqual(service.filterHeaders(backendCookies), backendCookies);
    } finally {
      services.SessionManager = manager;
      manager.getParameters = getParameters;
    }
    assert.deepStrictEqual(service.filterHeaders(), {});
    // The scheme of the backend selects the client
    for (const [url, protocol] of [
      ["https://127.0.0.1:1/x", "https:"],
      ["http://127.0.0.1:1/x", "http:"]
    ]) {
      // The address of a client that already left is unknown
      const context: any = { getHttpContext: () => new HttpContext("app", "GET", "/") };
      for (const create of [
        () => service.createRequest(url, "GET", {}, () => {}),
        () => service.createWSRequest(url, context)
      ]) {
        const req = create().on("error", () => {});
        req.destroy();
        assert.strictEqual(req.agent.protocol, protocol);
        assert.strictEqual(req.path, "/x");
        assert.strictEqual(req.getHeader("x-forwarded-for"), undefined);
      }
    }
  }

  @test
  async neverForwardsTheForwardingHeadersOfTheCaller() {
    const forged = {
      forwarded: "for=10.0.0.1;host=admin",
      "x-real-ip": "10.0.0.1",
      "x-forwarded-prefix": "/evil",
      "x-forwarded-scheme": "https",
      "x-forwarded-server": "s",
      "x-original-url": "/admin",
      "x-original-host": "admin",
      "x-rewrite-url": "/admin"
    };
    const expected = {
      "x-forwarded-for": "127.0.0.1",
      "x-forwarded-host": `127.0.0.1:${PORT}`,
      "x-forwarded-proto": "http",
      "x-forwarded-port": `${PORT}`
    };
    /**
     * @param headers - what the backend received
     * @returns its forwarding headers
     */
    const forwarding = (headers: http.IncomingHttpHeaders) =>
      Object.fromEntries(
        Object.entries(headers).filter(([k]) => /^(forwarded|x-real|x-forwarded|x-original|x-rewrite)/.test(k))
      );
    await request("/proxy/h?a=1", { method: "POST", headers: forged });
    assert.deepStrictEqual(forwarding(this.seen[this.seen.length - 1].headers), {
      ...expected,
      "x-rewrite-url": "/proxy/h?a=1"
    });
    const count = this.upgrades.length;
    assert.strictEqual(await upgrade("/proxy/ws/echo", { ...UPGRADE, ...forged }), "upgraded");
    await until(() => this.upgrades.length > count);
    assert.deepStrictEqual(forwarding(this.upgrades[count].headers), {
      ...expected,
      "x-rewrite-url": "/proxy/ws/echo"
    });
    // A proxy that adds no header still removes them, and keeps what the HTTP server checked
    const quiet: any = Object.create(ProxyService.prototype);
    quiet.parameters = { proxyHeaders: false };
    const context = new HttpContext("app", "GET", "/", "http", 80, {
      ...forged,
      "x-forwarded-for": "10.1.1.1",
      accept: "*/*"
    });
    assert.deepStrictEqual(quiet.getRequestHeaders(context), { "x-forwarded-for": "10.1.1.1", accept: "*/*" });
  }

  @test
  async dropsANamelessCookieOfTheBackend() {
    const service = useService("Proxy" as any) as any;
    assert.deepStrictEqual(
      service.filterHeaders({ "set-cookie": ["=webda=nameless", " = x", "=", "novalue", "other=1"] }),
      { "set-cookie": ["novalue", "other=1"] }
    );
  }

  @test
  async theBackendHasTheTimeOfTheProxyToAcceptAnUpgrade() {
    const parameters = (useService("HttpServer" as any) as any).getParameters();
    const { upgradeTimeout } = parameters;
    parameters.upgradeTimeout = 60;
    const proxy = useService("Proxy" as any) as any;
    const authorize = proxy.authorize;
    try {
      assert.strictEqual(await upgrade("/proxy/ws/late"), "upgraded");
      assert.strictEqual(((await upgrade("/slow/ws/hang")) as Answer).status, 504);
      // Not the checks made before
      proxy.authorize = () => new Promise(() => {});
      await assert.rejects(() => upgrade("/proxy/ws/echo"), /socket hang up|ECONNRESET/);
    } finally {
      proxy.authorize = authorize;
      parameters.upgradeTimeout = upgradeTimeout;
    }
  }

  @test
  async anUpgradeOfAnotherSiteIsRefusedWithoutSession() {
    const before = this.upgrades.length;
    const status = async (headers: http.OutgoingHttpHeaders) =>
      ((await upgrade("/proxy/ws/echo", { ...UPGRADE, ...headers })) as Answer).status;
    assert.strictEqual(await status({ origin: "http://other.example" }), 403);
    assert.strictEqual(await status({ "sec-fetch-site": "cross-site" }), 403);
    assert.strictEqual(this.upgrades.length, before);
  }

  @test
  async refusesAtOnceAnUpgradeThatIsNotAWebSocket() {
    for (const path of ["/other", "/proxyx/file", "/proxy/file"]) {
      assert.strictEqual(((await upgrade(path, { ...UPGRADE, upgrade: "foo" })) as Answer).status, 400, path);
      assert.strictEqual(((await upgrade(path, { ...UPGRADE, upgrade: "foo" }, "POST")) as Answer).status, 400, path);
    }
    // Answered once, whatever the number of proxies
    const raw = net.connect(PORT, "127.0.0.1");
    let answer = "";
    raw.on("data", chunk => (answer += chunk));
    raw.write("GET /other HTTP/1.1\r\nHost: app\r\nConnection: Upgrade\r\nUpgrade: foo\r\n\r\n");
    await new Promise(resolve => raw.on("close", resolve));
    assert.strictEqual(answer.split("HTTP/1.1").length - 1, 1, answer);
    // A client that only offers HTTP/2 gets the answer of any other request
    const h2c = { connection: "Upgrade, HTTP2-Settings", upgrade: "h2c", "http2-settings": "AAMAAABk" };
    assert.strictEqual(((await upgrade("/other", h2c)) as Answer).status, 404);
    assert.strictEqual(((await upgrade("/proxy/file", h2c)) as Answer).status, 200);
    const { headers } = this.seen[this.seen.length - 1];
    assert.strictEqual(headers.upgrade, undefined);
    assert.strictEqual(headers["http2-settings"], undefined);
  }

  @test
  async closesBothSidesWhenTheClientEndsAnEstablishedWebSocket() {
    const { socket, received, backend } = await this.pendingUpgrade("/proxy/ws/deaf");
    await until(() => received().includes("101 Switching Protocols"));
    let closed = false;
    socket.on("close", () => (closed = true));
    socket.end();
    await until(() => closed && backend.ended);
  }

  @test
  async rawProxyWSHandlesTheErrorsOfTheSocketItIsGiven() {
    const service = useService("Down" as any) as any;
    const socket: any = new EventEmitter();
    socket.written = "";
    socket.end = (data: string, done: () => void) => {
      socket.written += data;
      done();
    };
    socket.destroy = () => (socket.destroyed = true);
    const context: any = { getHttpContext: () => new HttpContext("app", "GET", "/down/ws") };
    const errors = await this.errorsOf("Down", async () => {
      await service.rawProxyWS(context, `http://127.0.0.1:${CLOSED_PORT}/ws`, socket);
      assert.strictEqual(socket.listenerCount("error"), 1);
      socket.emit("error", new Error("reset"));
      assert.strictEqual(socket.destroyed, true);
      socket.destroyed = false;
      await until(() => socket.written !== "");
    });
    assert.match(socket.written, /^HTTP\/1.1 502 /);
    assert.strictEqual(errors.length, 1);
  }

  @test
  async leavesAnUpgradeTheRouterGivesToAnotherService() {
    const router = useService("Router" as any) as any;
    router.addRouteToRouter("/proxy/special", {
      _method: async (ctx: any) => ctx.write("special"),
      executor: "Other",
      methods: ["GET"]
    });
    router.remapRoutes();
    assert.strictEqual((await request("/proxy/special")).body, "special");
    const server = (useService("HttpServer" as any) as any).server as http.Server;
    const other = (req: http.IncomingMessage, socket: Duplex) => {
      if (req.url === "/proxy/special") socket.end("HTTP/1.1 418 Teapot\r\nContent-Length: 0\r\n\r\n");
    };
    server.on("upgrade", other);
    const count = this.upgrades.length;
    try {
      assert.strictEqual(((await upgrade("/proxy/special")) as Answer).status, 418);
    } finally {
      server.off("upgrade", other);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.strictEqual(this.upgrades.length, count);
  }
}

@suite
class ProxyRoutePrefixTest extends WebdaApplicationTest {
  backend: http.Server;
  seen: string[] = [];

  getTestConfiguration(): any {
    return {
      parameters: { routePrefix: "/api" },
      services: {
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        Proxy: { type: "Webda/ProxyService", url: "/proxy", backend: `http://127.0.0.1:${PREFIX_BACKEND_PORT}/public` }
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
    this.backend = prefixBackendServer.on("request", (req, res) => {
      this.seen.push(req.url!);
      res.end("ok");
    });
    this.backend.on("upgrade", (req, socket) => {
      this.seen.push(req.url!);
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    });
    const server = useService("HttpServer" as any) as any;
    await server.start("127.0.0.1", 0);
    await until(() => server.server?.listening);
    PORT = server.server.address().port;
  }

  async afterAll(): Promise<void> {
    this.backend.closeAllConnections();
    await new Promise(resolve => this.backend.close(resolve));
    await super.afterAll();
  }

  @test
  async stripsTheRoutePrefixOfTheApplication() {
    assert.strictEqual((await request("/api/proxy/file?x=1")).status, 200);
    assert.strictEqual(((await upgrade("/api/proxy/ws")) as Answer).status, 403);
    // The router serves a route without the prefix too
    assert.strictEqual((await request("/proxy/other")).status, 200);
    assert.strictEqual(((await upgrade("/proxy/ws2")) as Answer).status, 403);
    assert.deepStrictEqual(this.seen, ["/public/file?x=1", "/public/ws", "/public/other", "/public/ws2"]);
  }
}
