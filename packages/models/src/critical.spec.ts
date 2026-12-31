import { suite, test } from "@webda/test";
import * as assert from "assert";
import { inspect } from "node:util";
import { serialize } from "@webda/serialize";
import {
  assignAll,
  carryCritical,
  criticalAttributes,
  defineCritical,
  hideCritical,
  revealCritical,
  spreadAll,
  withStoredForm
} from "./critical.js";
import { UuidModel } from "./model.model.js";
import { checkCriticalAttributes } from "./repositories/conformance.js";
import { EventRepository } from "./repositories/event.js";
import { MemoryRepository } from "./repositories/memory.js";
import { WEBDA_STORAGE } from "./storable.js";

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
  copiesCarryIt() {
    const account = this.account();
    // On an object of the class, hidden; on plain data, an attribute like another
    const same = assignAll(new Account(), account);
    assert.strictEqual(same.__token, "t0k3n");
    assert.ok(!Object.keys(same).includes("__token"));
    assert.strictEqual(spreadAll(account).__token, "t0k3n");
    assert.strictEqual(assignAll(new Account(), { __token: "plain" }).__token, "plain");
    // What the source never had is left as it is, what it cleared is cleared
    const target = assignAll(new Account(), { __token: "kept" });
    assert.strictEqual(assignAll(target, new Account()).__token, "kept");
    const cleared = new Account();
    cleared.__token = undefined;
    assert.strictEqual(assignAll(target, cleared).__token, undefined);
    assert.strictEqual(spreadAll(undefined), undefined);
    assert.strictEqual(assignAll(target, undefined, null).__token, undefined);
  }

  @test
  aRebuiltObjectTakesThemBack() {
    const account = this.account();
    (account as any).self = account;
    const rebuilt = new Account().load(JSON.parse(JSON.stringify({ ...account, self: undefined })));
    (rebuilt as any).self = rebuilt;
    assert.strictEqual(rebuilt.__token, undefined);
    assert.strictEqual(carryCritical(rebuilt, undefined).__token, undefined);
    // A secret the original never had is not created
    assert.ok(!Object.hasOwn(carryCritical(new Account(), new Account()), "__token"));
    assert.strictEqual(carryCritical(rebuilt, account), rebuilt);
    assert.deepStrictEqual([rebuilt.__token, rebuilt.credential.__hash], ["t0k3n", "h4sh"]);
    // What the rebuilt object no longer holds is not created
    const bare = new Account();
    bare.credential = undefined;
    assert.strictEqual(carryCritical(bare, account).credential, undefined);
    assert.strictEqual(bare.__token, "t0k3n");
  }

  @test
  theStoredFormLeavesNothingOnWhatToJSONReturns() {
    /** A class whose JSON form is an object it keeps */
    class Kept {
      declare __secret?: string;
      data: any = { name: "kept" };

      static {
        defineCritical(this, ["__secret"]);
      }

      toJSON(): any {
        return this.data;
      }
    }
    const kept = new Kept();
    kept.__secret = "s3cret";
    assert.deepStrictEqual(
      withStoredForm(() => JSON.parse(JSON.stringify(kept))),
      { name: "kept", __secret: "s3cret" }
    );
    // The public form is the same as before the store read the object
    assert.deepStrictEqual(kept.data, { name: "kept" });
    assert.strictEqual(JSON.stringify(kept), '{"name":"kept"}');
  }

  @test
  aClassWithoutToJSONIsCompleted() {
    /** Serialized as it is */
    class Bare {
      declare __key?: string;
      name = "a";

      static {
        defineCritical(this, ["__key"]);
      }
    }
    const bare = new Bare();
    bare.__key = "k3y";
    assert.strictEqual(JSON.stringify(bare), `{"name":"a"}`);
    assert.strictEqual(
      withStoredForm(() => JSON.stringify(bare)),
      `{"name":"a","__key":"k3y"}`
    );
  }

  @test
  anObjectOfAnotherCopyOfTheClassIsCopied() {
    /** The same class, loaded twice */
    class Twin {
      declare __hash?: string;
      changedAt?: number;
    }
    // Not registered: what its critical attribute looks like for this copy of the module
    const foreign = new Twin();
    Object.defineProperty(foreign, "__hash", { value: "h4sh", enumerable: false });
    foreign.changedAt = 2;
    const copy: Credential = (Credential.prototype as any)[Symbol.for("webda.assignAll")].call(
      new Credential(),
      foreign
    );
    assert.deepStrictEqual([copy.__hash, copy.changedAt], ["h4sh", 2]);
    assert.ok(!Object.keys(copy).includes("__hash"));
  }

  @test
  loadingAnObjectCarriesIt() {
    const account = this.account();
    for (const copy of [new Account().load(account as any)]) {
      assert.strictEqual(copy.__token, "t0k3n");
      assert.strictEqual(copy.credential.__hash, "h4sh");
      assert.ok(!JSON.stringify(copy).includes("t0k3n"));
    }
    /** A model with a deserializer */
    class Dated extends Account {
      since?: Date;

      /** @override */
      static getDeserializers(): any {
        return { since: (value: any) => new Date(value), __token: (value: string) => value.toUpperCase() };
      }
    }
    const dated = new Dated().load({ since: 0, __token: "first" } as any);
    assert.strictEqual(dated.__token, "FIRST");
    dated.__token = "second";
    const copy = new Dated().load(dated as any);
    assert.strictEqual(copy.__token, "SECOND");
    assert.ok(copy.since instanceof Date && !Object.keys(copy).includes("__token"));
  }

  @test
  aSecretWithoutValueIsStoredAsAnAttributeWithoutValue() {
    // What a class field without value gives: the records are the ones written before the attribute was critical
    const account = new Account().load({ name: "a", credential: { changedAt: 1 } } as any);
    const stored = withStoredForm(() => serialize(account));
    assert.deepStrictEqual(JSON.parse(stored).$serializer, {
      __token: { type: "undefined" },
      credential: { __hash: { type: "undefined" }, type: "object" },
      type: "@webda/models/Account"
    });
    assert.ok(!serialize(account).includes("__token") && !serialize(account).includes("__hash"));
    // With its accessors holding a value, a model is serialized from a copy of its attributes
    (account as any)[WEBDA_STORAGE] = { held: 1 };
    assert.deepStrictEqual(JSON.parse(withStoredForm(() => serialize(account))).$serializer.__token, {
      type: "undefined"
    });
    account.__token = "t0k3n";
    assert.strictEqual(JSON.parse(withStoredForm(() => serialize(account))).value.__token, "t0k3n");
    assert.ok(!serialize(account).includes("t0k3n"));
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
  aPatchHidesItsCriticalValues() {
    const holder = new Account().load({} as any);
    const patch = {
      name: "b",
      __token: "t0k3n",
      "credential.__hash": "h4sh",
      "credential.changedAt": 2,
      credential: { __hash: "h4sh2", changedAt: 3 },
      "__token.part": "t0k3n2",
      unknown: { __hash: "kept" }
    };
    const shown: any = hideCritical(patch, holder);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(shown)), {
      name: "b",
      "credential.changedAt": 2,
      credential: { changedAt: 3 },
      unknown: { __hash: "kept" }
    });
    assert.ok(!/t0k3n|h4sh/.test(inspect([{ ...shown }, { ...shown.credential }], { depth: 5 })));
    // Read by name, by the code that asks for it
    assert.deepStrictEqual(
      [shown.__token, shown["credential.__hash"], shown.credential.__hash, shown["__token.part"]],
      ["t0k3n", "h4sh", "h4sh2", "t0k3n2"]
    );
    assert.deepStrictEqual(revealCritical(shown), patch);
    assert.notStrictEqual(shown, patch);
    assert.strictEqual(Object.keys(patch).length, 7, "the patch given is left as it is");

    // Nothing to hide: no copy
    assert.strictEqual(hideCritical({ name: "b", "credential.changedAt": 2 }, holder), undefined);
    assert.strictEqual(hideCritical(this.account(), holder), undefined);
    assert.strictEqual(
      hideCritical({ credential: Object.assign(new Credential(), { __hash: "h" }) }, holder),
      undefined
    );
    assert.strictEqual(hideCritical(undefined, holder), undefined);
    for (const value of [patch, null, "text", [1]]) {
      assert.strictEqual(revealCritical(value), value);
    }
  }

  @test
  async aListenerOfAPatchReadsAndChangesIt() {
    const repo = new EventRepository<any>(Account as any, ["uuid"], new MemoryRepository(Account as any, ["uuid"]));
    (Account as any).getRepository = () => repo;
    const account = await repo.create(this.account() as any);
    const seen: any[] = [];
    repo.on("Patch" as any, ({ object }: any) => {
      seen.push(JSON.stringify(object), object.__token);
      object.name = "set by a listener";
      if (object.__token === "replace me") object.__token = "replaced";
    });
    repo.on("Patched" as any, ({ patch }: any) => {
      seen.push(JSON.stringify(patch), patch.__token);
    });
    const patch = { __token: "n3w", credential: { __hash: "n3wh4sh", changedAt: 5 } };
    await repo.patch(account.uuid, patch as any);
    assert.deepStrictEqual(seen, [
      '{"credential":{"changedAt":5}}',
      "n3w",
      '{"credential":{"changedAt":5},"name":"set by a listener"}',
      "n3w"
    ]);
    let stored: any = await repo.get(account.uuid);
    assert.deepStrictEqual(
      [stored.__token, stored.credential.__hash, stored.credential.changedAt, stored.name],
      ["n3w", "n3wh4sh", 5, "set by a listener"]
    );
    assert.deepStrictEqual(Object.keys(patch), ["__token", "credential"], "the patch given is left as it is");

    await repo.patch(account.uuid, { __token: "replace me" } as any);
    stored = await repo.get(account.uuid);
    assert.strictEqual(stored.__token, "replaced");

    // A patch without critical value is the object the listeners are given
    const plain: any = { name: "c" };
    await repo.patch(account.uuid, plain);
    assert.strictEqual(plain.name, "set by a listener");

    // The save of a loaded object
    seen.length = 0;
    const loaded: any = (await repo.get(account.uuid)).forUpdate();
    loaded.credential.__hash = "s4v3d";
    await loaded.save();
    assert.ok(!seen.join().includes("s4v3d"), seen.join());
    assert.strictEqual((await repo.get(account.uuid)).credential.__hash, "s4v3d");
  }

  @test
  async memoryRepositoryStoresIt() {
    await checkCriticalAttributes(model => new MemoryRepository(model, ["uuid"]));
  }
}
