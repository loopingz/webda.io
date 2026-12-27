import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as http from "node:http";
import { useService, WebdaError } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { ProxyService, resolveBackendUrl } from "./proxy.service.js";

const PORT = 21620;
const BACKEND_PORT = 21621;
const BACKEND = `http://127.0.0.1:${BACKEND_PORT}`;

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

  getTestConfiguration(): any {
    return {
      parameters: {},
      services: {
        HttpServer: { type: "Webda/HttpServer", port: 0 },
        Proxy: { type: "Webda/ProxyService", url: "/proxy", backend: `${BACKEND}/public/` },
        Root: { type: "Webda/ProxyService", url: "/root", backend: BACKEND },
        Cred: { type: "Webda/ProxyService", url: "/cred", backend: `http://user:secret@127.0.0.1:${BACKEND_PORT}/public` }
      }
    };
  }

  async tweakApp(app: any): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/ProxyService", ProxyService);
  }

  async beforeAll(): Promise<void> {
    await super.beforeAll();
    this.backend = http.createServer((req, res) => this.serve(req, res));
    await new Promise<void>(resolve => this.backend.listen(BACKEND_PORT, "127.0.0.1", resolve));
    const server = useService("HttpServer" as any) as any;
    await server.start("127.0.0.1", PORT);
    await until(() => server.server?.listening);
  }

  async afterAll(): Promise<void> {
    this.backend.closeAllConnections();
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
    req.on("end", () => {
      this.seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(body || "ok");
    });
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

  @test
  async forwardsUnderTheBackendBase() {
    for (const [path, expected] of [
      ["/proxy/file.txt?x=1&y=a/b", "/public/file.txt?x=1&y=a/b"],
      ["/proxy", "/public/"],
      ["/proxy?x=1", "/public/?x=1"],
      ["/proxy/a%2Fb%20c/%C3%A9", "/public/a%2Fb%20c/%C3%A9"],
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
      "/root/%2e%2e/admin"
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
    assert.strictEqual(resolveBackendUrl("http://backend:8080/base/", "/a/b?c=d").href, "http://backend:8080/base/a/b?c=d");
    assert.strictEqual(resolveBackendUrl("http://backend:8080/base", "a").href, "http://backend:8080/base/a");
    assert.strictEqual(resolveBackendUrl("https://backend").href, "https://backend/");
    assert.strictEqual(resolveBackendUrl("https://backend", "?q=1").href, "https://backend/?q=1");
    // The credentials of the configured backend are kept, the query and fragment of its URL are not
    assert.strictEqual(
      resolveBackendUrl("https://user:secret@backend/api?token=1#top", "/x").href,
      "https://user:secret@backend/api/x"
    );
    // A request never selects the host, the port, the scheme or the credentials
    for (const sub of ["@evil.example/x", "//evil.example/x", ":81/x", "/..evil", "http://evil.example", "?@evil.example"]) {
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
    for (const name of ["http_request_total", "http_request_in_flight", "http_request_duration_milliseconds", "http_errors"]) {
      const values = (await service.metrics[name].get()).values;
      assert.deepStrictEqual(
        [...new Set(values.map((v: any) => JSON.stringify(v.labels)))].filter(l => l.includes("handler")),
        name === "http_request_total"
          ? [JSON.stringify({ method: "GET", handler: "/cred", host: `http://127.0.0.1:${BACKEND_PORT}`, statuscode: 200 })]
          : [],
        name
      );
    }
    assert.strictEqual(logs.length, 20);
    assert.ok(logs.every(l => !l.includes("secret") && !l.includes("?")), logs[0]);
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
}
