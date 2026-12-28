import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import {
  HttpContext,
  RefreshToken,
  registerProtectedResource,
  registerUserResolver,
  RevokedAccess,
  unregisterProtectedResource,
  useService
} from "@webda/core";
import type { WebContext } from "@webda/core";
import { OAuthTest, query, registerTestOperations, unregisterTestOperations } from "./test/oauthtest.js";
import { OAuthDeviceCode, OAuthGrant } from "./models.model.js";
import { DEVICE_GRANT } from "./oauthserver.service.js";
import { sha256 } from "./devicecode.js";

@suite
class DeviceFlowTest extends OAuthTest {
  /** @override */
  async beforeEach() {
    await super.beforeEach();
    registerTestOperations();
    for await (const d of OAuthDeviceCode.iterate("userCode != ''", [])) await d.ref().delete();
    for await (const t of RefreshToken.iterate("userId = 'u1'", [])) await t.ref().delete();
    for await (const r of RevokedAccess.iterate("key = 'user:u1'", [])) await r.ref().delete();
    for await (const g of OAuthGrant.iterate("uuid != ''", [])) await g.ref().delete();
    useService<any>("OAuthServer").lookupFailures.clear();
  }

  /** @override */
  async afterEach() {
    vi.restoreAllMocks();
    unregisterTestOperations();
    await super.afterEach();
  }

  /**
   * @param deviceCode - device_code
   * @param clientId - client_id
   * @returns the token endpoint response
   */
  poll(deviceCode: string, clientId: string = "webda-cli") {
    return this.tokenRequest({ grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: clientId });
  }

  /**
   * Start a device flow and approve it in a browser as u1
   * @param scope - requested scope
   * @param operations - operations selected on the consent page
   * @returns the device_code
   */
  async approved(scope: string, operations: string[]): Promise<string> {
    const start = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope });
    const b = await this.browser();
    await this.login(b, "u1");
    await this.op(b, "OAuth.Device.Lookup", { userCode: start.body.user_code });
    const req = await this.op(b, "OAuth.Consent.Get");
    await this.op(b, "OAuth.Consent.Decide", { allow: true, operations, csrf: req.csrf });
    return start.body.device_code;
  }

  @test
  async deviceFlowApprove() {
    const start = await this.form("/oauth/device_authorization", {
      client_id: "webda-cli",
      scope: "Task.* offline_access",
      hostname: "box"
    });
    assert.match(start.body.user_code, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    assert.strictEqual(start.body.verification_uri, "http://test.webda.io/oauth/device");
    // The user types the code he reads on the device: no link carries it
    assert.strictEqual(start.body.verification_uri_complete, undefined);
    assert.strictEqual(start.body.interval, 5);
    const poll = () => this.poll(start.body.device_code);
    assert.strictEqual((await poll()).body.error, "authorization_pending");
    assert.strictEqual((await poll()).body.error, "slow_down"); // polled within interval
    const b = await this.browser();
    await this.login(b, "u1");
    const { redirect } = await this.op(b, "OAuth.Device.Lookup", { userCode: start.body.user_code.toLowerCase() });
    assert.strictEqual(redirect, "http://test.webda.io/oauth/consent");
    const req = await this.op(b, "OAuth.Consent.Get");
    assert.strictEqual(req.flow, "device");
    assert.strictEqual(req.hostname, "box");
    // What the server saw of the request: its code, where and when it came from
    assert.strictEqual(req.device.userCode, start.body.user_code);
    assert.strictEqual(req.device.requestedFrom, "127.0.0.1");
    assert.ok(Math.abs(req.device.requestedAt - Date.now()) < 60000);
    assert.strictEqual(req.rememberable, false);
    await this.op(b, "OAuth.Consent.Decide", { allow: true, operations: ["Task.Get"], csrf: req.csrf });
    await this.advancePoll(start.body.device_code); // sets lastPolledAt in the past
    const tokens = await poll();
    assert.strictEqual(tokens.status, 200);
    assert.strictEqual(tokens.body.scope, "Task.Get offline_access");
    assert.ok(tokens.body.refresh_token);
    const claims = await useService("TokenService").verifyAccess(tokens.body.access_token);
    assert.strictEqual(claims!.sub, "u1");
    assert.strictEqual(claims!.client_id, "webda-cli");
    await this.advancePoll(start.body.device_code);
    assert.strictEqual((await poll()).body.error, "invalid_grant"); // consumed
  }

  @test
  async deviceFlowDenyAndExpire() {
    const start = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    const b = await this.browser();
    await this.login(b, "u1");
    await this.op(b, "OAuth.Device.Lookup", { userCode: start.body.user_code });
    const req = await this.op(b, "OAuth.Consent.Get");
    const { redirect } = await this.op(b, "OAuth.Consent.Decide", { allow: false, operations: [], csrf: req.csrf });
    assert.strictEqual(query(redirect).error, "access_denied");
    await this.advancePoll(start.body.device_code);
    assert.strictEqual(
      (
        await this.tokenRequest({
          grant_type: DEVICE_GRANT,
          device_code: start.body.device_code,
          client_id: "webda-cli"
        })
      ).body.error,
      "access_denied"
    );
    // The denied record is deleted
    assert.ok(!(await OAuthDeviceCode.ref(start.body.user_code.replace("-", "")).exists()));
    const second = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    await OAuthDeviceCode.ref({ userCode: second.body.user_code.replace("-", "") } as any).patch({
      expiresAt: Date.now() - 1
    } as any);
    assert.strictEqual(
      (
        await this.tokenRequest({
          grant_type: DEVICE_GRANT,
          device_code: second.body.device_code,
          client_id: "webda-cli"
        })
      ).body.error,
      "expired_token"
    );
  }

  @test
  async deviceFlowRules() {
    assert.strictEqual(
      (await this.form("/oauth/device_authorization", { client_id: "app", scope: "Task.*" })).body.error,
      "unauthorized_client"
    );
    const start = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    const tampered = start.body.device_code.replace(/\.(.)/, (_m: string, c: string) => "." + (c === "A" ? "B" : "A"));
    assert.strictEqual(
      (await this.tokenRequest({ grant_type: DEVICE_GRANT, device_code: tampered, client_id: "webda-cli" })).body.error,
      "invalid_grant"
    );
    // remembered consent never skips the device page
    await OAuthGrant.create({
      uuid: "u1:webda-cli",
      userId: "u1",
      clientId: "webda-cli",
      scope: "*",
      createdAt: 0,
      lastUsedAt: 0,
      expiresAt: Date.now() + 1e6
    } as any);
    const b = await this.browser();
    await this.login(b, "u1");
    assert.strictEqual(
      (await this.op(b, "OAuth.Device.Lookup", { userCode: start.body.user_code })).redirect,
      "http://test.webda.io/oauth/consent"
    );
  }

  @test
  async deviceLookupRateLimited() {
    const b = await this.browser();
    await this.login(b, "u1");
    for (let i = 0; i < 5; i++) {
      await assert.rejects(() => this.op(b, "OAuth.Device.Lookup", { userCode: "BCDF-GHJK" }), /404|NotFound/);
    }
    await assert.rejects(() => this.op(b, "OAuth.Device.Lookup", { userCode: "BCDF-GHJK" }), /429|TooMany/);
  }

  @test
  async deviceAuthorizationValidation() {
    const unknown = await this.form("/oauth/device_authorization", { client_id: "nope", scope: "Task.*" });
    assert.strictEqual(unknown.status, 400);
    assert.strictEqual(unknown.body.error, "unauthorized_client");
    assert.strictEqual(unknown.headers["Cache-Control"], "no-store");
    assert.strictEqual(
      (await this.form("/oauth/device_authorization", { scope: "Task.*" })).body.error,
      "unauthorized_client"
    );
    for (const scope of ["Task.?", "offline_access", "x".repeat(1100)]) {
      const res = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope });
      assert.strictEqual(res.status, 400, scope);
      assert.strictEqual(res.body.error, "invalid_scope", scope);
    }
    const start = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" }, true);
    assert.strictEqual(start.status, 200);
    assert.strictEqual(start.headers["Cache-Control"], "no-store");
    assert.strictEqual(start.body.expires_in, 600);
    const [userCode, secret] = start.body.device_code.split(".");
    assert.strictEqual(userCode, start.body.user_code.replace("-", ""));
    assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
    const stored = await OAuthDeviceCode.ref(userCode).get();
    // Only the hash of the secret is stored
    assert.strictEqual(stored.secretHash, sha256(secret));
    assert.ok(!JSON.stringify(stored).includes(secret));
    assert.strictEqual(stored.status, "pending");
    assert.strictEqual(stored.requestedScope, "Task.*");
    assert.strictEqual(stored.interval, 5);
  }

  @test
  async deviceUserCodeCollisionRetried() {
    const devicecode = await import("./devicecode.js");
    const first = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    const taken = first.body.user_code.replace("-", "");
    const server = useService<any>("OAuthServer");
    let calls = 0;
    vi.spyOn(server, "newUserCode").mockImplementation(() => (++calls < 3 ? taken : devicecode.generateUserCode()));
    const second = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    assert.strictEqual(second.status, 200);
    assert.notStrictEqual(second.body.user_code, first.body.user_code);
    assert.strictEqual(calls, 3);
    // The existing record is untouched
    assert.strictEqual(
      (await OAuthDeviceCode.ref(taken).get()).secretHash,
      sha256(first.body.device_code.split(".")[1])
    );
    // Bounded: a generator stuck on taken codes fails
    vi.spyOn(server, "newUserCode").mockImplementation(() => taken);
    const stuck = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    assert.strictEqual(stuck.status, 500);
    assert.strictEqual(stuck.body.error, "server_error");
  }

  @test
  async devicePollingRules() {
    const start = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    const code = start.body.device_code;
    const userCode = code.split(".")[0];
    assert.strictEqual(
      (await this.tokenRequest({ grant_type: DEVICE_GRANT, client_id: "webda-cli" })).body.error,
      "invalid_request"
    );
    assert.strictEqual((await this.poll("garbage")).body.error, "invalid_grant");
    assert.strictEqual((await this.poll("BCDFGHJK.secret")).body.error, "invalid_grant");
    // Only device clients, and bound to its client
    assert.strictEqual((await this.poll(code, "app")).body.error, "unauthorized_client");
    const clients = useService<any>("OAuthServer").getParameters().clients;
    clients.tv = { name: "TV", redirect_uris: [], deviceFlow: true };
    try {
      assert.strictEqual((await this.poll(code, "tv")).body.error, "invalid_grant");
    } finally {
      delete clients.tv;
    }
    const first = await this.poll(code);
    assert.strictEqual(first.status, 400);
    assert.strictEqual(first.body.error, "authorization_pending");
    assert.strictEqual(first.headers["Cache-Control"], "no-store");
    assert.strictEqual((await this.poll(code)).body.error, "slow_down");
    assert.strictEqual((await OAuthDeviceCode.ref(userCode).get()).interval, 10);
    // 6 s later is still too fast for the raised interval
    await OAuthDeviceCode.ref(userCode).patch({ lastPolledAt: Date.now() - 6000 } as any);
    assert.strictEqual((await this.poll(code)).body.error, "slow_down");
    assert.strictEqual((await OAuthDeviceCode.ref(userCode).get()).interval, 15);
    await OAuthDeviceCode.ref(userCode).patch({ lastPolledAt: Date.now() - 16_000 } as any);
    assert.strictEqual((await this.poll(code)).body.error, "authorization_pending");
    // An expired code is expired whatever its status
    await OAuthDeviceCode.ref(userCode).patch({ expiresAt: Date.now() - 1, lastPolledAt: 0 } as any);
    assert.strictEqual((await this.poll(code)).body.error, "expired_token");
  }

  @test
  async deviceTokensWithoutOfflineAccess() {
    const code = await this.approved("Task.*", ["Task.Get", "Task.Update"]);
    await this.advancePoll(code);
    const tokens = await this.poll(code);
    assert.strictEqual(tokens.status, 200);
    assert.strictEqual(tokens.body.scope, "Task.Get Task.Update");
    assert.strictEqual(tokens.body.refresh_token, undefined);
  }

  @test
  async deviceConcurrentExchangeSingleUse() {
    const code = await this.approved("Task.* offline_access", ["Task.Get"]);
    await this.advancePoll(code);
    const results = await Promise.all([this.poll(code), this.poll(code), this.poll(code)]);
    assert.strictEqual(results.filter(r => r.status === 200).length, 1);
    for (const r of results.filter(r => r.status !== 200)) {
      assert.ok(["invalid_grant", "slow_down"].includes(r.body.error), r.body.error);
    }
    assert.strictEqual((await OAuthDeviceCode.ref(code.split(".")[0]).get()).status, "consumed");
  }

  @test
  async deviceConsumeConditionFailure() {
    const code = await this.approved("Task.*", ["Task.Get"]);
    await this.advancePoll(code);
    const userCode = code.split(".")[0];
    // Another exchange consumes the code between the read and the compare-and-set
    const server = useService<any>("OAuthServer");
    const original = server.issueTokens.bind(server);
    const issue = vi.spyOn(server, "issueTokens").mockImplementation(original as any);
    const repo = OAuthDeviceCode.ref(userCode);
    const get = repo.get.bind(repo);
    const stale = await get();
    await repo.patch({ status: "consumed" } as any);
    vi.spyOn(OAuthDeviceCode, "ref").mockReturnValue({
      get: async () => stale,
      exists: async () => true,
      patch: (data: any, field?: any, cond?: any) => repo.patch(data, field, cond),
      delete: () => repo.delete()
    } as any);
    assert.strictEqual((await this.poll(code)).body.error, "invalid_grant");
    assert.strictEqual(issue.mock.calls.length, 0);
  }

  @test
  async deviceConsumeStoreFailure() {
    const code = await this.approved("Task.*", ["Task.Get"]);
    await this.advancePoll(code);
    const server = useService<any>("OAuthServer");
    const repo = OAuthDeviceCode.ref(code.split(".")[0]);
    const stored = await repo.get();
    let exists = async () => true;
    vi.spyOn(OAuthDeviceCode, "ref").mockReturnValue({
      get: async () => stored,
      exists: () => exists(),
      patch: async (_data: any, field?: any) => {
        if (field === "status") throw new Error("store down");
      }
    } as any);
    // The failure is not taken for a lost race while the code is still there
    await assert.rejects(() => server.exchangeDevice({ device_code: code, client_id: "webda-cli" }), /store down/);
    // Swept between the read and the compare-and-set
    let reads = 0;
    exists = async () => reads++ === 0;
    await assert.rejects(
      () => server.exchangeDevice({ device_code: code, client_id: "webda-cli" }),
      /Invalid device code/
    );
  }

  @test
  async requestsWithoutClientAddressShareOneRateLimitKey() {
    const server = useService<any>("OAuthServer");
    vi.spyOn(HttpContext.prototype, "getClientIp").mockReturnValue(undefined as any);
    const start = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    assert.strictEqual(start.status, 200);
    assert.deepStrictEqual([...server.deviceRequests.keys()], ["ip:unknown"]);
    const b = await this.browser();
    await this.login(b, "u1");
    await assert.rejects(() => this.op(b, "OAuth.Device.Lookup", { userCode: "BCDF-GHJK" }), /404/);
    assert.ok(server.lookupFailures.has("ip:unknown"));
  }

  @test
  async deviceLookupRules() {
    const anonymous = await this.browser();
    await assert.rejects(() => this.op(anonymous, "OAuth.Device.Lookup", { userCode: "BCDF-GHJK" }), /401/);
    const start = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    const b = await this.browser();
    await this.login(b, "u1");
    // Spaces, dashes and case are normalized
    const typed = ` ${start.body.user_code.toLowerCase().replace("-", " ")} `;
    assert.ok((await this.op(b, "OAuth.Device.Lookup", { userCode: typed })).redirect);
    // Malformed input is a plain failure
    await assert.rejects(() => this.op(b, "OAuth.Device.Lookup", { userCode: "AAAA-AAAA" }), /404/);
    await assert.rejects(() => this.op(b, "OAuth.Device.Lookup", { userCode: 42 }), /400/);
    // A code no longer pending cannot be looked up again
    const userCode = start.body.user_code.replace("-", "");
    await OAuthDeviceCode.ref(userCode).patch({ status: "approved" } as any);
    await assert.rejects(() => this.op(b, "OAuth.Device.Lookup", { userCode: start.body.user_code }), /404/);
    // Nor an expired one
    const other = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    await OAuthDeviceCode.ref(other.body.user_code.replace("-", "")).patch({ expiresAt: Date.now() - 1 } as any);
    await assert.rejects(() => this.op(b, "OAuth.Device.Lookup", { userCode: other.body.user_code }), /404/);
    // Every failure has the same message
    const messages = new Set<string>();
    for (const userCode of ["AAAA-AAAA", start.body.user_code]) {
      await this.op(b, "OAuth.Device.Lookup", { userCode }).catch(err => messages.add(err.message));
    }
    assert.strictEqual(messages.size, 1);
  }

  @test
  async deviceLookupSuccessIsNotAFailure() {
    const start = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    const b = await this.browser();
    await this.login(b, "u1");
    for (let i = 0; i < 4; i++) {
      await assert.rejects(() => this.op(b, "OAuth.Device.Lookup", { userCode: "BCDF-GHJK" }), /404/);
    }
    await this.op(b, "OAuth.Device.Lookup", { userCode: start.body.user_code });
    await assert.rejects(() => this.op(b, "OAuth.Device.Lookup", { userCode: "BCDF-GHJK" }), /404/);
    // Five failures: even a valid code is refused now
    await assert.rejects(() => this.op(b, "OAuth.Device.Lookup", { userCode: start.body.user_code }), /429/);
  }

  @test
  async deviceAuthorizationRateLimitedPerIp() {
    for (let i = 0; i < 20; i++) {
      const res = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    }
    let stored = 0;
    for await (const _ of OAuthDeviceCode.iterate("userCode != ''", [])) stored++;
    assert.strictEqual(stored, 20);
    // The 21st request in the window is refused before anything is stored, invalid requests count too
    const refused = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    assert.strictEqual(refused.status, 429);
    assert.strictEqual(refused.body.error, "slow_down");
    assert.strictEqual(refused.headers["Cache-Control"], "no-store");
    assert.strictEqual((await this.form("/oauth/device_authorization", { client_id: "nope" })).status, 429);
    stored = 0;
    for await (const _ of OAuthDeviceCode.iterate("userCode != ''", [])) stored++;
    assert.strictEqual(stored, 20);
    // The window is 10 minutes, and the sweep forgets what is out of it
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 600_001);
    await useService<any>("OAuthServer").sweep();
    assert.strictEqual(useService<any>("OAuthServer").deviceRequests.size, 0);
    const later = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    assert.strictEqual(later.status, 200, JSON.stringify(later.body));
  }

  @test
  async deviceLookupRateLimitedPerIp() {
    const start = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    // New sessions do not reset the client IP budget
    for (let i = 0; i < 20; i++) {
      const b = await this.browser();
      await this.login(b, `u${i}`);
      await assert.rejects(() => this.op(b, "OAuth.Device.Lookup", { userCode: "BCDF-GHJK" }), /404/);
    }
    const fresh = await this.browser();
    await this.login(fresh, "u1");
    await assert.rejects(() => this.op(fresh, "OAuth.Device.Lookup", { userCode: start.body.user_code }), /429/);
    // The window is 10 minutes
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 600_001);
    await OAuthDeviceCode.ref(start.body.user_code.replace("-", "")).patch({ expiresAt: now + 3_600_000 } as any);
    assert.ok((await this.op(fresh, "OAuth.Device.Lookup", { userCode: start.body.user_code })).redirect);
  }

  @test
  async deviceFamilyMintsClientResources() {
    registerProtectedResource({ path: "/mcp" });
    const clients = useService<any>("OAuthServer").getParameters().clients;
    const ctx = await this.newWebContext<WebContext>(new HttpContext("test.webda.io", "GET", "/", "http", 80, {}));
    const mcp = `${useService<any>("OAuthServer").issuer(ctx)}/mcp`;
    clients["webda-cli"].resources = [mcp];
    try {
      const start = await this.form("/oauth/device_authorization", {
        client_id: "webda-cli",
        scope: "Task.* offline_access"
      });
      const b = await this.browser();
      await this.login(b, "u1");
      await this.op(b, "OAuth.Device.Lookup", { userCode: start.body.user_code });
      const req = await this.op(b, "OAuth.Consent.Get");
      assert.deepStrictEqual(req.resources, [mcp]);
      await this.op(b, "OAuth.Consent.Decide", { allow: true, operations: ["Task.Get"], csrf: req.csrf });
      await this.advancePoll(start.body.device_code);
      const tokens = await this.poll(start.body.device_code);
      assert.strictEqual(tokens.status, 200, JSON.stringify(tokens.body));
      const service = useService("TokenService");
      const app = await service.verifyAccess(tokens.body.access_token);
      assert.strictEqual(app?.aud, "webda-access");
      const stored = await RefreshToken.query(`family = '${app!.fam}'`);
      assert.deepStrictEqual(stored.results[0].resources, [mcp]);
      const bound = await this.tokenRequest({
        grant_type: "refresh_token",
        refresh_token: tokens.body.refresh_token,
        client_id: "webda-cli",
        resource: mcp
      });
      assert.strictEqual(bound.status, 200, JSON.stringify(bound.body));
      const claims = await service.verifyAccess(bound.body.access_token, { audience: mcp });
      assert.strictEqual(claims?.aud, mcp);
      assert.strictEqual(claims?.fam, app!.fam);
    } finally {
      delete clients["webda-cli"].resources;
      unregisterProtectedResource("/mcp");
    }
  }

  @test
  async builtInClientIsOffUnlessListed() {
    const clients = useService<any>("OAuthServer").getParameters().clients;
    const saved = clients["webda-cli"];
    delete clients["webda-cli"];
    try {
      const res = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error, "unauthorized_client");
    } finally {
      clients["webda-cli"] = saved;
    }
  }

  @test
  async deviceRequestNamesItsScope() {
    // The built-in client has no default scope: nothing is asked for the device
    const res = await this.form("/oauth/device_authorization", { client_id: "webda-cli" });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, "invalid_scope");
    // A request for everything is shown operation by operation, none ticked for the user
    const start = await this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "* offline_access" });
    const b = await this.browser();
    await this.login(b, "u1");
    await this.op(b, "OAuth.Device.Lookup", { userCode: start.body.user_code });
    const req = await this.op(b, "OAuth.Consent.Get");
    const ids = req.operations.flatMap(g => g.ids);
    assert.ok(ids.length > 0);
    assert.deepStrictEqual(
      ids.filter(i => i.preselected),
      []
    );
    assert.strictEqual(req.offlineAccess, true);
    // The name given by the device is absent when it gave none, and the facts stay
    assert.strictEqual(req.hostname, undefined);
    assert.strictEqual(req.device.userCode, start.body.user_code);
    // A consent page opened after the device code is gone still shows the code it is about
    await OAuthDeviceCode.ref(start.body.user_code.replace("-", "")).delete();
    const gone = await this.op(b, "OAuth.Consent.Get");
    assert.deepStrictEqual(gone.device, { userCode: start.body.user_code });
  }

  /**
   * Poll an approved device code and check that it gives nothing any more
   * @param code - device_code
   */
  async assertRevoked(code: string): Promise<void> {
    await this.advancePoll(code);
    const res = await this.poll(code);
    assert.strictEqual(res.status, 400, JSON.stringify(res.body));
    assert.strictEqual(res.body.error, "invalid_grant");
    assert.strictEqual(res.body.access_token, undefined);
    // Nothing usable is left behind
    assert.strictEqual((await RefreshToken.query("userId = 'u1' AND revokedAt IS NULL")).results.length, 0);
  }

  @test
  async approvedDeviceEndsWithTheRevocationOfTheUser() {
    const tokens = useService("TokenService");
    await tokens.revokeUser("u1");
    const code = await this.approved("Task.* offline_access", ["Task.Get"]);
    const consentedAt = (await OAuthDeviceCode.query("status = 'approved'")).results[0].identity!.consentedAt!;
    // The tokens of the user are revoked a moment after the consent
    const spy = vi.spyOn(Date, "now").mockReturnValue(consentedAt + 1000);
    try {
      await tokens.revokeUser("u1");
    } finally {
      spy.mockRestore();
    }
    // The entry outlives the approved codes
    const entry = await RevokedAccess.ref({ key: "user:u1" } as any).get();
    assert.ok(entry.expiresAt >= consentedAt + 600 * 1000);
    await this.assertRevoked(code);
    // A consent given after the revocation holds
    await RevokedAccess.ref({ key: "user:u1" } as any).delete();
    (tokens as any).revocationHits.clear();
    const later = await this.approved("Task.*", ["Task.Get"]);
    await this.advancePoll(later);
    assert.strictEqual((await this.poll(later)).status, 200);
  }

  @test
  async approvedDeviceEndsWithThePasswordChange() {
    const code = await this.approved("Task.* offline_access", ["Task.Get"]);
    registerUserResolver({ resolve: async () => ({ password: { changedAt: Date.now() + 1000 } }) } as any);
    try {
      await this.assertRevoked(code);
    } finally {
      registerUserResolver(undefined);
    }
  }

  @test
  async approvedDeviceIsRefusedWhenTheUserCannotBeRead() {
    const code = await this.approved("Task.* offline_access", ["Task.Get"]);
    await this.advancePoll(code);
    registerUserResolver({
      resolve: async () => {
        throw new Error("store down");
      }
    } as any);
    try {
      const res = await this.poll(code);
      assert.strictEqual(res.status, 500, JSON.stringify(res.body));
      assert.strictEqual(res.body.access_token, undefined);
    } finally {
      registerUserResolver(undefined);
    }
    assert.strictEqual((await RefreshToken.query("userId = 'u1' AND revokedAt IS NULL")).results.length, 0);
  }

  @test
  async deviceGrantStopsBeingRefreshed() {
    const tokens = await this.poll(
      await this.approved("Task.* offline_access", ["Task.Get"]).then(async code => {
        await this.advancePoll(code);
        return code;
      })
    );
    assert.strictEqual(tokens.status, 200, JSON.stringify(tokens.body));
    const refresh = (refresh_token: string) =>
      this.tokenRequest({ grant_type: "refresh_token", refresh_token, client_id: "webda-cli" });
    const rotated = await refresh(tokens.body.refresh_token);
    assert.strictEqual(rotated.status, 200, JSON.stringify(rotated.body));
    // 30 days after the consent the grant ends, however often it was refreshed
    const claims = await useService("TokenService").verifyAccess(rotated.body.access_token);
    for (const token of (await RefreshToken.query(`family = '${claims!.fam}'`)).results) {
      await token.ref().patch({ createdAt: Date.now() - 31 * 24 * 3600 * 1000 } as any);
    }
    const late = await refresh(rotated.body.refresh_token);
    assert.strictEqual(late.status, 400);
    assert.strictEqual(late.body.error, "invalid_grant");
    assert.strictEqual(await useService("TokenService").verifyAccess(rotated.body.access_token), undefined);
  }

  @test
  async oneIPv6NetworkIsOneAddress() {
    const start = () => this.form("/oauth/device_authorization", { client_id: "webda-cli", scope: "Task.*" });
    for (let i = 1; i <= 20; i++) {
      this.clientIp = `2001:db8:1:2::${i}`;
      assert.strictEqual((await start()).status, 200);
    }
    this.clientIp = "2001:db8:1:2::21";
    assert.strictEqual((await start()).status, 429);
    this.clientIp = "2001:db8:1:3::1";
    assert.strictEqual((await start()).status, 200);
  }

  @test
  async deletedUserGetsNoToken() {
    const users = new Set(["u1"]);
    registerUserResolver({ resolve: async (id: string) => (users.has(id) ? { id } : undefined) } as any);
    // As the session manager does when it loads the session of a user that has an object
    const login = this.login.bind(this);
    this.login = async (browser, userId) => {
      await login(browser, userId);
      browser.ctx.getSession().hadUser = true;
    };
    try {
      const flow = await this.consentFlow({ scope: "Task.* offline_access", operations: ["Task.Get"] });
      const kept = await this.consentFlow({ scope: "Task.* offline_access", operations: ["Task.Get"] });
      const device = await this.approved("Task.* offline_access", ["Task.Get"]);
      const code = ({ code, verifier, redirectUri }: typeof flow) =>
        this.tokenRequest({
          grant_type: "authorization_code",
          client_id: "app",
          code,
          code_verifier: verifier,
          redirect_uri: redirectUri
        });
      assert.strictEqual((await code(kept)).status, 200);
      const tokens = (await RefreshToken.query("")).results.length;
      users.clear();
      await this.advancePoll(device);
      for (const answer of [await code(flow), await this.poll(device)]) {
        assert.strictEqual(answer.status, 400);
        assert.strictEqual(answer.body.error, "invalid_grant");
      }
      assert.strictEqual((await RefreshToken.query("")).results.length, tokens);
    } finally {
      this.login = login;
      registerUserResolver(undefined);
    }
  }
}
