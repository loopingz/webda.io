import { suite, test } from "@webda/test";
import { WebContext, WebdaError, useWorkerOutput } from "@webda/core";
import { vi } from "vitest";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import * as assert from "assert";
import { ApiKey } from "./apikey.model.js";
import { matchesKeyPattern, MAX_PATTERNS, useKeyPattern } from "./credentials.js";
const KEY = {
  __secret: "the-secret",
  algorithm: "sha256",
  permissions: { GET: ["^path$"], PUT: ["/path/to/the/valhalla"] },
  origins: ["http://localhost:18080", "regexp://(http|https)://test\\.webda\\.io"],
  uuid: "the-uuid"
};

@suite
class ApiKeyTest extends WebdaApplicationTest {
  context: WebContext;
  apikey: ApiKey;

  /**
   * Register the hawk model from sources
   * @param app - the test application
   */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    // Use the sources class with the compiled metadata
    app.addModel("Webda/ApiKey", ApiKey, app.getModel("Webda/ApiKey").Metadata);
    ApiKey.registerSerializer(true, "Webda/ApiKey");
  }

  async beforeEach() {
    await super.beforeEach();
    this.context = <WebContext>await this.newContext();
    await this.context.newSession();
    this.apikey = new ApiKey();
  }

  @test
  suppliedSecretsAreConsumedAndValidated() {
    Reflect.set(this.apikey, "secret", "a".repeat(32));
    assert.strictEqual(this.apikey.generateSecret(), "a".repeat(32));
    assert.strictEqual(Reflect.has(this.apikey, "secret"), false);
    Reflect.set(this.apikey, "secret", 123);
    assert.throws(() => this.apikey.generateSecret(), WebdaError.BadRequest);
  }

  @test
  unlistedOptionsAreDenied() {
    this.apikey.load({ ...KEY, origins: undefined } as any, true);
    this.getExecutor(this.context, "test.webda.io", "OPTIONS", "/path");
    assert.strictEqual(this.apikey.canRequest(this.context), false);
  }

  @test
  toHawkCredentials() {
    this.apikey.load({ __secret: "bouzouf", uuid: "plop" }, true);
    const credentials = this.apikey.toHawkCredentials();
    assert.strictEqual(credentials.algorithm, "sha256", "Should default to sha256 algorithm");
    assert.strictEqual(credentials.key, "bouzouf", "Key should equal to hidden value __secret");
  }

  @test
  toHawkCredentialsWithAlgorithm() {
    this.apikey.load({ __secret: "bouzouf", uuid: "plop", algorithm: "md5" }, true);
    const credentials = this.apikey.toHawkCredentials();
    assert.strictEqual(credentials.algorithm, "md5", "Should use specified algorithm");
    assert.strictEqual(credentials.key, "bouzouf", "Key should equal to hidden value __secret");
  }

  @test
  checkOrigin() {
    this.apikey.load(<any>KEY, true);

    this.getExecutor(this.context, "test.webda.io", "PUT", "/origins", {}, { origin: "https://test.webda.io" });
    assert.ok(this.apikey.checkOrigin(this.context.getHttpContext()), "remotehost should be granted");

    this.getExecutor(this.context, "test.webda.io", "PUT", "/origins", {}, { origin: "http://localhost:18080" });
    assert.ok(this.apikey.checkOrigin(this.context.getHttpContext()), "localhost should be granted");

    this.getExecutor(this.context, "test.webda.io", "PUT", "/origins", {}, { origin: "https://localhost:18080" });
    assert.ok(!this.apikey.canRequest(this.context), "localhost https should be refused");
  }

  @test
  anExactOriginIsNotAPattern() {
    this.apikey.load(<any>{ ...KEY, origins: ["https://app.example.com"] }, true);
    this.getExecutor(this.context, "test.webda.io", "PUT", "/origins", {}, { origin: "https://app.example.com" });
    assert.strictEqual(this.apikey.checkOrigin(this.context.getHttpContext()), true);
    // The dots of an origin are dots
    this.getExecutor(this.context, "test.webda.io", "PUT", "/origins", {}, { origin: "https://appxexample.com" });
    assert.strictEqual(this.apikey.checkOrigin(this.context.getHttpContext()), false);
  }

  @test
  anIPv6AddressOfTheWhitelistIsOneAddress() {
    this.apikey.load(<any>{ ...KEY, origins: undefined, permissions: undefined, whitelist: ["2001:db8::1"] }, true);
    this.getExecutor(this.context, "test.webda.io", "GET", "/path");
    this.context.getHttpContext().setClientIp("2001:db8::1");
    assert.strictEqual(this.apikey.canRequest(this.context), true);
    // The same /32, another address
    this.context.getHttpContext().setClientIp("2001:db8::2");
    assert.strictEqual(this.apikey.canRequest(this.context), false);
  }

  @test
  checkWhitelist() {
    this.apikey.load(
      <any>{
        ...KEY,
        whitelist: ["127.0.0.1", "10.0.0.0/16"],
        origins: undefined
      },
      true
    );

    this.getExecutor(this.context, "test.webda.io", "PUT", "/path/to/the/valhalla");
    this.context.getHttpContext().setClientIp("127.0.0.1");
    assert.ok(this.apikey.canRequest(this.context), "remotehost should be granted");
    this.context.getHttpContext().setClientIp("127.0.0.2");
    assert.ok(!this.apikey.canRequest(this.context), "127.0.0.2 should not be granted");
    this.context.getHttpContext().setClientIp("10.0.0.1");
    assert.ok(this.apikey.canRequest(this.context), "10.0.0.1 should be granted");
    this.context.getHttpContext().setClientIp("10.1.0.1");
    assert.ok(!this.apikey.canRequest(this.context), "10.1.0.1 should not be granted");
  }

  @test
  canRequestNoOrigin() {
    this.apikey.load(<any>{ ...KEY, origins: undefined }, true);

    this.getExecutor(this.context, "test.webda.io", "POST", "/path");
    assert.ok(!this.apikey.canRequest(this.context), "POST should be false");

    this.getExecutor(this.context, "test.webda.io", "PATCH", "/path/to/inferno");
    assert.ok(!this.apikey.canRequest(this.context), "inferno should be false");

    this.getExecutor(this.context, "test.webda.io", "GET", "/path/to/the/valhalla");
    assert.ok(!this.apikey.canRequest(this.context), "valhalla GET should be false");

    this.getExecutor(this.context, "test.webda.io", "PUT", "/path/to/the/valhalla");
    assert.ok(this.apikey.canRequest(this.context), "valhalla PUT should be granted");
  }

  @test
  canRequestNoPermissions() {
    this.apikey.load({ ...KEY, origins: undefined, permissions: undefined }, true);

    this.getExecutor(this.context, "test.webda.io", "GET", "/path/to/the/valhalla");
    assert.ok(this.apikey.canRequest(this.context), "no permissions should be true");
  }

  @test
  restrictionsAreCheckedWhenWritten() {
    // What an origin, an address or a route pattern looks like, among them what a check on the text refused
    ApiKey.checkRestrictions({
      origins: [
        "https://app.example.com",
        "http://localhost:18080",
        "regexp://https://([a-z0-9-]+\\.)*example\\.com(:\\d+)?",
        "regexp://https?://(\\d{1,3}\\.){3}\\d{1,3}"
      ],
      permissions: {
        GET: ["/api/v\\d+/users/[^/]+/posts/[^/]+/comments/[^/]+", "(a|aa)+", "(a+)*", ".*.*.*.*x"],
        POST: []
      },
      whitelist: ["127.0.0.1", "10.0.0.0/16", "2001:db8::1", "2001:db8::/32"]
    });
    ApiKey.checkRestrictions({});
    ApiKey.checkRestrictions({ origins: null, permissions: null, whitelist: null });
    ApiKey.checkRestrictions(undefined as any);
    for (const [data, reason] of [
      [{ origins: "https://app.example.com" }, /origins must be a list of strings/],
      [{ origins: [12] }, /origins must be a list of strings/],
      [{ origins: new Array(MAX_PATTERNS + 1).fill("https://app.example.com") }, /origins has more than 16 entries/],
      [{ origins: ["https://app.example.com/"] }, /'https:\/\/app.example.com\/' is not an origin as browsers send it/],
      [{ origins: ["https://.*\\.example\\.com"] }, /prefix a regular expression with regexp:\/\//],
      [{ origins: ["app.example.com"] }, /is not an origin/],
      [{ origins: ["regexp://(unclosed"] }, /origins: Missing '\)'/],
      [{ origins: ["regexp://(a)\\1"] }, /origins: '\\1' is not supported/],
      [{ origins: [`regexp://${"a".repeat(513)}`] }, /origins: A pattern has at most 512 characters/],
      [{ permissions: ["/path"] }, /permissions must be an object/],
      [{ permissions: "GET" }, /permissions must be an object/],
      [{ permissions: { TRACE: ["/path"] } }, /unknown method 'TRACE'/],
      [{ permissions: { GET: "/path" } }, /permissions.GET must be a list of strings/],
      [{ permissions: { GET: new Array(MAX_PATTERNS + 1).fill("/path") } }, /permissions.GET has more than 16/],
      [{ permissions: { GET: [".{0,512}.{0,512}.{0,512}.{0,512}x"] } }, /permissions.GET: .* is too large/],
      [{ permissions: { GET: ["a(?=b)"] } }, /Lookahead and lookbehind are not supported/],
      [{ whitelist: "127.0.0.1" }, /whitelist must be a list of strings/],
      [{ whitelist: [12] }, /whitelist must be a list of strings/],
      [{ whitelist: ["localhost"] }, /whitelist: 'localhost' is not an address nor a subnet/]
    ] as [any, RegExp][]) {
      assert.throws(
        () => ApiKey.checkRestrictions(data),
        (err: Error) => err instanceof WebdaError.BadRequest && reason.test(err.message),
        JSON.stringify(data).substring(0, 60)
      );
    }
  }

  @test
  aPatternIsEvaluatedInBoundedTime() {
    // Hours with a backtracking engine, and the first three were accepted by a check on the text of the pattern
    for (const [pattern, value] of [
      [".{0,400}.{0,400}.{0,150}x", "a".repeat(2048)],
      [".*.*.*x", "a".repeat(2048)],
      ["(a|aa)+", `${"a".repeat(2047)}!`],
      ["([a-z0-9-]+\\.?)+example\\.com", "a".repeat(2048)]
    ]) {
      ApiKey.checkRestrictions({ permissions: { GET: [pattern] } });
      const started = Date.now();
      assert.strictEqual(matchesKeyPattern(pattern, value), false, pattern);
      assert.ok(Date.now() - started < 500, `${pattern} took ${Date.now() - started}ms`);
    }
    // A URL longer than the former limit of 512 characters is tested, a value too long to be one is not
    assert.strictEqual(useKeyPattern("/files/.*")!.test(`/files/${"a".repeat(1500)}`), true);
    assert.strictEqual(useKeyPattern("/files/.*")!.test(`/files/${"a".repeat(2048)}`), false);
  }

  @test
  aPatternThatCostsTooMuchOnARequestDoesNotMatch() {
    const logs: string[] = [];
    const output = vi
      .spyOn(Object.getPrototypeOf(useWorkerOutput()), "log")
      .mockImplementation((level: any, ...args: any[]) => {
        if (level === "WARN") logs.push(args.join(" "));
      });
    const url = `/${"a".repeat(2000)}`;
    const costly = "([/a]*){660}b";
    try {
      // Accepted: what it costs depends on the request
      ApiKey.checkRestrictions({ permissions: { PUT: [costly] }, origins: [`regexp://${costly}`] });
      this.apikey.load({ ...KEY, permissions: { PUT: [costly, "/a+"] }, origins: undefined } as any, true);
      this.getExecutor(this.context, "test.webda.io", "PUT", url);
      assert.strictEqual(this.apikey.canRequest(this.context), true);
      this.apikey.load({ ...KEY, permissions: { PUT: [costly] }, origins: undefined } as any, true);
      assert.strictEqual(this.apikey.canRequest(this.context), false);
      // A short URL costs it little
      this.getExecutor(this.context, "test.webda.io", "PUT", "/aab");
      assert.strictEqual(this.apikey.canRequest(this.context), true);
      // An origin is given fewer steps than a URL
      this.apikey.load({ ...KEY, permissions: undefined, origins: [`regexp://${costly}`] } as any, true);
      this.getExecutor(this.context, "test.webda.io", "PUT", "/", {}, { origin: "a".repeat(100) });
      assert.strictEqual(this.apikey.canRequest(this.context), false);
      assert.strictEqual(matchesKeyPattern(costly, "a".repeat(100)), false);
      this.getExecutor(this.context, "test.webda.io", "PUT", "/", {}, { origin: "a".repeat(100) + "b" });
      assert.strictEqual(this.apikey.canRequest(this.context), false);
      assert.strictEqual(matchesKeyPattern(costly, "a".repeat(100) + "b"), true);
      this.getExecutor(this.context, "test.webda.io", "PUT", "/", {}, { origin: "ab" });
      assert.strictEqual(this.apikey.canRequest(this.context), true);
    } finally {
      output.mockRestore();
    }
    assert.strictEqual(logs.filter(log => log.includes("costs too much on a request")).length, 1, logs.join("\n"));
    assert.match(logs.join("\n"), /needs more than 1000000 steps on a value of 2001 characters/);
    // What is not a test given up is not hidden
    const failing = vi.spyOn(useKeyPattern("/failing")!, "test").mockImplementation(() => {
      throw new Error("Unexpected");
    });
    try {
      assert.throws(() => matchesKeyPattern("/failing", "/failing"), /Unexpected/);
    } finally {
      failing.mockRestore();
    }
  }

  @test
  aStoredPatternThatIsRefusedIsReportedOnce() {
    const logs: string[] = [];
    const output = vi
      .spyOn(Object.getPrototypeOf(useWorkerOutput()), "log")
      .mockImplementation((level: any, ...args: any[]) => {
        if (level === "WARN") logs.push(args.join(" "));
      });
    try {
      // Stored by a former version, that did not check it
      this.apikey.load({ ...KEY, permissions: { PUT: ["(stored)\\1", "/path"] }, origins: undefined } as any, true);
      this.getExecutor(this.context, "test.webda.io", "PUT", "/path");
      assert.strictEqual(this.apikey.canRequest(this.context), true);
      assert.strictEqual(this.apikey.canRequest(this.context), true);
      this.getExecutor(this.context, "test.webda.io", "PUT", "/stored");
      assert.strictEqual(this.apikey.canRequest(this.context), false);
    } finally {
      output.mockRestore();
    }
    assert.strictEqual(logs.filter(log => log.includes("'\\1' is not supported")).length, 1, logs.join("\n"));
    // Patterns of deleted keys are not kept for ever
    for (let i = 0; i <= 10_000; i++) useKeyPattern(`/kept/${i}`);
    assert.strictEqual(useKeyPattern("/kept/10000")!.test("/kept/10000"), true);
  }

  @test
  async canAct() {
    const key = new ApiKey();
    key.uuid = "origins";
    assert.strictEqual(typeof (await key.canAct(this.context, "get")), "string");
    // By default key should be on a owner model
    key.uuid = "other";
    this.context.getSession().login("me", "test");
    assert.strictEqual(typeof (await key.canAct(this.context, "get")), "string");
    key.setOwner("me");
    assert.strictEqual(await key.canAct(this.context, "get"), true);
    await key.canAct(this.context, "create");
    assert.notStrictEqual(key["__secret"], undefined);
    key["__secret"] = "";
    key["secret"] = "test";
    await assert.rejects(() => key.canAct(this.context, "create"), WebdaError.BadRequest);
  }
}
