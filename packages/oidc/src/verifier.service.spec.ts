import {
  callOperation,
  getSessionCredential,
  registerOperation,
  Session,
  useCrypto,
  useInstanceStorage,
  useService,
  WebContext
} from "@webda/core";
import { suite, test } from "@webda/test";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import * as assert from "assert";
import * as jose from "jose";
import { AUDIENCE, FakeIdP, ISSUER, OIDCTest } from "../test/fixture.js";
import { OIDCConfigurationError, OIDCTokenInvalid } from "./errors.js";
import { OIDCVerifier } from "./verifier.service.js";

@suite
class OIDCVerifierTest extends OIDCTest {
  idp: FakeIdP;
  fetch: any;
  verifier: OIDCVerifier;

  async beforeEach() {
    await super.beforeEach();
    this.idp = await new FakeIdP().addKey("k1");
    this.fetch = this.stub(globalThis, "fetch").callsFake(this.idp.fetch);
    this.verifier = await this.addVerifier({
      trustedIssuers: [{ issuer: ISSUER, namespace: "idp", claims: { sub: "app:*" } }]
    });
  }

  async afterEach() {
    await this.verifier?.stop();
    await super.afterEach();
  }

  /**
   * Load the session of a request with a Bearer token
   * @param token - the token
   * @returns the session
   */
  async load(token: string) {
    const ctx = await this.newContext<WebContext>();
    ctx.getHttpContext().headers["authorization"] = `Bearer ${token}`;
    return useService("SessionManager").load(ctx);
  }

  @test
  async validToken() {
    const identity = await this.verifier.verify(await this.idp.sign({ team: "core" }));
    assert.strictEqual(identity.issuer, ISSUER);
    assert.strictEqual(identity.subject, "app:orders");
    // The principal is the subject inside the namespace of its issuer
    assert.strictEqual(identity.principal, "idp/app:orders");
    assert.strictEqual(identity.claims.team, "core");
    assert.ok(identity.expiresAt > Date.now());
    // Discovery, then JWKS
    assert.deepStrictEqual(this.idp.calls, [`${ISSUER}/.well-known/openid-configuration`, `${ISSUER}/jwks`]);
    // Cached
    await this.verifier.verify(await this.idp.sign());
    assert.strictEqual(this.idp.calls.length, 2);
  }

  @test
  async bearerGivesApplicationSession() {
    const session = await this.load(await this.idp.sign());
    assert.ok(session.isApplication());
    assert.ok(session.stateless);
    assert.strictEqual(session.userId, undefined);
    assert.deepStrictEqual(session.amr, ["oidc"]);
    assert.strictEqual(session.provider, ISSUER);
    assert.strictEqual(session.application.principal, "idp/app:orders");
    // Access tokens of the TokenService behave as before
    const user = new (session.constructor as any)();
    user.login("u1", "a@b.c:email");
    const access = (await useService("TokenService").issue(user)).accessToken;
    const loaded = await this.load(access);
    assert.strictEqual(loaded.userId, "u1");
    assert.ok(!loaded.isApplication());
  }

  /**
   * Sign a user access token like an OAuthServer of the issuer
   * @param claims - claims overriding the defaults
   * @param header - header overriding the defaults
   * @returns the JWT
   */
  userToken(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
    return this.idp.sign(
      {
        sub: "u1",
        ident: "u1@example.com:email",
        provider: "email",
        amr: ["pwd"],
        fam: "family",
        mfa: "verified",
        mfaAt: 1000,
        authAt: 2000,
        roles: ["editor"],
        scope: "Task.* offline_access",
        client_id: "my",
        ...claims
      },
      { typ: "at+jwt", ...header }
    );
  }

  @test
  async userSessionFromAccessToken() {
    await this.verifier.stop();
    this.verifier = await this.addVerifier({ trustedIssuers: [{ issuer: ISSUER, session: "user" }] });
    const session = await this.load(await this.userToken());
    assert.ok(session.isLogged());
    assert.ok(!session.isApplication());
    assert.ok(session.stateless);
    assert.strictEqual(session.userId, "u1");
    assert.strictEqual(session.identUsed, "u1@example.com:email");
    assert.strictEqual(session.provider, "email");
    assert.deepStrictEqual(session.amr, ["pwd"]);
    assert.strictEqual(session.mfa, "verified");
    assert.strictEqual(session.mfaAt, 1000);
    assert.strictEqual(session.authAt, 2000);
    assert.deepStrictEqual(session.roles, ["editor"]);
    assert.deepStrictEqual(session.scopes, ["Task.*", "offline_access"]);
    assert.strictEqual(session.clientId, "my");
    // The family belongs to the issuer: never revoked here
    assert.strictEqual(session.refreshFamily, undefined);
    // Issuers may omit optional OAuth claims; an authenticated user must not inherit prior scopes/client id.
    const minimal = await this.load(await this.userToken({ scope: undefined, client_id: undefined }));
    assert.strictEqual(minimal.userId, "u1");
    assert.strictEqual(minimal.scopes, undefined);
    assert.strictEqual(minimal.clientId, undefined);
    // An OAuth client token without scope defaults to empty scopes (least privilege), and invalid mfa claims normalize to "none"
    const clientNoScope = await this.load(
      await this.userToken({ scope: undefined, client_id: "my", mfa: "bogus" as any, mfaAt: "bad" as any })
    );
    assert.deepStrictEqual(clientNoScope.scopes, []);
    assert.strictEqual(clientNoScope.mfa, "none");
    assert.strictEqual(clientNoScope.mfaAt, undefined);
  }

  @test
  async acceptsTokenServiceAccessTokens() {
    // The tokens an OAuthServer of the issuer mints: TokenService, RS256, published JWKS
    const crypto = useCrypto();
    const jwt = crypto.getParameters().jwt;
    crypto.getParameters().jwt = { ...jwt, algorithm: "RS256" };
    this.fetch.callsFake(async (input: any) =>
      String(input) === `${ISSUER}/jwks` ? Response.json(crypto.getJWKS()) : this.idp.fetch(input)
    );
    const verifier = await this.addVerifier({ trustedIssuers: [{ issuer: ISSUER, session: "user" }] });
    try {
      const user = new Session();
      user.login("u1", "u1@example.com:email", { provider: "email", amr: ["pwd"] });
      const tokens = useService("TokenService");
      const issued = await tokens.issue(user, undefined, {
        clientId: "my",
        scope: ["Task.*"],
        resource: AUDIENCE,
        issuer: ISSUER
      });
      const session = await verifier.resolveBearer(issued.accessToken, undefined);
      assert.strictEqual(session?.userId, "u1");
      // An open connection ends with the token, not because the issuer cannot be reached
      const credential = getSessionCredential(session);
      assert.strictEqual(credential.userId, "u1");
      assert.strictEqual(credential.expiresAt, jose.decodeJwt(issued.accessToken).exp * 1000);
      this.fetch.rejects(new Error("issuer is down"));
      assert.ok(await credential.isActive());
      assert.deepStrictEqual(session.scopes, ["Task.*"]);
      assert.strictEqual(session.clientId, "my");
      // Bound to another resource, or to none
      const other = await tokens.issue(user, undefined, { resource: "https://other.example.com", issuer: ISSUER });
      assert.strictEqual(await verifier.verify(other.accessToken), undefined);
      assert.strictEqual(await verifier.verify((await tokens.issue(user)).accessToken), undefined);
    } finally {
      crypto.getParameters().jwt = jwt;
      await verifier.stop();
    }
  }

  @test
  async userTokenScopeIsEnforced() {
    await this.verifier.stop();
    this.verifier = await this.addVerifier({ trustedIssuers: [{ issuer: ISSUER, session: "user" }] });
    const ids = ["Task.Get", "Admin.Purge"];
    for (const id of ids) registerOperation(id, { service: "OIDCVerifier", method: "verify" } as any);
    try {
      const ctx = await this.newContext<WebContext>();
      ctx.getHttpContext().headers["authorization"] = `Bearer ${await this.userToken({ scope: "Task.*" })}`;
      ctx.setSession(await useService("SessionManager").load(ctx));
      await assert.rejects(() => callOperation(ctx, "Admin.Purge"), /scope/);
    } finally {
      for (const id of ids) delete useInstanceStorage().operations?.[id];
    }
  }

  @test
  async userAndApplicationTokensNeverMix() {
    const user = await this.addVerifier({ trustedIssuers: [{ issuer: ISSUER, session: "user" }] });
    try {
      // A workload token is not a user token
      assert.strictEqual(await user.verify(await this.idp.sign()), undefined, "workload token");
      // Nor an access token missing its type or its user claims
      assert.strictEqual(await user.verify(await this.userToken({}, { typ: "JWT" })), undefined, "typ");
      for (const claim of ["sub", "ident", "fam"]) {
        assert.strictEqual(await user.verify(await this.userToken({ [claim]: undefined })), undefined, claim);
      }
      assert.strictEqual(await user.verify(await this.userToken({ webda_app: "orders" })), undefined, "webda_app");
      assert.strictEqual(
        await user.verify(await this.userToken({ aud: "https://other.example.com" })),
        undefined,
        "audience"
      );
      assert.strictEqual((await user.verify(await this.userToken()))?.session, "user");
      // An application issuer never accepts a user access token
      assert.strictEqual(await this.verifier.verify(await this.userToken({ sub: "app:orders" })), undefined);
      assert.strictEqual(
        await this.verifier.verify(await this.userToken({ sub: "app:orders" }, { typ: "JWT" })),
        undefined,
        "whatever its type"
      );
      // An access token of another issuer (client credentials) is still a workload token
      assert.ok(await this.verifier.verify(await this.idp.sign({}, { typ: "application/at+jwt" })));
      assert.ok(await user.verify(await this.userToken({}, { typ: "application/at+jwt" })), "media type form");
      assert.strictEqual((await this.verifier.verify(await this.idp.sign()))?.session, "application");
      // Invalid mode
      await assert.rejects(
        () => this.addVerifier({ trustedIssuers: [{ issuer: ISSUER, session: "admin" as any }] }),
        OIDCConfigurationError
      );
    } finally {
      await user.stop();
    }
  }

  @test
  async discoveryFallsBackToAuthorizationServerMetadata() {
    this.idp.oauthMetadataOnly = true;
    assert.ok(await this.verifier.verify(await this.idp.sign()));
    assert.deepStrictEqual(this.idp.calls, [
      `${ISSUER}/.well-known/openid-configuration`,
      `${ISSUER}/.well-known/oauth-authorization-server`,
      `${ISSUER}/jwks`
    ]);
  }

  @test
  async unknownIssuerNeverFetched() {
    const evil = await new FakeIdP("https://evil.example.com").addKey("k1");
    assert.strictEqual(await this.verifier.verify(await evil.sign()), undefined);
    assert.ok(!(await this.load(await evil.sign())).isApplication());
    // Not a JWT either
    assert.strictEqual(await this.verifier.verify("not-a-jwt"), undefined);
    assert.strictEqual(this.fetch.callCount, 0);
  }

  @test
  async algorithmConfusion() {
    // Warm the key set so the kid exists
    assert.ok(await this.verifier.verify(await this.idp.sign()));
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: ISSUER, aud: AUDIENCE, sub: "app:orders", iat: now, exp: now + 60 };
    // alg: none
    const none = new jose.UnsecuredJWT(claims).encode();
    const [, payload] = none.split(".");
    const noneWithKid = `${Buffer.from(JSON.stringify({ alg: "none", kid: "k1" })).toString("base64url")}.${payload}.`;
    assert.strictEqual(await this.verifier.verify(none), undefined);
    assert.strictEqual(await this.verifier.verify(noneWithKid), undefined);
    // HS256 signed with the public key material, with a matching kid
    const secret = new TextEncoder().encode(JSON.stringify(this.idp.keys.get("k1").jwk));
    const hs = await new jose.SignJWT(claims).setProtectedHeader({ alg: "HS256", kid: "k1" }).sign(secret);
    assert.strictEqual(await this.verifier.verify(hs), undefined);
    assert.ok(!(await this.load(hs)).isApplication());
    // Symmetric algorithms cannot be configured
    for (const algorithms of [["HS256"], ["none"], ["RS256", "hs512"], []]) {
      await assert.rejects(
        () => this.addVerifier({ trustedIssuers: [{ issuer: ISSUER, namespace: "idp", claims: {}, algorithms }] }),
        OIDCConfigurationError,
        JSON.stringify(algorithms)
      );
    }
  }

  @test
  async algorithmAllowList() {
    await this.idp.addKey("ps", "PS256");
    assert.strictEqual(await this.verifier.verify(await this.idp.sign({}, { kid: "ps" })), undefined);
    const verifier = await this.addVerifier({
      trustedIssuers: [{ issuer: ISSUER, namespace: "idp", claims: {}, algorithms: ["PS256"] }]
    });
    assert.ok(await verifier.verify(await this.idp.sign({}, { kid: "ps" })));
    assert.strictEqual(await verifier.verify(await this.idp.sign({}, { kid: "k1" })), undefined);
    await verifier.stop();
  }

  @test
  async discoveryIssuerMismatch() {
    this.idp.discovery = { issuer: "https://other.example.com", jwks_uri: `${ISSUER}/jwks` };
    assert.strictEqual(await this.verifier.verify(await this.idp.sign()), undefined);
    assert.strictEqual(this.idp.jwksCalls(), 0);
    (this.verifier as any).issuers.get(ISSUER).retryAt = 0;
    this.idp.calls = [];
    this.idp.discovery = { issuer: ISSUER, jwks_uri: "http://issuer.example.com/jwks" };
    assert.strictEqual(await this.verifier.verify(await this.idp.sign()), undefined, "jwks_uri must be https");
    assert.deepStrictEqual(this.idp.calls, [`${ISSUER}/.well-known/openid-configuration`]);
  }

  @test
  async discoveryFailureKeepsPreviousKeys() {
    assert.ok(await this.verifier.verify(await this.idp.sign()));
    const state = (this.verifier as any).issuers.get(ISSUER);
    state.discoveredAt = 0;
    this.idp.discovery = { issuer: "https://other.example.com" };
    assert.ok(await this.verifier.verify(await this.idp.sign()));
    // Retried later, not on every request
    const calls = this.idp.calls.length;
    assert.ok(await this.verifier.verify(await this.idp.sign()));
    assert.strictEqual(this.idp.calls.length, calls);
  }

  @test
  async claimValidation() {
    const now = Math.floor(Date.now() / 1000);
    const refused = {
      "wrong audience": { aud: "https://other.example.com" },
      expired: { iat: now - 400, nbf: now - 400, exp: now - 100 },
      "nbf in the future": { nbf: now + 120 },
      "lifetime above maxTokenAge": { exp: now + 7200 },
      "no iat": { iat: undefined },
      "no exp": { exp: undefined },
      "claim rule": { sub: "user:123" }
    };
    for (const [name, claims] of Object.entries(refused)) {
      const token = await this.idp.sign(claims);
      assert.strictEqual(await this.verifier.verify(token), undefined, name);
      assert.ok(!(await this.load(token)).isApplication(), name);
    }
    // Within the clock tolerance
    assert.ok(await this.verifier.verify(await this.idp.sign({ nbf: now + 10 })));
  }

  @test
  async unknownKidRefetchIsRateLimited() {
    const unknown = await new FakeIdP().addKey("k2");
    for (let i = 0; i < 5; i++) {
      assert.strictEqual(await this.verifier.verify(await unknown.sign()), undefined);
    }
    // One JWKS fetch: the unknown kid does not refetch within the cooldown
    assert.strictEqual(this.idp.jwksCalls(), 1);
    // After the cooldown, a rotated key is fetched once
    await this.idp.addKey("k3");
    const token = await this.idp.sign({}, { kid: "k3" });
    // jose cooldown reads Date.now, the claims checks use new Date()
    this.stub(Date, "now").returns(Date.now() + 31_000);
    assert.ok(await this.verifier.verify(token));
    assert.strictEqual(this.idp.jwksCalls(), 2);
  }

  @test
  async githubActionsRules() {
    const gha = await new FakeIdP("https://token.actions.githubusercontent.com").addKey("gh");
    this.fetch.callsFake(gha.fetch);
    const verifier = await this.addVerifier({
      trustedIssuers: [
        {
          issuer: "https://token.actions.githubusercontent.com",
          namespace: "gha",
          claims: { repository: "loopingz/*", ref: ["refs/heads/main", "refs/tags/*"] },
          principal: "${repository}",
          groups: ["ci"]
        }
      ]
    });
    const claims = { sub: "repo:loopingz/orders:ref:refs/heads/main", repository: "loopingz/orders" };
    const identity = await verifier.verify(await gha.sign({ ...claims, ref: "refs/heads/main" }));
    assert.strictEqual(identity.principal, "gha/loopingz/orders");
    assert.deepStrictEqual(identity.groups, ["ci"]);
    assert.ok(await verifier.verify(await gha.sign({ ...claims, ref: "refs/tags/v1" })));
    assert.strictEqual(await verifier.verify(await gha.sign({ ...claims, ref: "refs/heads/dev" })), undefined);
    assert.strictEqual(await verifier.verify(await gha.sign({ ...claims, ref: undefined })), undefined);
    assert.strictEqual(
      await verifier.verify(await gha.sign({ ...claims, repository: "evil/orders", ref: "refs/heads/main" })),
      undefined
    );
    await verifier.stop();
  }

  @test
  async principalTemplate() {
    const verifier = await this.addVerifier({
      trustedIssuers: [{ issuer: ISSUER, namespace: "k8s", claims: {}, principal: "${kubernetes.io}:${sub}" }]
    });
    const identity = await verifier.verify(
      await this.idp.sign({ sub: "system:serviceaccount:prod:orders", "kubernetes.io": "a b$c" })
    );
    // Encoded, not replaced: another value cannot give the same principal
    assert.strictEqual(identity.principal, "k8s/a%20b%24c:system:serviceaccount:prod:orders");
    // Missing claim
    assert.strictEqual(await verifier.verify(await this.idp.sign({ "kubernetes.io": undefined })), undefined);
    await verifier.stop();
  }

  @test
  async jwksUriOverride() {
    const verifier = await this.addVerifier({
      trustedIssuers: [
        {
          issuer: ISSUER,
          namespace: "idp",
          claims: {},
          jwksUri: `${ISSUER}/jwks`,
          audiences: ["urn:billing"],
          maxTokenAge: 60
        }
      ]
    });
    assert.ok(
      await verifier.verify(await this.idp.sign({ aud: "urn:billing", exp: Math.floor(Date.now() / 1000) + 60 }))
    );
    assert.strictEqual(await verifier.verify(await this.idp.sign({ aud: "urn:billing" })), undefined, "maxTokenAge");
    assert.strictEqual(await verifier.verify(await this.idp.sign()), undefined, "default audience replaced");
    assert.deepStrictEqual(this.idp.calls, [`${ISSUER}/jwks`]);
    await verifier.stop();
  }

  @test
  async configuration() {
    const invalid = [
      [{ issuer: "" }],
      [{ issuer: "http://issuer.example.com" }],
      [{ issuer: "not a url" }],
      [
        { issuer: ISSUER, namespace: "a", claims: {} },
        { issuer: ISSUER, namespace: "b", claims: {} }
      ],
      [{ issuer: ISSUER, namespace: "idp", claims: {}, jwksUri: "http://issuer.example.com/jwks" }],
      [{ issuer: "http://localhost:8080", namespace: "local", claims: {}, jwksUri: "http://evil.example.com/jwks" }],
      // An application issuer names its namespace, with no separator in it, and shares it with no other issuer
      [{ issuer: ISSUER }],
      [{ issuer: ISSUER, namespace: "", claims: {} }],
      [{ issuer: ISSUER, namespace: "a/b", claims: {} }],
      [{ issuer: ISSUER, namespace: 1 as any }],
      [{ issuer: ISSUER, session: "user", namespace: "a:b" }],
      [
        { issuer: ISSUER, namespace: "idp", claims: {} },
        { issuer: "https://other.example.com", namespace: "idp", claims: {} }
      ],
      // Who is accepted at an application issuer is written
      [{ issuer: ISSUER, namespace: "idp" }],
      [{ issuer: ISSUER, namespace: "idp", claims: null }],
      [{ issuer: ISSUER, namespace: "idp", claims: "app:*" }],
      [{ issuer: ISSUER, namespace: "idp", claims: ["app:*"] }],
      [{ issuer: ISSUER, session: "user", claims: "app:*" }],
      // The same subject of two user issuers is the same local user: each of them must say so
      [
        { issuer: ISSUER, session: "user" },
        { issuer: "https://other.example.com", session: "user" }
      ],
      [
        { issuer: ISSUER, session: "user", userSpace: "company" },
        { issuer: "https://other.example.com", session: "user" }
      ],
      [
        { issuer: ISSUER, session: "user", userSpace: "company" },
        { issuer: "https://other.example.com", session: "user", userSpace: "partner" }
      ]
    ] as any[];
    for (const trustedIssuers of invalid) {
      await assert.rejects(() => this.addVerifier({ trustedIssuers }), OIDCConfigurationError);
    }
    await assert.rejects(
      () =>
        this.addVerifier({ audience: undefined, trustedIssuers: [{ issuer: ISSUER, namespace: "idp", claims: {} }] }),
      OIDCConfigurationError
    );
    // A non-URL issuer is fine with an explicit jwksUri, http on loopback too
    const verifier = await this.addVerifier({
      trustedIssuers: [
        {
          issuer: "kubernetes/serviceaccount",
          namespace: "k8s",
          claims: {},
          jwksUri: "https://k8s.example.com/openid/v1/jwks"
        },
        { issuer: "http://localhost:8080", namespace: "local", claims: {} },
        {
          issuer: "http://127.0.0.1:8080",
          namespace: "local-jwks",
          claims: {},
          jwksUri: "http://127.0.0.1:8080/jwks"
        },
        // The users of an issuer are not applications: no namespace is needed
        { issuer: "https://login.example.com", session: "user", userSpace: "company" },
        { issuer: "https://sso.example.com", session: "user", userSpace: "company" }
      ]
    });
    assert.deepStrictEqual(verifier.getApplicationNamespaces(), ["k8s", "local", "local-jwks"]);
    await verifier.stop();
  }

  @test
  async illFormedNamesAreRefused() {
    const { config } = (this.verifier as any).issuers.get(ISSUER);
    for (const sub of ["\ud800", "a\udc01"]) {
      assert.throws(() => (this.verifier as any).buildPrincipal(config, { sub }), /well-formed/);
    }
  }

  @test
  async verifyOrFail() {
    assert.ok(await this.verifier.verifyOrFail(await this.idp.sign()));
    await assert.rejects(() => this.verifier.verifyOrFail("nope"), OIDCTokenInvalid);
    await assert.rejects(
      () => this.verifier.verifyOrFail("nope"),
      (err: OIDCTokenInvalid) => err.getResponseCode() === 401
    );
  }

  @test
  async tokensNeverLogged() {
    const logger = new MemoryLogger(useWorkerOutput(), "TRACE");
    const evil = await new FakeIdP("https://evil.example.com").addKey("k1");
    const tokens = [
      await this.idp.sign(),
      await this.idp.sign({ aud: "https://other.example.com" }),
      await this.idp.sign({ sub: "user:1" }),
      await evil.sign(),
      "not-a-jwt-secret-value"
    ];
    try {
      for (const token of tokens) {
        await this.verifier.verify(token);
        await this.load(token);
      }
      const logs = JSON.stringify(logger.getLogs());
      assert.ok(logs.includes("refused an OIDC token"), "refusals are logged");
      for (const token of tokens) {
        assert.ok(!logs.includes(token), "token found in the logs");
        // Not even the signature
        const signature = token.split(".")[2];
        if (signature) {
          assert.ok(!logs.includes(signature), "signature found in the logs");
        }
      }
    } finally {
      logger.close();
    }
  }

  @test
  async stoppedOrReplacedVerifierDoesNotResolve() {
    const token = await this.idp.sign();
    await this.verifier.stop();
    assert.ok(!(await this.load(token)).isApplication());
    // Replaced by another instance: the previous one stays out
    const replacement = await this.addVerifier({ trustedIssuers: [{ issuer: ISSUER, namespace: "idp", claims: {} }] });
    const previous = await this.addVerifier({ trustedIssuers: [{ issuer: ISSUER, namespace: "idp", claims: {} }] });
    this.registerService(replacement, "OIDCVerifier");
    assert.strictEqual(await previous.resolveBearer(token, undefined), undefined);
    assert.ok(await replacement.resolveBearer(token, undefined));
    await replacement.stop();
    const getNameStub = this.stub(previous, "getName");
    getNameStub.onFirstCall().throws(new Error("no context"));
    getNameStub.returns(" previous");
    assert.strictEqual(await previous.resolveBearer(token, undefined), undefined);
  }

  @test
  async edgeCasesForGlobSecureUrlPrincipalAndDiscoveryFallback() {
    const { matchGlob } = await import("./glob.js");
    assert.strictEqual(matchGlob(123, "*"), false);
    assert.strictEqual(matchGlob("a", "a".repeat(2000)), false);

    await assert.rejects(
      () =>
        this.addVerifier({ trustedIssuers: [{ issuer: ISSUER, namespace: "idp", claims: {}, jwksUri: 123 as any }] }),
      OIDCConfigurationError
    );
    await assert.rejects(
      () =>
        this.addVerifier({ trustedIssuers: [{ issuer: ISSUER, namespace: "idp", claims: {}, jwksUri: "not a url" }] }),
      OIDCConfigurationError
    );

    // Placeholder claim missing or non-primitive in principal template
    const verifierWithTemplate = await this.addVerifier({
      trustedIssuers: [{ issuer: ISSUER, namespace: "idp", claims: {}, principal: "repo:${missing}:${obj}" }]
    });
    try {
      const tokenWithObj = await this.idp.sign({ obj: { nested: 1 } } as any);
      await assert.rejects(() => verifierWithTemplate.verifyOrFail(tokenWithObj), OIDCTokenInvalid);
    } finally {
      await verifierWithTemplate.stop();
    }

    // Empty name
    const emptyPrincipalVerifier = await this.addVerifier({
      trustedIssuers: [{ issuer: ISSUER, namespace: "idp", claims: {}, principal: "${emptyClaim}" }]
    });
    try {
      const tokenWithEmpty = await this.idp.sign({ emptyClaim: "" } as any);
      await assert.rejects(() => emptyPrincipalVerifier.verifyOrFail(tokenWithEmpty), OIDCTokenInvalid);
    } finally {
      await emptyPrincipalVerifier.stop();
    }

    // Discovery returning HTTP 500
    const errorVerifier = await this.addVerifier({
      trustedIssuers: [{ issuer: ISSUER, namespace: "idp", claims: {} }]
    });
    try {
      this.fetch.callsFake(async () => new Response("server error", { status: 500 }));
      const validToken = await this.idp.sign();
      await assert.rejects(() => errorVerifier.verifyOrFail(validToken), OIDCTokenInvalid);
    } finally {
      await errorVerifier.stop();
    }
  }

  @test
  async arrayClaimsAndTokensWithoutSubject() {
    const verifier = await this.addVerifier({
      trustedIssuers: [{ issuer: ISSUER, namespace: "ci", claims: { roles: "deploy-*" }, principal: "${repository}" }]
    });
    try {
      // One value of an array claim is enough, and a workload token is not required to carry a subject
      const identity = await verifier.verify(
        await this.idp.sign({ sub: undefined, repository: "orders", roles: ["reader", "deploy-prod"] })
      );
      assert.strictEqual(identity.principal, "ci/orders");
      assert.strictEqual(identity.subject, "");
      assert.strictEqual(
        await verifier.verify(
          await this.idp.sign({ repository: "orders", roles: ["reader", { name: "deploy-prod" }] })
        ),
        undefined
      );
    } finally {
      await verifier.stop();
    }
  }

  @test
  async nonErrorRejectionIsRefused() {
    // A transport rejecting with something that is not an Error
    this.fetch.callsFake(() => Promise.reject("socket hang up"));
    const refuse = this.stub(this.verifier as any, "refuse");
    assert.strictEqual(await this.verifier.verify(await this.idp.sign()), undefined);
    assert.deepStrictEqual(refuse.firstCall.args, [ISSUER, "refused", "socket hang up"]);
  }

  @test
  async principalsAreBoundToTheirIssuer() {
    const other = await new FakeIdP("https://ci.example.com").addKey("ci");
    this.fetch.callsFake((input: any) => (String(input).startsWith(other.issuer) ? other : this.idp).fetch(input));
    const verifier = await this.addVerifier({
      trustedIssuers: [
        { issuer: ISSUER, namespace: "orders", claims: { sub: "app:*" } },
        { issuer: other.issuer, namespace: "ci", claims: {} }
      ]
    });
    try {
      const principal = async (idp: FakeIdP, sub: string) =>
        (await verifier.verify(await idp.sign({ sub })))?.principal;
      const mine = await principal(this.idp, "app:orders");
      assert.strictEqual(mine, "orders/app:orders");
      // The same subject signed by another issuer is another application
      assert.strictEqual(await principal(other, "app:orders"), "ci/app:orders");
      // No subject of the other issuer reaches the first namespace
      for (const sub of ["orders", "orders/app:orders", "../orders/app:orders", "app:app:orders"]) {
        const got = await principal(other, sub);
        assert.ok(got.startsWith("ci/"), got);
        assert.notStrictEqual(got, mine);
      }
      // Distinct subjects of one issuer stay distinct
      const subjects = ["orders", "app:orders", "team a", "team_a", "team\na", "team%20a", "team%0Aa", "tèam", "t_am"];
      const principals = await Promise.all(subjects.map(sub => principal(other, sub)));
      assert.strictEqual(new Set(principals).size, subjects.length, principals.join(" "));
      assert.deepStrictEqual(principals.slice(2, 6), ["ci/team%20a", "ci/team_a", "ci/team%0Aa", "ci/team%2520a"]);
      assert.strictEqual(principals[7], "ci/t%C3%A8am");
    } finally {
      await verifier.stop();
    }
  }

  @test
  async failingIssuerIsNotContactedOnEveryToken() {
    this.fetch.callsFake(async (input: any) => {
      this.idp.calls.push(String(input));
      return new Response("unavailable", { status: 503 });
    });
    const state = (this.verifier as any).issuers.get(ISSUER);
    for (let i = 0; i < 10; i++) {
      assert.strictEqual(await this.verifier.verify(await this.idp.sign()), undefined);
    }
    assert.strictEqual(this.idp.calls.length, 1, "one discovery for ten tokens");
    let wait = state.retryAt - Date.now();
    assert.ok(wait > 0 && wait <= 5000, `first delay ${wait}`);
    // Once the delay is over the issuer is tried once more, and the delay doubles
    state.retryAt = 0;
    assert.strictEqual(await this.verifier.verify(await this.idp.sign()), undefined);
    assert.strictEqual(await this.verifier.verify(await this.idp.sign()), undefined);
    assert.strictEqual(this.idp.calls.length, 2);
    wait = state.retryAt - Date.now();
    assert.ok(wait > 5000 && wait <= 10000, `second delay ${wait}`);
    // The delay is capped
    state.failures = 40;
    state.retryAt = 0;
    assert.strictEqual(await this.verifier.verify(await this.idp.sign()), undefined);
    wait = state.retryAt - Date.now();
    assert.ok(wait > 10000 && wait <= 30000, `capped delay ${wait}`);
    // A good answer forgets the failures
    this.fetch.callsFake(this.idp.fetch);
    state.retryAt = 0;
    assert.ok(await this.verifier.verify(await this.idp.sign()));
    assert.strictEqual(state.failures, 0);
  }

  @test
  async failingKeySetIsNotContactedOnEveryToken() {
    const verifier = await this.addVerifier({
      trustedIssuers: [{ issuer: ISSUER, namespace: "idp", claims: {}, jwksUri: `${ISSUER}/jwks` }]
    });
    try {
      let status = 503;
      this.fetch.callsFake(async (input: any, init: any) => {
        this.idp.calls.push(String(input));
        assert.strictEqual(init.redirect, "error");
        return status === 200 ? this.idp.fetch(input) : new Response("unavailable", { status });
      });
      const state = (verifier as any).issuers.get(ISSUER);
      for (let i = 0; i < 10; i++) {
        assert.strictEqual(await verifier.verify(await this.idp.sign()), undefined);
      }
      assert.strictEqual(this.idp.jwksCalls(), 1, "one JWKS request for ten tokens");
      assert.strictEqual(state.failures, 1);
      status = 200;
      assert.strictEqual(await verifier.verify(await this.idp.sign()), undefined, "still waiting");
      state.retryAt = 0;
      assert.ok(await verifier.verify(await this.idp.sign()));
      assert.strictEqual(state.failures, 0);
    } finally {
      await verifier.stop();
    }
  }

  @test
  async oversizedDocumentsAreRefused() {
    const pad = "x".repeat(4096);
    const documents: Record<string, () => Response> = {
      "declared length": () =>
        new Response(JSON.stringify({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks`, pad }), {
          headers: { "content-length": "5000" }
        }),
      "undeclared length": () => Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks`, pad }),
      "no body": () => new Response(null, { status: 200 })
    };
    for (const [name, document] of Object.entries(documents)) {
      const verifier = await this.addVerifier({
        maxResponseSize: 2048,
        trustedIssuers: [{ issuer: ISSUER, namespace: "idp", claims: {} }]
      });
      this.idp.calls = [];
      this.fetch.callsFake(async (input: any) =>
        String(input).endsWith("/.well-known/openid-configuration") ? document() : this.idp.fetch(input)
      );
      assert.strictEqual(await verifier.verify(await this.idp.sign()), undefined, name);
      assert.strictEqual(this.idp.jwksCalls(), 0, name);
      await verifier.stop();
    }
    // The key set has the same limit
    const verifier = await this.addVerifier({
      maxResponseSize: 2048,
      trustedIssuers: [{ issuer: ISSUER, namespace: "idp", claims: {} }]
    });
    try {
      this.fetch.callsFake(async (input: any) =>
        String(input).endsWith("/jwks") ? Response.json({ keys: [], pad }) : this.idp.fetch(input)
      );
      assert.strictEqual(await verifier.verify(await this.idp.sign()), undefined);
      // Documents under the limit are read
      this.fetch.callsFake(this.idp.fetch);
      (verifier as any).issuers.get(ISSUER).retryAt = 0;
      assert.ok(await verifier.verify(await this.idp.sign()));
    } finally {
      await verifier.stop();
    }
  }

  @test
  async aChangeOfTheTrustedIssuersApplies() {
    const token = await this.idp.sign();
    await this.verifier.verify(token);
    const calls = this.idp.calls.length;
    const trusted = { issuer: ISSUER, namespace: "idp", claims: { sub: "app:*" } };
    const other = { issuer: "https://other.example.com", namespace: "other", claims: { sub: "app:*" } };
    const change = (trustedIssuers: any[]) =>
      this.verifier.getParameters().update({ trustedIssuers }, { trustedIssuers: true });
    change([trusted, other]);
    // The keys of an issuer that did not change are not asked again
    await this.verifier.verify(token);
    assert.strictEqual(this.idp.calls.length, calls);
    change([other]);
    assert.strictEqual(await this.verifier.verify(token), undefined);
    // A refused configuration does not trust an issuer again
    assert.throws(() => change([trusted, { issuer: "https://a.example.com" }]), OIDCConfigurationError);
    assert.strictEqual(await this.verifier.verify(token), undefined);
  }
}
