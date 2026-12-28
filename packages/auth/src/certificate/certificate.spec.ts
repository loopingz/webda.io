import { suite, test } from "@webda/test";
import * as assert from "assert";
import { X509Certificate } from "node:crypto";
import { afterAll, vi } from "vitest";
import {
  type ClientCertificate,
  Ident,
  registerCertificateResolver,
  runAsSystem,
  runWithInstanceStorage,
  toClientCertificate,
  useCertificateResolver,
  useService,
  WebdaError
} from "@webda/core";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import { createTestCertificates } from "@webda/core/lib/test/certificates.js";
import { AuthTest } from "../test/authtest.js";
import { addStubProviders, stubProvidersConfig } from "../test/stubprovider.js";
import type { Authentication } from "../authentication.service.js";
import type { CertificateProvider } from "./certificate.service.js";

const certs = createTestCertificates();
afterAll(() => certs.cleanup());

/**
 * @param pem - PEM certificate
 * @param verified - whether the chain was verified
 * @returns the client certificate
 */
const cert = (pem: string, verified = true): ClientCertificate =>
  toClientCertificate(new X509Certificate(pem), verified, "proxy");

@suite
class CertificateProviderTest extends AuthTest {
  auth: Authentication;
  provider: CertificateProvider;
  alice: ClientCertificate;
  bob: ClientCertificate;

  getTestConfiguration() {
    return {
      parameters: { ignoreBeans: true },
      services: {
        AuthStore: { type: "Webda/MemoryStore", models: ["Webda/User", "Webda/Ident", "Webda/RefreshToken"] },
        Authentication: { type: "Webda/Authentication" },
        CertificateProvider: { type: "Webda/CertificateProvider" },
        ...stubProvidersConfig("google")
      }
    };
  }

  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    addStubProviders(app, "google");
  }

  async beforeEach() {
    await super.beforeEach();
    this.auth = useService("Authentication" as any);
    this.auth.getParameters().registration = true;
    this.provider = useService("CertificateProvider" as any);
    const params = this.provider.getParameters();
    params.identityField = "fingerprint256";
    params.mode = "login";
    params.autoRegister = false;
    params.cacheTtl = 60000;
    delete params.allowedIssuers;
    delete params.allowedSubjects;
    delete params.roles;
    (this.provider as any).cache.clear();
    this.alice = cert(certs.client.pem);
    this.bob = cert(certs.bob.pem);
  }

  @test
  async anInvalidPatternStopsTheApplication() {
    const configuration = this.getTestConfiguration.bind(this);
    this.getTestConfiguration = () => {
      const config = configuration();
      Object.assign(config.services.CertificateProvider, { allowedSubjects: ["CN=(alice"] });
      return config;
    };
    await runWithInstanceStorage({}, async () => {
      const core = await this.buildWebda();
      await assert.rejects(() => core.init(), /is not a regular expression/);
      await core.stop();
    });
  }

  /**
   * @param clientCert - certificate presented with the request
   * @returns a context presenting it
   */
  async withCert(clientCert?: ClientCertificate) {
    const ctx = await this.ctx();
    ctx.getHttpContext().setClientCertificate(clientCert);
    return ctx;
  }

  /**
   * Log a new user in through the google stub provider
   * @param uid - google uid
   * @returns the logged context
   */
  async logged(uid: string, clientCert?: ClientCertificate) {
    const ctx = await this.withCert(clientCert);
    await this.inContext(ctx, () =>
      this.auth.complete({ provider: "google", providerUid: uid, emailVerified: false, amr: ["oauth"] })
    );
    return ctx;
  }

  @test
  publicInfo() {
    assert.deepStrictEqual(this.provider.getPublicInfo(), { name: "certificate", type: "certificate" });
    assert.ok(this.auth.getProviders().some(p => p.type === "certificate"));
    assert.strictEqual(useCertificateResolver(), this.provider);
  }

  @test
  identityFields() {
    const params = this.provider.getParameters();
    const fingerprint = this.alice.fingerprint256.replace(/:/g, "").toLowerCase();
    const identity = this.provider.getIdentity(this.alice)!;
    assert.strictEqual(identity.providerUid, fingerprint);
    assert.strictEqual(identity.provider, "certificate");
    assert.strictEqual(identity.email, "alice@example.com");
    assert.strictEqual(identity.emailVerified, false);
    assert.deepStrictEqual(identity.amr, ["mtls"]);
    assert.strictEqual(identity.profile.subject.CN, "alice");
    params.identityField = "subject.CN";
    assert.strictEqual(this.provider.getIdentity(this.alice)?.providerUid, "alice");
    params.identityField = "san.email";
    assert.strictEqual(this.provider.getIdentity(this.alice)?.providerUid, "alice@example.com");
    assert.strictEqual(this.provider.getIdentity(this.bob), undefined);
    // The value identifies the user, even when it is not an address to mail
    const odd = { ...this.alice, san: ["email:A..b@Example.com"] } as any;
    assert.strictEqual(this.provider.getIdentity(odd)?.providerUid, "a..b@example.com");
    params.identityField = "san.uri";
    // Ident uids cannot contain ":"
    assert.strictEqual(this.provider.getIdentity(this.alice)?.providerUid, "spiffe%3A//example.com/alice");
    assert.ok(Ident.key(this.provider.getIdentity(this.alice)!.providerUid, "certificate"));
    assert.strictEqual(this.provider.getIdentity(this.bob), undefined);
  }

  @test
  acceptance() {
    const params = this.provider.getParameters();
    assert.ok(this.provider.isAccepted(this.alice));
    params.allowedIssuers = ["Webda Test CA"];
    assert.ok(this.provider.isAccepted(this.alice));
    params.allowedIssuers = ["O=Webda, CN=Webda Test CA"];
    assert.ok(this.provider.isAccepted(this.alice));
    assert.ok(!this.provider.isAccepted(cert(certs.untrusted.pem)));
    params.allowedIssuers = ["Other"];
    assert.ok(!this.provider.isAccepted(this.alice));
    delete params.allowedIssuers;
    params.allowedSubjects = ["^O=Webda, .*CN=alice$"];
    assert.ok(this.provider.isAccepted(this.alice));
    assert.ok(!this.provider.isAccepted(this.bob));
    // A pattern matches the whole subject: neither a longer name nor the same text in another attribute passes
    params.allowedSubjects = ["O=Webda, OU=ops, CN=alice"];
    assert.ok(this.provider.isAccepted({ ...this.alice, subjectDN: "O=Webda, OU=ops, CN=alice" }));
    for (const subjectDN of [
      "O=Webda, OU=ops, CN=alice2",
      "O=Webda, OU=ops, CN=alice, CN=mallory",
      "CN=x, O=Webda, OU=ops, CN=alice"
    ]) {
      assert.ok(!this.provider.isAccepted({ ...this.alice, subjectDN }), subjectDN);
    }
    params.allowedSubjects = ["CN=alice|CN=bob"];
    assert.ok(!this.provider.isAccepted({ ...this.alice, subjectDN: "CN=alice, O=Other" }));
    assert.ok(this.provider.isAccepted({ ...this.alice, subjectDN: "CN=bob" }));
    params.allowedSubjects = [".*CN=alice"];
    assert.ok(this.provider.isAccepted({ ...this.alice, subjectDN: "O=Webda, OU=ops, CN=alice" }));
    // A value never reads as another attribute
    params.allowedSubjects = [".*, CN=alice", ".*CN=alice"];
    assert.ok(this.provider.isAccepted({ ...this.alice, subjectDN: "O=Webda, CN=alice" }));
    for (const subjectDN of [
      "O=Evil, CN=x\\, CN=alice",
      "O=Evil, OU=x\\, CN=alice",
      "O=Evil, OU=x\\\\\\, CN=alice",
      "O=Evil, CN=CN=alice",
      "O=Evil, OU=x \\+ CN=alice"
    ]) {
      assert.ok(!this.provider.isAccepted({ ...this.alice, subjectDN }), subjectDN);
    }
    params.allowedSubjects = ["O=Acme\\\\2C Inc, CN=a\\\\3Db"];
    assert.ok(this.provider.isAccepted({ ...this.alice, subjectDN: "O=Acme\\, Inc, CN=a=b" }));
    const log = vi.spyOn(this.provider, "log").mockImplementation(() => {});
    params.allowedSubjects = ["O=Webda, .*", "^.*, CN=alice$", "2.5.4.3=x"];
    this.provider.resolve();
    assert.strictEqual(log.mock.calls.filter(([level]) => level === "WARN").length, 0);
    params.allowedSubjects = [".*alice"];
    this.provider.resolve();
    assert.match(String(log.mock.calls.find(([level]) => level === "WARN")), /does not start with an attribute/);
    log.mockRestore();
    params.allowedSubjects = ["CN=(alice"];
    assert.throws(() => this.provider.isAccepted(this.alice), /allowedSubjects/);
    // The patterns are compiled when the service starts
    assert.throws(() => this.provider.resolve(), /allowedSubjects/);
    params.allowedSubjects = ["CN=alice"];
    assert.strictEqual(this.provider.resolve(), this.provider);
    delete params.allowedSubjects;
    assert.ok(!this.provider.isAccepted({ ...this.alice, validTo: new Date(Date.now() - 1000) }));
    assert.ok(!this.provider.isAccepted({ ...this.alice, validFrom: new Date(Date.now() + 60000) }));
  }

  @test
  roles() {
    this.provider.getParameters().roles = {
      "OU=ops": ["operator"],
      "CN=alice": ["alice", "operator"],
      "OU=none": ["nobody"],
      invalid: ["ignored"]
    };
    assert.deepStrictEqual(this.provider.getRoles(this.alice), ["operator", "alice"]);
    assert.strictEqual(this.provider.getRoles(this.bob), undefined);
  }

  @test
  async unknownCertificateWithoutAutoRegister() {
    const ctx = await this.withCert(this.alice);
    assert.strictEqual(await this.provider.resolveCertificate(this.alice, ctx), undefined);
    assert.strictEqual(await this.provider.resolveCertificate(cert(certs.client.pem, false), ctx), undefined);
    assert.strictEqual((await this.auth.getUserModel().query("")).results.length, 0);
  }

  @test
  async autoRegister() {
    const params = this.provider.getParameters();
    params.autoRegister = true;
    params.roles = { "OU=dev": ["developer"] };
    const registered: any[] = [];
    this.auth.on("Authentication.Register" as any, (evt: any) => {
      registered.push(evt);
    });
    const ctx = await this.withCert(this.alice);
    const before = ctx.getSession();
    const first = await this.provider.resolveCertificate(this.alice, ctx);
    assert.ok(first?.userId);
    assert.deepStrictEqual(first.roles, ["developer"]);
    // The request session is left untouched
    assert.strictEqual(ctx.getSession(), before);
    assert.ok(!before.isLogged());
    assert.strictEqual(registered.length, 1);
    const ident = await this.auth.getIdentModel().ref(first.identId).get();
    assert.strictEqual(ident.provider, "certificate");
    assert.strictEqual(ident.getUser().toString(), first.userId);
    // Known now: no new registration, even without the cache
    (this.provider as any).cache.clear();
    const second = await this.provider.resolveCertificate(this.alice, await this.withCert(this.alice));
    assert.strictEqual(second?.userId, first.userId);
    assert.strictEqual(registered.length, 1);
    // Registration disabled: refused
    this.auth.getParameters().registration = false;
    assert.strictEqual(await this.provider.resolveCertificate(this.bob, await this.withCert(this.bob)), undefined);
  }

  @test
  async sessionFromCertificate() {
    this.provider.getParameters().autoRegister = true;
    const ctx = await this.withCert(this.alice);
    const session = await useService("SessionManager").load(ctx);
    assert.ok(session.isLogged());
    assert.ok(session.stateless);
    assert.strictEqual(session.provider, "certificate");
    assert.deepStrictEqual(session.amr, ["mtls"]);
    // Unverified: anonymous
    const anonymous = await useService("SessionManager").load(await this.withCert(cert(certs.client.pem, false)));
    assert.ok(!anonymous.isLogged());
  }

  @test
  async certificateAsExtraFactor() {
    const params = this.provider.getParameters();
    params.mode = "factor";
    params.autoRegister = true;
    const manager = useService("SessionManager");

    const usersBefore = (await this.auth.getUserModel().query("")).results.length;
    const alone = await manager.load(await this.withCert(this.bob));
    assert.ok(!alone.isLogged());
    assert.strictEqual((await this.auth.getUserModel().query("")).results.length, usersBefore);

    const ctx = await this.logged("factor-user", this.bob);
    const session = ctx.getSession();
    const userId = session.userId;
    const result = await this.inContext(ctx, () => this.provider.link());
    assert.deepStrictEqual(result, { status: "linked" });
    assert.strictEqual(ctx.getSession(), session);
    assert.strictEqual(session.userId, userId);
    assert.strictEqual(session.provider, "google");
    assert.deepStrictEqual(session.amr, ["oauth"]);
    assert.strictEqual((await this.provider.resolveCertificate(this.bob, ctx))?.userId, userId);

    await manager.addCertificateFactor(ctx, session);
    assert.deepStrictEqual(session.amr, ["oauth", "mtls"]);
    assert.deepStrictEqual(session.getPersistentAmr(), ["oauth"]);
    const tokenService = useService("TokenService");
    const issued = await this.inContext(ctx, () => tokenService.issue(session));
    assert.deepStrictEqual((await tokenService.verifyAccess(issued.accessToken))?.amr, ["oauth"]);
    const other = await this.logged("other-user", this.bob);
    await manager.addCertificateFactor(other, other.getSession());
    assert.deepStrictEqual(other.getSession().amr, ["oauth"]);
    await assert.rejects(() => this.inContext(other, () => this.provider.link()), { code: "IDENT_LINKED_ELSEWHERE" });
  }

  @test
  async cache() {
    this.provider.getParameters().autoRegister = true;
    const ctx = await this.withCert(this.alice);
    const { userId, identId } = (await this.provider.resolveCertificate(this.alice, ctx))!;
    // Remembered: a deleted ident still resolves until cacheTtl
    await this.auth.getIdentModel().ref(identId).delete();
    this.provider.getParameters().autoRegister = false;
    assert.strictEqual((await this.provider.resolveCertificate(this.alice, ctx))?.userId, userId);
    // The unlinking of another provider's ident changes nothing
    await this.auth.emit(
      "Authentication.Unlinked" as any,
      {
        ident: { provider: "google", providerUid: this.provider.getIdentity(this.alice)!.providerUid }
      } as any
    );
    assert.strictEqual((await this.provider.resolveCertificate(this.alice, ctx))?.userId, userId);
    // Unlinked through Authentication: forgotten at once
    const providerUid = this.provider.getIdentity(this.alice)!.providerUid;
    await this.auth.emit("Authentication.Unlinked" as any, { ident: { provider: "certificate", providerUid } } as any);
    assert.strictEqual(await this.provider.resolveCertificate(this.alice, ctx), undefined);
    // Missing identity field in resolveCertificate returns undefined
    this.provider.getParameters().identityField = "san.email";
    assert.strictEqual(await this.provider.resolveCertificate(this.bob, ctx), undefined);
    this.provider.getParameters().identityField = "fingerprint256";
    // Cache eviction when CACHE_MAX is reached
    this.provider.getParameters().autoRegister = true;
    for (let i = 0; i < 10_000; i++) {
      (this.provider as any).cache.set(`k${i}`, { value: { userId: "u", identId: "i" }, expires: 0 });
    }
    await this.provider.resolveCertificate(this.bob, await this.withCert(this.bob));
    assert.strictEqual((this.provider as any).cache.size, 1);
    (this.provider as any).cache.clear();
    // Non-ok status from complete() returns undefined
    const origComplete = this.auth.complete.bind(this.auth);
    this.auth.complete = async () => ({ status: "mfa_required", methods: ["totp"] }) as any;
    try {
      assert.strictEqual(await this.provider.resolveCertificate(this.alice, ctx), undefined);
    } finally {
      this.auth.complete = origComplete;
    }
    // cacheTtl 0 disables the cache
    this.provider.getParameters().cacheTtl = 0;
    this.provider.getParameters().autoRegister = true;
    await this.provider.resolveCertificate(this.bob, await this.withCert(this.bob));
    assert.strictEqual((this.provider as any).cache.size, 0);
  }

  @test
  async revokedCertificate() {
    this.provider.getParameters().autoRegister = true;
    const known = await this.provider.resolveCertificate(this.alice, await this.withCert(this.alice));
    assert.ok(known?.userId);
    const revoked = vi.spyOn(this.provider as any, "isRevoked").mockResolvedValue(true);
    try {
      // Refused even while its user is in the cache
      assert.strictEqual(
        await this.provider.resolveCertificate(this.alice, await this.withCert(this.alice)),
        undefined
      );
      const ctx = await this.logged("revoked1", this.alice);
      await assert.rejects(() => this.op("Auth.Certificate.Link", {}, ctx), WebdaError.Forbidden);
      // An answer that cannot be obtained is a refusal: the session stays anonymous
      revoked.mockRejectedValue(new Error("responder down"));
      const session = await useService("SessionManager").load(await this.withCert(this.alice));
      assert.ok(!session.isLogged());
    } finally {
      revoked.mockRestore();
    }
    assert.ok((await useService("SessionManager").load(await this.withCert(this.alice))).isLogged());
    // The store is shared with the other tests
    await this.auth.getIdentModel().ref(known.identId).delete();
  }

  @test
  async certificateOfADeletedUser() {
    this.provider.getParameters().autoRegister = true;
    const manager = useService("SessionManager");
    const load = async () => (await manager.load(await this.withCert(this.alice))).userId;
    const userId = await load();
    assert.ok(userId);
    const other = (await manager.load(await this.withCert(this.bob))).userId;
    this.provider.getParameters().autoRegister = false;
    const ident = await this.auth
      .getIdentModel()
      .ref((await manager.load(await this.withCert(this.alice))).identUsed)
      .get();
    await runAsSystem(async () => {
      await this.auth.getUserModel().ref(userId).delete();
      // An earlier version left the ident
      await ident.getRepository().create(ident);
    });
    // Remembered for cacheTtl, but not longer than the user
    assert.strictEqual(await load(), undefined);
    assert.strictEqual((await manager.load(await this.withCert(this.bob))).userId, other);
    // Users that cannot be read: ignored for this request only
    (this.provider as any).cache.clear();
    const model: any = this.auth.getUserModel();
    const repository = model.getRepository();
    const { get } = repository;
    repository.get = async () => {
      throw new Error("store down");
    };
    const bob = async () => (await manager.load(await this.withCert(this.bob))).userId;
    try {
      assert.strictEqual(await bob(), undefined);
    } finally {
      repository.get = get;
    }
    assert.strictEqual(await bob(), other);
    await runAsSystem(() => ident.ref().delete());
  }

  @test
  async linkFlow() {
    const forbidden = { code: "FORBIDDEN" };
    const anonymous = await this.withCert(this.alice);
    await assert.rejects(() => this.inContext(anonymous, () => this.provider.link()), { code: "UNAUTHORIZED" });
    // Logged without certificate, with an unverified one, with one lacking the identity field
    const noCert = await this.logged("g1");
    await assert.rejects(() => this.inContext(noCert, () => this.provider.link()), forbidden);
    const unverified = await this.logged("g2", cert(certs.client.pem, false));
    await assert.rejects(() => this.inContext(unverified, () => this.provider.link()), forbidden);
    this.provider.getParameters().identityField = "san.email";
    const noEmail = await this.logged("g3", this.bob);
    await assert.rejects(() => this.inContext(noEmail, () => this.provider.link()), forbidden);
    this.provider.getParameters().identityField = "fingerprint256";
    this.provider.getParameters().allowedSubjects = ["CN=nobody"];
    const refused = await this.logged("g4", this.alice);
    await assert.rejects(() => this.inContext(refused, () => this.provider.link()), forbidden);
    delete this.provider.getParameters().allowedSubjects;
    // Linked to the logged user, the certificate then authenticates them
    const ctx = await this.logged("g5", this.alice);
    const userId = ctx.getCurrentUserId();
    const result: any = await this.inContext(ctx, () => this.provider.link());
    assert.strictEqual(result.status, "ok");
    const resolved = await this.provider.resolveCertificate(this.alice, await this.withCert(this.alice));
    assert.strictEqual(resolved?.userId, userId);
    // Another user cannot take it
    const other = await this.logged("g6", this.alice);
    await assert.rejects(() => this.inContext(other, () => this.provider.link()), { code: "IDENT_LINKED_ELSEWHERE" });
  }

  @test
  async stopUnregisters() {
    assert.strictEqual(useCertificateResolver(), this.provider);
    await this.provider.stop();
    assert.strictEqual(useCertificateResolver(), undefined);
    this.provider.resolve();
    assert.strictEqual(useCertificateResolver(), this.provider);
    // Without the Authentication service there is no unlinking to listen to
    const getService = this.webda.getService.bind(this.webda);
    (this.webda as any).getService = (name: string) => (name === "Authentication" ? undefined : getService(name));
    try {
      await this.provider.init();
      assert.strictEqual((this.provider as any).unsubscribers.length, 0);
    } finally {
      (this.webda as any).getService = getService;
    }
    await this.provider.init();
    await this.provider.init();
    assert.strictEqual((this.provider as any).unsubscribers.length, 2);
    // A resolver registered since is left in place
    const other: any = { resolveCertificate: async () => undefined };
    registerCertificateResolver(other);
    try {
      await this.provider.stop();
      assert.strictEqual(useCertificateResolver(), other);
    } finally {
      this.provider.resolve();
      await this.provider.init();
    }
    assert.strictEqual(useCertificateResolver(), this.provider);
  }
}
