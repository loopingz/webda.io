import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { UuidModel } from "../model.model.js";
import { getTimestamps } from "../timestamps.js";
import { EventRepository } from "./event.js";
import { MemoryRepository } from "./memory.js";
import { checkTimestamps } from "./conformance.js";

/** A model stating both dates, under the Webda 3 names */
class Post extends UuidModel {
  title: string = "";
  views: number = 0;
  tags: string[] = [];
  note?: string;
  /** @createdAt */
  _creationDate?: Date;
  /** @updatedAt */
  _lastUpdate?: Date;

  constructor(data?: Partial<Post>) {
    super(data);
    Object.assign(this, data);
  }
}
Post.registerSerializer();
(Post as any).Metadata = { Timestamps: { createdAt: "_creationDate", updatedAt: "_lastUpdate" } };

/** A model stating none: nothing is set */
class Plain extends UuidModel {
  title: string = "";
  views: number = 0;
  _lastUpdate?: Date;

  constructor(data?: Partial<Plain>) {
    super(data);
    Object.assign(this, data);
  }
}
Plain.registerSerializer();

const OLD = new Date("2020-01-01T00:00:00.000Z");

@suite
class TimestampsTest {
  posts() {
    return new EventRepository(Post, ["uuid"], new MemoryRepository<typeof Post>(Post, ["uuid"]));
  }

  /**
   * Read the object and move its update date back, to see the next write set it
   * @param repo - the repository
   * @param key - the object
   * @returns nothing
   */
  async age(repo: EventRepository<typeof Post>, key: string) {
    // The inner repository writes what it is given
    await (repo as any).repository.patch(key, { _lastUpdate: OLD });
    assert.strictEqual(new Date((await repo.get(key))._lastUpdate!).getTime(), OLD.getTime());
  }

  async updated(repo: EventRepository<typeof Post>, key: string, what: string) {
    const date = new Date((await repo.get(key))._lastUpdate!);
    assert.ok(date.getTime() > OLD.getTime() && Date.now() - date.getTime() < 10000, `${what} sets the update date`);
  }

  @test
  metadata() {
    assert.deepStrictEqual(getTimestamps(Post), { createdAt: "_creationDate", updatedAt: "_lastUpdate" });
    assert.deepStrictEqual(getTimestamps(Plain), {});
    assert.deepStrictEqual(getTimestamps(undefined), {});
  }

  @test
  async create() {
    const repo = this.posts();
    const before = Date.now();
    const created = await repo.create({ uuid: "p1", title: "One" } as any);
    assert.ok(created._creationDate instanceof Date && created._creationDate.getTime() >= before);
    assert.strictEqual(created._lastUpdate!.getTime(), created._creationDate.getTime());
    const stored = await repo.get("p1");
    assert.strictEqual(new Date(stored._creationDate!).getTime(), created._creationDate.getTime());
    // An import gives its creation date: kept. The update date is always the date of the write
    const imported = await repo.create({ uuid: "p2", title: "Two", _creationDate: OLD, _lastUpdate: OLD } as any);
    assert.strictEqual(imported._creationDate!.getTime(), OLD.getTime());
    assert.ok(imported._lastUpdate!.getTime() >= before);
  }

  @test
  async fullWrites() {
    const repo = this.posts();
    const created = await repo.create({ uuid: "p1", title: "One" } as any);
    const creation = created._creationDate!.getTime();

    await this.age(repo, "p1");
    const patch = { title: "Two" };
    await repo.patch("p1", patch as any);
    await this.updated(repo, "p1", "patch");
    assert.deepStrictEqual(patch, { title: "Two" }, "the patch of the caller is left as given");

    await this.age(repo, "p1");
    const object = await repo.get("p1");
    object.title = "Three";
    await repo.update(object as any);
    await this.updated(repo, "p1", "update");
    assert.ok(object._lastUpdate!.getTime() > OLD.getTime(), "the updated object carries its new date");

    await this.age(repo, "p1");
    await repo.setAttribute("p1", "title", "Four");
    await this.updated(repo, "p1", "setAttribute");

    await this.age(repo, "p1");
    await repo.upsert({ uuid: "p1", title: "Five" } as any);
    await this.updated(repo, "p1", "upsert");

    // An upsert with the object itself: it carries its new date, and keeps what it holds
    await this.age(repo, "p1");
    const loaded = await repo.get("p1");
    loaded.title = "Six";
    await repo.upsert(loaded as any);
    await this.updated(repo, "p1", "upsert of a model");
    assert.ok(loaded._lastUpdate!.getTime() > OLD.getTime());
    assert.strictEqual((await repo.get("p1")).title, "Six");

    assert.strictEqual(new Date((await repo.get("p1"))._creationDate!).getTime(), creation, "creation date kept");
  }

  @test
  async partialWrites() {
    const repo = this.posts();
    await repo.create({ uuid: "p1", title: "One", note: "n" } as any);

    await this.age(repo, "p1");
    await repo.incrementAttributes("p1", { views: 2 } as any);
    await this.updated(repo, "p1", "incrementAttributes");

    await this.age(repo, "p1");
    await repo.upsertItemToCollection("p1", "tags" as any, "a" as any);
    await this.updated(repo, "p1", "upsertItemToCollection");

    await this.age(repo, "p1");
    await repo.deleteItemFromCollection("p1", "tags" as any, 0);
    await this.updated(repo, "p1", "deleteItemFromCollection");

    await this.age(repo, "p1");
    await repo.removeAttribute("p1", "note" as any);
    await this.updated(repo, "p1", "removeAttribute");

    const stored = await repo.get("p1");
    assert.strictEqual(stored.views, 2);
    assert.strictEqual(stored.note, undefined);
  }

  @test
  async bulk() {
    const repo = this.posts();
    await repo.create({ uuid: "p1", title: "One" } as any);
    await repo.create({ uuid: "p2", title: "Two" } as any);
    await this.age(repo, "p1");
    await this.age(repo, "p2");
    assert.strictEqual(await repo.updateMany("UPDATE SET title = 'Bulk' WHERE uuid = 'p1'"), 1);
    await this.updated(repo, "p1", "updateMany");
    assert.strictEqual((await repo.get("p1")).title, "Bulk");
    // Not matched: not written
    assert.strictEqual(new Date((await repo.get("p2"))._lastUpdate!).getTime(), OLD.getTime());
    // A statement setting the date itself is run as written
    await repo.updateMany("UPDATE SET _lastUpdate = '2021-02-03T04:05:06.000Z' WHERE uuid = 'p2'");
    assert.strictEqual(new Date((await repo.get("p2"))._lastUpdate!).toISOString(), "2021-02-03T04:05:06.000Z");
  }

  @test
  async untagged() {
    const repo = new EventRepository(Plain, ["uuid"], new MemoryRepository<typeof Plain>(Plain, ["uuid"]));
    const created = await repo.create({ uuid: "x", title: "One" } as any);
    assert.strictEqual(created._lastUpdate, undefined);
    await repo.patch("x", { title: "Two" } as any);
    await repo.incrementAttributes("x", { views: 1 } as any);
    await repo.update(await repo.get("x"));
    await repo.updateMany("UPDATE SET title = 'Bulk'");
    const stored: any = await repo.get("x");
    assert.strictEqual(stored._lastUpdate, undefined);
    assert.strictEqual(stored._creationDate, undefined);
  }

  @test
  async conformance() {
    const repo = () => new EventRepository(Plain, ["uuid"], new MemoryRepository<typeof Plain>(Plain, ["uuid"]));
    await checkTimestamps(repo(), Plain);
    assert.strictEqual((Plain as any).Metadata, undefined, "the model is left as it was");
    // A model listing its fields: the attributes of the check are declared for its duration
    class Listed extends Plain {}
    Listed.registerSerializer();
    const listed = { Reflection: { uuid: {}, title: {} } };
    (Listed as any).Metadata = listed;
    await checkTimestamps(
      new EventRepository(Listed, ["uuid"], new MemoryRepository<typeof Listed>(Listed, ["uuid"])),
      Listed
    );
    assert.strictEqual((Listed as any).Metadata, listed);
    // Under other names, and without the writes a store does not implement
    await checkTimestamps(repo(), Plain, {
      timestamps: { createdAt: "born", updatedAt: "touched" },
      counter: "views",
      collection: "list",
      attribute: "title",
      item: "a",
      data: index => ({ uuid: `c${index}` }),
      skip: ["update", "removeAttribute", "collection", "increment", "updateMany"]
    });
  }

  @test
  async onlyOne() {
    class Created extends Post {}
    Created.registerSerializer();
    (Created as any).Metadata = { Timestamps: { createdAt: "_creationDate" } };
    const repo = new EventRepository(Created, ["uuid"], new MemoryRepository<typeof Created>(Created, ["uuid"]));
    const created = await repo.create({ uuid: "c", title: "One" } as any);
    assert.ok(created._creationDate instanceof Date);
    assert.strictEqual(created._lastUpdate, undefined);
    await repo.patch("c", { title: "Two" } as any);
    assert.strictEqual((await repo.get("c"))._lastUpdate, undefined);
  }
}
