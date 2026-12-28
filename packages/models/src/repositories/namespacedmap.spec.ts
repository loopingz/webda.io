import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Model, UuidModel } from "../model.model.js";
import { WEBDA_PRIMARY_KEY } from "../storable.js";
import { MemoryRepository } from "./memory.js";
import { NamespacedMap, namespacedStorage } from "./namespacedmap.js";
import { TypeIndexedMap } from "./typeindexedmap.js";

/** Framework model */
class Token extends Model {
  static StorageNamespace = "Token";
  [WEBDA_PRIMARY_KEY] = ["hash"] as const;
  hash: string;
  userId?: string;
}
/** Its subclass shares the namespace */
class SubToken extends Token {}
/** Application model with a key chosen by the client */
class Invite extends Model {
  [WEBDA_PRIMARY_KEY] = ["code"] as const;
  code: string;
  userId?: string;
}
/** Another namespace */
class Session extends UuidModel {
  static StorageNamespace = "Session";
}
for (const [clazz, name, subclasses] of [
  [SubToken, "Ns/SubToken", []],
  [Token, "Ns/Token", [SubToken]],
  [Invite, "Ns/Invite", []],
  [Session, "Ns/Session", []]
] as [any, string, any[]][]) {
  clazz.registerSerializer();
  clazz.Metadata = { Identifier: name, Subclasses: subclasses };
}

@suite
class NamespacedMapTest {
  /**
   * @param model - the model
   * @param pk - its primary key
   * @param storage - the shared storage
   * @returns a repository as MemoryStore builds it
   */
  repo(model: any, pk: string, storage: Map<string, string>): MemoryRepository<any> {
    return new MemoryRepository(model, [pk], "_", namespacedStorage(storage, model));
  }

  @test
  async keysAreApart() {
    for (const storage of [new Map<string, string>(), new TypeIndexedMap()]) {
      const tokens = this.repo(Token, "hash", storage);
      const invites = this.repo(Invite, "code", storage);
      const sessions = this.repo(Session, "uuid", storage);
      // The key of a token taken by an application record: the token is created all the same
      await invites.create({ code: "k", userId: "client" });
      await assert.rejects(() => tokens.get("k"), /Not found/);
      await tokens.create({ hash: "k", userId: "owner" });
      await sessions.create({ uuid: "k" });
      assert.strictEqual(((await tokens.get("k")) as any).userId, "owner");
      assert.strictEqual(((await invites.get("k")) as any).userId, "client");
      assert.deepStrictEqual([...storage.keys()], ["k", "$webda$Token$k", "$webda$Session$k"]);
      await assert.rejects(() => tokens.create({ hash: "k" }), /Already exists/);
      // No repository creates a record in a namespace by its key
      for (const repo of [invites, tokens]) {
        await assert.rejects(
          () => repo.create({ [repo === invites ? "code" : "hash"]: "$webda$Token$z" }),
          (err: any) => err.getResponseCode() === 400 && err.getCode() === "RESERVED_KEY"
        );
      }
      await assert.rejects(() => invites.get("$webda$Token$k"), /Not found/);
      assert.deepStrictEqual(
        (await tokens.query("")).results.map((t: any) => t.hash),
        ["k"]
      );
      assert.deepStrictEqual(
        (await invites.query("")).results.map((t: any) => t.code),
        ["k"]
      );
      // A subclass is in the namespace of its parent
      await this.repo(SubToken, "hash", storage).create({ hash: "s" });
      assert.ok((await tokens.get("s")) instanceof SubToken);
      await tokens.patch("k", { userId: "new" } as any);
      await tokens.delete("k");
      assert.strictEqual(await tokens.exists("k"), false);
      assert.strictEqual(await invites.exists("k"), true);
      assert.strictEqual(await tokens.deleteMany("DELETE WHERE hash = 's'"), 1);
      assert.deepStrictEqual([...storage.keys()], ["k", "$webda$Session$k"]);
    }
  }

  @test
  async recordsOfEarlierVersions() {
    for (const storage of [new Map<string, string>(), new TypeIndexedMap()]) {
      const legacy = new MemoryRepository(Token, ["hash"], "_", storage);
      await legacy.create({ hash: "old", userId: "owner" } as any);
      storage.set("bad", "{not json");
      const tokens = this.repo(Token, "hash", storage);
      assert.strictEqual(((await tokens.get("old")) as any).userId, "owner");
      await tokens.patch("old", { userId: "patched" } as any);
      await assert.rejects(() => tokens.create({ hash: "old" }), /Already exists/);
      assert.deepStrictEqual([...storage.keys()], ["old", "bad"]);
      assert.deepStrictEqual(
        (await tokens.query("")).results.map((t: any) => t.userId),
        ["patched"]
      );
      assert.strictEqual(await tokens.exists("bad"), false);
      // A namespaced record hides the former one
      storage.set("$webda$Token$old", storage.get("old")!.replace("patched", "current"));
      assert.deepStrictEqual(
        (await tokens.query("")).results.map((t: any) => t.userId),
        ["current"]
      );
      await tokens.delete("old");
      assert.strictEqual(((await tokens.get("old")) as any).userId, "patched");
    }
  }

  @test
  readsAsAMap() {
    const row = JSON.stringify({ hash: "a", __type: "Ns/Token" });
    const map = new NamespacedMap(
      new Map([
        ["$webda$Token$a", row],
        ["b", "{}x"]
      ]),
      Token as any
    );
    assert.strictEqual(map.size, 1);
    assert.deepStrictEqual([...map], [["a", row]]);
    assert.deepStrictEqual([...map.values()], [row]);
  }

  @test
  clearsTheStorage() {
    const storage = new Map([["a", "{}"]]);
    new NamespacedMap(storage, Token as any).clear();
    assert.strictEqual(storage.size, 0);
  }
}
