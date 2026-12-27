import { suite, test } from "@webda/test";
import {
  callOperation,
  canCallOperation,
  hasSchema,
  HttpContext,
  listOperationAuthorizers,
  registerOperation,
  registerSchema,
  Service,
  useApplication,
  useCore,
  WebContext,
  WebdaError
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import * as assert from "node:assert";
import { vi } from "vitest";
import { CaptchaService } from "../captcha/captcha.service.js";
import { Fail2BanService } from "./fail2ban.service.js";

/** The operation of the test */
class OrderOps extends Service {
  /** @returns a result */
  async run(): Promise<string> {
    return "ok";
  }
}

@suite
class Fail2BanAuthorizationOrderTest extends WebdaApplicationTest {
  service: Fail2BanService;

  /** Register the operation and the service, with a rule counting every request */
  async beforeEach(): Promise<void> {
    await super.beforeEach();
    useCore().getServices()["OrderOps"] ??= new OrderOps("OrderOps", {} as any);
    const schema: any = {
      type: "object",
      properties: { n: { type: "number" }, captchaToken: { type: "string" } },
      required: ["n"]
    };
    useApplication<any>().getSchemas()["OrderOps.input"] ??= schema;
    if (!hasSchema("OrderOps.input")) registerSchema("OrderOps.input", schema);
    registerOperation("OrderOps.Run", {
      service: "OrderOps",
      method: "run",
      input: "OrderOps.input",
      output: "void"
    } as any);
    const captcha = new CaptchaService("CaptchaService", { provider: "mock", tokenBodyFields: ["captchaToken"] });
    captcha.resolve();
    captcha.registerProvider("mock", {
      name: "mock",
      verify: async token => ({ success: token === "good", provider: "mock" })
    });
    this.service = new Fail2BanService("Fail2Ban", {
      rules: [
        {
          id: "all",
          scope: "ip",
          match: { countAllRequests: true, operations: ["^OrderOps\\."] },
          maxAttempts: 3,
          windowMs: 60_000,
          banDurationMs: 60_000
        }
      ]
    });
    this.service.resolve();
    this.service.setCaptchaService(captcha);
    await this.service.init();
  }

  /** Unregister the service */
  async afterEach(): Promise<void> {
    this.service.destroy();
    await super.afterEach();
  }

  /**
   * @param body - the request body
   * @returns a request context
   */
  async request(body: any): Promise<WebContext> {
    const http = new HttpContext("test.webda.io", "PUT", "/order");
    http.setClientIp("203.0.113.5");
    http.setBody(body);
    return this.newWebContext(http);
  }

  @test
  async aBanIsAnsweredBeforeTheInput() {
    await this.service.ban("ip:203.0.113.5", 60_000);
    for (const body of [{ n: 1 }, { n: "invalid" }]) {
      const context = await this.request(body);
      const read = vi.spyOn(context, "getInput");
      await assert.rejects(() => callOperation(context, "OrderOps.Run"), WebdaError.TooManyRequests);
      assert.ok(context.getResponseHeaders()["Retry-After"]);
      assert.strictEqual(read.mock.calls.length, 0);
    }
    // A listing is not a call
    assert.strictEqual(await canCallOperation(await this.request({}), "OrderOps.Run"), true);
    const registered = listOperationAuthorizers().length;
    this.service.destroy();
    assert.strictEqual(listOperationAuthorizers().length, registered - 2);
  }

  @test
  async aBanACaptchaLiftsWaitsForTheInput() {
    await this.service.ban("ip:203.0.113.5", 60_000, "manual", "captcha");
    await assert.rejects(
      async () => callOperation(await this.request({ n: 1 }), "OrderOps.Run"),
      WebdaError.TooManyRequests
    );
    await callOperation(await this.request({ n: 1, captchaToken: "good" }), "OrderOps.Run");
    assert.strictEqual(await this.service.isBanned("ip:203.0.113.5"), false);
  }

  @test
  async aCallCountsOnce() {
    for (let i = 0; i < 2; i++) {
      await callOperation(await this.request({ n: 1 }), "OrderOps.Run");
      assert.strictEqual(await this.service.isBanned("ip:203.0.113.5"), false);
    }
    await callOperation(await this.request({ n: 1 }), "OrderOps.Run").catch(() => {});
    assert.strictEqual(await this.service.isBanned("ip:203.0.113.5"), true);
  }
}
