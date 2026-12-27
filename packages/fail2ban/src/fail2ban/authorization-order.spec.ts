import { suite, test } from "@webda/test";
import {
  callOperation,
  canCallOperation,
  hasSchema,
  HttpContext,
  listOperationAuthorizers,
  registerOperation,
  registerOperationAuthorizer,
  registerSchema,
  Service,
  useApplication,
  unregisterOperationAuthorizer,
  useCore,
  useInstanceStorage,
  WebContext,
  WebdaError,
  type OperationAuthorizer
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

  /** Refuse, once the call was authorized */
  async forbid(): Promise<void> {
    throw new WebdaError.Forbidden("no");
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

  /**
   * @param call - runs a call
   * @returns the status it answers
   */
  async status(call: () => Promise<any>): Promise<number> {
    return call().then(
      () => 200,
      err => err.getResponseCode()
    );
  }

  @test
  async aRefusedCallCountsOnceWhateverRefusesIt() {
    const operations = useInstanceStorage().operations;
    const base = operations["OrderOps.Run"];
    const banned = () => this.service.isBanned("ip:203.0.113.5");
    const refuse: OperationAuthorizer = async () => "no";
    const early: OperationAuthorizer = Object.assign(async () => "no" as const, { needsInput: false });
    const late: OperationAuthorizer = async (_context, _id, _operation, { probe }) => probe || "no";
    const teapot: OperationAuthorizer = async () => {
      throw new WebdaError.HttpError("later", 503);
    };
    class Closed {
      /** @returns a refusal */
      static canAct() {
        return "no";
      }
    }
    const cases: { name: string; definition?: any; authorizer?: OperationAuthorizer; status: number }[] = [
      { name: "permission", definition: { permission: "userId = 'nobody'" }, status: 403 },
      { name: "MFA", definition: { maxMfaAge: 60 }, status: 401 },
      { name: "authorizer", authorizer: refuse, status: 403 },
      { name: "early authorizer", authorizer: early, status: 403 },
      { name: "authorizer with the input", authorizer: late, status: 403 },
      { name: "error of an authorizer", authorizer: teapot, status: 503 },
      {
        name: "static canAct",
        definition: { method: "modelAction", context: { model: Closed, action: { name: "run", global: true } } },
        status: 403
      },
      { name: "the operation itself", definition: { method: "forbid" }, status: 403 }
    ];
    for (const { name, definition, authorizer, status } of cases) {
      await this.service.unban("ip:203.0.113.5");
      operations["OrderOps.Run"] = { ...base, ...definition };
      if (authorizer) registerOperationAuthorizer(authorizer);
      try {
        for (let i = 0; i < 3; i++) {
          assert.strictEqual(await banned(), false, `${name} ${i}`);
          assert.strictEqual(
            await this.status(async () => callOperation(await this.request({ n: 1 }), "OrderOps.Run")),
            status,
            name
          );
          await new Promise(resolve => setImmediate(resolve));
        }
        assert.strictEqual(await banned(), true, name);
      } finally {
        if (authorizer) unregisterOperationAuthorizer(authorizer);
        operations["OrderOps.Run"] = base;
      }
    }
  }

  @test
  async aStrikeIsRecordedBeforeTheRefusalIsAnswered() {
    const storage: any = (this.service as any).storage;
    const increment = storage.increment.bind(storage);
    const call = async () => this.status(async () => callOperation(await this.request({ n: 1 }), "OrderOps.Run"));
    const refuse: OperationAuthorizer = async () => "no";
    registerOperationAuthorizer(refuse);
    try {
      storage.increment = async (...args: any[]) => {
        await new Promise(resolve => setTimeout(resolve, 30));
        return increment(...args);
      };
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) statuses.push(await call());
      assert.deepStrictEqual(statuses, [403, 403, 403, 429, 429, 429]);
      // Neither a failing storage nor one that never answers changes the refusal
      await this.service.unban("ip:203.0.113.5");
      storage.increment = async () => {
        throw new Error("storage down");
      };
      assert.strictEqual(await call(), 403);
      storage.increment = () => new Promise(() => {});
      const start = Date.now();
      assert.strictEqual(await call(), 403);
      assert.ok(Date.now() - start >= 900, "a bounded wait");
    } finally {
      unregisterOperationAuthorizer(refuse);
      storage.increment = increment;
    }
  }

  @test
  async whatDoesNotCount() {
    const settle = () => new Promise(resolve => setImmediate(resolve));
    // An invalid input, as before
    for (let i = 0; i < 4; i++) {
      assert.strictEqual(
        await this.status(async () => callOperation(await this.request({ n: "invalid" }), "OrderOps.Run")),
        400
      );
    }
    // A listing
    const refuse: OperationAuthorizer = async () => "no";
    registerOperationAuthorizer(refuse);
    try {
      for (let i = 0; i < 4; i++) {
        assert.strictEqual(await canCallOperation(await this.request({ n: 1 }), "OrderOps.Run"), false);
      }
      await settle();
      assert.strictEqual(await this.service.isBanned("ip:203.0.113.5"), false);
      // A disabled service, an exempted caller
      this.service.getParameters().enabled = false;
      for (let i = 0; i < 4; i++) {
        assert.strictEqual(
          await this.status(async () => callOperation(await this.request({ n: 1 }), "OrderOps.Run")),
          403
        );
      }
      await settle();
      this.service.getParameters().enabled = true;
      assert.strictEqual(await this.service.isBanned("ip:203.0.113.5"), false);
      // A refused step of a call checked without callOperation counts
      for (let i = 0; i < 3; i++) {
        assert.strictEqual(
          await canCallOperation(await this.request({ n: 1 }), "OrderOps.Run", { step: "access" }),
          false
        );
      }
      await settle();
      assert.strictEqual(await this.service.isBanned("ip:203.0.113.5"), true);
    } finally {
      unregisterOperationAuthorizer(refuse);
    }
    // A call stopped by a ban does not add up to the next one
    const strikes = vi.spyOn(this.service, "recordStrike");
    for (let i = 0; i < 4; i++) {
      assert.strictEqual(
        await this.status(async () => callOperation(await this.request({ n: 1 }), "OrderOps.Run")),
        429
      );
    }
    await this.service.ban("ip:203.0.113.5", 60_000, "manual", "captcha");
    assert.strictEqual(await this.status(async () => callOperation(await this.request({ n: 1 }), "OrderOps.Run")), 429);
    await settle();
    assert.strictEqual(strikes.mock.calls.length, 0);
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
