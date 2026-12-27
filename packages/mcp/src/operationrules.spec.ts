import { describe, expect, it } from "vitest";
import { McpOAuthAuthenticator, McpOAuthAuthenticatorParameters } from "./oauth.service.js";

describe("McpOAuthAuthenticator operation rules", () => {
  it("submits the configured scopes, as warnings", () => {
    const rules = (params: any) =>
      new McpOAuthAuthenticator("Auth", new McpOAuthAuthenticatorParameters().load(params)).getOperationRules();
    expect(rules({ scopesSupported: ["Task.*", "offline_access"] })).toMatchObject([
      { name: "The scopesSupported of Auth", patterns: ["Task.*"], optional: true }
    ]);
    expect(rules({})[0].patterns).toEqual([]);
  });
});
