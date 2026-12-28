import { suite, test } from "@webda/test";
import * as assert from "assert";
import { request } from "node:http";
import WebSocket from "ws";
import { afterAll } from "vitest";
import { registerCertificateResolver, registerOperation, useContext, useService, WebdaError } from "../index.js";
import type { WebContext } from "../contexts/webcontext.js";
import { WebdaApplicationTest } from "../test/index.js";
import { TestApplication } from "../test/objects.js";
import { createTestCertificates } from "../test/certificates.js";
import { HttpServer } from "../services/httpserver.service.js";
import { Service } from "../services/service.js";
import { ServiceParameters } from "../services/serviceparameters.js";
import { useApplication } from "../application/hooks.js";
import { registerSchema } from "../schemas/hooks.js";
import { useInstanceStorage } from "../core/instancestorage.js";
import { Session } from "../session/session.js";
import { useRouter } from "./hooks.js";

const certs = createTestCertificates();
afterAll(() => certs.cleanup());

const state = { changes: 0, uploads: 0, sockets: 0 };

const UI = "https://ui.example.com";
const FORMS = "https://forms.example.com";
const FOREIGN = "https://other.example.net";

/**
 * Operations and routes that change something
 */
class OriginFixtureService extends Service {
  /**
   * @param params - parameters
   * @returns the parameters
   */
  static createConfiguration(params: any) {
    return new ServiceParameters().load(params);
  }

  /**
   * @param params - parameters
   * @returns the parameters
   */
  static filterParameters(params: any) {
    return params;
  }

  /** @override */
  resolve() {
    this.addRoute("/upload", ["PUT"], this.upload);
    this.addRoute("/signed", ["POST"], this.remove);
    this.addRoute("/removed", ["DELETE"], this.remove);
    return super.resolve();
  }

  /**
   * Open a cookie session
   * @returns the user
   */
  login() {
    useContext<WebContext>().getSession().login("alice", "alice:test");
    return { user: "alice" };
  }

  /**
   * Change something
   * @returns who changed it
   */
  change() {
    state.changes++;
    const session = useContext<WebContext>().getSession();
    return { user: session.userId ?? "anonymous", provider: session.provider ?? "none" };
  }

  /**
   * Remove something
   * @param ctx - request
   */
  async remove(ctx: WebContext) {
    ctx.write(this.change());
  }

  /**
   * Read something
   * @returns the number of changes
   */
  read() {
    return { changes: state.changes };
  }

  /**
   * Store an upload
   * @param ctx - request
   */
  async upload(ctx: WebContext) {
    const body = await ctx.getHttpContext().getRawBody();
    state.uploads++;
    ctx.write({ size: body.length });
  }

  /**
   * Bidirectional stream
   * @param frames - what the client sends
   * @yields one frame naming the user
   */
  async *connect(frames: AsyncIterable<{ frame: string }>) {
    state.sockets++;
    yield { frame: `hello ${useContext<WebContext>().getSession().userId ?? "anonymous"}` };
    for await (const frame of frames) {
      if (frame.frame === "bye") return;
    }
  }
}

/**
 * @param pem - PEM certificate
 * @returns the url-encoded base64 DER without armour, as a reverse proxy forwards it
 */
function forwarded(pem: string): string {
  return encodeURIComponent(pem.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s/g, ""));
}

/**
 * The origin of a request decides whether it may change something with the credentials a browser adds by itself.
 * Every request goes to a started server.
 */
@suite
class OriginCheckTest extends WebdaApplicationTest {
  port: number;

  /**
   * @returns the origin of the API
   */
  get own(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: {
        website: [UI],
        csrfOrigins: [FORMS],
        aliases: { "/moved": { target: "/signed", mode: "redirect" } }
      },
      services: {
        Fix: { type: "Webda/OriginFixtureService" },
        HttpServer: {
          type: "Webda/HttpServer",
          port: 0,
          trustedProxies: ["127.0.0.1", "::1"],
          clientCertHeader: "x-forwarded-tls-client-cert"
        },
        Operations: { type: "Webda/OperationsTransport" },
        RESTService: { type: "Webda/RESTOperationsTransport" }
      }
    };
  }

  /** @override */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/OriginFixtureService", OriginFixtureService);
    app.addModda("Webda/HttpServer", HttpServer);
  }

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    state.changes = state.uploads = state.sockets = 0;
    if (this.port) return;
    const frame = {
      type: "object",
      properties: { frame: { type: "string" } },
      required: ["frame"],
      "x-webda-stream": true
    };
    useApplication().getSchemas()["Fix.Frame"] = frame;
    registerSchema("Fix.Frame", frame);
    for (const method of ["login", "change"]) {
      registerOperation(`Fix.${method[0].toUpperCase()}${method.substring(1)}`, {
        service: "Fix",
        method,
        input: "void",
        output: "void",
        rest: { method: "post", path: `fix/${method}` }
      } as any);
    }
    registerOperation("Fix.Read", {
      service: "Fix",
      method: "read",
      input: "void",
      output: "void",
      rest: { method: "get", path: "fix/read" }
    } as any);
    registerOperation("Fix.Connect", { service: "Fix", method: "connect", input: "Fix.Frame", output: "Fix.Frame" });
    const ops = useInstanceStorage().operations;
    (useService("RESTService" as any) as any).exposeServiceOperations(
      Object.fromEntries(["Fix.Login", "Fix.Change", "Fix.Read", "Fix.Connect"].map(id => [id, ops[id]]))
    );
    useRouter().remapRoutes();
    const http = useService("HttpServer" as any) as any;
    await http.start("127.0.0.1", 0);
    for (let i = 0; i < 500 && !http.server?.listening; i++) await new Promise(r => setTimeout(r, 10));
    this.port = http.server.address().port;
  }

  /**
   * Send a request
   * @param method - HTTP method
   * @param path - path
   * @param headers - request headers
   * @param body - request body
   * @returns status, body and cookies
   */
  async send(method: string, path: string, headers: Record<string, string> = {}, body?: string) {
    const res = await fetch(`http://127.0.0.1:${this.port}${path}`, {
      method,
      headers,
      body
    });
    return {
      status: res.status,
      text: await res.text(),
      cookie: res.headers
        .getSetCookie()
        .map(c => c.split(";")[0])
        .join("; "),
      headers: res.headers
    };
  }

  /**
   * @returns the Cookie header of a logged session
   */
  async login(): Promise<string> {
    const res = await this.send("POST", "/fix/login", { origin: this.own });
    assert.strictEqual(res.status, 200, res.text);
    assert.ok(res.cookie);
    return res.cookie;
  }

  /**
   * @returns an access token of alice
   */
  async bearer(): Promise<string> {
    const session = new Session();
    session.login("alice", "alice:test", { provider: "test", amr: ["pwd"] });
    return (await useService("TokenService").issue(session)).accessToken;
  }

  /**
   * Open a WebSocket
   * @param headers - upgrade headers
   * @returns the HTTP status of a refused upgrade, or the first frame
   */
  async socket(headers: Record<string, string>): Promise<number | string> {
    const ws = new WebSocket(`ws://127.0.0.1:${this.port}/fix/connect`, {
      headers
    });
    return new Promise((resolve, reject) => {
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode!));
      ws.on("error", reject);
      ws.on("message", data => {
        resolve(JSON.parse(String(data)).frame);
        ws.send(JSON.stringify({ frame: "bye" }));
      });
    });
  }

  /**
   * The state-changing requests of each transport, with the given headers
   * @param headers - request headers
   * @returns the status of each
   */
  async everyTransport(headers: Record<string, string>): Promise<Record<string, number | string>> {
    const json = { ...headers, "content-type": "application/json" };
    return {
      rest: (await this.send("POST", "/fix/change", json, "{}")).status,
      text: (await this.send("POST", "/fix/change", { ...headers, "content-type": "text/plain" }, "{}")).status,
      operations: (await this.send("POST", "/operations/Fix.Change", json, "{}")).status,
      upload: (await this.send("PUT", "/upload", { ...headers, "content-type": "application/octet-stream" }, "data"))
        .status,
      delete: (await this.send("DELETE", "/removed", headers)).status,
      websocket: await this.socket(headers)
    };
  }

  /** What a refused request of each transport answers */
  static REFUSED = { rest: 403, text: 403, operations: 403, upload: 403, delete: 403, websocket: 403 };

  /**
   * What an accepted request of each transport answers
   * @param user - user of the session
   * @returns the expected statuses
   */
  static accepted(user: string) {
    return { rest: 200, text: 200, operations: 200, upload: 200, delete: 200, websocket: `hello ${user}` };
  }

  @test
  async cookieSession() {
    const cookie = await this.login();
    // The API's own pages, the CORS origins and the csrfOrigins
    for (const origin of [this.own, UI, FORMS]) {
      assert.deepStrictEqual(await this.everyTransport({ cookie, origin }), OriginCheckTest.accepted("alice"), origin);
    }
    assert.deepStrictEqual(state, { changes: 12, uploads: 3, sockets: 3 });
    state.changes = state.uploads = state.sockets = 0;
    // Any other origin, whatever the content type or the other headers of the request
    for (const headers of [
      { origin: FOREIGN },
      { origin: "null" },
      { origin: FOREIGN, authorization: "Basic eDp5" },
      { origin: FOREIGN, authorization: 'Hawk id="x"' },
      { origin: `${this.own}.other.example.net` },
      { origin: this.own.replace("http:", "https:") },
      { origin: this.own.replace("127.0.0.1", "localhost") },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" }
    ]) {
      assert.deepStrictEqual(
        await this.everyTransport({ cookie, ...headers }),
        OriginCheckTest.REFUSED,
        JSON.stringify(headers)
      );
    }
    assert.deepStrictEqual(state, { changes: 0, uploads: 0, sockets: 0 });
    // Reading stays possible, without any CORS header for an origin that is not allowed
    for (const origin of [FOREIGN, FORMS]) {
      const read = await this.send("GET", "/fix/read", { cookie, origin });
      assert.strictEqual(read.status, 200);
      assert.strictEqual(read.headers.get("access-control-allow-origin"), null);
    }
    assert.strictEqual(
      (await this.send("GET", "/fix/read", { cookie, origin: UI })).headers.get("access-control-allow-origin"),
      UI
    );
  }

  @test
  async noOriginIsNotABrowser() {
    const cookie = await this.login();
    assert.deepStrictEqual(await this.everyTransport({ cookie }), OriginCheckTest.accepted("alice"));
    // A browser that sends no Origin says where the request comes from
    for (const site of ["same-origin", "none"]) {
      assert.deepStrictEqual(
        await this.everyTransport({ cookie, "sec-fetch-site": site }),
        OriginCheckTest.accepted("alice")
      );
    }
  }

  /**
   * POST with a chosen Host header, which fetch does not allow
   * @param host - Host header
   * @param origin - Origin header
   * @returns the status
   */
  postWithHost(host: string, origin: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: this.port, path: "/fix/change", method: "POST", headers: { host, origin } },
        res => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on("error", reject);
      req.end();
    });
  }

  @test
  async hostHeader() {
    // The origin of the API is the Host the browser used, an IPv6 literal included
    for (const host of [`[::1]:${this.port}`, `localhost:${this.port}`]) {
      assert.strictEqual(await this.postWithHost(host, `http://${host}`), 200, host);
      assert.strictEqual(await this.postWithHost(host, this.own), 403, host);
    }
    // A Host that names nothing is the default one
    assert.strictEqual(await this.postWithHost(`:${this.port}`, `http://localhost:${this.port}`), 200);
  }

  @test
  async anonymousRequestThatOpensASession() {
    // Refused before the session exists: no cookie is set for the page of another site
    for (const type of ["text/plain", "application/json"]) {
      const res = await this.send("POST", "/fix/login", { origin: FOREIGN, "content-type": type }, "{}");
      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.headers.get("set-cookie"), null);
    }
    assert.deepStrictEqual(await this.everyTransport({ origin: FOREIGN }), OriginCheckTest.REFUSED);
    assert.deepStrictEqual(await this.everyTransport({ origin: this.own }), OriginCheckTest.accepted("anonymous"));
    assert.deepStrictEqual(await this.everyTransport({}), OriginCheckTest.accepted("anonymous"));
  }

  @test
  async refusedRequestChangesNoCookie() {
    // A form another site posts arrives without the Lax cookie, but a cookie in the answer would replace it
    const form = { origin: FOREIGN, "content-type": "application/x-www-form-urlencoded" };
    const cookies = async (path: string, headers: Record<string, string>) => {
      const res = await fetch(this.own + path, { method: "POST", headers, body: "a=b", redirect: "manual" });
      await res.text();
      return [res.status, res.headers.getSetCookie().map(c => c.split("=")[0])];
    };
    const filter = {
      answer: async (): Promise<boolean> => true,
      checkRequest: async (ctx: any) => {
        ctx.cookie("filter", "seen");
        return filter.answer();
      }
    };
    useRouter().registerRequestFilter(filter);
    const own = { ...form, origin: this.own };
    try {
      for (const headers of [form, { ...form, cookie: await this.login() }]) {
        assert.deepStrictEqual(await cookies("/signed", headers), [403, []]);
        assert.deepStrictEqual(await cookies("/operations/Fix.Login", headers), [403, []]);
        // Answered without asking the filters
        assert.deepStrictEqual(await cookies("/unknown", headers), [404, []]);
        assert.deepStrictEqual(await cookies("/moved", headers), [302, []]);
      }
      assert.deepStrictEqual((await cookies("/signed", own))[0], 200);
      assert.ok((await cookies("/signed", own))[1].includes("filter"));
      // Refused by a filter
      filter.answer = async () => false;
      assert.deepStrictEqual(await cookies("/signed", own), [403, []]);
      // A filter that sends the user somewhere else may need a cookie, but not for another site
      filter.answer = async () => {
        throw new WebdaError.Redirect("Need Auth", "https://login.example.com");
      };
      const [status, set] = await cookies("/signed", own);
      assert.strictEqual(status, 302);
      assert.ok(set.includes("filter"));
      assert.deepStrictEqual(await cookies("/signed", form), [302, []]);
    } finally {
      const filters: any[] = (useRouter() as any)._requestFilters;
      filters.splice(filters.indexOf(filter), 1);
    }
  }

  @test
  async bearerToken() {
    const authorization = `Bearer ${await this.bearer()}`;
    // The token was added by the sender: the origin does not matter
    assert.deepStrictEqual(
      await this.everyTransport({ authorization, origin: FOREIGN }),
      OriginCheckTest.accepted("alice")
    );
    // With a cookie beside it, the request is checked
    const cookie = await this.login();
    assert.deepStrictEqual(
      await this.everyTransport({ authorization, cookie, origin: FOREIGN }),
      OriginCheckTest.REFUSED
    );
    assert.deepStrictEqual(
      await this.everyTransport({ authorization, cookie, origin: UI }),
      OriginCheckTest.accepted("alice")
    );
    assert.deepStrictEqual(await this.everyTransport({ authorization, cookie }), OriginCheckTest.accepted("alice"));
  }

  @test
  async clientCertificate() {
    registerCertificateResolver({
      resolveCertificate: async () => ({ userId: "carol", identId: "carol:certificate" })
    });
    try {
      const certificate = { "x-forwarded-tls-client-cert": forwarded(certs.client.pem) };
      const who = await this.send("POST", "/fix/change", { ...certificate, origin: this.own });
      assert.deepStrictEqual(JSON.parse(who.text), { user: "carol", provider: "certificate" });
      state.changes = 0;
      assert.deepStrictEqual(await this.everyTransport({ ...certificate, origin: FOREIGN }), OriginCheckTest.REFUSED);
      assert.deepStrictEqual(
        await this.everyTransport({ ...certificate, "sec-fetch-site": "cross-site" }),
        OriginCheckTest.REFUSED
      );
      // A Bearer token does not make the certificate less ambient
      assert.deepStrictEqual(
        await this.everyTransport({ ...certificate, authorization: `Bearer ${await this.bearer()}`, origin: FOREIGN }),
        OriginCheckTest.REFUSED
      );
      assert.deepStrictEqual(state, { changes: 0, uploads: 0, sockets: 0 });
      for (const headers of [{}, { origin: this.own }, { origin: UI }, { origin: FORMS }]) {
        assert.deepStrictEqual(
          await this.everyTransport({ ...certificate, ...headers }),
          OriginCheckTest.accepted("carol")
        );
      }
    } finally {
      registerCertificateResolver(undefined);
    }
  }

  @test
  async signedRequest() {
    // A request filter that verified a signature reports it
    const filter = {
      checkRequest: async (ctx: any) => {
        if (ctx.getHttpContext().getUniqueHeader("x-signature") === "valid") {
          ctx.setExtension("explicitCredentials", true);
        }
        return true;
      }
    };
    useRouter().registerRequestFilter(filter);
    try {
      const signed = { "x-signature": "valid", origin: FOREIGN };
      assert.strictEqual((await this.send("POST", "/signed", signed)).status, 200);
      assert.strictEqual((await this.send("POST", "/signed", { ...signed, "x-signature": "bad" })).status, 403);
      // Checked as soon as a cookie comes with it
      assert.strictEqual((await this.send("POST", "/signed", { ...signed, cookie: await this.login() })).status, 403);
      // Preflights are answered by the CORS filters
      assert.strictEqual((await this.send("OPTIONS", "/signed", { origin: FOREIGN })).status, 404);
      assert.strictEqual((await this.send("OPTIONS", "/signed", { origin: UI })).status, 204);
    } finally {
      const filters: any[] = (useRouter() as any)._requestFilters;
      filters.splice(filters.indexOf(filter), 1);
    }
    // A filter that refuses is final
    const refuse = { checkRequest: async () => false };
    useRouter().registerRequestFilter(refuse);
    try {
      assert.strictEqual((await this.send("POST", "/signed", { origin: this.own })).status, 403);
    } finally {
      const filters: any[] = (useRouter() as any)._requestFilters;
      filters.splice(filters.indexOf(refuse), 1);
    }
  }
}
