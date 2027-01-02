import { suite, test } from "@webda/test";
import * as assert from "assert";
import bcrypt from "bcryptjs";
import {
  MAX_PASSWORD_BYTES,
  Password,
  PasswordBusy,
  PasswordPolicyError,
  registerPasswordHashing,
  registerPasswordPolicy,
  registerPasswordThrottle,
  usePasswordHashing,
  V3_PASSWORD_MAPPED,
  verifyDummyPassword
} from "./password.model.js";
import { Throttled } from "../errors/mfa.js";
import { User } from "./user.model.js";
import { WebdaApplicationTest } from "../test/application";
import { MemoryRepository, registerRepository, withStoredForm } from "@webda/models";
import * as WebdaError from "../errors/errors.js";

@suite
class PasswordTest extends WebdaApplicationTest {
  afterEach() {
    registerPasswordPolicy(undefined);
    registerPasswordHashing(undefined);
    registerPasswordThrottle(undefined);
  }

  @test
  async setAndVerify() {
    const pwd = new Password();
    assert.ok(!pwd.hasPassword());
    await pwd.set("longenough");
    assert.ok(pwd.hasPassword());
    assert.ok(pwd.__hash.startsWith("$scrypt$ln=15,r=8,p=3$"));
    assert.ok(!pwd.needsUpgrade());
    assert.ok(pwd.changedAt <= Date.now());
    assert.ok(await pwd.verify("longenough"));
    assert.ok(!(await pwd.verify("wrong")));
    assert.ok(!(await new Password().verify("anything")));
  }

  @test
  async aPasswordHasAtMost1024Bytes() {
    assert.strictEqual(MAX_PASSWORD_BYTES, 1024);
    const refused = (e: any) =>
      e instanceof PasswordPolicyError && e.code === "PASSWORD_POLICY" && /at most 1024 bytes/.test(e.message);
    const pwd = new Password();
    registerPasswordHashing({ cost: 10, parallelization: 1 });
    // Counted in bytes: an accented letter is two
    await assert.rejects(() => pwd.set("a".repeat(1025)), refused);
    await assert.rejects(() => pwd.set("é".repeat(513)), refused);
    assert.ok(!pwd.hasPassword());
    // Refused before the policy reads it
    let asked = 0;
    registerPasswordPolicy({ validate: async () => ++asked > 0 });
    await assert.rejects(() => pwd.set("a".repeat(5_000_000)), refused);
    assert.strictEqual(asked, 0);
    await pwd.set("é".repeat(512));
    assert.strictEqual(asked, 1);
    assert.ok(await pwd.verify("é".repeat(512)));
    assert.ok(!(await pwd.verify("é".repeat(513))));

    // bcrypt reads the first 72 bytes only: a longer candidate would match, it is not compared over the ceiling
    pwd.setHash(bcrypt.hashSync("a".repeat(72), 4));
    assert.ok(await pwd.verify("a".repeat(1024)));
    assert.ok(!(await pwd.verify("a".repeat(1025))));

    registerPasswordPolicy(undefined);
    // Nothing is computed for it, for an account that exists or not: megabytes cost no hash, each a tenth of a second
    registerPasswordHashing(undefined);
    const huge = "a".repeat(5_000_000);
    await pwd.set("longenough");
    const started = Date.now();
    for (let i = 0; i < 20; i++) {
      assert.strictEqual(await pwd.verify(huge), false);
      assert.strictEqual(await verifyDummyPassword(huge), false);
      assert.strictEqual(await verifyDummyPassword(<any>{ toString: () => huge }), false);
    }
    assert.ok(Date.now() - started < 1000, `${Date.now() - started}ms`);
    assert.strictEqual(await verifyDummyPassword("longenough"), false);
  }

  @test
  async aPasswordSetWithBcryptHasAtMost72Bytes() {
    const pwd = new Password();
    // A password set with bcrypt is one bcrypt reads whole; a stored one is still compared up to the ceiling
    registerPasswordHashing({ algorithm: "bcrypt" });
    await assert.rejects(
      () => pwd.set("a".repeat(73)),
      (e: any) => e instanceof PasswordPolicyError && /at most 72 bytes/.test(e.message)
    );
    await pwd.set("a".repeat(72));
    assert.ok(await pwd.verify("a".repeat(72)));
    registerPasswordHashing(undefined);
    // A longer password hashed by scrypt keeps its hash when the hashes become bcrypt
    registerPasswordHashing({ cost: 10, parallelization: 1 });
    await pwd.set("a".repeat(73));
    const scryptHash = pwd.__hash;
    registerPasswordHashing({ algorithm: "bcrypt" });
    assert.ok(pwd.needsUpgrade());
    await pwd.upgrade("a".repeat(73));
    assert.strictEqual(pwd.__hash, scryptHash);
    registerPasswordHashing(undefined);
  }

  @test
  async defaultPolicy() {
    await assert.rejects(
      () => new Password().set("short"),
      (e: any) => e instanceof PasswordPolicyError && e.getResponseCode() === 400 && e.code === "PASSWORD_POLICY"
    );
  }

  @test
  async customPolicy() {
    registerPasswordPolicy({ validate: async p => p === "magic" });
    await new Password().set("magic");
    await assert.rejects(() => new Password().set("longenough"), PasswordPolicyError);
  }

  @test
  async setHash() {
    const pwd = new Password();
    pwd.setHash("h", 5);
    assert.ok(pwd.hasPassword());
    assert.strictEqual(pwd.changedAt, 5);
  }

  @test
  async userHydratesV3Password() {
    const user = new User().load({ uuid: "u1", __password: "$2a$10$abcdefghijklmnopqrstuv" } as any);
    assert.ok(user.password instanceof Password);
    assert.strictEqual(user.password.__hash, "$2a$10$abcdefghijklmnopqrstuv");
    assert.strictEqual((user as any).__password, undefined);
    assert.ok((user as any)[V3_PASSWORD_MAPPED]);
    assert.ok(!Object.keys(user).includes(V3_PASSWORD_MAPPED as any));
    assert.ok(!(new User().load({ uuid: "u2", password: { __hash: "h" } } as any) as any)[V3_PASSWORD_MAPPED]);
  }

  @test
  async userConstructorV3Password() {
    const user = new User({ uuid: "u1", __password: "$2a$10$abcdefghijklmnopqrstuv" } as any);
    assert.ok(user.password instanceof Password);
    assert.strictEqual(user.password.__hash, "$2a$10$abcdefghijklmnopqrstuv");
    assert.strictEqual((user as any).__password, undefined);
    assert.ok((user as any)[V3_PASSWORD_MAPPED]);
    assert.ok(!(new User({ uuid: "u2" } as any) as any)[V3_PASSWORD_MAPPED]);
  }

  @test
  async fingerprintFollowsTheHash() {
    const password = new Password();
    assert.strictEqual(password.fingerprint(), undefined);
    password.setHash("$scrypt$first");
    const first = password.fingerprint();
    assert.strictEqual(first, Object.assign(new Password(), { __hash: "$scrypt$first" }).fingerprint());
    assert.ok(!first.includes("first"));
    password.setHash("$scrypt$second");
    assert.notStrictEqual(password.fingerprint(), first);
  }

  @test
  async onlyTheStoredFormHasTheHash() {
    const user = new User().load({ uuid: "u1", password: { __hash: "h", changedAt: 1 } } as any);
    assert.strictEqual(user.password.__hash, "h");
    assert.strictEqual(withStoredForm(() => JSON.parse(JSON.stringify(user))).password.__hash, "h");
    assert.deepStrictEqual(JSON.parse(JSON.stringify(user)).password, { changedAt: 1 });
    assert.deepStrictEqual({ ...user.password }.__hash, undefined);
    assert.ok(!Object.keys(user.password).includes("__hash"));
    assert.strictEqual(user.toDTO().password.__hash, undefined);
  }

  @test
  async verifyMalformedHash() {
    const pwd = new Password();
    pwd.setHash(undefined as any);
    assert.ok(!(await pwd.verify("x")));
    // bcrypt.compare rejects on a non-string hash
    pwd.__hash = 12 as any;
    assert.ok(!(await pwd.verify("x")));
  }

  @test
  async userAlwaysHasPassword() {
    assert.ok(new User().password instanceof Password);
    assert.ok(!new User().password.hasPassword());
  }

  /**
   * Create a persisted user with a known password
   * @returns the persisted user
   */
  private async createUser(): Promise<User> {
    registerRepository(User, new MemoryRepository(User, ["uuid"]));
    const user = new User({ uuid: "pwd-user" } as any);
    await user.password.set("current-pass");
    user.password.changedAt = 1;
    await user.save();
    return user;
  }

  @test
  async changeWrongCurrent() {
    const user = await this.createUser();
    const hash = user.password.__hash;
    await assert.rejects(() => user.password.change("nope", "another-pass"), WebdaError.Forbidden);
    const reloaded = await User.ref("pwd-user").get();
    assert.strictEqual(reloaded.password.__hash, hash);
  }

  @test
  async changeSuccess() {
    const user = await this.createUser();
    await user.password.change("current-pass", "another-pass");
    const reloaded = await User.ref("pwd-user").get();
    assert.ok(reloaded.password instanceof Password);
    assert.ok(await reloaded.password.verify("another-pass"));
    assert.ok(!(await reloaded.password.verify("current-pass")));
    assert.ok(reloaded.password.changedAt > 1);
  }

  @test
  async changeWeakNext() {
    const user = await this.createUser();
    const hash = user.password.__hash;
    await assert.rejects(() => user.password.change("current-pass", "short"), PasswordPolicyError);
    const reloaded = await User.ref("pwd-user").get();
    assert.strictEqual(reloaded.password.__hash, hash);
    assert.strictEqual(reloaded.password.changedAt, 1);
  }

  @test
  async changeWithoutTokenService() {
    const user = await this.createUser();
    await user.password.change("current-pass", "another-pass");
  }

  @test
  async earlierHashesVerifyAndAreUpgraded() {
    const pwd = new Password();
    assert.ok(!pwd.needsUpgrade());
    pwd.setHash(bcrypt.hashSync("longenough", 4), 5);
    assert.ok(pwd.needsUpgrade());
    assert.ok(!(await pwd.verify("wrong-one")));
    assert.ok(await pwd.verify("longenough"));
    // Same password: the change timestamp stays, the policy is not asked
    registerPasswordPolicy({ validate: async () => false });
    await pwd.upgrade("longenough");
    assert.strictEqual(pwd.changedAt, 5);
    assert.ok(pwd.__hash.startsWith("$scrypt$ln=15,"));
    assert.ok(!pwd.needsUpgrade());
    assert.ok(await pwd.verify("longenough"));
    // Another cost: the hash still verifies, and is to be replaced
    registerPasswordHashing({ cost: 12 });
    assert.deepStrictEqual(usePasswordHashing(), {
      algorithm: "scrypt",
      cost: 12,
      parallelization: 3,
      concurrency: 2,
      queue: 32,
      perNetwork: 8
    });
    assert.ok(pwd.needsUpgrade());
    assert.ok(await pwd.verify("longenough"));
    await pwd.upgrade("longenough");
    assert.ok(pwd.__hash.startsWith("$scrypt$ln=12,"));
    assert.ok(await pwd.verify("longenough"));
    registerPasswordHashing({ cost: 12, parallelization: 1 });
    assert.ok(pwd.needsUpgrade());
    assert.ok(await pwd.verify("longenough"));
  }

  @test
  async bcryptIsKeptWhileAFleetIsUpgraded() {
    const pwd = new Password();
    await pwd.set("longenough");
    registerPasswordHashing({ algorithm: "bcrypt" });
    // A hash of the new version is still verified, and goes back to what the earlier one reads
    assert.ok(await pwd.verify("longenough"));
    assert.ok(pwd.needsUpgrade());
    await pwd.upgrade("longenough");
    assert.ok(await bcrypt.compare("longenough", pwd.__hash));
    assert.ok(!pwd.needsUpgrade());
    pwd.setHash(bcrypt.hashSync("longenough", 4));
    assert.ok(!pwd.needsUpgrade());
    await pwd.set("another-one");
    assert.ok(await bcrypt.compare("another-one", pwd.__hash));
    assert.strictEqual(await verifyDummyPassword("longenough"), false);
  }

  @test
  async networksAreServedInTurn() {
    registerPasswordHashing({ cost: 10, concurrency: 1, queue: 6, perNetwork: 2 });
    const pwd = new Password();
    await pwd.set("longenough");
    const served: string[] = [];
    const refused: string[] = [];
    const ask = async (name: string, network?: string, known?: boolean) => {
      try {
        await pwd.verify("longenough", { network, known });
        served.push(name);
      } catch (err) {
        assert.ok(err instanceof PasswordBusy);
        refused.push(name);
      }
    };
    await Promise.all([
      ask("running"),
      ask("a1", "a"),
      ask("a2", "a"),
      // The share of a network is full
      ask("a3", "a"),
      ask("b1", "b"),
      ask("none"),
      ask("c1", "c"),
      ask("d1", "d"),
      // The queue is full: the network with the most places gives one back, not the newcomer
      ask("e1", "e"),
      // Everybody has one place: the newcomer is refused, unless it is known and another one is not
      ask("f1", "f"),
      ask("g1", "g", true)
    ]);
    assert.deepStrictEqual(refused, ["a3", "a2", "f1", "none"]);
    assert.deepStrictEqual(served, ["running", "a1", "b1", "c1", "d1", "e1", "g1"]);

    // One after the other, whatever a network has waiting; its known callers first
    served.length = 0;
    registerPasswordHashing({ cost: 10, concurrency: 1, queue: 32, perNetwork: 8 });
    await Promise.all([
      ask("a1", "a"),
      ask("a2", "a"),
      ask("a3", "a"),
      ask("a4", "a"),
      ask("a known", "a", true),
      ask("a known 2", "a", true),
      ask("b1", "b"),
      ask("b2", "b")
    ]);
    assert.deepStrictEqual(served, ["a1", "a known", "b1", "a known 2", "b2", "a2", "a3", "a4"]);
    // Nothing is kept of a network without hash
    assert.ok(await pwd.verify("longenough", { network: "a" }));
  }

  @test
  async oneNetworkLeavesSlotsToTheOthers() {
    registerPasswordHashing({ cost: 10, concurrency: 2, queue: 8, perNetwork: 4 });
    const pwd = new Password();
    await pwd.set("longenough");
    let running = 0;
    let most = 0;
    const compare = bcrypt.compare;
    pwd.setHash(bcrypt.hashSync("longenough", 4));
    (bcrypt as any).compare = async () => {
      most = Math.max(most, ++running);
      await new Promise(resolve => setImmediate(resolve));
      running--;
      return true;
    };
    try {
      await Promise.all(["a", "a", "a"].map(network => pwd.verify("longenough", { network })));
      assert.strictEqual(most, 1);
      await Promise.all(["a", "a", "b"].map(network => pwd.verify("longenough", { network })));
      assert.strictEqual(most, 2);
    } finally {
      (bcrypt as any).compare = compare;
    }
  }

  @test
  async busyChangeIsNotCounted() {
    const user = await this.createUser();
    registerPasswordHashing({ cost: 10, concurrency: 1, queue: 0 });
    const running = verifyDummyPassword("longenough");
    await assert.rejects(() => user.password.change("current-pass", "another-pass"), PasswordBusy);
    await running;
    assert.strictEqual((await User.ref("pwd-user").get())._passwordAttempts, 0);
    // Without user there is nothing to give back
    const pwd = new Password();
    await pwd.set("longenough");
    const again = verifyDummyPassword("longenough");
    await assert.rejects(() => pwd.change("longenough", "another-pass"), PasswordBusy);
    await again;
  }

  @test
  async malformedScryptHash() {
    const pwd = new Password();
    for (const hash of [
      "$scrypt$",
      "$scrypt$ln=15,r=8,p=1$c2FsdA",
      // More work than this server computes
      "$scrypt$ln=21,r=8,p=1$c2FsdA$a2V5",
      "$scrypt$ln=15,r=17,p=1$c2FsdA$a2V5",
      "$scrypt$ln=15,r=8,p=17$c2FsdA$a2V5",
      // Parameters scrypt refuses
      "$scrypt$ln=0,r=8,p=1$c2FsdA$a2V5"
    ]) {
      pwd.setHash(hash);
      assert.ok(!(await pwd.verify("longenough")), hash);
    }
  }

  @test
  async hashesWaitTheirTurnAndTheQueueIsBounded() {
    registerPasswordHashing({ cost: 10, concurrency: 1, queue: 1 });
    const pwd = new Password();
    await pwd.set("longenough");
    const results = await Promise.allSettled([
      pwd.verify("longenough"),
      pwd.verify("wrong-one"),
      pwd.verify("longenough"),
      verifyDummyPassword("longenough"),
      new Password().set("longenough"),
      pwd.upgrade("longenough")
    ]);
    assert.deepStrictEqual(
      results.map((r: any) => (r.status === "fulfilled" ? r.value : r.reason.constructor)),
      [true, false, PasswordBusy, PasswordBusy, PasswordBusy, PasswordBusy]
    );
    const busy: any = (results[2] as any).reason;
    assert.strictEqual(busy.getResponseCode(), 503);
    assert.strictEqual(busy.code, "PASSWORD_BUSY");
    // The slots are free again
    assert.ok(await pwd.verify("longenough"));
    assert.strictEqual(await verifyDummyPassword("longenough"), false);
    assert.strictEqual(await verifyDummyPassword(undefined as any), false);
  }

  @test
  async changeIsThrottled() {
    registerPasswordThrottle({ failedBeforeDelay: 2, lockout: 900000, delay: 900000 });
    const user = await this.createUser();
    for (let i = 0; i < 2; i++) {
      await assert.rejects(() => user.password.change("nope", "another-pass"), WebdaError.Forbidden);
    }
    assert.strictEqual((await User.ref("pwd-user").get())._passwordAttempts, 2);
    // The right password waits like the others
    const loaded = await User.ref("pwd-user").get();
    await assert.rejects(
      () => loaded.password.change("current-pass", "another-pass"),
      (err: any) => err instanceof Throttled && err.getResponseCode() === 429
    );
    assert.ok(await (await User.ref("pwd-user").get()).password.verify("current-pass"));
    // Once the delay has passed, a success clears the count
    await User.ref("pwd-user").setAttribute("_lastPasswordAttemptAt", Date.now() - 900001);
    const later = await User.ref("pwd-user").get();
    await later.password.change("current-pass", "another-pass");
    assert.strictEqual((await User.ref("pwd-user").get())._passwordAttempts, 0);
  }

  @test
  async parallelChangesAreCounted() {
    const user = await this.createUser();
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => user.password.change("nope", "another-pass"))
    );
    const codes = results.map((r: any) => r.reason.getResponseCode());
    assert.strictEqual(codes.filter(c => c === 403).length, 3, codes.join());
    assert.strictEqual(codes.filter(c => c === 429).length, 5, codes.join());
  }

  @test
  async changeNeedsTheCounters() {
    const user = await this.createUser();
    delete (user as any)._passwordAttempts;
    await assert.rejects(
      () => user.password.change("current-pass", "another-pass"),
      (err: any) => err.code === "PASSWORD_THROTTLE_UNDECLARED"
    );
    // A password that belongs to no record has nothing to count on
    const detached = new Password();
    await detached.set("current-pass");
    await detached.change("current-pass", "another-pass");
    assert.ok(await detached.verify("another-pass"));
  }

  @test
  async setRejectsNonStringAndOversizedAndEscrowRequiresRevision() {
    const pwd = new Password();
    await assert.rejects(() => pwd.set(123 as any), PasswordPolicyError);
    await assert.rejects(() => pwd.set("a".repeat(5000)), /at most 1024 bytes/);
    const user = await this.createUser();
    (user as any).keys = { isSetup: () => true, hasEscrow: (k: string) => k === "password" };
    await assert.rejects(
      () => user.password.changeFrom("net", "current-pass", "another-pass"),
      WebdaError.PreconditionFailed
    );
    await assert.rejects(
      () => user.password.changeFrom("net", "wrong-pass", "another-pass", { "keys.__revision": 1 }),
      WebdaError.Forbidden
    );
  }
}
