import { suite, test } from "@webda/test";
import * as assert from "assert";
import { inspect } from "node:util";
import { serialize } from "@webda/serialize";
import { criticalAttributes, defineCritical, withStoredForm } from "./critical.js";
import { UuidModel } from "./model.model.js";
import { checkCriticalAttributes } from "./repositories/conformance.js";
import { MemoryRepository } from "./repositories/memory.js";

/** A credential held by a model, as the compiler writes a behavior */
class Credential {
  declare __hash?: string;
  changedAt?: number;

  static {
    defineCritical(this, ["__hash"]);
  }

  toJSON(): any {
    return { ...this };
  }
}

/** A model with a secret of its own, and a credential */
class Account extends UuidModel {
  name?: string;
  declare __token?: string;
  credential?: Credential;

  static {
    defineCritical(this, ["__token"]);
  }

  __hydrateBehaviors(data?: any): void {
    const value = data?.credential ?? this.credential;
    this.credential = value instanceof Credential ? value : Object.assign(new Credential(), value);
  }
}
Account.registerSerializer();
(Account as any).Metadata = { Identifier: "Test/CriticalAccount", Subclasses: [] };

/** Declares nothing more */
class SubAccount extends Account {
  level?: number;
}

@suite
class CriticalTest {
  account(): Account {
    return new Account().load({ name: "a", __token: "t0k3n", credential: { __hash: "h4sh", changedAt: 1 } } as any);
  }

  @test
  neverTravelsWithItsObject() {
    const account = this.account();
    // Readable by name, by the code that asks for it
    assert.strictEqual(account.__token, "t0k3n");
    assert.strictEqual(account.credential.__hash, "h4sh");
    for (const text of [JSON.stringify(account), inspect(account, { depth: 5 }), serialize(account)]) {
      assert.ok(!text.includes("t0k3n") && !text.includes("h4sh"), text);
    }
    assert.deepStrictEqual(Object.keys(account.credential), ["changedAt"]);
    assert.deepStrictEqual({ ...account.credential }, { changedAt: 1 });
    assert.ok(!Object.keys(account).includes("__token"));
    assert.ok(!("__token" in { ...account }));
    const seen: string[] = [];
    for (const key in account) seen.push(key);
    assert.ok(!seen.includes("__token"));
  }

  @test
  staysHiddenWhenItIsSetAgain() {
    const credential = new Credential();
    assert.strictEqual(credential.__hash, undefined);
    credential.__hash = "first";
    credential.__hash = "second";
    Object.assign(credential, { __hash: "third" });
    assert.strictEqual(credential.__hash, "third");
    assert.deepStrictEqual(Object.keys(credential), []);
    credential.__hash = undefined;
    assert.strictEqual(credential.__hash, undefined);
    assert.strictEqual(JSON.stringify(credential), "{}");
  }

  @test
  theStoredFormHasIt() {
    const account = this.account();
    const stored = withStoredForm(() => JSON.parse(JSON.stringify(account)));
    assert.strictEqual(stored.__token, "t0k3n");
    assert.deepStrictEqual(stored.credential, { changedAt: 1, __hash: "h4sh" });
    // Only while it is read
    assert.ok(!JSON.stringify(account).includes("t0k3n"));
    assert.throws(() =>
      withStoredForm(() => {
        throw new Error("failed");
      })
    );
    assert.ok(!JSON.stringify(account).includes("t0k3n"));
    // An attribute without value is not written
    assert.deepStrictEqual(
      withStoredForm(() => JSON.parse(JSON.stringify(new Credential()))),
      {}
    );
  }

  @test
  subclassesKeepIt() {
    const sub = new SubAccount().load({ __token: "t0k3n", level: 2 } as any);
    assert.deepStrictEqual(criticalAttributes(sub), ["__token"]);
    assert.deepStrictEqual(criticalAttributes(sub.credential), ["__hash"]);
    assert.deepStrictEqual(criticalAttributes({}), []);
    assert.deepStrictEqual(criticalAttributes(null), []);
    assert.ok(!JSON.stringify(sub).includes("t0k3n"));
    assert.strictEqual(withStoredForm(() => JSON.parse(JSON.stringify(sub))).__token, "t0k3n");

    /** Declares another one, and its own stored form */
    class Sealed extends Account {
      declare __seal?: string;
      static {
        defineCritical(this, ["__seal"]);
      }
      toJSON(): any {
        return { uuid: this.uuid, sealed: true };
      }
    }
    const sealed = new Sealed().load({ __token: "t0k3n", __seal: "s34l" } as any);
    assert.deepStrictEqual(criticalAttributes(sealed), ["__token", "__seal"]);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(sealed)), { uuid: sealed.uuid, sealed: true });
    assert.deepStrictEqual(
      withStoredForm(() => JSON.parse(JSON.stringify(sealed))),
      { uuid: sealed.uuid, sealed: true, __token: "t0k3n", __seal: "s34l" }
    );
  }

  @test
  async refreshReadsIt() {
    const repo = new MemoryRepository(Account, ["uuid"]);
    (Account as any).getRepository = () => repo;
    const account = await repo.create(this.account() as any);
    const other = await repo.get(account.uuid);
    other.__token = "changed";
    await repo.update(other as any);
    await account.refresh();
    assert.strictEqual(account.__token, "changed");
  }

  @test
  async memoryRepositoryStoresIt() {
    await checkCriticalAttributes(model => new MemoryRepository(model, ["uuid"]));
  }
}
