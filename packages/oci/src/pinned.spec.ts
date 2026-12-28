import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { createServer, type Server } from "node:http";
import { globalAgent } from "node:https";
import { connect, getDefaultAutoSelectFamily, setDefaultAutoSelectFamily } from "node:net";
import { Readable } from "node:stream";
import { getProxy, pinnedFetch } from "./pinned.js";
import { RegistryClient, RegistryError } from "./registry.js";

const PORT = 22023;

@suite
class PinnedFetchTest {
  server: Server;
  hits: string[] = [];

  async beforeEach() {
    this.hits = [];
    this.server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
      }
      this.hits.push(`${req.method} ${req.headers.host}${req.url} ${body}`.trim());
      if (req.url === "/silent") {
        return;
      }
      res.setHeader("x-list", ["a", "b"]);
      res.writeHead(Number(/^\/(\d{3})$/.exec(`${req.url}`)?.[1] ?? 200), { location: "/elsewhere" });
      res.end("content");
    });
    await new Promise<void>(ok => this.server.listen(PORT, "127.0.0.1", ok));
  }

  async afterEach() {
    this.server.closeAllConnections();
    await new Promise(ok => this.server.close(ok));
  }

  /**
   * Send a request to the server under a name that does not resolve
   * @param path - the path
   * @param method - the method
   * @param body - the content
   * @returns the response
   */
  send(path: string, method: string = "GET", body?: string | Buffer | Readable): Promise<Response> {
    return pinnedFetch(new URL(`http://blobs.invalid:${PORT}${path}`), { method, headers: {}, body }, ["127.0.0.1"]);
  }

  @test
  async connectsToTheGivenAddress() {
    const response = await this.send("/blob");
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers.get("x-list"), "a, b");
    assert.strictEqual(await response.text(), "content");
    const family = getDefaultAutoSelectFamily();
    setDefaultAutoSelectFamily(false);
    try {
      assert.strictEqual(await (await this.send("/blob")).text(), "content");
    } finally {
      setDefaultAutoSelectFamily(family);
    }
    // A redirection is an answer
    assert.strictEqual((await this.send("/307")).status, 307);
    assert.deepStrictEqual(this.hits, [
      `GET blobs.invalid:${PORT}/blob`,
      `GET blobs.invalid:${PORT}/blob`,
      `GET blobs.invalid:${PORT}/307`
    ]);
    // The certificate is checked for https: this server has none
    await assert.rejects(() =>
      pinnedFetch(new URL(`https://blobs.invalid:${PORT}/`), { method: "GET", headers: {} }, ["127.0.0.1"])
    );
  }

  @test
  async bodies() {
    assert.strictEqual(await (await this.send("/blob", "HEAD")).text(), "");
    for (const status of [204, 205, 304]) {
      const response = await this.send(`/${status}`);
      assert.strictEqual(response.status, status);
      assert.strictEqual(response.body, null);
    }
    this.hits.length = 0;
    await this.send("/up", "PUT", Buffer.from("buffer"));
    await this.send("/up", "PUT", Readable.from(["str", "eam"]));
    assert.deepStrictEqual(this.hits, [`PUT blobs.invalid:${PORT}/up buffer`, `PUT blobs.invalid:${PORT}/up stream`]);
    const failing = new Readable({
      read() {
        this.destroy(new Error("disk failure"));
      }
    });
    await assert.rejects(() => this.send("/up", "PUT", failing), /disk failure/);
  }

  @test
  async badAnswers() {
    await assert.rejects(() => this.send("/999"), RangeError);
    await assert.rejects(
      () =>
        pinnedFetch(new URL(`http://blobs.invalid:${PORT}/silent`), { method: "GET", headers: {} }, ["127.0.0.1"], 200),
      /No answer from blobs\.invalid:22023 within 200 ms/
    );
  }

  @test
  proxyOfTheProcess() {
    const env = {
      HTTPS_PROXY: "http://proxy:3128",
      http_proxy: "http://plain:3128",
      NO_PROXY: "exact.example, .suffix.example *.star.example,port.example:8443,B\u00fccher.example,dotted.example.,"
    };
    const proxy = (url: string, variables: any = env) => getProxy(new URL(url), variables);
    // Node was not told to use the variables of the environment
    assert.strictEqual(getProxy(new URL("https://a.example")), undefined);
    assert.strictEqual(proxy("https://a.example"), "http://proxy:3128");
    assert.strictEqual(proxy("http://a.example"), "http://plain:3128");
    assert.strictEqual(proxy("http://a.example", { HTTPS_PROXY: "http://proxy:3128" }), undefined);
    for (const direct of [
      "https://exact.example",
      "https://Exact.example.",
      "https://a.suffix.example.",
      "https://b\u00fccher.example",
      "https://xn--bcher-kva.example.",
      "https://dotted.example",
      "http://EXACT.example",
      "https://a.suffix.example",
      "https://a.star.example",
      "https://port.example:8443"
    ]) {
      assert.strictEqual(proxy(direct), undefined, direct);
    }
    for (const proxied of ["https://not-exact.example", "https://suffix.example", "https://port.example"]) {
      assert.strictEqual(proxy(proxied), "http://proxy:3128", proxied);
    }
    assert.strictEqual(proxy("https://a.example", { ...env, no_proxy: "*" }), undefined);
    assert.strictEqual(proxy("http://port.example", { ...env, NO_PROXY: "port.example:80" }), undefined);
    assert.strictEqual(proxy("https://port.example", { ...env, NO_PROXY: "port.example:443" }), undefined);
  }

  /**
   * Behind a proxy the names a registry gives are resolved by the proxy: they are only checked by name here
   */
  @test
  async registryClientGoesThroughTheProxy() {
    const seen: string[] = [];
    const agents: (string | undefined)[] = [];
    const proxy = createServer((req, res) => {
      // A plain http request comes with an absolute URL
      seen.push(`${req.method} ${req.url}`);
      agents.push(req.headers["user-agent"]);
      res.end(JSON.stringify({ token: "t" }));
    });
    proxy.on("connect", (req, socket) => {
      seen.push(`CONNECT ${req.url}`);
      const upstream = connect(PORT, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.pipe(socket).pipe(upstream);
      });
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
    });
    const registry = createServer((req, res) => {
      if (req.headers.authorization === "Bearer t") {
        res.writeHead(307, { location: `${req.url}`.includes("direct") ? LOCAL : "http://cdn.invalid/blob?sig=1" });
      } else {
        res.writeHead(401, { "www-authenticate": 'Bearer realm="http://auth.invalid/token"' });
      }
      res.end();
    });
    let LOCAL = "";
    await new Promise<void>(ok => proxy.listen(22025, "127.0.0.1", ok));
    await new Promise<void>(ok => registry.listen(22026, "127.0.0.1", ok));
    const { proxyEnv } = globalAgent.options as any;
    (globalAgent.options as any).proxyEnv = {
      http_proxy: "http://127.0.0.1:22025",
      https_proxy: "http://127.0.0.1:22025",
      no_proxy: "internal.corp"
    };
    try {
      const lookup = async () => assert.fail("a proxied name is not resolved here");
      const client = new RegistryClient("127.0.0.1:22026", { lookup });
      const blob: any = await (await client.getBlob("a", "sha256:1")).json();
      assert.deepStrictEqual(blob, { token: "t" });
      assert.deepStrictEqual(seen, [
        "GET http://auth.invalid/token?scope=repository%3Aa%3Apull",
        "GET http://cdn.invalid/blob?sig=1"
      ]);
      assert.deepStrictEqual(agents, ["webda", "webda"]);
      // `localhost` is never sent to the proxy, the name is checked before, however it is written
      const resolved: string[] = [];
      const strict = new RegistryClient("127.0.0.1:22026", {
        lookup: async host => {
          resolved.push(host);
          return ["127.0.0.1"];
        }
      });
      for (const host of [
        "localhost",
        "localhost.",
        "LocalHost..",
        "a.localhost.",
        "internal.corp",
        "Internal.Corp."
      ]) {
        LOCAL = `http://${host}:${PORT}/blob`;
        await assert.rejects(() => strict.getBlob("direct", "sha256:1"), /resolves to an address that is not allowed/);
      }
      assert.deepStrictEqual(resolved, [
        "localhost",
        "localhost",
        "localhost",
        "a.localhost",
        "internal.corp",
        "internal.corp"
      ]);
      const other = new RegistryClient("127.0.0.1:22026", { lookup, allowedHosts: ["*.example.com"] });
      await assert.rejects(() => other.getBlob("a", "sha256:1"), /Host 'auth\.invalid' is not allowed/);
      assert.strictEqual(seen.length, 3);
      // https goes through a tunnel, to the name
      await assert.rejects(() =>
        pinnedFetch(
          new URL("https://cdn.invalid/blob"),
          { method: "GET", headers: {} },
          { proxy: "http://127.0.0.1:22025" }
        )
      );
      assert.strictEqual(seen[3], "CONNECT cdn.invalid:443");
    } finally {
      (globalAgent.options as any).proxyEnv = proxyEnv;
      for (const server of [proxy, registry]) {
        server.closeAllConnections();
        await new Promise(ok => server.close(ok));
      }
    }
  }

  /**
   * The registry client connects to the address it checked: the name is not resolved a second time
   */
  @test
  async registryClientUsesTheCheckedAddress() {
    const registry = createServer((_req, res) => {
      res.writeHead(307, { location: `http://blobs.invalid:${PORT}/blob` });
      res.end();
    });
    await new Promise<void>(ok => registry.listen(22024, "127.0.0.1", ok));
    try {
      const resolved: string[] = [];
      const lookup = async (host: string) => {
        resolved.push(host);
        return ["127.0.0.1"];
      };
      const client = new RegistryClient("127.0.0.1:22024", { lookup, allowedNetworks: ["127.0.0.1"] });
      assert.strictEqual(await (await client.getBlob("a", "sha256:1")).text(), "content");
      assert.deepStrictEqual(resolved, ["blobs.invalid"]);
      assert.deepStrictEqual(this.hits, [`GET blobs.invalid:${PORT}/blob`]);
      const strict = new RegistryClient("127.0.0.1:22024", { lookup });
      await assert.rejects(
        () => strict.getBlob("a", "sha256:1"),
        (err: any) => err instanceof RegistryError && /resolves to an address that is not allowed/.test(err.message)
      );
      assert.strictEqual(this.hits.length, 1);
    } finally {
      registry.closeAllConnections();
      await new Promise(ok => registry.close(ok));
    }
  }
}
