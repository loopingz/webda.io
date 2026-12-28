import { suite, test } from "@webda/test";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import {
  HttpContext,
  OperationContext,
  Service,
  Session,
  SimpleOperationContext,
  WebdaError,
  callOperation,
  emitCoreEvent,
  isModelRestricted,
  registerUserResolver,
  useCore,
  useInstanceStorage
} from "@webda/core";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import * as assert from "node:assert";
import { createHash } from "node:crypto";
import { CaptchaService } from "../captcha/captcha.service.js";
import { DEFAULT_FAIL2BAN_RULES, Fail2BanService, NOT_FOUND_SCAN_RULE } from "./fail2ban.service.js";
import { Fail2BanCounter } from "./fail2bancounter.model.js";
import { Fail2BanEntry } from "./fail2banentry.model.js";
import { CacheFail2BanStorage, StoreFail2BanStorage, groupAddress } from "./types.js";

/**
 * Stands for a service that authenticates callers: it only sends the events such a service sends
 */
class Authenticator extends Service<any, any> {}

/**
 * Storage with a clock the test moves
 */
class ClockStorage extends CacheFail2BanStorage {
  time = 1_000_000;

  /** @override */
  protected now(): number {
    return this.time;
  }

  /**
   * Number of entries kept
   * @returns the counters and bans kept in memory
   */
  sizes(): { counters: number; bans: number } {
    return { counters: this.counters.size, bans: this.bans.size };
  }

  /**
   * Keys of the counters kept
   * @returns the keys, least recently written first
   */
  counterKeys(): string[] {
    return [...this.counters.keys()];
  }
}

@suite
class Fail2BanHardeningTest extends WebdaApplicationTest {
  services: Fail2BanService[] = [];

  /** @override */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    // The class of the sources, not the one of the last build
    app.addModel("Webda/Fail2BanEntry", Fail2BanEntry, app.getModel("Webda/Fail2BanEntry").Metadata);
    Fail2BanEntry.registerSerializer(true, "Webda/Fail2BanEntry");
    app.addModel("Webda/Fail2BanCounter", Fail2BanCounter, app.getModel("Webda/Fail2BanCounter").Metadata);
    Fail2BanCounter.registerSerializer(true, "Webda/Fail2BanCounter");
  }

  async afterEach() {
    this.services.forEach(service => service.destroy());
    this.services = [];
    delete useCore().getServices()["Authenticator"];
  }

  /**
   * Start a Fail2BanService beside a service that reports authentication failures
   * @param params - service parameters
   * @param storage - storage to use in place of the default one
   * @returns the service and the reporting service
   */
  async start(params: any = {}, storage?: CacheFail2BanStorage) {
    const auth = new Authenticator("Authenticator", {});
    useCore().getServices()["Authenticator"] = auth;
    const f2b = new Fail2BanService("Fail2Ban", Fail2BanService.createConfiguration(params));
    if (storage) {
      f2b.setStorage(storage);
    }
    f2b.resolve();
    await f2b.init();
    this.services.push(f2b);
    return { f2b, auth };
  }

  /**
   * Build the context of a request
   * @param path - request path
   * @param ip - client address, undefined for a context without one
   * @param operationId - operation the request runs
   * @param statusCode - response status
   * @returns the context
   */
  async context(path: string, ip?: string, operationId?: string, statusCode = 403) {
    const http = new HttpContext("test.webda.io", "POST", path);
    if (ip) {
      http.setClientIp(ip);
    }
    const context = await this.newWebContext(http);
    context.statusCode = statusCode;
    if (operationId) {
      context.setExtension("operation", operationId);
    }
    return context;
  }

  @test
  async authenticationFailuresCountOnEveryTransport() {
    const { f2b, auth } = await this.start();
    const transports: [path: string, ip: string, operationId?: string][] = [
      ["/auth/email/login", "203.0.113.1", "Auth.Email.Login"],
      ["/operations/Auth.Email.Login", "203.0.113.2", "Auth.Email.Login"],
      ["/api/auth/email/login", "203.0.113.3", "Auth.Email.Login"],
      ["/graphql", "203.0.113.4", "Auth.Email.Login"],
      ["/webda.AuthService/EmailLogin", "203.0.113.5", "Auth.Email.Login"],
      ["/mcp", "203.0.113.6"]
    ];
    for (const [path, ip, operationId] of transports) {
      for (let i = 0; i < 9; i++) {
        await auth.emit("Authentication.LoginFailed", { context: await this.context(path, ip, operationId) });
      }
      assert.strictEqual(await f2b.isBanned(`ip:${ip}`), false, path);
      await auth.emit("Authentication.MfaFailed", { context: await this.context(path, ip, operationId) });
      assert.strictEqual(await f2b.isBanned(`ip:${ip}`), true, path);
      await assert.rejects(
        async () => f2b.guardBans(await this.context(path, ip), "Posts.Query", { probe: false }),
        WebdaError.TooManyRequests
      );
    }
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.99"), false);
  }

  @test
  async aResponseStatusAloneIsNotAnAuthenticationFailure() {
    const { f2b } = await this.start();
    for (let i = 0; i < 40; i++) {
      const context = await this.context("/auth/email/login", "203.0.113.7", "Auth.Email.Login", 401);
      await emitCoreEvent("Webda.OperationFailure", {
        context,
        operationId: "Auth.Email.Login",
        error: new WebdaError.Unauthorized("Login required")
      });
      await emitCoreEvent("Webda.Result", { context });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepStrictEqual(await f2b.listBans(), []);
  }

  @test
  async reportsAreIgnoredWhenTheyCannotBeAttributed() {
    const storage = new ClockStorage();
    const { f2b, auth } = await this.start({ allowIps: ["198.51.100.0/24", "2001:db8:ffff::/48"] }, storage);
    for (let i = 0; i < 20; i++) {
      await auth.emit("Authentication.LoginFailed", {});
      await auth.emit("Authentication.LoginFailed", undefined);
      await f2b.reportAuthenticationFailure(new OperationContext());
      await f2b.reportAuthenticationFailure(await this.context("/auth/email/login"));
      await f2b.reportAuthenticationFailure(await this.context("/auth/email/login", "198.51.100.8"));
      await f2b.reportAuthenticationFailure(await this.context("/auth/email/login", "2001:db8:ffff:1::8"));
    }
    assert.deepStrictEqual(storage.sizes(), { counters: 0, bans: 0 });

    f2b.getParameters().enabled = false;
    for (let i = 0; i < 20; i++) {
      await f2b.reportAuthenticationFailure(await this.context("/auth/email/login", "203.0.113.8"));
    }
    assert.deepStrictEqual(storage.sizes(), { counters: 0, bans: 0 });
  }

  @test
  async aDirectReportCountsAndAStoppedServiceNoLongerListens() {
    const { f2b, auth } = await this.start();
    for (let i = 0; i < 10; i++) {
      await f2b.reportAuthenticationFailure(await this.context("/keys", "203.0.113.9"));
    }
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.9"), true);

    f2b.destroy();
    for (let i = 0; i < 20; i++) {
      await auth.emit("Authentication.LoginFailed", { context: await this.context("/auth", "203.0.113.10") });
    }
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.10"), false);
  }

  @test
  async anAuthenticationRuleCanBeNarrowedAndNeverCountsTheTriedAccount() {
    const { f2b, auth } = await this.start({
      authenticationFailureEvents: ["Custom.KeyRefused"],
      rules: [
        {
          id: "admin-login",
          scope: "ip",
          match: { authenticationFailure: true, operations: ["^Admin\\."] },
          maxAttempts: 2,
          windowMs: 60_000,
          banDurationMs: 60_000
        },
        {
          id: "per-user",
          scope: "user",
          match: { authenticationFailure: true },
          maxAttempts: 1,
          windowMs: 60_000,
          banDurationMs: 60_000
        },
        {
          id: "failed-operations",
          scope: "ip",
          match: { operations: ["^Admin\\."], statusCodes: [403] },
          maxAttempts: 1,
          windowMs: 60_000,
          banDurationMs: 60_000
        }
      ]
    });
    for (let i = 0; i < 5; i++) {
      await auth.emit("Custom.KeyRefused", { context: await this.context("/x", "203.0.113.11", "Other.Login") });
      await auth.emit("Authentication.LoginFailed", {
        context: await this.context("/x", "203.0.113.11", "Admin.Login"),
        user: { getUuid: () => "victim" }
      });
    }
    assert.deepStrictEqual(await f2b.listBans(), []);
    await auth.emit("Custom.KeyRefused", { context: await this.context("/x", "203.0.113.11", "Admin.Login") });
    await auth.emit("Custom.KeyRefused", { context: await this.context("/x", "203.0.113.11", "Admin.Login") });
    assert.deepStrictEqual(
      (await f2b.listBans()).map(ban => [ban.key, ban.reason]),
      [["ip:203.0.113.11", "admin-login"]]
    );
  }

  @test
  async ipv6ClientsAreGroupedByPrefix() {
    const storage = new ClockStorage(10);
    const { f2b } = await this.start({ maxCacheEntries: 10 }, storage);
    for (let i = 0; i < 2000; i++) {
      const ip = `2001:db8:1:1::${i.toString(16)}`;
      await f2b.reportAuthenticationFailure(await this.context("/auth/email/login", ip));
    }
    assert.deepStrictEqual(
      (await f2b.listBans()).map(ban => ban.key),
      ["ip:2001:db8:1:1::/64"]
    );
    assert.ok(storage.sizes().counters <= 1);
    await assert.rejects(
      async () => f2b.guardBans(await this.context("/posts", "2001:db8:1:1:ffff::1"), "Posts.Query", { probe: false }),
      WebdaError.TooManyRequests
    );
    assert.strictEqual(
      await f2b.guardBans(await this.context("/posts", "2001:db8:1:2::1"), "Posts.Query", { probe: false }),
      true
    );

    assert.strictEqual(await f2b.isBanned("ip:2001:db8:1:1::abcd"), true);
    await f2b.unban("ip:2001:DB8:1:1:0:0:0:1");
    assert.strictEqual(await f2b.isBanned("ip:2001:db8:1:1::/64"), false);
    const record = await f2b.ban("ip:2001:db8:9:9::1", 60_000);
    assert.strictEqual(record.key, "ip:2001:db8:9:9::/64");
    assert.strictEqual((await f2b.getBan("ip:2001:db8:9:9::2"))?.key, "ip:2001:db8:9:9::/64");
    assert.strictEqual((await f2b.ban("user:alice", 60_000)).key, "user:alice");
  }

  @test
  async theIpv6PrefixIsConfigurable() {
    const { f2b } = await this.start({ ipv6PrefixLength: 128, rules: DEFAULT_FAIL2BAN_RULES });
    for (let i = 0; i < 10; i++) {
      await f2b.reportAuthenticationFailure(await this.context("/auth", "2001:db8:1:1::1"));
    }
    assert.strictEqual(await f2b.isBanned("ip:2001:db8:1:1::1"), true);
    assert.strictEqual(await f2b.isBanned("ip:2001:db8:1:1::2"), false);

    for (const ipv6PrefixLength of [0, 8, 129, 64.5, "64"]) {
      assert.throws(
        () => Fail2BanService.createConfiguration({ ipv6PrefixLength }),
        /ipv6PrefixLength must be an integer between 16 and 128/
      );
    }
  }

  @test
  addressesAreGrouped() {
    const cases: [ip: string, prefix: number, expected: string][] = [
      ["2001:db8:1:1::1", 64, "2001:db8:1:1::/64"],
      ["2001:DB8:1:1:a:b:c:d", 64, "2001:db8:1:1::/64"],
      ["2001:db8:1:1:a:b:c:d", 56, "2001:db8:1::/56"],
      ["2001:db8:1:1ff:a:b:c:d", 56, "2001:db8:1:100::/56"],
      ["2001:db8:1:1:a:b:c:d", 48, "2001:db8:1::/48"],
      ["2001:db8:1:1:a:b:c:d", 16, "2001::/16"],
      ["2001:db8:1:1:a:b:c:1dd", 120, "2001:db8:1:1:a:b:c:100/120"],
      ["2001:db8:1:1:a:b:c:d", 128, "2001:db8:1:1:a:b:c:d"],
      ["::1", 64, "::/64"],
      ["::", 64, "::/64"],
      ["fe80::1%eth0", 64, "fe80::/64"],
      ["[2001:db8::1]:443", 64, "2001:db8::/64"],
      ["::ffff:203.0.113.5", 64, "203.0.113.5"],
      ["203.0.113.5", 64, "203.0.113.5"],
      ["2001:db8:1:1::/64", 64, "2001:db8:1:1::/64"],
      ["not an address", 64, "not an address"]
    ];
    for (const [ip, prefix, expected] of cases) {
      assert.strictEqual(groupAddress(ip, prefix), expected, `${ip}/${prefix}`);
    }
  }

  @test
  async theStorageIsBounded() {
    const storage = new ClockStorage(10);
    const { f2b } = await this.start({ maxCacheEntries: 10 }, storage);
    for (let i = 0; i < 2000; i++) {
      await f2b.reportAuthenticationFailure(await this.context("/auth", `198.51.${i >> 8}.${i & 255}`));
    }
    assert.deepStrictEqual(storage.sizes(), { counters: 10, bans: 0 });
    for (let i = 0; i < 50; i++) {
      await f2b.ban(`ip:192.0.2.${i}`, 60_000);
    }
    assert.deepStrictEqual(storage.sizes(), { counters: 10, bans: 10 });
    assert.strictEqual(await f2b.isBanned("ip:192.0.2.49"), true);
    assert.strictEqual(await f2b.isBanned("ip:192.0.2.0"), false);

    // The default storage of the service takes its limit from the parameters
    const { f2b: small } = await this.start({ maxCacheEntries: 3 });
    for (let i = 0; i < 20; i++) {
      await small.ban(`ip:192.0.2.${i}`, 60_000);
    }
    assert.strictEqual((await small.listBans()).length, 3);

    // A limit that makes no sense still keeps one entry
    const one = new ClockStorage(0);
    await one.increment("a", 1, 1000);
    await one.increment("b", 1, 1000);
    assert.deepStrictEqual(one.counterKeys(), ["b"]);
  }

  @test
  async theLeastRecentlyWrittenCounterIsDroppedFirst() {
    const storage = new ClockStorage(3);
    assert.strictEqual(await storage.increment("a", 1, 60_000), 1);
    await storage.increment("b", 1, 60_000);
    await storage.increment("c", 1, 60_000);
    assert.strictEqual(await storage.increment("a", 2, 60_000), 3);
    await storage.increment("d", 1, 60_000);
    assert.deepStrictEqual(storage.counterKeys(), ["c", "a", "d"]);
    assert.strictEqual(await storage.increment("b", 1, 60_000), 1);
    await storage.resetCounter("a");
    assert.deepStrictEqual(storage.counterKeys(), ["d", "b"]);
  }

  @test
  async expiredEntriesAreRemoved() {
    const storage = new ClockStorage(100, 10_000);
    await storage.increment("short", 1, 1_000);
    await storage.increment("long", 1, 100_000);
    const ban = { reason: "test", action: "ban" as const, bannedAt: storage.time, strikes: 1 };
    await storage.setBan({ ...ban, key: "ip:192.0.2.1", expiresAt: storage.time + 1_000 });
    await storage.setBan({ ...ban, key: "ip:192.0.2.2", expiresAt: storage.time + 100_000 });
    await storage.setBan({ ...ban, key: "ip:192.0.2.3" });
    assert.deepStrictEqual(storage.sizes(), { counters: 2, bans: 3 });

    // Before the next sweep nothing is scanned
    storage.time += 5_000;
    await storage.increment("other", 1, 1_000);
    assert.deepStrictEqual(storage.sizes(), { counters: 3, bans: 3 });
    // A window that ended starts again
    assert.strictEqual(await storage.increment("short", 1, 1_000), 1);

    storage.time += 6_000;
    await storage.increment("last", 1, 1_000);
    assert.deepStrictEqual(storage.counterKeys(), ["long", "last"]);
    assert.deepStrictEqual(
      (await storage.listBans()).map(record => record.key),
      ["ip:192.0.2.2", "ip:192.0.2.3"]
    );
    assert.deepStrictEqual(storage.sizes(), { counters: 2, bans: 2 });

    storage.time += 200_000;
    await storage.setBan({ ...ban, key: "ip:192.0.2.4", expiresAt: storage.time + 1_000 });
    assert.deepStrictEqual(storage.sizes(), { counters: 0, bans: 2 });
    assert.strictEqual((await storage.getBan("ip:192.0.2.3"))?.key, "ip:192.0.2.3");

    // The real clock is the default one
    const real = new CacheFail2BanStorage();
    assert.strictEqual(await real.increment("a", 1, 60_000), 1);
    assert.strictEqual(await real.increment("a", 1, 60_000), 2);
  }

  @test
  async unknownPathsDoNotBanByDefault() {
    assert.deepStrictEqual(
      DEFAULT_FAIL2BAN_RULES.map(rule => [rule.id, rule.action]),
      [["auth-bruteforce", "captcha"]]
    );
    const { f2b } = await this.start();
    for (let i = 0; i < 60; i++) {
      await emitCoreEvent("Webda.Result", {
        context: await this.context(`/missing${i}.png`, "198.51.100.20", undefined, 404)
      });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepStrictEqual(await f2b.listBans(), []);

    // The rule is still available to the applications that want it
    const { f2b: scanning } = await this.start({ rules: [NOT_FOUND_SCAN_RULE] });
    for (let i = 0; i < 30; i++) {
      await emitCoreEvent("Webda.Result", {
        context: await this.context(`/missing${i}.png`, "198.51.100.21", undefined, 404)
      });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual((await scanning.getBan("ip:198.51.100.21"))?.action, "captcha");
  }

  @test
  async aBanIsAnsweredWithoutCountingAndACaptchaLiftsItAFewTimesOnly() {
    const storage = new ClockStorage();
    const { f2b } = await this.start({ maxCaptchaFailures: 2 }, storage);
    const ip = "203.0.113.30";
    const fail = async () => f2b.reportAuthenticationFailure(await this.context("/auth", ip));
    const call = async (token?: string) => {
      const http = new HttpContext(
        "test.webda.io",
        "POST",
        "/posts",
        "http",
        80,
        token ? { "x-captcha-token": token } : {}
      );
      http.setClientIp(ip);
      const context = await this.newWebContext(http);
      await f2b.guardBans(context, "Posts.Create", { probe: false });
      return f2b.guardOperation(context, "Posts.Create", {} as any, { probe: false });
    };
    for (let i = 0; i < 10; i++) {
      await fail();
    }
    // Without a CAPTCHA provider the ban is refused before the input, and nothing is written for it
    const before = storage.sizes();
    for (let i = 0; i < 20; i++) {
      await assert.rejects(() => call(), /Access temporarily blocked \(auth-bruteforce\)/);
    }
    assert.deepStrictEqual(storage.sizes(), before);

    let verifications = 0;
    const captcha = new CaptchaService("CaptchaService", { provider: "mock" });
    captcha.resolve();
    captcha.registerProvider("mock", {
      name: "mock",
      async verify(token) {
        verifications++;
        return { success: token === "good", provider: "mock" };
      }
    });
    f2b.setCaptchaService(captcha);

    // A missing token costs nothing and is not an attempt
    for (let i = 0; i < 5; i++) {
      await assert.rejects(() => call(), /CAPTCHA verification required/);
    }
    assert.strictEqual(verifications, 0);
    assert.strictEqual(await call("good"), true);
    assert.strictEqual(await f2b.isBanned(`ip:${ip}`), false);

    // Refused tokens are counted: past the limit the ban stays until it expires and the provider is not called
    for (let i = 0; i < 10; i++) {
      await fail();
    }
    await assert.rejects(() => call("bad"), /CAPTCHA verification required/);
    await assert.rejects(() => call("bad"), /CAPTCHA verification required/);
    assert.strictEqual(verifications, 3);
    for (let i = 0; i < 5; i++) {
      await assert.rejects(() => call("good"), /Access temporarily blocked/);
    }
    assert.strictEqual(verifications, 3);
    assert.strictEqual(await f2b.isBanned(`ip:${ip}`), true);
  }

  /**
   * Give a service a CAPTCHA provider that answers when the test says so, and accepts the token "good"
   * @param f2b - the service
   * @returns the tokens sent to the provider, and a function that lets it answer one of them
   */
  captchaOf(f2b: Fail2BanService) {
    const tokens: string[] = [];
    const pending: { token: string; answer: () => void }[] = [];
    const captcha = new CaptchaService("CaptchaService", { provider: "mock" });
    captcha.resolve();
    captcha.registerProvider("mock", {
      name: "mock",
      async verify(token) {
        tokens.push(token);
        await new Promise<void>(resolve => pending.push({ token, answer: resolve }));
        return { success: token === "good", provider: "mock" };
      }
    });
    f2b.setCaptchaService(captcha);
    const settle = () => new Promise(resolve => setImmediate(resolve));
    const answer = async (token: string) => {
      await settle();
      pending.filter(entry => entry.token === token).forEach(entry => entry.answer());
      await settle();
    };
    return { tokens, answer };
  }

  /**
   * Call an operation from an address
   * @param f2b - the service
   * @param ip - client address
   * @param token - CAPTCHA token
   * @returns "allowed", or the message of the refusal
   */
  async attempt(f2b: Fail2BanService, ip: string, token?: string): Promise<string> {
    const http = new HttpContext(
      "test.webda.io",
      "POST",
      "/posts",
      "http",
      80,
      token ? { "x-captcha-token": token } : {}
    );
    http.setClientIp(ip);
    const context = await this.newWebContext(http);
    try {
      await f2b.guardBans(context, "Posts.Create", { probe: false });
      await f2b.guardOperation(context, "Posts.Create", {} as any, { probe: false });
      return "allowed";
    } catch (err) {
      return err.message;
    }
  }

  @test
  async parallelTokensCallTheProviderUpToTheLimit() {
    for (const duration of [60_000, 0]) {
      const { f2b } = await this.start();
      const { tokens, answer } = this.captchaOf(f2b);
      await f2b.ban("ip:203.0.113.40", duration, "test", "captcha");
      const calls = Promise.all(Array.from({ length: 200 }, () => this.attempt(f2b, "203.0.113.40", "bad")));
      while (tokens.length < 5) {
        await answer("none");
      }
      await answer("bad");
      // Any call the limit did not stop would wait for an answer
      await answer("bad");
      const results = await calls;
      assert.strictEqual(tokens.length, 5);
      assert.strictEqual(results.filter(result => /CAPTCHA verification required/.test(result)).length, 5);
      assert.strictEqual(results.filter(result => /temporarily blocked/.test(result)).length, 195);
      // The limit holds afterwards, for a good token too
      assert.match(await this.attempt(f2b, "203.0.113.40", "good"), /temporarily blocked/);
      // A new ban has its own attempts
      await f2b.unban("ip:203.0.113.40");
      await new Promise(resolve => setTimeout(resolve, 5));
      await f2b.ban("ip:203.0.113.40", duration, "test", "captcha");
      const solved = this.attempt(f2b, "203.0.113.40", "good");
      await answer("good");
      assert.strictEqual(await solved, "allowed");
    }
  }

  @test
  async aRefusedTokenDoesNotRestoreALiftedBan() {
    const { f2b } = await this.start();
    const { answer } = this.captchaOf(f2b);
    await f2b.ban("ip:203.0.113.41", 60_000, "test", "captcha");
    const bad = this.attempt(f2b, "203.0.113.41", "bad");
    await answer("none");
    const good = this.attempt(f2b, "203.0.113.41", "good");
    await answer("good");
    assert.strictEqual(await good, "allowed");
    await answer("bad");
    assert.match(await bad, /CAPTCHA verification required/);
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.41"), false);
  }

  @test
  async twoSolvedChallengesLiftTheBanOnce() {
    const { f2b } = await this.start();
    const { answer } = this.captchaOf(f2b);
    await f2b.ban("ip:203.0.113.43", 60_000, "test", "captcha");
    const calls = [1, 2].map(() => this.attempt(f2b, "203.0.113.43", "good"));
    await answer("good");
    assert.deepStrictEqual(await Promise.all(calls), ["allowed", "allowed"]);
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.43"), false);
  }

  @test
  async aSolvedChallengeLiftsOnlyTheBanItAnswers() {
    const { f2b } = await this.start();
    const { answer } = this.captchaOf(f2b);
    await f2b.ban("ip:203.0.113.42", 60_000, "test", "captcha");
    const good = this.attempt(f2b, "203.0.113.42", "good");
    await answer("none");
    // An operator bans the address while the provider checks the token
    await f2b.ban("ip:203.0.113.42", 0, "manual");
    await answer("good");
    assert.match(await good, /temporarily blocked \(manual\)/);
    assert.strictEqual((await f2b.getBan("ip:203.0.113.42"))?.reason, "manual");
  }

  /**
   * Bans in the store of the application, with a clock the test moves
   * @param shared - whether the store counts as visible to other processes
   * @param maxEntries - counters kept
   * @returns the storage
   */
  stored(shared: boolean = true, maxEntries?: number) {
    return new (class extends StoreFail2BanStorage {
      time = Date.now();

      /** @override */
      protected now(): number {
        return this.time;
      }

      /** @override */
      isProcessLocal(): boolean {
        return !shared && super.isProcessLocal();
      }

      /**
       * Counters of this process
       * @returns the number of counters kept in memory
       */
      inMemory(): number {
        return this.counters.size;
      }
    })(maxEntries);
  }

  @test
  async bansKeptInAStoreAreSharedByTheInstances() {
    const [first, second] = [this.stored(), this.stored()];
    const { f2b: server } = await this.start({ banStorage: "store" }, first);
    const { f2b: command } = await this.start({ banStorage: "store" }, second);
    await server.ban("ip:2001:db8::1", 60_000, "test", "captcha", 3);
    await server.ban("user:alice", 0);
    const bans = await command.listBans();
    assert.deepStrictEqual(bans.map(({ key, reason, action, strikes }) => [key, reason, action, strikes]).sort(), [
      ["ip:2001:db8::/64", "test", "captcha", 3],
      ["user:alice", "manual", "ban", 0]
    ]);
    assert.strictEqual((await command.getBan("user:alice"))?.expiresAt, undefined);
    // A key can hold a path: some stores name a file after the identifier
    assert.match(Fail2BanEntry.idOf("user:../alice"), /^[0-9a-f]{64}$/);
    // Nobody reaches them through the model
    assert.strictEqual(Fail2BanEntry.canAct(), "Fail2BanEntry is internal");
    assert.strictEqual(await command.statusCommand(), 0);
    assert.strictEqual(await command.unbanCommand("ip:2001:db8::2"), 0);
    assert.strictEqual(await server.isBanned("ip:2001:db8::1"), false);
    // Lifting what is not banned changes nothing
    assert.strictEqual(await command.unbanCommand("ip:2001:db8::2"), 0);
    await command.unban("ip:2001:db8::2");

    // A new ban replaces all of the previous one
    await server.ban("user:alice", 60_000, "temporary");
    assert.notStrictEqual((await command.getBan("user:alice"))?.expiresAt, undefined);
    await server.ban("user:alice", 0, "permanent");
    await server.ban("user:bob", 60_000);
    first.time += 61_000;
    second.time += 61_000;
    assert.strictEqual(await command.isBanned("user:bob"), false);
    assert.deepStrictEqual(
      (await command.listBans()).map(ban => ban.reason),
      ["permanent"]
    );
    // Expired bans leave the store with a later ban
    assert.strictEqual(await Fail2BanEntry.ref(Fail2BanEntry.idOf("user:bob") as any).exists(), true);
    await server.ban("user:carol", 600_000);
    assert.strictEqual(await Fail2BanEntry.ref(Fail2BanEntry.idOf("user:bob") as any).exists(), false);
    assert.strictEqual(await server.isBanned("user:alice"), true);
  }

  @test
  async strikesOfTheInstancesAddUp() {
    const instances = [this.stored(), this.stored(), this.stored()];
    const started: Awaited<ReturnType<Fail2BanHardeningTest["start"]>>[] = [];
    for (const storage of instances) {
      started.push(await this.start({ banStorage: "store" }, storage));
    }
    const fail = async (i: number, ip: string) =>
      (started[i % 3].f2b as any).reportAuthenticationFailure(await this.context("/login", ip));
    // 10 failures before a ban, whatever the instance that answers
    for (let i = 0; i < 9; i++) await fail(i, "203.0.113.80");
    assert.strictEqual(await started[0].f2b.isBanned("ip:203.0.113.80"), false);
    await fail(9, "203.0.113.80");
    assert.strictEqual(await started[2].f2b.isBanned("ip:203.0.113.80"), true);
    // Also at the same time
    await Promise.all(Array.from({ length: 9 }, (_, i) => fail(i, "203.0.113.81")));
    assert.strictEqual(await started[1].f2b.isBanned("ip:203.0.113.81"), false);
    await fail(9, "203.0.113.81");
    assert.strictEqual(await started[1].f2b.isBanned("ip:203.0.113.81"), true);
    // The tokens tried on a ban are counted together
    await started[0].f2b.ban("ip:203.0.113.83", 600_000, "test", "captcha");
    const ban = (await started[0].f2b.getBan("ip:203.0.113.83"))!;
    const counts: number[] = [];
    for (let i = 0; i < 6; i++) counts.push(await (started[i % 3].f2b as any).countCaptchaAttempt(ban, 1));
    assert.deepStrictEqual(counts, [1, 2, 3, 4, 5, 6]);
    assert.strictEqual(await (started[1].f2b as any).countCaptchaAttempt(ban, -1), 5);
    assert.strictEqual(await (started[2].f2b as any).countCaptchaAttempt(ban, 0), 5);
    // A window that ended starts again
    for (let i = 0; i < 9; i++) await fail(i, "203.0.113.82");
    instances.forEach(storage => (storage.time += 86_400_000));
    await fail(0, "203.0.113.82");
    assert.strictEqual(await started[1].f2b.isBanned("ip:203.0.113.82"), false);
    assert.deepStrictEqual(
      instances.map(storage => storage.inMemory()),
      [0, 0, 0]
    );
    assert.strictEqual(Fail2BanCounter.canAct(), "Fail2BanCounter is internal");
    // Nobody can compute which keys share a slot without the keys of the application
    const digest = createHash("sha256").update("ip:192.0.2.1").digest("hex");
    const owner = await Fail2BanCounter.ownerOf("ip:192.0.2.1");
    assert.match(owner, /^[0-9a-f]{64}$/);
    assert.notStrictEqual(owner, digest);
    assert.strictEqual(await Fail2BanCounter.ownerOf("ip:192.0.2.1"), owner);
  }

  @test
  async requestsThatDidNotFailAreNotWritten() {
    const storage = this.stored();
    const rule = { scope: "ip" as const, maxAttempts: 3, windowMs: 60_000, banDurationMs: 60_000 };
    const { f2b } = await this.start(
      {
        banStorage: "store",
        rules: [
          { ...rule, id: "rate", match: { countAllRequests: true, operations: ["Item\\.Get"] } },
          { ...rule, id: "both", match: { operations: ["Item\\.Get"] } },
          { ...rule, id: "status", match: { statusCodes: [200, 404] } },
          { ...rule, id: "missing", match: { statusCodes: [404] } },
          { ...rule, id: "code", match: { errorCodes: ["REFUSED"] } }
        ]
      },
      storage
    );
    const service: any = f2b;
    const stored = async () => (await Fail2BanCounter.query("")).results.length;
    const before = await stored();
    const context = await this.context("/items", "203.0.113.90", "Item.Get", 200);
    await service.guardOperation(context, "Item.Get", {}, { probe: false });
    await service.onOperationSuccess(context, "Item.Get");
    await service.onResult(await this.context("/items", "203.0.113.90", undefined, 200));
    assert.strictEqual(await stored(), before);
    assert.strictEqual(storage.inMemory(), 3);
    // The rules that count failures only are shared
    await service.onResult(await this.context("/items", "203.0.113.91", undefined, 404));
    assert.strictEqual(await stored(), before + 1);
    await service.onOperationFailure(context, "Item.Get", Object.assign(new Error("No"), { code: "REFUSED" }));
    assert.strictEqual(await stored(), before + 2);
    // A ban forgets the count in memory
    for (let i = 0; i < 3; i++) {
      await service.guardOperation(context, "Item.Get", {}, { probe: false }).catch(() => undefined);
    }
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.90"), true);
    // Nothing to report when both models are shared
    storage.countsAlone = () => false;
    await f2b.init();
  }

  @test
  async countersAreBoundedInTheStore() {
    for await (const counter of Fail2BanCounter.iterate("")) await counter.delete();
    const [one, two] = [this.stored(true, 1), this.stored(true, 1)];
    assert.strictEqual(await one.increment("a", 1, 1_000), 1);
    // The only slot is taken: the other keys are counted by each instance
    assert.strictEqual(await one.increment("b", 1, 1_000), 1);
    assert.strictEqual(await two.increment("b", 1, 1_000), 1);
    await two.resetCounter("b");
    assert.strictEqual(await two.increment("a", 1, 1_000), 2);
    assert.strictEqual((await Fail2BanCounter.query("")).results.length, 1);
    // Nothing to give back to a window that ended
    two.time += 2_000;
    assert.strictEqual(await two.increment("a", -1, 1_000), 0);
    assert.strictEqual(await two.increment("c", 1, 1_000), 1);
    // The counters that ended leave the store with the bans
    const last = this.stored(true, 1000);
    last.time += 86_400_000;
    await last.increment("d", 1, 1_000);
    assert.strictEqual((await Fail2BanCounter.query("")).results.length, 1);
    await last.resetCounter("d");
    await last.resetCounter("d");
    assert.strictEqual((await Fail2BanCounter.query("")).results.length, 0);
  }

  @test
  async countersWithoutTheStore() {
    const storage = this.stored();
    const repository = Fail2BanCounter.getRepository() as any;
    const { create, patch, incrementAttributes, delete: remove } = repository;
    const down = async () => {
      throw new Error("Store down");
    };
    const lost = async () => {
      throw new WebdaError.NotFound("Removed");
    };
    try {
      // Counted in memory while the store does not answer
      repository.create = down;
      assert.strictEqual(await storage.increment("down", 1, 60_000), 1);
      assert.strictEqual(await storage.increment("down", 1, 60_000), 2);
      repository.create = create;
      assert.strictEqual(await storage.increment("up", 1, 60_000), 1);
      repository.incrementAttributes = down;
      assert.strictEqual(await storage.increment("up", 1, 60_000), 1);
      // Reset by others each time
      let tries = 0;
      repository.incrementAttributes = () => (tries++, lost());
      assert.strictEqual(await storage.increment("up", 1, 60_000), 2);
      assert.strictEqual(tries, 10);
      // Not every store returns the new count
      repository.incrementAttributes = async (...args: any[]) => {
        await incrementAttributes.apply(repository, args);
      };
      assert.strictEqual(await storage.increment("up", 1, 60_000), 2);
      // A ban does not depend on the reset
      repository.delete = lost;
      await storage.resetCounter("up");
      repository.delete = down;
      await storage.resetCounter("up");
      assert.strictEqual(await storage.increment("up", 0, 60_000), 2);
    } finally {
      Object.assign(repository, { create, patch, incrementAttributes, delete: remove });
    }
  }

  @test
  async concurrentBansAndStoreErrors() {
    const { f2b } = await this.start({ banStorage: "store" }, this.stored());
    await Promise.all(Array.from({ length: 10 }, () => f2b.ban("ip:203.0.113.50", 60_000)));
    assert.strictEqual((await f2b.listBans()).filter(ban => ban.key === "ip:203.0.113.50").length, 1);

    const repository = Fail2BanEntry.getRepository() as any;
    const { create, iterate } = repository;
    try {
      repository.create = async () => {
        throw new Error("Store down");
      };
      await assert.rejects(() => f2b.ban("ip:203.0.113.51", 60_000), /Store down/);
    } finally {
      repository.create = create;
    }
    // Lifted by others at each write: it stays lifted
    const { patch } = repository;
    let writes = 0;
    try {
      repository.patch = async () => {
        writes++;
        throw new WebdaError.NotFound("Lifted");
      };
      await f2b.ban("ip:203.0.113.50", 60_000);
    } finally {
      repository.patch = patch;
    }
    assert.strictEqual(writes, 5);
    // The removal of the expired bans is only cleaning
    const storage = this.stored();
    f2b.setStorage(storage);
    try {
      repository.iterate = () => {
        throw new Error("Query refused");
      };
      await f2b.ban("ip:203.0.113.52", 60_000);
    } finally {
      repository.iterate = iterate;
    }
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.52"), true);
  }

  @test
  async commandsRefuseToActOnTheMemoryOfAnotherProcess() {
    const { f2b: memory } = await this.start();
    // The store of the test application is in memory too
    const { f2b: unmapped } = await this.start({ banStorage: "store" });
    const { f2b: unmappedToo } = await this.start({ banStorage: "store" }, this.stored(false));
    for (const f2b of [memory, unmapped, unmappedToo]) {
      await f2b.ban("ip:203.0.113.60", 60_000);
      assert.strictEqual(await f2b.statusCommand(), 1);
      assert.strictEqual(await f2b.banCommand("ip:203.0.113.61"), 1);
      assert.strictEqual(await f2b.unbanCommand("ip:203.0.113.60"), 1);
      assert.strictEqual(await f2b.isBanned("ip:203.0.113.60"), true);
      assert.strictEqual(await f2b.isBanned("ip:203.0.113.61"), false);
    }
  }

  @test
  async operatorsListAndLiftTheBansOfTheServer() {
    const call = async (operation: string, roles?: string[], input: any = {}) => {
      const context = new SimpleOperationContext();
      await context.init();
      // The roles are the ones the user has now, not the ones of its session
      registerUserResolver({ resolve: async id => <any>{ getRoles: () => id.split("|").slice(1) } });
      const userId = ["u1", ...(roles ?? [])].join("|");
      context.setSession(Object.assign(new Session(), roles ? { userId, roles: ["stale"] } : {}));
      context.setInput(Buffer.from(JSON.stringify(input)));
      await callOperation(context, operation);
      return context.getOutput();
    };
    const register = async (params: any) => {
      delete useInstanceStorage().operations["Fail2Ban.ListBans"];
      delete useInstanceStorage().operations["Fail2Ban.Unban"];
      const { f2b } = await this.start(params);
      useCore().getServices()["Fail2Ban"] = f2b;
      f2b.initOperations();
      return f2b;
    };
    for (const operatorPermission of [undefined, "", "  "]) {
      await register({ operatorPermission });
      assert.strictEqual(useInstanceStorage().operations["Fail2Ban.ListBans"], undefined);
      assert.strictEqual(useInstanceStorage().operations["Fail2Ban.Unban"], undefined);
    }
    const others = { ...useInstanceStorage().operations };
    useInstanceStorage().operations["Other.Unban"] = { service: "Other", method: "unban" } as any;
    const f2b = await register({ operatorPermission: "roles CONTAINS 'operator'" });
    assert.strictEqual(useInstanceStorage().operations["Other.Unban"].permission, undefined);
    delete useInstanceStorage().operations["Other.Unban"];
    assert.deepStrictEqual(
      Object.keys(useInstanceStorage().operations).filter(id => !others[id]),
      ["Fail2Ban.Unban", "Fail2Ban.ListBans"]
    );
    await f2b.ban("ip:203.0.113.70", 60_000);
    for (const roles of [undefined, [], ["user"]]) {
      await assert.rejects(() => call("Fail2Ban.ListBans", roles), WebdaError.Forbidden);
      await assert.rejects(() => call("Fail2Ban.Unban", roles, { key: "ip:203.0.113.70" }), WebdaError.Forbidden);
    }
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.70"), true);
    const listed = JSON.parse(String(await call("Fail2Ban.ListBans", ["operator"])));
    assert.deepStrictEqual(
      listed.bans.map((ban: any) => ban.key).filter((key: string) => key.endsWith(".70")),
      ["ip:203.0.113.70"]
    );
    await assert.rejects(() => call("Fail2Ban.Unban", ["operator"], {}), WebdaError.BadRequest);
    await call("Fail2Ban.Unban", ["operator"], { key: "ip:203.0.113.70" });
    assert.strictEqual(await f2b.isBanned("ip:203.0.113.70"), false);
    // A query that cannot be read lets nobody in
    await register({ operatorPermission: "roles CONTAINS" });
    await assert.rejects(() => call("Fail2Ban.ListBans", ["operator"]));
    registerUserResolver(undefined);
  }

  @test
  async aFullStorageDropsTheBanThatExpiresFirst() {
    const storage = new CacheFail2BanStorage(3);
    const ban = (key: string, expiresAt?: number) =>
      storage.setBan({ key, reason: "test", action: "ban", bannedAt: 0, strikes: 0, expiresAt });
    const later = Date.now() + 600_000;
    await ban("permanent");
    await ban("long", later + 2);
    await ban("short", later + 1);
    await ban("new", later + 3);
    const keys = async () => (await storage.listBans()).map(record => record.key).sort();
    assert.deepStrictEqual(await keys(), ["long", "new", "permanent"]);
    await ban("permanent2");
    await ban("permanent3");
    assert.deepStrictEqual(await keys(), ["permanent", "permanent2", "permanent3"]);
    await ban("permanent4");
    assert.deepStrictEqual(await keys(), ["permanent2", "permanent3", "permanent4"]);
  }

  @test
  translatedIPv4ClientsAreToldApart() {
    assert.strictEqual(groupAddress("64:ff9b::203.0.113.5", 64), "203.0.113.5");
    assert.strictEqual(groupAddress("64:ff9b::c000:0201", 48), "192.0.2.1");
    assert.strictEqual(groupAddress("64:ff9b::", 64), "0.0.0.0");
    assert.strictEqual(groupAddress("64:ff9b:0:1::1", 64), "64:ff9b:0:1::/64");
  }

  @test
  async aProviderWithoutVerdictDoesNotUseTheAttempts() {
    const unavailable = (errorCode: string) => async () => ({
      success: false,
      provider: "mock",
      errorCodes: [errorCode]
    });
    const outages: [string, () => Promise<any>][] = [
      [
        "throws",
        async () => {
          throw new Error("Provider down");
        }
      ],
      ...["network-error", "timeout", "http-503", "http-429", "internal-error"].map(
        code => [code, unavailable(code)] as [string, () => Promise<any>]
      )
    ];
    for (const [name, outage] of outages) {
      const { f2b } = await this.start();
      const ip = "203.0.113.80";
      let calls = 0;
      let answer: () => Promise<any> = outage;
      const captcha = new CaptchaService("CaptchaService", { provider: "mock" });
      captcha.resolve();
      captcha.registerProvider("mock", {
        name: "mock",
        verify: () => {
          calls++;
          return answer();
        }
      });
      f2b.setCaptchaService(captcha);
      await f2b.ban(`ip:${ip}`, 600_000, "test", "captcha");
      const internals = f2b as unknown as { captchaPausedUntil: number; captchaClientPauses: Map<string, number> };
      for (let i = 0; i < 10; i++) {
        internals.captchaClientPauses?.clear();
        assert.match(await this.attempt(f2b, ip, "good"), /CAPTCHA verification unavailable/, name);
        assert.ok(internals.captchaClientPauses.get(ip)! > 0, name);
      }
      assert.strictEqual(calls, 10, name);
      // During the pause nothing is sent to the provider, nor counted
      internals.captchaPausedUntil = Date.now() + 600_000;
      for (let i = 0; i < 10; i++) {
        assert.match(await this.attempt(f2b, ip, "good"), /CAPTCHA verification unavailable/, name);
      }
      assert.match(await this.attempt(f2b, ip), /CAPTCHA verification required/, name);
      assert.strictEqual(calls, 10, name);
      // Verdicts count, an unreadable request included
      internals.captchaPausedUntil = 0;
      internals.captchaClientPauses.clear();
      for (const code of ["invalid-input-response", "timeout-or-duplicate", "http-400", "bad"]) {
        answer = unavailable(code);
        assert.match(await this.attempt(f2b, ip, "bad"), /CAPTCHA verification required/, code);
      }
      answer = async () => ({ success: true, provider: "mock" });
      assert.strictEqual(await this.attempt(f2b, ip, "good"), "allowed", name);
    }
  }

  @test
  async anOutageKeepsTheParallelCallsBounded() {
    const { f2b } = await this.start();
    let calls = 0;
    const fail: (() => void)[] = [];
    const captcha = new CaptchaService("CaptchaService", { provider: "mock" });
    captcha.resolve();
    captcha.registerProvider("mock", {
      name: "mock",
      verify: () => {
        calls++;
        return new Promise((_, reject) => fail.push(() => reject(new Error("Provider down"))));
      }
    });
    f2b.setCaptchaService(captcha);
    await f2b.ban("ip:203.0.113.81", 600_000, "test", "captcha");
    const all = Promise.all(Array.from({ length: 50 }, () => this.attempt(f2b, "203.0.113.81", "good")));
    while (calls < 5) {
      await new Promise(resolve => setImmediate(resolve));
    }
    await new Promise(resolve => setImmediate(resolve));
    fail.forEach(reject => reject());
    const results = await all;
    assert.strictEqual(calls, 5);
    assert.strictEqual(results.filter(result => /unavailable/.test(result)).length, 5);
  }

  @test
  async aBanSetWhileItIsLiftedDoesNotFail() {
    const instances = [];
    for (let i = 0; i < 2; i++) {
      instances.push((await this.start({ banStorage: "store" }, this.stored())).f2b);
    }
    for (let i = 0; i < 50; i++) {
      await Promise.all(instances.flatMap(f2b => [f2b.ban("ip:203.0.113.82", 600_000), f2b.unban("ip:203.0.113.82")]));
    }
    await instances[0].ban("ip:203.0.113.82", 600_000);
    assert.strictEqual(await instances[1].isBanned("ip:203.0.113.82"), true);
  }

  @test
  theBansAreNotExposedByTheDomain() {
    assert.strictEqual(isModelRestricted(Fail2BanEntry), true);
  }

  /**
   * Start a service whose CAPTCHA provider answers as the token says: "good", "bad", or no verdict
   * @param params - parameters of the service
   * @returns the service and the tokens the provider received
   */
  async startWithProvider(params: any = {}) {
    const { f2b } = await this.start(params);
    const tokens: string[] = [];
    const captcha = new CaptchaService("CaptchaService", CaptchaService.createConfiguration({ provider: "mock" }));
    captcha.resolve();
    captcha.registerProvider("mock", {
      name: "mock",
      async verify(token) {
        tokens.push(token);
        if (token !== "good" && token !== "bad") {
          throw new Error("Provider down");
        }
        return { success: token === "good", provider: "mock" };
      }
    });
    f2b.setCaptchaService(captcha);
    return { f2b, tokens };
  }

  @test
  async oneClientCannotCloseTheCaptchaForTheOthers() {
    const { f2b, tokens } = await this.startWithProvider();
    const internals = f2b as unknown as { captchaPausedUntil: number; captchaClientPauses: Map<string, number> };
    const attacker = "203.0.113.90";
    await f2b.ban(`ip:${attacker}`, 600_000, "test", "captcha");
    for (let i = 0; i < 20; i++) {
      internals.captchaClientPauses?.clear();
      assert.match(await this.attempt(f2b, attacker, "fail"), /unavailable/);
      const ip = `198.51.100.${i + 1}`;
      await f2b.ban(`ip:${ip}`, 600_000, "test", "captcha");
      assert.strictEqual(await this.attempt(f2b, ip, "good"), "allowed");
    }
    // Its own calls pause
    internals.captchaClientPauses.set(attacker, Date.now() + 600_000);
    const sent = tokens.length;
    assert.match(await this.attempt(f2b, attacker, "good"), /unavailable/);
    assert.strictEqual(tokens.length, sent);
  }

  @test
  async failuresOfSeveralClientsInARowPauseEverybody() {
    const { f2b, tokens } = await this.startWithProvider();
    const internals = f2b as unknown as { captchaPausedUntil: number; captchaClientPauses: Map<string, number> };
    const ips = [1, 2, 3, 4, 5].map(i => `203.0.113.${100 + i}`);
    for (const ip of ips) {
      await f2b.ban(`ip:${ip}`, 600_000, "test", "captcha");
    }
    const fail = async (ip: string) => {
      internals.captchaClientPauses?.clear();
      assert.match(await this.attempt(f2b, ip, "fail"), /unavailable/);
    };
    // The same clients again are not other clients, and a verdict starts the count again
    for (const ip of [ips[0], ips[1], ips[0], ips[1]]) await fail(ip);
    assert.strictEqual(internals.captchaPausedUntil, 0);
    assert.match(await this.attempt(f2b, ips[3], "bad"), /required/);
    await fail(ips[2]);
    await fail(ips[0]);
    assert.strictEqual(internals.captchaPausedUntil, 0);
    await fail(ips[1]);
    assert.ok(internals.captchaPausedUntil > 0);
    internals.captchaPausedUntil = Date.now() + 600_000;
    const sent = tokens.length;
    assert.match(await this.attempt(f2b, ips[4], "good"), /unavailable/);
    assert.strictEqual(tokens.length, sent);
    // Once it is over, one client alone does not start it again
    internals.captchaPausedUntil = 0;
    for (let i = 0; i < 5; i++) await fail(ips[0]);
    assert.strictEqual(internals.captchaPausedUntil, 0);
  }

  @test
  async aVerdictEndsTheSharedPause() {
    const { f2b } = await this.start();
    const { answer } = this.captchaOf(f2b);
    const internals = f2b as unknown as { captchaPausedUntil: number };
    await f2b.ban("ip:203.0.113.110", 600_000, "test", "captcha");
    // Sent before the pause, answered during it
    const call = this.attempt(f2b, "203.0.113.110", "bad");
    await answer("none");
    internals.captchaPausedUntil = Date.now() + 600_000;
    await answer("bad");
    assert.match(await call, /required/);
    assert.strictEqual(internals.captchaPausedUntil, 0);
  }

  @test
  async thePausesOfTheClientsAreBounded() {
    const { f2b } = await this.startWithProvider({ maxCacheEntries: 3 });
    const internals = f2b as unknown as { captchaPausedUntil: number; captchaClientPauses: Map<string, number> };
    internals.captchaClientPauses?.set("expired", 1);
    for (let i = 1; i <= 6; i++) {
      internals.captchaPausedUntil = 0;
      await f2b.ban(`ip:203.0.113.${120 + i}`, 600_000, "test", "captcha");
      assert.match(await this.attempt(f2b, `203.0.113.${120 + i}`, "fail"), /unavailable/);
      assert.strictEqual(internals.captchaClientPauses.has("expired"), false);
      assert.ok(internals.captchaClientPauses.size <= 3);
    }
    // A caller without address is told apart by the key of its ban
    f2b.setKeyExtractor("device", () => "d1");
    await f2b.ban("device:d1", 600_000, "test", "captcha");
    internals.captchaPausedUntil = 0;
    const context = new SimpleOperationContext();
    await context.init();
    await assert.rejects(
      () => f2b.guardOperation(context, "Posts.Create", {} as any, { probe: false, input: { captchaToken: "fail" } }),
      /unavailable/
    );
    assert.strictEqual(internals.captchaClientPauses.has("device:d1"), true);
  }

  @test
  async aTokenThatIsNotOneIsRefusedAndCountedWithoutTheProvider() {
    const { f2b, tokens } = await this.startWithProvider();
    const internals = f2b as unknown as { captchaPausedUntil: number };
    const attempt = async (ip: string, captchaToken: any) => {
      const http = new HttpContext("test.webda.io", "POST", "/posts");
      http.setClientIp(ip);
      const context = await this.newWebContext(http);
      return f2b
        .guardOperation(context, "Posts.Create", {} as any, { probe: false, input: { captchaToken } })
        .then(String, err => err.message);
    };
    let last = 130;
    for (const token of ["x".repeat(10_001), 12, { a: 1 }, ["good"], true]) {
      const ip = `203.0.113.${last++}`;
      await f2b.ban(`ip:${ip}`, 600_000, "test", "captcha");
      // A pause does not hide them, and they are not a verdict that ends it
      const pause = Date.now() + 600_000;
      for (let i = 0; i < 5; i++) {
        internals.captchaPausedUntil = i % 2 ? pause : 0;
        assert.match(await attempt(ip, token), /CAPTCHA verification required/);
        assert.strictEqual(internals.captchaPausedUntil, i % 2 ? pause : 0);
      }
      internals.captchaPausedUntil = 0;
      assert.match(await attempt(ip, "good"), /temporarily blocked/);
    }
    assert.deepStrictEqual(tokens, []);
    // At the limit it is sent, and an empty value is no token
    await f2b.ban("ip:203.0.113.150", 600_000, "test", "captcha");
    for (const token of [null, "", " "]) {
      for (let i = 0; i < 6; i++) assert.match(await attempt("203.0.113.150", token), /required/);
    }
    assert.match(await attempt("203.0.113.150", "x".repeat(10_000)), /unavailable/);
    assert.strictEqual(tokens.length, 1);
  }
}
