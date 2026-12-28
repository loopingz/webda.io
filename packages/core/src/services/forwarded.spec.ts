import { describe, it } from "vitest";
import * as assert from "assert";
import * as WebdaError from "../errors/errors.js";
import { createHttpContext, requestConnection, resolveClientAddress, resolveRequestOrigin } from "./forwarded.js";

/** Trusts the 10.0.0.0/8 addresses */
const trusted = (ip: string | undefined) => ip?.startsWith("10.") ?? false;

/**
 * A request as Node.js gives it
 * @param headers - its headers
 * @param socket - its socket
 * @returns the request
 */
function request(headers: any, socket?: any): any {
  return { headers, method: "POST", url: "/path?q=1", socket };
}

describe("forwarded headers", () => {
  it("resolves the origin of a request from its connection", () => {
    const connection = { peer: "203.0.113.7", scheme: "http" as const, host: "api.example.com:8080", port: 8080 };
    assert.deepStrictEqual(resolveRequestOrigin(connection, {}, trusted), {
      host: "api.example.com",
      scheme: "http",
      port: 8080,
      clientIp: "203.0.113.7"
    });
    // A host without port, an IPv6 host, no host
    const host = (value?: string) => resolveRequestOrigin({ ...connection, host: value }, {}, trusted).host;
    assert.strictEqual(host("api.example.com"), "api.example.com");
    assert.strictEqual(host("[::1]:8080"), "[::1]");
    assert.strictEqual(host("[::1"), "[::1");
    assert.strictEqual(host(undefined), "localhost");
  });

  it("refuses the headers of a proxy from a peer that is not one", () => {
    const connection = { peer: "203.0.113.7", scheme: "http" as const, host: "api.example.com" };
    for (const name of ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port"]) {
      assert.throws(() => resolveRequestOrigin(connection, { [name]: "https" }, trusted), WebdaError.BadRequest, name);
    }
    assert.throws(() =>
      resolveRequestOrigin({ ...connection, peer: undefined }, { "x-forwarded-for": "1.1.1.1" }, trusted)
    );
  });

  it("reads the headers of a trusted proxy", () => {
    const connection = { peer: "10.0.0.1", scheme: "http" as const, host: "internal:8080", port: 8080 };
    assert.deepStrictEqual(
      resolveRequestOrigin(
        connection,
        {
          "x-forwarded-for": "198.51.100.4, 10.0.0.2",
          "x-forwarded-host": ["public.example.com, other.example.com"],
          "x-forwarded-proto": "HTTPS, http",
          "x-forwarded-port": "8443"
        },
        trusted
      ),
      { host: "public.example.com", scheme: "https", port: 8443, clientIp: "198.51.100.4" }
    );
    // Without the port, the one of the scheme
    assert.strictEqual(resolveRequestOrigin(connection, { "x-forwarded-proto": "https" }, trusted).port, 443);
    assert.strictEqual(resolveRequestOrigin(connection, { "x-forwarded-proto": "http" }, trusted).port, 80);
    // A scheme that is neither http nor https is not one: the connection tells
    const odd = resolveRequestOrigin(connection, { "x-forwarded-proto": "gopher" }, trusted);
    assert.deepStrictEqual([odd.scheme, odd.port], ["http", 80]);
    assert.strictEqual(resolveRequestOrigin(connection, { "x-forwarded-host": " " }, trusted).host, "internal");
    assert.ok(Number.isNaN(resolveRequestOrigin(connection, { "x-forwarded-port": "" }, trusted).port));
  });

  it("resolves the client address", () => {
    assert.strictEqual(resolveClientAddress("::ffff:203.0.113.7", undefined, trusted), "203.0.113.7");
    assert.strictEqual(resolveClientAddress("203.0.113.7", "1.2.3.4", trusted), "203.0.113.7");
    assert.strictEqual(resolveClientAddress("10.0.0.1", ["1.2.3.4, 10.0.0.2", "10.0.0.3"], trusted), "1.2.3.4");
    // Every hop is a proxy: the first one; nothing usable: the peer
    assert.strictEqual(resolveClientAddress("10.0.0.1", "10.0.0.2, 10.0.0.3", trusted), "10.0.0.2");
    assert.strictEqual(resolveClientAddress("10.0.0.1", " , ", trusted), "10.0.0.1");
  });

  it("reads the connection of a request", () => {
    assert.deepStrictEqual(requestConnection({} as any), {
      peer: undefined,
      scheme: "http",
      host: undefined,
      port: undefined
    });
    assert.deepStrictEqual(requestConnection(request({ host: "a.example.com" })), {
      peer: undefined,
      scheme: "http",
      host: "a.example.com",
      port: undefined
    });
    assert.deepStrictEqual(
      requestConnection(
        request(
          { ":authority": "b.example.com:443" },
          { remoteAddress: "203.0.113.7", encrypted: true, address: () => ({ port: 443 }) }
        )
      ),
      { peer: "203.0.113.7", scheme: "https", host: "b.example.com:443", port: 443 }
    );
  });

  it("builds the context of a request", () => {
    const socket = { remoteAddress: "10.0.0.1", address: () => ({ port: 8080 }) };
    const headers = { ":path": "/path", host: "internal:8080", "x-forwarded-host": "public.example.com" };
    // Without server, no proxy is trusted
    assert.throws(() => createHttpContext(request(headers, socket)), WebdaError.BadRequest);
    assert.throws(() => createHttpContext(request(headers, socket), {}), WebdaError.BadRequest);
    const certificate: any = { subject: "CN=client" };
    const context = createHttpContext(request(headers, socket), {
      isProxyTrusted: trusted,
      extractClientCertificate: () => certificate
    });
    assert.strictEqual(context.getHostName(), "public.example.com");
    assert.strictEqual(context.getMethod(), "POST");
    assert.strictEqual(context.getClientIp(), "10.0.0.1");
    assert.strictEqual(context.getClientCertificate(), certificate);
    assert.strictEqual(context.getHeaders()[":path"], undefined);
    assert.strictEqual(context.getHeaders().host, "internal:8080");
    const plain = createHttpContext(request({ host: "a.example.com" }, { remoteAddress: "203.0.113.7" }));
    assert.strictEqual(plain.getClientIp(), "203.0.113.7");
    assert.strictEqual(plain.getProtocol(), "http:");
  });
});
