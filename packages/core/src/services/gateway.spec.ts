import { describe, it } from "vitest";
import * as assert from "assert";
import * as WebdaError from "../errors/errors.js";
import { createGatewayHttpContext, GatewayServerParameters } from "./gateway.js";
import { createSubnetChecker } from "./subnetchecker.js";

const connection = { peer: "203.0.113.7", scheme: "https" as const, host: "api.example.com", port: 443 };
const headers = {
  "X-Forwarded-For": "198.51.100.4",
  "X-Forwarded-Host": "www.example.com",
  "X-Forwarded-Port": "8080",
  "X-Forwarded-Proto": "http",
  "X-Custom": "kept"
};

describe("gateway of a serverless platform", () => {
  it("loads its parameters", () => {
    const load = (params: any) => new GatewayServerParameters().load(params);
    assert.strictEqual(load({}).requestLimit, 10 * 1024 * 1024);
    assert.strictEqual(load({ requestLimit: "2K" }).requestLimit, 2048);
    assert.deepStrictEqual(load({}).trustedProxies, []);
    assert.deepStrictEqual(load({ trustedProxies: "" }).trustedProxies, []);
    assert.deepStrictEqual(load({ trustedProxies: "10.0.0.0/8, 192.0.2.1," }).trustedProxies, [
      "10.0.0.0/8",
      "192.0.2.1"
    ]);
    assert.deepStrictEqual(load({ trustedProxies: ["10.0.0.0/8"] }).trustedProxies, ["10.0.0.0/8"]);
    const parameters = load({});
    parameters.requestLimit = undefined;
    assert.strictEqual(parameters.requestLimit, undefined);
  });

  it("removes the forwarded headers of a peer that is not a trusted proxy", () => {
    for (const peer of ["203.0.113.7", undefined]) {
      const http = createGatewayHttpContext(
        { connection: { ...connection, peer }, method: "GET", uri: "/path?q=1", headers },
        { isTrusted: createSubnetChecker(["10.0.0.0/8"]), hostHeader: "X-Public-Host" }
      );
      assert.strictEqual(http.getOrigin(), "https://api.example.com");
      assert.strictEqual(http.getClientIp(), peer);
      assert.strictEqual(http.getUrl(), "/path?q=1");
      assert.deepStrictEqual(http.getHeaders(), { "x-custom": "kept" });
    }
  });

  it("reads the scheme and the client address of a trusted proxy, not the host it may pass on", () => {
    const http = createGatewayHttpContext(
      { connection, method: "POST", uri: "/", headers },
      { isTrusted: createSubnetChecker(["203.0.113.0/24"]) }
    );
    assert.strictEqual(http.getOrigin(), "http://api.example.com");
    assert.strictEqual(http.getClientIp(), "198.51.100.4");
    assert.strictEqual(http.getMethod(), "POST");
    // What reads the header itself does not find the one of the client either
    assert.strictEqual(http.getUniqueHeader("x-forwarded-host"), undefined);
    assert.strictEqual(http.getUniqueHeader("x-forwarded-port"), undefined);
  });

  it("reads the host in the configured header of a trusted proxy", () => {
    const origin = (host: string | undefined, hostHeader: string = "X-Public-Host") => {
      const http = createGatewayHttpContext(
        { connection, method: "GET", uri: "/", headers: { ...headers, [hostHeader]: host } },
        { isTrusted: createSubnetChecker(["203.0.113.0/24"]), hostHeader }
      );
      return [http.getOrigin(), http.getUniqueHeader("x-forwarded-host")];
    };
    assert.deepStrictEqual(origin("shop.example.com"), ["http://shop.example.com", "shop.example.com"]);
    assert.deepStrictEqual(origin("other.example.com, shop.example.com:81"), [
      "http://shop.example.com:81",
      "shop.example.com:81"
    ]);
    assert.deepStrictEqual(origin("shop.example.com", "X-Forwarded-Host")[0], "http://shop.example.com");
    assert.deepStrictEqual(origin(undefined), ["http://api.example.com", undefined]);
    assert.throws(() => origin("shop.example.com/@other.example.com"), WebdaError.BadRequest);
  });
});
