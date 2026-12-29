import { suite, test } from "@webda/test";
import * as assert from "assert";
import { HttpContext, Service, useCore } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { changeParameters, getStartReads } from "@webda/core/lib/test/index.js";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { CaptchaService } from "./captcha/captcha.service.js";
import { Fail2BanService } from "./fail2ban/fail2ban.service.js";

/**
 * Stands for a service that authenticates callers: it only sends the events such a service sends
 */
class Authenticator extends Service<any, any> {}

@suite
class Fail2banParameterChangesTest extends WebdaApplicationTest {
  /** @returns the configuration of the test */
  getTestConfiguration(): any {
    return {
      version: 4,
      parameters: { ignoreBeans: true },
      services: {
        Authenticator: { type: "WebdaTest/Authenticator" },
        Captcha: { type: "Webda/CaptchaService", provider: "google", secret: "former" },
        Fail2Ban: {
          type: "Webda/Fail2BanService",
          rules: [
            {
              id: "logins",
              scope: "ip",
              match: { authenticationFailure: true },
              maxAttempts: 1,
              windowMs: 60_000,
              banDurationMs: 60_000
            }
          ]
        }
      }
    };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModda("WebdaTest/Authenticator", Authenticator as any);
    app.addModda("Webda/CaptchaService", CaptchaService as any);
    app.addModda("Webda/Fail2BanService", Fail2BanService as any);
  }

  /**
   * What is applied with a warning. The others follow a change of the configuration: a new parameter is read when it
   * is needed or in a parameters.with() callback, or it goes there
   */
  @test
  whatDoesNotFollowAChange() {
    assert.deepStrictEqual(getStartReads("Captcha"), []);
    assert.deepStrictEqual(getStartReads("Fail2Ban"), [
      "banStorage",
      "captchaService",
      "maxCacheEntries",
      "operatorPermission"
    ]);
  }

  @test
  async theCountedEventsFollowTheConfiguration() {
    const services: any = useCore().getServices();
    const auth: Authenticator = services.Authenticator;
    const f2b: Fail2BanService = services.Fail2Ban;
    const fail = async (event: string, ip: string) => {
      const http = new HttpContext("test.webda.io", "POST", "/login");
      http.setClientIp(ip);
      await auth.emit(event, { context: await this.newWebContext(http) });
      return f2b.isBanned(`ip:${ip}`);
    };
    try {
      assert.strictEqual(await fail("Custom.KeyRefused", "203.0.113.1"), false);
      assert.deepStrictEqual(
        await changeParameters({ Fail2Ban: { authenticationFailureEvents: ["Custom.KeyRefused"] } }),
        []
      );
      assert.strictEqual(await fail("Custom.KeyRefused", "203.0.113.2"), true);
      // The former names are not listened to anymore
      assert.strictEqual(await fail("Authentication.LoginFailed", "203.0.113.3"), false);
      assert.strictEqual((auth as any).listenerCount?.("Authentication.LoginFailed") ?? 0, 0);
    } finally {
      await changeParameters({});
    }
    assert.strictEqual(await fail("Authentication.LoginFailed", "203.0.113.4"), true);
    // The storage of the bans is the one of the start: the change is announced
    const [warning, ...others] = await changeParameters({ Fail2Ban: { maxCacheEntries: 10, ignorePaths: ["("] } });
    assert.match(warning, /ERROR Fail2Ban refuses its new parameters and keeps the former ones/);
    assert.deepStrictEqual(others, []);
    assert.deepStrictEqual(await changeParameters({ Fail2Ban: { maxCacheEntries: 10 } }), [
      "WARN Fail2Ban may only use the new value of maxCacheEntries once the application restarts: " +
        "it read it at its start, outside a parameters.with() callback"
    ]);
    await changeParameters({});
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.4"), true);
  }

  @test
  async theCaptchaProviderFollowsTheConfiguration() {
    const captcha: any = useCore().getServices().Captcha;
    try {
      const messages = await changeParameters({ Captcha: { secret: "new" } });
      assert.deepStrictEqual(
        messages.filter(message => !message.includes("not encrypted")),
        []
      );
      assert.strictEqual(captcha.getProvider().config.secret, "new");
    } finally {
      await changeParameters({});
    }
    assert.strictEqual(captcha.getProvider().config.secret, "former");
  }
}
