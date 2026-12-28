import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Core, runWithInstanceStorage, WebdaError } from "@webda/core";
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
    await refused({ client_secret: "s3cret" }, /client "app": the clients are public/);
    await refused({ token_endpoint_auth_method: "client_secret_basic" }, /the clients are public/);
    // A limit that would not apply
    await refused({ allowedScope: "Task.Get" }, /client "app": unknown attribute allowedScope$/);
    // What the server sets itself
    await refused({ registered: false, id: "other" }, /unknown attribute registered, id$/);
  }
}
