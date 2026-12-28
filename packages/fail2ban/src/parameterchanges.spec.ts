import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test/index.js";
import { CaptchaService } from "./captcha/captcha.service.js";
import { Fail2BanService } from "./fail2ban/fail2ban.service.js";

@suite
class Fail2banParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      ["Webda/CaptchaService", CaptchaService, [], []],
      [
        "Webda/Fail2BanService",
        Fail2BanService,
        ["banStorage", "maxCacheEntries", "authenticationFailureEvents"],
        ["captchaService", "operatorPermission"]
      ]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}
