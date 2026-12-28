import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Model } from "../model.model.js";
import { JunctionLink } from "../relations.js";
import { MemoryRepository } from "./memory.js";

/** Composite key model */
class Follow extends Model {
  follower: string;
  following: string;
  /**
   * @param data - initial values
   */
  constructor(data?: Partial<Follow>) {
    super();
    Object.assign(this, data);
  }
}
Follow.registerSerializer();
(Follow as any).Metadata = { Identifier: "Test/Follow", Subclasses: [] };

@suite
class CompositePrimaryKeyTest {
  @test
  async separatorInsideAValue() {
    const repo = new MemoryRepository(Follow, ["follower", "following"]);
    await repo.create(new Follow({ follower: "alice", following: "carol" }));
    await repo.create(new Follow({ follower: "bob", following: "a_b" }));
    // The other records stay readable
    assert.deepStrictEqual((await repo.query("")).results.map((r: any) => `${r.follower}>${r.following}`).sort(), [
      "alice>carol",
      "bob>a_b"
    ]);
    // The record is addressed by its fields and by its string form, and can be deleted
    assert.strictEqual(repo.getUID({ follower: "bob", following: "a_b" }), "bob_a%5Fb");
    assert.deepStrictEqual({ ...(repo.parseUID("bob_a%5Fb") as any) }, { follower: "bob", following: "a_b" });
    assert.ok(await repo.exists({ follower: "bob", following: "a_b" } as any));
    assert.strictEqual(((await repo.get("bob_a%5Fb" as any)) as any).following, "a_b");
    assert.throws(() => repo.parseUID("bob_a_b"), /Invalid UID/);
    await repo.delete({ follower: "bob", following: "a_b" } as any);
    assert.strictEqual((await repo.query("")).results.length, 1);
  }

  @test
  async differentKeysNeverCollide() {
    const repo = new MemoryRepository(Follow, ["follower", "following"]);
    await repo.create(new Follow({ follower: "team_red", following: "carol" }));
    await repo.create(new Follow({ follower: "team", following: "red_carol" }));
    assert.strictEqual((await repo.query("")).results.length, 2);
    assert.strictEqual(((await repo.get({ follower: "team", following: "red_carol" } as any)) as any).follower, "team");
  }

  @test
  async unreadableKeyDoesNotBreakQueries() {
    const storage = new Map<string, string>();
    const repo = new MemoryRepository(Follow, ["follower", "following"], "_", storage);
    await repo.create(new Follow({ follower: "alice", following: "carol" }));
    // A record written with the separator unescaped, as before the encoding
    storage.set("bob_a_b", storage.get("alice_carol")!.replace("alice", "bob").replace("carol", "a_b"));
    const { results } = await repo.query("");
    assert.deepStrictEqual(results.map((r: any) => `${r.follower}>${r.following}`).sort(), ["alice>carol", "bob>a_b"]);
    assert.strictEqual((await repo.query("follower = 'alice'")).results.length, 1);
  }

  @test
  junctionLinkUuid() {
    const link = new JunctionLink();
    link.linkA = { getPrimaryKey: () => "a_b" } as any;
    link.linkB = { getPrimaryKey: () => "c" } as any;
    assert.strictEqual(link.getUUID(), "a%5Fb_c");
  }
}
