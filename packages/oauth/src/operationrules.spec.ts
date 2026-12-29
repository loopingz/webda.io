import { describe, expect, it } from "vitest";
import { OAuthServer } from "./oauthserver.service.js";
import { OAuthServerParameters } from "./parameters.js";
import { useSchemaDefaults } from "@webda/core/lib/test/objects.js";

useSchemaDefaults();

/**
 * @param params - the parameters of the server
 * @returns its rules, by name, with the patterns they hold
 */
const rules = (params: any) =>
  Object.fromEntries(
    new OAuthServer("OAuth", new OAuthServerParameters().load({ loginUrl: "/login", ...params }))
      .getOperationRules()
      .map(({ name, patterns, optional }) => [name, { patterns, optional }])
  );

describe("OAuthServer operation rules", () => {
  it("submits the scopes of the static clients, as warnings", () => {
    const app = { name: "App", redirect_uris: ["http://127.0.0.1/callback"], allowedScopes: "Task.* offline_access" };
    expect(rules({ clients: { app, "webda-cli": null }, scopesSupported: ["Task.Get"] })).toEqual({
      "The scopesSupported of OAuth": { patterns: ["Task.Get"], optional: true },
      "The allowedScopes of the OAuth client webda-cli": { patterns: [], optional: true },
      "The defaultScope of the OAuth client webda-cli": { patterns: [], optional: true },
      "The allowedScopes of the OAuth client app": { patterns: ["Task.*"], optional: true },
      "The defaultScope of the OAuth client app": { patterns: [], optional: true }
    });
    expect(rules({})["The scopesSupported of OAuth"].patterns).toEqual([]);
  });
});
