import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { createServer, type Server } from "node:http";
import { getDefaultAutoSelectFamily, setDefaultAutoSelectFamily } from "node:net";
import { Readable } from "node:stream";
import { pinnedFetch } from "./pinned.js";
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
