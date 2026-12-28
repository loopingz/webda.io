import { suite, test } from "@webda/test";
import * as assert from "assert";
import jwt from "jsonwebtoken";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CryptoService, useCrypto } from "./cryptoservice.service.js";
import { CryptoServiceParameters } from "./icryptoservice.js";
import { WebdaApplicationTest } from "../test/application.js";
import { useRegistry } from "../models/registry.model.js";
import { EncryptedField } from "../models/encrypted.model.js";
import { Ident } from "../models/ident.model.js";
import { User } from "../models/user.model.js";
import { CookieOptions } from "../session/cookie.js";

const DAY = 86400 * 1000;
const SECRET = { access_token: "plain-access-value" };

/**
 * A key set as stored
 * @param created - creation time in seconds
 * @returns the key set
 */
function newKeySet(created?: number) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  return { publicKey, privateKey, symetric: randomBytes(32).toString("base64"), ...(created ? { created } : {}) };
}

/**
 * Tests of the key lifecycle with a clock the test moves
 */
class ClockedTest extends WebdaApplicationTest {
  /**
   * The time every service of the test reads, in milliseconds
   */
  clock: number;
  self: any;
  logs: string[];

  getTestConfiguration() {
    return {
      parameters: { ignoreBeans: true },
      services: { AuthStore: { type: "Webda/MemoryStore", models: ["Webda/Ident", "Webda/User"] } }
    };
  }

  async beforeEach() {
    await super.beforeEach();
    this.clock = Date.now();
    this.logs = [];
    this.self = CryptoService.getEncrypter("self");
    // The application is shared by the tests of the suite: start from one new key and the default parameters
    const crypto: any = this.clocked(useCrypto());
    Object.assign(crypto.getParameters(), new CryptoServiceParameters().load({ type: "Webda/CryptoService" }));
    await useRegistry().delete("keys");
    for (const model of [Ident, User]) {
      let repository: any = model.getRepository();
      while (!repository.storage && repository.repository) repository = repository.repository;
      repository.storage.clear();
    }
    Object.assign(crypto, { keys: undefined, current: undefined, age: undefined, storedCurrent: undefined });
    Object.assign(crypto, { reencrypted: undefined, warned: new Set(), unknownKeyReload: 0, jwks: {} });
    crypto.derivedKeys.clear();
    crypto.unwrapped.clear();
    crypto.nextRefresh = this.clock + 60 * 1000;
    await crypto.createFirstKey();
  }

  async afterEach() {
    CryptoService.registerEncrypter("self", this.self);
    await super.afterEach();
  }

  /**
   * Make a service read the clock of the test, and record its logs
   * @param service - the service
   * @param skew - milliseconds its clock is ahead
   * @returns the service
   */
  clocked<T extends CryptoService>(service: T, skew: number = 0): T {
    this.stub(service as any, "now").callsFake(() => this.clock + skew);
    this.stub(service as any, "sleep").callsFake(async (ms: number) => {
      this.clock += ms;
    });
    this.stub(service as any, "log").callsFake((level: string, ...args: any[]) => {
      this.logs.push(`${level} ${args.map(a => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`);
    });
    return service;
  }

  /**
   * Another instance of the application: a service sharing the registry
   * @param params - its parameters
   * @param skew - milliseconds its clock is ahead
   * @returns the initialized service
   */
  async newInstance(params: any = {}, skew: number = 0): Promise<CryptoService> {
    const service = this.clocked(
      new CryptoService("Crypto", new CryptoServiceParameters().load({ type: "Webda/CryptoService", ...params })),
      skew
    );
    await service.resolve();
    return service.init();
  }

  /**
   * Count the reads of the registry
   * @returns the counter
   */
  countReads(): { reads: number } {
    const counter = { reads: 0 };
    const registry: any = useRegistry();
    const get = registry.get.bind(registry);
    this.stub(registry, "get").callsFake((...args: any[]) => {
      counter.reads++;
      return get(...args);
    });
    return counter;
  }

  /**
   * The ids of the keys in the registry
   * @returns the ids, sorted
   */
  async storedKeys(): Promise<string[]> {
    return Object.keys(await useRegistry().get("keys"))
      .filter(k => k.startsWith("key_"))
      .map(k => k.substring(4))
      .sort();
  }
}

@suite
class CryptoRotationTest extends ClockedTest {
  @test
  async defaults() {
    const params = new CryptoServiceParameters().load({});
    assert.strictEqual(params.autoRotate, 30);
    assert.strictEqual(params.keyLifespan, 720);
    assert.strictEqual(params.keysRefresh, 60);
    assert.strictEqual(params.retireWithoutReencryption, undefined);
    // A session, the longest-lived token signed by default, ends before the key that signed it
    assert.ok(new CookieOptions({}).maxAge < params.keyLifespan * 3600);
    // The real clock and timer
    const service: any = new CryptoService("Real", params);
    assert.ok(Math.abs(service.now() - Date.now()) < 60000);
    await service.sleep(1);
  }

  @test
  async rotatesWhenTheCurrentKeyIsOld() {
    const crypto = useCrypto();
    const first = crypto.current;
    const token = await crypto.jwtSign({ sub: "u1" });
    this.clock += 29 * DAY;
    assert.strictEqual((await crypto.getCurrentKeys()).id, first);
    this.clock += 2 * DAY;
    const { id } = await crypto.getCurrentKeys();
    assert.notStrictEqual(id, first);
    assert.deepStrictEqual(await this.storedKeys(), [first, id].sort());
    assert.strictEqual((await useRegistry().get<any>("keys")).current, id);
    assert.strictEqual((await useRegistry().get<any>("keys"))[`key_${id}`].created, parseInt(id, 36));
    assert.ok(this.logs.some(l => l.includes(`key ${id} replaces it`)));
    // The previous key still verifies
    assert.strictEqual((await crypto.jwtVerify(token)).sub, "u1");
    assert.ok((await crypto.jwtSign({})).length > 0);
    assert.strictEqual(crypto.getJWTHeader(await crypto.jwtSign({})).kid, `H${id}`);
    // Not again before the new key is old
    this.clock += 29 * DAY;
    assert.strictEqual((await crypto.getCurrentKeys()).id, id);
  }

  @test
  async rotationPeriods() {
    const crypto = useCrypto();
    const first = crypto.current;
    // Never
    crypto.getParameters().autoRotate = 0;
    this.clock += 400 * DAY;
    assert.strictEqual((await crypto.getCurrentKeys()).id, first);
    // Hours take precedence
    crypto.getParameters().keyActiveLifespan = 2;
    this.clock += 60 * 1000;
    assert.notStrictEqual((await crypto.getCurrentKeys()).id, first);
    const second = crypto.current;
    this.clock += 3600 * 1000;
    assert.strictEqual((await crypto.getCurrentKeys()).id, second);
    this.clock += 3700 * 1000;
    assert.notStrictEqual((await crypto.getCurrentKeys()).id, second);
  }

  @test
  async instancesLearnTheNewKey() {
    const a = useCrypto();
    const b = await this.newInstance();
    const c = await this.newInstance();
    assert.strictEqual(b.current, a.current);
    const counter = this.countReads();
    await a.rotate();
    assert.ok(this.logs.some(l => l.includes("is now the current key")));
    const token = await a.jwtSign({ sub: "u1" });
    // From the first token signed by it
    assert.strictEqual((await b.jwtVerify(token)).sub, "u1");
    assert.strictEqual(b.current, a.current);
    assert.strictEqual(counter.reads, 1);
    // Or from the periodic read, before signing
    assert.notStrictEqual(c.current, a.current);
    this.clock += 61 * 1000;
    assert.strictEqual((await c.getCurrentKeys()).id, a.current);
  }

  @test
  async unknownKeyIdsAreBounded() {
    const a = useCrypto();
    const b = await this.newInstance();
    const counter = this.countReads();
    const newer = (offset: number) => (Math.floor(this.clock / 1000) + offset).toString(36);
    const verify = (service: CryptoService, kid: string) =>
      service.jwtVerify(jwt.sign({ a: 1 }, "x", { keyid: kid })).then(
        () => true,
        () => false
      );
    // Ids that cannot be a key created since the last read: no read
    for (const id of ["zzzzzzzzzzzz", "ZZ", "0abc", "constructor", "__proto__", "1", newer(7200), "-1", ""]) {
      assert.strictEqual(await verify(b, `S${id}`), false, id);
    }
    assert.strictEqual(counter.reads, 0);
    // Ids that can: one read whatever their number
    for (let i = 1; i <= 50; i++) {
      assert.strictEqual(await verify(b, `S${newer(i)}`), false);
    }
    assert.strictEqual(counter.reads, 1);
    // A key created during that window is learnt when it ends
    this.clock += 1000;
    await a.rotate();
    const token = await a.jwtSign({ sub: "u1" });
    await assert.rejects(() => b.jwtVerify(token), /Unknown key/);
    this.clock += 5000;
    assert.strictEqual((await b.jwtVerify(token)).sub, "u1");
    assert.strictEqual(counter.reads, 2);
    // No keys loaded: nothing can be newer
    const empty = this.clocked(
      new CryptoService("Empty", new CryptoServiceParameters().load({ type: "Webda/CryptoService" }))
    );
    this.stub(empty, "load").callsFake(async () => false);
    assert.strictEqual(await empty.checkKey(newer(1)), false);
    assert.strictEqual(await empty.hmacVerify("data", `${newer(1)}.abcd`), false);
    assert.deepStrictEqual(await empty.retireKeys(), []);
    assert.strictEqual(await empty.retireCommand(), 0);
  }

  @test
  async racingRotations() {
    const a = useCrypto();
    const b = await this.newInstance();
    const c = await this.newInstance();
    const first = a.current;
    this.clock += 31 * DAY;
    const ids = (await Promise.all([a, b, c].map(s => s.getCurrentKeys()))).map(k => k.id);
    // One key was created, every instance uses it
    assert.strictEqual(new Set(ids).size, 1);
    assert.notStrictEqual(ids[0], first);
    assert.deepStrictEqual(await this.storedKeys(), [first, ids[0]].sort());
    const token = await b.jwtSign({ sub: "u1" });
    assert.strictEqual((await a.jwtVerify(token)).sub, "u1");
    assert.strictEqual((await c.jwtVerify(token)).sub, "u1");

    // An instance that did not see the rotation of another one loses, and takes its key
    this.clock += 1000;
    await a.rotate();
    await assert.rejects(() => b.rotate(), /The keys were not rotated: key .* was made current by another instance/);
    assert.strictEqual(b.current, a.current);
    assert.strictEqual((await this.storedKeys()).length, 3);
  }

  @test
  async coldStartsDoNotMultiplyKeys() {
    const first = useCrypto().current;
    this.clock += 45 * DAY;
    const instances = await Promise.all([1, 2, 3, 4].map(() => this.newInstance()));
    const ids = new Set(instances.map(i => i.current));
    assert.strictEqual(ids.size, 1);
    assert.ok(!ids.has(first));
    assert.strictEqual((await this.storedKeys()).length, 2);
    // A later start changes nothing
    this.clock += DAY;
    assert.ok(ids.has((await this.newInstance()).current));
    assert.strictEqual((await this.storedKeys()).length, 2);
  }

  @test
  async firstKeyOfAnEmptyRegistry() {
    await useRegistry().delete("keys");
    const instances = await Promise.all([1, 2, 3].map(() => this.newInstance()));
    assert.strictEqual(new Set(instances.map(i => i.current)).size, 1);
    assert.deepStrictEqual(await this.storedKeys(), [instances[0].current]);

    // An instance that stopped while creating the first key does not block the next ones
    await useRegistry().delete("keys");
    await useRegistry().put("keys", { current: "init-stopped" });
    const next = await this.newInstance();
    assert.deepStrictEqual(await this.storedKeys(), [next.current]);

    // A first key created by the operator, with nothing to remove
    await useRegistry().delete("keys");
    const manual = await this.newInstance({ autoCreate: false });
    assert.strictEqual(manual.keys, undefined);
    await manual.rotate(true, true);
    assert.deepStrictEqual(await this.storedKeys(), [manual.current]);
    assert.ok(this.logs.some(l => l.includes("Keys removed: none")));

    // Nothing usable after every attempt
    const failing: any = this.clocked(
      new CryptoService("Failing", new CryptoServiceParameters().load({ type: "Webda/CryptoService" }))
    );
    await failing.resolve();
    this.stub(failing, "createKey").callsFake(async () => false);
    this.stub(failing, "load").callsFake(async () => false);
    const before = this.clock;
    await assert.rejects(() => failing.createFirstKey(), /No keys/);
    assert.strictEqual(this.clock - before, 1000);
  }

  @test
  async storeUnavailable() {
    const crypto = useCrypto();
    const first = crypto.current;
    const token = await crypto.jwtSign({ sub: "u1" });
    const registry: any = useRegistry();
    const stubs = ["get", "patch", "exists", "put", "removeAttribute"].map(method =>
      this.stub(registry, method).callsFake(async () => {
        throw new Error("Store unavailable");
      })
    );
    this.clock += 31 * DAY;
    // The loaded keys keep signing and verifying
    assert.strictEqual((await crypto.getCurrentKeys()).id, first);
    assert.strictEqual((await crypto.jwtVerify(token)).sub, "u1");
    assert.strictEqual(crypto.getJWTHeader(await crypto.jwtSign({})).kid, `H${first}`);
    // Reading works again, writing does not
    stubs[0].restore();
    this.clock += 61 * 1000;
    assert.strictEqual((await crypto.getCurrentKeys()).id, first);
    await assert.rejects(() => crypto.rotate(), /The keys were not rotated: .* or the store failed/);
    // Back: the rotation happens at the next read
    stubs.forEach(s => s.restore());
    this.clock += 61 * 1000;
    const second = (await crypto.getCurrentKeys()).id;
    assert.notStrictEqual(second, first);

    // A key that cannot be removed is kept, and removed later
    crypto.getParameters().retireWithoutReencryption = true;
    const remove = this.stub(registry, "removeAttribute").callsFake(async () => {
      throw new Error("Store unavailable");
    });
    this.clock += 31 * DAY;
    await crypto.getCurrentKeys();
    assert.ok(this.logs.some(l => l.includes("Cannot maintain the keys, keeping the loaded ones: Store unavailable")));
    assert.ok((await this.storedKeys()).includes(first));
    remove.restore();
    this.clock += 61 * 1000;
    await crypto.getCurrentKeys();
    assert.ok(!(await this.storedKeys()).includes(first));
  }

  @test
  async clockSkew() {
    const a = useCrypto();
    // Ten minutes behind, and two hours behind
    const behind = await this.newInstance({}, -600 * 1000);
    const far = await this.newInstance({}, -7200 * 1000);
    this.clock += 1000;
    await a.rotate();
    const token = await a.jwtSign({ sub: "u1" });
    // The id of the new key is in the future of the first one: it is still learnt from the token
    assert.strictEqual((await behind.jwtVerify(token)).sub, "u1");
    // Too far to be believed from a token: learnt by the periodic read
    await assert.rejects(() => far.jwtVerify(token), /Unknown key/);
    this.clock += 61 * 1000;
    assert.strictEqual((await far.jwtVerify(token)).sub, "u1");
    // A key created by a clock behind is still newer than the current one
    const previous = far.current;
    await far.rotate();
    assert.ok(parseInt(far.current, 36) > parseInt(previous, 36));
    assert.strictEqual((await a.jwtVerify(await far.jwtSign({ sub: "u2" }))).sub, "u2");
    // A clock ahead rotates early, once
    const ahead = await this.newInstance({}, 40 * DAY);
    assert.notStrictEqual(ahead.current, far.current);
    const count = (await this.storedKeys()).length;
    this.clock += 61 * 1000;
    await a.getCurrentKeys();
    await ahead.getCurrentKeys();
    assert.strictEqual(a.current, ahead.current);
    assert.strictEqual((await this.storedKeys()).length, count);
  }

  @test
  async expiredKeyVerifiesNothing() {
    const crypto = useCrypto();
    const first = crypto.current;
    const token = await crypto.jwtSign({ sub: "u1" });
    const asymmetric = await crypto.jwtSign({ sub: "u1" }, { algorithm: "RS256" });
    assert.strictEqual((await crypto.jwtVerify(asymmetric, { algorithm: "RS256" })).sub, "u1");
    const hmac = await crypto.hmac("data");
    const encrypted = await crypto.encrypt(SECRET);
    assert.strictEqual(crypto.getKeyExpiration(first), undefined);
    this.clock += 31 * DAY;
    const second = (await crypto.getCurrentKeys()).id;
    assert.strictEqual(crypto.getKeyExpiration(first), parseInt(second, 36) + 720 * 3600);
    assert.strictEqual(crypto.getKeyExpiration(second), undefined);
    // Replaced, within its lifespan
    this.clock += 29 * DAY;
    crypto.getParameters().autoRotate = 0;
    assert.strictEqual((await crypto.jwtVerify(token)).sub, "u1");
    assert.strictEqual(await crypto.hmacVerify("data", hmac), true);
    assert.strictEqual(await crypto.hmac("data", first), hmac);
    assert.strictEqual(crypto.getJWKS().keys.length, 2);
    // Past its lifespan
    this.clock += 2 * DAY;
    await assert.rejects(() => crypto.jwtVerify(token), /Unknown key/);
    await assert.rejects(() => crypto.jwtVerify(asymmetric, { algorithm: "RS256" }), /Unknown key/);
    assert.strictEqual(await crypto.hmacVerify("data", hmac), false);
    await assert.rejects(() => crypto.hmac("data", first), /Unknown key/);
    assert.deepStrictEqual(
      crypto.getJWKS().keys.map(k => k.kid),
      [`A${second}`]
    );
    // Stored until its data is re-encrypted: what it encrypted is still readable
    assert.deepStrictEqual(await this.storedKeys(), [first, second].sort());
    assert.deepStrictEqual(await crypto.decrypt(encrypted), SECRET);
    assert.strictEqual(this.logs.filter(l => l.includes(`Key ${first} is kept to decrypt`)).length, 1);
    this.clock += DAY;
    await crypto.getCurrentKeys();
    assert.strictEqual(this.logs.filter(l => l.includes(`Key ${first} is kept to decrypt`)).length, 1);
    // Re-encrypted: removed at the next read of the keys, by every instance
    const other = await this.newInstance({ autoRotate: 0 });
    assert.strictEqual((await crypto.reencryptStores()).complete, true);
    assert.strictEqual((await useRegistry().get<any>("keys")).reencrypted, parseInt(second, 36));
    this.clock += 61 * 1000;
    await crypto.getCurrentKeys();
    assert.deepStrictEqual(await this.storedKeys(), [second]);
    assert.ok(this.logs.some(l => l.includes(`Keys past their lifespan removed: ${first}`)));
    await assert.rejects(() => crypto.decrypt(encrypted), /Unknown key/);
    await assert.rejects(() => other.decrypt(encrypted), /Unknown key/);
    assert.deepStrictEqual(Object.keys(other.keys), [second]);
  }

  @test
  async lifespanOptions() {
    const crypto = useCrypto();
    const first = crypto.current;
    const token = await crypto.jwtSign({ sub: "u1" });
    // No lifespan: replaced keys stay
    crypto.getParameters().keyLifespan = 0;
    this.clock += 31 * DAY;
    await crypto.getCurrentKeys();
    this.clock += 300 * DAY;
    crypto.getParameters().autoRotate = 0;
    assert.strictEqual((await crypto.jwtVerify(token)).sub, "u1");
    // An application that encrypts nothing at rest removes without the command
    crypto.getParameters().keyLifespan = 1;
    crypto.getParameters().retireWithoutReencryption = true;
    this.clock += 61 * 1000;
    await assert.rejects(() => crypto.jwtVerify(token), /Unknown key/);
    assert.ok(!(await this.storedKeys()).includes(first));
    // A key named otherwise than by its creation time has no age
    crypto.keys["Legacy-1"] = newKeySet();
    assert.strictEqual(crypto.getKeyExpiration("Legacy-1"), undefined);
    assert.strictEqual(crypto.isKeyExpired("Legacy-1"), false);
    assert.deepStrictEqual(await crypto.retireKeys(), []);
    assert.deepStrictEqual(await crypto.retireKeys({ all: true, force: false }), []);
    assert.ok(this.logs.some(l => l.includes("Key Legacy-1 is kept to decrypt")));
    // The current key is unusable: nothing to rotate
    crypto.current = "missing";
    assert.strictEqual((crypto as any).isRotationDue(), false);
  }

  @test
  async reencryptStores() {
    const crypto = useCrypto();
    crypto.getParameters().autoRotate = 0;
    const ident = new Ident({ ...Ident.key("enc1", "google") } as any);
    await ident.tokens.set(SECRET);
    await Ident.getRepository().create(ident);
    const user = new User({ uuid: "u-reencrypt", displayName: "Alice" } as any);
    await user.mfa.totp.set({ secret: "JBSWY3DPEHPK3PXP" } as any);
    await User.getRepository().create(user);
    const plain = new User({ uuid: "u-plain", displayName: "Bob" } as any);
    await User.getRepository().create(plain);
    const first = crypto.current;

    // Everything already uses the current key
    let report = await crypto.reencryptStores();
    assert.deepStrictEqual(
      { ...report, scanned: undefined },
      { key: first, dryRun: false, scanned: undefined, reencrypted: 0, failed: 0, complete: true }
    );
    assert.ok(report.scanned >= 3);

    this.clock += 1000;
    await crypto.rotate();
    const second = crypto.current;
    const kid = async () => [
      (await Ident.ref(Ident.key("enc1", "google")).get()).tokens.__ciphertext.split(".")[1],
      (await User.ref("u-reencrypt").get()).mfa.totp.__ciphertext.split(".")[1]
    ];
    assert.deepStrictEqual(await kid(), [first, first]);
    // Count only
    report = await crypto.reencryptStores({ dryRun: true });
    assert.strictEqual(report.reencrypted, 2);
    assert.strictEqual(report.complete, false);
    assert.deepStrictEqual(await kid(), [first, first]);
    assert.strictEqual((await useRegistry().get<any>("keys")).reencrypted, parseInt(first, 36));
    // For real, every model
    report = await crypto.reencryptStores({ all: true });
    assert.strictEqual(report.reencrypted, 2);
    assert.strictEqual(report.failed, 0);
    assert.strictEqual(report.complete, true);
    assert.deepStrictEqual(await kid(), [second, second]);
    assert.strictEqual((await useRegistry().get<any>("keys")).reencrypted, parseInt(second, 36));
    assert.deepStrictEqual(await (await Ident.ref(Ident.key("enc1", "google")).get()).tokens.get(), SECRET);
    assert.strictEqual((await (await User.ref("u-reencrypt").get()).mfa.totp.get()).secret, "JBSWY3DPEHPK3PXP");
    assert.strictEqual((await User.ref("u-reencrypt").get()).displayName, "Alice");
    // Nothing left
    assert.strictEqual((await crypto.reencryptStores()).reencrypted, 0);
  }

  @test
  async reencryptStoresFailures() {
    const crypto = useCrypto();
    crypto.getParameters().autoRotate = 0;
    const key = Ident.key("enc2", "google");
    const ident = new Ident({ ...key } as any);
    await ident.tokens.set(SECRET);
    await Ident.getRepository().create(ident);
    this.clock += 1000;
    await crypto.rotate();
    // A record that cannot be saved
    const patch = this.stub(Ident.getRepository() as any, "patch").callsFake(async () => {
      throw new Error("Store unavailable");
    });
    let report = await crypto.reencryptStores();
    assert.strictEqual(report.failed, 1);
    assert.strictEqual(report.complete, false);
    assert.ok(
      this.logs.some(l => /Cannot save Webda\/Ident .*: Store unavailable/.test(l)),
      this.logs.join("\n")
    );
    patch.restore();
    // A value that cannot be decrypted
    const stored = await Ident.ref(key).get();
    const [header, payload, signature] = stored.tokens.__ciphertext.split(".");
    await Ident.ref(key).patch({ tokens: { __ciphertext: `${header}.${payload}.${signature.substring(2)}` } } as any);
    report = await crypto.reencryptStores();
    assert.strictEqual(report.failed, 1);
    assert.strictEqual(report.reencrypted, 0);
    assert.strictEqual(report.complete, false);
    assert.ok(
      this.logs.some(l => /Cannot re-encrypt Webda\/Ident .* tokens: /.test(l)),
      this.logs.join("\n")
    );
    assert.strictEqual((await useRegistry().get<any>("keys")).reencrypted, undefined);
    // A rotation during the run: the values may use the previous key again
    await Ident.ref(key).patch({ tokens: { __ciphertext: stored.tokens.__ciphertext } } as any);
    const encrypt = crypto.encrypt.bind(crypto);
    const stub = this.stub(crypto, "encrypt").callsFake(async (data: any) => {
      stub.restore();
      this.clock += 1000;
      await crypto.rotate();
      return encrypt(data);
    });
    report = await crypto.reencryptStores();
    assert.strictEqual(report.complete, false);
    // A store that cannot be read
    const iterate = this.stub(Ident, "iterate").callsFake(() => {
      throw new Error("Store unavailable");
    });
    report = await crypto.reencryptStores();
    assert.strictEqual(report.complete, false);
    assert.ok(this.logs.some(l => l.includes("Cannot read the Webda/Ident records: Store unavailable")));
    iterate.restore();
    // The record of the re-encryption cannot be written
    const set = this.stub(useRegistry() as any, "setAttribute").callsFake(async () => {
      throw new Error("Store unavailable");
    });
    report = await crypto.reencryptStores();
    assert.strictEqual(report.complete, true);
    assert.ok(this.logs.some(l => l.includes("The re-encryption cannot be recorded")));
    set.restore();
    // Values out of reach are left alone
    const values: any = { buffer: Buffer.from("abc"), text: "abc", none: null };
    values.loop = values;
    let deep: any = { __ciphertext: stored.tokens.__ciphertext };
    for (let i = 0; i < 10; i++) deep = { deep };
    values.deep = deep;
    assert.strictEqual(await (crypto as any).reencryptValues(stored, values, "values", report, "test"), false);
    assert.strictEqual(crypto.needsReencryption("not-a-token"), true);
  }

  @test
  async encryptedFieldReencryptsOnRead() {
    const crypto = useCrypto();
    crypto.getParameters().autoRotate = 0;
    const key = Ident.key("enc3", "google");
    const ident = new Ident({ ...key } as any);
    await ident.tokens.set(SECRET);
    await Ident.getRepository().create(ident);
    const detached = new EncryptedField();
    await detached.set(SECRET);
    this.clock += 1000;
    await crypto.rotate();
    const kid = crypto.current;
    // Read from the store: saved with the current key
    const loaded = await Ident.ref(key).get();
    assert.notStrictEqual(loaded.tokens.__ciphertext.split(".")[1], kid);
    assert.deepStrictEqual(await loaded.tokens.get(), SECRET);
    assert.strictEqual(loaded.tokens.__ciphertext.split(".")[1], kid);
    const stored = await Ident.ref(key).get();
    assert.strictEqual(stored.tokens.__ciphertext, loaded.tokens.__ciphertext);
    assert.deepStrictEqual(await stored.tokens.get(), SECRET);
    assert.strictEqual(stored.tokens.__ciphertext, loaded.tokens.__ciphertext);
    // Without a model: in memory
    assert.deepStrictEqual(await detached.get(), SECRET);
    assert.strictEqual(detached.__ciphertext.split(".")[1], kid);
    // The value is still returned when it cannot be saved
    this.clock += 1000;
    await crypto.rotate();
    this.stub(Ident.getRepository() as any, "patch").callsFake(async () => {
      throw new Error("Store unavailable");
    });
    assert.deepStrictEqual(await stored.tokens.get(), SECRET);
    assert.strictEqual(stored.tokens.__ciphertext.split(".")[1], crypto.current);
  }

  @test
  async manualRotationWithRetirement() {
    const crypto = useCrypto();
    const other = await this.newInstance();
    const key = Ident.key("enc4", "google");
    const ident = new Ident({ ...key } as any);
    await ident.tokens.set(SECRET);
    await Ident.getRepository().create(ident);
    const first = crypto.current;
    const token = await crypto.jwtSign({ sub: "u1" });
    this.clock += 1000;
    const before = this.clock;
    await crypto.rotate(true);
    // It waited for the other instances to encrypt with the new key
    assert.ok(this.clock - before >= 60 * 1000);
    assert.ok(this.logs.some(l => /Waiting \d+s for the other instances/.test(l)));
    assert.deepStrictEqual(await this.storedKeys(), [crypto.current]);
    assert.ok(this.logs.some(l => l.includes(`Keys removed: ${first}`)));
    await assert.rejects(() => crypto.jwtVerify(token), /Unknown key/);
    // The data moved to the new key before the old one went
    assert.deepStrictEqual(await (await Ident.ref(key).get()).tokens.get(), SECRET);
    // The other instance refuses the old key from its next read
    await assert.rejects(() => other.jwtVerify(token), /Unknown key/);
    assert.deepStrictEqual(Object.keys(other.keys), [crypto.current]);

    // A value that cannot be re-encrypted keeps the keys, unless forced
    const stored = await Ident.ref(key).get();
    const [header, payload, signature] = stored.tokens.__ciphertext.split(".");
    await Ident.ref(key).patch({ tokens: { __ciphertext: `${header}.${payload}.${signature.substring(2)}` } } as any);
    this.clock += 1000;
    await assert.rejects(() => crypto.rotate(true), /The previous keys are kept/);
    assert.strictEqual((await this.storedKeys()).length, 2);
    this.clock += 1000;
    const sleeps = this.clock;
    await crypto.rotate(true, true);
    assert.strictEqual(this.clock, sleeps);
    assert.deepStrictEqual(await this.storedKeys(), [crypto.current]);
    // Nothing to remove
    this.logs.length = 0;
    assert.deepStrictEqual(await crypto.retireKeys({ all: true }), []);
    this.clock += 61 * 1000;
    await crypto.rotate(true, true);
    assert.ok(this.logs.some(l => /Keys removed: \w+$/.test(l)));
  }

  @test
  async commands() {
    const crypto = useCrypto();
    crypto.getParameters().autoRotate = 0;
    const first = crypto.current;
    const key = Ident.key("enc5", "google");
    const ident = new Ident({ ...key } as any);
    await ident.tokens.set(SECRET);
    await Ident.getRepository().create(ident);
    this.clock += 1000;
    await crypto.rotate();
    const second = crypto.current;
    // Nothing is past its lifespan
    assert.strictEqual(await crypto.retireCommand(), 0);
    assert.ok(this.logs.some(l => l.includes("Keys removed: none")));
    // Not re-encrypted: kept
    assert.strictEqual(await crypto.retireCommand(true), 1);
    assert.ok(
      this.logs.some(l => l.includes(`Keys kept, run 'webda crypto reencrypt' first or use --force: ${first}`))
    );
    assert.deepStrictEqual(await this.storedKeys(), [first, second].sort());
    // Count, then re-encrypt once the other instances use the new key
    assert.strictEqual(await crypto.reencryptCommand(true), 0);
    const before = this.clock;
    assert.strictEqual(await crypto.reencryptCommand(), 0);
    assert.ok(this.clock - before >= 59 * 1000);
    assert.strictEqual(await crypto.reencryptCommand(), 0);
    assert.strictEqual(await crypto.retireCommand(true), 0);
    assert.deepStrictEqual(await this.storedKeys(), [second]);
    // A failure is an exit code
    const stored = await Ident.ref(key).get();
    this.clock += 1000;
    await crypto.rotate();
    await Ident.ref(key).patch({ tokens: { __ciphertext: stored.tokens.__ciphertext.slice(0, -2) } } as any);
    assert.strictEqual(await crypto.reencryptCommand(false, true), 1);
    assert.strictEqual(await crypto.retireCommand(true, true), 0);
    assert.deepStrictEqual(await this.storedKeys(), [crypto.current]);
  }
}

@suite
class CryptoKeysFileRotationTest extends ClockedTest {
  dir: string;
  file: string;

  async beforeEach() {
    await super.beforeEach();
    this.dir = mkdtempSync(join(tmpdir(), "webda-crypto-rotation-"));
    this.file = join(this.dir, "keys.json");
    // A keys file service must never use the registry
    for (const method of ["get", "put", "patch", "exists", "setAttribute", "removeAttribute"]) {
      this.stub(useRegistry(), <any>method).callsFake(() => {
        throw new Error(`Registry ${method} called`);
      });
    }
  }

  async afterEach() {
    await super.afterEach();
    rmSync(this.dir, { recursive: true, force: true });
  }

  /**
   * Seconds of the clock of the test
   * @param days - days to add
   * @returns the seconds
   */
  seconds(days: number = 0): number {
    return Math.floor(this.clock / 1000) + days * 86400;
  }

  @test
  async rotate() {
    writeFileSync(this.file, JSON.stringify({ current: "k1", key_k1: newKeySet(this.seconds()) }));
    const crypto = await this.newInstance({ keysFile: this.file });
    const token = await crypto.jwtSign({ sub: "u1" });
    // The service does not write the file by itself: it asks for the rotation, once
    this.clock += 31 * DAY;
    assert.strictEqual((await crypto.getCurrentKeys()).id, "k1");
    await crypto.getCurrentKeys();
    assert.strictEqual(this.logs.filter(l => l.includes("rotate it with 'webda crypto rotate'")).length, 1);
    assert.ok((await this.newInstance({ keysFile: this.file })).current === "k1");
    assert.strictEqual(this.logs.filter(l => l.includes("rotate it with 'webda crypto rotate'")).length, 2);
    // The operator does
    await crypto.rotate();
    const id = crypto.current;
    assert.strictEqual(id, this.seconds().toString(36));
    const content = JSON.parse(readFileSync(this.file, "utf-8"));
    assert.strictEqual(content.current, id);
    assert.deepStrictEqual(Object.keys(content).sort(), ["current", "key_k1", `key_${id}`].sort());
    assert.strictEqual(content[`key_${id}`].created, this.seconds());
    assert.deepStrictEqual(readdirSync(this.dir), ["keys.json"]);
    assert.strictEqual((await crypto.jwtVerify(token)).sub, "u1");
    assert.strictEqual((await crypto.jwtVerify(await crypto.jwtSign({ sub: "u2" }))).sub, "u2");
    // The replaced key ends its lifespan, and stays in the file until its data is re-encrypted
    this.clock += 31 * DAY;
    await assert.rejects(() => crypto.jwtVerify(token), /Unknown key/);
    assert.deepStrictEqual(await crypto.retireKeys(), []);
    assert.strictEqual((await crypto.reencryptStores()).complete, true);
    assert.strictEqual(JSON.parse(readFileSync(this.file, "utf-8")).reencrypted, content[`key_${id}`].created);
    assert.deepStrictEqual(await crypto.retireKeys(), ["k1"]);
    assert.deepStrictEqual(Object.keys(JSON.parse(readFileSync(this.file, "utf-8"))).sort(), [
      "current",
      `key_${id}`,
      "reencrypted"
    ]);
    assert.deepStrictEqual(Object.keys(crypto.keys), [id]);
    // Immediate removal of the previous keys
    this.clock += 1000;
    await crypto.rotate(true, true);
    assert.deepStrictEqual(Object.keys(crypto.keys), [crypto.current]);
    assert.notStrictEqual(crypto.current, id);
  }

  @test
  async keysWithoutCreationTime() {
    writeFileSync(this.file, JSON.stringify({ current: "k2", key_k1: newKeySet(), key_k2: newKeySet() }));
    const crypto = await this.newInstance({ keysFile: this.file });
    const token = jwt.sign({ sub: "u1" }, crypto.keys.k1.symetric, { keyid: "Sk1" });
    this.clock += 400 * DAY;
    // Named by the operator: no age, never rotated, never expired, never reported re-encrypted
    assert.strictEqual((await crypto.jwtVerify(token)).sub, "u1");
    assert.strictEqual(this.logs.length, 0);
    assert.strictEqual((await crypto.reencryptStores()).complete, true);
    assert.ok(this.logs.some(l => l.includes("The current key has no creation time")));
    assert.strictEqual(await crypto.retireCommand(true), 1);
    assert.strictEqual(await crypto.checkKey("unknown"), false);
    const before = this.clock;
    assert.strictEqual(await crypto.reencryptCommand(), 0);
    assert.strictEqual(this.clock, before);
  }

  @test
  async invalidFiles() {
    writeFileSync(this.file, JSON.stringify({ current: "k1", key_k1: { ...newKeySet(), created: "yesterday" } }));
    await assert.rejects(() => this.newInstance({ keysFile: this.file }), /key_k1.created must be a number of seconds/);
    writeFileSync(this.file, JSON.stringify({ current: "k1", key_k1: newKeySet(this.seconds()) }));
    const crypto: any = await this.newInstance({ keysFile: this.file });
    // The file cannot be replaced: nothing is left behind, the keys are unchanged
    await assert.rejects(
      () =>
        crypto.updateKeysFile(() => {
          rmSync(this.file);
          mkdirSync(this.file);
          writeFileSync(join(this.file, "content"), "");
        }),
      /Cannot write keysFile .*Change it where the file is managed/
    );
    assert.deepStrictEqual(readdirSync(this.dir), ["keys.json"]);
    assert.deepStrictEqual(Object.keys(crypto.keys), ["k1"]);
    // The record of the re-encryption is not written either
    crypto.keysFileSignature = "same";
    this.stub(crypto, "refreshKeysFile").callsFake(async () => true);
    await crypto.setReencrypted(1);
    assert.ok(this.logs.some(l => l.includes("The re-encryption cannot be recorded")));
  }
}
