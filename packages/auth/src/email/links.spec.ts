import { suite, test } from "@webda/test";
import * as assert from "assert";
import { callOperation, HttpContext, runWithContext, type WebContext } from "@webda/core";
import { EmailPasswordParameters } from "./emailpassword.service.js";
import { EmailTest } from "../test/emailtest.js";

const BASE = "https://api.example.com/v1";

/**
 * The links in the mails lead where the configuration says, whoever asked for the mail and however
 */
@suite
class EmailLinksTest extends EmailTest {
  async beforeEach() {
    await super.beforeEach();
    const params = this.email.getParameters();
    params.baseUrl = BASE;
    params.url = "/auth/email";
    params.mailer = "DefinedMailer";
  }

  /**
   * Call an operation as a request naming another host
   * @param operationId - operation
   * @param input - body
   * @param ctx - context holding the session
   * @returns the operation output
   */
  async foreign(operationId: string, input: any, ctx?: WebContext): Promise<any> {
    ctx ??= await this.ctx();
    const http = new HttpContext("elsewhere.example", "POST", "/", "https", 8443, {
      "content-type": "application/json",
      host: "elsewhere.example:8443",
      "x-forwarded-host": "elsewhere.example"
    });
    http.setBody(input);
    const call = await this.newWebContext<WebContext>(http);
    call.setSession(ctx.getSession());
    try {
      await runWithContext(call, () => callOperation(call, operationId));
    } finally {
      ctx.setSession(call.getSession());
    }
    const body = call.getResponseBody();
    return body ? JSON.parse(body.toString()) : undefined;
  }

  /**
   * @returns the links of the mails sent so far
   */
  links(): string[] {
    return this.mailer.sent.map((m: any) => m.replacements.url);
  }

  @test
  async everyLinkComesFromTheConfiguration() {
    const params = this.email.getParameters();
    params.throttle.resendDelay = -1;
    // Registration link ("before")
    params.verification = "before";
    await this.foreign("Auth.Email.Register", { email: "before@x.com", password: "longenough" });
    // Logged-out verification request
    await this.foreign("Auth.Email.StartVerification", { email: "anyone@x.com" });
    // Verification link ("after"), then asked again by the logged user
    params.verification = "after";
    const ctx = await this.ctx();
    await this.foreign("Auth.Email.Register", { email: "after@x.com", password: "longenough" }, ctx);
    await this.foreign("Auth.Email.StartVerification", { email: "after@x.com" }, ctx);
    // Recovery link
    await this.foreign("Auth.Password.StartRecovery", { email: "after@x.com" });
    await this.email.flushMails();
    const links = this.links();
    assert.strictEqual(links.length, 5);
    for (const [i, path] of ["verify", "verify", "verify", "verify", "recover"].entries()) {
      assert.ok(links[i].startsWith(`${BASE}/auth/email/${path}?token=`), links[i]);
      assert.strictEqual(new URL(links[i]).origin, "https://api.example.com");
    }
  }

  @test
  async noMailWithoutAConfiguredAddress() {
    const params = this.email.getParameters();
    params.throttle.resendDelay = -1;
    params.verification = "after";
    const ctx = await this.ctx();
    await this.foreign("Auth.Email.Register", { email: "held@x.com", password: "longenough" }, ctx);
    this.mailer.sent = [];
    delete params.baseUrl;

    assert.throws(() => this.email.buildLink("/verify", "t"), /baseUrl/);
    // Recovery stays silent, for a known address as for an unknown one
    assert.strictEqual(await this.foreign("Auth.Password.StartRecovery", { email: "held@x.com" }), undefined);
    assert.strictEqual(await this.foreign("Auth.Password.StartRecovery", { email: "unknown@x.com" }), undefined);
    await assert.rejects(() => this.foreign("Auth.Email.StartVerification", { email: "held@x.com" }, ctx), /baseUrl/);
    params.verification = "before";
    await assert.rejects(
      () => this.foreign("Auth.Email.Register", { email: "new@x.com", password: "longenough" }),
      /baseUrl/
    );
    await this.email.flushMails();
    assert.deepStrictEqual(this.links(), []);
  }

  @test
  async startupRequiresAPublicAddressToSendMails() {
    const params = this.email.getParameters();
    delete params.baseUrl;
    await assert.rejects(() => this.email.init(), {
      name: "FatalInitError",
      message: /requires the 'baseUrl' parameter/
    });
    // No mailer, no mail: nothing to require
    params.verification = "none";
    params.mailer = "Missing";
    await this.email.init();
    assert.strictEqual(await this.op("Auth.Password.StartRecovery", { email: "unknown@x.com" }), undefined);

    params.mailer = "DefinedMailer";
    for (const baseUrl of ["api.example.com", "ftp://api.example.com", "https://user:pw@api.example.com"]) {
      params.baseUrl = baseUrl;
      await assert.rejects(() => this.email.init(), /'baseUrl' must be an http\(s\) address/, baseUrl);
    }
    for (const baseUrl of ["https://api.example.com?x=1", "https://api.example.com#x", "https://api.example.com\\v1"]) {
      params.baseUrl = baseUrl;
      await assert.rejects(() => this.email.init(), /'baseUrl' must be an http\(s\) address/, baseUrl);
    }
    params.baseUrl = "http://localhost:18080";
    await this.email.init();
  }

  @test
  async absoluteUrlParameter() {
    const params = this.email.getParameters();
    delete params.baseUrl;
    params.url = "https://api.example.com/auth/email";
    await this.email.init();
    assert.strictEqual(
      this.email.buildLink("/recover", "a b"),
      "https://api.example.com/auth/email/recover?token=a%20b"
    );
    params.url = "javascript://api.example.com/auth/email";
    await assert.rejects(() => this.email.init(), /'baseUrl' must be an http\(s\) address/);
  }

  @test
  oneSlashBetweenTheAddressAndTheUrl() {
    const params = this.email.getParameters();
    for (const baseUrl of ["https://api.example.com", "https://api.example.com/"]) {
      for (const url of ["auth/email", "/auth/email", "//auth/email"]) {
        Object.assign(params, { baseUrl, url });
        assert.strictEqual(this.email.buildLink("/verify", "t"), "https://api.example.com/auth/email/verify?token=t");
      }
    }
  }

  @test
  trailingSlashesOfTheAddress() {
    assert.strictEqual(
      new EmailPasswordParameters().load({ baseUrl: "https://api.example.com//" }).baseUrl,
      "https://api.example.com"
    );
    assert.strictEqual(new EmailPasswordParameters().load({}).baseUrl, undefined);
  }
}
