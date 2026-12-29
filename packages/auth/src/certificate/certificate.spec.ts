import { suite, test } from "@webda/test";
import * as assert from "assert";
import { X509Certificate } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, vi } from "vitest";
import {
  type ClientCertificate,
  Ident,
  registerCertificateResolver,
  runAsSystem,
  runWithInstanceStorage,
  toClientCertificate,
  useCertificateResolver,
  useCore,
  useService,
  WebdaError
} from "@webda/core";
import { changeParameters } from "@webda/core/lib/test/index.js";
import { TestApplication } from "@webda/core/lib/test/objects.js";
import {
  createCertificate,
  createTestCertificates,
  type GeneratedCertificate
} from "@webda/core/lib/test/certificates.js";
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
    try {
      await runWithInstanceStorage({}, async () => {
        const core = await this.buildWebda();
        await assert.rejects(() => core.init(), /is not a regular expression/);
        await core.stop();
      });
    } finally {
      this.getTestConfiguration = configuration;
    }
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

  /**
   * Restart the provider with other parameters, next to a server
   * @param params - the parameters of the provider
   * @param clientCa - the CAs of the server
   * @param server - other parameters of the server
   */
  async restart(params: any, clientCa: GeneratedCertificate[] = [], server: any = {}): Promise<void> {
    const current = this.provider.getParameters();
    delete current.authorities;
    delete current.allowedIssuers;
    Object.assign(current, params);
    (useCore().getServices() as any).CertServer = {
      getName: () => "CertServer",
      getClientAuthorities: () => clientCa.map(ca => new X509Certificate(ca.pem)),
      getParameters: () => server
    };
    try {
      await this.provider.init();
    } finally {
      delete (useCore().getServices() as any).CertServer;
    }
  }

  /** Two CAs, and an intermediate of the second one that has the name of the first one */
  pki = (() => {
    const file = (name: string, ...content: GeneratedCertificate[]) => {
      const path = join(certs.dir, name);
      writeFileSync(path, content.map(({ pem }) => pem).join(""));
      return path;
    };
    const ours = createCertificate("Client CA", { ca: true });
    const partner = createCertificate("Partner CA", { ca: true });
    const renewed = createCertificate("Client CA", { ca: true });
    const impostor = createCertificate("Client CA", { ca: true, issuer: partner });
    const get = (issuer: GeneratedCertificate, chain: GeneratedCertificate[] = []) =>
      toClientCertificate(
        new X509Certificate(createCertificate("alice", { issuer }).pem),
        true,
        "tls",
        chain.map(({ pem }) => new X509Certificate(pem))
      );
    return {
      ours,
      partner,
      renewed,
      impostor,
      get,
      files: {
        ours: file("ours.pem", ours),
        partner: file("partner.pem", partner),
        renewed: file("renewed.pem", renewed),
        empty: file("empty.pem"),
        intermediate: file("intermediate.pem", impostor)
      }
    };
  })();

  @test
  async severalAuthorities() {
    const { ours, partner, renewed, impostor, files, get } = this.pki;
    const uid = (certificate: ClientCertificate) => this.provider.getIdentity(certificate)?.providerUid;
    const fatal = (message: RegExp) => (err: Error) =>
      err instanceof WebdaError.FatalInitError && message.test(err.message);
    const both = [ours, partner];
    const identityField = "subject.CN";
    try {
      // A single CA, with its intermediate: nothing changes
      await this.restart({ identityField, allowedIssuers: ["Client CA"] }, [ours]);
      assert.strictEqual(uid(get(ours)), "alice");
      assert.ok(this.provider.isAccepted(get(ours)));
      await this.restart({ identityField }, [partner, impostor, partner]);
      assert.strictEqual(uid(get(partner)), "alice");
      // A certificate alone does not need the name of its CA
      await this.restart({ identityField: "fingerprint256" }, both);
      assert.notStrictEqual(uid(get(ours)), uid(get(partner)));

      const needsAlias = fatal(/"CN=(Client|Partner) CA" of clientCa needs an alias in authorities/);
      await assert.rejects(() => this.restart({ identityField }, both), needsAlias);
      await assert.rejects(() => this.restart({ identityField, authorities: { "": files.ours } }, both), needsAlias);

      const authorities = { "": [files.ours, files.renewed], partner: files.partner };
      await this.restart({ identityField, authorities }, both);
      assert.strictEqual(uid(get(ours)), "alice", "the idents linked before are kept");
      assert.strictEqual(uid(get(renewed)), "alice");
      assert.strictEqual(uid(get(partner)), "partner%2Falice");
      const indirect = get(impostor, [impostor]);
      assert.strictEqual(uid(indirect), "partner%2Falice");
      // The TLS session is resumed: the intermediate is not presented again
      assert.strictEqual(uid({ ...indirect, chain: undefined }), "partner%2Falice");
      // A name cannot look like an alias
      const crafted = new X509Certificate(createCertificate("partner%2Falice", { issuer: ours }).pem);
      assert.strictEqual(uid(toClientCertificate(crafted, true, "tls")), "partner%252Falice");
      assert.ok(Ident.key(uid(get(partner))!, "certificate"));
      // Not one of these CAs, although it has the name of one
      const unknown = get(createCertificate("Client CA", { ca: true }));
      assert.strictEqual(uid(unknown), undefined);
      assert.strictEqual(uid({ ...unknown, raw: undefined }), undefined);
      this.provider.getParameters().autoRegister = true;
      assert.strictEqual(await this.provider.resolveCertificate(unknown, await this.withCert(unknown)), undefined);

      for (const [params, message] of <[any, RegExp][]>[
        [{ "a/b": files.ours }, /alias "a\/b"/],
        [{ ours: join(certs.dir, "absent.pem") }, /cannot read the CA/],
        [{ ours: files.empty }, /has no PEM certificate/],
        [{ ours: files.ours, partner: [files.partner, files.ours] }, /has two aliases, "ours" and "partner"/]
      ]) {
        await assert.rejects(() => this.restart({ authorities: params }, both), fatal(message));
      }
    } finally {
      await this.restart({ identityField: "fingerprint256" });
    }
  }

  @test
  async renewedAndCrossSignedAuthorities() {
    const { ours, partner, renewed, impostor, files, get } = this.pki;
    const sameKey = createCertificate("Client CA", { ca: true, renew: ours });
    const crossed = createCertificate("Client CA", { ca: true, renew: ours, issuer: partner });
    const partnerCrossed = createCertificate("Partner CA", { ca: true, renew: partner, issuer: ours });
    const partnerSameKey = createCertificate("Partner CA", { ca: true, renew: partner });
    const file = join(certs.dir, "same-key.pem");
    writeFileSync(file, sameKey.pem);
    const uid = (certificate: ClientCertificate) => this.provider.getIdentity(certificate)?.providerUid;
    const identityField = "subject.CN";
    const allowedIssuers = ["Client CA"];
    try {
      // The same key: the same CA, nobody loses an account
      await this.restart({ identityField, allowedIssuers }, [ours, sameKey]);
      assert.strictEqual(uid(get(ours)), "alice");
      assert.strictEqual(uid(get(sameKey)), "alice");
      assert.ok(this.provider.isAccepted(get(ours)));

      const needsAlias = /of clientCa needs an alias in authorities/;
      for (const [name, clientCa] of Object.entries({
        "renewed with the same key": [ours, sameKey, partner],
        "both renewed": [ours, sameKey, partner, partnerSameKey],
        "renewed with a new key": [ours, renewed],
        "cross-signed": [ours, crossed, partner],
        "only signed by each other": [crossed, partnerCrossed]
      })) {
        await assert.rejects(() => this.restart({ identityField }, clientCa), needsAlias, name);
      }

      // The message gives the alias that keeps the accounts
      const keeps = /"authorities": \{ "": \[.*\] \} keeps the existing accounts: another alias changes/;
      await assert.rejects(() => this.restart({ identityField }, [ours, renewed]), keeps);
      await this.restart({ identityField, authorities: { "": [files.ours, files.renewed] } }, [ours, renewed]);
      assert.deepStrictEqual([uid(get(ours)), uid(get(renewed))], ["alice", "alice"]);

      // The file of one certificate names the CA
      const authorities = { "": files.ours, partner: files.partner };
      await this.restart({ identityField, authorities }, [ours, sameKey, crossed, partner]);
      for (const issuer of [ours, sameKey, crossed]) {
        assert.strictEqual(uid(get(issuer)), "alice");
        assert.strictEqual(uid(get(issuer, [crossed])), "alice", "whatever the client sends");
      }
      assert.strictEqual(uid(get(partnerSameKey)), "partner%2Falice");
      const twice = { "": files.ours, other: file };
      await assert.rejects(() => this.restart({ authorities: twice }, [ours]), /has two aliases, "" and "other"/);

      // The name of a renewed CA is the one of a single CA, and not of an intermediate of another one
      const fingerprint = new X509Certificate(sameKey.pem).fingerprint256;
      for (const issuers of [allowedIssuers, [fingerprint]]) {
        await this.restart({ identityField: "fingerprint256", allowedIssuers: issuers }, [ours, sameKey, partner]);
        const accepted = [get(ours), get(partner), get(impostor, [impostor])].map(c => this.provider.isAccepted(c));
        assert.deepStrictEqual(accepted, [true, false, false]);
      }
    } finally {
      await this.restart({ identityField: "fingerprint256" });
    }
  }

  @test
  async allowedIssuersAreAuthorities() {
    const { ours, partner, renewed, impostor, files, get } = this.pki;
    const both = [ours, partner];
    const accepted = () =>
      [get(ours), get(partner), get(impostor, [impostor])].map(certificate => this.provider.isAccepted(certificate));
    const fingerprint = new X509Certificate(ours.pem).fingerprint256;
    const authorities = { ours: [files.ours, files.renewed], partner: files.partner };
    try {
      for (const [params, servers, expected] of <[any, GeneratedCertificate[], boolean[]][]>[
        // The name of an intermediate of another CA is not enough
        [{ allowedIssuers: ["Client CA"] }, both, [true, false, false]],
        [{ allowedIssuers: ["CN=Client CA"] }, both, [true, false, false]],
        [{ allowedIssuers: [fingerprint] }, both, [true, false, false]],
        [{ allowedIssuers: [fingerprint.replace(/:/g, "").toLowerCase()] }, [ours], [true, false, false]],
        [{ allowedIssuers: [new X509Certificate(impostor.pem).fingerprint256] }, both, [false, false, true]],
        [{ allowedIssuers: ["Client CA"], authorities }, both, [true, false, false]],
        [{ allowedIssuers: ["ours"], authorities }, both, [true, false, false]],
        [{ allowedIssuers: ["partner"], authorities }, both, [false, true, true]]
      ]) {
        await this.restart(params, servers);
        assert.deepStrictEqual(accepted(), expected, JSON.stringify(params));
      }
      const unknown = /"Unknown" of allowedIssuers is not a CA/;
      await assert.rejects(() => this.restart({ allowedIssuers: ["Unknown"] }, both), unknown);
      const ambiguous = /"Client CA" of allowedIssuers is the name of several CAs/;
      await assert.rejects(() => this.restart({ allowedIssuers: ["Client CA"] }, [ours, renewed]), ambiguous);
    } finally {
      await this.restart({});
    }
  }

  @test
  async authoritiesOfAProxy() {
    const { ours, partner, files, get } = this.pki;
    const log = vi.spyOn(this.provider, "log").mockImplementation(() => {});
    const warned = () => log.mock.calls.filter(([level]) => level === "WARN").length;
    const server = { clientCertHeader: "x-client-cert" };
    try {
      await this.restart({ identityField: "fingerprint256" }, [], server);
      assert.strictEqual(warned(), 0);
      await this.restart({ identityField: "subject.CN" }, [], server);
      assert.strictEqual(warned(), 1);
      await this.restart({ identityField: "fingerprint256", allowedIssuers: ["Client CA"] }, [], server);
      assert.strictEqual(warned(), 2);
      const authorities = { ours: files.ours };
      await this.restart({ identityField: "subject.CN", authorities }, [], server);
      assert.strictEqual(warned(), 2);
      assert.strictEqual(this.provider.getIdentity(get(ours))?.providerUid, "ours%2Falice");
      assert.strictEqual(this.provider.getIdentity(get(partner)), undefined);
      // The origins are kept up to a limit
      const origins: Map<string, any> = (this.provider as any).origins;
      for (let i = 0; i < 10_000; i++) origins.set(`k${i}`, {});
      this.provider.getIdentity(get(ours));
      assert.strictEqual(origins.size, 1);
      // A server whose clientCa cannot be read does not start itself
      log.mockClear();
      const services: any = useCore().getServices();
      services.Broken = {
        getName: () => "Broken",
        getParameters: () => ({}),
        getClientAuthorities: () => {
          throw new Error("ENOENT");
        }
      };
      await this.restart({ identityField: "fingerprint256" }).finally(() => delete services.Broken);
      assert.strictEqual(warned(), 1);
    } finally {
      log.mockRestore();
      await this.restart({ identityField: "fingerprint256" });
    }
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

  @test
  aChangeOfTheAuthoritiesApplies() {
    const provider: any = this.provider;
    const params = provider.getParameters();
    const { authorities, roles, allowedSubjects } = params;
    const change = (values: any) =>
      params.update(values, Object.fromEntries(Object.keys(values).map(name => [name, true])));
    const known = () => provider.cache.set("known", { value: { userId: "u" } }).get("known");
    try {
      known();
      change({ authorities: { ours: this.pki.files.ours } });
      assert.strictEqual(provider.cache.get("known"), undefined);
      assert.strictEqual(provider.authorities.filter((authority: any) => authority.alias === "ours").length, 1);
      assert.throws(() => change({ authorities: { ours: "/does/not/exist.pem" } }), /cannot read the CA/);
      change({ authorities });
      // What a certificate gives is not kept from the former parameters
      known();
      change({ roles: { "O=Webda": ["admin"] } });
      assert.strictEqual(provider.cache.get("known"), undefined);
      known();
      assert.throws(() => change({ allowedSubjects: ["("] }), /is not a regular expression/);
    } finally {
      change({ authorities, roles, allowedSubjects });
    }
  }

  // The last one: the application it starts takes the models of the suite with its own stores
  @test
  async aNameOfSeveralAuthoritiesStopsTheApplication() {
    const { files } = this.pki;
    const start = async (
      authorities?: any,
      clientCa: string[] = [files.ours, files.partner],
      run: () => void | Promise<void> = () => {}
    ) => {
      const configuration = this.getTestConfiguration.bind(this);
      this.getTestConfiguration = () => {
        const config: any = configuration();
        Object.assign(config.services.CertificateProvider, { identityField: "san.email", authorities });
        config.services.HttpServer = { type: "Webda/HttpServer", ...(clientCa.length ? { clientCa } : {}) };
        return config;
      };
      try {
        await runWithInstanceStorage({}, async () => {
          const core = await this.buildWebda();
          try {
            await core.init();
            await run();
          } finally {
            await core.stop();
          }
        });
      } finally {
        this.getTestConfiguration = configuration;
      }
    };
    await assert.rejects(() => start(), WebdaError.FatalInitError);
    await start({ ours: files.ours, partner: files.partner });
    // A proxy that is trusted after the start is reported, once
    const messages: string[][] = [];
    await start(undefined, [], async () => {
      for (const clientCertHeader of ["x-client-cert", "x-other-cert"]) {
        messages.push(await changeParameters({ HttpServer: { clientCertHeader } }));
      }
    });
    assert.match(messages[0].join(), /^WARN .*The CAs trusted by the proxy are not known/);
    assert.deepStrictEqual(
      messages[1].filter(message => !message.startsWith("WARN HttpServer may only use")),
      []
    );
    // The other application removed its own
    registerCertificateResolver(this.provider);
  }
}
