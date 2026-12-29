import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { UuidModel } from "./model.model.js";
import {
  isStored,
  markChanged,
  markWritten,
  protectedPatch,
  protectedWrite,
  rememberProtected,
  saveWhen,
  withStoredAttributes
} from "./protectedwrites.js";
import { EventRepository } from "./repositories/event.js";
import { registerRepository } from "./repositories/hooks.js";
import { MemoryRepository } from "./repositories/memory.js";

/** A model with protected attributes */
class Wallet extends UuidModel {
  static WriteProtectedAttributes: readonly string[] = ["_balance"];
  _balance?: any;
  _updatedAt?: Date;
  note?: string;
}
Wallet.registerSerializer();
(Wallet as any).Metadata = { Identifier: "Protected/Wallet", Subclasses: [], Schemas: {} };

@suite
class ProtectedWritesTest {
  /**
   * @param model - the model
   * @returns its repository
   */
  repo(model: any = Wallet): EventRepository<any> {
    const repo = new EventRepository<any>(model, ["uuid"], new MemoryRepository(model, ["uuid"]));
    registerRepository(model, repo as any);
    return repo;
  }

  /**
   * Whether a value set in place, or replaced, is written
   * @param value - the value read
   * @param change - its change
   * @returns the names left out before and after the change
   */
  leftOut(value: any, change: (wallet: Wallet) => void): boolean[] {
    const wallet = rememberProtected(new Wallet().load({ uuid: "w", _balance: value } as any));
    const isLeftOut = () => !Object.keys(protectedWrite(wallet).data).includes("_balance");
    const before = isLeftOut();
    change(wallet);
    return [before, isLeftOut()];
  }

  @test
  comparedValues() {
    assert.strictEqual(rememberProtected(undefined), undefined);
    assert.deepStrictEqual(
      this.leftOut({ a: [1] }, w => w._balance.a.push(2)),
      [true, false]
    );
    assert.deepStrictEqual(
      this.leftOut(1n, w => (w._balance = "1")),
      [true, false]
    );
    assert.deepStrictEqual(
      this.leftOut(new Map([["a", 1]]), w => w._balance.set("a", 2)),
      [true, false]
    );
    assert.deepStrictEqual(
      this.leftOut(new Set(["a"]), w => w._balance.add("b")),
      [true, false]
    );
    assert.deepStrictEqual(
      this.leftOut(Buffer.from("a"), w => (w._balance = Buffer.from("b"))),
      [true, false]
    );
    assert.deepStrictEqual(
      this.leftOut(new Date(1), w => w._balance.setTime(2)),
      [true, false]
    );
    // What the `toJSON()` of the value hides
    const hiding = { amount: 1, currency: "EUR", toJSON: undefined as any };
    Object.defineProperty(hiding, "toJSON", { value: () => ({ amount: 1 }), enumerable: false });
    assert.deepStrictEqual(
      this.leftOut(hiding, w => (w._balance.currency = "USD")),
      [true, false]
    );
    // Not comparable: always written
    const loop: any = {};
    loop.loop = loop;
    assert.deepStrictEqual(
      this.leftOut(loop, () => {}),
      [false, false]
    );
    // Saved over another record
    assert.deepStrictEqual(
      this.leftOut(1, w => (w.uuid = "other")),
      [true, false]
    );
    assert.deepStrictEqual(
      this.leftOut(1, w => ((w as any).getPrimaryKey = () => assert.fail())),
      [true, false]
    );
  }

  @test
  withoutList() {
    const note = rememberProtected(new UuidModel().load({ uuid: "a" } as any));
    assert.strictEqual(protectedWrite(note).data, note);
    assert.strictEqual(isStored(note), false);
    markWritten(note, ["uuid"]);
    assert.strictEqual(isStored(note), false);
  }

  @test
  storedForm() {
    const plain: any = new (class {
      static WriteProtectedAttributes = ["secret"];
      a = 1;
      secret = 2;
      /** @returns the key */
      getPrimaryKey() {
        return "a";
      }
    })();
    rememberProtected(plain);
    assert.strictEqual(JSON.stringify(protectedWrite(plain).data), '{"a":1}');
    assert.deepStrictEqual(withStoredAttributes(plain, undefined), undefined);
    const patch = { a: 2 };
    assert.deepStrictEqual(withStoredAttributes(plain, patch), { a: 2, secret: 2 });
    assert.deepStrictEqual(patch, { a: 2 });
    const { data } = protectedWrite(plain);
    assert.strictEqual(withStoredAttributes({ secret: 3 }, data).secret, 3);
    protectedPatch(plain)({ secret: 2 });
    assert.strictEqual(JSON.stringify(protectedWrite(plain).data), '{"a":1}');
    const wallet = rememberProtected(new Wallet().load({ uuid: "w", _balance: 1 } as any));
    assert.strictEqual(JSON.stringify(protectedWrite(wallet).data), '{"uuid":"w"}');
    // An object without class
    const bare = Object.create(null);
    assert.strictEqual(protectedWrite(bare).data, bare);
  }

  @test
  async conditionOnANewObject() {
    const repo = this.repo();
    // No record to check: created
    await saveWhen(new Wallet().load({ uuid: "new", note: "a" } as any), "note", undefined);
    assert.strictEqual((await repo.get("new")).note, "a");
    // A record that was not read is checked
    const other = new Wallet().load({ uuid: "new", note: "b" } as any);
    await assert.rejects(() => saveWhen(other, "note", "other"));
    markChanged(other, ["_balance"])();
    await saveWhen(other, "note", "a");
    assert.strictEqual((await repo.get("new")).note, "b");
  }

  @test
  async patchedValues() {
    /** Knows when it changes: its patches are copied */
    class Dated extends Wallet {}
    Dated.registerSerializer();
    (Dated as any).Metadata = {
      Identifier: "Protected/Dated",
      Subclasses: [],
      Schemas: {},
      Timestamps: { updatedAt: "_updatedAt" }
    };
    for (const model of [Wallet, Dated]) {
      const repo = this.repo(model);
      await repo.create({ uuid: "w", _balance: 1 });
      const balance = async () => (await repo.get("w"))._balance;

      // The store holds what was patched: another request may change it
      const first: any = await repo.get("w");
      await first.patch({ _balance: 2 });
      await repo.patch("w", { _balance: 3 });
      await first.forUpdate().save();
      assert.strictEqual(await balance(), 3);

      // A listener refused the value, or replaced it: a save only writes what changed in the editable form
      let change = (patch: any) => void delete patch._balance;
      repo.on("Patch", ({ object }: any) => change(object));
      const second: any = (await repo.get("w")).forUpdate();
      await second.patch({ _balance: 4 });
      change = () => {};
      await second.save();
      assert.strictEqual(await balance(), 3);
      // Unless it is told to write it again
      markChanged(second, ["_balance"]);
      await second.save();
      assert.strictEqual(await balance(), 4);
    }
  }

  @test
  async formOfThePatch() {
    // A patch stores the value as it is, a save the one of `toJSON()`
    /** Seals its balance */
    class Sealed extends Wallet {
      /** @returns the stored form */
      toJSON(): any {
        if (this.note === "broken") throw new Error("no form");
        return { ...this, _balance: `sealed:${this._balance}` };
      }
    }
    const repo = this.repo(Sealed);
    const patches: any[] = [];
    repo.patch = async (_key: any, data: any) => void patches.push(data);
    const wallet: any = new Sealed().load({ uuid: "w" } as any);
    assert.strictEqual(isStored(wallet), false);
    for (const note of ["a", "broken"]) {
      await wallet.patch({ note, _balance: 2 });
      assert.strictEqual(isStored(wallet), true);
      wallet.note = "a";
      assert.strictEqual(protectedWrite(wallet).data, wallet);
    }
  }

  @test
  async formOfTheSave() {
    /** Computes its balance, and hides it from a viewer */
    class Computed extends Wallet {
      viewer = false;
      amount?: number;
      /** @returns the stored form */
      toJSON(): any {
        const { viewer, _balance, ...form } = { ...this };
        return viewer ? form : { ...form, _balance: this.amount ?? _balance };
      }
    }
    const repo = this.repo(Computed);
    const written: any[] = [];
    repo.repository.patch = async (_key: any, data: any) => void written.push(JSON.parse(JSON.stringify(data)));
    repo.repository.update = async () => {};
    const read = (data: any = {}): any =>
      rememberProtected(new Computed().load({ uuid: "w", _balance: 1, ...data } as any));
    const save = async (wallet: any) => {
      await repo.patch("w", wallet);
      return "_balance" in written.at(-1) ? written.at(-1)._balance : "left out";
    };

    // Computed from another attribute
    const computed = read();
    assert.strictEqual(await save(computed), "left out");
    computed.amount = 2;
    assert.strictEqual(await save(computed), 2);
    assert.strictEqual(await save(computed), 2);

    // Changed while hidden: written once visible
    const hidden = read({ viewer: true });
    hidden._balance = 3;
    assert.strictEqual(await save(hidden), "left out");
    hidden.viewer = false;
    assert.strictEqual(await save(hidden), 3);
    assert.strictEqual(await save(hidden), "left out");

    // Hidden without change: the record still holds it, unless it was replaced
    const seen = read({ viewer: true });
    assert.strictEqual(await save(seen), "left out");
    seen.viewer = false;
    assert.strictEqual(await save(seen), "left out");
    seen.viewer = true;
    await repo.update(seen);
    seen.viewer = false;
    assert.strictEqual(await save(seen), 1);
    // Not comparable
    assert.strictEqual(protectedWrite(read({ _balance: 1n, amount: 2 })).data._balance, 1n);
  }

  @test
  storedWithoutValue() {
    // `load()` does not get an attribute that nobody sent
    const stored = new Wallet().load({ uuid: "w" } as any);
    assert.deepStrictEqual(Object.keys(withStoredAttributes(stored, { note: "a" })), ["note"]);
    const { data } = protectedWrite(rememberProtected(new Wallet().load({ uuid: "w", note: "a" } as any)));
    assert.strictEqual(Object.keys(withStoredAttributes(stored, data)).includes("_balance"), false);
  }
}
