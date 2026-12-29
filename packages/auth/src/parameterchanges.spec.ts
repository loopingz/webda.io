import { suite, test } from "@webda/test";
import * as assert from "assert";
import { DebugSmsSender, useCore } from "@webda/core";
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { Authentication } from "./authentication.service.js";
import { CertificateProvider } from "./certificate/certificate.service.js";
import { EmailPasswordProvider } from "./email/emailpassword.service.js";
import { SmsMfaService } from "./mfa/sms.service.js";
import { TotpService } from "./mfa/totp.service.js";
import { AuthTest } from "./test/authtest.js";
import { FakeOAuthProvider } from "./test/fakeoauth.service.js";

@suite
class AuthParameterChangesTest extends AuthTest {
  /** @returns the configuration of the test */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        DomainService: { type: "Webda/DomainService", models: ["Webda/User"] },
        AuthStore: {
          type: "Webda/MemoryStore",
          models: ["Webda/User", "Webda/Ident", "Webda/RefreshToken", "Webda/RevokedAccess"]
        },
        DefinedMailer: { type: "WebdaTest/Mailer" },
        SmsSender: { type: "WebdaTest/SmsSender" },
        OtherSender: { type: "WebdaTest/SmsSender" },
        Authentication: { type: "Webda/Authentication" },
        TokenService: { type: "Webda/TokenService" },
        CertificateProvider: { type: "Webda/CertificateProvider" },
        emailAuth: {
          type: "Webda/EmailPasswordProvider",
          mailer: "DefinedMailer",
          baseUrl: "https://api.test",
          redirects: {
            verified: "https://app/verified",
            failure: "https://app/failure",
            register: "https://app/register",
            recover: "https://app/recover"
          }
        },
        fakeAuth: {
          type: "WebdaTest/FakeOAuth",
          client_id: "cid",
          client_secret: "secret",
          redirects: { failure: "https://app/failure" }
        },
        totpService: { type: "Webda/TotpService" },
        smsService: { type: "Webda/SmsMfaService" }
      }
    };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.getNamespace = () => "Webda";
    app.addModda("Webda/Authentication", Authentication as any);
    app.addModda("Webda/CertificateProvider", CertificateProvider as any);
    app.addModda("Webda/EmailPasswordProvider", EmailPasswordProvider as any);
    app.addModda("Webda/TotpService", TotpService as any);
    app.addModda("Webda/SmsMfaService", SmsMfaService as any);
    app.addModda("WebdaTest/SmsSender", DebugSmsSender as any);
    app.addModda("WebdaTest/FakeOAuth", FakeOAuthProvider as any);
  }

  /**
   * What is applied with a warning. The others follow a change of the configuration: a new parameter is read when it
   * is needed or in a parameters.with() callback, or it goes there
   */
  @test
  whatDoesNotFollowAChange() {
    const reads = Object.fromEntries(
      ["Authentication", "CertificateProvider", "emailAuth", "fakeAuth", "smsService", "totpService"].map(name => [
        name,
        getStartReads(name)
      ])
    );
    assert.deepStrictEqual(reads, {
      Authentication: ["identModel", "userModel"],
      CertificateProvider: [],
      emailAuth: ["url"],
      fakeAuth: ["url"],
      smsService: [],
      totpService: []
    });
  }

  @test
  async theSmsSenderFollowsTheConfiguration() {
    const services: any = useCore().getServices();
    try {
      assert.strictEqual(services.smsService.sender, services.SmsSender);
      assert.deepStrictEqual(await changeParameters({ smsService: { sender: "OtherSender" } }), []);
      assert.strictEqual(services.smsService.sender, services.OtherSender);
      // Without a service to send the codes, the former one is kept
      const messages = await changeParameters({ smsService: { sender: "Unknown" } });
      assert.match(messages.join(), /ERROR smsService refuses its new parameters.*requires an SMS sender service/);
      assert.strictEqual(services.smsService.sender, services.OtherSender);
      assert.strictEqual(services.smsService.getParameters().sender, "OtherSender");
    } finally {
      await changeParameters({});
    }
  }

  @test
  async aChangeIsCheckedAsTheStart() {
    const services: any = useCore().getServices();
    const redirects = { verified: "" };
    const refused: [string, any, RegExp][] = [
      ["emailAuth", { redirects }, /requires the 'redirects.verified' parameter/],
      ["emailAuth", { mailer: "Unknown" }, /requires a Mailer service 'Unknown'/],
      ["emailAuth", { baseUrl: "https://user:secret@api.test" }, /must be an http\(s\) address without credentials/],
      ["emailAuth", { password: { policy: "(" } }, /Invalid regular expression/],
      ["fakeAuth", { client_secret: "" }, /requires the 'client_secret' parameter/],
      ["CertificateProvider", { authorities: { ours: "/does/not/exist.pem" } }, /cannot read the CA/]
    ];
    for (const [name, values, reason] of refused) {
      const former = JSON.stringify(services[name].getParameters());
      const messages = (await changeParameters({ [name]: values })).filter(
        message => !message.startsWith("ERROR Create service Unknown")
      );
      assert.strictEqual(messages.length, 1, `${name} ${messages}`);
      assert.match(messages[0], new RegExp(`ERROR ${name} refuses its new parameters and keeps the former ones`));
      assert.match(messages[0], reason);
      assert.strictEqual(JSON.stringify(services[name].getParameters()), former, name);
    }
    try {
      // Accepted without the mails that need the other addresses
      assert.deepStrictEqual(await changeParameters({ emailAuth: { redirects, verification: "none" } }), []);
      // The routes are the ones of the start: the change is announced
      assert.deepStrictEqual(await changeParameters({ emailAuth: { url: "/auth/mail" } }), [
        "WARN emailAuth may only use the new value of url once the application restarts: " +
          "it read it at its start, outside a parameters.with() callback"
      ]);
    } finally {
      await changeParameters({});
    }
  }
}
