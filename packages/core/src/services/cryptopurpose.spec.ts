import { suite, test } from "@webda/test";
import * as assert from "assert";
import jwt from "jsonwebtoken";
import { createCipheriv, createDecipheriv, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import {
  CryptoService,
  KEYS_MIGRATION_ENV,
  KEYS_PREVIOUS_SECRET_ENV,
  KEYS_SECRET_ENV,
  parseEncryptedValue,
  SecretString,
  useCrypto
} from "./cryptoservice.service.js";
import { CryptoServiceParameters } from "./icryptoservice.js";
import { WebdaApplicationTest } from "../test/application.js";
import { useRegistry } from "../models/registry.model.js";
import { EncryptedField } from "../models/encrypted.model.js";
import { Ident } from "../models/ident.model.js";
import { User } from "../models/user.model.js";
import { SecureCookie } from "../session/cookie.js";
import { HttpContext } from "../contexts/httpcontext.js";
import { useCore } from "../core/hooks.js";
import { useApplication } from "../application/hooks.js";
import { FatalInitError } from "../errors/errors.js";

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
  env: Record<string, string | undefined>;

  getTestConfiguration() {
    return {
      parameters: { ignoreBeans: true },
      services: { AuthStore: { type: "Webda/MemoryStore", models: ["Webda/Ident", "Webda/User"] } }
    };
  }

  async beforeEach() {
    await super.beforeEach();
    this.logs = [];
    this.env = {};
    for (const name of [KEYS_SECRET_ENV, KEYS_PREVIOUS_SECRET_ENV, KEYS_MIGRATION_ENV]) {
      this.env[name] = process.env[name];
      delete process.env[name];
    }
    this.self = CryptoService.getEncrypter("self");
    // The application is shared by the tests of the suite
    const crypto: any = this.recorded(useCrypto());
    Object.assign(crypto.getParameters(), new CryptoServiceParameters().load({ type: "Webda/CryptoService" }));
    crypto.getParameters().keysEncrypter = undefined;
    await useRegistry().delete("keys");
    for (const model of [Ident, User]) {
      let repository: any = model.getRepository();
      while (!repository.storage && repository.repository) repository = repository.repository;
      repository.storage.clear();
    }
    Object.assign(crypto, { keys: undefined, current: undefined, age: undefined, storedCurrent: undefined });
    Object.assign(crypto, {
      reencrypted: undefined,
      warned: new Set(),
      unknownKeyReload: 0,
      jwks: {},
      unprotected: []
    });
    crypto.derivedKeys.clear();
    crypto.unwrapped.clear();
    crypto.nextRefresh = Date.now() + 3600 * 1000;
    await crypto.createFirstKey();
  }

  async afterEach() {
    for (const [name, value] of Object.entries(this.env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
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
    // By default v4 refuses legacy v3 formats unless explicitly opted in
    assert.strictEqual(crypto.getParameters().legacyTokens, false);
    assert.strictEqual(crypto.getParameters().legacyEncryption, false);
    const id = await this.useLegacyKey();
    const keys = crypto.keys[id];
    const session = jwt.sign({ userId: "u1" }, keys.symetric, { keyid: `S${id}` });
    const encrypted = legacyEncrypt(SECRET, id, keys.symetric);
    await assert.rejects(() => crypto.jwtVerify(session), /Unknown key/);
    await assert.rejects(() => crypto.decrypt(encrypted), /which legacyEncryption refuses/);
    // Opt in to v3 compatibility during an upgrade
    crypto.getParameters().legacyTokens = true;
    crypto.getParameters().legacyEncryption = true;
    // Signed with the symmetric key itself, without purpose: accepted for the keys created before
    assert.strictEqual((await crypto.jwtVerify(session)).userId, "u1");
    assert.strictEqual((await this.loadCookie(session)).userId, "u1");
    const mac = `${id}.${createHmac("sha256", keys.symetric).update("data").digest("hex")}`;
    assert.strictEqual(await crypto.hmacVerify("data", mac), true);
    assert.strictEqual(await crypto.hmacVerify("other", mac), false);
    const asymmetric = jwt.sign({ userId: "u1" }, keys.privateKey, { algorithm: "RS256", keyid: `A${id}` });
    assert.ok(await crypto.jwtVerify(asymmetric, { algorithm: "RS256", purpose: "cookie:webda" }));
    const other = jwt.sign({ userId: "u1", pur: "one" }, keys.privateKey, { algorithm: "RS256", keyid: `A${id}` });
    await assert.rejects(() => crypto.jwtVerify(other, { algorithm: "RS256", purpose: "two" }), /jwt purpose invalid/);
    assert.deepStrictEqual(await crypto.decrypt(encrypted), SECRET);
    assert.deepStrictEqual(await crypto.decrypt(encrypted, "any-context"), SECRET);
    assert.strictEqual(crypto.needsReencryption(encrypted), true);
    // What the service produces with that key has the current formats
    assert.strictEqual(crypto.getJWTHeader(await crypto.jwtSign({})).kid, `H${id}`);
    assert.ok((await crypto.encrypt(SECRET)).startsWith(`v2.${id}.`));
    // Never a token for a key created by this version
    const forged = jwt.sign({ userId: "u1" }, recentKeys.symetric, { keyid: `S${recent}` });
    await assert.rejects(() => crypto.jwtVerify(forged), /Unknown key/);
    // But an instance of the previous version encrypts with it
    const mixed = legacyEncrypt(SECRET, recent, recentKeys.symetric);
    assert.deepStrictEqual(await crypto.decrypt(mixed), SECRET);
    assert.strictEqual(crypto.needsReencryption(mixed), true);
    await assert.rejects(() => crypto.decrypt(legacyEncrypt(SECRET, recent, keys.symetric)), /invalid signature/);
    await assert.rejects(() => crypto.decrypt(legacyEncrypt(SECRET, "unknown", keys.symetric)), /Unknown key/);
    await assert.rejects(() => crypto.decrypt(forged), /Invalid encrypted payload/);
    await assert.rejects(() => crypto.decrypt("text"), /Invalid encrypted payload/);
    const unmarked = jwt.sign({ userId: "u1" }, recentKeys.privateKey, { algorithm: "RS256", keyid: `A${recent}` });
    await assert.rejects(
      () => crypto.jwtVerify(unmarked, { algorithm: "RS256", purpose: "cookie:webda" }),
      /jwt purpose invalid/
    );
    // Refused for every key on demand
    crypto.getParameters().legacyTokens = false;
    await assert.rejects(() => crypto.jwtVerify(session), /Unknown key/);
    assert.strictEqual(await crypto.hmacVerify("data", mac), false);
    assert.deepStrictEqual(await crypto.decrypt(encrypted), SECRET);
    crypto.getParameters().legacyEncryption = false;
    await assert.rejects(() => crypto.decrypt(encrypted), /which legacyEncryption refuses/);
    assert.deepStrictEqual(await crypto.decrypt(await crypto.encrypt(SECRET)), SECRET);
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
    crypto.getParameters().legacyTokens = false;
    crypto.getParameters().legacyEncryption = true;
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
    await this.migrate();
    assert.strictEqual(this.logs.filter(l => l.includes("The keys are stored in clear")).length, 0);
  }

  /**
   * Wrap the stored keys as the migration step does
   * @param params - parameters of the service
   * @returns the service that wrapped them
   */
  async migrate(params: any = {}): Promise<any> {
    const service = await this.newService({ keysMigration: true, ...params });
    await service.init();
    return service;
  }

  @test
  async wrappedWithTheEnvironmentSecret() {
    const first = useCrypto().current;
    const token = await useCrypto().jwtSign({ sub: "u1" });
    process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
    // The keys stored in clear are refused, except by the migration step that wraps them
    await assert.rejects(
      async () => (await this.newService()).init(),
      (err: Error) =>
        err instanceof FatalInitError &&
        err.message.includes(`No stored key can be used. key "${first}": it is stored in clear.`) &&
        err.message.includes(`start one instance once with ${KEYS_MIGRATION_ENV}=${first}:`) &&
        !err.message.includes("=true")
    );
    assert.ok((await this.stored(first)).privateKey);
    process.env[KEYS_MIGRATION_ENV] = "true";
    await (await this.newService()).init();
    delete process.env[KEYS_MIGRATION_ENV];
    assert.ok(this.logs.some(l => l.includes(`Keys wrapped in the registry: ${first}`)));
    assert.strictEqual(
      this.logs.filter(l => l.startsWith("WARN keysMigration (WEBDA_KEYS_MIGRATION) is on")).length,
      1
    );
    const service: any = await this.newService();
    await service.init();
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
    const unwrap = this.stub(other, "unwrapSecret").callThrough();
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
    this.logs.length = 0;
    other.nextUntrustedLog = 0;
    await other.load();
    assert.deepStrictEqual(Object.keys(other.keys), [service.current]);
    assert.ok(this.logs.some(l => /^ERROR Key "zzzzzzzz" is ignored: Cannot unwrap key zzzzzzzz: Wrong key/.test(l)));
    await useRegistry().removeAttribute("keys", "key_zzzzzzzz");
    // Without the secret, with another one, or with a weak one, the service does not start
    const secret = process.env[KEYS_SECRET_ENV];
    delete process.env[KEYS_SECRET_ENV];
    await assert.rejects(
      async () => (await this.newService()).init(),
      (err: Error) => err instanceof FatalInitError && /Cannot unwrap .*WEBDA_KEYS_SECRET must hold/.test(err.message)
    );
    process.env[KEYS_PREVIOUS_SECRET_ENV] = secret;
    await assert.rejects(async () => (await this.newService()).init(), /WEBDA_KEYS_SECRET_PREVIOUS needs/);
    delete process.env[KEYS_PREVIOUS_SECRET_ENV];
    process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
    await assert.rejects(
      async () => (await this.newService()).init(),
      (err: Error) =>
        err instanceof FatalInitError &&
        /Wrong key or altered data, is WEBDA_KEYS_SECRET the secret that wrapped it/.test(err.message)
    );
    // Whatever the registry holds
    await useRegistry().delete("keys");
    for (const weak of ["short", ""]) {
      process.env[KEYS_SECRET_ENV] = weak;
      await assert.rejects(async () => (await this.newService()).init(), /WEBDA_KEYS_SECRET must hold 32 characters/);
    }
  }

  @test
  async alteredKeysAreRefused() {
    const crypto = useCrypto();
    const first = crypto.current;
    process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
    const service = await this.migrate();
    const good = await this.stored(first);
    service.parameters.keysMigration = undefined;
    const added = { ...legacyKeySet(), created: good.created, v: 2 };
    const refused = async (id: string, key: any, message: RegExp) => {
      const before = await this.stored(id);
      await useRegistry().setAttribute("keys", `key_${id}`, key);
      // The only key: nothing is left. Next to a good one, it is ignored
      if (id === first) {
        await assert.rejects(() => service.load(), message);
        await assert.rejects(async () => (await this.newService()).init(), message);
      } else {
        for (const instance of [service, await this.newService()]) {
          this.logs.length = 0;
          instance.nextUntrustedLog = 0;
          await instance.load();
          assert.strictEqual(instance.current, first);
          assert.deepStrictEqual(Object.keys(instance.keys), [first]);
          assert.ok(this.logs.some(l => l.startsWith(`ERROR Key "${id}" is ignored`) && message.test(l)));
        }
      }
      if (before) await useRegistry().setAttribute("keys", `key_${id}`, before);
      else await useRegistry().removeAttribute("keys", `key_${id}`);
    };
    const id = (parseInt(first, 36) + 1).toString(36);
    await refused(id, added, /it is stored in clear/);
    await refused(first, { ...good, publicKey: added.publicKey }, /publicKey is not the one of privateKey/);
    await refused(first, { ...good, created: good.created + 1 }, /it was altered/);
    await refused(first, { ...good, v: undefined }, /it was altered/);
    // Nor a key wrapped by something else than the wrapper of the application
    for (const name of ["none", "local", "self", "vault"]) {
      const content = JSON.stringify({ id, ...added });
      await refused(
        id,
        { publicKey: added.publicKey, created: added.created, v: 2, wrapped: `${name}:${content}` },
        /it is wrapped by/
      );
    }
    await service.load();
    assert.strictEqual(service.current, first);
  }

  @test
  async unusableSecretsAreRefused() {
    const crypto: any = useCrypto();
    const key = legacyKeySet();
    const dir = mkdtempSync(join(tmpdir(), "webda-crypto-check-"));
    const file = join(dir, "keys.json");
    try {
      const good = randomBytes(16).toString("base64");
      for (const [change, message] of [
        [{ symetric: "" }, /symetric must be 16 random bytes at least/],
        [{ symetric: "****" }, /symetric must be 16 random bytes at least/],
        [{ symetric: "changeme" }, /symetric must be 16 random bytes at least/],
        [{ symetric: randomBytes(15).toString("base64") }, /symetric must be 16 random bytes at least/],
        [{ privateKey: "" }, /must be a key pair in PEM format/],
        [{ publicKey: "text" }, /must be a key pair in PEM format/],
        [{ publicKey: legacyKeySet().publicKey }, /publicKey is not the one of privateKey/]
      ] as [any, RegExp][]) {
        writeFileSync(file, JSON.stringify({ current: "k1", key_k1: { ...key, symetric: good, ...change } }));
        await assert.rejects(async () => (await this.newService({ keysFile: file })).init(), message);
        await useRegistry().setAttribute("keys", "key_1", { ...key, symetric: good, ...change });
        // One unusable key does not disable the others
        for (const instance of [crypto, await this.newService()] as any[]) {
          const { current } = await useRegistry().get<any>("keys");
          instance.nextUntrustedLog = 0;
          this.logs.length = 0;
          await instance.load();
          assert.strictEqual(instance.current, current);
          assert.ok(!Object.hasOwn(instance.keys, "1"));
          assert.ok(this.logs.some(l => l.startsWith("ERROR") && message.test(l)));
        }
      }
      await useRegistry().setAttribute("keys", "key_1", { ...key, symetric: undefined });
      await crypto.load();
      assert.ok(!Object.hasOwn(crypto.keys, "1"));
      await useRegistry().removeAttribute("keys", "key_1");
      writeFileSync(file, JSON.stringify({ current: "k1", key_k1: { ...key, symetric: good } }));
      await (await this.newService({ keysFile: file })).init();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  @test
  async keyIds() {
    const dir = mkdtempSync(join(tmpdir(), "webda-crypto-ids-"));
    const file = join(dir, "keys.json");
    try {
      const old = legacyKeySet();
      const write = (content: any) => writeFileSync(file, JSON.stringify(content));
      const service = async () => (await this.newService({ keysFile: file })).init();
      for (const id of ["2026.01", "a b", "é", "-a", "__proto__", "a".repeat(65)]) {
        const content = `{"current":${JSON.stringify(id)},${JSON.stringify(`key_${id}`)}:${JSON.stringify(old)}}`;
        writeFileSync(file, content);
        await assert.rejects(service, /Invalid key id/, id);
      }
      write({ current: "k2", key_k2: old, "key_2026.01": { ...old, v: 2 } });
      await assert.rejects(service, /Invalid key id '2026.01'/);
      // The key of a previous version still reads what it produced when legacy modes are enabled
      write({ current: "k2", key_k2: { ...legacyKeySet(), v: 2 }, "key_2026.01": old });
      const crypto = await (
        await this.newService({ keysFile: file, legacyTokens: true, legacyEncryption: true })
      ).init();
      assert.deepStrictEqual(await crypto.decrypt(legacyEncrypt(SECRET, "2026.01", old.symetric)), SECRET);
      const mac = `2026.01.${createHmac("sha256", old.symetric).update("data").digest("hex")}`;
      assert.strictEqual(await crypto.hmacVerify("data", mac), true);
      assert.deepStrictEqual(await crypto.decrypt(await crypto.encrypt(SECRET)), SECRET);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * Start an instance
   * @returns the started service
   */
  async start(): Promise<any> {
    return this.startWith({});
  }

  /**
   * Start another instance with its own parameters
   * @param params - the parameters
   * @returns the service
   */
  async startWith(params: any): Promise<any> {
    return (await this.newService(params)).init();
  }

  @test
  async migrationAcceptsTheKeysOfItsFirstRun() {
    const first = useCrypto().current;
    const clear = await this.stored(first);
    const set = (name: string, value: any) => useRegistry().setAttribute("keys", name as any, value);
    process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
    process.env[KEYS_MIGRATION_ENV] = "true";
    const service = await this.start();
    assert.strictEqual(service.current, first);
    // Left on: a key added later is ignored by the running instances and by the next start
    const id = (parseInt(first, 36) + 1).toString(36);
    const added = legacyKeySet();
    await set(`key_${id}`, added);
    const ignored = async (instance: any) => {
      await instance.load();
      assert.deepStrictEqual(Object.keys(instance.keys), [first]);
      assert.deepStrictEqual(await this.stored(id), added);
    };
    await ignored(service);
    await ignored(await this.start());
    // Without the record, or with one that is not ours, nothing else is accepted
    const { migration } = await useRegistry().get<any>("keys");
    await set("migration", undefined);
    await ignored(await this.start());
    await set("migration", "env:AAAA");
    await ignored(await this.start());
    assert.ok(this.logs.some(l => l.includes("The record of the migrated keys cannot be read")));
    await set("migration", migration);
    // Off
    for (const off of ["false", ""]) {
      process.env[KEYS_MIGRATION_ENV] = off;
      await ignored(await this.start());
    }
    // Under the id of a key that was migrated: another key is never accepted, the same one comes back with a backup
    const wrapped = await this.stored(first);
    await useRegistry().removeAttribute("keys", `key_${id}` as any);
    await set(`key_${first}`, { ...legacyKeySet(), created: clear.created, v: 2 });
    for (const value of ["true", first]) {
      process.env[KEYS_MIGRATION_ENV] = value;
      await assert.rejects(
        () => this.start(),
        (err: Error) =>
          /is not the key that was wrapped under this id/.test(err.message) && !err.message.includes("once with")
      );
    }
    await set(`key_${first}`, clear);
    process.env[KEYS_MIGRATION_ENV] = "true";
    await service.load();
    await this.start();
    assert.ok((await this.stored(first)).wrapped);
    await set(`key_${first}`, wrapped);
    // The operator names it: an instance without the wrapper created it. Only at start
    await set(`key_${id}`, added);
    await set("reencrypted", parseInt(id, 36) + 1);
    process.env[KEYS_MIGRATION_ENV] = `other, ${id}`;
    await ignored(service);
    const adopted = await this.start();
    assert.deepStrictEqual(Object.keys(adopted.keys).sort(), [first, id].sort());
    assert.ok((await this.stored(id)).wrapped);
    // What it encrypted was not re-encrypted: it is not removed
    assert.deepStrictEqual(await adopted.retireKeys({ all: true }), []);
    delete process.env[KEYS_MIGRATION_ENV];
    const next = await this.startWith({ legacyEncryption: true });
    assert.deepStrictEqual(await next.retireKeys({ all: true }), []);
    assert.deepStrictEqual(await next.decrypt(legacyEncrypt(SECRET, id, added.symetric)), SECRET);
    // The record follows the secret
    process.env[KEYS_PREVIOUS_SECRET_ENV] = process.env[KEYS_SECRET_ENV];
    process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
    await this.start();
    delete process.env[KEYS_PREVIOUS_SECRET_ENV];
    await set(`key_${first}`, clear);
    process.env[KEYS_MIGRATION_ENV] = "true";
    await this.start();
    assert.ok((await this.stored(first)).wrapped);
  }

  @test
  async anUntrustedKeyDisablesNothing() {
    const first = useCrypto().current;
    process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
    const running = await this.migrate();
    running.parameters.keysMigration = undefined;
    // An instance of the previous version makes its own key current
    const id = (parseInt(first, 36) + 1).toString(36);
    const key = legacyKeySet();
    const value = legacyEncrypt(SECRET, id, key.symetric);
    await useRegistry().patch("keys", { current: id, [`key_${id}`]: key } as any);
    this.logs.length = 0;
    await running.load();
    const started = await this.start();
    for (const instance of [running, started]) {
      assert.strictEqual(instance.current, first);
      assert.ok((await instance.encrypt(SECRET)).startsWith(`v2.${first}.`));
      assert.strictEqual(instance.getJWTHeader(await instance.jwtSign({})).kid, `H${first}`);
      await assert.rejects(() => instance.decrypt(value), new RegExp(`Key ${id} is stored but ignored`));
      await assert.rejects(() => instance.decrypt(`v2.${id}.AAAA`), new RegExp(`Key ${id} is stored but ignored`));
      await assert.rejects(
        () => instance.jwtVerify(jwt.sign({ a: 1 }, key.symetric, { keyid: `S${id}` })),
        /Unknown key/
      );
    }
    // What to do, once per period
    const errors = () => this.logs.filter(l => l.startsWith("ERROR"));
    assert.strictEqual(errors().length, 2);
    for (const error of errors()) {
      assert.ok(error.includes(`Key "${id}" is ignored: it is stored in clear.`), error);
      assert.ok(error.includes(`${KEYS_MIGRATION_ENV}=${id}:`), error);
      assert.ok(error.includes(`was created (${id} on ${new Date(parseInt(id, 36) * 1000).toISOString()})`), error);
      assert.ok(!error.includes("=true"), error);
    }
    await running.load();
    assert.strictEqual(errors().length, 2);
    // A rotation makes a trusted key current, and touches the other one no more than a removal does
    running.now = () => (parseInt(id, 36) - 1) * 1000;
    await running.rotate();
    delete running.now;
    assert.ok(parseInt(running.current, 36) > parseInt(id, 36));
    await running.retireKeys({ all: true, force: true });
    assert.deepStrictEqual(await this.stored(id), key);
    assert.strictEqual((await useRegistry().get<any>("keys")).current, running.current);
    // The current key is gone: the newest one replaces it
    await useRegistry().setAttribute("keys", "current", "gone");
    await started.load();
    assert.strictEqual(started.current, running.current);
    // Many of them, and ids that cannot be named
    for (let i = 0; i < 12; i++) {
      await useRegistry().setAttribute("keys", `key_${i} ,x` as any, key);
    }
    this.logs.length = 0;
    started.nextUntrustedLog = 0;
    await started.load();
    assert.strictEqual(errors().length, 11);
    assert.ok(errors()[10].includes("3 other stored keys are ignored"));
    assert.ok(!errors().some(l => l.includes(" ,x:")));
    // An id too large for a date
    assert.match((CryptoService as any).getAcceptanceAdvice(["zzzzzzzzzzz"]), /zzzzzzzzzzz at an unknown time/);
  }

  @test
  async aKeyInClearNextToWrappedOnesNeedsTheWrapper() {
    const crypto: any = useCrypto();
    const first = crypto.current;
    // Read before a wrapped key appears: still used by the instances without wrapper
    const id = (parseInt(first, 36) + 1).toString(36);
    await useRegistry().setAttribute("keys", `key_${id}` as any, { publicKey: "", wrapped: "env:AAAA" });
    await crypto.load();
    assert.strictEqual(crypto.current, first);
    // Unknown until then: it can be anything
    await assert.rejects(
      () => this.start(),
      (err: Error) =>
        err instanceof FatalInitError &&
        err.message.includes(`key "${first}": it is stored in clear next to wrapped keys: set keysEncrypter`)
    );
    // Without a usable current key nor creation times, any key
    for (const current of ["gone", 5]) {
      await useRegistry().delete("keys");
      const named = { key_One: { ...legacyKeySet(), v: 2 }, key_Two: { ...legacyKeySet(), v: 2 } };
      await useRegistry().put("keys", { current, ...named } as any);
      assert.strictEqual((await this.start()).current, "One");
    }
    // Only ids that cannot sign
    await useRegistry().delete("keys");
    await useRegistry().put("keys", { current: "a b", "key_a b": legacyKeySet() } as any);
    await assert.rejects(() => this.start(), /No stored key can be used. Their ids are invalid/);
  }

  @test
  async anotherPassphraseReplacesNoKey() {
    const asymetricOptions = (passphrase: any) => ({
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase }
    });
    // Read as a text from a YAML file by the previous versions
    const former = "crypt:local:v2:text";
    await useRegistry().delete("keys");
    const writer = await this.startWith({ asymetricOptions: asymetricOptions(former) });
    const token = await writer.encrypt("value");
    const stored = JSON.stringify(await useRegistry().get("keys"));
    for (const passphrase of [new SecretString("decrypted", "local"), undefined]) {
      await assert.rejects(
        () => this.startWith({ asymetricOptions: asymetricOptions(passphrase) }),
        (err: Error) =>
          err instanceof FatalInitError && /No stored key can be used.*passphrase does not open/.test(err.message)
      );
    }
    assert.strictEqual(JSON.stringify(await useRegistry().get("keys")), stored);
    // The former text, encrypted again
    const reader = await this.startWith({ asymetricOptions: asymetricOptions(new SecretString(former, "local")) });
    assert.strictEqual(await reader.decrypt(token), "value");
  }

  @test
  async anInstanceWithoutTheSecretAddsNoClearKey() {
    const crypto: any = useCrypto();
    const first = crypto.current;
    // Wrapped by another instance since this one read the keys
    process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
    const other = await this.migrate();
    const secret = process.env[KEYS_SECRET_ENV];
    delete process.env[KEYS_SECRET_ENV];
    await assert.rejects(() => crypto.rotate(), /The keys were not rotated/);
    assert.ok(this.logs.some(l => l.includes("This instance cannot rotate the keys: they are wrapped")));
    process.env[KEYS_SECRET_ENV] = secret;
    await other.load();
    assert.deepStrictEqual(Object.keys(other.keys), [first]);
    // Nor one wrapped with a secret, next to keys it cannot read
    process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
    crypto.unwrapped.clear();
    await assert.rejects(() => crypto.rotate(), /The keys were not rotated/);
    process.env[KEYS_SECRET_ENV] = secret;
    await other.load();
    assert.deepStrictEqual(Object.keys(other.keys), [first]);
  }

  @test
  async wrappedWithAnEncrypter() {
    const first = useCrypto().current;
    const calls: string[] = [];
    let give = (data: string) => Buffer.from(data, "base64url").toString();
    const vault = {
      configure: async (options: any, context: any) => {
        calls.push(`configure ${context.mode}`);
      },
      encrypt: async (data: string) => b64u(data),
      decrypt: async (data: string) => give(data)
    };
    CryptoService.registerEncrypter("vault", vault);
    CryptoService.registerEncrypter("vault2", vault);
    CryptoService.registerEncrypter("clear", {
      encrypt: async (data: string) => data,
      decrypt: async (data: string) => data
    });
    try {
      // An encrypter without a secret of its own
      for (const name of ["self", "local", "none"]) {
        await assert.rejects(
          () => this.migrate({ keysEncrypter: name }),
          /it holds no secret kept outside of the store/
        );
      }
      // One that does not give the key back, or does not hide it: the stored key is kept
      const read = give;
      for (const broken of [
        () => {
          throw new Error("Permission denied");
        },
        () => "text",
        (data: string) => JSON.stringify({ ...JSON.parse(read(data)), symetric: "other" })
      ]) {
        give = broken;
        await assert.rejects(
          () => this.migrate({ keysEncrypter: "vault" }),
          /Permission denied|it does not hold a key|does not give it back/
        );
      }
      give = read;
      await assert.rejects(() => this.migrate({ keysEncrypter: "clear" }), /does not protect key/);
      await assert.rejects(() => this.migrate({ keysEncrypter: "missing" }), /Unknown encrypter 'missing'/);
      assert.ok((await this.stored(first)).privateKey);
      const service: any = await this.migrate({ keysEncrypter: "vault" });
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
      // Another encrypter: with the migration step
      await assert.rejects(
        () => (<any>reader).unwrapKey(first, { ...stored, wrapped: "none:abc" }),
        /it is wrapped by 'none'/
      );
      await assert.rejects(
        async () => (await this.newService({ keysEncrypter: "vault2" })).init(),
        /it is wrapped by 'vault', not by 'vault2'/
      );
      await this.migrate({ keysEncrypter: "vault2" });
      assert.ok((await this.stored(first)).wrapped.startsWith("vault2:"));
      // An encrypter that fails is told as such, not as another instance that rotated
      const missing = await this.newService({ keysEncrypter: "missing" });
      await assert.rejects(() => missing.rotate(), /Unknown encrypter 'missing'/);
    } finally {
      for (const name of ["vault", "vault2", "clear"]) delete (<any>CryptoService).encrypters[name];
    }
  }

  @test
  async changingTheEnvironmentSecret() {
    const [before, after] = [randomBytes(32).toString("base64"), randomBytes(32).toString("base64")];
    const start = async (secret: string, previous?: string) => {
      process.env[KEYS_SECRET_ENV] = secret;
      if (previous) process.env[KEYS_PREVIOUS_SECRET_ENV] = previous;
      else delete process.env[KEYS_PREVIOUS_SECRET_ENV];
      const service = await this.newService();
      await service.init();
      return service;
    };
    const first = useCrypto().current;
    process.env[KEYS_SECRET_ENV] = before;
    await this.migrate();
    const value = await (await start(before)).encrypt(SECRET);
    // 1. Every instance reads both, and wraps with the old one
    const wrapped = (await this.stored(first)).wrapped;
    await start(before, after);
    assert.strictEqual((await this.stored(first)).wrapped, wrapped);
    // 2. The new one wraps: the instances of step 1 still start
    const changed = await start(after, before);
    assert.notStrictEqual((await this.stored(first)).wrapped, wrapped);
    await changed.rotate();
    assert.deepStrictEqual(await (await start(before, after)).decrypt(value), SECRET);
    // The instance of step 1 wrapped again with its own: step 2 is over when it is stopped
    await start(after, before);
    // 3. The old one is not needed anymore
    const last = await start(after);
    assert.strictEqual(last.current, changed.current);
    assert.deepStrictEqual(await last.decrypt(value), SECRET);
    await assert.rejects(() => start(before), /Cannot unwrap key/);
  }

  @test
  async wrappingNeverPutsBackARemovedKey() {
    const crypto: any = useCrypto();
    const first = crypto.current;
    await useRegistry().setAttribute("keys", "current", first);
    await crypto.rotate();
    process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
    const service: any = await this.newService({ keysMigration: true });
    service.starting = true;
    await service.load();
    service.starting = false;
    // The key is removed between the read of the keys and their write
    const wrap = service.wrapKey.bind(service);
    const stub = this.stub(service, "wrapKey").callsFake(async (...args: any[]) => {
      stub.restore();
      await crypto.retireKeys({ all: true, force: true });
      return wrap(...args);
    });
    await service.wrapStoredKeys();
    assert.strictEqual(await this.stored(first), undefined);
    assert.ok((await this.stored(crypto.current)).wrapped);
    // Everything was removed
    service.unprotected = [first];
    await service.wrapStoredKeys();
    assert.ok(this.logs.some(l => l.includes("Keys wrapped in the registry: none")));
    // A key whose removal is in progress is ignored
    await useRegistry().setAttribute("keys", `key_${first}`, null);
    await service.load();
    assert.deepStrictEqual(Object.keys(service.keys), [crypto.current]);
    // Keys stored before the changes were numbered
    await useRegistry().removeAttribute("keys", "revision");
    service.unprotected = [crypto.current];
    await service.wrapStoredKeys();
    assert.ok((await useRegistry().get<any>("keys")).revision);
    // The write fails each time
    service.unprotected = [crypto.current];
    const patch = this.stub(useRegistry() as any, "patch").callsFake(async () => {
      throw new Error("Store unavailable");
    });
    await assert.rejects(() => service.wrapStoredKeys(), /Store unavailable/);
    assert.strictEqual(patch.callCount, 5);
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
  async valuesBoundToLessAreBoundByTheCommand() {
    const crypto = useCrypto();
    const key = Ident.key("bind3", "google");
    const ident = await this.newIdent("bind3");
    // Without legacyEncryption, unbound ciphertexts are not accepted for model fields
    assert.ok(!crypto.getFieldContexts(ident, "tokens").includes(undefined));
    crypto.getParameters().legacyEncryption = true;
    const full = crypto.getFieldContexts(ident, "tokens");
    const weak = full.filter(c => !c?.includes("bind3"));
    assert.ok(full[0].startsWith("field|Webda/Ident|") && full[0].includes("bind3"));
    assert.strictEqual(weak[0], "field|Webda/Ident||tokens");
    assert.strictEqual(weak[weak.length - 1], undefined);
    assert.deepStrictEqual(await crypto.decrypt(ident.tokens.__ciphertext, full[0]), SECRET);
    // Encrypted before the record had a key, or outside of a model
    const noKey = Object.assign(Object.create(Ident.prototype), {
      getPrimaryKey: () => {
        throw new Error("No key");
      }
    });
    assert.deepStrictEqual(crypto.getFieldContexts(noKey, "tokens"), weak);
    noKey.getPrimaryKey = () => undefined;
    assert.deepStrictEqual(crypto.getFieldContexts(noKey, "tokens"), weak);
    for (const context of weak) {
      const unbound = await crypto.encrypt(SECRET, context);
      await Ident.ref(key).patch({ tokens: { __ciphertext: unbound } } as any);
      const loaded = await Ident.ref(key).get();
      assert.deepStrictEqual(await loaded.tokens.get(), SECRET);
      // A read keeps the stored value, the command binds it to the record
      assert.strictEqual((await Ident.ref(key).get()).tokens.__ciphertext, unbound);
      await crypto.reencryptStores();
      const stored = (await Ident.ref(key).get()).tokens.__ciphertext;
      assert.notStrictEqual(stored, unbound);
      assert.deepStrictEqual(await crypto.decrypt(stored, full[0]), SECRET);
    }
    // A value of a previous version
    const legacy = await this.useLegacyKey();
    const previous = legacyEncrypt(SECRET, legacy, crypto.keys[legacy].symetric);
    await Ident.ref(key).patch({ tokens: { __ciphertext: previous } } as any);
    for (let i = 0; i < 2; i++) {
      assert.deepStrictEqual(await (await Ident.ref(key).get()).tokens.get(), SECRET);
      assert.strictEqual((await Ident.ref(key).get()).tokens.__ciphertext, previous);
    }
    assert.strictEqual(this.logs.filter(l => l.includes("Encrypted values of Webda/Ident have the format")).length, 1);
    await crypto.reencryptStores();
    const stored = (await Ident.ref(key).get()).tokens.__ciphertext;
    assert.ok(stored.startsWith(`v2.${legacy}.`));
    assert.deepStrictEqual(await crypto.decrypt(stored, full[0]), SECRET);
    // Nothing matches
    await assert.rejects(() => crypto.decryptField(stored, ["a", "b"]), /Wrong key or altered data/);
  }

  @test
  async renamedModel() {
    const crypto = useCrypto();
    const key = Ident.key("rename1", "google");
    const ident = await this.newIdent("rename1");
    const current = crypto.getFieldContexts(ident, "tokens")[0];
    const metadata = (Ident as any).Metadata;
    const former = await crypto.encrypt(SECRET, current.replace("Webda/Ident", "App/FormerIdent"));
    const store = () => Ident.ref(key).patch({ tokens: { __ciphertext: former } } as any);
    await store();
    // Without an alias: an explicit error, and nothing is written
    const read = async () => (await Ident.ref(key).get()).tokens.get();
    await assert.rejects(read, /A renamed model needs a @WebdaAlias/);
    let report = await crypto.reencryptStores();
    assert.strictEqual(report.complete, false);
    assert.match(report.failures[0].reason, /@WebdaAlias/);
    assert.strictEqual((await Ident.ref(key).get()).tokens.__ciphertext, former);
    // With it: read as it is stored, also after a rotation, and bound to the new name by the command
    (Ident as any).Metadata = { ...metadata, Aliases: ["App/FormerIdent"] };
    try {
      assert.deepStrictEqual(await read(), SECRET);
      await crypto.rotate();
      assert.deepStrictEqual(await read(), SECRET);
      // The application deployed before the change of name still reads it
      assert.strictEqual((await Ident.ref(key).get()).tokens.__ciphertext, former);
      report = await crypto.reencryptStores();
      assert.strictEqual(report.complete, true);
      assert.strictEqual(report.reencrypted, 1);
    } finally {
      (Ident as any).Metadata = metadata;
    }
    assert.deepStrictEqual(await read(), SECRET);
    // A model that extends and replaces another one reads its values
    class AppIdent extends Ident {}
    (AppIdent as any).Metadata = { ...metadata, Identifier: "App/Ident", Aliases: undefined };
    this.stub(useApplication() as any, "getModelId").callsFake(() => "App/Ident");
    const contexts = crypto.getFieldContexts(new AppIdent(key as any), "tokens");
    assert.ok(contexts[0].startsWith("field|App/Ident|"));
    assert.ok(contexts.includes(current));
  }

  @test
  async fieldsReadWithoutTheirRecord() {
    const crypto = useCrypto();
    crypto.getParameters().legacyEncryption = true;
    const key = Ident.key("nested1", "google");
    await this.newIdent("nested1");
    const nested = new EncryptedField();
    await nested.set("nested");
    const legacyId = await this.useLegacyKey();
    const legacy = legacyEncrypt("legacy", legacyId, crypto.keys[legacyId].symetric);
    await Ident.ref(key).patch({ __profile: { api: nested, old: { __ciphertext: legacy } } } as any);
    // The application makes a field of it
    const read = async (name: string) => {
      const { __profile } = await Ident.ref(key).get();
      return Object.assign(new EncryptedField(), __profile[name]).get();
    };
    const report = await crypto.reencryptStores();
    assert.strictEqual(report.complete, true);
    assert.strictEqual(report.reencrypted, 3);
    assert.strictEqual(await read("api"), "nested");
    assert.strictEqual(await read("old"), "legacy");
    // A field bound to its record by the application stays bound
    const ident = await Ident.ref(key).get();
    const bound = new EncryptedField().bind(() => ({ instance: ident, path: "__profile.bound" }));
    await bound.set("bound");
    await Ident.ref(key).patch({ __profile: { bound } } as any);
    const age = parseInt(crypto.current, 36) + 1;
    (crypto as any).getNextId = () => ({ id: age.toString(36), age });
    try {
      await crypto.rotate();
    } finally {
      delete (crypto as any).getNextId;
    }
    const last = await crypto.reencryptStores();
    assert.strictEqual(last.complete, true);
    bound.__ciphertext = (await Ident.ref(key).get()).__profile.bound.__ciphertext;
    assert.strictEqual(await bound.get(), "bound");
    assert.strictEqual(crypto.needsReencryption(bound.__ciphertext), false);
  }

  @test
  async storesAreBoundByTheCommand() {
    const crypto = useCrypto();
    crypto.getParameters().legacyEncryption = true;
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
class CryptoUpgradeTest extends CryptoStateTest {
  /**
   * What the previous version stored: its keys, a session and an encrypted value
   * @returns the keys entry, the session cookie and the stored value
   */
  async previousVersion() {
    const id = (Math.floor(Date.now() / 1000) - 3600).toString(36);
    const key = legacyKeySet();
    await useRegistry().delete("keys");
    await useRegistry().put("keys", { current: id, [`key_${id}`]: key });
    const ciphertext = legacyEncrypt(SECRET, id, key.symetric);
    await Ident.getRepository().create(
      new Ident({ ...Ident.key("up1", "google"), tokens: { __ciphertext: ciphertext } } as any)
    );
    return { id, key, ciphertext, session: jwt.sign({ userId: "u1" }, key.symetric, { keyid: `S${id}` }) };
  }

  /**
   * Restart the service of the application on the stored keys
   * @returns the service
   */
  async restart(): Promise<any> {
    const crypto: any = useCrypto();
    crypto.getParameters().legacyTokens = true;
    crypto.getParameters().legacyEncryption = true;
    Object.assign(crypto, { keys: undefined, current: undefined, age: undefined });
    crypto.unwrapped.clear();
    await crypto.init();
    return crypto;
  }

  @test
  async upgradeThenRollback() {
    const { id, key, session, ciphertext } = await this.previousVersion();
    const ref = Ident.ref(Ident.key("up1", "google"));
    // The backup asked before the upgrade
    const backup = JSON.parse(JSON.stringify(await useRegistry().get("keys")));
    // A new key replaces the one of the previous version at once, whatever the period
    useCrypto().getParameters().autoRotate = 0;
    const crypto = await this.restart();
    assert.notStrictEqual(crypto.current, id);
    assert.strictEqual(crypto.keys[crypto.current].v, 2);
    assert.strictEqual((await this.loadCookie(session)).userId, "u1");
    assert.deepStrictEqual(await (await ref.get()).tokens.get(), SECRET);
    assert.strictEqual((await ref.get()).tokens.__ciphertext, ciphertext);
    // Once: the next start keeps it
    const { current } = crypto;
    assert.strictEqual((await this.restart()).current, current);
    assert.strictEqual((await crypto.reencryptStores()).complete, true);
    assert.ok((await ref.get()).tokens.__ciphertext.startsWith(`v2.${crypto.current}.`));
    // Rollback: the backup of the keys and of the data, as the previous version reads them
    await useRegistry().delete("keys");
    await useRegistry().put("keys", backup);
    await ref.patch({ tokens: { __ciphertext: ciphertext } } as any);
    const restored = await useRegistry().get<any>("keys");
    const { symetric } = restored[`key_${restored.current}`];
    assert.strictEqual(symetric, key.symetric);
    const payload: any = jwt.verify((await ref.get()).tokens.__ciphertext, symetric);
    const raw = Buffer.from(payload, "base64");
    const decipher = createDecipheriv(
      "aes-256-ctr",
      new Uint8Array(Buffer.from(symetric, "base64")),
      new Uint8Array(raw.subarray(0, 16))
    );
    assert.deepStrictEqual(JSON.parse(decipher.update(new Uint8Array(raw.subarray(16))).toString()), SECRET);
  }

  @test
  async valuesOfAnExpiredKeyStayReadable() {
    const { id, key, session, ciphertext } = await this.previousVersion();
    const crypto = await this.restart();
    const stored = async () => (await Ident.ref(Ident.key("up1", "google")).get()).tokens;
    const now = Date.now() + 31 * 86400 * 1000;
    this.stub(crypto, "now").callsFake(() => now);
    crypto.nextRefresh = 0;
    // Past its lifespan the key verifies nothing
    assert.strictEqual(await crypto.checkKey(id), false);
    assert.deepStrictEqual(await this.loadCookie(session), {});
    const mac = `${id}.${createHmac("sha256", key.symetric).update("data").digest("hex")}`;
    assert.strictEqual(await crypto.hmacVerify("data", mac), false);
    // And decrypts what it encrypted, until it was encrypted again
    assert.deepStrictEqual(await crypto.decrypt(ciphertext), SECRET);
    assert.deepStrictEqual(await (await stored()).get(), SECRET);
    assert.deepStrictEqual(await crypto.retireKeys(), []);
    assert.strictEqual((await crypto.reencryptStores()).complete, true);
    assert.deepStrictEqual(await crypto.retireKeys(), [id]);
    assert.deepStrictEqual(await (await stored()).get(), SECRET);
  }

  @test
  async aValueWrittenByThePreviousVersion() {
    // Produced by the release before this format
    const symetric = "j5nZl++hTMji8aG9LWMAI7xzKZCYmJx1wT6RRJqCtZ0=";
    const { publicKey, privateKey } = legacyKeySet();
    await useRegistry().delete("keys");
    await useRegistry().put("keys", { current: "tqqo9l", key_tqqo9l: { publicKey, privateKey, symetric } } as any);
    const crypto = await this.restart();
    assert.deepStrictEqual(
      await crypto.decrypt(
        "eyJhbGciOiJIUzI1NiIsImtpZCI6IlN0cXFvOWwifQ.bVZwNmNZWEIxYjlDbEVtdDlXcE9oZGR2YThOTUFQdTVSZ2pRL0N3QmM0a1NEd2pjQTdveHJzSXBnTmRNdUNuV0RKSmtDS2pnQmFqN1UrcHEyNmdvU0MxSUFiY2s.9oQVGuYm6dduSHO_oQkuFyi8FQgwtQ6nGjh1c2z41lU"
      ),
      { access_token: "plain-access-value", list: [1, "é"] }
    );
  }

  @test
  async bothVersionsWriteDuringTheUpgrade() {
    await this.previousVersion();
    const ref = Ident.ref(Ident.key("up1", "google"));
    const crypto = await this.restart();
    // The previous version reloads the keys for a new token, then encrypts with the key it finds current
    const registry = await useRegistry().get<any>("keys");
    const value = legacyEncrypt("mixed", registry.current, registry[`key_${registry.current}`].symetric);
    await ref.patch({ tokens: { __ciphertext: value } } as any);
    assert.strictEqual(await (await ref.get()).tokens.get(), "mixed");
    const report = await crypto.reencryptStores();
    assert.deepStrictEqual([report.failed, report.complete], [0, true]);
    assert.ok((await ref.get()).tokens.__ciphertext.startsWith(`v2.${crypto.current}.`));
    assert.strictEqual(await (await ref.get()).tokens.get(), "mixed");
    // It rotates: its key is learnt, and replaced
    const id = (parseInt(crypto.current, 36) + 1).toString(36);
    const key = legacyKeySet();
    await useRegistry().patch("keys", { current: id, [`key_${id}`]: key } as any, "current", crypto.current);
    await ref.patch({ tokens: { __ciphertext: legacyEncrypt("rotated", id, key.symetric) } } as any);
    assert.strictEqual(await (await ref.get()).tokens.get(), "rotated");
    assert.strictEqual(await (await this.restart()).decrypt(legacyEncrypt("again", id, key.symetric)), "again");
  }

  @test
  async keysFileOfThePreviousVersion() {
    const dir = mkdtempSync(join(tmpdir(), "webda-crypto-upgrade-"));
    try {
      const file = join(dir, "keys.json");
      writeFileSync(file, JSON.stringify({ current: "k1", key_k1: legacyKeySet() }));
      const service = await this.newService({ keysFile: file });
      await service.init();
      assert.strictEqual(service.current, "k1");
      assert.ok(this.logs.some(l => l.includes("created by a previous version: rotate it with")));
      await service.rotate();
      assert.notStrictEqual(service.current, "k1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  @test
  async cookiesSignedWithAConfiguredSecret() {
    const crypto = useCrypto();
    crypto.getParameters().legacyTokens = true;
    const secretOrPublicKey = "configured-secret";
    crypto.getParameters().jwt = { ...crypto.getParameters().jwt, secretOrPublicKey };
    const before = jwt.sign({ userId: "u1" }, secretOrPublicKey);
    assert.strictEqual((await this.loadCookie(before)).userId, "u1");
    // What this version signs says its purpose, even without one
    const plain = await crypto.jwtSign({ userId: "u1" });
    assert.strictEqual((jwt.decode(plain) as any).pur, "");
    assert.strictEqual((await crypto.jwtVerify(plain)).userId, "u1");
    assert.deepStrictEqual(await this.loadCookie(plain), {});
    assert.strictEqual(await crypto.jwtVerify(await crypto.jwtSign("text")), "text");
    crypto.getParameters().legacyTokens = false;
    assert.deepStrictEqual(await this.loadCookie(before), {});
    // A token signed with the key of the caller gets no claim
    const external = await crypto.jwtSign({ sub: "u1" }, { secretOrPublicKey: "external-secret" });
    assert.strictEqual((jwt.decode(external) as any).pur, undefined);
  }

  @test
  async asymmetricTokensWithoutPurposeSayIt() {
    const crypto = useCrypto();
    await this.useLegacyKey();
    const options = { algorithm: "RS256" as const };
    const token = await crypto.jwtSign({ userId: "u1" }, options);
    assert.strictEqual((await crypto.jwtVerify(token, options)).pur, "");
    // Even with a key that accepts the previous formats
    await assert.rejects(() => crypto.jwtVerify(token, { ...options, purpose: "cookie:webda" }), /jwt purpose invalid/);
  }

  @test
  async readNeverFailsBecauseOfTheReencryption() {
    const { ciphertext } = await this.previousVersion();
    const crypto = await this.restart();
    const ident = await Ident.ref(Ident.key("up1", "google")).get();
    const encrypt = this.stub(crypto, "encrypt").callsFake(async () => {
      throw new Error("No keys");
    });
    assert.deepStrictEqual(await ident.tokens.get(), SECRET);
    encrypt.restore();
    assert.strictEqual((await Ident.ref(Ident.key("up1", "google")).get()).tokens.__ciphertext, ciphertext);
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
