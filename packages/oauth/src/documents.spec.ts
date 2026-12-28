import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useService } from "@webda/core";
import {
  type Browser,
  type BrowserResponse,
  OAuthTest,
  registerTestOperations,
  unregisterTestOperations
} from "./test/oauthtest.js";
import { ClientRegistry } from "./clients.js";

/** Host of the metadata documents of the specs */
const HOST = "https://docs.example.com";
/** Redirect URI of their clients */
const CALLBACK = "https://hosted.example.net/callback";

/** Clients described by a metadata document: nobody listed them in the configuration */
@suite
class DocumentClientsTest extends OAuthTest {
  /** Requests received by the host of the documents */
  hits: string[] = [];
  /** Answer of the host, the document of the address by default */
  answer: (url: string) => Promise<Response> | Response;

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    registerTestOperations();
    this.hits = [];
    this.answer = url =>
      new Response(JSON.stringify({ client_id: url, client_name: "Webda CLI", redirect_uris: [CALLBACK] }));
    const server = useService<any>("OAuthServer");
    server.clients = new ClientRegistry(
      server.getParameters(),
      (async (url: string) => {
        this.hits.push(url);
        return this.answer(url);
      }) as any,
      async () => ["93.184.216.34"]
    );
  }

  /** @override */
  async afterEach() {
    unregisterTestOperations();
    await super.afterEach();
  }

  /**
   * Send an authorization request for a document client
   * @param browser - browser
   * @param path - path of the document
   * @param extra - parameters to add or override
   * @returns the response
   */
  start(browser: Browser, path: string, extra: Record<string, string | undefined> = {}): Promise<BrowserResponse> {
    return this.authorize(browser, {
      client_id: `${HOST}${path}`,
      redirect_uri: CALLBACK,
      scope: "Task.* offline_access",
      ...extra
    });
  }

  @test
  async aDocumentClientIsNotVerified() {
    const b = await this.browser();
    await this.login(b, "u1");
    await this.start(b, "/app");
    const { client } = await this.op(b, "OAuth.Consent.Get");
    assert.strictEqual(client.name, "Webda CLI");
    assert.strictEqual(client.host, "docs.example.com (redirects to hosted.example.net)");
    assert.strictEqual(client.verified, false);
    assert.strictEqual(client.published, true);
    // A client of the configuration is
    await this.authorize(b, { scope: "Task.*" });
    const listed = (await this.op(b, "OAuth.Consent.Get")).client;
    assert.strictEqual(listed.verified, true);
    assert.strictEqual(listed.published, false);
  }
}
