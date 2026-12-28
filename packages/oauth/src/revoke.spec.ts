import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { RefreshToken, useService } from "@webda/core";
import { recordAttempt } from "./attempts.js";
import { OAuthTest, registerTestOperations, unregisterTestOperations } from "./test/oauthtest.js";
import { OAuthCode, OAuthDeviceCode, OAuthGrant, OAuthRegisteredClient } from "./models.model.js";
import { OAuthServer } from "./oauthserver.service.js";

@suite
class RevokeTest extends OAuthTest {
  /** @override */
  async beforeEach() {
    await super.beforeEach();
    registerTestOperations();
    // The store outlives a test: start from no OAuth record
    for await (const t of RefreshToken.iterate("hash != ''", [])) await t.ref().delete();
    for await (const c of OAuthCode.iterate("hash != ''", [])) await c.ref().delete();
    for await (const d of OAuthDeviceCode.iterate("userCode != ''", [])) await d.ref().delete();
    for await (const g of OAuthGrant.iterate("uuid != ''", [])) await g.ref().delete();
  }

  /** @override */
  async afterEach() {
    unregisterTestOperations();
    useService<any>("TokenService").getParameters().refreshReuseInterval = 10;
    await super.afterEach();
  }

  @test
  async revokeRefreshTokenKillsAccessToken() {
    const t = await this.fullTokens({ scope: "Task.* offline_access" });
    const res = await this.form("/oauth/revoke", { token: t.refresh_token, client_id: "app" });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers["Cache-Control"], "no-store");
    assert.strictEqual(await useService("TokenService").verifyAccess(t.access_token), undefined);
    assert.strictEqual(
      (await this.tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: "app" })).body
        .error,
      "invalid_grant"
    );
  }

  @test
  async revokeAccessTokenAndUnknownToken() {
    const t = await this.fullTokens({ scope: "Task.* offline_access" });
    assert.strictEqual((await this.form("/oauth/revoke", { token: t.access_token, client_id: "app" })).status, 200);
    assert.strictEqual(await useService("TokenService").verifyAccess(t.access_token), undefined);
    // The access token revokes its family: the refresh token is dead too
    assert.strictEqual(
      (await this.tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: "app" })).body
        .error,
      "invalid_grant"
    );
    assert.strictEqual((await this.form("/oauth/revoke", { token: "garbage", client_id: "app" })).status, 200);
  }

  @test
  async revokeJsonBody() {
    const t = await this.fullTokens({ scope: "Task.* offline_access" });
    const res = await this.form(
      "/oauth/revoke",
      { token: t.refresh_token, token_type_hint: "refresh_token", client_id: "app" },
      true
    );
    assert.strictEqual(res.status, 200);
    assert.strictEqual(await useService("TokenService").verifyAccess(t.access_token), undefined);
  }

  @test
  async revokeOtherClientsTokenIgnored() {
    const t = await this.fullTokens({ scope: "Task.* offline_access" });
    assert.strictEqual(
      (await this.form("/oauth/revoke", { token: t.refresh_token, client_id: "webda-cli" })).status,
      200
    );
    assert.strictEqual(
      (await this.form("/oauth/revoke", { token: t.access_token, client_id: "webda-cli" })).status,
      200
    );
    assert.ok(await useService("TokenService").verifyAccess(t.access_token));
  }

  @test
  async revokeRequiresTokenAndClient() {
    const t = await this.fullTokens({ scope: "Task.* offline_access" });
    const missing = await this.form("/oauth/revoke", { token: t.refresh_token });
    assert.strictEqual(missing.status, 400);
    assert.strictEqual(missing.body.error, "invalid_request");
    assert.strictEqual((await this.form("/oauth/revoke", { client_id: "app" })).body.error, "invalid_request");
    const unknown = await this.form("/oauth/revoke", { token: t.refresh_token, client_id: "nope" });
    // RFC 7009 §2.2: a token that is not one of the client is ignored
    assert.strictEqual(unknown.status, 200);
    assert.ok(await useService("TokenService").verifyAccess(t.access_token));
  }

  @test
  async sessionsGrantsRevokeForget() {
    const b = await this.browser();
    const t = await this.fullTokens({ scope: "Task.* offline_access", browser: b, remember: true });
    const sessions = await this.op(b, "OAuth.Sessions");
    assert.strictEqual(sessions.length, 1);
    assert.strictEqual(sessions[0].clientId, "app");
    assert.strictEqual(sessions[0].family, t.family);
    assert.strictEqual(sessions[0].name, "App");
    assert.strictEqual(sessions[0].scope, "Task.* offline_access");
    const grants = await this.op(b, "OAuth.Grants");
    assert.strictEqual(grants.length, 1);
    assert.strictEqual(grants[0].clientId, "app");
    assert.strictEqual(grants[0].scope, "Task.* offline_access");
    await this.op(b, "OAuth.Forget", { clientId: "app" });
    assert.strictEqual((await this.op(b, "OAuth.Grants")).length, 0);
    assert.ok(await useService("TokenService").verifyAccess(t.access_token), "forget keeps tokens");
    await this.op(b, "OAuth.Revoke", { clientId: "app" });
    assert.strictEqual(await useService("TokenService").verifyAccess(t.access_token), undefined);
    assert.strictEqual((await this.op(b, "OAuth.Sessions")).length, 0);
    // another user's family cannot be revoked
    const other = await this.fullTokens({ scope: "Task.* offline_access", user: "u2" });
    await this.op(b, "OAuth.Revoke", { family: other.family });
    assert.ok(await useService("TokenService").verifyAccess(other.access_token));
  }

  @test
  async sessionsCarryCreationAndLastUse() {
    const b = await this.browser();
    const before = Date.now();
    const t = await this.fullTokens({ scope: "Task.* offline_access", browser: b });
    const [created] = await this.op(b, "OAuth.Sessions");
    assert.ok(created.createdAt >= before && created.createdAt <= Date.now(), JSON.stringify(created));
    assert.strictEqual(created.lastUsedAt, undefined);
    const refreshed = await this.tokenRequest({
      grant_type: "refresh_token",
      refresh_token: t.refresh_token!,
      client_id: "app"
    });
    assert.strictEqual(refreshed.status, 200, JSON.stringify(refreshed.body));
    const [rotated] = await this.op(b, "OAuth.Sessions");
    // The family keeps its creation time, the rotation is its last use
    assert.strictEqual(rotated.family, t.family);
    assert.strictEqual(rotated.createdAt, created.createdAt);
    assert.ok(rotated.lastUsedAt >= created.createdAt);
  }

  @test
  async aReplayWithinTheGraceKeepsOneSession() {
    // the grace alone: the replay below comes right after the rotation (reset in afterEach)
    useService<any>("TokenService").getParameters().refreshReuseInterval = 0;
    // the client lost the answer of its refresh and retries: the family is still one session, with the new token
    const b = await this.browser();
    const t = await this.fullTokens({ scope: "Task.* offline_access", browser: b });
    const refresh = () =>
      this.tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token!, client_id: "app" });
    const first = await refresh();
    assert.strictEqual(first.status, 200, JSON.stringify(first.body));
    const replay = await refresh();
    assert.strictEqual(replay.status, 200, JSON.stringify(replay.body));
    assert.notStrictEqual(replay.body.refresh_token, first.body.refresh_token);
    const sessions = await this.op(b, "OAuth.Sessions");
    assert.deepStrictEqual(
      sessions.map((s: any) => s.family),
      [t.family]
    );
    // the retired token is dead, the replayed one works
    const retired = await this.tokenRequest({
      grant_type: "refresh_token",
      refresh_token: first.body.refresh_token,
      client_id: "app"
    });
    assert.strictEqual(retired.status, 400);
    assert.strictEqual(retired.body.error, "invalid_grant");
  }

  @test
  async revokeOneFamily() {
    const b = await this.browser();
    const first = await this.fullTokens({ scope: "Task.* offline_access", browser: b });
    const second = await this.fullTokens({ scope: "Task.* offline_access", browser: b });
    assert.strictEqual((await this.op(b, "OAuth.Sessions")).length, 2);
    await this.op(b, "OAuth.Revoke", { family: first.family });
    assert.strictEqual(await useService("TokenService").verifyAccess(first.access_token), undefined);
    assert.ok(await useService("TokenService").verifyAccess(second.access_token));
    const sessions = await this.op(b, "OAuth.Sessions");
    assert.deepStrictEqual(
      sessions.map((s: any) => s.family),
      [second.family]
    );
  }

  @test
  async sessionsListOnlyLiveFamilies() {
    const b = await this.browser();
    // Without offline_access the refresh record is expired, not revoked: not a live session
    const online = await this.fullTokens({ scope: "Task.*", browser: b });
    assert.strictEqual(online.refresh_token, undefined);
    assert.strictEqual((await this.op(b, "OAuth.Sessions")).length, 0);
    // Rotated: only the current token of the family is listed, with its last use
    const offline = await this.fullTokens({ scope: "Task.* offline_access", browser: b });
    const refreshed = await this.tokenRequest({
      grant_type: "refresh_token",
      refresh_token: offline.refresh_token,
      client_id: "app"
    });
    assert.strictEqual(refreshed.status, 200);
    const sessions = await this.op(b, "OAuth.Sessions");
    assert.strictEqual(sessions.length, 1);
    assert.strictEqual(sessions[0].family, offline.family);
    assert.ok(sessions[0].lastUsedAt);
    // A first-party login (no client) is not a connected app
    await useService("TokenService").issue(b.ctx.getSession());
    assert.strictEqual((await this.op(b, "OAuth.Sessions")).length, 1);
    // Revoking by client also kills a family without refresh token
    await this.op(b, "OAuth.Revoke", { clientId: "app" });
    assert.strictEqual(await useService("TokenService").verifyAccess(online.access_token), undefined);
  }

  @test
  async grantsListOnlyUnexpiredOwnGrants() {
    const b = await this.browser();
    await this.fullTokens({ scope: "Task.* offline_access", browser: b, remember: true });
    await this.fullTokens({ scope: "Task.* offline_access", user: "u2", remember: true });
    assert.strictEqual((await this.op(b, "OAuth.Grants")).length, 1);
    await OAuthGrant.ref("u1:app").patch({ expiresAt: Date.now() - 1 } as any);
    assert.strictEqual((await this.op(b, "OAuth.Grants")).length, 0);
  }

  @test
  async forgetAndRevokeOnlyOwnRecords() {
    const b = await this.browser();
    await this.login(b, "u1");
    const other = await this.fullTokens({ scope: "Task.* offline_access", user: "u2", remember: true });
    await this.op(b, "OAuth.Forget", { clientId: "app" });
    await this.op(b, "OAuth.Revoke", { clientId: "app" });
    assert.ok(await OAuthGrant.ref("u2:app").exists());
    assert.ok(await useService("TokenService").verifyAccess(other.access_token));
    assert.deepStrictEqual(await this.op(b, "OAuth.Sessions"), []);
  }

  @test
  async operationsRequireLogin() {
    const anonymous = await this.browser();
    for (const [id, input] of [
      ["OAuth.Sessions", undefined],
      ["OAuth.Grants", undefined],
      ["OAuth.Revoke", { clientId: "app" }],
      ["OAuth.Forget", { clientId: "app" }]
    ] as const) {
      await assert.rejects(() => this.op(anonymous, id, input), /401/, id);
    }
    // A delegated (scoped) token does not manage connected apps
    const bearer = await this.browser();
    await this.login(bearer, "u1");
    bearer.ctx.getSession().scopes = ["*"];
    await assert.rejects(() => this.op(bearer, "OAuth.Sessions"), /401|403/);
  }

  @test
  async revokeNeedsFamilyOrClient() {
    const b = await this.browser();
    await this.login(b, "u1");
    await assert.rejects(() => this.op(b, "OAuth.Revoke", {}), /400/);
  }

  @test
  async sweepRemovesExpiredRecords() {
    const server = useService<any>("OAuthServer");
    const now = Date.now();
    const identity = { userId: "u1", identId: "u1@email", amr: [], mfa: "none" };
    const code = (hash: string, expiresAt: number) =>
      OAuthCode.create({
        hash,
        clientId: "app",
        redirectUri: "http://127.0.0.1/callback",
        codeChallenge: "c",
        identity,
        scope: "Task.*",
        expiresAt
      } as any);
    // Used codes are kept an access token lifetime after their expiry, for reuse detection
    await code("old", now - server.accessTtl() * 1000 - 60_000);
    await code("recent", now - 1000);
    const device = (userCode: string, expiresAt: number) =>
      OAuthDeviceCode.create({
        userCode,
        secretHash: "s",
        clientId: "app",
        requestedScope: "Task.*",
        status: "pending",
        expiresAt,
        interval: 5
      } as any);
    await device("BBBBBBBB", now - 1000);
    await device("CCCCCCCC", now + 60_000);
    const grant = (userId: string, expiresAt: number) =>
      OAuthGrant.create({
        uuid: `${userId}:app`,
        userId,
        clientId: "app",
        scope: "Task.*",
        createdAt: now,
        lastUsedAt: now,
        expiresAt
      } as any);
    await grant("u1", now - 1000);
    await grant("u2", now + 60_000);
    assert.strictEqual(await server.sweep(), 3);
    assert.ok(!(await OAuthCode.ref("old").exists()));
    assert.ok(await OAuthCode.ref("recent").exists());
    assert.ok(!(await OAuthDeviceCode.ref("BBBBBBBB").exists()));
    assert.ok(await OAuthDeviceCode.ref("CCCCCCCC").exists());
    assert.ok(!(await OAuthGrant.ref("u1:app").exists()));
    assert.ok(await OAuthGrant.ref("u2:app").exists());
    assert.strictEqual(await server.sweep(), 0);
  }

  @test
  async sweepRemovesMoreThanAPage() {
    const server = useService<any>("OAuthServer");
    const now = Date.now();
    const alphabet = "BCDFGHJKLMNPQRSTVWXZ";
    // Expired and live codes interleaved, more than a query page of each
    for (let i = 0; i < 250; i++) {
      const userCode = `BBBBBB${alphabet[Math.floor(i / 20)]}${alphabet[i % 20]}`;
      await OAuthDeviceCode.create({
        userCode,
        secretHash: "s",
        clientId: "webda-cli",
        requestedScope: "Task.*",
        status: "pending",
        expiresAt: i % 5 === 0 ? now + 60_000 : now - 1000,
        interval: 5
      } as any);
    }
    for (let i = 0; i < 130; i++) {
      await OAuthGrant.create({
        uuid: `u${i}:app`,
        userId: `u${i}`,
        clientId: "app",
        scope: "Task.*",
        createdAt: now,
        lastUsedAt: now,
        expiresAt: now - 1000
      } as any);
    }
    assert.strictEqual(await server.sweep(), 200 + 130);
    let left = 0;
    for await (const d of OAuthDeviceCode.iterate("userCode != ''", [])) {
      assert.ok(d.expiresAt > now);
      left++;
    }
    assert.strictEqual(left, 50);
    for await (const _ of OAuthGrant.iterate("uuid != ''", [])) assert.fail("expired grant left");
  }

  @test
  async sweepKeepsReconsentedGrant() {
    const server = useService<any>("OAuthServer");
    const now = Date.now();
    await OAuthGrant.create({
      uuid: "u1:app",
      userId: "u1",
      clientId: "app",
      scope: "Task.*",
      createdAt: now,
      lastUsedAt: now,
      expiresAt: now - 1000
    } as any);
    const stale = await OAuthGrant.ref("u1:app").get();
    // The user consents again after the sweep read the grant
    await OAuthGrant.ref("u1:app").patch({ expiresAt: now + 60_000 } as any);
    const iterate = OAuthGrant.iterate.bind(OAuthGrant);
    vi.spyOn(OAuthGrant, "iterate").mockImplementation(((q: string, p: any) =>
      q === "expiresAt < ?"
        ? (async function* staleRead() {
            yield stale;
          })()
        : iterate(q, p)) as any);
    try {
      assert.strictEqual(await server.sweep(), 0);
    } finally {
      vi.restoreAllMocks();
    }
    assert.ok(await OAuthGrant.ref("u1:app").exists());
  }

  @test
  async sweepSkipsVanishedGrant() {
    const server = useService<any>("OAuthServer");
    const now = Date.now();
    await OAuthGrant.create({
      uuid: "u1:app",
      userId: "u1",
      clientId: "app",
      scope: "Task.*",
      createdAt: now,
      lastUsedAt: now,
      expiresAt: now - 1000
    } as any);
    const stale = await OAuthGrant.ref("u1:app").get();
    // The user forgets the app after the sweep read the grant
    await OAuthGrant.ref("u1:app").delete();
    const iterate = OAuthGrant.iterate.bind(OAuthGrant);
    vi.spyOn(OAuthGrant, "iterate").mockImplementation(((q: string, p: any) =>
      q === "expiresAt < ?"
        ? (async function* staleRead() {
            yield stale;
          })()
        : iterate(q, p)) as any);
    try {
      assert.strictEqual(await server.sweep(), 0);
    } finally {
      vi.restoreAllMocks();
    }
  }

  @test
  async sweepRunsOneAtATime() {
    const server = useService<any>("OAuthServer");
    const first = server.sweep();
    assert.strictEqual(server.sweep(), first);
    await first;
    assert.notStrictEqual(server.sweep(), first);
  }

  @test
  async storeFailuresAreNotTakenForLostRaces() {
    const server = useService<any>("OAuthServer");
    const now = Date.now();
    const down = async () => {
      throw new Error("store down");
    };
    const staleRead = (model: any, stale: any) => {
      const iterate = model.iterate.bind(model);
      vi.spyOn(model, "iterate").mockImplementation(((q: string, p: any) =>
        q === "expiresAt < ?"
          ? (async function* read() {
              yield stale;
            })()
          : iterate(q, p)) as any);
    };
    try {
      // Sweep of an expired grant: the failure surfaces while the grant is still there
      const grant: any = { uuid: "u1:app", expiresAt: now - 1000 };
      grant.ref = () => ({ delete: down, exists: async () => true });
      staleRead(OAuthGrant, grant);
      await assert.rejects(() => server.sweep(), /store down/);
      // ... and is ignored once the grant is gone
      grant.ref = () => ({ delete: down, exists: async () => false });
      assert.strictEqual(await server.sweep(), 0);
      vi.restoreAllMocks();

      // Sweep of an expired registered client
      const client: any = { uuid: "dcr_down", expiresAt: now - 1000 };
      client.ref = () => ({ delete: down, exists: async () => true });
      staleRead(OAuthRegisteredClient, client);
      await assert.rejects(() => server.sweep(), /store down/);
      client.ref = () => ({ delete: down, exists: async () => false });
      assert.strictEqual(await server.sweep(), 0);
      vi.restoreAllMocks();

      // Use of a registered client that still exists
      vi.spyOn(OAuthRegisteredClient, "ref").mockReturnValue({ patch: down, exists: async () => true } as any);
      await assert.rejects(() => server.touchRegisteredClient("dcr_down"), /store down/);
      vi.restoreAllMocks();

      // Decision on a device code
      const device = { clientId: "app", expiresAt: now + 60_000 };
      const deviceRef = { get: async () => device, patch: down, exists: async () => true };
      vi.spyOn(OAuthDeviceCode, "ref").mockReturnValue(deviceRef as any);
      await assert.rejects(
        () => server.decideDevice({ userCode: "DDDDDDDD", clientId: "app" }, { status: "denied" }),
        /store down/
      );
      // Deleted between the read and the decision
      let reads = 0;
      deviceRef.exists = async () => reads++ === 0;
      assert.strictEqual(
        await server.decideDevice({ userCode: "DDDDDDDD", clientId: "app" }, { status: "denied" }),
        false
      );
      vi.restoreAllMocks();

      // Exchange of an authorization code: marking it used fails
      vi.spyOn(OAuthCode, "ref").mockReturnValue({
        get: async () => ({}),
        patch: down,
        exists: async () => true
      } as any);
      await assert.rejects(
        () => server.exchangeCode({ code: "c", code_verifier: "v", client_id: "app", redirect_uri: "http://a/b" }),
        /store down/
      );
      vi.restoreAllMocks();

      // ... or recording the issued family fails
      const flow = await this.consentFlow({ scope: "Task.*", operations: ["Task.Get"] });
      const ref = OAuthCode.ref.bind(OAuthCode);
      vi.spyOn(OAuthCode, "ref").mockImplementation(((key: any) => {
        const real: any = ref(key);
        return {
          exists: () => real.exists(),
          get: () => real.get(),
          patch: (data: any, field?: any, cond?: any) => (field === "reusedAt" ? down() : real.patch(data, field, cond))
        };
      }) as any);
      await assert.rejects(
        () =>
          server.exchangeCode({
            code: flow.code,
            code_verifier: flow.verifier,
            client_id: "app",
            redirect_uri: flow.redirectUri
          }),
        /store down/
      );
    } finally {
      vi.restoreAllMocks();
    }
  }

  @test
  async deviceDecisionNeedsAPendingCodeOfTheClient() {
    const server = useService<any>("OAuthServer");
    const now = Date.now();
    const identity = { userId: "u1", amr: [], mfa: "none" };
    // Unknown code, of a client that is gone too: named after its id
    assert.strictEqual(await server.familyName({ clientId: "ghost", hostname: "box" }), "ghost on box");
    await assert.rejects(
      () => server.approveDevice({ userCode: "ZZZZZZZZ", clientId: "ghost" }, identity, ["Task.Get"]),
      /The device authorization is no longer pending/
    );
    await OAuthDeviceCode.create({
      userCode: "HHHHHHHH",
      secretHash: "s",
      clientId: "webda-cli",
      requestedScope: "Task.*",
      status: "pending",
      expiresAt: now + 60_000,
      interval: 5
    } as any);
    // Code of another client
    assert.strictEqual(
      await server.decideDevice({ userCode: "HHHHHHHH", clientId: "app" }, { status: "denied" }),
      false
    );
    // Expired code
    await OAuthDeviceCode.ref("HHHHHHHH").patch({ expiresAt: now - 1 } as any);
    assert.strictEqual(
      await server.decideDevice({ userCode: "HHHHHHHH", clientId: "webda-cli" }, { status: "denied" }),
      false
    );
    assert.strictEqual((await OAuthDeviceCode.ref("HHHHHHHH").get()).status, "pending");
    await OAuthDeviceCode.ref("HHHHHHHH").delete();
  }

  @test
  async expiredRememberedConsentIsReplaced() {
    const server = useService<any>("OAuthServer");
    const now = Date.now();
    await OAuthGrant.create({
      uuid: "u1:app",
      userId: "u1",
      clientId: "app",
      scope: "Task.Update",
      createdAt: now - 2000,
      lastUsedAt: now - 2000,
      expiresAt: now - 1000
    } as any);
    await server.remember("u1", "app", ["Task.Get"]);
    const grant = await OAuthGrant.ref("u1:app").get();
    // The expired scope is not carried over
    assert.strictEqual(grant.scope, "Task.Get");
    assert.ok(grant.expiresAt > now);
    // A still valid one is extended
    await server.remember("u1", "app", ["Task.Update"]);
    assert.strictEqual((await OAuthGrant.ref("u1:app").get()).scope, "Task.Get Task.Update");
  }

  @test
  async forgetNeedsAClient() {
    const b = await this.browser();
    await this.login(b, "u1");
    await assert.rejects(() => this.op(b, "OAuth.Forget", {}), /400/);
    await assert.rejects(() => this.op(b, "OAuth.Forget", { clientId: "" }), /400 clientId is required/);
    // A lookup failure that was never recorded has nothing to withdraw
    const server = useService<any>("OAuthServer");
    server.lookupFailures.set("ip:127.0.0.1", [1]);
    server.withdrawLookupFailure(["ip:127.0.0.1", "ip:192.0.2.1"], 2);
    assert.deepStrictEqual(server.lookupFailures.get("ip:127.0.0.1"), [1]);
    assert.strictEqual(server.lookupFailures.has("ip:192.0.2.1"), false);
    assert.strictEqual(server.redirectHost(undefined), undefined);
  }

  @test
  async edgeCasesInOAuthServer() {
    const server = useService<any>("OAuthServer");
    const now = Date.now();

    // 1. resolve() without loginUrl throws OAUTH_LOGIN_URL
    await assert.rejects(
      () => this.addService(OAuthServer, { loginUrl: "" } as any, "OAuthNoLogin"),
      /requires the 'loginUrl' parameter/
    );

    // 2. redirectHost with malformed URL returns undefined
    assert.strictEqual(server.redirectHost("not a valid url"), undefined);

    // 3. sweepExpired when OAuthRegisteredClient.delete fails condition (or vanished)
    await OAuthRegisteredClient.create({
      uuid: "dcr_test1",
      name: "Test",
      redirect_uris: ["http://127.0.0.1/cb"],
      createdAt: now,
      expiresAt: now - 1000
    } as any);
    const staleClient = await OAuthRegisteredClient.ref("dcr_test1").get();
    await OAuthRegisteredClient.ref("dcr_test1").patch({ expiresAt: now + 60_000 } as any);
    const origIterate = OAuthRegisteredClient.iterate.bind(OAuthRegisteredClient);
    vi.spyOn(OAuthRegisteredClient, "iterate").mockImplementation(((q: string, p: any) =>
      q === "expiresAt < ?"
        ? (async function* staleRead() {
            yield staleClient;
          })()
        : origIterate(q, p)) as any);
    try {
      server.registrationRequests.set("ip:127.0.0.1", [now]);
      assert.strictEqual(await server.sweep(), 0);
    } finally {
      vi.restoreAllMocks();
      await OAuthRegisteredClient.ref("dcr_test1").delete();
    }

    // 4. touchRegisteredClient when client is deleted concurrently
    await server.touchRegisteredClient("dcr_nonexistent");

    // 5. decideDevice when patch throws condition failure
    await OAuthDeviceCode.create({
      userCode: "DDDDDDDD",
      secretHash: "s",
      clientId: "app",
      requestedScope: "Task.*",
      status: "approved",
      expiresAt: now + 60_000,
      interval: 5
    } as any);
    assert.strictEqual(
      await server.decideDevice({ userCode: "DDDDDDDD", clientId: "app" }, { status: "denied" }),
      false
    );
    await OAuthDeviceCode.ref("DDDDDDDD").delete();

    // 6. exchangeDevice when stored.status is unexpected value
    const secret = "A".repeat(32);
    const { createHash } = await import("crypto");
    const secretHash = createHash("sha256").update(secret).digest("hex");
    await OAuthDeviceCode.create({
      userCode: "FFFFFFFF",
      secretHash,
      clientId: "webda-cli",
      requestedScope: "Task.*",
      status: "weird_status" as any,
      expiresAt: now + 60_000,
      interval: 5
    } as any);
    await assert.rejects(
      () => server.exchangeDevice({ device_code: `FFFFFFFF.${secret}`, client_id: "webda-cli" }),
      /Invalid device code/
    );
    await OAuthDeviceCode.ref("FFFFFFFF").delete();

    // 7. tokenBody when getRawInputAsString throws
    const b = await this.browser();
    vi.spyOn(b.ctx, "getRawInputAsString").mockRejectedValueOnce(new Error("read error"));
    await assert.rejects(() => server.tokenBody(b.ctx), /Unreadable request body/);

    // 8. requirePending when writePending fails due to oversized userId
    await this.authorize(b, { scope: "Task.*" });
    await this.login(b, "u".repeat(5000));
    await assert.rejects(() => this.op(b, "OAuth.Consent.Get"), /Authorization request is too large/);

    // 9. deviceLookup when writePending fails due to oversized userId
    await OAuthDeviceCode.create({
      userCode: "GGGGGGGG",
      secretHash,
      clientId: "webda-cli",
      requestedScope: "Task.*",
      status: "pending",
      expiresAt: now + 60_000,
      interval: 5
    } as any);
    await assert.rejects(
      () => this.op(b, "OAuth.Device.Lookup", { userCode: "GGGG-GGGG" }),
      /Authorization request is too large/
    );
    await OAuthDeviceCode.ref("GGGGGGGG").delete();

    // 10. recordAttempt evicts oldest key when size exceeds 10000
    const map = new Map<string, number[]>();
    for (let i = 0; i < 10_001; i++) {
      map.set(`k${i}`, [now]);
    }
    recordAttempt(map, ["k_new"], now);
    assert.strictEqual(map.size, 10_000);
    assert.strictEqual(map.has("k0"), false);
  }
}
