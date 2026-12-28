import { suite, test } from "@webda/test";
import * as assert from "assert";
import { WebdaError } from "@webda/core";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { Authentication } from "./authentication.service.js";
import { EmailPasswordProvider } from "./email/emailpassword.service.js";
import { OAuthProviderParameters } from "./oauth/oauth.service.js";
import { AuthTest } from "./test/authtest.js";
import { FakeOAuthProvider } from "./test/fakeoauth.service.js";

const redirects = { failure: "https://app.example.com/ko", recover: "https://app.example.com/recover" };

/** An application whose authentication is not completely configured */
@suite
class AuthStartupTest extends AuthTest {
  services: any = {};

  /** @returns the configuration of the test */
  getTestConfiguration(): any {
    return {
      version: 4,
      parameters: { ignoreBeans: true },
      services: { Authentication: { type: "Webda/Authentication" }, ...this.services }
    };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("Webda/Authentication", Authentication as any);
    app.addModda("Webda/EmailPasswordProvider", EmailPasswordProvider as any);
    (FakeOAuthProvider as any).createConfiguration = (params: any) => new OAuthProviderParameters().load(params);
    app.addModda("WebdaTest/FakeOAuth", FakeOAuthProvider as any);
  }

  /** Each start is the one of the test */
  async beforeAll(): Promise<void> {}

  /** Nothing to prepare */
  async beforeEach(): Promise<void> {}

  /**
   * Start an application
   * @param services - its providers
   */
  async start(services: any): Promise<void> {
    this.services = services;
    const core = await this.buildWebda();
    try {
      await core.init();
      // The Mailer nobody configured is not a failure
      assert.deepStrictEqual(core.getFailedServices(), { critical: [], accessory: [] });
    } finally {
      await core.stop();
    }
  }

  @test
  async anIncompleteProviderStopsTheStart() {
    const email = { type: "Webda/EmailPasswordProvider", redirects };
    const oauth = { type: "WebdaTest/FakeOAuth", client_id: "id", client_secret: "secret", redirects };
    for (const [services, message] of <[any, RegExp][]>[
      [{ email }, /requires a Mailer service/],
      [{ email: { ...email, verification: "none", redirects: {} } }, /redirects\.failure/],
      [{ oauth: { ...oauth, client_secret: undefined } }, /client_secret/],
      [{ one: { ...email, verification: "none" }, two: { ...email, verification: "none" } }, /Duplicate auth provider/]
    ]) {
      await assert.rejects(
        () => this.start(services),
        (err: Error) => {
          assert.match(err.message, message);
          return true;
        }
      );
    }
    await assert.rejects(() => this.start({ email }), WebdaError.FatalInitError);
    await this.start({ email: { ...email, verification: "none" }, oauth });
    await this.start({});
  }
}
