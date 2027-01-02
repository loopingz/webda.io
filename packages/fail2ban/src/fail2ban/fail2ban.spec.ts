import { suite, test } from "@webda/test";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import {
  HttpContext,
  OperationContext,
  SafeRegExp,
  SafeRegExpError,
  WebdaError,
  emitCoreEvent,
  listOperationAuthorizers,
  useParameters
} from "@webda/core";
import * as assert from "node:assert";
import { CaptchaService } from "../captcha/captcha.service.js";
import { Fail2BanService, Fail2BanServiceParameters } from "./fail2ban.service.js";
import { CacheFail2BanStorage } from "./types.js";

@suite
class Fail2BanTest extends WebdaApplicationTest {
  @test
  async banByIpOnRepeatedFailures() {
    const f2b = new Fail2BanService("Fail2Ban", {
      rules: [
        {
          id: "login-fail",
          scope: "ip",
          match: { methods: ["POST"], paths: ["^/auth/login$"], statusCodes: [401] },
          maxAttempts: 3,
          windowMs: 60_000,
          banDurationMs: 30_000,
          action: "ban"
        }
      ]
    });
    f2b.resolve();
    await f2b.init();

    const makeCtx = async (ip: string, statusCode = 401) => {
      const http = new HttpContext("test.webda.io", "POST", "/auth/login");
      http.setClientIp(ip);
      const ctx = await this.newWebContext(http);
      ctx.statusCode = statusCode;
      return ctx;
    };

    // 2 failures: still allowed
    for (let i = 0; i < 2; i++) {
      const ctx = await makeCtx("203.0.113.5", 401);
      assert.strictEqual(await f2b.guardOperation(ctx, "Auth.Login", {} as any, { probe: false }), true);
      await emitCoreEvent("Webda.Result", { context: ctx });
      await new Promise(r => setTimeout(r, 5));
      assert.strictEqual(await f2b.isBanned("ip:203.0.113.5"), false);
    }

    // 3rd failure triggers ban
    const third = await makeCtx("203.0.113.5", 401);
    await emitCoreEvent("Webda.Result", { context: third });
    await new Promise(r => setTimeout(r, 5));
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.5"), true);

    // Subsequent operation from same IP is rejected with 429 + Retry-After
    const blocked = await makeCtx("203.0.113.5", 200);
    await assert.rejects(
      () => f2b.guardOperation(blocked, "Auth.Login", {} as any, { probe: false }),
      WebdaError.TooManyRequests
    );
    assert.ok(blocked.getResponseHeaders()["Retry-After"]);

    // Different IP is unaffected
    const otherIp = await makeCtx("203.0.113.99", 200);
    assert.strictEqual(await f2b.guardOperation(otherIp, "Auth.Login", {} as any, { probe: false }), true);

    // Unban restores access
    await f2b.unban("ip:203.0.113.5");
    const unbanned = await makeCtx("203.0.113.5", 200);
    assert.strictEqual(await f2b.guardOperation(unbanned, "Auth.Login", {} as any, { probe: false }), true);
    f2b.destroy();
  }

  @test
  async banByUserAndRateLimitAllRequests() {
    const f2b = new Fail2BanService("Fail2Ban", {
      rules: [
        {
          id: "user-flood",
          scope: "user",
          match: { countAllRequests: true, paths: ["^/api/"] },
          maxAttempts: 2,
          windowMs: 60_000,
          banDurationMs: 60_000
        }
      ]
    });
    f2b.resolve();

    const makeUserCtx = async (userId: string, ip = "198.51.100.1") => {
      const http = new HttpContext("test.webda.io", "GET", "/api/items");
      http.setClientIp(ip);
      const ctx = await this.newWebContext(http);
      ctx.setSession({ isLogged: () => true, getUserId: () => userId } as any);
      return ctx;
    };

    // 1st call: allowed (1/2)
    assert.strictEqual(
      await f2b.guardOperation(await makeUserCtx("alice"), "Api.Items", {} as any, { probe: false }),
      true
    );
    // 2nd call: hits threshold (2/2) -> bans user:alice
    assert.strictEqual(
      await f2b.guardOperation(await makeUserCtx("alice"), "Api.Items", {} as any, { probe: false }),
      true
    );
    assert.strictEqual(await f2b.isBanned("user:alice"), true);

    // 3rd call from alice (even from a different IP) is blocked
    const aliceBlocked = await makeUserCtx("alice", "198.51.100.2");
    await assert.rejects(
      () => f2b.guardOperation(aliceBlocked, "Api.Items", {} as any, { probe: false }),
      WebdaError.TooManyRequests
    );

    // Bob is unaffected
    assert.strictEqual(
      await f2b.guardOperation(await makeUserCtx("bob"), "Api.Items", {} as any, { probe: false }),
      true
    );
  }

  @test
  async aRenewalIsNotANewCall() {
    const f2b = new Fail2BanService("Fail2Ban", {
      rules: [{ id: "flood", scope: "ip", match: { countAllRequests: true }, maxAttempts: 2 }]
    });
    f2b.resolve();
    const http = new HttpContext("test.webda.io", "GET", "/api/items");
    http.setClientIp("203.0.113.7");
    const context = await this.newWebContext(http);
    const renew = () => f2b.guardOperation(context, "Api.Items", {} as any, { probe: false, renewal: true });
    for (let i = 0; i < 4; i++) {
      assert.strictEqual(await renew(), true);
    }
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.7"), false);
    await f2b.ban("ip:203.0.113.7", 60_000, "manual");
    await assert.rejects(renew, WebdaError.TooManyRequests);
  }

  @test
  async customAnalyzerAndCustomKeyExtractor() {
    const f2b = new Fail2BanService("Fail2Ban", { rules: [] });
    f2b.resolve();

    f2b.setKeyExtractor("apiKey", ctx => ctx.getHttpContext()?.getUniqueHeader("x-api-key"));
    f2b.registerAnalyzer((ctx, phase) => {
      if (phase === "operation" && ctx.getHttpContext()?.getUniqueHeader("user-agent")?.includes("BadBot")) {
        return {
          key: `apiKey:${ctx.getHttpContext()?.getUniqueHeader("x-api-key") ?? "none"}`,
          reason: "bad-bot",
          maxAttempts: 1,
          banDurationMs: 60_000
        };
      }
      return undefined;
    });

    const http1 = new HttpContext("test.webda.io", "GET", "/data", "http", 80, {
      "x-api-key": "k-123",
      "user-agent": "BadBot/1.0"
    });
    const ctx1 = await this.newWebContext(http1);
    // First call triggers analyzer -> bans apiKey:k-123
    assert.strictEqual(await f2b.guardOperation(ctx1, "Data.Get", {} as any, { probe: false }), true);
    assert.strictEqual(await f2b.isBanned("apiKey:k-123"), true);

    // Next call with same apiKey is blocked
    const http2 = new HttpContext("test.webda.io", "GET", "/data", "http", 80, {
      "x-api-key": "k-123"
    });
    const ctx2 = await this.newWebContext(http2);
    await assert.rejects(
      () => f2b.guardOperation(ctx2, "Data.Get", {} as any, { probe: false }),
      WebdaError.TooManyRequests
    );
  }

  @test
  async allowlistCidrAndIgnorePaths() {
    const f2b = new Fail2BanService("Fail2Ban", {
      allowIps: ["10.0.0.0/8", "127.0.0.1"],
      allowUsers: ["admin-1"],
      ignorePaths: ["^/health$"],
      rules: [
        {
          id: "strict",
          scope: "ip",
          match: { countAllRequests: true },
          maxAttempts: 1,
          windowMs: 60_000,
          banDurationMs: 60_000
        }
      ]
    });
    f2b.resolve();

    // Exact IP allowlist
    const exactIp = await this.newWebContext(new HttpContext("test.webda.io", "GET", "/api"));
    exactIp.getHttpContext().setClientIp("127.0.0.1");
    assert.strictEqual(await f2b.guardOperation(exactIp, "Api.Get", {} as any, { probe: false }), true);
    assert.strictEqual(await f2b.isBanned("ip:127.0.0.1"), false);

    // CIDR allowlist
    const internal = await this.newWebContext(new HttpContext("test.webda.io", "GET", "/api"));
    internal.getHttpContext().setClientIp("10.24.1.5");
    assert.strictEqual(await f2b.guardOperation(internal, "Api.Get", {} as any, { probe: false }), true);
    assert.strictEqual(await f2b.isBanned("ip:10.24.1.5"), false);

    // User allowlist
    const admin = await this.newWebContext(new HttpContext("test.webda.io", "GET", "/api"));
    admin.getHttpContext().setClientIp("203.0.113.50");
    admin.setSession({ isLogged: () => true, getUserId: () => "admin-1" } as any);
    assert.strictEqual(await f2b.guardOperation(admin, "Api.Get", {} as any, { probe: false }), true);
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.50"), false);

    // Ignored path
    const health = await this.newWebContext(new HttpContext("test.webda.io", "GET", "/health"));
    health.getHttpContext().setClientIp("203.0.113.51");
    assert.strictEqual(await f2b.guardOperation(health, "Health.Check", {} as any, { probe: false }), true);
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.51"), false);
  }

  @test
  async pathPatternsSeeThePathTheRouterMatched() {
    const captcha = new CaptchaService("CaptchaService", { provider: "mock" });
    captcha.resolve();
    captcha.registerProvider("mock", {
      name: "mock",
      async verify(token) {
        return { success: token === "good-captcha", provider: "mock" };
      }
    });
    const f2b = new Fail2BanService("Fail2Ban", {
      requireCaptchaPaths: ["^/auth/register$"],
      ignorePaths: ["^/health$"],
      rules: [
        {
          id: "register-flood",
          scope: "ip",
          match: { paths: ["^/auth/register$"], statusCodes: [400] },
          maxAttempts: 2,
          findTime: 60,
          banTime: 60
        }
      ]
    });
    f2b.resolve();
    f2b.setCaptchaService(captcha);
    const request = async (url: string, alias?: string) => {
      const ctx = await this.newWebContext(new HttpContext("test.webda.io", "POST", url));
      ctx.getHttpContext().setClientIp("203.0.113.77");
      if (alias) ctx.setExtension("routeAlias", { alias: url, target: alias });
      return ctx;
    };
    // The router runs the route /auth/register for each of them
    for (const [url, alias] of [
      ["/auth/register"],
      ["//auth/register"],
      ["//auth/register?utm=1"],
      ["/signup", "/auth/register"],
      ["/signup?x=1", "//auth/register?plan=free"]
    ]) {
      await assert.rejects(
        async () => f2b.guardOperation(await request(url, alias), "Auth.Register", {} as any, { probe: false }),
        WebdaError.Forbidden,
        `${url} must ask for a CAPTCHA`
      );
    }
    // Another route is not concerned, nor a call that is not an HTTP request
    assert.strictEqual(
      await f2b.guardOperation(await request("/auth/registered"), "Auth.Other", {} as any, { probe: false }),
      true
    );
    assert.deepStrictEqual((f2b as any).getRequestPaths({ getExtension: () => undefined }), []);
    // The rules count them too
    const failed = await request("//auth/register");
    failed.statusCode = 400;
    await (f2b as any).evaluatePhase(failed, "result", {});
    await (f2b as any).evaluatePhase(failed, "result", {});
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.77"), true);
    // With a prefix on the routes, the patterns are still written without it
    const parameters: any = useParameters();
    const routePrefix = parameters.routePrefix;
    parameters.routePrefix = "/api";
    try {
      assert.deepStrictEqual((f2b as any).getRequestPaths(await request("//auth/register")), [
        "//auth/register",
        "/auth/register"
      ]);
      assert.deepStrictEqual((f2b as any).getRequestPaths(await request("/api/auth/register")), [
        "/api/auth/register",
        "/auth/register"
      ]);
    } finally {
      parameters.routePrefix = routePrefix;
    }
    await f2b.stop();
  }

  @test
  async captchaChallengeAndMandatoryCaptchaPath() {
    const captcha = new CaptchaService("CaptchaService", { provider: "mock" });
    captcha.resolve();
    captcha.registerProvider("mock", {
      name: "mock",
      async verify(token) {
        return { success: token === "good-captcha", provider: "mock" };
      }
    });

    const f2b = new Fail2BanService("Fail2Ban", {
      requireCaptchaPaths: ["^/auth/register$"],
      rules: []
    });
    f2b.resolve();
    f2b.setCaptchaService(captcha);

    // 1. Mandatory captcha path without token -> 403
    const regNoTok = await this.newWebContext(new HttpContext("test.webda.io", "POST", "/auth/register"));
    regNoTok.getHttpContext().setClientIp("203.0.113.1");
    await assert.rejects(
      () => f2b.guardOperation(regNoTok, "Auth.Register", {} as any, { probe: false }),
      WebdaError.Forbidden
    );

    // 2. Mandatory captcha path with valid token -> allowed
    const regOk = await this.newWebContext(
      new HttpContext("test.webda.io", "POST", "/auth/register", "http", 80, {
        "x-captcha-token": "good-captcha"
      })
    );
    regOk.getHttpContext().setClientIp("203.0.113.1");
    assert.strictEqual(await f2b.guardOperation(regOk, "Auth.Register", {} as any, { probe: false }), true);

    // 3. Ban with action="captcha" challenges, and solving it unbans
    await f2b.ban("ip:203.0.113.7", 60_000, "suspicious-burst", "captcha", 5);
    const challenged = await this.newWebContext(new HttpContext("test.webda.io", "GET", "/items"));
    challenged.getHttpContext().setClientIp("203.0.113.7");
    await assert.rejects(
      () => f2b.guardOperation(challenged, "Items.List", {} as any, { probe: false }),
      WebdaError.TooManyRequests
    );

    const solved = await this.newWebContext(
      new HttpContext("test.webda.io", "GET", "/items", "http", 80, {
        "x-captcha-token": "good-captcha"
      })
    );
    solved.getHttpContext().setClientIp("203.0.113.7");
    assert.strictEqual(await f2b.guardOperation(solved, "Items.List", {} as any, { probe: false }), true);
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.7"), false);
  }

  @test
  async cliCommandsAndBanListing() {
    const f2b = new Fail2BanService("Fail2Ban", { rules: [] });
    // A storage other processes see
    f2b.setStorage(Object.assign(new CacheFail2BanStorage(), { isProcessLocal: undefined }));
    f2b.resolve();

    assert.strictEqual(await f2b.statusCommand(), 0);
    await f2b.banCommand("ip:192.0.2.1", 0, "manual-test");
    await f2b.banCommand("ip:192.0.2.2", 60_000, "temp-test");
    const bans = await f2b.listBans();
    assert.strictEqual(bans.length, 2);
    assert.strictEqual(bans[0].key, "ip:192.0.2.1");
    assert.strictEqual(bans[0].expiresAt, undefined);
    assert.strictEqual(await f2b.statusCommand(), 0);

    // Permanent ban rejection (no Retry-After header)
    const permCtx = await this.newWebContext(new HttpContext("test.webda.io", "GET", "/test"));
    permCtx.getHttpContext().setClientIp("192.0.2.1");
    await assert.rejects(
      () => f2b.guardOperation(permCtx, "Any.Op", {} as any, { probe: false }),
      WebdaError.TooManyRequests
    );
    assert.strictEqual(permCtx.getResponseHeaders()["Retry-After"], undefined);

    await f2b.unbanCommand("ip:192.0.2.1");
    await f2b.unbanCommand("ip:192.0.2.2");
    assert.strictEqual((await f2b.listBans()).length, 0);
  }

  @test
  async operationLevelGuardAndFailureTrackingWithoutHttp() {
    const captcha = new CaptchaService("CaptchaService", { provider: "mock" });
    captcha.resolve();
    captcha.registerProvider("mock", {
      name: "mock",
      async verify(token) {
        return { success: token === "op-captcha-ok", provider: "mock" };
      }
    });

    const f2b = new Fail2BanService("Fail2Ban", {
      requireCaptchaOperations: ["^User\\.Register$"],
      ignoreOperations: ["^Health\\."],
      rules: [
        {
          id: "op-auth-fail",
          scope: "user",
          match: { operations: ["^Auth\\."], statusCodes: [401] },
          maxAttempts: 2,
          windowMs: 60_000,
          banDurationMs: 60_000
        },
        {
          id: "op-flood",
          scope: "user",
          match: { operations: ["^Orders\\.Create$"], countAllRequests: true },
          maxAttempts: 2,
          windowMs: 60_000,
          banDurationMs: 60_000
        }
      ]
    });
    f2b.resolve();
    f2b.setCaptchaService(captcha);
    await f2b.init();

    const makeOpCtx = async (userId: string) => {
      const ctx = new OperationContext();
      ctx.setSession({ isLogged: () => true, getUserId: () => userId } as any);
      return ctx;
    };

    try {
      // 1. Probe mode via registered OperationAuthorizer never triggers rate-limit or CAPTCHA
      const authorizer = listOperationAuthorizers().at(-1)!;
      assert.strictEqual(await authorizer(await makeOpCtx("alice"), "User.Register", {} as any, { probe: true }), true);
      assert.strictEqual(
        await f2b.guardOperation(await makeOpCtx("alice"), "User.Register", {} as any, { probe: true }),
        true
      );

      // 2. Mandatory CAPTCHA on operation with input payload (no HttpContext)
      const aliceCtx = await makeOpCtx("alice");
      await assert.rejects(
        () => f2b.guardOperation(aliceCtx, "User.Register", {} as any, { probe: false, input: {} }),
        WebdaError.Forbidden
      );
      assert.strictEqual(
        await f2b.guardOperation(await makeOpCtx("alice"), "User.Register", {} as any, {
          probe: false,
          input: { captchaToken: "op-captcha-ok" }
        }),
        true
      );

      // 3. Operation failure tracking (e.g. 401 on Auth.Login across gRPC/MCP/CLI)
      const opCtx = await makeOpCtx("mallory");
      await emitCoreEvent("Webda.OperationFailure", {
        context: opCtx,
        operationId: "Auth.Login",
        error: new WebdaError.Unauthorized("Bad credentials")
      });
      await new Promise(r => setTimeout(r, 5));
      assert.strictEqual(await f2b.isBanned("user:mallory"), false);

      await emitCoreEvent("Webda.OperationFailure", {
        context: opCtx,
        operationId: "Auth.Login",
        error: new WebdaError.Unauthorized("Bad credentials")
      });
      await new Promise(r => setTimeout(r, 5));
      assert.strictEqual(await f2b.isBanned("user:mallory"), true);

      // Banned user is blocked on any operation
      await assert.rejects(
        () => f2b.guardOperation(opCtx, "Orders.List", {} as any, { probe: false }),
        WebdaError.TooManyRequests
      );

      // Ignored operation is exempt
      assert.strictEqual(await f2b.guardOperation(opCtx, "Health.Check", {} as any, { probe: false }), true);

      // 4. Operation-level countAllRequests rate limit
      const bobCtx = await makeOpCtx("bob");
      assert.strictEqual(await f2b.guardOperation(bobCtx, "Orders.Create", {} as any, { probe: false }), true);
      assert.strictEqual(await f2b.guardOperation(bobCtx, "Orders.Create", {} as any, { probe: false }), true);
      assert.strictEqual(await f2b.isBanned("user:bob"), true);
    } finally {
      f2b.destroy();
    }
  }

  @test
  async storageExpirationAndEdgeBranches() {
    // 1. CacheFail2BanStorage expiration in getBan() and listBans()
    const storage = new CacheFail2BanStorage(100);
    await storage.setBan({
      key: "ip:1.1.1.1",
      reason: "test",
      action: "ban",
      bannedAt: Date.now() - 2000,
      expiresAt: Date.now() - 1000,
      strikes: 1
    });
    assert.strictEqual(await storage.getBan("ip:1.1.1.1"), undefined);

    await storage.setBan({
      key: "ip:2.2.2.2",
      reason: "test",
      action: "ban",
      bannedAt: Date.now() - 2000,
      expiresAt: Date.now() - 1000,
      strikes: 1
    });
    assert.deepStrictEqual(await storage.listBans(), []);

    // 2. Disabled Fail2BanService
    const disabled = new Fail2BanService("Fail2Ban", { enabled: false, rules: [] });
    disabled.setStorage(storage).resolve();
    const dCtx = new OperationContext();
    assert.strictEqual(await disabled.guardOperation(dCtx, "Any.Op", {} as any, { probe: false }), true);
    await (disabled as any).onResult(dCtx);
    await (disabled as any).onOperationSuccess(dCtx, "Any.Op");
    await (disabled as any).onOperationFailure(dCtx, "Any.Op", new Error("boom"));

    // 3. Invalid IPv4 / CIDR allowIps, custom ip/user extractors, ip+user scope, custom scope, getBan
    const f2b = new Fail2BanService("Fail2Ban", {
      allowIps: ["10.0.0.1", "10.0.0.0/33", "10.0.0.999/8", "10.0.0/8", "10.0.0.a/8"],
      requireCaptchaOperations: ["^Cap\\.Op$"],
      rules: [
        {
          id: "ip-user-rule",
          scope: "ip+user",
          match: { operations: ["^Tracked\\."], countAllRequests: true },
          maxAttempts: 1,
          windowMs: 60_000,
          banDurationMs: 60_000
        },
        {
          id: "op-success-rule",
          scope: "ip",
          match: { operations: ["^SuccessOp\\."] },
          maxAttempts: 2,
          windowMs: 60_000,
          banDurationMs: 60_000
        },
        {
          id: "err-code-rule",
          scope: "ip",
          match: { operations: ["^Coded\\."], errorCodes: ["BAD_INPUT"] },
          maxAttempts: 1,
          windowMs: 60_000,
          banDurationMs: 60_000
        },
        {
          id: "custom-scope-rule",
          scope: "custom",
          match: { operations: ["^CustomScope\\."], countAllRequests: true },
          maxAttempts: 1,
          windowMs: 60_000,
          banDurationMs: 60_000
        }
      ]
    });
    f2b.resolve();
    await f2b.init();

    try {
      // Custom ip and user extractors + ip+user scope
      f2b.setKeyExtractor("ip", ctx => (ctx as any).getHttpContext?.()?.getUniqueHeader("x-real-ip"));
      f2b.setKeyExtractor("user", ctx => ctx.getSession()?.getUserId?.());
      const http = new HttpContext("test.webda.io", "GET", "/test", "http", 80, { "x-real-ip": "172.16.0.5" });
      const ctx = await this.newWebContext(http);
      ctx.setSession({ isLogged: () => true, getUserId: () => "u-9" } as any);

      await f2b.guardOperation(ctx, "Tracked.Run", {} as any, { probe: false });
      const ban = await f2b.getBan("ip+user:172.16.0.5:u-9");
      assert.ok(ban);
      assert.strictEqual(ban.strikes, 1);

      // Missing CaptchaService on requireCaptchaOperations throws 500
      const noCapCtx = new OperationContext();
      await assert.rejects(
        () => f2b.guardOperation(noCapCtx, "Cap.Op", {} as any, { probe: false }),
        (err: any) => err instanceof WebdaError.HttpError && err.getResponseCode() === 500
      );

      // Non-HTTP ban rejection (no setHeader) and ban with action="captcha" when CaptchaService is absent
      await f2b.ban("user:u-nonhttp", 60_000, "test", "captcha", 1);
      noCapCtx.setSession({ isLogged: () => true, getUserId: () => "u-nonhttp" } as any);
      await assert.rejects(
        () => f2b.guardOperation(noCapCtx, "Other.Op", {} as any, { probe: false }),
        WebdaError.TooManyRequests
      );

      // OperationSuccess tracking & OperationFailure errorCodes matching
      const okHttp = new HttpContext("test.webda.io", "GET", "/ok", "http", 80, { "x-real-ip": "172.16.0.9" });
      const okCtx = await this.newWebContext(okHttp);
      await emitCoreEvent("Webda.OperationSuccess", { context: okCtx, operationId: "SuccessOp.Run" });
      await emitCoreEvent("Webda.OperationSuccess", { context: okCtx, operationId: "SuccessOp.Run" });
      await new Promise(r => setTimeout(r, 10));
      assert.strictEqual(await f2b.isBanned("ip:172.16.0.9"), true);

      const errHttp = new HttpContext("test.webda.io", "GET", "/err", "http", 80, { "x-real-ip": "172.16.0.10" });
      const errCtx = await this.newWebContext(errHttp);
      const codedErr = new WebdaError.BadRequest("bad");
      (codedErr as any).code = "BAD_INPUT";
      await emitCoreEvent("Webda.OperationFailure", {
        context: errCtx,
        operationId: "Coded.Run",
        error: new WebdaError.BadRequest("wrong-code")
      });
      await emitCoreEvent("Webda.OperationFailure", { context: errCtx, operationId: "Coded.Run", error: codedErr });
      await new Promise(r => setTimeout(r, 10));
      assert.strictEqual(await f2b.isBanned("ip:172.16.0.10"), true);

      // Custom scope without extractor -> resolveKey returns undefined, applySignal returns undefined
      const emptyCtx = new OperationContext();
      assert.strictEqual(await f2b.guardOperation(emptyCtx, "CustomScope.Run", {} as any, { probe: false }), true);
      assert.strictEqual(await f2b.applySignal(emptyCtx, { reason: "no-key", scope: "custom" }), undefined);

      // Array of signals from custom analyzer
      f2b.registerAnalyzer((_c, phase) =>
        phase === "operation" ? [{ key: "ip:9.9.9.9", reason: "arr-signal", maxAttempts: 1 }] : undefined
      );
      await f2b.guardOperation(emptyCtx, "Other.Run", {} as any, { probe: false });
      assert.strictEqual(await f2b.isBanned("ip:9.9.9.9"), true);

      // allowIps CIDR /0 match
      const zeroCidr = new Fail2BanService("Fail2Ban", { allowIps: ["0.0.0.0/0"], rules: [] });
      zeroCidr.resolve();
      const anyIpCtx = await this.newWebContext(
        new HttpContext("test.webda.io", "GET", "/test", "http", 80, { "x-real-ip": "8.8.8.8" })
      );
      zeroCidr.setKeyExtractor("ip", c => (c as any).getHttpContext?.()?.getUniqueHeader("x-real-ip"));
      assert.strictEqual(await zeroCidr.guardOperation(anyIpCtx, "Tracked.Run", {} as any, { probe: false }), true);

      // Method, path, and statusCode mismatch branches in evaluatePhase
      const mismatchSvc = new Fail2BanService("Fail2Ban", {
        rules: [
          {
            id: "method-mismatch",
            scope: "ip",
            match: { methods: ["DELETE"], paths: ["^/only-delete$"], statusCodes: [401] },
            maxAttempts: 1,
            windowMs: 60_000,
            banDurationMs: 60_000
          },
          {
            id: "path-mismatch",
            scope: "ip",
            match: { paths: ["^/only-here$"], statusCodes: [401] },
            maxAttempts: 1,
            windowMs: 60_000,
            banDurationMs: 60_000
          },
          {
            id: "status-mismatch",
            scope: "ip",
            match: { paths: ["^/test$"], statusCodes: [401] },
            maxAttempts: 1,
            windowMs: 60_000,
            banDurationMs: 60_000
          }
        ]
      });
      mismatchSvc.resolve();
      mismatchSvc.registerAnalyzer(() => undefined);
      anyIpCtx.getHttpContext().setClientIp("8.8.4.4");
      anyIpCtx.statusCode = 200;
      await (mismatchSvc as any).onResult(anyIpCtx);
      assert.strictEqual(await mismatchSvc.isBanned("ip:8.8.4.4"), false);

      // Remaining branch coverage: custom extractor returning undefined, applySignal/recordStrike defaults,
      // operationFailure with plain Error (500) and empty operationId, result phase skipping countAll/op-context rules
      f2b.setKeyExtractor("nullable", () => undefined);
      assert.strictEqual((f2b as any).resolveKey("nullable", emptyCtx), undefined);
      await f2b.applySignal(anyIpCtx, { reason: "default-signal" });
      await f2b.recordStrike("ip:7.7.7.7", {
        reason: "direct-strike",
        windowMs: 1000,
        maxAttempts: 1,
        banDurationMs: 1000
      });
      assert.strictEqual(await f2b.isBanned("ip:7.7.7.7"), true);

      const branchSvc = new Fail2BanService("Fail2Ban", {
        rules: [
          {
            id: "count-all",
            scope: "ip",
            match: { countAllRequests: true },
            maxAttempts: 10,
            windowMs: 60_000,
            banDurationMs: 60_000
          },
          {
            id: "pathless-status",
            scope: "ip",
            match: { statusCodes: [500] },
            maxAttempts: 10,
            windowMs: 60_000,
            banDurationMs: 60_000
          },
          {
            id: "op-status",
            scope: "ip",
            match: { operations: ["^PlainErr\\."], statusCodes: [500] },
            maxAttempts: 1,
            windowMs: 60_000,
            banDurationMs: 60_000
          }
        ]
      });
      branchSvc.resolve();
      const opWebCtx = await this.newWebContext(new HttpContext("test.webda.io", "GET", "/op"));
      opWebCtx.getHttpContext().setClientIp("6.6.6.6");
      opWebCtx.setExtension("operation", "PlainErr.Run");
      await (branchSvc as any).onResult(opWebCtx);
      await (branchSvc as any).onOperationSuccess(opWebCtx, "PlainErr.Run");
      await (branchSvc as any).onOperationFailure(opWebCtx, "", new Error("no-op-id"));
      await (branchSvc as any).onOperationFailure(opWebCtx, "PlainErr.Run", new Error("plain-500"));
      assert.strictEqual(await branchSvc.isBanned("ip:6.6.6.6"), true);
    } finally {
      f2b.destroy();
    }
  }

  @test
  aChangeOfTheRulesApplies() {
    const rule = (path: string) => ({ id: "r", scope: "ip", match: { paths: [path] }, maxAttempts: 1, windowMs: 1000 });
    const service: any = new Fail2BanService("Changed", new Fail2BanServiceParameters().load({ rules: [rule("^/a")] }));
    const patterns = () => JSON.stringify([...service.rulePaths], (_, v) => (v instanceof SafeRegExp ? v.source : v));
    service.resolve();
    assert.ok(patterns().includes("a"));
    service.getParameters().update({ rules: [rule("^/changed")] }, { rules: true });
    assert.ok(patterns().includes("changed"));
    // A pattern that is not valid or unsupported refuses the change
    assert.throws(() => service.getParameters().update({ ignorePaths: ["("] }, { ignorePaths: true }), SafeRegExpError);
    assert.ok(patterns().includes("changed"));
  }

  @test
  async safeRegExpHandlesBacktrackingAndBudgetErrors() {
    const captcha = new CaptchaService("CaptchaService", { provider: "mock" });
    captcha.resolve();
    captcha.registerProvider("mock", {
      name: "mock",
      async verify() {
        return { success: false, provider: "mock" };
      }
    });
    const f2b = new Fail2BanService("Fail2Ban", {
      ignorePaths: ["(a*){600}"],
      requireCaptchaPaths: ["(a*){600}"],
      rules: [
        {
          id: "redos-rule",
          scope: "ip",
          match: { paths: ["^/(a+)+$"], operations: ["^/(a+)+$"], countAllRequests: true },
          maxAttempts: 1,
          windowMs: 60_000,
          banDurationMs: 60_000
        }
      ]
    });
    f2b.resolve();
    f2b.setCaptchaService(captcha);
    // Classical catastrophic backtracking completes in linear time
    const fastCtx = await this.newWebContext(new HttpContext("test.webda.io", "GET", "/" + "a".repeat(32) + "!"));
    fastCtx.getHttpContext().setClientIp("203.0.113.88");
    assert.strictEqual(await f2b.guardOperation(fastCtx, "Op.Fast", {} as any, { probe: false }), true);
    // Budget exceeded: ignorePaths fails closed (not exempt), requireCaptchaPaths fails closed (CAPTCHA required -> 403)
    const heavyCtx = await this.newWebContext(new HttpContext("test.webda.io", "GET", "a".repeat(2048)));
    heavyCtx.getHttpContext().setClientIp("203.0.113.89");
    await assert.rejects(
      () => f2b.guardOperation(heavyCtx, "Op.Heavy", {} as any, { probe: false }),
      WebdaError.Forbidden
    );
    // getOperationRules also uses SafeRegExp
    const rules = f2b.getOperationRules();
    assert.strictEqual(rules[0].matches("/" + "a".repeat(32) + "!", "^/(a+)+$"), false);
  }
}
