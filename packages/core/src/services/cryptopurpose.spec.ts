import { suite, test } from "@webda/test";
import * as assert from "assert";
import jwt from "jsonwebtoken";
import { createCipheriv, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { CryptoService, KEYS_SECRET_ENV, parseEncryptedValue, useCrypto } from "./cryptoservice.service.js";
import { CryptoServiceParameters } from "./icryptoservice.js";
import { WebdaApplicationTest } from "../test/application.js";
import { useRegistry } from "../models/registry.model.js";
import { EncryptedField } from "../models/encrypted.model.js";
import { Ident } from "../models/ident.model.js";
import { User } from "../models/user.model.js";
import { SecureCookie } from "../session/cookie.js";
import { HttpContext } from "../contexts/httpcontext.js";
import { useCore } from "../core/hooks.js";

const SECRET = { access_token: "plain-access-value" };
const b64u = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/**
 * A key as a previous version stored it
 * @returns the key set
 */
function legacyKeySet() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  return { publicKey, privateKey, symetric: randomBytes(32).toString("base64") };
}

/**
 * Encrypt as the previous versions did: AES-256-CTR inside a token signed with the symmetric key
 * @param data - the value
 * @param id - the key id
 * @param symetric - the symmetric key
 * @returns the encrypted value
 */
function legacyEncrypt(data: any, id: string, symetric: string): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-ctr", new Uint8Array(Buffer.from(symetric, "base64")), new Uint8Array(iv));
  const encrypted = Buffer.concat([
    new Uint8Array(iv),
    new Uint8Array(cipher.update(new Uint8Array(Buffer.from(JSON.stringify(data))))),
    new Uint8Array(cipher.final())
  ]).toString("base64");
  return jwt.sign(encrypted, symetric, { algorithm: "HS256", keyid: `S${id}` });
}

/**
 * Tests starting from one new key, the default parameters and empty stores
 */
class CryptoStateTest extends WebdaApplicationTest {
  self: any;
  logs: string[];
  secret: string | undefined;

  getTestConfiguration() {
    return {
      parameters: { ignoreBeans: true },
      services: { AuthStore: { type: "Webda/MemoryStore", models: ["Webda/Ident", "Webda/User"] } }
    };
  }

  async beforeEach() {
    await super.beforeEach();
    this.logs = [];
    this.secret = process.env[KEYS_SECRET_ENV];
    delete process.env[KEYS_SECRET_ENV];
    this.self = CryptoService.getEncrypter("self");
    // The application is shared by the tests of the suite
    const crypto: any = this.recorded(useCrypto());
    Object.assign(crypto.getParameters(), new CryptoServiceParameters().load({ type: "Webda/CryptoService" }));
    crypto.getParameters().keysEncrypter = undefined;
    crypto.getParameters().legacyTokens = undefined;
    await useRegistry().delete("keys");
    for (const model of [Ident, User]) {
      let repository: any = model.getRepository();
      while (!repository.storage && repository.repository) repository = repository.repository;
      repository.storage.clear();
    }
    Object.assign(crypto, { keys: undefined, current: undefined, age: undefined, storedCurrent: undefined });
    Object.assign(crypto, { reencrypted: undefined, warned: new Set(), unknownKeyReload: 0, jwks: {}, clearKeys: [] });
    crypto.derivedKeys.clear();
    crypto.unwrapped.clear();
    crypto.nextRefresh = Date.now() + 3600 * 1000;
    await crypto.createFirstKey();
  }

  async afterEach() {
    if (this.secret === undefined) delete process.env[KEYS_SECRET_ENV];
    else process.env[KEYS_SECRET_ENV] = this.secret;
    CryptoService.registerEncrypter("self", this.self);
    await super.afterEach();
  }

  /**
   * Record the logs of a service
   * @param service - the service
   * @returns the service
   */
  recorded<T extends CryptoService>(service: T): T {
    this.stub(service as any, "log").callsFake((level: string, ...args: any[]) => {
      this.logs.push(`${level} ${args.map(a => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`);
    });
    return service;
  }

  /**
   * Another instance of the application: a service sharing the registry
   * @param params - its parameters
   * @returns the service, not initialized
   */
  async newService(params: any = {}): Promise<CryptoService> {
    const service = this.recorded(
      new CryptoService("Crypto", new CryptoServiceParameters().load({ type: "Webda/CryptoService", ...params }))
    );
    await service.resolve();
    return service;
  }

  /**
   * Add a key as a previous version stored it, and make it the current one
   * @returns its id
   */
  async useLegacyKey(): Promise<string> {
    const crypto: any = useCrypto();
    const id = (parseInt(crypto.current, 36) + 1).toString(36);
    await useRegistry().setAttribute("keys", `key_${id}`, legacyKeySet());
    await useRegistry().setAttribute("keys", "current", id);
    await crypto.load();
    return id;
  }

  /**
   * Load a token as the session cookie
   * @param token - the cookie value
   * @param name - the cookie name
   * @returns the session read
   */
  async loadCookie(token: string, name: string = "webda"): Promise<any> {
    const http = new HttpContext("test.webda.io", "GET", "/", "https", 443, { cookie: `${name}=${token}` });
    return SecureCookie.load(name, {} as any, await this.newWebContext(http));
  }
}

@suite
class CryptoPurposeTest extends CryptoStateTest {
  @test
  async hmacNeverSignsAToken() {
    const crypto = useCrypto();
    const { id, keys } = await crypto.getCurrentKeys();
    for (const kind of ["H", "S"]) {
      const head = b64u(JSON.stringify({ alg: "HS256", typ: "JWT", kid: kind + id }));
      const body = b64u(JSON.stringify({ userId: "admin", identUsed: "x" }));
      const mac = await crypto.hmac(`${head}.${body}`);
      const forged = `${head}.${body}.${Buffer.from(mac.split(".")[1], "hex").toString("base64url")}`;
      await assert.rejects(() => crypto.jwtVerify(forged), /invalid signature|Unknown key/);
      assert.deepStrictEqual(await this.loadCookie(forged), {});
    }
    // The HMAC itself
    const mac = await crypto.hmac("data");
    assert.strictEqual(await crypto.hmacVerify("data", mac), true);
    assert.strictEqual(await crypto.hmacVerify("other", mac), false);
    assert.strictEqual(await crypto.hmacVerify("data", mac.slice(0, -2)), false);
    // The symmetric key itself is not the HMAC key of a key created by this version
    const raw = `${id}.${createHmac("sha256", keys.symetric).update("data").digest("hex")}`;
    assert.notStrictEqual(raw, mac);
    assert.strictEqual(await crypto.hmacVerify("data", raw), false);
  }

  @test
  async tokensOfOnePurposeAreRefusedForAnother() {
    const crypto = useCrypto();
    const binary = await crypto.jwtSign({ hash: "abc", method: "GET" }, { expiresIn: 60, purpose: "binary" });
    assert.strictEqual((await crypto.jwtVerify(binary, { purpose: "binary" })).hash, "abc");
    await assert.rejects(() => crypto.jwtVerify(binary), /invalid signature/);
    await assert.rejects(() => crypto.jwtVerify(binary, { purpose: "cookie:webda" }), /invalid signature/);
    assert.deepStrictEqual(await this.loadCookie(binary), {});
    // A token without purpose is not a session, nor a binary token
    const plain = await crypto.jwtSign({ userId: "u1", hash: "abc", method: "GET" });
    assert.deepStrictEqual(await this.loadCookie(plain), {});
    await assert.rejects(() => crypto.jwtVerify(plain, { purpose: "binary" }), /invalid signature/);
    // The cookie of a session, and only under its name
    const context = await this.newWebContext(new HttpContext("test.webda.io", "GET", "/", "https", 443, {}));
    await SecureCookie.save("webda", context, { userId: "u1" });
    const cookie = String(context.getResponseCookies().webda.value);
    assert.strictEqual((await this.loadCookie(cookie)).userId, "u1");
    assert.deepStrictEqual(await this.loadCookie(cookie, "other"), {});
    await assert.rejects(() => crypto.jwtVerify(cookie), /invalid signature/);
    await assert.rejects(() => crypto.jwtVerify(cookie, { purpose: "binary" }), /invalid signature/);
    // A token for an audience is refused where none is asked, and the reverse
    const audience = await crypto.jwtSign({ hash: "abc" }, { audience: "something" });
    assert.strictEqual((await crypto.jwtVerify(audience, { audience: "something" })).hash, "abc");
    await assert.rejects(() => crypto.jwtVerify(audience), /jwt audience not expected/);
    await assert.rejects(() => crypto.jwtVerify(plain, { audience: "something" }), /jwt audience invalid/);
  }

  @test
  async asymmetricTokensCarryTheirPurpose() {
    const crypto = useCrypto();
    const options = { algorithm: "RS256" as const };
    const token = await crypto.jwtSign({ sub: "u1" }, { ...options, purpose: "one" });
    assert.strictEqual(crypto.getJWTHeader(token).kid, `A${crypto.current}`);
    assert.strictEqual((await crypto.jwtVerify(token, { ...options, purpose: "one" })).pur, "one");
    await assert.rejects(() => crypto.jwtVerify(token, { ...options, purpose: "two" }), /jwt purpose invalid/);
    await assert.rejects(() => crypto.jwtVerify(token, options), /jwt purpose invalid/);
    const plain = await crypto.jwtSign({ sub: "u1" }, options);
    assert.strictEqual((await crypto.jwtVerify(plain, options)).sub, "u1");
    await assert.rejects(() => crypto.jwtVerify(plain, { ...options, purpose: "one" }), /jwt purpose invalid/);
    // The claim cannot be chosen by the data
    await assert.rejects(() => crypto.jwtSign({ sub: "u1", pur: "one" }, options), /'pur' claim is reserved/);
    await assert.rejects(
      () => crypto.jwtSign({ sub: "u1", pur: "two" }, { ...options, purpose: "one" }),
      /'pur' claim is reserved/
    );
    assert.ok(await crypto.jwtSign({ sub: "u1", pur: "one" }, { ...options, purpose: "one" }));
    await assert.rejects(() => crypto.jwtSign("text", { ...options, purpose: "one" }), /must be signed from claims/);
    await assert.rejects(
      () => crypto.jwtSign(Buffer.from("text"), { ...options, purpose: "one" }),
      /must be signed from claims/
    );
    assert.strictEqual(await crypto.jwtVerify(await crypto.jwtSign("text", options), options), "text");
    // A key given by the caller
    const external = await crypto.jwtSign({ sub: "u1" }, { secretOrPublicKey: "external-secret", purpose: "one" });
    assert.strictEqual(jwt.verify(external, "external-secret")["pur"], "one");
    assert.ok(await crypto.jwtVerify(external, { secretOrPublicKey: "external-secret", purpose: "one" }));
    await assert.rejects(
      () => crypto.jwtVerify(external, { secretOrPublicKey: "external-secret" }),
      /jwt purpose invalid/
    );
    // A kind of key only verifies its kind of algorithm
    const { id, keys } = await crypto.getCurrentKeys();
    const head = b64u(JSON.stringify({ alg: "HS256", typ: "JWT", kid: `A${id}` }));
    const body = b64u(JSON.stringify({ sub: "admin" }));
    const signature = createHmac("sha256", keys.publicKey).update(`${head}.${body}`).digest("base64url");
    await assert.rejects(() => crypto.jwtVerify(`${head}.${body}.${signature}`), /Unknown key/);
    const swapped = jwt.sign({ sub: "u1" }, keys.privateKey, { algorithm: "RS256", keyid: `H${id}` });
    await assert.rejects(() => crypto.jwtVerify(swapped, options), /Unknown key/);
    for (const header of [
      undefined,
      {},
      { kid: 1 },
      { kid: "H" },
      { kid: `X${id}`, alg: "HS256" },
      { kid: `H${id}` }
    ]) {
      await new Promise<void>(done =>
        crypto.getJWTKey(header, (err: Error) => {
          assert.strictEqual(err?.message, "Unknown key");
          done();
        })
      );
    }
  }

  @test
  async tokensOfThePreviousVersions() {
    const crypto = useCrypto();
    const recent = crypto.current;
    const recentKeys = crypto.keys[recent];
    const id = await this.useLegacyKey();
    const keys = crypto.keys[id];
    // Signed with the symmetric key itself, without purpose: accepted for the keys created before
    const session = jwt.sign({ userId: "u1" }, keys.symetric, { keyid: `S${id}` });
    assert.strictEqual((await crypto.jwtVerify(session)).userId, "u1");
    assert.strictEqual((await this.loadCookie(session)).userId, "u1");
    const mac = `${id}.${createHmac("sha256", keys.symetric).update("data").digest("hex")}`;
    assert.strictEqual(await crypto.hmacVerify("data", mac), true);
    assert.strictEqual(await crypto.hmacVerify("other", mac), false);
    const asymmetric = jwt.sign({ userId: "u1" }, keys.privateKey, { algorithm: "RS256", keyid: `A${id}` });
    assert.ok(await crypto.jwtVerify(asymmetric, { algorithm: "RS256", purpose: "cookie:webda" }));
    const other = jwt.sign({ userId: "u1", pur: "one" }, keys.privateKey, { algorithm: "RS256", keyid: `A${id}` });
    await assert.rejects(() => crypto.jwtVerify(other, { algorithm: "RS256", purpose: "two" }), /jwt purpose invalid/);
    const encrypted = legacyEncrypt(SECRET, id, keys.symetric);
    assert.deepStrictEqual(await crypto.decrypt(encrypted), SECRET);
    assert.deepStrictEqual(await crypto.decrypt(encrypted, "any-context"), SECRET);
    assert.strictEqual(crypto.needsReencryption(encrypted), true);
    // What the service produces with that key has the current formats
    assert.strictEqual(crypto.getJWTHeader(await crypto.jwtSign({})).kid, `H${id}`);
    assert.ok((await crypto.encrypt(SECRET)).startsWith(`v2.${id}.`));
    // Never for a key created by this version
    const forged = jwt.sign({ userId: "u1" }, recentKeys.symetric, { keyid: `S${recent}` });
    await assert.rejects(() => crypto.jwtVerify(forged), /Unknown key/);
    await assert.rejects(() => crypto.decrypt(legacyEncrypt(SECRET, recent, recentKeys.symetric)), /Unknown key/);
    const unmarked = jwt.sign({ userId: "u1" }, recentKeys.privateKey, { algorithm: "RS256", keyid: `A${recent}` });
    await assert.rejects(
      () => crypto.jwtVerify(unmarked, { algorithm: "RS256", purpose: "cookie:webda" }),
      /jwt purpose invalid/
    );
    // Refused for every key on demand
    crypto.getParameters().legacyTokens = false;
    await assert.rejects(() => crypto.jwtVerify(session), /Unknown key/);
    assert.strictEqual(await crypto.hmacVerify("data", mac), false);
    await assert.rejects(() => crypto.decrypt(encrypted), /Unknown key/);
    await assert.rejects(
      () => crypto.jwtVerify(asymmetric, { algorithm: "RS256", purpose: "cookie:webda" }),
      /jwt purpose invalid/
    );
    // Not an encrypted value
    await assert.rejects(async () => crypto.decrypt(await crypto.jwtSign({ sub: "x" })), /Invalid encrypted payload/);
    await assert.rejects(() => crypto.decrypt("v2."), /Unknown key/);
    await assert.rejects(() => crypto.decrypt(`v2.${id}`), /Unknown key/);
    await assert.rejects(() => crypto.decrypt("v2.unknown.AAAA"), /Unknown key/);
    assert.strictEqual(crypto.needsReencryption(undefined), true);
  }

  @test
  async verificationEnforcesTheConfiguredOptions() {
    const crypto = useCrypto();
    const { id, keys } = await crypto.getCurrentKeys();
    crypto.getParameters().jwt = { algorithm: "RS256", audience: "app-a", issuer: "app-a", expiresIn: 60 } as any;
    const own = await crypto.jwtSign({ userId: "u1" });
    assert.strictEqual((await crypto.jwtVerify(own)).userId, "u1");
    // Another algorithm, audience or issuer
    for (const options of [
      { algorithm: "HS256", keyid: `H${id}`, audience: "app-a", issuer: "app-a" },
      { algorithm: "PS256", keyid: `A${id}`, audience: "app-a", issuer: "app-a" },
      { algorithm: "RS256", keyid: `A${id}`, audience: "app-b", issuer: "app-a" },
      { algorithm: "RS256", keyid: `A${id}`, audience: "app-a", issuer: "app-b" },
      { algorithm: "RS256", keyid: `A${id}`, issuer: "app-a" },
      { algorithm: "RS256", keyid: `A${id}`, audience: "app-a" }
    ] as jwt.SignOptions[]) {
      const key = options.algorithm === "HS256" ? Buffer.from((crypto as any).deriveKey(id, "jwt:")) : keys.privateKey;
      const foreign = jwt.sign({ userId: "u1" }, key, options);
      await assert.rejects(
        () => crypto.jwtVerify(foreign),
        /invalid algorithm|jwt audience invalid|jwt issuer invalid/,
        JSON.stringify(options)
      );
    }
    // The caller asks for something else
    const other = await crypto.jwtSign({ userId: "u1" }, { algorithm: "HS256", audience: "app-b", issuer: "app-b" });
    await assert.rejects(() => crypto.jwtVerify(other), /invalid algorithm/);
    assert.ok(await crypto.jwtVerify(other, { algorithm: "HS256", audience: "app-b", issuer: "app-b" }));
    // Encrypted values do not depend on the token options
    assert.deepStrictEqual(await crypto.decrypt(await crypto.encrypt(SECRET)), SECRET);
    crypto.getParameters().legacyTokens = undefined;
    const legacy = await this.useLegacyKey();
    assert.deepStrictEqual(await crypto.decrypt(legacyEncrypt(SECRET, legacy, crypto.keys[legacy].symetric)), SECRET);
  }

  @test
  async namesFoundOnThePrototype() {
    const crypto = useCrypto();
    for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      assert.strictEqual(await crypto.hmacVerify("data", `${id}.abcd`), false);
      await assert.rejects(() => crypto.hmac("data", id), /Unknown key/);
      await assert.rejects(() => crypto.decrypt(`v2.${id}.AAAA`), /Unknown key/);
      await assert.rejects(() => crypto.jwtVerify(jwt.sign({ a: 1 }, "x", { keyid: `H${id}` })), /Unknown key/);
      // Encrypters
      assert.strictEqual(CryptoService.getEncrypter(id), undefined);
      assert.strictEqual(parseEncryptedValue(`encrypt:${id}:value`, "local").encrypter, "local");
      await assert.rejects(
        () => CryptoService.decryptConfiguration({ secret: `crypt:${id}:value` }),
        /Unknown encrypter/
      );
    }
  }

  @test
  async primitives() {
    const crypto = useCrypto();
    assert.throws(() => new CryptoServiceParameters().load({ symetricKeyLength: 64 }), /128 bits at least/);
    assert.strictEqual(new CryptoServiceParameters().load({ symetricKeyLength: 128 }).symetricKeyLength, 128);
    // Authenticated whatever the legacy cipher, a new nonce every time
    crypto.getParameters().symetricCipher = "aes-256-ctr";
    const first = await crypto.encrypt(SECRET);
    const second = await crypto.encrypt(SECRET);
    assert.notStrictEqual(first, second);
    const [version, id, data] = first.split(".");
    assert.deepStrictEqual([version, id], ["v2", crypto.current]);
    assert.ok(/^[A-Za-z0-9_-]+$/.test(data));
    const raw = Buffer.from(data, "base64url");
    for (const position of [0, 13, raw.length - 1]) {
      const altered = Buffer.from(raw);
      altered[position] ^= 1;
      await assert.rejects(
        () => crypto.decrypt(`v2.${id}.${altered.toString("base64url")}`),
        /Wrong key or altered data/
      );
    }
    // Bound to its context
    const bound = await crypto.encrypt(SECRET, "record-1");
    assert.deepStrictEqual(await crypto.decrypt(bound, "record-1"), SECRET);
    await assert.rejects(() => crypto.decrypt(bound, "record-2"), /Wrong key or altered data/);
    await assert.rejects(() => crypto.decrypt(bound), /Wrong key or altered data/);
    await assert.rejects(() => crypto.decrypt(first, "record-1"), /Wrong key or altered data/);
    // And to its key
    await crypto.rotate();
    await assert.rejects(() => crypto.decrypt(`v2.${crypto.current}.${data}`), /Wrong key or altered data/);
    assert.deepStrictEqual(await crypto.decrypt(first), SECRET);
    // As a configuration encrypter
    const self = CryptoService.getEncrypter("self");
    assert.strictEqual(await self.decrypt(await self.encrypt("value", {})), "value");
  }
}

@suite
class CryptoKeysWrappingTest extends CryptoStateTest {
  /**
   * The key of the registry, as stored
   * @param id - the key id
   * @returns the stored key
   */
  async stored(id: string): Promise<any> {
    return (await useRegistry().get<any>("keys"))[`key_${id}`];
  }

  @test
  async warnsWhenStoredInClear() {
    const first = useCrypto().current;
    assert.ok((await this.stored(first)).privateKey.startsWith("-----BEGIN PRIVATE KEY"));
    await (await this.newService()).init();
    assert.strictEqual(this.logs.filter(l => l.includes("The keys are stored in clear in the registry")).length, 1);
    // Not in debug mode, nor when they are wrapped
    this.logs.length = 0;
    const debug = this.stub(useCore() as any, "isDebug").callsFake(() => true);
    await (await this.newService()).init();
    debug.restore();
    process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
    await (await this.newService()).init();
    assert.strictEqual(this.logs.filter(l => l.includes("The keys are stored in clear")).length, 0);
  }

  @test
  async wrappedWithTheEnvironmentSecret() {
    const first = useCrypto().current;
    const token = await useCrypto().jwtSign({ sub: "u1" });
    process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
    // The keys stored in clear are read, then wrapped
    const service: any = await this.newService();
    await service.init();
    assert.ok(this.logs.some(l => l.includes(`Keys wrapped in the registry: ${first}`)));
    let stored = await this.stored(first);
    assert.deepStrictEqual(Object.keys(stored).sort(), ["created", "publicKey", "v", "wrapped"]);
    assert.ok(stored.wrapped.startsWith("env:"));
    assert.ok(!JSON.stringify(await useRegistry().get("keys")).includes("PRIVATE KEY"));
    assert.strictEqual((await service.jwtVerify(token)).sub, "u1");
    // A new key is stored wrapped
    await service.rotate();
    stored = await this.stored(service.current);
    assert.strictEqual(stored.privateKey, undefined);
    assert.strictEqual(stored.symetric, undefined);
    // Another instance with the secret reads them, once
    const other: any = await this.newService();
    const unwrap = this.stub(other, "wrapSecret").callThrough();
    await other.init();
    assert.strictEqual((await other.jwtVerify(await service.jwtSign({ sub: "u2" }))).sub, "u2");
    assert.strictEqual(unwrap.callCount, 2);
    await other.load();
    assert.strictEqual(unwrap.callCount, 2);
    // A removed key is forgotten
    await service.retireKeys({ all: true, force: true });
    await other.load();
    assert.deepStrictEqual([...other.unwrapped.keys()], [service.current]);
    // The secrets of a key are bound to its id
    const registry = await useRegistry().get<any>("keys");
    await useRegistry().setAttribute("keys", "key_zzzzzzzz", registry[`key_${service.current}`]);
    await assert.rejects(
      () => (other as CryptoService).load(),
      /Cannot unwrap key zzzzzzzz: Wrong key or altered data/
    );
    // The keys already loaded are kept when the stored ones cannot be read
    other.nextRefresh = 0;
    assert.strictEqual((await other.getCurrentKeys()).id, service.current);
    assert.ok(this.logs.some(l => l.includes("Cannot read the keys, keeping the loaded ones: Cannot unwrap key")));
    await useRegistry().removeAttribute("keys", "key_zzzzzzzz");
    // Without the secret, or with a weak one, the service does not start
    delete process.env[KEYS_SECRET_ENV];
    await assert.rejects(
      async () => (await this.newService()).init(),
      /Cannot unwrap key .*WEBDA_KEYS_SECRET must hold/
    );
    process.env[KEYS_SECRET_ENV] = "short";
    await assert.rejects(async () => (await this.newService()).init(), /WEBDA_KEYS_SECRET must hold 32 characters/);
    process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
    await assert.rejects(async () => (await this.newService()).init(), /Wrong key or altered data/);
  }

  @test
  async wrappedWithAnEncrypter() {
    const first = useCrypto().current;
    const calls: string[] = [];
    CryptoService.registerEncrypter("vault", {
      configure: async (options: any, context: any) => {
        calls.push(`configure ${context.mode}`);
      },
      encrypt: async (data: string) => b64u(data),
      decrypt: async (data: string) => Buffer.from(data, "base64url").toString()
    });
    try {
      const service: any = await this.newService({ keysEncrypter: "vault" });
      await service.init();
      const stored = await this.stored(first);
      assert.ok(stored.wrapped.startsWith("vault:"));
      assert.ok(calls.includes("configure encrypt"));
      // Read by an instance that does not wrap: the stored value names its encrypter
      const reader = await this.newService();
      await reader.init();
      assert.strictEqual(reader.current, first);
      assert.ok(calls.includes("configure decrypt"));
      assert.strictEqual((await reader.jwtVerify(await service.jwtSign({ sub: "u1" }))).sub, "u1");
      // The secrets of another key are refused
      const content = JSON.parse(Buffer.from(stored.wrapped.substring(6), "base64url").toString());
      await useRegistry().setAttribute("keys", `key_${first}`, {
        ...stored,
        wrapped: `vault:${b64u(JSON.stringify({ ...content, id: "another" }))}`
      });
      await assert.rejects(() => reader.load(), /it holds the secrets of another key/);
      await useRegistry().setAttribute("keys", `key_${first}`, stored);
      // An encrypter that is not registered
      const missing = await this.newService({ keysEncrypter: "missing" });
      await assert.rejects(() => missing.rotate(), /The keys were not rotated/);
      // The stored keys cannot be wrapped: they are still read
      await useRegistry().delete("keys");
      const clear = await this.newService();
      await clear.init();
      const failing = await this.newService({ keysEncrypter: "missing" });
      await failing.init();
      assert.strictEqual(failing.current, clear.current);
      assert.ok(this.logs.some(l => l.includes("Cannot wrap the keys stored in clear: Unknown encrypter 'missing'")));
      assert.ok((await this.stored(clear.current)).privateKey);
    } finally {
      delete (<any>CryptoService).encrypters.vault;
    }
  }

  @test
  async keysFile() {
    const dir = mkdtempSync(join(tmpdir(), "webda-crypto-wrap-"));
    try {
      const file = join(dir, "keys.json");
      process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
      writeFileSync(file, JSON.stringify({ current: "k1", key_k1: { ...legacyKeySet(), created: 1 } }));
      const service = await this.newService({ keysFile: file });
      await service.init();
      // The file is the operator's: what the service adds to it is wrapped
      await service.rotate();
      const content = JSON.parse(readFileSync(file, "utf-8"));
      assert.ok(content.key_k1.privateKey);
      assert.ok(content[`key_${service.current}`].wrapped.startsWith("env:"));
      assert.strictEqual(content[`key_${service.current}`].privateKey, undefined);
      const reader = await this.newService({ keysFile: file });
      await reader.init();
      assert.strictEqual((await reader.jwtVerify(await service.jwtSign({ sub: "u1" }))).sub, "u1");
      // A wrapped key still needs its public key
      writeFileSync(file, JSON.stringify({ current: "k1", key_k1: { wrapped: "env:AAAA" } }));
      await assert.rejects(
        async () => (await this.newService({ keysFile: file })).init(),
        /key_k1.publicKey must be a string/
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

@suite
class EncryptedFieldBindingTest extends CryptoStateTest {
  /**
   * Create an ident holding encrypted tokens
   * @param uid - its provider uid
   * @param value - the tokens
   * @returns the stored ident
   */
  async newIdent(uid: string, value: any = SECRET): Promise<Ident> {
    const ident = new Ident({ ...Ident.key(uid, "google") } as any);
    await ident.tokens.set(value);
    await Ident.getRepository().create(ident);
    return Ident.ref(Ident.key(uid, "google")).get();
  }

  @test
  async boundToItsRecord() {
    const first = await this.newIdent("bind1", { owner: "first" });
    const second = await this.newIdent("bind2", { owner: "second" });
    assert.deepStrictEqual(await first.tokens.get(), { owner: "first" });
    // The value of another record
    await Ident.ref(Ident.key("bind2", "google")).patch({ tokens: { __ciphertext: first.tokens.__ciphertext } } as any);
    const moved = await Ident.ref(Ident.key("bind2", "google")).get();
    await assert.rejects(() => moved.tokens.get(), /Wrong key or altered data/);
    assert.deepStrictEqual(await second.tokens.get(), { owner: "second" });
    // Nor outside of a record
    const detached = Object.assign(new EncryptedField(), { __ciphertext: first.tokens.__ciphertext });
    await assert.rejects(() => detached.get(), /Wrong key or altered data/);
    // The same record holds it
    const copy = new Ident({
      ...Ident.key("bind1", "google"),
      tokens: { __ciphertext: first.tokens.__ciphertext }
    } as any);
    assert.deepStrictEqual(await copy.tokens.get(), { owner: "first" });
  }

  @test
  async boundToItsAttribute() {
    const user = new User({ uuid: "u-bind", displayName: "Alice" } as any);
    await user.mfa.totp.set({ secret: "JBSWY3DPEHPK3PXP" } as any);
    await user.mfa.getFactor("sms").data.set({ phone: "+33600000000" });
    await User.getRepository().create(user);
    const other = new User({ uuid: "u-bind-2", displayName: "Bob" } as any);
    await other.mfa.totp.set({ secret: "OTHERSECRETOTHER" } as any);
    await User.getRepository().create(other);
    const loaded = await User.ref("u-bind").get();
    assert.strictEqual((await loaded.mfa.totp.get()).secret, "JBSWY3DPEHPK3PXP");
    assert.strictEqual((await loaded.mfa.getFactor("sms").data.get()).phone, "+33600000000");
    // Another factor of the same user
    loaded.mfa.getFactor("sms").data.__ciphertext = loaded.mfa.totp.__ciphertext;
    await assert.rejects(() => loaded.mfa.getFactor("sms").data.get(), /Wrong key or altered data/);
    // The same factor of another user
    loaded.mfa.totp.__ciphertext = (await User.ref("u-bind-2").get()).mfa.totp.__ciphertext;
    await assert.rejects(() => loaded.mfa.totp.get(), /Wrong key or altered data/);
    // An MFA without owner binds nothing
    const mfa = new (loaded.mfa.constructor as any)();
    await mfa.totp.set({ secret: "DETACHED" });
    assert.strictEqual((await mfa.totp.get()).secret, "DETACHED");
    assert.deepStrictEqual(useCrypto().getFieldContexts(undefined, "x"), [undefined]);
    assert.deepStrictEqual(useCrypto().getFieldContexts({}, "x"), [undefined]);
  }

  @test
  async valuesBoundToLessAreBoundOnRead() {
    const crypto = useCrypto();
    const key = Ident.key("bind3", "google");
    const ident = await this.newIdent("bind3");
    const full = crypto.getFieldContexts(ident, "tokens");
    assert.strictEqual(full.length, 3);
    assert.ok(full[0].includes("bind3"));
    assert.deepStrictEqual(await crypto.decrypt(ident.tokens.__ciphertext, full[0]), SECRET);
    // Encrypted before the record had a key, or outside of a model
    const noKey = Object.assign(Object.create(Ident.prototype), {
      getPrimaryKey: () => {
        throw new Error("No key");
      }
    });
    assert.deepStrictEqual(crypto.getFieldContexts(noKey, "tokens"), full.slice(1));
    noKey.getPrimaryKey = () => undefined;
    assert.deepStrictEqual(crypto.getFieldContexts(noKey, "tokens"), full.slice(1));
    for (const context of full.slice(1)) {
      const weak = await crypto.encrypt(SECRET, context);
      await Ident.ref(key).patch({ tokens: { __ciphertext: weak } } as any);
      const loaded = await Ident.ref(key).get();
      assert.deepStrictEqual(await loaded.tokens.get(), SECRET);
      // Saved bound to the record
      const stored = (await Ident.ref(key).get()).tokens.__ciphertext;
      assert.notStrictEqual(stored, weak);
      assert.deepStrictEqual(await crypto.decrypt(stored, full[0]), SECRET);
    }
    // A value of a previous version
    const legacy = await this.useLegacyKey();
    await Ident.ref(key).patch({
      tokens: { __ciphertext: legacyEncrypt(SECRET, legacy, crypto.keys[legacy].symetric) }
    } as any);
    assert.deepStrictEqual(await (await Ident.ref(key).get()).tokens.get(), SECRET);
    const stored = (await Ident.ref(key).get()).tokens.__ciphertext;
    assert.ok(stored.startsWith(`v2.${legacy}.`));
    assert.deepStrictEqual(await crypto.decrypt(stored, full[0]), SECRET);
    // Nothing matches
    await assert.rejects(() => crypto.decryptField(stored, ["a", "b"]), /Wrong key or altered data/);
  }

  @test
  async storesAreBoundByTheCommand() {
    const crypto = useCrypto();
    const key = Ident.key("bind4", "google");
    const ident = await this.newIdent("bind4");
    const user = new User({ uuid: "u-walk", displayName: "Alice" } as any);
    await user.mfa.totp.set({ secret: "JBSWY3DPEHPK3PXP" } as any);
    await User.getRepository().create(user);
    // Already bound, with the current key
    assert.strictEqual((await crypto.reencryptStores()).reencrypted, 0);
    // Values of a previous version, and values bound to nothing
    const legacy = await this.useLegacyKey();
    await Ident.ref(key).patch({
      tokens: { __ciphertext: legacyEncrypt(SECRET, legacy, crypto.keys[legacy].symetric) }
    } as any);
    await User.ref("u-walk").patch({
      mfa: { factors: { totp: { data: { __ciphertext: await crypto.encrypt({ secret: "UNBOUND" }) } } } }
    } as any);
    const report = await crypto.reencryptStores();
    assert.strictEqual(report.reencrypted, 2);
    assert.strictEqual(report.complete, true);
    const tokens = (await Ident.ref(key).get()).tokens.__ciphertext;
    assert.deepStrictEqual(await crypto.decrypt(tokens, crypto.getFieldContexts(ident, "tokens")[0]), SECRET);
    const loaded = await User.ref("u-walk").get();
    assert.deepStrictEqual(
      await crypto.decrypt(loaded.mfa.totp.__ciphertext, crypto.getFieldContexts(loaded, "mfa.factors.totp.data")[0]),
      { secret: "UNBOUND" }
    );
    assert.strictEqual((await loaded.mfa.totp.get()).secret, "UNBOUND");
    assert.strictEqual((await crypto.reencryptStores()).reencrypted, 0);
  }
}

@suite
class LocalEncrypterTest extends WebdaApplicationTest {
  @test
  async warnsOutsideOfDebug() {
    const local = CryptoService.getEncrypter("local");
    const value = { secret: `crypt:local:${await local.encrypt("plop")}` };
    const warnings = async () => {
      const logger = new MemoryLogger(useWorkerOutput());
      try {
        assert.strictEqual((await CryptoService.decryptConfiguration(value)).secret.getValue(), "plop");
      } finally {
        logger.close();
      }
      return logger.getLogs().filter(l => JSON.stringify(l).includes("only hides a value from a reader of the file"));
    };
    assert.strictEqual((await warnings()).length, 1);
    const debug = this.stub(useCore() as any, "isDebug").callsFake(() => true);
    assert.strictEqual((await warnings()).length, 0);
    debug.restore();
    // Encrypting is the developer's side
    const logger = new MemoryLogger(useWorkerOutput());
    await CryptoService.encryptConfiguration({ secret: "encrypt:local:plop" });
    logger.close();
    assert.ok(!JSON.stringify(logger.getLogs()).includes("only hides a value"));
  }
}
