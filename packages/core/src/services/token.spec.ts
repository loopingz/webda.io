import { suite, test } from "@webda/test";
import * as assert from "assert";
import { WebdaApplicationTest } from "../test/application.js";
import { Session } from "../session/session.js";
import { InvalidTarget, toIssuedTokens, TokenInvalid, TokenService, TokenServiceParameters } from "./token.service.js";
import { RefreshToken } from "../models/refreshtoken.model.js";
import { RevokedAccess } from "../models/revokedaccess.model.js";
import { registerUserResolver, useService } from "../core/hooks.js";
import { useCrypto } from "./cryptoservice.service.js";
import { InvalidScope } from "../session/scope.js";
import { isUserGone } from "../session/user.js";
import { listOperationAuthorizers } from "../core/operations.js";
import { InsufficientScope, scopeAuthorizer } from "./scopeauthorizer.js";
import { vi } from "vitest";
import { changeParameters, getStartReads } from "../test/parameterchanges.js";

@suite
class TokenServiceTest extends WebdaApplicationTest {
  service: TokenService;

  getTestConfiguration() {
    return {
      parameters: { ignoreBeans: true },
      services: { AuthStore: { type: "Webda/MemoryStore", models: ["Webda/RefreshToken", "Webda/RevokedAccess"] } }
    };
  }

  async beforeEach() {
    await super.beforeEach();
    this.service = useService("TokenService");
    // The service and its memory store survive between tests: start each one without denylist state
    (this.service as any).revocationHits.clear();
    (this.service as any).revocationMisses.clear();
    this.service.getParameters().revocationCheck = true;
    this.service.getParameters().revocationCacheTtl = 10;
    this.service.getParameters().refreshGrace = 86400;
    this.service.getParameters().refreshReuseInterval = 10;
    vi.useRealTimers();
    for await (const entry of RevokedAccess.iterate("")) {
      await entry.ref().delete();
    }
  }

  session(user: string = "u1"): Session {
    const s = new Session();
    s.login(user, "a@b.c:email", { provider: "email", amr: ["pwd"] });
    return s;
  }

  @test
  protectsTheApplication() {
    assert.strictEqual(this.service.isCritical(), true);
  }

  @test
  async issueAndVerify() {
    const s = this.session();
    const tokens = await this.service.issue(s);
    assert.strictEqual(tokens.expiresIn, 900);
    assert.ok(s.refreshFamily);
    // The family is returned to the server code, and is not part of what a client is answered
    assert.strictEqual(tokens.family, s.refreshFamily);
    assert.deepStrictEqual(toIssuedTokens(tokens), {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: 900
    });
    const claims = await this.service.verifyAccess(tokens.accessToken);
    assert.strictEqual(claims.sub, "u1");
    assert.strictEqual(claims.fam, s.refreshFamily);
    assert.deepStrictEqual(claims.amr, ["pwd"]);
    assert.strictEqual(await this.service.verifyAccess("garbage"), undefined);
    // only the hash is stored
    const stored = await RefreshToken.query("userId = 'u1'");
    assert.strictEqual(stored.results.length, 1);
    assert.notStrictEqual(stored.results[0].hash, tokens.refreshToken);
  }

  @test
  async theParametersFollowTheConfiguration() {
    const change = async (TokenService: any, cookie?: any) =>
      assert.deepStrictEqual(
        await changeParameters({ TokenService, ...(cookie ? { SessionManager: { cookie, maxLifetime: "1h" } } : {}) }),
        []
      );
    const accepted = async (token: string) => !!(await this.service.verifyAccess(token));
    const clock = Date.now();
    try {
      await change({ accessTtl: 7200, refreshTtl: 60, revocationCacheTtl: 0 }, { maxAge: "1h" });
      const long = await this.service.issue(this.session());
      assert.strictEqual(long.expiresIn, 7200);
      // A revocation lasts as long as the tokens issued before the change
      await change({ accessTtl: 60, refreshTtl: 60, revocationCacheTtl: 0 }, { maxAge: "1h" });
      assert.strictEqual((await this.service.issue(this.session())).expiresIn, 60);
      assert.ok(await accepted(long.accessToken));
      await this.service.revokeFamily(long.family);
      assert.ok(!(await accepted(long.accessToken)));
      vi.useFakeTimers({ toFake: ["Date"], now: clock + 5000 * 1000 });
      await this.service.sweepRevoked();
      assert.ok(!(await accepted(long.accessToken)), "the revoked token is accepted again");
      vi.useRealTimers();
      await change({ revocationCheck: false, revocationCacheTtl: 0 });
      assert.ok(await accepted(long.accessToken));
      await change({ revocationCheck: true, revocationCacheTtl: 0 });
      assert.ok(!(await accepted(long.accessToken)));
      // The refresh tokens
      const { refreshToken } = await this.service.issue(this.session());
      await change({ refreshReuseInterval: 0, refreshGrace: 0, refreshTtl: 60 });
      const { refreshToken: next } = await this.service.refresh(refreshToken);
      await assert.rejects(() => this.service.refresh(refreshToken), TokenInvalid);
      await assert.rejects(() => this.service.refresh(next), TokenInvalid);
      const short = await this.service.issue(this.session());
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61 * 1000 });
      await assert.rejects(() => this.service.refresh(short.refreshToken), TokenInvalid);
    } finally {
      vi.useRealTimers();
      await changeParameters({});
    }
  }

  @test
  async aRevocationCoversTheTokensOfTheFormerConfiguration() {
    const start = (accessTtl: number) => {
      const service: any = new TokenService(
        "Restarted",
        new TokenServiceParameters().load({ accessTtl, revocationCacheTtl: 0 })
      );
      return service as TokenService;
    };
    const clock = Date.now();
    await changeParameters({ SessionManager: { cookie: { maxAge: "1h" }, maxLifetime: "1h" } });
    try {
      const former = start(7200);
      const [family, user, legacy] = await Promise.all(["f1", "f2", "f3"].map(id => former.issue(this.session(id))));
      const hash = (former as any).hash(legacy.refreshToken);
      const record = await RefreshToken.ref({ hash } as any).get();
      assert.ok(record.accessExpiresAt! >= clock + 7200_000);
      await record.ref().patch({ accessExpiresAt: null } as any);
      const service = start(60);
      await service.revokeFamily(family.family);
      await service.revokeUser("f2");
      await service.revokeFamily(legacy.family);
      vi.useFakeTimers({ toFake: ["Date"], now: clock + 5000 * 1000 });
      await service.sweepRevoked();
      assert.strictEqual(await service.verifyAccess(family.accessToken), undefined);
      assert.strictEqual(await service.verifyAccess(user.accessToken), undefined);
      // Stored by an earlier version: only the lifetimes of the configuration are known
      const { expiresAt } = (await RevokedAccess.ref({ key: `fam:${legacy.family}` } as any).getOrNull()) ?? {};
      assert.strictEqual(expiresAt, undefined);
    } finally {
      vi.useRealTimers();
      await changeParameters({});
    }
  }

  @test
  async wrongAudience() {
    const crypto = useCrypto();
    const claims = { sub: "u1", ident: "a:b", amr: ["pwd"], fam: "f", mfa: "none" };
    assert.strictEqual(
      await this.service.verifyAccess(await crypto.jwtSign(claims, { audience: "webda-email", expiresIn: 60 })),
      undefined
    );
    assert.strictEqual(await this.service.verifyAccess(await crypto.jwtSign(claims, { expiresIn: 60 })), undefined);
    assert.ok(
      await this.service.verifyAccess(await crypto.jwtSign(claims, { audience: "webda-access", expiresIn: 60 }))
    );
  }

  @test
  async refreshRejectsAccessToken() {
    const t = await this.service.issue(this.session());
    await assert.rejects(() => this.service.refresh(t.accessToken), TokenInvalid);
    await assert.rejects(() => this.service.refresh(undefined as any), TokenInvalid);
  }

  @test
  async refreshAcceptsLegacyRecordWithoutMfaState() {
    const tokens = await this.service.issue(this.session());
    const repository = RefreshToken.getRepository();
    const get = repository.get;
    // Model repositories supplied by applications may return legacy records without newer session fields.
    repository.get = async (...args: Parameters<typeof get>) => {
      const record = await get.apply(repository, args);
      (record as any).mfa = undefined;
      record.mfaVerifications = undefined;
      return record;
    };
    try {
      const refreshed = await this.service.refresh(tokens.refreshToken);
      assert.strictEqual(refreshed.session.mfa, "none");
      assert.deepStrictEqual(refreshed.session.mfaVerifications, {});
      assert.ok(refreshed.accessToken);
    } finally {
      repository.get = get;
    }
  }

  @test
  async refreshPreservesMfaScopeAndOriginalVerificationTime() {
    const session = this.session();
    session.mfaVerifications = {
      "User.Mfa.Verify": { method: "totp", owner: "Webda/User/u1", verifiedAt: 123 },
      "User.PaymentMfa.Verify": { method: "totp", owner: "Webda/User/u1", verifiedAt: 456 }
    };
    const tokens = await this.service.issue(session);
    const refreshed = await this.service.refresh(tokens.refreshToken);
    assert.deepStrictEqual(refreshed.session.mfaVerifications, session.mfaVerifications);
    const claims = await this.service.verifyAccess(refreshed.accessToken);
    assert.deepStrictEqual(claims.mfaVerifications, session.mfaVerifications);
  }

  @test
  async mfaAtIsAProofTimeNotATokenTime() {
    const session = new Session();
    session.login("u1", "a@b.c:email", { provider: "email", amr: ["pwd", "totp"], mfa: "verified", mfaAt: 123 });
    const tokens = await this.service.issue(session);
    const claims = await this.service.verifyAccess(tokens.accessToken);
    assert.strictEqual(claims.mfaAt, 123);
    const stored = await RefreshToken.ref({ hash: (this.service as any).hash(tokens.refreshToken) } as any).get();
    assert.strictEqual(stored.mfaAt, 123);
    // Refreshing never advances mfaAt
    const refreshed = await this.service.refresh(tokens.refreshToken);
    assert.strictEqual(refreshed.session.mfaAt, 123);
    assert.strictEqual((await this.service.verifyAccess(refreshed.accessToken)).mfaAt, 123);
    const again = await this.service.refresh(refreshed.refreshToken);
    assert.strictEqual(again.session.mfaAt, 123);
    // A session without second factor carries none
    const plain = await this.service.issue(this.session());
    assert.strictEqual((await this.service.verifyAccess(plain.accessToken)).mfaAt, undefined);
    assert.strictEqual((await this.service.refresh(plain.refreshToken)).session.mfaAt, undefined);
  }

  @test
  async rotationAndReuse() {
    // strict reuse detection: no grace, no reuse interval
    this.service.getParameters().refreshGrace = 0;
    this.service.getParameters().refreshReuseInterval = 0;
    const first = await this.service.issue(this.session());
    const second = await this.service.refresh(first.refreshToken);
    assert.notStrictEqual(second.refreshToken, first.refreshToken);
    assert.strictEqual(second.session.userId, "u1");
    // reuse of the rotated token revokes the family
    await assert.rejects(() => this.service.refresh(first.refreshToken), TokenInvalid);
    await assert.rejects(() => this.service.refresh(second.refreshToken), TokenInvalid);
  }

  @test
  async reuseInTheMillisecondOfTheRotationIsDetectedWithoutInterval() {
    this.service.getParameters().refreshGrace = 0;
    this.service.getParameters().refreshReuseInterval = 0;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const first = await this.service.issue(this.session());
      const second = await this.service.refresh(first.refreshToken);
      await assert.rejects(() => this.service.refresh(first.refreshToken), TokenInvalid);
      await assert.rejects(() => this.service.refresh(second.refreshToken), TokenInvalid);
    } finally {
      vi.useRealTimers();
    }
  }

  @test
  async replayWithinTheGraceRotatesAgainWhenTheSuccessorWasNeverUsed() {
    // the grace alone: the replays below come right after the rotation
    this.service.getParameters().refreshReuseInterval = 0;
    // the client lost the answer of its refresh (laptop asleep, network drop) and retries with the same token
    const first = await this.service.issue(this.session(), undefined, { clientId: "c" });
    const second = await this.service.refresh(first.refreshToken, { clientId: "c" });
    const third = await this.service.refresh(first.refreshToken, { clientId: "c" });
    assert.notStrictEqual(third.refreshToken, second.refreshToken);
    assert.strictEqual(third.session.userId, "u1");
    // the same family: the replacement is retired, the new token works
    const svc: any = this.service;
    const secondStored = await RefreshToken.ref({ hash: svc.hash(second.refreshToken) } as any).get();
    assert.ok(secondStored.retiredAt);
    assert.strictEqual(secondStored.revokedAt, undefined);
    const thirdStored = await RefreshToken.ref({ hash: svc.hash(third.refreshToken) } as any).get();
    assert.strictEqual(thirdStored.family, secondStored.family);
    const fourth = await this.service.refresh(third.refreshToken, { clientId: "c" });
    assert.ok(await this.service.verifyAccess(fourth.accessToken));
    // retiring is not revoking: the family lives on, its access tokens included
    assert.ok(await this.service.verifyAccess(second.accessToken));
  }

  @test
  async replayWithinTheGraceWhenTheSuccessorWasNeverStored() {
    // the grace alone: the replays below come right after the rotation
    this.service.getParameters().refreshReuseInterval = 0;
    // the rotation succeeded but writing its successor failed: the client retries with the same token
    const first = await this.service.issue(this.session());
    const issue = vi.spyOn(this.service, "issue").mockRejectedValueOnce(new Error("store down"));
    try {
      await assert.rejects(() => this.service.refresh(first.refreshToken), /store down/);
    } finally {
      issue.mockRestore();
    }
    const svc: any = this.service;
    const stored = await RefreshToken.ref({ hash: svc.hash(first.refreshToken) } as any).get();
    assert.ok(stored.rotatedAt && stored.successor);
    assert.strictEqual(await RefreshToken.ref({ hash: stored.successor } as any).exists(), false);
    const second = await this.service.refresh(first.refreshToken);
    assert.strictEqual(second.session.userId, "u1");
    assert.ok(await this.service.verifyAccess(second.accessToken));
  }

  @test
  async aRetiredSuccessorPresentedLaterRevokesTheFamily() {
    // the grace alone: the replays below come right after the rotation
    this.service.getParameters().refreshReuseInterval = 0;
    // two holders of the family's tokens (the replay was not the same client): detected at the next refresh
    const first = await this.service.issue(this.session());
    const second = await this.service.refresh(first.refreshToken);
    const third = await this.service.refresh(first.refreshToken);
    await assert.rejects(() => this.service.refresh(second.refreshToken), TokenInvalid);
    await assert.rejects(() => this.service.refresh(third.refreshToken), TokenInvalid);
    assert.strictEqual(await this.service.verifyAccess(third.accessToken), undefined);
  }

  @test
  async replayAfterTheSuccessorWasUsedRevokesTheFamily() {
    // the grace alone: the replays below come right after the rotation
    this.service.getParameters().refreshReuseInterval = 0;
    const first = await this.service.issue(this.session());
    const second = await this.service.refresh(first.refreshToken);
    const third = await this.service.refresh(second.refreshToken);
    await assert.rejects(() => this.service.refresh(first.refreshToken), TokenInvalid);
    await assert.rejects(() => this.service.refresh(third.refreshToken), TokenInvalid);
  }

  @test
  async replayAfterTheGraceRevokesTheFamily() {
    this.service.getParameters().refreshGrace = 60;
    const first = await this.service.issue(this.session());
    const second = await this.service.refresh(first.refreshToken);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      await assert.rejects(() => this.service.refresh(first.refreshToken), TokenInvalid);
      await assert.rejects(() => this.service.refresh(second.refreshToken), TokenInvalid);
    } finally {
      vi.useRealTimers();
    }
  }

  @test
  async concurrentReplaysWithinTheGraceAreAReuse() {
    // the grace alone: the replays below come right after the rotation
    this.service.getParameters().refreshReuseInterval = 0;
    // two replays at once are two holders: at most one gets tokens, and the family is revoked
    const first = await this.service.issue(this.session());
    await this.service.refresh(first.refreshToken);
    const results = await Promise.allSettled([
      this.service.refresh(first.refreshToken),
      this.service.refresh(first.refreshToken)
    ]);
    const fulfilled = results.filter(r => r.status === "fulfilled") as PromiseFulfilledResult<any>[];
    assert.ok(fulfilled.length <= 1);
    for (const r of results) if (r.status === "rejected") assert.ok(r.reason instanceof TokenInvalid);
    await assert.rejects(() => this.service.refresh(first.refreshToken), TokenInvalid);
    for (const r of fulfilled) await assert.rejects(() => this.service.refresh(r.value.refreshToken), TokenInvalid);
  }

  @test
  async expiredAndUnknown() {
    await assert.rejects(() => this.service.refresh("unknown"), TokenInvalid);
    this.service.getParameters().refreshTtl = -1;
    const t = await this.service.issue(this.session());
    this.service.getParameters().refreshTtl = 2592000;
    await assert.rejects(() => this.service.refresh(t.refreshToken), TokenInvalid);
  }

  @test
  async revokeUser() {
    const a = await this.service.issue(this.session());
    const b = await this.service.issue(this.session());
    await this.service.revokeUser("u1");
    await assert.rejects(() => this.service.refresh(a.refreshToken), TokenInvalid);
    await assert.rejects(() => this.service.refresh(b.refreshToken), TokenInvalid);
  }

  @test
  async consentEndsWithARevocationOrAPasswordChange() {
    const svc = this.service;
    const now = Date.now();
    assert.strictEqual(await svc.isGrantRevoked("consent1", now), false);
    // Without the time of the consent, any revocation ends it
    svc.keepUserRevocations(7200);
    svc.keepUserRevocations(60);
    await svc.revokeUser("consent1");
    const entry = await RevokedAccess.ref({ key: "user:consent1" } as any).get();
    assert.ok(entry.expiresAt >= now + 7100_000, "kept for the longest consent");
    assert.strictEqual(await svc.isGrantRevoked("consent1"), true);
    assert.strictEqual(await svc.isGrantRevoked("consent1", now - 1000), true);
    assert.strictEqual(await svc.isGrantRevoked("consent1", now + 60_000), false);
    await entry.ref().patch({ notBefore: null } as any);
    assert.strictEqual(await svc.isGrantRevoked("consent1", now + 60_000), true);
    registerUserResolver({ resolve: async () => ({ password: { changedAt: now } }) } as any);
    try {
      assert.strictEqual(await svc.isGrantRevoked("consent2", now), false);
      assert.strictEqual(await svc.isGrantRevoked("consent2", now - 1), true);
      // The login of the session counts, not only the consent
      assert.strictEqual(await svc.isGrantRevoked("consent2", now + 1000, now - 1), true);
      assert.strictEqual(await svc.isGrantRevoked("consent2"), true);
    } finally {
      (svc as any).userRevocationTtl = 0;
      registerUserResolver(undefined);
    }
  }

  @test
  async revokeUserBindsParameters() {
    const a = await this.service.issue(this.session());
    // a quote in the id must not widen or break the query
    await this.service.revokeUser("x' OR userId != 'y");
    assert.ok(await this.service.refresh(a.refreshToken));
  }

  @test
  async concurrentRefreshesAllKeepAWorkingSession() {
    // several instances of a client sharing their stored credentials refresh at the same time
    const t = await this.service.issue(this.session(), undefined, { clientId: "c" });
    const results = await Promise.all([
      this.service.refresh(t.refreshToken, { clientId: "c" }),
      this.service.refresh(t.refreshToken, { clientId: "c" }),
      this.service.refresh(t.refreshToken, { clientId: "c" })
    ]);
    assert.strictEqual(new Set(results.map(r => r.refreshToken)).size, 3);
    const svc: any = this.service;
    const stored = await RefreshToken.ref({ hash: svc.hash(t.refreshToken) } as any).get();
    for (const r of results) {
      assert.ok(await this.service.verifyAccess(r.accessToken));
      const record = await RefreshToken.ref({ hash: svc.hash(r.refreshToken) } as any).get();
      assert.strictEqual(record.family, stored.family);
      assert.strictEqual(record.retiredAt, undefined);
      // every branch keeps rotating
      assert.ok(await this.service.refresh(r.refreshToken, { clientId: "c" }));
    }
  }

  @test
  async replayWithinTheReuseIntervalKeepsTheReplacement() {
    const first = await this.service.issue(this.session());
    const second = await this.service.refresh(first.refreshToken);
    const third = await this.service.refresh(first.refreshToken);
    const svc: any = this.service;
    const stored = await RefreshToken.ref({ hash: svc.hash(first.refreshToken) } as any).get();
    // the rotated record still points at the first replacement, which is not retired
    assert.strictEqual(stored.successor, svc.hash(second.refreshToken));
    assert.strictEqual((await RefreshToken.ref({ hash: stored.successor } as any).get()).retiredAt, undefined);
    assert.ok(await this.service.refresh(second.refreshToken));
    assert.ok(await this.service.refresh(third.refreshToken));
  }

  @test
  async replayAfterTheReuseIntervalFallsBackToTheGrace() {
    const first = await this.service.issue(this.session());
    const second = await this.service.refresh(first.refreshToken);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 11_000);
      const third = await this.service.refresh(first.refreshToken);
      // the grace retired the unused replacement: presenting it is a reuse
      await assert.rejects(() => this.service.refresh(second.refreshToken), TokenInvalid);
      await assert.rejects(() => this.service.refresh(third.refreshToken), TokenInvalid);
    } finally {
      vi.useRealTimers();
    }
  }

  @test
  async concurrentRefreshWithoutReuseInterval() {
    this.service.getParameters().refreshReuseInterval = 0;
    const t = await this.service.issue(this.session());
    const results = await Promise.allSettled([
      this.service.refresh(t.refreshToken),
      this.service.refresh(t.refreshToken)
    ]);
    // The loser revokes the family: the winner is refused too when it sees it, else its new token is dead
    const issued = results.filter(r => r.status === "fulfilled").map(r => r.value.refreshToken);
    assert.ok(issued.length <= 1);
    for (const result of results) {
      assert.ok(result.status === "fulfilled" || result.reason instanceof TokenInvalid);
    }
    for (const token of [t.refreshToken, ...issued]) {
      await assert.rejects(() => this.service.refresh(token), TokenInvalid);
    }
  }

  @test
  async refreshEndsWithTheUser() {
    const users = new Set(["u1"]);
    let down = false;
    registerUserResolver({
      resolve: async (id: string) => {
        if (down) throw new Error("store down");
        return users.has(id) ? { id } : undefined;
      }
    } as any);
    try {
      const session = this.session();
      const issued = await this.service.issue(session);
      assert.strictEqual(session.hadUser, true);
      assert.strictEqual((await this.service.verifyAccess(issued.accessToken)).usr, true);
      // A user store that is down is not a deleted user: the refresh token is not used
      down = true;
      await assert.rejects(() => this.service.refresh(issued.refreshToken), /store down/);
      down = false;
      const refreshed = await this.service.refresh(issued.refreshToken);
      assert.strictEqual(refreshed.session.hadUser, true);
      // A session built from a stored identity
      const stored = this.session();
      assert.strictEqual(await isUserGone(stored), false);
      stored.hadUser = true;
      assert.strictEqual(await isUserGone(stored), false);
      down = true;
      await assert.rejects(() => isUserGone(stored), /store down/);
      down = false;
      users.clear();
      assert.strictEqual(await isUserGone(stored), true);
      stored.hadUser = undefined;
      assert.strictEqual(await isUserGone(stored), false);
      await assert.rejects(() => this.service.refresh(refreshed.refreshToken), TokenInvalid);
      // The family is over, whatever comes back
      users.add("u1");
      await assert.rejects(() => this.service.refresh(refreshed.refreshToken), TokenInvalid);

      // Unknown while the users cannot be read
      down = true;
      users.add("u1");
      const unknown = this.session();
      await this.service.issue(unknown);
      assert.strictEqual(unknown.hadUser, undefined);
      down = false;

      // An application whose sessions never had a user object
      const free = await this.service.issue(this.session("none"));
      assert.strictEqual((await this.service.verifyAccess(free.accessToken)).usr, undefined);
      const next = await this.service.refresh(free.refreshToken);
      assert.strictEqual(next.session.hadUser, undefined);
      down = true;
      const again = await this.service.refresh(next.refreshToken);
      // Unknown at the login: learned by a refresh
      down = false;
      users.add("none");
      const learned = await this.service.refresh(again.refreshToken);
      assert.strictEqual(learned.session.hadUser, true);
      users.delete("none");
      await assert.rejects(() => this.service.refresh(learned.refreshToken), TokenInvalid);
    } finally {
      registerUserResolver(undefined);
    }
  }

  @test
  async issueRequiresLoggedSession() {
    const pending = new Session();
    pending.login("fresh1", "a@b.c:email", { provider: "email", amr: ["pwd"], mfa: "pending" });
    await assert.rejects(() => this.service.issue(pending), TokenInvalid);
    await assert.rejects(() => this.service.issue(new Session()), TokenInvalid);
    assert.strictEqual((await RefreshToken.query("userId = 'fresh1'")).results.length, 0);
  }

  @test
  async mfaSurvivesRefresh() {
    const s = new Session();
    s.login("u1", "a@b.c:email", { provider: "email", amr: ["pwd", "otp"], mfa: "verified" });
    const t = await this.service.issue(s);
    const r = await this.service.refresh(t.refreshToken);
    assert.strictEqual((await this.service.verifyAccess(r.accessToken)).mfa, "verified");
    assert.strictEqual(r.session.mfa, "verified");
  }

  @test
  async revocationDuringRefresh() {
    const t = await this.service.issue(this.session("u2"));
    const repo: any = RefreshToken.getRepository();
    const original = repo.patch.bind(repo);
    let injected = false;
    repo.patch = async (...args: any[]) => {
      if (!injected) {
        injected = true;
        await this.service.revokeUser("u2");
      }
      return original(...args);
    };
    try {
      await assert.rejects(() => this.service.refresh(t.refreshToken), TokenInvalid);
    } finally {
      repo.patch = original;
    }
    const all = (await RefreshToken.query("userId = 'u2'")).results;
    assert.ok(all.length >= 1);
    assert.strictEqual(all.filter(r => !r.revokedAt).length, 0);
  }

  @test
  async storageErrorDoesNotRevoke() {
    const t = await this.service.issue(this.session("u3"));
    const repo: any = RefreshToken.getRepository();
    const original = repo.patch.bind(repo);
    repo.patch = async () => {
      throw new Error("db down");
    };
    try {
      await assert.rejects(() => this.service.refresh(t.refreshToken), /db down/);
    } finally {
      repo.patch = original;
    }
    const all = (await RefreshToken.query("userId = 'u3'")).results;
    assert.strictEqual(all.filter(r => r.revokedAt).length, 0);
    assert.ok(await this.service.refresh(t.refreshToken));
  }

  @test
  async issueCarriesScopeAndClient() {
    const svc = this.service;
    const tokens = await svc.issue(this.session(), undefined, {
      clientId: "webda-cli",
      scope: ["Task.*", "offline_access"],
      name: "cli on host"
    });
    const claims = await svc.verifyAccess(tokens.accessToken);
    assert.strictEqual(claims.scope, "Task.* offline_access");
    assert.strictEqual(claims.client_id, "webda-cli");
    const stored = await RefreshToken.ref({ hash: (svc as any).hash(tokens.refreshToken) } as any).get();
    assert.strictEqual(stored.clientId, "webda-cli");
    assert.strictEqual(stored.scope, "Task.* offline_access");
    assert.strictEqual(stored.name, "cli on host");
    assert.ok(tokens.family);
  }

  @test
  async refreshStopsAtTheFamilyMaxAge() {
    const svc = this.service;
    const first = await svc.issue(this.session(), undefined, { clientId: "c" });
    // Within the limit the family is refreshed, and keeps its creation time
    const second = await svc.refresh(first.refreshToken, { clientId: "c", maxAge: 3600 });
    const ref = RefreshToken.ref({ hash: (svc as any).hash(second.refreshToken) } as any);
    await ref.patch({ createdAt: Date.now() - 2 * 3600 * 1000 } as any);
    // Without a limit nothing changes
    const third = await svc.refresh(second.refreshToken, { clientId: "c" });
    assert.ok(third.refreshToken);
    // Past the limit the whole family ends
    await assert.rejects(
      () => svc.refresh(third.refreshToken, { clientId: "c", maxAge: 3600 }),
      (err: Error) => err instanceof TokenInvalid && /family expired/.test(err.message)
    );
    assert.strictEqual(await svc.verifyAccess(third.accessToken), undefined);
    await assert.rejects(() => svc.refresh(third.refreshToken, { clientId: "c" }), TokenInvalid);
    // A family that does not know its creation time is not refreshed under a limit
    const legacy = await svc.issue(this.session(), undefined, { clientId: "c" });
    await RefreshToken.ref({ hash: (svc as any).hash(legacy.refreshToken) } as any).patch({ createdAt: null } as any);
    await assert.rejects(() => svc.refresh(legacy.refreshToken, { clientId: "c", maxAge: 3600 }), TokenInvalid);
  }

  @test
  async issueHonoursTtlOverrides() {
    const svc = this.service;
    const before = Date.now();
    const first = await svc.issue(this.session(), undefined, { clientId: "c", accessTtl: 60, refreshTtl: 120 });
    assert.strictEqual(first.expiresIn, 60);
    const claims: any = await svc.verifyAccess(first.accessToken);
    assert.strictEqual(claims.exp - claims.iat, 60);
    const stored = await RefreshToken.ref({ hash: (svc as any).hash(first.refreshToken) } as any).get();
    assert.ok(stored.expiresAt >= before + 120_000 && stored.expiresAt <= Date.now() + 120_000);
    // Rotation keeps the lifetimes of the family
    const second = await svc.refresh(first.refreshToken, { clientId: "c" });
    assert.strictEqual(second.expiresIn, 60);
    const rotated = await RefreshToken.ref({ hash: (svc as any).hash(second.refreshToken) } as any).get();
    assert.ok(rotated.expiresAt <= Date.now() + 120_000);
    // Defaults without overrides
    assert.strictEqual((await svc.issue(this.session())).expiresIn, 900);
  }

  @test
  async revocationOutlivesLongerAccessTokens() {
    const svc = this.service;
    const long = await svc.issue(this.session(), undefined, { clientId: "c", accessTtl: 7200 });
    await svc.revokeFamily(long.family);
    const fam = await RevokedAccess.ref({ key: `fam:${long.family}` } as any).get();
    assert.ok(fam.expiresAt >= Date.now() + 7100_000, "family entry must cover the longest access token");
    // A family whose refresh token is already revoked still covers its access tokens
    const other = await svc.issue(this.session(), undefined, { clientId: "c", accessTtl: 7200 });
    for await (const t of RefreshToken.iterate("family = ?", [other.family])) {
      await t.ref().patch({ revokedAt: Date.now() } as any);
    }
    await svc.revokeFamily(other.family);
    const entry = await RevokedAccess.ref({ key: `fam:${other.family}` } as any).get();
    assert.ok(entry.expiresAt >= Date.now() + 7100_000);
    await svc.issue(this.session("u9"), undefined, { clientId: "c", accessTtl: 7200 });
    await svc.revokeUser("u9");
    const user = await RevokedAccess.ref({ key: "user:u9" } as any).get();
    assert.ok(user.expiresAt >= Date.now() + 7100_000);
    // A later revocation never shortens an entry
    await (svc as any).denylist(`fam:${long.family}`);
    const again = await RevokedAccess.ref({ key: `fam:${long.family}` } as any).get();
    assert.ok(again.expiresAt >= fam.expiresAt);
  }

  @test
  async loadFromTokenSetsScopes() {
    const svc = this.service;
    const manager = useService("SessionManager") as any;
    const tokens = await svc.issue(this.session(), undefined, { clientId: "c", scope: ["Task.*"] });
    const loaded = await manager.loadFromToken(await this.newContext(), tokens.accessToken);
    assert.deepStrictEqual(loaded.scopes, ["Task.*"]);
    assert.strictEqual(loaded.clientId, "c");
    const plain = await svc.issue(this.session());
    const unscoped = await manager.loadFromToken(await this.newContext(), plain.accessToken);
    assert.strictEqual(unscoped.scopes, undefined);
  }

  @test
  async refreshKeepsOrNarrowsScope() {
    const svc = this.service;
    const first = await svc.issue(this.session(), undefined, { clientId: "c", scope: ["Task.*", "offline_access"] });
    const second = await svc.refresh(first.refreshToken, { clientId: "c" });
    assert.deepStrictEqual(second.scope, ["Task.*", "offline_access"]);
    const third = await svc.refresh(second.refreshToken, { clientId: "c", scope: ["Task.Get"] });
    assert.strictEqual((await svc.verifyAccess(third.accessToken)).scope, "Task.Get");
    await assert.rejects(() => svc.refresh(third.refreshToken, { clientId: "c", scope: ["User.*"] }), InvalidScope);
    // the failed narrowing did not burn the refresh token
    assert.ok(await svc.refresh(third.refreshToken, { clientId: "c" }));
  }

  @test
  async refreshRejectsOtherClient() {
    const svc = this.service;
    const first = await svc.issue(this.session(), undefined, { clientId: "c", scope: ["*"] });
    await assert.rejects(() => svc.refresh(first.refreshToken, { clientId: "other" }), TokenInvalid);
    // Nor a first-party (client-less) refresh
    await assert.rejects(() => svc.refresh(first.refreshToken), TokenInvalid);
    // A first-party token is not refreshed by a client either
    const own = await svc.issue(this.session());
    await assert.rejects(() => svc.refresh(own.refreshToken, { clientId: "c" }), TokenInvalid);
    assert.ok(await svc.refresh(own.refreshToken));
    assert.ok(await svc.refresh(first.refreshToken, { clientId: "c" }));
  }

  @test
  async tokenIssuedInTheRevocationMsIsAccepted() {
    const svc = this.service;
    const before = await svc.issue(this.session());
    const now = Date.now() + 1000;
    const spy = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      // MFA confirm: revokeUser then issue, in the same ms
      await svc.revokeUser("u1");
      const fresh = await svc.issue(this.session());
      assert.ok(await svc.verifyAccess(fresh.accessToken));
      assert.strictEqual(await svc.verifyAccess(before.accessToken), undefined);
    } finally {
      spy.mockRestore();
    }
  }

  @test
  async rotationRecordsUseAndCreationWithTheNewToken() {
    const svc = this.service;
    const first = await svc.issue(this.session(), undefined, { clientId: "c" });
    const stored = await RefreshToken.ref({ hash: (svc as any).hash(first.refreshToken) } as any).get();
    assert.ok(stored.createdAt);
    assert.strictEqual(stored.lastUsedAt, undefined);
    // No write may follow the rotation: a failure there would make the client retry its rotated token
    const repo: any = RefreshToken.getRepository();
    const original = repo.patch.bind(repo);
    let rotated = false;
    repo.patch = async (...args: any[]) => {
      if (rotated) throw new Error("db down after rotation");
      rotated = true;
      return original(...args);
    };
    let second;
    try {
      second = await svc.refresh(first.refreshToken, { clientId: "c" });
    } finally {
      repo.patch = original;
    }
    const next = await RefreshToken.ref({ hash: (svc as any).hash(second.refreshToken) } as any).get();
    assert.ok(next.lastUsedAt >= stored.createdAt);
    // The family keeps its creation time
    assert.strictEqual(next.createdAt, stored.createdAt);
    const third = await svc.refresh(second.refreshToken, { clientId: "c" });
    const last = await RefreshToken.ref({ hash: (svc as any).hash(third.refreshToken) } as any).get();
    assert.strictEqual(last.createdAt, stored.createdAt);
  }

  @test
  async scopeAuthorizerSurvivesStop() {
    const svc = this.service;
    try {
      await svc.stop();
      assert.ok(listOperationAuthorizers().includes(scopeAuthorizer));
      const ctx: any = await this.newContext();
      ctx.newSession();
      ctx.getSession().login("u1", "a@b.c:email", { provider: "email", amr: ["pwd"] });
      ctx.getSession().scopes = ["Task.*"];
      await assert.rejects(
        () => scopeAuthorizer(ctx, "User.Me", {} as any, { probe: false }),
        (err: any) => err instanceof InsufficientScope
      );
      assert.strictEqual(await scopeAuthorizer(ctx, "Task.Get", {} as any, { probe: false }), true);
    } finally {
      await svc.init();
    }
  }

  @test
  async anotherInitReplacesTheTimer() {
    const service: any = this.service;
    const { sweepTimer: first } = service;
    await service.init();
    assert.notStrictEqual(service.sweepTimer, first);
    assert.strictEqual(first._destroyed, true);
  }

  @test
  async theSweepFollowsAccessTtl() {
    const service: any = this.service;
    assert.deepStrictEqual(getStartReads("TokenService"), []);
    const { sweepTimer: first, longestAccessTtl } = service;
    assert.strictEqual(first._repeat, 900_000);
    try {
      assert.deepStrictEqual(await changeParameters({ TokenService: { accessTtl: 60 } }), []);
      assert.strictEqual(first._destroyed, true);
      assert.strictEqual(service.sweepTimer._repeat, 60_000);
      assert.strictEqual(service.longestAccessTtl, longestAccessTtl);
    } finally {
      await changeParameters({});
    }
    assert.strictEqual(service.sweepTimer._repeat, 900_000);
  }

  @test
  async logoutClearsScopes() {
    const session = this.session();
    session.scopes = ["*"];
    session.clientId = "c";
    session.logout();
    assert.strictEqual(session.scopes, undefined);
    assert.strictEqual(session.clientId, undefined);
  }

  @test
  async revokedFamilyRejectedImmediately() {
    const svc = this.service;
    const tokens = await svc.issue(this.session());
    assert.ok(await svc.verifyAccess(tokens.accessToken));
    await svc.revokeFamily(tokens.family);
    assert.strictEqual(await svc.verifyAccess(tokens.accessToken), undefined);
  }

  @test
  async revokedUserOnlyBlocksOlderTokens() {
    const svc = this.service;
    const before = await svc.issue(this.session());
    // A token issued in the very millisecond of the revocation is accepted
    while (Date.now() <= (await svc.verifyAccess(before.accessToken))!.iatMs!);
    await svc.revokeUser("u1");
    // Same second as the revocation: iat (1 s resolution) cannot order the tokens, iatMs does
    const after = await svc.issue(this.session());
    assert.strictEqual(await svc.verifyAccess(before.accessToken), undefined);
    assert.ok(await svc.verifyAccess(after.accessToken));
    // A token without iatMs is judged on iat: accepted once issued in a later second than the revocation
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1100 });
    try {
      const later = await useCrypto().jwtSign(
        { sub: "u1", ident: "a:b", amr: ["pwd"], fam: "legacy", mfa: "none" },
        { audience: "webda-access", expiresIn: 60 }
      );
      assert.ok(await svc.verifyAccess(later));
      // another user is not affected
      assert.ok(await svc.verifyAccess((await svc.issue(this.session("u2"))).accessToken));
    } finally {
      vi.useRealTimers();
    }
  }

  @test
  async missCacheDelaysOtherInstanceRevocation() {
    const svc = this.service;
    svc.getParameters().revocationCacheTtl = 10;
    const tokens = await svc.issue(this.session());
    assert.ok(await svc.verifyAccess(tokens.accessToken)); // caches the miss
    // another instance revokes: write the row directly, bypassing this instance's cache
    await RevokedAccess.create({ key: `fam:${tokens.family}`, expiresAt: Date.now() + 900_000 } as any);
    assert.ok(await svc.verifyAccess(tokens.accessToken), "miss still cached");
    svc.getParameters().revocationCacheTtl = 0;
    (svc as any).revocationMisses.clear();
    assert.strictEqual(await svc.verifyAccess(tokens.accessToken), undefined);
  }

  @test
  async revocationCheckDisabled() {
    const svc = this.service;
    svc.getParameters().revocationCheck = false;
    const tokens = await svc.issue(this.session());
    await svc.revokeFamily(tokens.family);
    assert.ok(await svc.verifyAccess(tokens.accessToken));
  }

  @test
  async sweepRemovesExpired() {
    await RevokedAccess.create({ key: "fam:old", expiresAt: Date.now() - 1 } as any);
    await RevokedAccess.create({ key: "fam:new", expiresAt: Date.now() + 60_000 } as any);
    assert.strictEqual(await this.service.sweepRevoked(), 1);
    assert.strictEqual(await RevokedAccess.ref({ key: "fam:old" } as any).exists(), false);
    assert.strictEqual(await RevokedAccess.ref({ key: "fam:new" } as any).exists(), true);
  }

  @test
  async userRevocationRaisedByAnotherInstanceIsSeenAfterTtl() {
    const svc = this.service;
    const first = await svc.issue(this.session());
    await svc.revokeUser("u1");
    const second = await svc.issue(this.session());
    assert.ok(await svc.verifyAccess(second.accessToken)); // caches the user hit
    // another instance revokes again, strictly after the second token
    await new Promise(r => setTimeout(r, 5));
    await RevokedAccess.ref({ key: "user:u1" } as any).patch({ notBefore: Date.now() } as any);
    assert.ok(await svc.verifyAccess(second.accessToken), "still inside the TTL");
    svc.getParameters().revocationCacheTtl = 0.05;
    (svc as any).revocationHits.clear();
    assert.strictEqual(await svc.verifyAccess(second.accessToken), undefined);
    assert.strictEqual(await svc.verifyAccess(first.accessToken), undefined);
    // a hit is only cached for the TTL
    const hit = (svc as any).revocationHits.get("user:u1");
    assert.ok(hit.until <= Date.now() + 50);
  }

  @test
  async cachesArePruned() {
    const svc: any = this.service;
    svc.revocationMisses.set("fam:a", Date.now() - 1);
    svc.revocationMisses.set("fam:b", Date.now() + 60_000);
    svc.revocationHits.set("fam:c", { entry: { expiresAt: Date.now() - 1 }, until: Date.now() - 1 });
    svc.revocationHits.set("fam:d", { entry: { expiresAt: Date.now() + 60_000 }, until: Date.now() + 60_000 });
    await svc.sweepRevoked();
    assert.deepStrictEqual([...svc.revocationMisses.keys()], ["fam:b"]);
    assert.deepStrictEqual([...svc.revocationHits.keys()], ["fam:d"]);
  }

  @test
  async concurrentRevocationsDoNotThrow() {
    const svc = this.service;
    const tokens = await svc.issue(this.session());
    await Promise.all([svc.revokeFamily(tokens.family), svc.revokeFamily(tokens.family)]);
    await Promise.all([svc.revokeUser("u1"), svc.revokeUser("u1")]);
    // simulate losing the exists/create race: the row appears between our create attempt and the fallback
    await RevokedAccess.create({ key: "fam:race", expiresAt: Date.now() + 1000 } as any);
    await (svc as any).denylist("fam:race");
    assert.strictEqual(await svc.verifyAccess(tokens.accessToken), undefined);
  }

  @test
  async issueDefaultsTheMfaLevelOfASessionWithoutOne() {
    const s = this.session();
    s.mfa = undefined as any;
    const tokens = await this.service.issue(s);
    assert.strictEqual((await this.service.verifyAccess(tokens.accessToken)).mfa, "none");
    const stored = await RefreshToken.query(`family = '${tokens.family}'`);
    assert.strictEqual(stored.results[0].mfa, "none");
  }

  @test
  async missesAreNotCachedWithoutTtl() {
    const svc: any = this.service;
    svc.getParameters().revocationCacheTtl = 0;
    assert.strictEqual(await svc.isRevoked({ fam: "never-revoked", amr: [], mfa: "none" }), false);
    assert.strictEqual(svc.revocationMisses.size, 0);
  }

  @test
  async undatedTokensAndRevocationsAreRejectedWhenInDoubt() {
    const svc: any = this.service;
    await svc.revokeUser("u1");
    // A token that does not tell when it was issued is older than any revocation
    assert.strictEqual(await svc.isRevoked({ sub: "u1", amr: [], mfa: "none" }), true);
    // A user entry without notBefore rejects every token of the user
    await RevokedAccess.create({ key: "user:u3", expiresAt: Date.now() + 60_000 } as any);
    assert.strictEqual(await svc.isRevoked({ sub: "u3", iatMs: Date.now(), amr: [], mfa: "none" }), true);
  }

  @test
  async denylistFailuresAndLegacyEntries() {
    const svc: any = this.service;
    // The entry cannot be created and does not exist: the storage error is raised
    const create = RevokedAccess.create;
    (RevokedAccess as any).create = async () => {
      throw new Error("store down");
    };
    try {
      await assert.rejects(() => svc.denylist("fam:store-down"), /store down/);
    } finally {
      (RevokedAccess as any).create = create;
    }
    assert.strictEqual(await RevokedAccess.ref({ key: "fam:store-down" } as any).exists(), false);
    // An existing entry without expiry gets one
    await RevokedAccess.create({ key: "fam:no-expiry" } as any);
    await svc.denylist("fam:no-expiry");
    assert.ok((await RevokedAccess.ref({ key: "fam:no-expiry" } as any).get()).expiresAt > Date.now());
  }

  @test
  async tokenWithoutSubjectSkipsUserLookup() {
    const svc: any = this.service;
    const looked: string[] = [];
    const original = svc.lookupRevoked.bind(svc);
    svc.lookupRevoked = async (key: string) => {
      looked.push(key);
      return original(key);
    };
    assert.strictEqual(await svc.isRevoked({ fam: "f", amr: [], mfa: "none" } as any), false);
    assert.deepStrictEqual(looked, ["fam:f"]);
  }

  @test
  async issueBindsResource() {
    const res = "https://app.example/mcp";
    const t = await this.service.issue(this.session(), undefined, { clientId: "c", resource: res });
    assert.strictEqual(await this.service.verifyAccess(t.accessToken), undefined);
    const claims = await this.service.verifyAccess(t.accessToken, { audience: res });
    assert.strictEqual(claims.sub, "u1");
    assert.strictEqual(claims.aud, res);
    const stored = await RefreshToken.query(`family = '${claims.fam}'`);
    assert.strictEqual(stored.results[0].resource, res);
  }

  @test
  async refreshKeepsResource() {
    const res = "https://app.example/mcp";
    const first = await this.service.issue(this.session(), undefined, { clientId: "c", resource: res });
    const second = await this.service.refresh(first.refreshToken, { clientId: "c", resource: res });
    assert.strictEqual(await this.service.verifyAccess(second.accessToken), undefined);
    assert.ok(await this.service.verifyAccess(second.accessToken, { audience: res }));
    const third = await this.service.refresh(second.refreshToken, { clientId: "c" });
    assert.ok(await this.service.verifyAccess(third.accessToken, { audience: res }));
  }

  @test
  async refreshRejectsOtherResource() {
    const first = await this.service.issue(this.session(), undefined, {
      clientId: "c",
      resource: "https://app.example/mcp"
    });
    await assert.rejects(
      () => this.service.refresh(first.refreshToken, { clientId: "c", resource: "https://other/mcp" }),
      (err: any) => err instanceof InvalidTarget && err.code === "invalid_target"
    );
    // not burnt by the rejection
    assert.ok(await this.service.refresh(first.refreshToken, { clientId: "c" }));
  }

  @test
  async familyMintsSeveralResources() {
    const mcp = "https://app.example/mcp";
    const first = await this.service.issue(this.session(), undefined, { clientId: "c", resources: [mcp] });
    // The primary audience is the application one
    const claims = await this.service.verifyAccess(first.accessToken);
    assert.strictEqual(claims?.aud, "webda-access");
    const stored = await RefreshToken.query(`family = '${claims!.fam}'`);
    assert.strictEqual(stored.results[0].resource, undefined);
    assert.deepStrictEqual(stored.results[0].resources, [mcp]);
    // The same family mints a token for an allowed resource
    const second = await this.service.refresh(first.refreshToken, { clientId: "c", resource: mcp });
    assert.strictEqual(await this.service.verifyAccess(second.accessToken), undefined);
    const bound = await this.service.verifyAccess(second.accessToken, { audience: mcp });
    assert.strictEqual(bound?.aud, mcp);
    assert.strictEqual(bound?.fam, claims!.fam);
    // Without resource, the primary is minted again: the chosen audience is not sticky
    const third = await this.service.refresh(second.refreshToken, { clientId: "c" });
    assert.strictEqual((await this.service.verifyAccess(third.accessToken))?.aud, "webda-access");
    const rotated = await RefreshToken.query(`hash = '${(this.service as any).hash(third.refreshToken)}'`);
    assert.strictEqual(rotated.results[0].resource, undefined);
    assert.deepStrictEqual(rotated.results[0].resources, [mcp]);
    // Another resource is refused, without burning the token
    await assert.rejects(
      () => this.service.refresh(third.refreshToken, { clientId: "c", resource: "https://other/mcp" }),
      (err: any) => err instanceof InvalidTarget
    );
    const fourth = await this.service.refresh(third.refreshToken, { clientId: "c", resource: mcp });
    // Revoking the family kills the tokens of every resource
    await this.service.revokeFamily(claims!.fam);
    assert.strictEqual(await this.service.verifyAccess(third.accessToken), undefined);
    assert.strictEqual(await this.service.verifyAccess(fourth.accessToken, { audience: mcp }), undefined);
    await assert.rejects(() => this.service.refresh(fourth.refreshToken, { clientId: "c" }), TokenInvalid);
  }

  @test
  async issueWithAudienceOfAllowedResource() {
    const mcp = "https://app.example/mcp";
    const t = await this.service.issue(this.session(), undefined, { clientId: "c", resources: [mcp], audience: mcp });
    assert.strictEqual(await this.service.verifyAccess(t.accessToken), undefined);
    const claims = await this.service.verifyAccess(t.accessToken, { audience: mcp });
    assert.strictEqual(claims?.aud, mcp);
    // The family primary stays the application audience
    const stored = await RefreshToken.query(`family = '${claims!.fam}'`);
    assert.strictEqual(stored.results[0].resource, undefined);
    const again = await this.service.refresh(t.refreshToken, { clientId: "c" });
    assert.strictEqual((await this.service.verifyAccess(again.accessToken))?.aud, "webda-access");
    // An audience outside the family's resources is refused
    await assert.rejects(
      () =>
        this.service.issue(this.session(), undefined, { clientId: "c", resources: [mcp], audience: "https://x/mcp" }),
      (err: any) => err instanceof InvalidTarget
    );
  }

  @test
  async loadFromTokenRefusesBoundToken() {
    const manager = useService("SessionManager") as any;
    const t = await this.service.issue(this.session(), undefined, {
      clientId: "c",
      resource: "https://app.example/mcp"
    });
    const loaded = await manager.loadFromToken(await this.newContext(), t.accessToken);
    assert.ok(!loaded.isLogged());
  }

  @test
  async sessionFromAccessTokenWithAudience() {
    const manager = useService("SessionManager") as any;
    const res = "https://app.example/mcp";
    const t = await this.service.issue(this.session(), undefined, { clientId: "c", scope: ["Task.*"], resource: res });
    assert.strictEqual(await manager.sessionFromAccessToken(t.accessToken), undefined);
    const session = await manager.sessionFromAccessToken(t.accessToken, { audience: res });
    assert.ok(session.isLogged());
    assert.strictEqual(session.stateless, true);
    assert.deepStrictEqual(session.scopes, ["Task.*"]);
    assert.strictEqual(session.clientId, "c");
  }

  @test
  async issuerSetsIssAndAccessTokenType() {
    const decode = (token: string) =>
      token
        .split(".")
        .slice(0, 2)
        .map(part => JSON.parse(Buffer.from(part, "base64url").toString()));
    const res = "https://api.example";
    const iss = "https://auth.example";
    const t = await this.service.issue(this.session(), undefined, { clientId: "c", resource: res, issuer: iss });
    let [header, payload] = decode(t.accessToken);
    assert.strictEqual(header.typ, "at+jwt");
    assert.strictEqual(payload.iss, iss);
    // Still verified locally
    assert.ok(await this.service.verifyAccess(t.accessToken, { audience: res }));
    // Kept on refresh when given again
    const second = await this.service.refresh(t.refreshToken, { clientId: "c", issuer: iss });
    [header, payload] = decode(second.accessToken);
    assert.strictEqual(header.typ, "at+jwt");
    assert.strictEqual(payload.iss, iss);
    // First-party tokens are unchanged
    [header, payload] = decode((await this.service.issue(this.session())).accessToken);
    assert.strictEqual(header.typ, "JWT");
    assert.strictEqual(payload.iss, undefined);
  }

  @test
  async emptyAudienceFailsClosed() {
    const manager = useService("SessionManager") as any;
    const t = await this.service.issue(this.session(), undefined, {
      clientId: "c",
      resource: "https://app.example/mcp"
    });
    for (const audience of ["", [], [""], ["https://app.example/mcp", ""]]) {
      assert.strictEqual(await this.service.verifyAccess(t.accessToken, { audience }), undefined);
      assert.strictEqual(await manager.sessionFromAccessToken(t.accessToken, { audience }), undefined);
    }
    assert.ok(await this.service.verifyAccess(t.accessToken, { audience: ["x", "https://app.example/mcp"] }));
  }
}
