import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Core, runWithInstanceStorage, useService, WebdaError } from "@webda/core";
import { changeParameters } from "@webda/core/lib/test/index.js";
import { OAuthTest } from "./test/oauthtest.js";

/** What the configuration of the server may not contain */
@suite
class StartupTest extends OAuthTest {
  /** Parameters of the server for the next start */
  parameters: any = {};

  /** @override */
  getTestConfiguration(): any {
    const config = super.getTestConfiguration();
    Object.assign(config.services.OAuthServer, this.parameters);
    return config;
  }

  /**
   * Start an application of its own
   * @param parameters - parameters of the server
   */
  async start(parameters: any): Promise<void> {
    this.parameters = parameters;
    try {
      await runWithInstanceStorage({}, async () => {
        const core: Core = await this.buildWebda();
        try {
          await core.init();
          assert.ok(core.getService("OAuthServer"), "the server is not created");
        } finally {
          await core.stop();
        }
      });
    } finally {
      this.parameters = {};
    }
  }

  @test
  async whatTheServerDoesAnywayDoesNotStopTheStart() {
    const app = { name: "App", redirect_uris: ["https://app.example.com/callback"] };
    const notes = { $comment: "Ask the team", "//": "The mobile one", description: "Mobile" };
    const metadata = {
      token_endpoint_auth_method: "none",
      grant_types: ["refresh_token", "authorization_code"],
      response_types: ["code"]
    };
    await this.start({ clients: { app: { ...app, ...notes, ...metadata, id: "app", client_secret: undefined } } });
  }

  @test
  async anUnknownClientAttributeStopsTheStart() {
    const app = { name: "App", redirect_uris: ["https://app.example.com/callback"] };
    await this.start({ clients: { app } });
    const refused = async (attributes: any, reason: RegExp) => {
      await assert.rejects(
        () => this.start({ clients: { app: { ...app, ...attributes } } }),
        (err: Error) => {
          assert.ok(err instanceof WebdaError.FatalInitError, `${err}`);
          assert.match(err.message, reason);
          return true;
        }
      );
    };
    // The operator would believe that the client is confidential
    await refused({ client_secret: "s3cret" }, /client "app": the clients are public, .* no client_secret$/m);
    await refused(
      { token_endpoint_auth_method: "client_secret_basic" },
      /token_endpoint_auth_method can only be "none"/
    );
    // A limit that would not apply
    await refused(
      { allowedScope: "Task.Get" },
      /client "app": unknown attribute allowedScope: .* name, redirect_uris,/
    );
    await refused(
      { grant_types: ["client_credentials"] },
      /grant_types can only be \["authorization_code","refresh_token"\]/
    );
    await refused({ grant_types: ["authorization_code"] }, /grant_types can only be/);
    // What the server sets itself
    await refused({ id: "other" }, /id can only be "app"/);
    await refused({ registered: false }, /unknown attribute registered:/);
  }

  @test
  async aChangeWithoutLoginUrlIsRefused() {
    const server: any = useService("OAuthServer" as any);
    const { loginUrl } = server.getParameters();
    try {
      const [message, ...others] = (await changeParameters({ OAuthServer: { loginUrl: "" } })).filter(
        message => !/not a registered operation/.test(message)
      );
      assert.match(message, /ERROR OAuthServer refuses its new parameters.*requires the 'loginUrl' parameter/);
      assert.deepStrictEqual(others, []);
      assert.strictEqual(server.getParameters().loginUrl, loginUrl);
    } finally {
      await changeParameters({});
    }
  }
}
