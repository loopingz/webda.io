import { suite, test } from "@webda/test";
import * as assert from "assert";
import jwt from "jsonwebtoken";
import { createCipheriv, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CryptoService,
  KEYS_MIGRATION_ENV,
  KEYS_PREVIOUS_SECRET_ENV,
  KEYS_SECRET_ENV,
  useCrypto
} from "./cryptoservice.service.js";
import { CryptoServiceParameters } from "./icryptoservice.js";
import { WebdaApplicationTest } from "../test/application.js";
import { useCore } from "../core/hooks.js";
import { useRegistry } from "../models/registry.model.js";
import { EncryptedField } from "../models/encrypted.model.js";
import { Ident } from "../models/ident.model.js";
import { User } from "../models/user.model.js";
import { CookieOptions } from "../session/cookie.js";
import { sealContinuationToken, unsealContinuationToken } from "../models/permissions.js";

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
    this.clearStores();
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
   * Remove the records holding encrypted values
   */
  clearStores() {
    for (const model of [Ident, User]) {
      let repository: any = model.getRepository();
      while (!repository.storage && repository.repository) repository = repository.repository;
      repository.storage.clear();
    }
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
    return (await this.newService(params, skew)).init();
  }

  /**
   * An instance of the application that is not started
   * @param params - its parameters
   * @param skew - milliseconds its clock is ahead
   * @returns the service
   */
  async newService(params: any = {}, skew: number = 0): Promise<CryptoService> {
    const service = this.clocked(
      new CryptoService("Crypto", new CryptoServiceParameters().load({ type: "Webda/CryptoService", ...params })),
      skew
    );
    await service.resolve();
    return service;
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
    assert.strictEqual(params.retireWithoutReencryption, false);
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
    await a.rotate();
    const counter = this.countReads();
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
    counter.reads = 1;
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
    await assert.rejects(() => empty.retireCommand(), /The stored keys cannot be read/);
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

    // A key that cannot be removed completely is removed later
    crypto.getParameters().retireWithoutReencryption = true;
    const remove = this.stub(registry, "removeAttribute").callsFake(async () => {
      throw new Error("Store unavailable");
    });
    this.clock += 31 * DAY;
    await crypto.getCurrentKeys();
    assert.ok(this.logs.some(l => l.includes("Cannot maintain the keys, keeping the loaded ones: Store unavailable")));
    assert.ok((await this.storedKeys()).includes(first));
    // It reads nothing anymore meanwhile
    this.clock += 61 * 1000;
    await crypto.getCurrentKeys();
    assert.ok(!Object.keys(crypto.keys).includes(first));
    remove.restore();
    this.clock += 61 * 1000;
    await crypto.getCurrentKeys();
    assert.ok(!(await this.storedKeys()).includes(first));
  }

  @test
  async encryptionStopsWithoutTheStoredKeys() {
    const crypto = useCrypto();
    const other = await this.newInstance();
    const first = crypto.current;
    const value = await other.encrypt(SECRET);
    const token = await other.jwtSign({ sub: "u1" });
    let available = false;
    const load = (other as any).load.bind(other);
    const reads = this.stub(other as any, "load").callsFake(async () => available && load());
    // One failed read changes nothing
    this.clock += 61 * 1000;
    assert.ok((await other.encrypt(SECRET)).startsWith(`v2.${first}.`));
    // It is tried again before the next period
    this.clock += 16 * 1000;
    await other.encrypt(SECRET);
    assert.strictEqual(reads.callCount, 2);
    // Meanwhile the key is replaced and removed: no value is lost
    await crypto.rotate(true, true);
    this.clock += 60 * 1000;
    await assert.rejects(
      () => other.encrypt(SECRET),
      new RegExp(`the stored keys could not be read for 120s, key ${first} may have been removed`)
    );
    await assert.rejects(
      () => other.encrypt(SECRET, "context", {}),
      (err: any) => err.getResponseCode() === 503
    );
    // Reading goes on, and what lives for minutes
    assert.deepStrictEqual(await other.decrypt(value), SECRET);
    const cookie = await other.encrypt(SECRET, "cookie", { shortLived: true });
    assert.deepStrictEqual(await other.decrypt(cookie, "cookie"), SECRET);
    assert.strictEqual(await other.hmacVerify("data", await other.hmac("data")), true);
    assert.strictEqual((await other.jwtVerify(token)).sub, "u1");
    assert.ok(await other.jwtSign({ sub: "u2" }));
    // Back, also for the calls made during the read
    available = true;
    this.clock += 16 * 1000;
    const values = await Promise.all([1, 2, 3].map(() => other.encrypt(SECRET)));
    for (const encrypted of values) {
      assert.deepStrictEqual(await crypto.decrypt(encrypted), SECRET);
    }
    // The commands wait twice longer than that before they remove a key
    const before = this.clock;
    await crypto.rotate(true);
    assert.ok(this.clock - before >= 240 * 1000);
  }

  @test
  async continuationTokensDoNotNeedTheRegistry() {
    const crypto = useCrypto();
    const get = this.stub(useRegistry() as any, "get").callsFake(async () => {
      throw new Error("Store unavailable");
    });
    this.clock += 600 * 1000;
    await assert.rejects(() => crypto.encrypt(SECRET), /the stored keys could not be read/);
    const binding = { model: "Webda/Ident", query: "", user: "u1" } as any;
    const token = await sealContinuationToken("next", binding);
    assert.strictEqual(await unsealContinuationToken(token, binding), "next");
    get.restore();
  }

  @test
  async aReplacedKeyEncryptsNoStoredData() {
    const crypto = useCrypto();
    const first = crypto.current;
    process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
    process.env[KEYS_PREVIOUS_SECRET_ENV] = randomBytes(32).toString("base64");
    process.env[KEYS_MIGRATION_ENV] = "true";
    try {
      const both = await this.newInstance();
      delete process.env[KEYS_MIGRATION_ENV];
      // Another instance was not given the secret that wraps the next key
      const other = await this.newInstance();
      const unwrap = (other as any).unwrapSecret.bind(other);
      this.stub(other as any, "unwrapSecret").callsFake(async (name: string, id: string, data: string) => {
        if (id !== first) throw new Error("Wrong key or altered data");
        return unwrap(name, id, data);
      });
      this.clock += 1000;
      await both.rotate();
      this.clock += 61 * 1000;
      assert.ok((await other.encrypt(SECRET)).startsWith(`v2.${first}.`));
      // Its key is about to be removed: it is told before
      const waits: number[] = [];
      (both as any).sleep.restore();
      this.stub(both as any, "sleep").callsFake(async (ms: number) => {
        waits.push(ms);
        this.clock += 61 * 1000;
        await assert.rejects(
          () => other.encrypt(SECRET),
          /was replaced by a newer key that this instance does not accept/
        );
        assert.ok(await other.encrypt(SECRET, "cookie", { shortLived: true }));
        this.clock += Math.max(ms - 61 * 1000, 0);
      });
      assert.strictEqual(await both.reencryptCommand(), 0);
      // Since it was told, not since the key was created
      assert.ok(waits[0] >= 240 * 1000);
      waits.length = 0;
      assert.strictEqual(await both.reencryptCommand(), 0);
      assert.deepStrictEqual(waits, []);
      assert.strictEqual(await both.retireCommand(true), 0);
      await assert.rejects(() => other.encrypt(SECRET), /Cannot encrypt/);
    } finally {
      for (const name of [KEYS_SECRET_ENV, KEYS_PREVIOUS_SECRET_ENV, KEYS_MIGRATION_ENV]) delete process.env[name];
    }
  }

  @test
  async aDamagedCurrentKeyIsRepairedByARotation() {
    process.env[KEYS_SECRET_ENV] = randomBytes(32).toString("base64");
    process.env[KEYS_MIGRATION_ENV] = "true";
    try {
      const crypto = await this.newInstance();
      delete process.env[KEYS_MIGRATION_ENV];
      const first = crypto.current;
      this.clock += 1000;
      await crypto.rotate();
      const damaged = crypto.current;
      assert.strictEqual(await crypto.reencryptCommand(), 0);
      const { wrapped } = (await useRegistry().get<any>("keys"))[`key_${first}`];
      await useRegistry().patch("keys", { [`key_${damaged}`]: { wrapped } } as any);
      await crypto.load();
      const started = await this.newInstance();
      for (const instance of [crypto, started]) {
        assert.strictEqual(instance.current, first);
        assert.ok(await instance.encrypt(SECRET, "cookie", { shortLived: true }));
        await assert.rejects(
          () => instance.encrypt(SECRET),
          (err: any) => err.getResponseCode() === 503 && /damaged.*webda crypto rotate/.test(err.message)
        );
      }
      await started.rotate();
      assert.ok(parseInt(started.current, 36) > parseInt(damaged, 36));
      const value = await started.encrypt(SECRET);
      this.clock += 61 * 1000;
      assert.deepStrictEqual(await crypto.decrypt(value), SECRET);
      assert.ok((await crypto.encrypt(SECRET)).startsWith(`v2.${started.current}.`));
    } finally {
      for (const name of [KEYS_SECRET_ENV, KEYS_MIGRATION_ENV]) delete process.env[name];
    }
  }

  @test
  async aNewerAnnouncementIsKept() {
    const crypto: any = useCrypto();
    const created = parseInt(crypto.current, 36);
    const newer = { created: created + 10, at: created };
    await useRegistry().setAttribute("keys", "replacing", newer);
    assert.strictEqual(await crypto.announceReplacement(created), created);
    assert.deepStrictEqual((await useRegistry().get<any>("keys")).replacing, newer);
    await assert.rejects(() => crypto.encrypt(SECRET), /was replaced by a newer key/);
    await crypto.announceReplacement(created + 20);
    assert.strictEqual((await useRegistry().get<any>("keys")).replacing.created, created + 20);
  }

  @test
  async aRotationNeverOverwritesAStoredKey() {
    const crypto: any = useCrypto();
    const { current } = crypto;
    const age = parseInt(current, 36) + 10;
    const id = age.toString(36);
    const key = newKeySet(age);
    await useRegistry().patch("keys", { [`key_${id}`]: key } as any);
    this.stub(crypto, "getNextId").callsFake(() => ({ age, id }));
    assert.strictEqual(await crypto.createKey(), false);
    const stored = await useRegistry().get<any>("keys");
    assert.strictEqual(stored.current, current);
    assert.strictEqual(stored[`key_${id}`].symetric, key.symetric);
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
      {
        key: first,
        dryRun: false,
        scanned: undefined,
        reencrypted: 0,
        failed: 0,
        failures: [],
        keys: { [first]: 2 },
        complete: true
      }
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
    // For real
    report = await crypto.reencryptStores();
    assert.deepStrictEqual(report.keys, { [first]: 2 });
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
    const replace = this.stub(Ident.getRepository() as any, "compareAndSet").callsFake(async () => {
      throw new Error("Store unavailable");
    });
    let report = await crypto.reencryptStores();
    assert.strictEqual(report.failed, 1);
    assert.strictEqual(report.complete, false);
    assert.ok(
      this.logs.some(l => /Cannot re-encrypt Webda\/Ident .* tokens: Store unavailable/.test(l)),
      this.logs.join("\n")
    );
    replace.restore();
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
    const stub = this.stub(crypto, "encrypt").callsFake(async (data: any, context?: string) => {
      stub.restore();
      this.clock += 1000;
      await crypto.rotate();
      return encrypt(data, context);
    });
    report = await crypto.reencryptStores();
    assert.strictEqual(report.complete, false);
    // A store that cannot be read
    const iterate = this.stub(Ident, "iterate").callsFake(() => {
      throw new Error("Store unavailable");
    });
    report = await crypto.reencryptStores();
    assert.strictEqual(report.complete, false);
    assert.ok(this.logs.some(l => l.includes("Cannot re-encrypt Webda/Ident: Store unavailable")));
    iterate.restore();
    // The record of the re-encryption cannot be written
    const set = this.stub(useRegistry() as any, "setAttribute").callsFake(async () => {
      throw new Error("Store unavailable");
    });
    report = await crypto.reencryptStores();
    assert.strictEqual(report.complete, true);
    assert.ok(this.logs.some(l => l.includes("The re-encryption cannot be recorded")));
    set.restore();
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
    this.stub(Ident.getRepository() as any, "compareAndSet").callsFake(async () => {
      throw new Error("Store unavailable");
    });
    assert.deepStrictEqual(await stored.tokens.get(), SECRET);
    assert.strictEqual(stored.tokens.__ciphertext.split(".")[1], kid);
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
    assert.ok(this.clock - before >= 240 * 1000);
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
    assert.ok(this.clock - before >= 239 * 1000);
    assert.strictEqual(await crypto.reencryptCommand(), 0);
    assert.strictEqual(await crypto.retireCommand(true), 0);
    assert.deepStrictEqual(await this.storedKeys(), [second]);
    // A failure is an exit code
    const stored = await Ident.ref(key).get();
    this.clock += 1000;
    await crypto.rotate();
    await Ident.ref(key).patch({ tokens: { __ciphertext: stored.tokens.__ciphertext.slice(0, -2) } } as any);
    assert.strictEqual(await crypto.reencryptCommand(false), 1);
    assert.strictEqual(await crypto.retireCommand(true, true), 0);
    assert.deepStrictEqual(await this.storedKeys(), [crypto.current]);
  }
}

@suite
class CryptoConcurrentWritesTest extends ClockedTest {
  /**
   * Store an ident with tokens encrypted with a key that is then replaced
   * @param uid - the provider uid
   * @returns its key
   */
  async staleIdent(uid: string) {
    const crypto = useCrypto();
    crypto.getParameters().autoRotate = 0;
    const key = Ident.key(uid, "google");
    const ident = new Ident({ ...key } as any);
    await ident.tokens.set(SECRET);
    await Ident.getRepository().create(ident);
    this.clock += 1000;
    await crypto.rotate();
    return key;
  }

  /**
   * Encrypt a value with the current key
   * @param value - the value
   * @param key - optional Ident key to bind the field context
   * @returns the stored attribute
   */
  async encrypted(value: any, key?: any) {
    const field = key ? new Ident({ ...key } as any).tokens : new EncryptedField();
    await field.set(value);
    return { __ciphertext: field.__ciphertext };
  }

  @test
  async readKeepsNewerValue() {
    const key = await this.staleIdent("race1");
    const reader = await Ident.ref(key).get();
    await Ident.ref(key).patch({ tokens: await this.encrypted("newer", key) } as any);
    const read = reader.tokens.__ciphertext;
    assert.deepStrictEqual(await reader.tokens.get(), SECRET);
    assert.strictEqual(await (await Ident.ref(key).get()).tokens.get(), "newer");
    // The object read is left as it was
    assert.strictEqual(reader.tokens.__ciphertext, read);
  }

  @test
  async readKeepsClearedValue() {
    const key = await this.staleIdent("race2");
    const reader = await Ident.ref(key).get();
    await Ident.ref(key).patch({ tokens: {} } as any);
    assert.deepStrictEqual(await reader.tokens.get(), SECRET);
    assert.strictEqual((await Ident.ref(key).get()).tokens.isSet(), false);
    // Nor is a deleted record created again
    const other = await this.staleIdent("race3");
    const deleted = await Ident.ref(other).get();
    await Ident.ref(other).delete();
    assert.deepStrictEqual(await deleted.tokens.get(), SECRET);
    assert.strictEqual(await Ident.ref(other).exists(), false);
  }

  @test
  async readKeepsValueSetMeanwhile() {
    const key = await this.staleIdent("race4");
    const ident = await Ident.ref(key).get();
    const reading = ident.tokens.get();
    ident.tokens.__ciphertext = "set-meanwhile";
    assert.deepStrictEqual(await reading, SECRET);
    assert.strictEqual(ident.tokens.__ciphertext, "set-meanwhile");
    const detached = new EncryptedField();
    detached.__ciphertext = (await this.encrypted(SECRET)).__ciphertext;
    this.clock += 1000;
    await useCrypto().rotate();
    const read = detached.get();
    detached.clear();
    assert.deepStrictEqual(await read, SECRET);
    assert.strictEqual(detached.isSet(), false);
  }

  @test
  async readNeverFailsNorWritesWithoutConditionalWrite() {
    const key = await this.staleIdent("race5");
    const repository: any = Ident.getRepository();
    const stored = async () => (await Ident.ref(key).get()).tokens.__ciphertext;
    const before = await stored();
    const patch = this.stub(repository, "patch").callsFake(async () => {
      throw new Error("Unconditional write");
    });
    // A store that cannot replace the value atomically, one that fails, a key that cannot encrypt
    const replace = this.stub(repository, "compareAndSet").callsFake(async () => undefined);
    assert.deepStrictEqual(await (await Ident.ref(key).get()).tokens.get(), SECRET);
    replace.callsFake(async () => {
      throw new Error("Store unavailable");
    });
    assert.deepStrictEqual(await (await Ident.ref(key).get()).tokens.get(), SECRET);
    replace.restore();
    const encrypt = this.stub(useCrypto(), "encrypt").callsFake(async () => {
      throw new Error("No keys");
    });
    assert.deepStrictEqual(await (await Ident.ref(key).get()).tokens.get(), SECRET);
    encrypt.restore();
    assert.strictEqual(await stored(), before);
    patch.restore();
  }

  @test
  async commandKeepsNewerValues() {
    const key = await this.staleIdent("race6");
    const repository: any = Ident.getRepository();
    const replace = repository.compareAndSet.bind(repository);
    const newer = await this.encrypted("newer", key);
    // The value changes between the read and the write of the command
    const stub = this.stub(repository, "compareAndSet").callsFake(async (...args: any[]) => {
      stub.restore();
      await Ident.ref(key).patch({ tokens: newer } as any);
      return replace(...args);
    });
    const report = await useCrypto().reencryptStores();
    assert.strictEqual(report.complete, true);
    assert.strictEqual(report.failed, 0);
    assert.strictEqual(useCrypto().needsReencryption((await Ident.ref(key).get()).tokens.__ciphertext), false);
    assert.strictEqual(await (await Ident.ref(key).get()).tokens.get(), "newer");
  }

  @test
  async commandKeepsTheOtherValuesOfAnAttribute() {
    const crypto = useCrypto();
    crypto.getParameters().autoRotate = 0;
    const user = new User({ uuid: "race7", displayName: "Alice" } as any);
    await user.mfa.totp.set({ secret: "JBSWY3DPEHPK3PXP" } as any);
    await User.getRepository().create(user);
    this.clock += 1000;
    await crypto.rotate();
    const repository: any = User.getRepository();
    const replace = repository.compareAndSet.bind(repository);
    const stub = this.stub(repository, "compareAndSet").callsFake(async (...args: any[]) => {
      stub.restore();
      const other = await User.ref("race7").get();
      await other.mfa.getFactor("sms").data.set("+1555" as any);
      await User.ref("race7").patch({ mfa: other.mfa } as any);
      return replace(...args);
    });
    assert.strictEqual((await crypto.reencryptStores()).complete, true);
    const stored = await User.ref("race7").get();
    assert.strictEqual(await stored.mfa.getFactor("sms").data.get(), "+1555");
    assert.strictEqual((await stored.mfa.totp.get()).secret, "JBSWY3DPEHPK3PXP");
    assert.strictEqual(crypto.needsReencryption(stored.mfa.totp.__ciphertext), false);
  }

  @test
  async commandReportsWhatItCannotReplace() {
    const crypto = useCrypto();
    const key = await this.staleIdent("race8");
    const repository: any = Ident.getRepository();
    const uid = JSON.stringify((await Ident.ref(key).get()).getPrimaryKey());
    const replace = this.stub(repository, "compareAndSet").callsFake(async () => undefined);
    let report = await crypto.reencryptStores();
    assert.strictEqual(report.complete, false);
    assert.strictEqual(report.reencrypted, 0);
    assert.deepStrictEqual(report.failures, [
      { model: "Webda/Ident", key: uid, path: "tokens", reason: "the store cannot replace a value atomically" }
    ]);
    replace.callsFake(async () => {
      throw new Error("Store unavailable");
    });
    report = await crypto.reencryptStores();
    assert.strictEqual(report.failures[0].reason, "Store unavailable");
    // Changed at each attempt
    let writes = 0;
    replace.callsFake(async () => {
      writes++;
      return false;
    });
    report = await crypto.reencryptStores();
    assert.strictEqual(writes, 3);
    assert.strictEqual(report.failures[0].reason, "changed during each attempt");
    // Gone, or stored under another key than the one it declares
    replace.callsFake(async () => {
      await Ident.ref(key).delete();
      return false;
    });
    report = await crypto.reencryptStores();
    assert.strictEqual(report.complete, false);
    assert.match(report.failures[0].reason, /not found/i);
    replace.restore();
    assert.strictEqual((await crypto.reencryptStores()).complete, true);
  }

  @test
  async valuesAtAnyDepthAndInAnyModel() {
    const crypto = useCrypto();
    crypto.getParameters().autoRotate = 0;
    let deep: any = await this.encrypted("deep");
    for (let i = 0; i < 12; i++) deep = i % 2 ? [deep] : { deep };
    await Ident.getRepository().create(new Ident({ ...Ident.key("deep", "google"), __profile: deep } as any));
    // A model that holds no behavior
    await useRegistry().put("other-values", { hidden: await this.encrypted("hidden") });
    this.clock += 1000;
    await crypto.rotate();
    const report = await crypto.reencryptStores();
    assert.strictEqual(report.reencrypted, 2);
    assert.deepStrictEqual(report.failures, []);
    assert.strictEqual(report.complete, true);
    let value: any = (await Ident.ref(Ident.key("deep", "google")).get()).__profile;
    while (!value.__ciphertext) value = Array.isArray(value) ? value[0] : value.deep;
    assert.strictEqual(crypto.needsReencryption(value.__ciphertext), false);
    assert.strictEqual(await crypto.decrypt(value.__ciphertext), "deep");
    const hidden = (await useRegistry().get<any>("other-values")).hidden.__ciphertext;
    assert.strictEqual(await crypto.decrypt(hidden), "hidden");
    await useRegistry().delete("other-values");
  }

  @test
  async unreadableValuesAreListed() {
    const crypto = useCrypto();
    const key = await this.staleIdent("list1");
    const stored = (await Ident.ref(key).get()).tokens.__ciphertext;
    // Not a value of the service, and the value of an unknown key
    await Ident.ref(key).patch({ tokens: { __ciphertext: { plain: "clear" } } } as any);
    let report = await crypto.reencryptStores();
    assert.strictEqual(report.complete, false);
    assert.strictEqual(report.failures[0].reason, "not an encrypted value");
    await Ident.ref(key).patch({ tokens: { __ciphertext: "clear-value" } } as any);
    report = await crypto.reencryptStores();
    assert.strictEqual(report.failed, 1);
    assert.strictEqual(report.failures[0].model, "Webda/Ident");
    assert.strictEqual(report.failures[0].path, "tokens");
    assert.ok(!JSON.stringify([report, this.logs]).includes("clear-value"));
    // Content that is not the JSON encrypt() stores: its text is not in the report
    const decrypt = this.stub(crypto, "decrypt").callsFake(async () => JSON.parse("clear-text"));
    report = await crypto.reencryptStores();
    assert.strictEqual(report.failures[0].reason, "invalid content");
    decrypt.restore();
    // The list is bounded, the count is not
    const many: any = { reencrypted: 0, failed: 0, failures: [] };
    for (let i = 0; i < 120; i++) (crypto as any).reportFailure(many, { model: "Test", reason: "test" });
    assert.strictEqual(many.failed, 120);
    assert.strictEqual(many.failures.length, 100);
    await Ident.ref(key).patch({ tokens: { __ciphertext: stored } } as any);
  }

  @test
  async failuresOfARecordAreCountedOnce() {
    const crypto = useCrypto();
    const key = await this.staleIdent("once1");
    const stored = await Ident.ref(key).get();
    const profile = {
      object: { __ciphertext: { plain: "clear" } },
      text: { __ciphertext: "clear-value" },
      noKey: { __ciphertext: "eyJhbGciOiJIUzI1NiJ9.e30.x" },
      cleared: { __ciphertext: null }
    };
    await Ident.ref(key).patch({ __profile: profile } as any);
    const repository: any = Ident.getRepository();
    // The good value changes once: the record is read twice
    const stub = this.stub(repository, "compareAndSet").callsFake(async (...args: any[]) => {
      stub.restore();
      await Ident.ref(key).patch({ tokens: { __ciphertext: stored.tokens.__ciphertext }, name: "x" } as any);
      return false;
    });
    const report = await crypto.reencryptStores();
    assert.strictEqual(report.reencrypted, 1);
    assert.strictEqual(report.failed, 3);
    assert.deepStrictEqual(report.failures.map(f => f.path).sort(), [
      "__profile.noKey",
      "__profile.object",
      "__profile.text"
    ]);
    assert.strictEqual(report.keys.unknown, 2);
  }

  @test
  async rowsNoModelReachesBlockCompletion() {
    const crypto = useCrypto();
    const key = await this.staleIdent("raw1");
    const value = (await Ident.ref(key).get()).tokens.__ciphertext;
    await Ident.ref(key).delete();
    let repository: any = Ident.getRepository();
    while (!repository.storage && repository.repository) repository = repository.repository;
    // Rows of a model the application does not have anymore, and a row that is not JSON
    repository.storage.set("removed", JSON.stringify({ __type: "App/Removed", secret: { __ciphertext: value } }));
    let report = await crypto.reencryptStores();
    assert.strictEqual(report.complete, false);
    assert.strictEqual(report.failures.length, 1);
    assert.strictEqual(report.failures[0].key, "removed");
    assert.strictEqual((await useRegistry().get<any>("keys")).reencrypted, undefined);
    repository.storage.delete("removed");
    const store: any = Object.values(useCore().getServices()).find((s: any) => s.getName?.() === "AuthStore");
    const pages = this.stub(store, "rawPages").callsFake(async (table: string) => ({
      rows: [{ table, key: "broken", data: {}, unreadable: true }]
    }));
    report = await crypto.reencryptStores();
    assert.strictEqual(report.failures[0].reason, "the stored row cannot be read");
    pages.callsFake(async () => {
      throw new Error("Store unavailable");
    });
    report = await crypto.reencryptStores();
    assert.strictEqual(report.failures[0].reason, "Store unavailable");
    pages.restore();
    assert.strictEqual((await crypto.reencryptStores()).complete, true);
  }

  @test
  async lateWritesAreFoundByAnotherPass() {
    const crypto = useCrypto();
    const key = await this.staleIdent("late1");
    const late = await Ident.ref(key).get();
    // A request that read the record before the command saves it while the command settles
    const { sleep } = crypto as any;
    let slept = 0;
    sleep.callsFake(async (ms: number) => {
      slept++;
      this.clock += ms;
      if (slept === 1) await Ident.ref(key).patch({ tokens: { __ciphertext: late.tokens.__ciphertext } } as any);
    });
    const report = await crypto.reencryptStores({ settle: 1000 });
    assert.strictEqual(report.complete, true);
    assert.strictEqual(report.reencrypted, 2);
    assert.strictEqual(crypto.needsReencryption((await Ident.ref(key).get()).tokens.__ciphertext), false);
    // One that never stops
    this.clock += 1000;
    await crypto.rotate();
    sleep.callsFake(async () => {
      await Ident.ref(key).patch({ tokens: { __ciphertext: late.tokens.__ciphertext } } as any);
    });
    const endless = await crypto.reencryptStores({ settle: 1000 });
    assert.strictEqual(endless.complete, false);
    assert.ok(this.logs.some(l => l.includes("still written with a previous key")));
  }

  @test
  async forcedRemovalSaysWhatIsLost() {
    const crypto = useCrypto();
    await this.staleIdent("force1");
    assert.strictEqual(await crypto.retireCommand(true, true), 0);
    assert.ok(
      this.logs.some(l => /WARN 1 stored values? .*cannot be read anymore/.test(l)),
      this.logs.join("\n")
    );
    // They cannot be counted: still removed
    this.logs.length = 0;
    this.clock += 1000;
    this.stub(crypto, "reencryptStores").callsFake(async () => {
      throw new Error("Store unavailable");
    });
    await crypto.rotate(true, true);
    assert.ok(this.logs.some(l => l.includes("Cannot count the values")));
    assert.deepStrictEqual(await this.storedKeys(), [crypto.current]);
  }
}

@suite
class CryptoSharedRegistryTest extends ClockedTest {
  /**
   * Make the registry answer after a delay
   * @param delay - milliseconds of a call
   */
  slowRegistry(delay: () => number) {
    let repository: any = useRegistry().getRepository();
    while (!repository.storage && repository.repository) repository = repository.repository;
    for (const method of ["get", "exists", "create", "patch"]) {
      const call = repository[method].bind(repository);
      this.stub(repository, method).callsFake(async (...args: any[]) => {
        await new Promise(done => setTimeout(done, delay()));
        const result = await call(...args);
        await new Promise(done => setTimeout(done, delay()));
        return result;
      });
    }
  }

  @test
  async concurrentFirstStartsShareOneKeySet() {
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) % 12;
    this.slowRegistry(random);
    for (let round = 0; round < 10; round++) {
      await useRegistry().delete("keys");
      const instances = await Promise.all([1, 2, 3].map(() => this.newInstance()));
      const secrets = new Set(instances.map(i => i.keys[i.current].symetric));
      assert.strictEqual(secrets.size, 1, `round ${round}`);
      assert.deepStrictEqual(await this.storedKeys(), [instances[0].current]);
      const value = await instances[1].encrypt("shared");
      for (const instance of instances) assert.strictEqual(await instance.decrypt(value), "shared");
    }
  }

  @test
  async tokensWaitForTheReload() {
    const a = useCrypto();
    const b = await this.newInstance();
    this.clock += 1000;
    await a.rotate();
    const token = await a.jwtSign({ sub: "u1" });
    this.slowRegistry(() => 10);
    const counter = this.countReads();
    const results = await Promise.all(Array.from({ length: 10 }, () => b.jwtVerify(token).catch(err => err)));
    assert.deepStrictEqual(
      results.map(r => r.sub),
      Array(10).fill("u1")
    );
    assert.strictEqual(counter.reads, 1);
    // Also while the periodic read is in progress
    this.clock += 61 * 1000;
    await a.rotate();
    const next = await a.jwtSign({ sub: "u2" });
    const more = await Promise.all(Array.from({ length: 10 }, () => b.jwtVerify(next).catch(err => err)));
    assert.deepStrictEqual(
      more.map(r => r.sub),
      Array(10).fill("u2")
    );
    // Forged ids stay bounded
    const reads = counter.reads;
    const forged = (i: number) => (Math.floor(this.clock / 1000) + i).toString(36);
    await Promise.all(Array.from({ length: 50 }, (_, i) => b.checkKey(forged(i + 1))));
    assert.ok(counter.reads - reads <= 1);
  }

  @test
  async anOlderReadNeverReplacesNewerKeys() {
    const crypto: any = useCrypto();
    const old = JSON.parse(JSON.stringify(await useRegistry().get("keys")));
    let answer: (value: any) => void;
    const get = this.stub(useRegistry() as any, "get").callsFake(() => new Promise(done => (answer = done)));
    const slow = crypto.load();
    get.restore();
    this.clock += 1000;
    await crypto.rotate();
    const { current } = crypto;
    answer!(old);
    assert.strictEqual(await slow, true);
    assert.strictEqual(crypto.current, current);
    assert.ok(crypto.keys[current]);
  }

  @test
  async jwksOnlyInstanceLearnsRotations() {
    const a = useCrypto();
    const b = await this.newInstance({ url: "/jwks" });
    const removed = a.current;
    this.clock += 1000;
    await a.rotate(true, true);
    this.clock += 3600 * 1000;
    const serve = async () => {
      let content: any;
      await b.serveJWKS({ setHeader: () => {}, write: (value: any) => (content = value) } as any);
      return content.keys.map((k: any) => k.kid);
    };
    this.slowRegistry(() => 5);
    // Concurrent requests all wait for the read
    for (const kids of await Promise.all([serve(), serve(), serve()])) {
      assert.deepStrictEqual(kids, [`A${a.current}`]);
      assert.ok(!kids.includes(`A${removed}`));
    }
  }

  @test
  async newAsymmetricKeyIsPublishedBeforeItSigns() {
    const a = useCrypto();
    const first = a.current;
    const kid = async () => a.getJWTHeader(await a.jwtSign({ sub: "u1" }, { algorithm: "RS256" })).kid;
    this.clock += 1000;
    await a.rotate();
    const second = a.current;
    assert.deepStrictEqual(
      a
        .getJWKS()
        .keys.map(k => k.kid)
        .sort(),
      [`A${first}`, `A${second}`].sort()
    );
    // The verifiers and the instances serving the JWKS do not know the new key yet
    assert.strictEqual(await kid(), `A${first}`);
    this.clock += (a.getParameters().keysRefresh + a.getJWKSMaxAge() + 1) * 1000;
    assert.strictEqual(await kid(), `A${second}`);
    // A previous key of another type cannot sign: the new one does at once
    this.clock += 1000;
    a.getParameters().asymetricType = "ec";
    Object.assign(a.getParameters().asymetricOptions, { namedCurve: "P-256" });
    await a.rotate();
    assert.strictEqual(a.getJWTHeader(await a.jwtSign({}, { algorithm: "ES256" })).kid, `A${a.current}`);
    // Neither can a removed one
    a.getParameters().asymetricType = "rsa";
    delete a.getParameters().asymetricOptions.namedCurve;
    this.clock += 1000;
    await a.rotate(true, true);
    assert.strictEqual(await kid(), `A${a.current}`);
  }

  @test
  async registryFailuresAreLogged() {
    const crypto = useCrypto();
    this.stub(useRegistry() as any, "get").callsFake(async () => {
      throw new Error("Store unavailable");
    });
    this.clock += 61 * 1000;
    await crypto.getCurrentKeys();
    assert.ok(this.logs.some(l => /WARN Cannot read the keys, keeping the loaded ones: Store unavailable/.test(l)));
    await assert.rejects(() => crypto.retireCommand(), /The stored keys cannot be read/);
  }
}

/**
 * What the previous version does with the keys: it reads them at start and for an unknown key only, knows no wrapper,
 * and encrypts with the symmetric key itself
 */
class PreviousVersion {
  keys: Record<string, any>;
  current: string;

  /**
   * Create an instance
   * @param now - its clock
   * @param pair - an asymmetric key pair for the keys it creates
   */
  constructor(
    readonly now: () => number,
    readonly pair: { publicKey: string; privateKey: string }
  ) {}

  /**
   * Read the stored keys
   */
  async load() {
    const stored = await useRegistry().get<any>("keys");
    this.keys = Object.fromEntries(
      Object.keys(stored)
        .filter(name => name.startsWith("key_"))
        .map(name => [name.substring(4), stored[name]])
    );
    this.current = stored.current;
  }

  /**
   * Create a key in clear and make it current, or load the one of another instance
   */
  async rotate() {
    const id = Math.floor(this.now() / 1000).toString(36);
    const key = { ...this.pair, symetric: randomBytes(32).toString("base64") };
    try {
      await useRegistry().patch("keys", { current: id, [`key_${id}`]: key } as any, "current", this.current as any);
      this.keys[id] = key;
      this.current = id;
    } catch {
      await this.load();
    }
  }

  /**
   * Encrypt with the current key
   * @param data - the value
   * @returns the encrypted value
   */
  encrypt(data: any): string {
    const { symetric } = this.keys[this.current];
    const iv = randomBytes(16);
    const cipher = createCipheriv("aes-256-ctr", new Uint8Array(Buffer.from(symetric, "base64")), new Uint8Array(iv));
    const parts = [iv, cipher.update(Buffer.from(JSON.stringify(data)) as any), cipher.final()];
    const encrypted = Buffer.concat(parts.map(part => new Uint8Array(part))).toString("base64");
    return jwt.sign(encrypted, symetric, { algorithm: "HS256", keyid: `S${this.current}` });
  }
}

@suite
class CryptoSequencesTest extends ClockedTest {
  env: Record<string, string | undefined>;
  pair: { publicKey: string; privateKey: string };

  async beforeEach() {
    await super.beforeEach();
    this.pair = newKeySet();
    this.env = Object.fromEntries(
      [KEYS_SECRET_ENV, KEYS_PREVIOUS_SECRET_ENV, KEYS_MIGRATION_ENV].map(name => [name, process.env[name]])
    );
  }

  async afterEach() {
    this.setEnv(this.env[KEYS_SECRET_ENV], this.env[KEYS_PREVIOUS_SECRET_ENV], this.env[KEYS_MIGRATION_ENV]);
    await super.afterEach();
  }

  /**
   * Set the variables of the instances
   * @param secret - the secret
   * @param previous - the previous one
   * @param migration - the migration
   */
  setEnv(secret?: string, previous?: string, migration?: string) {
    const values = { [KEYS_SECRET_ENV]: secret, [KEYS_PREVIOUS_SECRET_ENV]: previous, [KEYS_MIGRATION_ENV]: migration };
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  /**
   * Run operations of both versions in a random order, then read every value written
   * @param seed - chooses the operations
   * @returns the operations, the number of values written and of refused writes
   */
  async sequence(seed: number): Promise<{ operations: string[]; values: number; refused: number }> {
    let state = seed;
    const random = (max: number) => {
      // mulberry32: the same sequence for the same seed
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % max;
    };
    const { publicKey, privateKey } = this.pair;
    const registry: any = useRegistry();
    const operations: string[] = [];
    let previous: PreviousVersion[] = [];
    let current: CryptoService[] = [];
    let secret: string;
    let refused = 0;
    const start = async () => {
      const service = await this.newService({ legacyTokens: true, legacyEncryption: true });
      this.stub(service, "generateAsymetricKeys").callsFake(() => ({ publicKey, privateKey }));
      return service.init();
    };
    const startPrevious = async () => {
      const instance = new PreviousVersion(() => this.clock, { publicKey, privateKey });
      await instance.load();
      previous.push(instance);
    };
    let uid = 0;
    const write = async (encrypt: (value: any, context: string) => any) => {
      const key = Ident.key(`${seed}-${uid}`, "google");
      const ident = new Ident({ ...key } as any);
      try {
        const context = useCrypto().getFieldContexts(ident, "tokens")[0];
        ident.tokens.__ciphertext = await encrypt({ uid }, context);
      } catch {
        refused++;
        return;
      }
      await Ident.getRepository().create(ident);
      uid++;
    };
    const everyoneWrites = async () => {
      for (const instance of previous) await write(async value => instance.encrypt(value));
      for (const instance of current) await write((value, context) => instance.encrypt(value, context));
    };
    const any = <T>(list: T[]): T | undefined => list[random(list.length || 1)];
    const steps: Record<string, () => Promise<any>> = {
      startPrevious,
      start: async () => current.push(await start()),
      rotatePrevious: async () => any(previous)?.rotate(),
      rotate: async () =>
        any(current)
          ?.rotate()
          .catch(() => refused++),
      learn: async () => any(previous)?.load(),
      stopPrevious: async () => previous.splice(random(previous.length || 1), 1),
      stop: async () => current.splice(random(current.length || 1), 1),
      days: async () => (this.clock += 31 * DAY),
      outage: async () => {
        const get = this.stub(registry, "get").callsFake(async () => {
          throw new Error("Store unavailable");
        });
        this.clock += 200 * 1000;
        for (const instance of current) await write((value, context) => instance.encrypt(value, context));
        get.restore();
      },
      wrap: async () => {
        // The documented steps: the instances without the secret stop, one migrates, the secret changes with both given
        current = [];
        const next = randomBytes(32).toString("base64");
        const { migration, ...stored } = await registry.get("keys");
        const clear = Object.keys(stored).filter(name => name.startsWith("key_") && stored[name]?.privateKey);
        const ids = clear.map(name => name.substring(4)).join(",");
        this.setEnv(next, secret, migration || secret ? ids || undefined : "true");
        await start();
        secret = next;
        this.setEnv(secret);
      },
      retire: async () => {
        // Never while the previous version runs
        previous = [];
        const service = await start();
        await service.rotate(true).catch((err: Error) => assert.match(err.message, /The previous keys are kept/));
      }
    };
    this.clearStores();
    await useRegistry().delete("keys");
    const id = Math.floor(this.clock / 1000).toString(36);
    const first = { publicKey, privateKey, symetric: randomBytes(32).toString("base64") };
    await useRegistry().put("keys", { current: id, [`key_${id}`]: first } as any);
    await startPrevious();
    this.setEnv();
    for (let i = 0; i < 12; i++) {
      this.clock += 2000 + random(90) * 1000;
      const name = any(Object.keys(steps));
      operations.push(name);
      await steps[name]();
      await everyoneWrites();
    }
    // The operator accepts the keys of the previous version that were ignored: every value is read
    const { ignored } = (await start()) as any;
    if (ignored.size) {
      this.setEnv(secret, undefined, [...ignored.keys()].join(","));
      await start();
      this.setEnv(secret);
    }
    const reader = await start();
    for (let i = 0; i < uid; i++) {
      const ident = await Ident.ref(Ident.key(`${seed}-${i}`, "google")).get();
      const read = reader.decryptField(ident.tokens.__ciphertext, reader.getFieldContexts(ident, "tokens"));
      const { value } = await read.catch(err => {
        throw new Error(`Seed ${seed}, ${operations.join(" ")}: value ${i} cannot be read: ${err.message}`);
      });
      assert.deepStrictEqual(value, { uid: i });
    }
    return { operations, values: uid, refused };
  }

  @test
  async noOrderOfOperationsLosesData() {
    const operations = new Set<string>();
    let values = 0;
    let refused = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const result = await this.sequence(seed);
      result.operations.forEach(operation => operations.add(operation));
      values += result.values;
      refused += result.refused;
    }
    assert.strictEqual(operations.size, 11);
    assert.ok(values > 500, `${values} values`);
    assert.ok(refused > 0);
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
    // The registry is not used to tell the other instances
    assert.strictEqual(await crypto.reencryptCommand(), 0);
    // Immediate removal of the previous keys
    this.clock += 1000;
    await crypto.rotate(true, true);
    assert.deepStrictEqual(Object.keys(crypto.keys), [crypto.current]);
    assert.notStrictEqual(crypto.current, id);
  }

  @test
  async keysWithoutCreationTime() {
    writeFileSync(this.file, JSON.stringify({ current: "k2", key_k1: newKeySet(), key_k2: { ...newKeySet(), v: 2 } }));
    const crypto = await this.newInstance({ keysFile: this.file, legacyTokens: true });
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
    // Without a usable file the service reads, and stops encrypting
    const value = await crypto.encrypt("value");
    this.clock += 121 * 1000;
    await assert.rejects(() => crypto.encrypt("value"), /the stored keys could not be read for 120s/);
    assert.strictEqual(await crypto.decrypt(value), "value");
    rmSync(this.file, { recursive: true });
    writeFileSync(this.file, "{");
    await assert.rejects(() => crypto.encrypt("value"), /the stored keys could not be read/);
    await assert.rejects(() => crypto.encrypt("value"), /the stored keys could not be read/);
    writeFileSync(this.file, JSON.stringify({ current: "k1", key_k1: crypto.keys.k1 }));
    assert.ok(await crypto.encrypt("value"));
    this.clock += 121 * 1000;
    assert.ok(await crypto.encrypt("value"));
    // The record of the re-encryption is not written either
    rmSync(this.file);
    mkdirSync(this.file);
    crypto.keysFileSignature = "same";
    this.stub(crypto, "refreshKeysFile").callsFake(async () => true);
    await crypto.setReencrypted(1);
    assert.ok(this.logs.some(l => l.includes("The re-encryption cannot be recorded")));
  }
}
