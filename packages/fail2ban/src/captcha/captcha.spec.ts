import { suite, test } from "@webda/test";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { HttpContext, OperationContext, SecretString, WebdaError } from "@webda/core";
import * as assert from "node:assert";
import { readFileSync } from "node:fs";
import { CaptchaService, CaptchaServiceParameters } from "./captcha.service.js";
import {
  CaptchaProvider,
  CloudflareTurnstileProvider,
  GoogleRecaptchaProvider,
  HCaptchaProvider,
  HttpCaptchaProvider
} from "./provider.js";

function mockFetch(
  status: number,
  body: unknown
): { fetchFn: typeof fetch; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn: typeof fetch = async (input, init = {}) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" }
    });
  };
  return { fetchFn, calls };
}

@suite
class CaptchaTest extends WebdaApplicationTest {
  @test
  async googleRecaptchaV2AndV3() {
    const { fetchFn, calls } = mockFetch(200, {
      success: true,
      score: 0.9,
      action: "login",
      hostname: "example.com"
    });
    const provider = new GoogleRecaptchaProvider("google-secret", { fetchFn });

    const ok = await provider.verify("tok-1", { remoteIp: "1.2.3.4", expectedAction: "login", minScore: 0.7 });
    assert.strictEqual(ok.success, true);
    assert.strictEqual(ok.provider, "google");
    assert.strictEqual(ok.score, 0.9);
    assert.strictEqual(ok.action, "login");
    assert.strictEqual(calls[0].url, GoogleRecaptchaProvider.DEFAULT_VERIFY_URL);
    assert.strictEqual(
      (calls[0].init.headers as Record<string, string>)["content-type"],
      "application/x-www-form-urlencoded"
    );
    const params = new URLSearchParams(String(calls[0].init.body));
    assert.strictEqual(params.get("secret"), "google-secret");
    assert.strictEqual(params.get("response"), "tok-1");
    assert.strictEqual(params.get("remoteip"), "1.2.3.4");

    // Low score rejected
    const lowScore = await provider.verify("tok-1", { minScore: 0.95 });
    assert.strictEqual(lowScore.success, false);

    // Wrong action rejected
    const wrongAction = await provider.verify("tok-1", { expectedAction: "register" });
    assert.strictEqual(wrongAction.success, false);
  }

  @test
  async cloudflareTurnstile() {
    const { fetchFn, calls } = mockFetch(200, {
      success: true,
      action: "checkout",
      hostname: "app.example.com"
    });
    const provider = new CloudflareTurnstileProvider("cf-secret", { fetchFn });
    const res = await provider.verify("cf-tok", { remoteIp: "203.0.113.10", expectedAction: "checkout" });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.provider, "cloudflare");
    assert.strictEqual(calls[0].url, CloudflareTurnstileProvider.DEFAULT_VERIFY_URL);
    assert.strictEqual((calls[0].init.headers as Record<string, string>)["content-type"], "application/json");
    assert.deepStrictEqual(JSON.parse(String(calls[0].init.body)), {
      secret: "cf-secret",
      response: "cf-tok",
      remoteip: "203.0.113.10"
    });
  }

  @test
  async hCaptchaProvider() {
    const { fetchFn, calls } = mockFetch(200, { success: true });
    const provider = new HCaptchaProvider("hc-secret", { siteKey: "hc-site", fetchFn });
    const res = await provider.verify("hc-tok");
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.provider, "hcaptcha");
    assert.strictEqual(calls[0].url, HCaptchaProvider.DEFAULT_VERIFY_URL);
    const params = new URLSearchParams(String(calls[0].init.body));
    assert.strictEqual(params.get("sitekey"), "hc-site");
  }

  @test
  async providerHandlesEmptyHttpErrorAndNetworkError() {
    const { fetchFn } = mockFetch(502, { error: "bad gateway" });
    const provider = new HttpCaptchaProvider({
      name: "custom-http",
      verifyUrl: "https://captcha.example.com/verify",
      secret: "sec",
      fetchFn
    });

    const empty = await provider.verify("");
    assert.strictEqual(empty.success, false);
    assert.deepStrictEqual(empty.errorCodes, ["missing-input-response"]);

    const httpErr = await provider.verify("tok");
    assert.strictEqual(httpErr.success, false);
    assert.deepStrictEqual(httpErr.errorCodes, ["http-502"]);

    const netErrProvider = new HttpCaptchaProvider({
      name: "net-err",
      verifyUrl: "https://captcha.example.com/verify",
      secret: "sec",
      fetchFn: async () => {
        throw new Error("connection refused");
      }
    });
    const netErr = await netErrProvider.verify("tok");
    assert.strictEqual(netErr.success, false);
    assert.deepStrictEqual(netErr.errorCodes, ["network-error"]);

    assert.throws(() => new HttpCaptchaProvider({ name: "no-sec", verifyUrl: "https://x", secret: "" }));
  }

  @test
  async captchaServiceTokenExtractionAndCustomProvider() {
    const service = new CaptchaService("CaptchaService", {
      provider: "custom",
      tokenQueryParam: "captcha"
    });
    service.resolve();
    assert.strictEqual(service.hasProvider("custom"), false);
    assert.throws(() => service.getProvider("custom"));

    const customProvider: CaptchaProvider = {
      name: "custom",
      async verify(token, options) {
        return {
          success: token === "valid-token",
          provider: "custom",
          raw: { remoteIp: options?.remoteIp }
        };
      }
    };
    service.registerProvider("custom", customProvider);
    assert.strictEqual(service.hasProvider("custom"), true);

    // 1. Header extraction
    const headerCtx = await this.newWebContext(
      new HttpContext("test.webda.io", "POST", "/submit", "https", 443, {
        "x-captcha-token": "valid-token"
      })
    );
    headerCtx.getHttpContext().setClientIp("198.51.100.2");
    const hRes = await service.assertValid(headerCtx);
    assert.strictEqual(hRes.success, true);
    assert.strictEqual(hRes.raw?.remoteIp, "198.51.100.2");

    // 2. JSON body extraction
    const jsonHttp = new HttpContext("test.webda.io", "POST", "/submit");
    jsonHttp.setBody(JSON.stringify({ "cf-turnstile-response": "valid-token" }));
    const jsonCtx = await this.newWebContext(jsonHttp);
    assert.strictEqual((await service.verifyContext(jsonCtx)).success, true);

    // 3. Form body extraction
    const formHttp = new HttpContext("test.webda.io", "POST", "/submit", "http", 80, {
      "content-type": "application/x-www-form-urlencoded"
    });
    formHttp.setBody("g-recaptcha-response=valid-token");
    const formCtx = await this.newWebContext(formHttp);
    assert.strictEqual((await service.verifyContext(formCtx)).success, true);

    // 4. Query param extraction (present + absent)
    const queryCtx = await this.newWebContext(new HttpContext("test.webda.io", "GET", "/submit?captcha=valid-token"));
    assert.strictEqual((await service.verifyContext(queryCtx)).success, true);
    const queryMissCtx = await this.newWebContext(new HttpContext("test.webda.io", "GET", "/submit?other=1"));
    assert.strictEqual(await service.extractToken(queryMissCtx), undefined);

    // 5. Missing/invalid throws Forbidden
    const badCtx = await this.newWebContext(new HttpContext("test.webda.io", "POST", "/submit"));
    await assert.rejects(() => service.assertValid(badCtx), WebdaError.Forbidden);

    // 6. Non-HTTP context, malformed JSON body, non-matching form/JSON fields
    const nonHttp = new OperationContext();
    assert.strictEqual(await service.extractToken(nonHttp), undefined);
    assert.strictEqual(await service.extractToken(nonHttp, { captchaToken: "valid-token" }), "valid-token");

    const malformedJsonHttp = new HttpContext("test.webda.io", "POST", "/submit");
    malformedJsonHttp.setBody("{bad-json");
    assert.strictEqual(await service.extractToken(await this.newWebContext(malformedJsonHttp)), undefined);

    const emptyFormHttp = new HttpContext("test.webda.io", "POST", "/submit", "http", 80, {
      "content-type": "application/x-www-form-urlencoded"
    });
    emptyFormHttp.setBody("other=1");
    assert.strictEqual(await service.extractToken(await this.newWebContext(emptyFormHttp)), undefined);

    const nonMatchingJsonHttp = new HttpContext("test.webda.io", "POST", "/submit");
    nonMatchingJsonHttp.setBody(JSON.stringify({ other: "1" }));
    assert.strictEqual(await service.extractToken(await this.newWebContext(nonMatchingJsonHttp)), undefined);
  }

  @test
  async configuredProvidersAndTimeoutBranches() {
    for (const provider of ["google", "cloudflare", "hcaptcha"]) {
      const svc = new CaptchaService("Captcha", { provider, secret: "sec", siteKey: "site" });
      svc.resolve();
      assert.strictEqual(svc.hasProvider(provider), true);
    }

    const customHttpSvc = new CaptchaService("Captcha", {
      provider: "my-http",
      secret: "sec",
      verifyUrl: "https://captcha.example.com/verify",
      format: "json"
    });
    customHttpSvc.resolve();
    assert.strictEqual(customHttpSvc.hasProvider("my-http"), true);

    const unknownNoUrl = new CaptchaService("Captcha", { provider: "unknown", secret: "sec" });
    unknownNoUrl.resolve();
    assert.strictEqual(unknownNoUrl.hasProvider("unknown"), false);

    // Timeout (AbortError), error-codes, and challenge_ts
    const timeoutProvider = new HttpCaptchaProvider({
      name: "timeout-test",
      verifyUrl: "https://captcha.example.com/verify",
      secret: "sec",
      timeoutMs: 5,
      fetchFn: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        })
    });
    const timedOut = await timeoutProvider.verify("tok");
    assert.strictEqual(timedOut.success, false);
    assert.deepStrictEqual(timedOut.errorCodes, ["timeout"]);

    const { fetchFn } = mockFetch(200, {
      success: false,
      challenge_ts: "2026-12-06T00:00:00Z",
      "error-codes": ["invalid-input-response"]
    });
    const errCodesProvider = new GoogleRecaptchaProvider("sec", { fetchFn });
    const errRes = await errCodesProvider.verify("bad");
    assert.strictEqual(errRes.success, false);
    assert.strictEqual(errRes.challengeTs, "2026-12-06T00:00:00Z");
    assert.deepStrictEqual(errRes.errorCodes, ["invalid-input-response"]);

    // AssertValid without errorCodes
    const noCodeSvc = new CaptchaService("Captcha", { provider: "nocode" });
    noCodeSvc.resolve();
    noCodeSvc.registerProvider("nocode", {
      name: "nocode",
      async verify() {
        return { success: false, provider: "nocode" };
      }
    });
    const ctx = await this.newWebContext(
      new HttpContext("test.webda.io", "POST", "/submit", "http", 80, { "x-captcha-token": "x" })
    );
    await assert.rejects(() => noCodeSvc.assertValid(ctx), WebdaError.Forbidden);

    // Default global fetch fallback when fetchFn is not provided
    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch(200, { success: true }).fetchFn;
    try {
      const defaultFetchProvider = new GoogleRecaptchaProvider("sec");
      const res = await defaultFetchProvider.verify("tok");
      assert.strictEqual(res.success, true);
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  @test
  async aTokenIsCheckedBeforeTheProvider() {
    const captcha = new CaptchaService(
      "CaptchaService",
      CaptchaService.createConfiguration({ provider: "mock", maxTokenLength: 20 })
    );
    captcha.resolve();
    const tokens: string[] = [];
    captcha.registerProvider("mock", {
      name: "mock",
      async verify(token) {
        tokens.push(token);
        return { success: true, provider: "mock" };
      }
    });
    const context = async (body: any, headers: any = {}) => {
      const http = new HttpContext("test.webda.io", "POST", "/", "http", 80, {
        "content-type": "application/json",
        ...headers
      });
      http.setBody(JSON.stringify(body));
      return this.newWebContext(http);
    };
    for (const token of ["x".repeat(21), 5, ["a"], { toString: "a" }]) {
      const result = await captcha.verifyContext(await context({ captchaToken: token }));
      assert.deepStrictEqual(result, { success: false, provider: "mock", errorCodes: ["invalid-input-response"] });
      await assert.rejects(async () => captcha.assertValid(await context({ captchaToken: token })), /invalid-input/);
    }
    assert.deepStrictEqual(tokens, []);
    for (const token of [" ", null]) {
      const result = await captcha.verifyContext(await context({ captchaToken: token }));
      assert.deepStrictEqual(result.errorCodes, ["missing-input-response"]);
    }
    // A valid token elsewhere is preferred
    const both = await context({ captchaToken: 5, "g-recaptcha-response": "x".repeat(20) });
    assert.strictEqual((await captcha.verifyContext(both)).success, true);
    const header = await context({ captchaToken: 5 }, { "x-captcha-token": "header" });
    assert.strictEqual((await captcha.verifyContext(header)).success, true);
    assert.deepStrictEqual(tokens, ["x".repeat(20), "header"]);
  }

  @test
  async theProviderFollowsTheConfiguration() {
    const service = new CaptchaService(
      "Captcha",
      new CaptchaServiceParameters().load({ provider: "google", secret: "former", minScore: 0.1 })
    );
    service.resolve();
    const change = (params: any) => {
      service.getParameters().unset(["secret", "minScore", "verifyUrl"]);
      service.getParameters().update(params, { provider: true });
    };
    const config = () => (service.getProvider() as any).config;
    change({ provider: "google", secret: "new", minScore: 0.9 });
    assert.strictEqual(config().secret, "new");
    assert.strictEqual(config().defaultMinScore, 0.9);
    // The provider that the configuration does not name anymore is not served
    change({ provider: "hcaptcha", secret: "other" });
    assert.ok(service.getProvider() instanceof HCaptchaProvider);
    assert.ok(!service.hasProvider("google"));
    // Without secret, nothing is accepted with the former one
    change({ provider: "hcaptcha" });
    assert.ok(!service.hasProvider());
    // The one that the application registers in place of the configured one stays
    change({ provider: "google", secret: "sec" });
    const own: any = { verify: async () => ({ success: true, provider: "own" }) };
    service.registerProvider("google", own);
    change({ provider: "google", secret: "sec2" });
    assert.strictEqual(service.getProvider(), own);
    change({ provider: "custom", secret: "sec2" });
    assert.ok(!service.hasProvider());
    assert.strictEqual(service.getProvider("google"), own);
  }

  /**
   * A required score that the answer does not carry is refused; without requirement, the threshold only applies to
   * the answers that carry one
   */
  @test
  async aRequiredScoreMustBeInTheAnswer() {
    const answer = (body: any) => new GoogleRecaptchaProvider("sec", { fetchFn: mockFetch(200, body).fetchFn });
    for (const score of [undefined, "0.9", null, NaN]) {
      // JSON has no NaN: the provider answer is read as it is
      const provider = answer({ success: true, score });
      if (Number.isNaN(score))
        (provider as any).config.fetchFn = async () => ({ ok: true, json: async () => ({ success: true, score }) });
      const refused = await provider.verify("tok", { minScore: 0.5 });
      assert.strictEqual(refused.success, false, `score ${score}`);
      assert.strictEqual(refused.score, undefined, `score ${score}`);
      assert.deepStrictEqual(refused.errorCodes, ["missing-score"], `score ${score}`);
      // reCAPTCHA v2 gives no score: accepted when none is required
      assert.strictEqual((await provider.verify("tok")).success, true, `score ${score}`);
    }
    // The error codes of the provider are kept, and a refusal of the provider is not turned into a missing score
    const own = await answer({ success: true, "error-codes": ["warned"] }).verify("tok", { minScore: 0 });
    assert.deepStrictEqual(own.errorCodes, ["warned", "missing-score"]);
    const failed = await answer({ success: false, "error-codes": ["invalid-input-response"] }).verify("tok", {
      minScore: 0.5
    });
    assert.deepStrictEqual(failed.errorCodes, ["invalid-input-response"]);
    // A score is compared with the required one, or with the default of the provider
    assert.strictEqual((await answer({ success: true, score: 0.4 }).verify("tok")).success, false);
    assert.strictEqual((await answer({ success: true, score: 0.4 }).verify("tok", { minScore: 0.3 })).success, true);
    assert.strictEqual((await answer({ success: true, score: 0.6 }).verify("tok", { minScore: 0.7 })).success, false);
  }

  /**
   * The `minScore` of the service requires a score; not set, nothing is required
   */
  @test
  async theConfiguredMinScoreRequiresAScore() {
    const build = (params: any, body: any) => {
      const service = new CaptchaService("Captcha", new CaptchaServiceParameters().load({ secret: "sec", ...params }));
      service.resolve();
      const seen: any[] = [];
      const provider: any = service.getProvider();
      const verify = provider.verify.bind(provider);
      provider.config.fetchFn = mockFetch(200, body).fetchFn;
      provider.verify = (token: string, options: any) => {
        seen.push(options);
        return verify(token, options);
      };
      return { service, seen };
    };
    assert.strictEqual(new CaptchaServiceParameters().load({}).minScore, undefined);
    // Not set: an answer without score passes, the default threshold applies to a score
    for (const params of [{ provider: "google" }, { provider: "own", verifyUrl: "https://captcha.test/verify" }]) {
      const loose = build(params, { success: true });
      assert.strictEqual((await loose.service.verify("tok")).success, true, params.provider);
      assert.ok(!("minScore" in loose.seen[0]), params.provider);
      assert.strictEqual((await build(params, { success: true, score: 0.4 }).service.verify("tok")).success, false);
      assert.strictEqual((await build(params, { success: true, score: 0.6 }).service.verify("tok")).success, true);
      // Set: refused without score
      const strict = build({ ...params, minScore: 0.3 }, { success: true });
      const refused = await strict.service.verify("tok");
      assert.strictEqual(refused.success, false, params.provider);
      assert.deepStrictEqual(refused.errorCodes, ["missing-score"], params.provider);
      assert.strictEqual(strict.seen[0].minScore, 0.3);
      assert.strictEqual(
        (await build({ ...params, minScore: 0.3 }, { success: true, score: 0.4 }).service.verify("tok")).success,
        true
      );
    }
    // hCaptcha answers may carry a score
    const hcaptcha = build({ provider: "hcaptcha", minScore: 0.5 }, { success: true });
    assert.deepStrictEqual((await hcaptcha.service.verify("tok")).errorCodes, ["missing-score"]);
    // Turnstile answers never do: the configuration is refused instead of every caller
    const turnstile = new CaptchaService(
      "Captcha",
      new CaptchaServiceParameters().load({ provider: "cloudflare", secret: "sec", minScore: 0.5 })
    );
    assert.throws(() => turnstile.resolve(), /minScore cannot be used with the cloudflare provider/);
    const schema: any = JSON.parse(readFileSync("webda.module.json", "utf-8")).moddas["Webda/CaptchaService"].Schema;
    assert.deepStrictEqual(
      { ...schema.properties.minScore, description: undefined },
      { type: "number", minimum: 0, maximum: 1, description: undefined }
    );
  }

  @test
  async theSecretCanBeEncrypted() {
    for (const provider of ["google", "cloudflare", "hcaptcha"]) {
      const secret = new SecretString("sec", "local");
      const service = new CaptchaService(
        "Captcha",
        new CaptchaServiceParameters().load({ provider, secret, timeoutMs: 1000 })
      );
      service.resolve();
      assert.strictEqual((service.getProvider(provider) as any).config.secret, "sec");
    }
    const schema: any = JSON.parse(readFileSync("webda.module.json", "utf-8")).moddas["Webda/CaptchaService"].Schema;
    assert.strictEqual(schema.properties.secret["x-webda-secret"], true);
  }
}
