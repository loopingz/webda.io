import { suite, test } from "@webda/test";
import { type Core, runWithInstanceStorage, Service, WebdaError } from "@webda/core";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { IAMService, IAMServiceParameters } from "@webda/iam";
import * as assert from "assert";
import { AUDIENCE, ISSUER, OIDCTest } from "../test/fixture.js";

/** Initialized after the others, as the HTTP server */
class Server extends Service {
  static serving = false;

  /** @override */
  async init(): Promise<this> {
    await super.init();
    Server.serving = true;
    return this;
  }
}

/** The configurations that must stop the application, not only the service */
@suite
class OIDCStartTest extends OIDCTest {
  trustedIssuers: any[] = [];
  attachments: any = {};

  /** @returns the application configuration */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        IAM: {
          type: "Webda/IAMService",
          reloadInterval: 0,
          policies: [{ name: "Blocked", statements: [{ effect: "deny", operations: ["*"] }] }],
          attachments: this.attachments
        },
        OIDCVerifier: { type: "Webda/OIDCVerifier", audience: AUDIENCE, trustedIssuers: this.trustedIssuers },
        Server: { type: "WebdaTest/Server" }
      }
    };
  }

  /**
   * Add the services of the test
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    (IAMService as any).createConfiguration = (params: any = {}) => new IAMServiceParameters().load(params);
    app.addModda("Webda/IAMService", IAMService);
    app.addModda("WebdaTest/Server", Server);
  }

  /**
   * Start an application of its own
   * @param trustedIssuers - the issuers of the verifier
   * @param attachments - the attachments of IAM
   * @returns the error that stopped the start, if any, and whether the application serves
   */
  async start(trustedIssuers: any[], attachments: any = {}): Promise<{ error?: any; serving: boolean }> {
    Object.assign(this, { trustedIssuers, attachments });
    Server.serving = false;
    let error: any;
    await runWithInstanceStorage({}, async () => {
      const core: Core = await this.buildWebda();
      try {
        await core.init();
      } catch (err) {
        error = err;
      } finally {
        await core.stop();
      }
    });
    return { error, serving: Server.serving };
  }

  @test
  async refusedConfigurationsStopTheApplication() {
    const internal = { issuer: ISSUER, namespace: "internal", claims: {} };
    const other = "https://other.example.com";
    const users = (...spaces: (string | undefined)[]) =>
      spaces.map((userSpace, i) => ({ issuer: i ? other : ISSUER, session: "user", userSpace }));
    for (const [issuers, attachments, message] of <[any[], any, RegExp][]>[
      [[internal], { "app:orders": ["Blocked"] }, /app:orders to Blocked denies/],
      [[internal], { "app:gha:acme/web": ["Blocked"] }, /app:gha:acme\/web to Blocked denies/],
      [[{ issuer: ISSUER }], {}, /requires a namespace/],
      [[{ issuer: ISSUER, namespace: "internal" }], {}, /requires claims/],
      [[internal, { ...internal, issuer: other }], {}, /used by another issuer/],
      [users("company", undefined), {}, /userSpace/]
    ]) {
      const { error, serving } = await this.start(issuers, attachments);
      assert.match(String(error?.message), message);
      assert.strictEqual(serving, false, String(message));
    }
    const { error } = await this.start([internal], { "app:orders": ["Blocked"] });
    assert.ok(error instanceof WebdaError.FatalInitError);
    for (const issuers of [[internal], users("company", "company")]) {
      assert.deepStrictEqual(
        await this.start(issuers, { "app:internal/orders": issuers[0].namespace ? ["Blocked"] : [] }),
        {
          error: undefined,
          serving: true
        }
      );
    }
  }
}
