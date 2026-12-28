import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test/index.js";
import { Authentication } from "./authentication.service.js";
import { CertificateProvider } from "./certificate/certificate.service.js";
import { EmailPasswordProvider } from "./email/emailpassword.service.js";
import { SmsMfaService } from "./mfa/sms.service.js";
import { TotpService } from "./mfa/totp.service.js";

@suite
class AuthParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      ["Webda/Authentication", Authentication, [], ["identModel", "userModel"]],
      ["Webda/CertificateProvider", CertificateProvider, [], []],
      [
        "Webda/EmailPasswordProvider",
        EmailPasswordProvider,
        [],
        ["baseUrl", "mailer", "redirects", "url", "verification"]
      ],
      ["Webda/SmsMfaService", SmsMfaService, [], ["sender"]],
      ["Webda/TotpService", TotpService, [], []]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}
