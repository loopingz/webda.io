import * as assert from "node:assert";
import {
  type AbstractRepository,
  EventRepository,
  registerRepository,
  type Repository,
  saveWhen,
  withStoredForm
} from "@webda/models";
import { runAsSystem } from "../contexts/execution.js";
import { type MFA, registerSecondFactor, type SecondFactorProvider } from "../models/mfa.model.js";
import type { Password } from "../models/password.model.js";
import type { Ident } from "../models/ident.model.js";
import type { SimpleUser } from "../models/simpleuser.model.js";
import type { User } from "../models/user.model.js";
import { isConditionFailure } from "../utils/throttle.js";

/** An account with its credentials */
type Account = User & { password: Password; mfa: MFA };

/** Codes a factor accepts, each once, like a time step */
class StepFactor implements SecondFactorProvider {
  /** @override */
  readonly method = "step";

  /** @override */
  async startEnrollment(mfa: MFA): Promise<object> {
    mfa.getFactor("step").lastStep = 0;
    return {};
  }

  /** @override */
  async check(mfa: MFA, code: string): Promise<boolean> {
    const factor = mfa.getFactor("step");
    const step = Number(code);
    if (!(step > (factor.lastStep as number))) return false;
    factor.lastStep = step;
    return true;
  }
}

/** The models of the accounts, as the application of the test loads them */
export interface AccountModels {
  User: typeof User;
  SimpleUser: typeof SimpleUser;
  Ident: typeof Ident;
}

/** What another request writes in the protected attributes, a number in the other ones */
const VALUES: Record<string, any> = {
  password: { __hash: "other", changedAt: 1 },
  mfa: { factors: { step: { lastStep: 1, enabledAt: 1 } }, __revision: "other" },
  keys: { publicKeys: [], devices: [{ id: "other" }], __revision: "other" },
  __knownSources: ["other"],
  _groups: ["other"],
  _roles: ["other"],
  email: "other@webda.io",
  _user: "other",
  verifiedAt: "2026-01-01T00:00:00.000Z",
  tokens: { refresh: "other", access: "other" }
};

/**
 * Check that the save of an object, before or after another request wrote one of its protected attributes, keeps what
 * that request wrote, whether the record had the attribute or not
 * @param model - the model, its repository registered
 * @param seed - creates an object, and gives its key
 * @param own - an attribute that is not protected
 */
async function checkListedAttributes(model: any, seed: () => Promise<any>, own: string): Promise<void> {
  const repository = model.getRepository();
  for (const name of model.WriteProtectedAttributes) {
    const value = VALUES[name] ?? 7;
    for (const absent of [false, true]) {
      const key = await seed();
      if (absent) await repository.removeAttribute(key, name);
      const [before, after] = [await repository.get(key), await repository.get(key)];
      await Object.assign(before, { [own]: "before" }).save();
      await repository.patch(key, { [name]: value });
      await Object.assign(after, { [own]: "after" }).save();
      const stored: any = await repository.get(key);
      assert.strictEqual(stored[own], "after");
      const kept = withStoredForm(() => JSON.parse(JSON.stringify(stored[name])));
      for (const field of typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [undefined]) {
        const [actual, expected] = field ? [kept[field], value[field]] : [kept, value];
        assert.deepStrictEqual(actual, expected, `a save should keep the ${name} written meanwhile`);
      }
    }
  }
}

/**
 * Check that requests changing the same account at the same time never undo each other
 *
 * Every request reads the account before the first one writes it, so the order does not depend on time.
 * @param models - the models of the application
 * @param models.User - its user
 * @param models.SimpleUser - the one with roles
 * @param models.Ident - its identity
 * @param create - creates the repository of the store for a model and its primary key
 */
export async function checkAccountWrites(
  { User, SimpleUser, Ident }: AccountModels,
  create: (model: any, primaryKey: string[]) => AbstractRepository<any>
): Promise<void> {
  for (const [clazz, primaryKey] of [
    [User, ["uuid"]],
    [SimpleUser, ["uuid"]],
    [Ident, ["providerUid", "provider"]]
  ] as [any, string[]][]) {
    registerRepository(clazz, new EventRepository(clazz, primaryKey, create(clazz, primaryKey)) as any);
  }
  registerSecondFactor(new StepFactor());
  await runAsSystem(async () => {
    const repository = User.getRepository() as unknown as Repository<any>;
    let index = 0;
    const read = async (uuid: string): Promise<Account> => (await repository.get(uuid)) as Account;
    const together = async (uuid: string): Promise<[Account, Account]> => [await read(uuid), await read(uuid)];
    const seed = async (): Promise<string> => {
      const uuid = `account${index++}`;
      const user = new User({ uuid, displayName: "start", locale: "en" } as any) as Account;
      await user.password.set("first-password");
      await repository.create(user);
      return uuid;
    };
    await checkListedAttributes(User, seed, "displayName");
    await checkListedAttributes(
      SimpleUser,
      async () => {
        const uuid = `simple${index++}`;
        await SimpleUser.getRepository().create(new SimpleUser({ uuid, _roles: ["start"], _groups: ["start"] } as any));
        return uuid;
      },
      "displayName"
    );
    await checkListedAttributes(
      Ident,
      async () => {
        const key = { providerUid: `ident${index++}`, provider: "email" };
        await Ident.getRepository().create(
          new Ident({ ...key, _user: "start", email: "start@webda.io", verifiedAt: new Date(0) } as any) as any
        );
        return new Ident(key as any).getPrimaryKey();
      },
      "__profile"
    );

    const refused = (code: string) => (err: any) => err.code === code;

    // A profile update keeps the password another request set
    let uuid = await seed();
    let [first, second] = await together(uuid);
    await first.password.changeFrom("", "first-password", "second-password");
    second.displayName = "renamed";
    await second.save();
    let stored = await read(uuid);
    assert.strictEqual(stored.displayName, "renamed");
    assert.ok(await stored.password.verify("second-password"), "a save should keep the password set meanwhile");

    // The password checked is the one replaced
    [first, second] = await together(uuid);
    await first.password.changeFrom("", "second-password", "third-password");
    await assert.rejects(
      () => second.password.changeFrom("", "second-password", "fourth-password"),
      (err: any) => err.getResponseCode() === 409
    );
    assert.ok(await (await read(uuid)).password.verify("third-password"));

    // Enrolling, enabling and disabling a factor keep the password
    uuid = await seed();
    [first, second] = await together(uuid);
    await first.password.changeFrom("", "first-password", "second-password");
    // With what else changed in the user
    second.displayName = "enrolled";
    await second.mfa.startEnrollment("step");
    await assert.rejects(
      () => first.mfa.startEnrollment("step"),
      (err: any) => err.getResponseCode() === 409
    );
    const { recoveryCodes } = await second.mfa.confirmFactor("step", "1");
    stored = await read(uuid);
    assert.ok(await stored.password.verify("second-password"), "a second factor should keep the password");
    assert.deepStrictEqual(stored.mfa.methods(), ["step"]);
    assert.strictEqual(stored.displayName, "enrolled");

    // A code, then a recovery code, sent twice at the same moment
    [first, second] = await together(uuid);
    assert.strictEqual(await first.mfa.verifyCode("2", "step"), "step");
    await assert.rejects(() => second.mfa.verifyCode("2", "step"), refused("INVALID_MFA_CODE"));
    [first, second] = await together(uuid);
    assert.strictEqual(await first.mfa.verifyCode(recoveryCodes[0], "recovery"), "recovery");
    await assert.rejects(() => second.mfa.verifyCode(recoveryCodes[0], "recovery"), refused("INVALID_MFA_CODE"));
    // Two different ones are both used
    [first, second] = await together(uuid);
    await first.mfa.verifyCode(recoveryCodes[1], "recovery");
    await second.mfa.verifyCode(recoveryCodes[2], "recovery");
    for (const code of recoveryCodes.slice(0, 3)) {
      const { mfa } = await read(uuid);
      await assert.rejects(() => mfa.verifyCode(code, "recovery"), refused("INVALID_MFA_CODE"));
    }
    // Without waiting for each other, once a success cleared the refused attempts
    await (await read(uuid)).mfa.verifyCode("3", "step");
    const attempts = await Promise.all([read(uuid), read(uuid), read(uuid)]);
    const outcomes = await Promise.allSettled(attempts.map(({ mfa }) => mfa.verifyCode(recoveryCodes[3], "recovery")));
    assert.strictEqual(outcomes.filter(({ status }) => status === "fulfilled").length, 1);

    // A factor removed stays removed, with its keys
    [first, second] = await together(uuid);
    await first.mfa.disableFactor("step", "4");
    await assert.rejects(() => second.mfa.verifyCode("5", "step"), refused("MFA_NOT_ENABLED"));
    stored = await read(uuid);
    assert.deepStrictEqual([stored.mfa.factors.step, stored.mfa.hasRecoveryCodes()], [undefined, false]);

    // The first credentials of a record that has none, as an earlier version wrote it, before and after another save
    for (const renamedFirst of [false, true]) {
      uuid = await seed();
      for (const name of ["mfa", "password", "keys"]) await repository.removeAttribute(uuid, name);
      const enrolling = (await repository.get(uuid)) as Account;
      const registering = (await repository.get(uuid)) as Account;
      const renaming = (await repository.get(uuid)) as Account;
      const rename = () => Object.assign(renaming, { displayName: "renamed" }).save();
      if (renamedFirst) await rename();
      await enrolling.mfa.startEnrollment("step");
      await enrolling.mfa.confirmFactor("step", "1");
      await registering.password.set("first-password");
      await registering.save();
      if (!renamedFirst) await rename();
      stored = await read(uuid);
      assert.deepStrictEqual(stored.mfa.methods(), ["step"], "a save should keep the first factor set meanwhile");
      assert.ok(await stored.password.verify("first-password"), "a save should keep the first password set meanwhile");
    }
    uuid = await seed();

    // A condition on the save of an object, that never creates a record deleted meanwhile
    [first, second] = await together(uuid);
    first.displayName = "conditional";
    await saveWhen(first, "locale", "en");
    second.displayName = "refused";
    await assert.rejects(() => saveWhen(second, "displayName", "start-other"), isConditionFailure);
    assert.strictEqual((await read(uuid)).displayName, "conditional");
    await repository.delete(uuid);
    await assert.rejects(() => saveWhen(second, "locale", "en"));
    assert.strictEqual(await repository.exists(uuid), false, "a refused save should not create the record");
  });
}
