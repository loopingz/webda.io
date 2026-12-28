import { suite, test } from "@webda/test";
import * as assert from "assert";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { getDefaultAutoSelectFamily, setDefaultAutoSelectFamily } from "node:net";
import {
  checkOutboundPolicy,
  checkOutboundUrl,
  isOutboundAddressAllowed,
  normalizeOutboundHost,
  normalizeOutboundUrl,
  OutboundError,
  type OutboundLookup,
  type OutboundPolicy,
  outboundRequest
} from "./outbound.js";

const PORT = 21900;
const LOCAL: OutboundPolicy = { protocols: ["http:"], allowedNetworks: ["127.0.0.0/8"] };

/**
 * Resolver answering fixed addresses, counting its calls
 *
 * @param addresses - the addresses every name resolves to
 * @returns the resolver and its call count
 */
function fixedLookup(...addresses: string[]): { lookup: OutboundLookup; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    lookup: (hostname, _options, callback) => {
      calls.push(hostname);
      callback(
        null,
        addresses.map(address => ({ address, family: address.includes(":") ? 6 : 4 }))
      );
    }
  };
}

@suite
class OutboundTest {
  server?: Server;
  hits: { method?: string; url?: string; headers: IncomingMessage["headers"]; body: string }[] = [];

  /**
   * Listen on the loopback port
   *
   * @param handler - answers the requests
   */
  async listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<void> {
    this.hits = [];
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", chunk => (body += chunk));
      req.on("end", () => {
        this.hits.push({ method: req.method, url: req.url, headers: req.headers, body });
        handler(req, res);
      });
    });
    await new Promise<void>(resolve => this.server!.listen(PORT, "127.0.0.1", resolve));
  }

  async afterEach() {
    if (this.server) {
      this.server.closeAllConnections();
      await new Promise(resolve => this.server!.close(resolve));
      this.server = undefined;
    }
  }

  /**
   * Assert a call is refused with a code
   *
   * @param code - the expected code
   * @param action - the call
   * @returns the error
   */
  async refused(code: string, action: () => unknown): Promise<OutboundError> {
    let error: any;
    await assert.rejects(
      async () => action(),
      (err: any) => {
        error = err;
        return err instanceof OutboundError && err.name === "OutboundError" && err.code === code;
      }
    );
    return error;
  }

  @test
  addresses() {
    for (const address of [
      "0.0.0.0",
      "10.1.2.3",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "::127.0.0.1",
      "::a9fe:a9fe",
      "::ffff:0:127.0.0.1",
      "::ffff:0:a9fe:a9fe",
      "192.88.99.1",
      "100::1",
      "3fff::1",
      "5f00::1",
      "64:ff9b::7f00:1",
      "2002:7f00:1::",
      "fd00::1",
      "fe80::1",
      "ff02::1",
      "not-an-address"
    ]) {
      assert.strictEqual(isOutboundAddressAllowed(address), false, address);
    }
    for (const address of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "::ffff:8.8.8.8", "2606:4700:4700::1111"]) {
      assert.strictEqual(isOutboundAddressAllowed(address), true, address);
    }
    assert.strictEqual(isOutboundAddressAllowed("10.1.2.3", ["fd00::/8", "10.0.0.0/8"]), true);
    assert.strictEqual(isOutboundAddressAllowed("10.1.2.3", ["10.1.2.3"]), true);
    assert.strictEqual(isOutboundAddressAllowed("fd00::1", ["10.0.0.0/8", "fd00::1"]), true);
    assert.strictEqual(isOutboundAddressAllowed("192.168.1.1", ["10.0.0.0/8"]), false);
    for (const network of [
      "example.com/8",
      "10.0.0.0/33",
      "10.0.0.0/x",
      "fd00::/129",
      "10.0.0.0/-1",
      "127.0.0.0/",
      "10.0.0.0/8/9",
      "10.0.0.0/ 8",
      "10.0.0.0/1e1",
      "10.0.0.0/+8",
      "",
      "/8"
    ]) {
      // A network that cannot be read is an error of the policy, never a wider network
      for (const address of ["10.1.2.3", "8.8.8.8", "fd00::1", "not-an-address"]) {
        assert.throws(
          () => isOutboundAddressAllowed(address, ["8.8.8.8", network]),
          (err: any) => err.code === "POLICY_INVALID" && /Invalid network/.test(err.message),
          network
        );
      }
      // Found before any address is looked at
      assert.throws(() => checkOutboundPolicy({ allowedNetworks: [network] }), /Invalid network/, network);
      assert.throws(
        () => checkOutboundUrl("https://example.com/", { allowedNetworks: ["10.0.0.0/8", network] }),
        (err: any) => err.code === "POLICY_INVALID",
        network
      );
    }
    checkOutboundPolicy({});
    checkOutboundPolicy({ allowedNetworks: ["10.0.0.0/8", "fd00::/8", "10.1.2.3", "0.0.0.0/0"] });
    checkOutboundPolicy({ protocols: ["http:"], allowedHosts: ["*.example.com"], allowedNetworks: [] });
    for (const name of ["protocols", "allowedHosts", "allowedNetworks"]) {
      for (const list of ["10.0.0.0/8", [8], null, new Set(["10.0.0.0/8"]), {}]) {
        assert.throws(
          () => checkOutboundPolicy({ [name]: <any>list }),
          (err: any) => err.code === "POLICY_INVALID" && err.message.includes(name),
          name
        );
      }
    }
  }

  /**
   * One spelling of a host for every decision and for the connection
   */
  @test
  async normalizedHost() {
    for (const [url, expected] of [
      ["https://Example.COM./a?b=c", "https://example.com/a?b=c"],
      ["https://example.com..:8443/", "https://example.com:8443/"],
      ["https://b\u00fccher.example./", "https://xn--bcher-kva.example/"],
      ["https://user:pass@example.com./", "https://user:pass@example.com/"],
      ["https://127.0.0.1./", "https://127.0.0.1/"],
      ["https://[::1]/", "https://[::1]/"]
    ]) {
      assert.strictEqual(normalizeOutboundUrl(url).href, expected);
    }
    const given = new URL("https://example.com./");
    normalizeOutboundUrl(given);
    assert.strictEqual(given.hostname, "example.com.", "the given URL is not changed");
    assert.strictEqual(normalizeOutboundHost("[::1]"), "::1");
    assert.strictEqual(normalizeOutboundHost("LOCALHOST."), "localhost");
    assert.strictEqual(normalizeOutboundHost("localhost..."), "localhost");
    // Linear: a backtracking expression needs minutes for this one
    const dots = `${".".repeat(500000)}x`;
    assert.strictEqual(normalizeOutboundHost(dots).length, dots.length);
    assert.strictEqual(normalizeOutboundHost("Not A Host"), "not a host");
    // The list and the URL can each be written in any form
    for (const url of ["https://sink.b\u00fccher.example./", "https://SINK.xn--bcher-kva.example/"]) {
      for (const entry of ["sink.b\u00fccher.example", "Sink.xn--bcher-kva.example.", "*.B\u00dcCHER.example."]) {
        assert.strictEqual(
          checkOutboundUrl(url, { allowedHosts: [entry] }).hostname,
          "sink.xn--bcher-kva.example",
          `${url} ${entry}`
        );
      }
    }
    await this.refused("HOST_REFUSED", () =>
      checkOutboundUrl("https://b\u00fccher.example./", { allowedHosts: ["*.b\u00fccher.example"] })
    );
    checkOutboundUrl("https://[2606:4700::1]/", { allowedHosts: ["[2606:4700::1]"] });
    // The resolver gets the host that was checked
    const resolver = fixedLookup("10.0.0.1");
    await this.refused("ADDRESS_REFUSED", () =>
      outboundRequest("https://Sink.TEST./", {}, { protocols: ["https:"] }, resolver.lookup)
    );
    assert.deepStrictEqual(resolver.calls, ["sink.test"]);
  }

  @test
  async urls() {
    assert.strictEqual(checkOutboundUrl("https://example.com/hook").hostname, "example.com");
    assert.strictEqual(checkOutboundUrl(new URL("https://8.8.8.8/hook")).hostname, "8.8.8.8");
    await this.refused("INVALID_URL", () => checkOutboundUrl("not a url"));
    await this.refused("PROTOCOL_REFUSED", () => checkOutboundUrl("http://example.com/"));
    await this.refused("PROTOCOL_REFUSED", () => checkOutboundUrl("file:///etc/hosts", { protocols: ["file:"] }));
    await this.refused("PROTOCOL_REFUSED", () => checkOutboundUrl("ftp://example.com/"));
    assert.ok(checkOutboundUrl("http://example.com/", { protocols: ["http:", "https:"] }));
    await this.refused("CREDENTIALS_REFUSED", () => checkOutboundUrl("https://user@example.com/"));
    await this.refused("CREDENTIALS_REFUSED", () => checkOutboundUrl("https://:secret@example.com/"));
    for (const url of [
      "https://127.0.0.1/",
      "https://2130706433/",
      "https://0x7f.1/",
      "https://[::1]/",
      "https://[::ffff:127.0.0.1]/",
      "https://[::127.0.0.1]/",
      "https://[::ffff:0:127.0.0.1]/",
      "https://169.254.169.254/latest"
    ]) {
      await this.refused("ADDRESS_REFUSED", () => checkOutboundUrl(url));
    }
    assert.ok(checkOutboundUrl("https://[fd00::1]/", { allowedNetworks: ["fd00::/8"] }));
    const hosts = { allowedHosts: ["Hooks.Example.com", "*.partner.test", "8.8.8.8"] };
    assert.ok(checkOutboundUrl("https://hooks.example.com/", hosts));
    assert.ok(checkOutboundUrl("https://a.b.partner.test/", hosts));
    assert.ok(checkOutboundUrl("https://8.8.8.8/", hosts));
    await this.refused("HOST_REFUSED", () => checkOutboundUrl("https://partner.test/", hosts));
    await this.refused("HOST_REFUSED", () => checkOutboundUrl("https://example.com/", hosts));
    await this.refused("HOST_REFUSED", () => checkOutboundUrl("https://evilpartner.test/", hosts));
    await this.refused("ADDRESS_REFUSED", () => checkOutboundUrl("https://10.0.0.1/", { allowedHosts: ["10.0.0.1"] }));
  }

  @test
  async sendsOnlyWhatIsGiven() {
    await this.listen((_req, res) => {
      res.setHeader("set-cookie", ["a=1", "b=2"]);
      res.setHeader("x-answer", "yes");
      res.end("received");
    });
    const res = await outboundRequest(
      `http://127.0.0.1:${PORT}/hook?x=1`,
      {
        method: "POST",
        headers: {
          "X-Custom": "1",
          Host: "internal.example",
          "Content-Length": "999",
          "Transfer-Encoding": "chunked",
          skipped: undefined
        },
        body: "payload"
      },
      LOCAL
    );
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.toString(), "received");
    assert.strictEqual(res.headers["x-answer"], "yes");
    assert.strictEqual(res.headers["set-cookie"], "a=1, b=2");
    const [hit] = this.hits;
    assert.strictEqual(hit.method, "POST");
    assert.strictEqual(hit.url, "/hook?x=1");
    assert.strictEqual(hit.body, "payload");
    assert.strictEqual(hit.headers["x-custom"], "1");
    assert.strictEqual(hit.headers.host, `127.0.0.1:${PORT}`);
    assert.strictEqual(hit.headers["content-length"], "7");
    assert.strictEqual(hit.headers["transfer-encoding"], undefined);
    assert.strictEqual(hit.headers.cookie, undefined);
    assert.strictEqual(hit.headers.authorization, undefined);

    const get = await outboundRequest(`http://127.0.0.1:${PORT}/`, undefined, LOCAL);
    assert.strictEqual(get.status, 200);
    assert.strictEqual(this.hits[1].method, "GET");
    assert.strictEqual(this.hits[1].headers["content-length"], undefined);
  }

  @test
  async defaultPolicyRefusesLoopbackAndPlainHttp() {
    await this.listen((_req, res) => res.end("internal"));
    await this.refused("PROTOCOL_REFUSED", () => outboundRequest(`http://127.0.0.1:${PORT}/`));
    await this.refused("ADDRESS_REFUSED", () =>
      outboundRequest(`http://127.0.0.1:${PORT}/`, {}, { protocols: ["http:"] })
    );
    assert.strictEqual(this.hits.length, 0);
  }

  @test
  async connectsToTheCheckedAddress() {
    await this.listen((_req, res) => res.end("ok"));
    // A name resolving to a refused address never connects
    for (const addresses of [["127.0.0.1"], ["8.8.8.8", "127.0.0.1"], ["169.254.169.254"], ["::1"], []]) {
      const resolver = fixedLookup(...addresses);
      const error = await this.refused("ADDRESS_REFUSED", () =>
        outboundRequest(`http://sink.test:${PORT}/`, {}, { protocols: ["http:"] }, resolver.lookup)
      );
      assert.deepStrictEqual(resolver.calls, ["sink.test"]);
      // What the name resolves to is for the logs, not for who chose the name
      const refused = addresses.find(address => address !== "8.8.8.8");
      assert.strictEqual(error.address, refused);
      assert.ok(!refused || !error.message.includes(refused), error.message);
      assert.ok(!refused || !JSON.stringify(error).includes(refused), "the address is not serialized");
    }
    assert.strictEqual(this.hits.length, 0);
    // The name is resolved once: the connection uses the address that was checked
    const resolver = fixedLookup("127.0.0.1");
    const res = await outboundRequest(`http://sink.test:${PORT}/pinned`, {}, LOCAL, resolver.lookup);
    assert.strictEqual(res.body.toString(), "ok");
    assert.deepStrictEqual(resolver.calls, ["sink.test"]);
    assert.strictEqual(this.hits[0].headers.host, `sink.test:${PORT}`);
    // Same with a single-address lookup
    const autoSelect = getDefaultAutoSelectFamily();
    setDefaultAutoSelectFamily(false);
    try {
      const single = fixedLookup("127.0.0.1");
      await outboundRequest(`http://sink.test:${PORT}/single`, {}, LOCAL, single.lookup);
      assert.deepStrictEqual(single.calls, ["sink.test"]);
      await this.refused("ADDRESS_REFUSED", () =>
        outboundRequest(`http://sink.test:${PORT}/`, {}, { protocols: ["http:"] }, fixedLookup("10.0.0.1").lookup)
      );
    } finally {
      setDefaultAutoSelectFamily(autoSelect);
    }
    assert.strictEqual(this.hits.length, 2);
    // Resolution failures and invalid networks are errors of the request
    await assert.rejects(
      outboundRequest(`http://sink.test:${PORT}/`, {}, LOCAL, (_h, _o, callback) =>
        callback(new Error("ENOTFOUND"), [])
      ),
      /ENOTFOUND/
    );
    await assert.rejects(
      outboundRequest(`http://sink.test:${PORT}/`, {}, { ...LOCAL, allowedNetworks: ["bad/1"] }, resolver.lookup),
      /Invalid network/
    );
    assert.deepStrictEqual(resolver.calls, ["sink.test"], "refused before resolving");
  }

  @test
  async realResolver() {
    await this.listen((_req, res) => res.end("ok"));
    await this.refused("ADDRESS_REFUSED", () =>
      outboundRequest(`http://localhost:${PORT}/`, {}, { protocols: ["http:"] })
    );
    assert.strictEqual(this.hits.length, 0);
  }

  @test
  async redirectionIsNotFollowed() {
    await this.listen((req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { location: `http://127.0.0.1:${PORT}/internal` });
      }
      res.end();
    });
    const res = await outboundRequest(`http://127.0.0.1:${PORT}/start`, {}, LOCAL);
    assert.strictEqual(res.status, 302);
    assert.strictEqual(res.headers.location, `http://127.0.0.1:${PORT}/internal`);
    assert.deepStrictEqual(
      this.hits.map(h => h.url),
      ["/start"]
    );
  }

  @test
  async responseLimits() {
    await this.listen((req, res) => {
      if (req.url === "/never") {
        return;
      }
      if (req.url === "/broken") {
        res.writeHead(200, { "content-length": "1000" });
        res.write("partial");
        setImmediate(() => res.destroy());
        return;
      }
      res.end("x".repeat(5000));
    });
    await this.refused("RESPONSE_TOO_LARGE", () =>
      outboundRequest(`http://127.0.0.1:${PORT}/large`, {}, { ...LOCAL, maxResponseSize: 1000 })
    );
    const exact = await outboundRequest(`http://127.0.0.1:${PORT}/large`, {}, { ...LOCAL, maxResponseSize: 5000 });
    assert.strictEqual(exact.body.length, 5000);
    const discarded = await outboundRequest(
      `http://127.0.0.1:${PORT}/large`,
      { discardBody: true },
      { ...LOCAL, maxResponseSize: 10 }
    );
    assert.strictEqual(discarded.status, 200);
    assert.strictEqual(discarded.body.length, 0);
    await assert.rejects(outboundRequest(`http://127.0.0.1:${PORT}/broken`, {}, LOCAL));
    await this.refused("TIMEOUT", () =>
      outboundRequest(`http://127.0.0.1:${PORT}/never`, {}, { ...LOCAL, timeout: 50 })
    );
  }

  @test
  async https() {
    // Nothing listens there: the request is allowed by the policy and fails to connect
    await assert.rejects(
      outboundRequest(`https://127.0.0.1:${PORT + 1}/`, {}, { allowedNetworks: ["127.0.0.0/8"] }),
      (err: any) => !(err instanceof OutboundError)
    );
  }
}
