import { describe, it } from "vitest";
import * as assert from "assert";
import { createGatewayHttpContext, GatewayServerParameters } from "./gateway.js";
import { createSubnetChecker } from "./subnetchecker.js";

const connection = { peer: "203.0.113.7", scheme: "https" as const, host: "api.example.com", port: 443 };
const headers = {
  "X-Forwarded-For": "198.51.100.4",
  "X-Forwarded-Host": "www.example.com",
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
        createSubnetChecker(["10.0.0.0/8"])
      );
      assert.strictEqual(http.getOrigin(), "https://api.example.com");
      assert.strictEqual(http.getClientIp(), peer);
      assert.strictEqual(http.getUrl(), "/path?q=1");
      assert.deepStrictEqual(http.getHeaders(), { "x-custom": "kept" });
    }
  });

  it("reads the forwarded headers of a trusted proxy", () => {
    const http = createGatewayHttpContext(
      { connection, method: "POST", uri: "/", headers },
      createSubnetChecker(["203.0.113.0/24"])
    );
    assert.strictEqual(http.getOrigin(), "http://www.example.com");
    assert.strictEqual(http.getClientIp(), "198.51.100.4");
    assert.strictEqual(http.getMethod(), "POST");
    assert.strictEqual(http.getUniqueHeader("x-forwarded-host"), "www.example.com");
  });
});
