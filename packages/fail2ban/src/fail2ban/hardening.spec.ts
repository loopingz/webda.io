import { suite, test } from "@webda/test";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { HttpContext, OperationContext, Service, WebdaError, emitCoreEvent, useCore } from "@webda/core";
import * as assert from "node:assert";
import { CaptchaService } from "../captcha/captcha.service.js";
import { DEFAULT_FAIL2BAN_RULES, Fail2BanService, NOT_FOUND_SCAN_RULE } from "./fail2ban.service.js";
import { CacheFail2BanStorage, groupAddress } from "./types.js";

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
    assert.strictEqual((await f2b.getBan(`ip:${ip}`))?.captchaFailures, 2);
  }
}
