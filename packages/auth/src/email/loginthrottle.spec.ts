import { suite, test } from "@webda/test";
import * as assert from "assert";
import { changeParameters } from "@webda/core/lib/test/index.js";
import { AttemptLedger, Ident, Password, PasswordBusy, runAsSystem, useCrypto, usePasswordHashing } from "@webda/core";
import { EmailTest } from "../test/emailtest.js";
import { LoginAttempts } from "./loginattempts.model.js";
import { signEmailToken } from "./tokens.js";

let EMAIL = "owner@x.com";
let accounts = 0;
const PASSWORD = "longenough";
// bcrypt hash of PASSWORD, as an earlier version stored it
const EARLIER_HASH = "$2b$04$oOQrfPHJOTi54/Z6O9cMH.0vSGQa5Eam/XOf/KvupfXt6cK.Rso.a";

@suite
class LoginThrottleTest extends EmailTest {
  /**
   * Try a login and answer its status code
   * @param email - email
   * @param password - password
   * @param ip - client address
   * @param device - device cookie
   * @returns 200 or the status of the error
   */
  async login(email: string, password: string = "wrong-password", ip?: string, device?: string): Promise<number> {
    this.clientIp = ip;
    try {
      const cookie = device ? { cookie: `webda-device=${device}` } : {};
      const headers = { "content-type": "application/json", ...cookie };
      await this.op("Auth.Email.Login", { email, password }, undefined, headers);
      return 200;
    } catch (err: any) {
      return err.getResponseCode();
    }
  }

  /**
   * Try several logins one after the other
   * @param count - number of logins
   * @param email - email, `%` replaced by the rank
   * @param ip - client address, `%` replaced by the rank
   * @returns the status codes
   */
  async logins(count: number, email: string, ip?: string): Promise<number[]> {
    const codes: number[] = [];
    for (let i = 0; i < count; i++) {
      codes.push(await this.login(email.replace("%", `${i}`), undefined, ip?.replace("%", `${i}`)));
    }
    return codes;
  }

  /** @override */
  async beforeEach() {
    await super.beforeEach();
    // The service outlives a test: each one starts with nothing counted and its own account
    for (const ledger of ["sources", "registrations"]) {
      (this.email as any)[ledger] = new AttemptLedger();
    }
    await runAsSystem(async () => {
      for await (const record of LoginAttempts.iterate("")) await record.delete();
    });
    EMAIL = `owner${accounts++}@x.com`;
  }

  /**
   * Register the account used by the test
   */
  async register(): Promise<void> {
    this.clientIp = undefined;
    await this.op("Auth.Email.Register", { email: EMAIL, password: PASSWORD });
  }

  /**
   * Return the stored user of the test
   * @returns the stored user of the test
   */
  async storedUser(): Promise<any> {
    const ident = await Ident.ref(Ident.key(EMAIL, "email")).get();
    return this.auth.getUserModel().ref(ident.getUser().toString()).getForUpdate();
  }

  @test
  async registrationsAreCountedPerSource() {
    this.email.getParameters().throttle.registrationsBeforeDelay = 2;
    const register = async (name: string, ip?: string, password = PASSWORD) => {
      this.clientIp = ip;
      try {
        await this.op("Auth.Email.Register", { email: `${accounts++}-${name}@x.com`, password });
        return 200;
      } catch (err: any) {
        return err.getResponseCode();
      }
    };
    // Refused by the policy: nothing was hashed, nothing is counted
    assert.strictEqual(await register("short", "198.51.100.1", "short"), 400);
    assert.strictEqual(await register("a", "198.51.100.1"), 200);
    assert.strictEqual(await register("b", "198.51.100.1"), 200);
    assert.strictEqual(await register("c", "198.51.100.1"), 429);
    assert.strictEqual(await register("d", "198.51.100.2"), 200);
    // An IPv6 network: 10 times more, whatever the /64
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) {
      codes.push(await register("v6", `2001:db8:1:${i}::1`));
    }
    assert.deepStrictEqual([codes.filter(c => c === 200).length, codes[20]], [20, 429]);
    assert.strictEqual(await register("v6", "2001:db8:2:1::1"), 200);
    // Without address there is no source to count
    for (let i = 0; i < 3; i++) {
      assert.strictEqual(await register("none"), 200);
    }
  }

  @test
  async registeringMakesTheSourceKnown() {
    this.email.getParameters().throttle.accountFailedBeforeDelay = 2;
    this.clientIp = "192.0.2.10";
    await this.op("Auth.Email.Register", { email: EMAIL, password: PASSWORD });
    assert.ok(this.responseCookies["webda-device"].value);
    await this.logins(3, EMAIL, "198.51.100.%");
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "198.51.100.200"), 429);
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 200);
  }

  @test
  async theThrottleAndTheHashesFollowTheConfiguration() {
    const fixed = { resendDelay: 0, lockout: 900000, delay: 900000 };
    const change = async (failedBeforeDelay: number, cost: number) =>
      assert.deepStrictEqual(
        await changeParameters({ emailAuth: { throttle: { ...fixed, failedBeforeDelay }, hashing: { cost } } }),
        []
      );
    try {
      await change(3, 10);
      await this.register();
      assert.match((await this.storedUser()).password.__hash, /\$scrypt\$ln=10,/);
      assert.deepStrictEqual(await this.logins(4, EMAIL, "198.51.100.1"), [403, 403, 403, 429]);
      EMAIL = `owner${accounts++}@x.com`;
      await change(1, 11);
      await this.register();
      assert.match((await this.storedUser()).password.__hash, /\$scrypt\$ln=11,/);
      assert.deepStrictEqual(await this.logins(2, EMAIL, "198.51.100.2"), [403, 429]);
      await change(3, 11);
      assert.deepStrictEqual(await this.logins(4, EMAIL, "198.51.100.3"), [403, 403, 403, 429]);
    } finally {
      await changeParameters({});
    }
  }

  @test
  async refusedAttemptsStoreNothing() {
    this.email.getParameters().throttle.sourceFailedBeforeDelay = 2;
    const { sources } = this.email as any;
    const records = () => runAsSystem(async () => (await LoginAttempts.query("")).results.map((r: any) => r.rev));
    await this.logins(2, "first%@x.com", "198.51.100.1");
    const kept = [sources.size, await records()];
    assert.deepStrictEqual([...new Set(await this.logins(20, "other%@x.com", "198.51.100.1"))], [429]);
    assert.deepStrictEqual([sources.size, await records()], kept);
    // The accounts tried do not take the place of the sources
    await this.logins(5, "again%@x.com", "203.0.113.%");
    assert.strictEqual(await this.login("last@x.com", undefined, "198.51.100.1"), 429);
  }

  @test
  async oneNetworkIsDelayed() {
    this.email.getParameters().throttle.networkFailedBeforeDelay = 3;
    const events: any[] = [];
    const listener = (evt: any) => void events.push(evt);
    this.auth.on("Authentication.LoginFailed", listener);
    assert.deepStrictEqual(await this.logins(5, "user%@x.com", "2001:db8:1:%::1"), [403, 403, 403, 429, 429]);
    assert.strictEqual(await this.login("user1@x.com", undefined, "2001:db8:2:1::1"), 403);
    this.auth.off("Authentication.LoginFailed", listener);
    // The other addresses of the network filled this count: nothing is reported against this one
    assert.deepStrictEqual(
      events.map(evt => evt.throttled),
      [undefined, undefined, undefined, undefined]
    );
  }

  @test
  async onlyTheOwnRefusalsOfAnAddressAreReported() {
    await this.register();
    this.email.getParameters().throttle.accountFailedBeforeDelay = 4;
    this.email.getParameters().throttle.sourceFailedBeforeDelay = 5;
    let events: any[] = [];
    const listener = (evt: any) => void events.push(evt);
    this.auth.on("Authentication.LoginFailed", listener);
    const reported = () => {
      const res = events.map(evt => [!!evt.throttled, !!evt.user, evt.context.getHttpContext().getClientIp()]);
      events = [];
      return res;
    };
    // This address on this account: refused before the user is looked for
    await this.logins(4, EMAIL, "198.51.100.1");
    assert.deepStrictEqual(reported().slice(-1), [[true, false, "198.51.100.1"]]);
    // This address on many accounts
    await this.logins(3, "nobody%@x.com", "198.51.100.1");
    assert.deepStrictEqual(reported(), [
      [false, false, "198.51.100.1"],
      [false, false, "198.51.100.1"],
      [true, false, "198.51.100.1"]
    ]);
    // The account count, filled by others: the address that is refused did nothing
    assert.deepStrictEqual(await this.logins(4, EMAIL, "203.0.113.%"), [403, 403, 403, 429]);
    assert.deepStrictEqual(
      reported(),
      [0, 1, 2].map(i => [false, true, `203.0.113.${i}`])
    );
    // Without address there is nobody to report
    this.email.getParameters().throttle.accountFailedBeforeDelay = 100;
    assert.deepStrictEqual(await this.logins(4, "nobody@x.com"), [403, 403, 403, 429]);
    assert.strictEqual(reported().length, 3);
    this.auth.off("Authentication.LoginFailed", listener);
  }

  @test
  async deviceKeepsTheOwnerIn() {
    await this.register();
    const shared = "198.51.100.1";
    assert.strictEqual(await this.login(EMAIL, PASSWORD, shared), 200);
    const { value: device, options } = this.responseCookies["webda-device"];
    assert.ok(options.httpOnly);
    assert.strictEqual(options.maxAge, 7776000);
    // Somebody else fails from the same address: it is delayed, the browser of the owner is not
    await this.logins(4, EMAIL, shared);
    assert.strictEqual(await this.login(EMAIL, PASSWORD, shared), 429);
    assert.strictEqual(await this.login(EMAIL, PASSWORD, shared, device), 200);
    // and its success does not give attempts back to the others
    assert.strictEqual(await this.login(EMAIL, PASSWORD, shared), 429);
    // Its own failures are counted, from wherever it comes
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) {
      codes.push(await this.login(EMAIL, undefined, `203.0.113.${i}`, device));
    }
    assert.deepStrictEqual(codes, [403, 403, 403, 429]);
    // It is a device of this account only, and nobody can make one
    assert.strictEqual(await this.login(EMAIL, PASSWORD, shared, `${device.slice(0, -4)}AAAA`), 429);
    const first = EMAIL;
    EMAIL = `owner${accounts++}@x.com`;
    await this.register();
    const other = this.responseCookies["webda-device"].value;
    assert.strictEqual(await this.login(first, PASSWORD, shared, other), 429);
  }

  @test
  async deviceEndsWithThePassword() {
    this.clientIp = "192.0.2.10";
    const ctx = await this.ctx();
    await this.op("Auth.Email.Register", { email: EMAIL, password: PASSWORD }, ctx);
    const before = this.responseCookies["webda-device"].value;
    this.elapse(5);
    await this.op("Auth.Password.Change", { current: PASSWORD, next: "another-password" }, ctx);
    const after = this.responseCookies["webda-device"].value;
    this.email.getParameters().throttle.accountFailedBeforeDelay = 1;
    await this.logins(1, EMAIL, "198.51.100.1");
    assert.strictEqual(await this.login(EMAIL, "another-password", "203.0.113.1", before), 429);
    assert.strictEqual(await this.login(EMAIL, "another-password", "203.0.113.1", after), 200);
    // A password that never changed, as in earlier data
    const user = await this.storedUser();
    delete user.password.changedAt;
    await runAsSystem(() => user.save());
    assert.strictEqual(await this.login(EMAIL, "another-password", "203.0.113.2", after), 200);
    // Outside of a web request there is no cookie to set
    await (this.email as any).rememberDevice({}, user);
  }

  @test
  async unknownAccountAnswersLikeAnExistingOne() {
    await this.register();
    const expected = [403, 403, 403, 429, 429];
    assert.deepStrictEqual(await this.logins(5, EMAIL, "198.51.100.1"), expected);
    assert.deepStrictEqual(await this.logins(5, "nobody@x.com", "198.51.100.1"), expected);
    // Also when every attempt comes from another source: the account count is the same
    this.email.getParameters().throttle.accountFailedBeforeDelay = 4;
    assert.deepStrictEqual(await this.logins(6, EMAIL, "203.0.113.%"), [403, 429, 429, 429, 429, 429]);
    assert.deepStrictEqual(await this.logins(6, "nobody@x.com", "203.0.113.%"), [403, 429, 429, 429, 429, 429]);
  }

  @test
  async othersCannotKeepTheOwnerOut() {
    await this.register();
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 200);
    // Failures from many sources fill the account count: 30 by default, then a delay
    const codes = await this.logins(34, EMAIL, "198.51.100.%");
    assert.deepStrictEqual([...new Set(codes.slice(0, 30))], [403]);
    assert.deepStrictEqual([...new Set(codes.slice(30))], [429]);
    assert.strictEqual(await this.attemptsOn(EMAIL), 30);
    // A source that never logged in waits, even with the right password
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "198.51.100.200"), 429);
    // The owner, from the address they already used, does not
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 200);
    // and that success leaves the count of the others as it is
    assert.strictEqual(await this.attemptsOn(EMAIL), 30);
    // Their own mistakes are delayed on their own address only
    assert.deepStrictEqual(await this.logins(4, EMAIL, "192.0.2.10"), [403, 403, 403, 429]);
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 429);
    this.elapse(900001);
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 200);
    // A new source that logs in once the delay has passed clears the account count
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "198.51.100.200"), 200);
    assert.strictEqual(await this.attemptsOn(EMAIL), 0);
  }

  @test
  async delayGrowsWithTheFailures() {
    this.email.getParameters().throttle.delay = 1000;
    await this.register();
    assert.deepStrictEqual(await this.logins(4, EMAIL), [403, 403, 403, 429]);
    // 1 s after the third failure, 2 s after the fourth, 4 s after the fifth
    this.elapse(1500);
    assert.deepStrictEqual(await this.logins(2, EMAIL), [403, 429]);
    this.elapse(1500);
    assert.strictEqual(await this.login(EMAIL), 429);
    this.elapse(1000);
    assert.deepStrictEqual(await this.logins(2, EMAIL), [403, 429]);
    this.elapse(3000);
    assert.strictEqual(await this.login(EMAIL, PASSWORD), 429);
    this.elapse(1500);
    assert.strictEqual(await this.login(EMAIL, PASSWORD), 200);
    assert.deepStrictEqual(await this.logins(4, EMAIL), [403, 403, 403, 429]);
  }

  @test
  async everySpellingOfAnAddressIsOneAccount() {
    this.email.getParameters().throttle.delay = 60000;
    this.email.getParameters().throttle.accountFailedBeforeDelay = 3;
    await this.register();
    const spellings = [EMAIL.toUpperCase(), ` ${EMAIL} `, EMAIL];
    for (const [i, spelling] of spellings.entries()) {
      assert.strictEqual(await this.login(spelling, undefined, `198.51.100.${i + 1}`), 403, spelling);
    }
    for (const [i, spelling] of spellings.entries()) {
      assert.strictEqual(await this.login(spelling, undefined, `198.51.100.${i + 11}`), 429, spelling);
    }
  }

  @test
  async oneAttemptPassesWhenTheDelayEnds() {
    this.email.getParameters().throttle.delay = 60000;
    await this.register();
    await this.logins(3, EMAIL, "198.51.100.1");
    this.elapse(60001);
    this.clientIp = "198.51.100.1";
    const burst = await Promise.allSettled(
      Array.from({ length: 20 }, () => this.op("Auth.Email.Login", { email: EMAIL, password: "wrong-password" }))
    );
    const codes = burst.map((r: any) => r.reason.getResponseCode());
    assert.strictEqual(codes.filter(c => c === 403).length, 1, codes.join());
    assert.strictEqual(codes.filter(c => c === 429).length, 19, codes.join());
  }

  @test
  async oneAttemptPassesWhenTheDelayEndsFromManySources() {
    this.email.getParameters().throttle.accountFailedBeforeDelay = 3;
    await this.register();
    await this.logins(3, EMAIL, "198.51.100.%");
    this.elapse(900001);
    const burst = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => {
        this.clientIp = `203.0.113.${i}`;
        return this.op("Auth.Email.Login", { email: EMAIL, password: i === 19 ? PASSWORD : "wrong-password" });
      })
    );
    const codes = burst.map((r: any) => (r.status === "fulfilled" ? 200 : r.reason.getResponseCode()));
    assert.strictEqual(codes.filter(c => c !== 429).length, 1, codes.join());
    // The refused ones are not held against their source
    assert.strictEqual(await this.login("someone-else@x.com", undefined, "203.0.113.5"), 403);
  }

  @test
  async oneSourceIsDelayedAcrossAccounts() {
    this.email.getParameters().throttle.sourceFailedBeforeDelay = 4;
    await this.register();
    // A success is not counted
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "198.51.100.1"), 200);
    assert.deepStrictEqual(await this.logins(6, "user%@x.com", "198.51.100.1"), [403, 403, 403, 403, 429, 429]);
    // The accounts this source logged in to are not concerned, and such a login does not end the delay
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "198.51.100.1"), 200);
    assert.strictEqual(await this.login("user7@x.com", undefined, "198.51.100.1"), 429);
    assert.strictEqual(await this.login("user1@x.com", undefined, "198.51.100.2"), 403);
    // The addresses of one IPv6 /64 are one source
    assert.deepStrictEqual(await this.logins(5, "user%@x.com", "2001:db8:1:2:aaaa::%"), [403, 403, 403, 403, 429]);
    assert.strictEqual(await this.login("user1@x.com", undefined, "2001:db8:1:2:1:2:3:4"), 429);
    assert.strictEqual(await this.login("user1@x.com", undefined, "2001:db8:1:3::1"), 403);
    assert.strictEqual(await this.login("user1@x.com", undefined, "::1"), 403);
  }

  @test
  async earlierHashIsReplacedAtLogin() {
    await this.register();
    const ident = await Ident.ref(Ident.key(EMAIL, "email")).get();
    const ref = this.auth.getUserModel().ref(ident.getUser().toString());
    const user: any = await ref.get();
    user.password.setHash(EARLIER_HASH, 7);
    await runAsSystem(() => user.save());
    assert.strictEqual(await this.login(EMAIL), 403);
    assert.ok((await ref.get()).password.__hash.startsWith("$2"));
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 200);
    const upgraded: any = await ref.get();
    assert.ok(upgraded.password.__hash.startsWith("$scrypt$ln=10,r=8,p=3$"));
    // Same password: the sessions opened with it stay valid
    assert.strictEqual(upgraded.password.changedAt, 7);
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 200);
    assert.strictEqual((await ref.get()).password.__hash, upgraded.password.__hash);
  }

  @test
  async upgradeNeverUndoesAPasswordChange() {
    await this.register();
    const ident = await Ident.ref(Ident.key(EMAIL, "email")).get();
    const ref = this.auth.getUserModel().ref(ident.getUser().toString());
    const user: any = await ref.get();
    user.password.setHash(EARLIER_HASH, 7);
    await runAsSystem(() => user.save());
    const upgrade = Password.prototype.upgrade;
    Password.prototype.upgrade = async function changeMeanwhile(plain: string) {
      await upgrade.call(this, plain);
      const changed: any = await ref.get();
      await changed.password.set("another-password");
      await runAsSystem(() => changed.save());
    };
    try {
      await this.login(EMAIL, PASSWORD);
    } finally {
      Password.prototype.upgrade = upgrade;
    }
    assert.ok(await (await ref.get()).password.verify("another-password"));
  }

  @test
  async upgradeIsAConditionalWrite() {
    await this.register();
    const user = await this.storedUser();
    user.password.setHash(EARLIER_HASH, 7);
    await runAsSystem(() => user.save());
    const repository: any = user.getRepository();
    const patch = repository.patch;
    let changed = false;
    repository.patch = async function changeMeanwhile(key: any, data: any, ...condition: any[]) {
      if (data.password && !changed) {
        // The password changes after the stored hash was read again
        changed = true;
        const changing: any = await user.ref().get();
        await changing.password.set("another-password");
        await changing.save();
      }
      return patch.call(this, key, data, ...condition);
    };
    try {
      assert.strictEqual(await this.login(EMAIL, PASSWORD), 200);
    } finally {
      repository.patch = patch;
    }
    assert.ok(changed);
    assert.ok(await (await this.storedUser()).password.verify("another-password"));
  }

  @test
  async failedUpgradeDoesNotRefuseTheLogin() {
    await this.register();
    const ident = await Ident.ref(Ident.key(EMAIL, "email")).get();
    const ref = this.auth.getUserModel().ref(ident.getUser().toString());
    const user: any = await ref.get();
    user.password.setHash(EARLIER_HASH, 7);
    await runAsSystem(() => user.save());
    const upgrade = Password.prototype.upgrade;
    Password.prototype.upgrade = async () => {
      throw new Error("busy");
    };
    try {
      assert.strictEqual(await this.login(EMAIL, PASSWORD), 200);
    } finally {
      Password.prototype.upgrade = upgrade;
    }
    assert.strictEqual((await ref.get()).password.__hash, EARLIER_HASH);
  }

  @test
  async recoveryRemembersTheSource() {
    await this.register();
    this.email.getParameters().throttle.accountFailedBeforeDelay = 3;
    await this.logins(3, EMAIL, "198.51.100.%");
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 429);
    const ident = await Ident.ref(Ident.key(EMAIL, "email")).get();
    const ref = this.auth.getUserModel().ref(ident.getUser().toString());
    const recover = async (password: string) => {
      const user: any = await ref.get();
      const token = await this.inContext(await this.ctx(), () =>
        signEmailToken("recover", { email: EMAIL, sub: user.getUUID(), pwdAt: user.password.changedAt })
      );
      this.clientIp = "192.0.2.10";
      await this.op("Auth.Password.Recover", { token, password });
    };
    await recover("recovered-password");
    // Others go on failing: the owner still logs in from where they recovered the account
    await this.logins(4, EMAIL, "203.0.113.%");
    assert.strictEqual(await this.login(EMAIL, "recovered-password", "198.51.100.200"), 429);
    assert.strictEqual(await this.login(EMAIL, "recovered-password", "192.0.2.10"), 200);
    await recover("recovered-again");
    assert.strictEqual((await ref.get()).__knownSources.length, 1);
  }

  @test
  async recoveryForgetsThePreviousHolder() {
    this.clientIp = "198.51.100.1";
    const holder = await this.ctx();
    await this.op("Auth.Email.Register", { email: EMAIL, password: PASSWORD }, holder);
    const device = this.responseCookies["webda-device"].value;
    for (let i = 0; i < 3; i++) {
      await assert.rejects(() =>
        this.op("Auth.Password.Change", { current: "wrong-password", next: "another-password" }, holder)
      );
    }
    const before = await this.storedUser();
    assert.deepStrictEqual([before._passwordAttempts, before.__knownSources.length], [3, 1]);
    // The receiver of the mails recovers the address, never verified, from elsewhere
    const token = await this.inContext(await this.ctx(), () =>
      signEmailToken("recover", { email: EMAIL, sub: before.getUUID(), pwdAt: before.password.changedAt })
    );
    this.elapse(5);
    this.clientIp = "192.0.2.10";
    await this.op("Auth.Password.Recover", { token, password: "recovered-password" });
    const after = await this.storedUser();
    assert.deepStrictEqual([after._passwordAttempts, after.__knownSources.length], [0, 1]);
    assert.ok(await useCrypto().hmacVerify(`known-source\n${after.getUUID()}\n192.0.2.10`, after.__knownSources[0]));
    // Under attack, only the address of the recovery is known: neither the one nor the browser of the holder
    this.email.getParameters().throttle.accountFailedBeforeDelay = 1;
    await this.logins(1, EMAIL, "203.0.113.%");
    assert.strictEqual(await this.login(EMAIL, "recovered-password", "198.51.100.1", device), 429);
    assert.strictEqual(await this.login(EMAIL, "recovered-password", "192.0.2.10"), 200);
  }

  @test
  async holderVerificationIsCounted() {
    await this.register();
    const token = await this.inContext(await this.ctx(), () => signEmailToken("register", { email: EMAIL }));
    const codes: (string | number)[] = [];
    this.clientIp = "198.51.100.1";
    for (const password of ["wrong-password", "wrong-password", "wrong-password", PASSWORD]) {
      await this.op("Auth.Email.Register", { email: EMAIL, password, token }).catch(err => codes.push(err.code));
    }
    assert.deepStrictEqual(codes, ["ACCOUNT_UNVERIFIED", "ACCOUNT_UNVERIFIED", "ACCOUNT_UNVERIFIED", "THROTTLED"]);
    this.elapse(900001);
    await this.op("Auth.Email.Register", { email: EMAIL, password: PASSWORD, token });
    assert.ok((await Ident.ref(Ident.key(EMAIL, "email")).get()).isVerified());
  }

  @test
  async oneNetworkCannotDelayAnAccount() {
    await this.register();
    const throttle = this.email.getParameters().throttle;
    throttle.accountFailedBeforeDelay = 6;
    const count = () => this.attemptsOn(EMAIL);
    for (const email of [EMAIL, "nobody@x.com"]) {
      // Many subnetworks of one /48, then one address, for hours
      const codes = await this.logins(8, email, "2001:db8:1:%::1");
      assert.deepStrictEqual(codes, [403, 403, 429, 429, 429, 429, 429, 429]);
      for (let i = 0; i < 6; i++) {
        this.elapse(900001);
        assert.strictEqual(await this.login(email, undefined, "2001:db8:1:99::1"), 403);
      }
      this.elapse(900001);
      for (let i = 0; i < 6; i++) {
        await this.login(email, undefined, "198.51.100.1");
        this.elapse(900001);
      }
    }
    assert.strictEqual(await count(), 4);
    // A new browser from elsewhere is not delayed
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.10"), 200);
    assert.strictEqual(await count(), 0);

    // Many networks do reach the limit: each unknown one then waits
    await this.logins(6, EMAIL, "203.0.113.%");
    assert.strictEqual(await count(), 4 + 2);
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.200"), 429);
    // The ones that used up their share do not take the turn of the others when the delay ends
    this.elapse(900001);
    assert.strictEqual(await this.login(EMAIL, undefined, "198.51.100.1"), 429);
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.200"), 200);
  }

  @test
  async usedUpShareIsForgottenAfterADay() {
    await this.register();
    this.email.getParameters().throttle.accountFailedBeforeDelay = 3;
    await this.logins(3, EMAIL, "198.51.100.%");
    this.elapse(900001);
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "198.51.100.1"), 429);
    this.elapse(86400000);
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "198.51.100.1"), 200);
  }

  @test
  async lastSourcesAreRemembered() {
    await this.register();
    this.clientIp = "192.0.2.1";
    const res: any = await this.op("Auth.Email.Login", { email: EMAIL, password: PASSWORD });
    assert.ok(!JSON.stringify(res).includes("192.0.2.1"));
    assert.ok(!JSON.stringify(res).includes("nownSources"));
    for (let i = 2; i <= 10; i++) {
      assert.strictEqual(await this.login(EMAIL, PASSWORD, `192.0.2.${i}`), 200);
    }
    const ident = await Ident.ref(Ident.key(EMAIL, "email")).get();
    const user: any = await this.auth.getUserModel().ref(ident.getUser().toString()).get();
    assert.strictEqual(user.__knownSources.length, 8);
    // Keyed digests: trying every address does not find it
    assert.ok(user.__knownSources.every((tag: string) => /^\w+\.[0-9a-f]{64}$/.test(tag)));
    assert.ok(await useCrypto().hmacVerify(`known-source\n${user.getUUID()}\n192.0.2.10`, user.__knownSources[7]));
    // A request without address is never a known source
    assert.strictEqual(await this.login(EMAIL, PASSWORD), 200);
    assert.strictEqual((await this.auth.getUserModel().ref(user.getUUID()).get()).__knownSources.length, 8);
  }

  @test
  async busyServerRefusesWithoutCounting() {
    await this.register();
    this.email.getParameters().hashing = { cost: 12, concurrency: 1, queue: 0 };
    this.email.resolve();
    assert.strictEqual(usePasswordHashing().queue, 0);
    this.clientIp = "198.51.100.1";
    for (let i = 0; i < 4; i++) {
      const burst = await Promise.allSettled([
        this.op("Auth.Email.Login", { email: `nobody${i}@x.com`, password: "wrong-password" }),
        this.op("Auth.Email.Login", { email: `no-one${i}@x.com`, password: "wrong-password" }),
        this.op("Auth.Email.Login", { email: EMAIL, password: PASSWORD })
      ]);
      const codes = burst.map((r: any) => (r.status === "fulfilled" ? 200 : r.reason.getResponseCode()));
      // One hash at a time and no queue: the two others are refused as busy
      assert.strictEqual(codes.filter(c => c === 503).length, 2, codes.join());
      assert.ok(!codes.includes(429), codes.join());
    }
    // The account is not either, once it is delayed
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.77"), 200);
    this.email.getParameters().throttle.accountFailedBeforeDelay = 1;
    await this.logins(1, EMAIL, "198.51.100.1");
    this.elapse(900001);
    const verify = Password.prototype.verify;
    Password.prototype.verify = async () => {
      throw new PasswordBusy();
    };
    try {
      assert.strictEqual(await this.login(EMAIL, PASSWORD, "203.0.113.1"), 503);
      assert.strictEqual(await this.login(EMAIL, PASSWORD, "192.0.2.77"), 503);
    } finally {
      Password.prototype.verify = verify;
    }
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "203.0.113.2"), 200);
    // What was refused as busy is not held against the account or the source
    assert.strictEqual(await this.login(EMAIL, PASSWORD, "198.51.100.1"), 200);
    await this.email.stop();
    assert.deepStrictEqual(usePasswordHashing(), {
      algorithm: "scrypt",
      cost: 15,
      parallelization: 3,
      concurrency: 2,
      queue: 32,
      perNetwork: 8
    });
  }
}
