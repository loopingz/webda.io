// organize-imports-ignore
import { suite, test } from "@webda/test";
import { vi } from "vitest";
import {
  createModel,
  HttpContext,
  HttpMethodType,
  installConfigurationFactories,
  registerUserResolver,
  SafeRegExp,
  useCrypto,
  useDynamicService,
  useRegistry,
  useRouter,
  WebContext,
  WebdaError
} from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { changeParameters } from "@webda/core/lib/test/index.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import * as assert from "assert";
import * as Hawk from "hawk";
import { ApiKey } from "./apikey.model.js";
import { useKeyPattern } from "./credentials.js";
import { HawkService, HawkServiceParameters } from "./hawk.service.js";
import { HawkNonce } from "./hawknonce.model.js";

@suite
class HawkServiceTest extends WebdaApplicationTest {
  service: HawkService;
  context: WebContext;
  key: ApiKey;
  fakeCredentials: any;

  /**
   * Register the hawk model and service from sources
   * @param app - the test application
   */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    // Use the sources class with the compiled metadata
    app.addModel("Webda/ApiKey", ApiKey, app.getModel("Webda/ApiKey").Metadata);
    ApiKey.registerSerializer(true, "Webda/ApiKey");
    app.addModel("Webda/HawkNonce", HawkNonce, app.getModel("Webda/HawkNonce").Metadata);
    HawkNonce.registerSerializer(true, "Webda/HawkNonce");
    installConfigurationFactories(HawkService, HawkServiceParameters);
    app.addModda("Webda/Hawk", HawkService);
  }

  async beforeEach() {
    await super.beforeEach();
    this.service = useDynamicService<HawkService>("HawkService");
    assert.notStrictEqual(this.service, undefined);
    this.context = <WebContext>await this.newContext();
    await this.context.newSession();
    if (await ApiKey.ref("mykey").exists()) {
      await ApiKey.ref("mykey").delete();
    }
    this.key = await ApiKey.ref("mykey").create({
      __secret: "randomSecret"
    } as any);
    this.fakeCredentials = {
      id: "dh37fgj492je",
      key: "werxhqb98rpaxn39848xrunpaw3489ruxnpa98w4rxn",
      algorithm: "sha256"
    };
  }

  /**
   * Bypass the protected attribute of the router for testing purpose
   * @param ctx - the context
   * @returns the CORS result
   */
  async checkRequest(ctx) {
    // @ts-ignore
    return useRouter().checkCORSRequest(ctx);
  }

  @test
  async noSignature() {
    // Check no API
    assert.strictEqual(
      await this.checkRequest(this.context),
      false,
      "Should refuse without CSRF token nor Authorization"
    );
  }

  @test
  async otherAuthorizationSignature() {
    const logs = [];
    this.service.log = (...args) => {
      logs.push(args);
    };
    // @ts-ignore
    this.context.getHttpContext().getHeaders()["authorization"] = "This is mine";
    // Check no API
    assert.strictEqual(
      await this.checkRequest(this.context),
      false,
      "Should refuse without unknown Authorization header"
    );
    // Should not contains any logs
    assert.strictEqual(logs.length, 0, "Should be silently ignored");
  }

  @test
  async unknownApiKey() {
    const { header, artifacts } = Hawk.client.header("http://test.webda.io/", "GET", {
      payload: JSON.stringify({}),
      credentials: this.fakeCredentials
    });
    // @ts-ignore
    this.context.getHttpContext().getHeaders()["host"] = "test.webda.io";
    // @ts-ignore
    this.context.getHttpContext().getHeaders()["authorization"] = header;
    await assert.rejects(
      () => this.checkRequest(this.context),
      WebdaError.Forbidden,
      "Should refuse with error as Authorization is using an unknown key"
    );
  }

  @test
  async wrongUrlWithSignature() {
    const { header, artifacts } = Hawk.client.header("http://test.webda.io/test", "GET", {
      credentials: this.key.toHawkCredentials()
    });
    // @ts-ignore
    this.context.getHttpContext().getHeaders()["host"] = "test.webda.io";
    // @ts-ignore
    this.context.getHttpContext().getHeaders()["authorization"] = header;
    await assert.rejects(
      () => this.checkRequest(this.context),
      WebdaError.Forbidden
      //"Should refuse as signed URL is different from requested URL"
    );
  }

  @test
  async malformedAuthorizationHeader() {
    // @ts-ignore
    this.context.getHttpContext().getHeaders()["authorization"] = "notatrueheader";
    assert.strictEqual(
      await this.checkRequest(this.context),
      false,
      "Should refuse without errors as Authorization is malformed"
    );
  }

  @test
  async validSignature() {
    // The test context carries a "{}" body: its hash must be signed
    const { header, artifacts } = Hawk.client.header("http://test.webda.io/", "GET", {
      credentials: this.key.toHawkCredentials(),
      payload: "{}"
    });
    // @ts-ignore
    this.context.getHttpContext().getHeaders()["host"] = "test.webda.io";
    // @ts-ignore
    this.context.getHttpContext().getHeaders()["authorization"] = header;
    assert.strictEqual(await this.checkRequest(this.context), true, "Should accept as signature valid");
    const body = JSON.stringify({ fake: "answer" });
    this.context.write(body);
    this.service.signResponse(this.context);
    assert.strictEqual(
      this.context.getResponseHeaders()["Server-Authorization"] !== null,
      true,
      "Server-Authorization should be set"
    );
    // Verify the server signature
    const isValid = Hawk.client.authenticate(
      {
        headers: {
          "server-authorization": this.context.getResponseHeaders()["Server-Authorization"],
          "content-type": "application/json"
        }
      },
      this.key.toHawkCredentials(),
      artifacts,
      {
        payload: this.context.getResponseBody(),
        contentType: "application/json",
        required: true
      }
    );
    assert.strictEqual(isValid !== undefined, true, "Server-Authorization should be sent and correct");
    // Verify that modified answers would generate an invalid signature
    assert.throws(
      Hawk.client.authenticate.bind(
        Hawk.client.authenticate,
        {
          headers: {
            "server-authorization": this.context.getResponseHeaders()["Server-Authorization"],
            "content-type": "application/json"
          }
        },
        this.key.toHawkCredentials(),
        artifacts,
        {
          payload: this.context.getResponseBody() + "n",
          contentType: "application/json",
          required: true
        }
      ),
      /^Error: Bad response payload mac$/
    );
    // Test for 100% code coverage - empty hawk context to generate failure in the server-authorization
    this.context.setExtension("hawk", { artifacts: {}, credentials: {} });
    this.service.signResponse(this.context);
    this.context.setExtension("hawk", undefined);
    this.service.signResponse(this.context);
    this.context.hasFlushedHeaders = () => true;
    this.service.signResponse(this.context);
  }

  async doValidRequest(url = "/", method: HttpMethodType = "GET", headers = {}) {
    this.context = await this.newContext();
    await this.context.newSession();
    const { header, artifacts } = Hawk.client.header(`http://test.webda.io${url}`, method, {
      credentials: this.key.toHawkCredentials()
    });
    this.context.setHttpContext(
      new HttpContext("test.webda.io", method, url, "http", 80, {
        host: "test.webda.io",
        authorization: header
      })
    );
    for (const k in headers) {
      // @ts-ignore
      this.context.getHttpContext().getHeaders()[k] = headers[k];
    }
    return await this.checkRequest(this.context);
  }

  /**
   * Build a context for a Hawk signed request, optionally with a body
   * @param options - request options
   * @returns the context and the client artifacts
   */
  async signedContext(
    options: {
      url?: string;
      method?: HttpMethodType;
      signedPayload?: string;
      body?: string;
      contentType?: string;
      header?: string;
    } = {}
  ) {
    const { url = "/", method = "POST", signedPayload, body, contentType = "application/json" } = options;
    const signed =
      options.header === undefined
        ? Hawk.client.header(`http://test.webda.io${url}`, method, {
            credentials: this.key.toHawkCredentials(),
            ...(signedPayload !== undefined ? { payload: signedPayload, contentType } : {})
          })
        : { header: options.header, artifacts: undefined };
    const context = await this.newContext();
    await context.newSession();
    const http = new HttpContext("test.webda.io", method, url, "http", 80, {
      host: "test.webda.io",
      authorization: signed.header,
      "content-type": contentType
    });
    if (body !== undefined) {
      http.setBody(body);
    }
    context.setHttpContext(http);
    return { context, header: signed.header, artifacts: signed.artifacts };
  }

  @test
  async signedBodyAccepted() {
    const body = JSON.stringify({ amount: 10 });
    const { context } = await this.signedContext({ signedPayload: body, body });
    assert.strictEqual(context.getExtension("explicitCredentials"), undefined);
    assert.strictEqual(await this.checkRequest(context), true);
    // Reported to the router: a request signed with an API key needs no Origin check
    assert.strictEqual(context.getExtension("explicitCredentials"), true);
  }

  @test
  async tamperedBodyRejected() {
    const { context } = await this.signedContext({
      signedPayload: JSON.stringify({ amount: 10 }),
      body: JSON.stringify({ amount: 10000 })
    });
    await assert.rejects(() => this.checkRequest(context), WebdaError.Forbidden);
    assert.strictEqual(context.getExtension("explicitCredentials"), undefined);
  }

  @test
  async bodyWithoutHashRejected() {
    // The MAC does not cover the body when the client sends no hash: refuse any body then
    const { context } = await this.signedContext({ body: JSON.stringify({ amount: 10000 }) });
    await assert.rejects(() => this.checkRequest(context), WebdaError.Forbidden);
  }

  @test
  async strippedBodyRejected() {
    // A hash was signed for a body that is not there anymore
    const { context } = await this.signedContext({ signedPayload: JSON.stringify({ amount: 10 }) });
    await assert.rejects(() => this.checkRequest(context), WebdaError.Forbidden);
  }

  @test
  async getWithoutBodyAccepted() {
    const { context } = await this.signedContext({ method: "GET" });
    assert.strictEqual(await this.checkRequest(context), true);
    // An empty payload hash is verified too
    const { context: hashed } = await this.signedContext({ method: "GET", signedPayload: "" });
    assert.strictEqual(await this.checkRequest(hashed), true);
  }

  @test
  async replayRejected() {
    const body = JSON.stringify({ amount: 10 });
    const { context, header } = await this.signedContext({ signedPayload: body, body });
    assert.strictEqual(await this.checkRequest(context), true);
    // Same Authorization header, captured and sent again within the clock skew
    const { context: replay } = await this.signedContext({ header, body });
    await assert.rejects(() => this.checkRequest(replay), WebdaError.Forbidden);
    // A new nonce is accepted
    const { context: fresh } = await this.signedContext({ signedPayload: body, body });
    assert.strictEqual(await this.checkRequest(fresh), true);
  }

  @test
  async replayRejectedOnEveryInstance() {
    const params = { keyModel: "Webda/ApiKey", nonceModel: "Webda/HawkNonce" };
    const instances = [];
    for (const name of ["replayA", "replayB"]) {
      instances.push(await this.addService(HawkService, new HawkServiceParameters().load(params), name));
    }
    const [a, b] = instances;
    const send = async (service: HawkService, header?: string) => {
      const signed = await this.signedContext({ method: "GET", header });
      await service.checkRequest(signed.context);
      return signed.header;
    };
    try {
      const header = await send(a);
      await assert.rejects(() => send(b, header), WebdaError.Forbidden);
      await assert.rejects(() => send(a, header), WebdaError.Forbidden);
      // The same request sent to both at once is accepted by one
      const { header: raced } = await this.signedContext({ method: "GET" });
      const results = await Promise.allSettled([send(a, raced), send(b, raced)]);
      assert.deepStrictEqual(results.map(r => r.status).sort(), ["fulfilled", "rejected"]);
      // Kept as long as the timestamp of the request is accepted
      const stored = (await HawkNonce.query("")).results;
      assert.strictEqual(stored.length, 2);
      assert.ok(stored.every(n => n.expiresAt > Date.now() + 2 * 60 * 1000));
      assert.strictEqual(await a.sweepNonces(), 0);
      await stored[0].ref().patch({ expiresAt: Date.now() - 1 } as any);
      assert.strictEqual(await a.sweepNonces(), 1);
      // A request is refused when its nonce cannot be stored
      const create = vi.spyOn(HawkNonce.getRepository(), "create").mockRejectedValue(new Error("store down"));
      await assert.rejects(() => send(a), WebdaError.Forbidden);
      create.mockRestore();
      await send(a);
      // A failing removal does not prevent the start
      vi.spyOn(HawkNonce, "iterate").mockImplementation(() => {
        throw new Error("store down");
      });
      await a.init();
    } finally {
      vi.restoreAllMocks();
      for (const service of instances) await service.stop();
      for (const nonce of (await HawkNonce.query("")).results) await nonce.ref().delete();
    }
  }

  @test
  async replacedSecretIsRefusedAtOnce() {
    assert.strictEqual(await this.doValidRequest(), true);
    const next = await ApiKey.ref("mykey").get();
    await ApiKey.ref("mykey").patch({ __secret: "anotherSecret" } as any);
    // Still signed with the previous secret
    await assert.rejects(() => this.doValidRequest(), WebdaError.Forbidden);
    next.__secret = "anotherSecret";
    this.key = next;
    assert.strictEqual(await this.doValidRequest(), true);
    await ApiKey.ref("mykey").delete();
    await assert.rejects(() => this.doValidRequest(), WebdaError.Forbidden);
  }

  @test
  async originsFollowTheKeys() {
    const origin = "https://remotehost:3000";
    assert.strictEqual(await this.service.checkOPTIONS(origin), false);
    await ApiKey.ref("mykey").patch({ origins: [origin] } as any);
    assert.strictEqual(await this.service.checkOPTIONS(origin), true);
    // Changed by another instance: seen once the copy has expired
    await useRegistry().removeAttribute(HawkService.RegistryEntry, "key_mykey");
    assert.strictEqual(await this.service.checkOPTIONS(origin), true);
    const spy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    try {
      assert.strictEqual(await this.service.checkOPTIONS(origin), false);
    } finally {
      spy.mockRestore();
    }
    (this.service as any).origins = undefined;
    // The origins of a deleted key are not allowed any more
    await ApiKey.ref("mykey").patch({ origins: [origin] } as any);
    assert.strictEqual(await this.service.checkOPTIONS(origin), true);
    await ApiKey.ref("mykey").delete();
    assert.strictEqual(await this.service.checkOPTIONS(origin), false);
    // Without registry entry there is nothing to remove
    await ApiKey.ref("mykey").create({ __secret: "randomSecret" } as any);
    await useRegistry().delete(HawkService.RegistryEntry);
    await ApiKey.ref("mykey").delete();
    assert.strictEqual(await this.service.checkOPTIONS(origin), false);
  }

  @test
  async aPreflightIsBoundedWhateverTheKeysHold() {
    // The costliest patterns a key accepts: each took 250 ms on an origin of 512 characters, a second on a longer one
    const patterns = Array.from({ length: 16 }, (_, i) => `regexp://([${"a".repeat(480)}b${i}]*){660}`);
    await ApiKey.ref("mykey").patch({ origins: patterns } as any);
    for (const uuid of ["same1", "same2"]) {
      await ApiKey.ref(uuid).create({ __secret: "randomSecret", origins: [...patterns] } as any);
    }
    await ApiKey.ref("exact").create({ __secret: "randomSecret", origins: ["https://app.example.com"] } as any);
    try {
      const started = performance.now();
      assert.strictEqual(await this.service.checkOPTIONS("b".repeat(511) + "!"), false);
      const elapsed = performance.now() - started;
      // 16 patterns of 50 000 steps each: 3 ms on a laptop
      assert.ok(elapsed < 1000, `The preflight took ${elapsed}ms`);
      // A pattern is tested once, whatever the number of keys that have it
      assert.strictEqual((this.service as any).origins.patterns.length, 16);
      // A longer origin is not read
      const tested = vi.spyOn(SafeRegExp.prototype, "test");
      assert.strictEqual(await this.service.checkOPTIONS("b".repeat(513)), false);
      assert.strictEqual(tested.mock.calls.length, 0);
      // An exact origin is found without testing a pattern, and a pattern still matches what costs it little
      assert.strictEqual(await this.service.checkOPTIONS("https://app.example.com"), true);
      assert.strictEqual(tested.mock.calls.length, 0);
      assert.strictEqual(await this.service.checkOPTIONS("abba"), true);
      tested.mockRestore();
    } finally {
      for (const uuid of ["same1", "same2", "exact"]) await ApiKey.ref(uuid).delete();
    }
  }

  @test
  async anOwnerHasALimitedNumberOfKeys() {
    const create = (uuid: string, owner?: string) => {
      const key = new ApiKey({ uuid, __secret: "randomSecret" } as any);
      if (owner) key.setOwner(owner);
      return createModel(key);
    };
    const created: string[] = [];
    try {
      assert.strictEqual(this.service.parameters.maxKeysPerOwner, 20);
      await changeParameters({ HawkService: { maxKeysPerOwner: 2 } });
      for (const uuid of ["owned1", "owned2"]) {
        await create(uuid, "owner1");
        created.push(uuid);
      }
      await assert.rejects(
        () => create("owned3", "owner1"),
        (err: Error) => err instanceof WebdaError.BadRequest && /at most 2 API keys/.test(err.message)
      );
      assert.strictEqual(await ApiKey.ref("owned3").exists(), false);
      // Another owner has its own keys, and the keys of the application have no owner
      await create("owned4", "owner2");
      created.push("owned4");
      for (const uuid of ["free1", "free2", "free3"]) {
        await create(uuid);
        created.push(uuid);
      }
      await ApiKey.ref("owned1").delete();
      created.splice(created.indexOf("owned1"), 1);
      await create("owned3", "owner1");
      created.push("owned3");
      await changeParameters({ HawkService: { maxKeysPerOwner: 0 } });
      await create("owned5", "owner1");
      created.push("owned5");
    } finally {
      await changeParameters({ HawkService: { maxKeysPerOwner: 20 } });
      for (const uuid of created) await ApiKey.ref(uuid).delete();
    }
  }

  @test
  async sessionReplayRejected() {
    const test = await this.addService(
      HawkService,
      new HawkServiceParameters().load({ dynamicSessionKey: "myCSRF" }),
      "sessionReplay"
    );
    const key = useCrypto().current;
    const { header } = Hawk.client.header("http://test.webda.io/plop", "GET", {
      credentials: { id: "session", key: await useCrypto().hmac("whatever", key), algorithm: "sha256" }
    });
    const send = async () => {
      const ctx = await this.newContext();
      await ctx.newSession();
      ctx.getSession()["myCSRF"] = `${key}.whatever`;
      ctx.setHttpContext(
        new HttpContext("test.webda.io", "GET", "/plop", "http", 80, { host: "test.webda.io", authorization: header })
      );
      return test.checkRequest(ctx);
    };
    assert.strictEqual(await send(), true);
    await assert.rejects(send, WebdaError.Forbidden);
    await test.stop();
  }

  @test
  async emptyResponseSigned() {
    const { context, artifacts } = await this.signedContext({ method: "GET" });
    assert.strictEqual(await this.checkRequest(context), true);
    // No body: the Server-Authorization still carries the hash of the empty payload
    this.service.signResponse(context);
    const res = {
      headers: {
        "server-authorization": context.getResponseHeaders()["Server-Authorization"],
        "content-type": "application/json"
      }
    };
    assert.ok(
      Hawk.client.authenticate(res, this.key.toHawkCredentials(), artifacts, {
        payload: "",
        contentType: "application/json",
        required: true
      })
    );
    // A body injected in an empty response is detected
    assert.throws(
      () =>
        Hawk.client.authenticate(res, this.key.toHawkCredentials(), artifacts, {
          payload: "injected",
          contentType: "application/json",
          required: true
        }),
      /Bad response payload mac/
    );
  }

  @test
  async validSignatureWithPermissions() {
    assert.strictEqual(await this.doValidRequest(), true, "Should accept as signature valid");
    this.key.permissions = {
      GET: ["/restricted/.*"],
      POST: [".*"],
      PUT: ["/test"],
      DELETE: ["/bouzouf"]
    };
    await this.key.save();
    await assert.rejects(() => this.doValidRequest(), WebdaError.Forbidden, "Should refuse as permissions are set");
    assert.strictEqual(await this.doValidRequest("/restricted/plop", "GET"), true);
    await assert.rejects(() => this.doValidRequest("/restricted/plop", "PUT"), WebdaError.Forbidden);
    await assert.rejects(() => this.doValidRequest("/restricted/plop", "PATCH"), WebdaError.Forbidden);
    assert.strictEqual(await this.doValidRequest("/restricted/plop", "POST"), true);
    assert.strictEqual(await this.doValidRequest("/any", "POST"), true);
    assert.strictEqual(await this.doValidRequest("/test", "PUT"), true);
    assert.strictEqual(await this.doValidRequest("/test", "PATCH"), true);
    assert.strictEqual(await this.doValidRequest("/bouzouf", "DELETE"), true);
  }

  @test
  async validOriginOptionsRegExp() {
    this.key.permissions = {
      GET: ["/restricted/.*"],
      POST: [".*"],
      PUT: ["/test"],
      DELETE: ["/bouzouf"]
    };
    this.key.origins = ["regexp://none.*", "regexp://.*"];
    await this.key.save();
    assert.ok(await this.doValidRequest("/restricted/plop", "OPTIONS"), "should match this regexp");
  }

  @test
  async validOriginOptionsString() {
    const origin = "https://remotehost:3000";
    this.key.origins = [origin];
    await this.key.save();
    assert.ok(await this.doValidRequest("/path/to/winners", "OPTIONS", { origin }), "should match this string origin");
  }

  @test
  async aKeyWithRestrictionsThatCannotBeEvaluatedIsNotWritten() {
    const refused = (err: Error) =>
      err instanceof WebdaError.BadRequest && /Lookahead and lookbehind/.test(err.message);
    await assert.rejects(() => ApiKey.ref("mykey").patch({ origins: ["regexp://https://(?!evil).*"] } as any), refused);
    this.key.permissions = { GET: ["/(?=a).*"] };
    await assert.rejects(() => this.key.save(), refused);
    await assert.rejects(
      () => ApiKey.ref("other").create({ __secret: "randomSecret", permissions: { GET: ["/(?=a).*"] } } as any),
      refused
    );
    await assert.rejects(
      () => ApiKey.ref("mykey").patch({ origins: new Array(17).fill("https://app.example.com") } as any),
      /origins has more than 16 entries/
    );
    // Nothing of it was stored
    const stored = await ApiKey.ref("mykey").get();
    assert.strictEqual(stored.origins, undefined);
    assert.strictEqual(stored.permissions, undefined);
    assert.strictEqual(await ApiKey.ref("other").exists(), false);
    // A write that names no restriction is not concerned
    await ApiKey.ref("mykey").patch({ name: "renamed" } as any);
    await ApiKey.ref("mykey").incrementAttributes([{ property: "counter" as any, value: 1 }]);
  }

  @test
  async aPreflightIsAnsweredInBoundedTime() {
    // Accepted by a check on the text of the pattern, and 85 seconds for one preflight with a backtracking engine
    const patterns = [
      "regexp://.{0,300}.{0,300}.{0,300}x",
      "regexp://(a|aa)+",
      "regexp://https://(\\d{1,3}\\.){3}\\d{1,3}"
    ];
    await ApiKey.ref("mykey").patch({ origins: patterns } as any);
    // The work is counted: a duration depends on the machine, and on what else it runs
    const engine: any = SafeRegExp.prototype;
    const { test: testPattern, follow } = engine;
    const work = { tests: 0, followed: 0 };
    engine.test = function counted(...args: any[]) {
      work.tests++;
      return testPattern.apply(this, args);
    };
    engine.follow = function counted(...args: any[]) {
      work.followed++;
      return follow.apply(this, args);
    };
    try {
      assert.strictEqual(await this.service.checkOPTIONS("b".repeat(512)), false);
      assert.strictEqual(await this.service.checkOPTIONS(`${"a".repeat(511)}!`), false);
      // Every pattern is tested by the engine that follows each of its instructions at most once for a character
      assert.strictEqual(work.tests, 2 * patterns.length);
      const size = patterns
        .map(pattern => (useKeyPattern(pattern.substring("regexp://".length), true) as any).operations.length)
        .reduce((total, instructions) => total + instructions, 0);
      assert.ok(work.followed > 0 && work.followed <= 2 * size * 513, `${work.followed} instructions followed`);
      // An origin longer than any real one is refused before testing patterns
      work.tests = 0;
      work.followed = 0;
      assert.strictEqual(await this.service.checkOPTIONS("b".repeat(2048)), false);
      assert.strictEqual(await this.service.checkOPTIONS("a".repeat(100_000)), false);
      assert.strictEqual(work.tests, 0);
      assert.strictEqual(work.followed, 0);
    } finally {
      engine.test = testPattern;
      engine.follow = follow;
    }
    assert.strictEqual(await this.service.checkOPTIONS("https://192.168.1.254"), true);
  }

  @test
  async theOriginsOfAKeyGetNoCredentialedCors() {
    const origin = "https://remotehost:3000";
    await ApiKey.ref("mykey").patch({ origins: [origin] } as any);
    const router: any = useRouter();
    const filters = router._requestCORSFilters;
    router._requestCORSFilters = [this.service];
    try {
      const request = async (method: HttpMethodType, headers: Record<string, string>, signed = false) => {
        const ctx = await this.newContext<WebContext>();
        await ctx.newSession();
        const authorization = Hawk.client.header("http://test.webda.io/", method, {
          credentials: this.key.toHawkCredentials()
        }).header;
        ctx.setHttpContext(
          new HttpContext("test.webda.io", method, "/", "http", 80, {
            host: "test.webda.io",
            origin,
            ...(signed ? { authorization } : {}),
            ...headers
          })
        );
        return ctx;
      };
      // The preflight is accepted, without what would let the browser send the cookies of the visitor
      let ctx = await request("OPTIONS", {});
      assert.strictEqual(await router.checkCORSRequest(ctx), true);
      assert.strictEqual(await router.checkCORSRequest(ctx, true), false);
      router.setCorsHeaders(ctx, await router.checkCORSRequest(ctx, true));
      assert.strictEqual(ctx.getResponseHeaders()["Access-Control-Allow-Origin"], origin);
      assert.strictEqual(ctx.getResponseHeaders()["Access-Control-Allow-Credentials"], undefined);
      // Signed with the key of the page, without cookie: accepted
      ctx = await request("POST", {}, true);
      assert.strictEqual(await this.service.checkRequest(ctx), true);
      assert.strictEqual(await router.checkRequestOrigin(ctx), true);
      // Signed with the key of the page, with the cookie session of its visitor: refused
      ctx = await request("POST", { cookie: "webda=session" }, true);
      assert.strictEqual(await this.service.checkRequest(ctx), true);
      assert.strictEqual(await router.checkRequestOrigin(ctx), false);
    } finally {
      router._requestCORSFilters = filters;
    }
  }

  @test
  async validOriginNoMatch() {
    const origin = "https://localhost:3000";
    this.key.origins = [origin, "regexp://(a+)+"];
    await this.key.save();
    assert.ok(
      !(await this.doValidRequest("/path/to/winners", "OPTIONS", {
        origin: "https://nomatchhost:3000"
      })),
      "should not match options origin"
    );
  }

  @test
  async cov() {
    // Pure cov
    await assert.rejects(
      () => this.addService(HawkService, new HawkServiceParameters().load({ keyModel: "bouzouf" }), "cov"),
      /bouzouf/
    );
    await assert.rejects(
      () => this.addService(HawkService, new HawkServiceParameters().load({}), "cov"),
      /Model must exists or dynamic session key must be defined/
    );
    const test = await this.addService(
      HawkService,
      new HawkServiceParameters().load({
        dynamicSessionKey: "bouzouf",
        redirectUrl: "/redirect"
      }),
      "cov"
    );
    await assert.rejects(() => test.getApiKey("any"), WebdaError.Forbidden);
    await useRegistry().delete(HawkService.RegistryEntry);
    assert.strictEqual(await test.getOrigins(), undefined);
    // Without any origins registry no origin is allowed
    assert.strictEqual(await test.checkOPTIONS("https://remotehost:3000"), false);
    await test.stop();
  }

  @test
  async theRedirectionsFollowTheConfiguration() {
    const redirect = async (url: string) => {
      const ctx = await this.newContext<WebContext>();
      await ctx.newSession();
      ctx.getParameters().url = url;
      await this.service._redirect(ctx);
      return new URL(<string>ctx.getResponseHeaders().Location).host;
    };
    const change = (redirectUris: string[]) =>
      changeParameters({ HawkService: { redirectUris, dynamicSessionKey: "bouzouf" } });
    try {
      assert.deepStrictEqual(await change(["http://one.webda.io"]), []);
      assert.strictEqual(await redirect("http://one.webda.io"), "one.webda.io");
      assert.deepStrictEqual(await change(["http://two.webda.io"]), []);
      await assert.rejects(() => redirect("http://one.webda.io"), WebdaError.Forbidden);
      assert.strictEqual(await redirect("http://two.webda.io"), "two.webda.io");
    } finally {
      await changeParameters({});
    }
  }

  @test
  async theRedirectRouteFollowsTheConfiguration() {
    const served = (url: string) => (useRouter().getRoutes()[url] ?? []).length;
    const change = (redirectUrl: string) =>
      changeParameters({ HawkService: { redirectUrl, dynamicSessionKey: "bouzouf" } });
    try {
      assert.deepStrictEqual(await change("/csrf"), []);
      assert.strictEqual(served("/csrf{?url}"), 1);
      assert.deepStrictEqual(await change("/moved"), []);
      assert.strictEqual(served("/csrf{?url}"), 0);
      assert.strictEqual(served("/moved{?url}"), 1);
    } finally {
      await changeParameters({});
    }
    assert.strictEqual(served("/moved{?url}"), 0);
    // The nonces stay where they are: the change is announced
    assert.deepStrictEqual(await changeParameters({ HawkService: { nonceModel: "Webda/HawkNonce" } }), [
      "WARN HawkService may only use the new value of nonceModel once the application restarts: " +
        "it read it at its start, outside a parameters.with() callback"
    ]);
    assert.strictEqual((<any>this.service).nonceModel, undefined);
    await changeParameters({});
  }

  @test
  async theReplayWindowFollowsTheConfiguration() {
    const service: any = this.service;
    const send = async (header?: string, ts?: number) => {
      const signed =
        ts === undefined
          ? await this.signedContext({ method: "GET", header })
          : await this.signedContext({
              method: "GET",
              header: Hawk.client.header("http://test.webda.io/", "GET", {
                credentials: this.key.toHawkCredentials(),
                timestamp: ts
              }).header
            });
      await service.checkRequest(signed.context);
      return signed.header;
    };
    const now = () => Math.floor(Date.now() / 1000);
    try {
      const header = await send();
      const former = service.nonces;
      assert.deepStrictEqual(
        await changeParameters({ HawkService: { timestampSkewSec: 600, nonceCacheSize: 10 } }),
        []
      );
      assert.notStrictEqual(service.nonces, former);
      assert.deepStrictEqual((<any>service.nonces).options, { ttl: 1200000, maxSize: 10 });
      // Seen with the former skew: still refused, and kept as long as that skew accepted its timestamp
      await assert.rejects(() => send(header), WebdaError.Forbidden);
      assert.ok(service.nonces.size > 0 && service.nonces.size <= 10);
      assert.ok([...service.nonces.values()].every((seen: any) => seen.ttl === 120000));
      // Refused by the former skew: its nonce may be forgotten, the new skew does not accept it
      await assert.rejects(() => send(undefined, now() - 300), /Bad Hawk credentials/);
      await send(undefined, now() - 30);
      // A timestamp that the former skew never saw gets the new one
      service.narrowed.until = now() - 500;
      await send(undefined, now() - 300);
      // A smaller skew applies at once, with the nonces already seen
      const late = await send(undefined, now() - 20);
      assert.deepStrictEqual(await changeParameters({ HawkService: { timestampSkewSec: 10 } }), []);
      await assert.rejects(() => send(undefined, now() - 20), WebdaError.Forbidden);
      await assert.rejects(() => send(late), WebdaError.Forbidden);
      assert.ok(service.nonces.size >= 4);
      // A value that cannot protect is refused, the former one is kept
      for (const HawkService of [{ timestampSkewSec: 0 }, { timestampSkewSec: "1m" }, { nonceCacheSize: -1 }]) {
        const [message, ...others] = await changeParameters({ HawkService });
        assert.match(message, /ERROR HawkService refuses its new parameters and keeps the former ones/);
        assert.deepStrictEqual(others, []);
        assert.strictEqual(service.parameters.timestampSkewSec, 10);
        assert.strictEqual(service.parameters.nonceCacheSize, 100000);
      }
    } finally {
      await changeParameters({});
      service.narrowed = undefined;
    }
  }

  @test
  async theNonceSweepFollowsTheSkew() {
    const service: any = await this.addService(
      HawkService,
      new HawkServiceParameters().load({ keyModel: "Webda/ApiKey", nonceModel: "Webda/HawkNonce" }),
      "sweeper"
    );
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    try {
      const former = service.sweepTimer;
      service.parameters.update({ timestampSkewSec: 5 }, { timestampSkewSec: true });
      assert.ok(clearIntervalSpy.mock.calls.some(([timer]) => timer === former));
      assert.strictEqual(setIntervalSpy.mock.calls.at(-1)![1], 15000);
      assert.notStrictEqual(service.sweepTimer, former);
    } finally {
      vi.restoreAllMocks();
      await service.stop();
    }
  }

  @test
  async theKeysFollowTheConfiguration() {
    const service: any = this.service;
    const repository: any = ApiKey.getRepository();
    const check = async () => this.checkRequest((await this.signedContext({ method: "GET" })).context);
    const unsubscribe = service.unsubscribeKeys;
    try {
      assert.strictEqual(await check(), true);
      // A model that does not exist, or no way to authenticate anymore: refused, the keys are still accepted
      for (const HawkService of [{ keyModel: "Webda/Unknown" }, { keyModel: "" }]) {
        const [message] = await changeParameters({ HawkService });
        assert.match(message, /ERROR HawkService refuses its new parameters and keeps the former ones/);
        assert.strictEqual(service.model, ApiKey);
        assert.strictEqual(await check(), true);
      }
      const off = vi.spyOn(repository, "off");
      assert.deepStrictEqual(await changeParameters({ HawkService: { keyModel: "", dynamicSessionKey: "csrf" } }), []);
      assert.strictEqual(service.model, undefined);
      assert.strictEqual(off.mock.calls.length, 7);
      assert.notStrictEqual(service.unsubscribeKeys, unsubscribe);
      assert.strictEqual(await check(), false);
    } finally {
      vi.restoreAllMocks();
      await changeParameters({});
    }
    assert.strictEqual(service.model, ApiKey);
    assert.strictEqual(await check(), true);
  }

  @test
  async redirect() {
    const test = await this.addService(
      HawkService,
      new HawkServiceParameters().load({
        dynamicSessionKey: "bouzouf",
        redirectUrl: "/redirect"
      }),
      "redirect"
    );
    const ctx = await this.newContext();
    await ctx.newSession();
    ctx.getParameters().url = "http://test.webda.io";
    await assert.rejects(() => test._redirect(ctx), WebdaError.Forbidden);
    // Not a URL: refused like a URL that is not allowed, not an internal error
    for (const url of ["not a url", undefined, ["http://test.webda.io"]]) {
      ctx.getParameters().url = url;
      await assert.rejects(() => test._redirect(ctx), WebdaError.Forbidden, String(url));
    }
    test.getParameters().redirectUris.push("http://test.webda.io");
    ctx.getParameters().url = "http://test.webda.io.evil.com";
    await assert.rejects(() => test._redirect(ctx), WebdaError.Forbidden);
    ctx.getParameters().url = "http://test.webda.io";
    await test._redirect(ctx);
    const saved = Reflect.get(ctx.getSession(), "bouzouf");
    Reflect.set(ctx.getSession(), "bouzouf", 123);
    await assert.rejects(() => test._redirect(ctx), /Invalid session key/);
    // A secret bound to a key the CryptoService does not have anymore is replaced
    Reflect.set(ctx.getSession(), "bouzouf", "retired.secret");
    await test._redirect(ctx);
    assert.ok(String(Reflect.get(ctx.getSession(), "bouzouf")).startsWith(`${useCrypto().current}.`));
    Reflect.set(ctx.getSession(), "bouzouf", saved);
    test.getParameters().dynamicSessionKey = undefined;
    await assert.rejects(() => test._redirect(ctx), /Dynamic session key is not configured/);
    const location = new URL(<string>ctx.getResponseHeaders().Location);
    assert.notStrictEqual(location.searchParams.get("csrf"), undefined);
    await test.stop();
  }

  @test
  async session() {
    const test = await this.addService(
      HawkService,
      new HawkServiceParameters().load({ dynamicSessionKey: "myCSRF" }),
      "session"
    );
    const key = useCrypto().current;
    const url = "/plop";
    const sessionKey = "whatever";
    const { header, artifacts } = Hawk.client.header(`http://test.webda.io${url}`, "GET", {
      credentials: {
        id: "session",
        key: await useCrypto().hmac(sessionKey, key),
        algorithm: "sha256"
      }
    });
    this.context.getSession()["myCSRF"] = `${key}.${sessionKey}`;
    this.context.setHttpContext(
      new HttpContext("test.webda.io", "GET", url, "http", 80, {
        host: "test.webda.io",
        authorization: header
      })
    );
    // It should be ok
    assert.strictEqual(await test.checkRequest(this.context), true);
    this.context.getSession()["myCSRF"] = `${key}.anotherone`;
    this.context.setExtension("HawkReviewed", false);
    await assert.rejects(() => test.checkRequest(this.context), WebdaError.Forbidden);
    delete this.context.getSession()["myCSRF"];
    this.context.setExtension("HawkReviewed", false);
    await assert.rejects(() => test.checkRequest(this.context), WebdaError.Forbidden);
    // Signing the response never throws, whatever the failure
    this.context.setExtension("hawk", { credentials: {}, artifacts: {} });
    const getResponseBody = this.context.getResponseBody;
    this.context.getResponseBody = () => {
      throw "body unavailable";
    };
    try {
      test.signResponse(this.context);
      assert.strictEqual(this.context.getResponseHeaders()["Server-Authorization"], undefined);
    } finally {
      this.context.getResponseBody = getResponseBody;
      this.context.setExtension("hawk", undefined);
    }
    // Non-session Hawk id when keyModel is absent must be rejected
    this.context.setHttpContext(
      new HttpContext("test.webda.io", "GET", url, "http", 80, {
        host: "test.webda.io",
        authorization: 'Hawk id="other", ts="1", nonce="abc", mac="xyz"'
      })
    );
    this.context.setExtension("HawkReviewed", false);
    assert.strictEqual(await test.checkRequest(this.context), false);
    // Refused by the CORS check, refused again by the request one
    assert.strictEqual(await test.checkRequest(this.context), false);
    // Simulate pre-reviewed
    this.context.setExtension("HawkReviewed", true);
    await test.checkRequest(this.context);
    await test.stop();
  }

  @test
  async keyEndsWithItsOwner() {
    const users = new Set(["alice"]);
    registerUserResolver({ resolve: async (id: string) => (users.has(id) ? { id } : undefined) } as any);
    const check = async () => {
      const { context } = await this.signedContext({ method: "GET" });
      return this.checkRequest(context);
    };
    try {
      // An owner that was never seen: the application keeps no user object
      const owned = async (owner: string) => {
        this.key.setOwner(owner as any);
        await this.key.save();
      };
      await owned("bob");
      assert.strictEqual(await check(), true);
      // Seen at the first use, whatever the age of the key
      await owned("alice");
      assert.strictEqual(await check(), true);
      assert.strictEqual((await ApiKey.ref("mykey").get()).hadUser, true);
      assert.strictEqual(await check(), true);
      users.clear();
      await assert.rejects(check, /owner of the key does not exist anymore/);
    } finally {
      registerUserResolver(undefined);
    }
    // or when it is created
    const session = (await this.newContext()) as WebContext;
    session.newSession().login("alice", "alice-ident");
    session.getSession().hadUser = true;
    const created = new ApiKey({ hadUser: false });
    created.prepareCreate(session);
    assert.strictEqual(created.hadUser, true);
    assert.deepStrictEqual(ApiKey.getProtectedAttributes(), ["_user", "hadUser"]);
  }
}
