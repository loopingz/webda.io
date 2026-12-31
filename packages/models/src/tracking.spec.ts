import { suite, test } from "@webda/test";
import * as assert from "assert";
import { UuidModel } from "./model.model.js";
import { MemoryRepository } from "./repositories/memory.js";
import { EventRepository } from "./repositories/event.js";
import { registerRepository } from "./repositories/hooks.js";
import { WEBDA_GENERATED, WEBDA_STORAGE } from "./storable.js";
import { ModelLink } from "./relations.js";
import {
  changesOf,
  forUpdate,
  isForUpdate,
  isLoaded,
  markLoaded,
  rawOf,
  recordChanges,
  saveWhole
} from "./tracking.js";
import { markChanged, saveWhen } from "./protectedwrites.js";
import type { ReadOnly } from "./types.js";
import { ObjectSerializer, registerSerializer } from "@webda/serialize";

class Badge {
  label = "";
  /**
   * Rename the badge in place
   * @param label - the new label
   */
  rename(label: string) {
    this.label = label;
  }
}

registerSerializer("TrackingTest/Badge", new ObjectSerializer(Badge));

class Account extends UuidModel {
  name!: string;
  locale?: string;
  settings!: { theme: string; nested: { level: number; extra?: string }; [key: string]: any };
  tags!: string[];
  items!: { name: string }[];
  when!: Date;
  seen!: Set<string>;
  index!: Map<string, number>;
  badge!: Badge;
  slug?: string;
  owner?: ModelLink<Account>;

  constructor(data: any = {}) {
    super(data);
    Object.assign(this, data);
  }

  /**
   * An attribute kept in the storage of the model, like the ones the compiler generates
   * @returns the value
   */
  get stamp(): Date | undefined {
    return (this as any)[WEBDA_STORAGE].stamp;
  }

  set stamp(value: Date | string | undefined) {
    (this as any)[WEBDA_STORAGE].stamp = value === undefined ? undefined : new Date(value);
  }

  /**
   * An attribute of the storage that is given as it is kept
   * @returns the object kept
   */
  get box(): { size: number; lid?: { open: boolean } } {
    return (this as any)[WEBDA_STORAGE].box;
  }

  set box(value: { size: number; lid?: { open: boolean } }) {
    (this as any)[WEBDA_STORAGE].box = value;
  }

  /**
   * An attribute of the storage that is given in another form than the one kept
   * @returns the lines of the text kept
   */
  get lines(): string[] {
    return ((this as any)[WEBDA_STORAGE].lines ?? "").split("\n");
  }

  set lines(value: string[] | string) {
    (this as any)[WEBDA_STORAGE].lines = Array.isArray(value) ? value.join("\n") : value;
  }

  /**
   * As the compiler writes it: the attributes with what the storage keeps
   * @returns what is stored
   */
  toJSON(): any {
    return { ...this, ...(this as any)[WEBDA_STORAGE] };
  }

  /**
   * An accessor that is not stored: it writes another attribute
   */
  set title(value: string) {
    this.name = value;
    this.slug = value.toLowerCase();
  }

  /**
   * Change the object the way an action does
   * @param name - the new name
   * @returns the saved object
   */
  async rename(name: string): Promise<this> {
    this.name = name;
    return this.save();
  }
}
Object.defineProperty(Account.prototype.toJSON, WEBDA_GENERATED, { value: true });
Account.registerSerializer();

/**
 * Keeps a counter that only an object of the class can reach
 */
class Vault extends UuidModel {
  name!: string;
  #opened = 0;

  constructor(data: any = {}) {
    super(data);
    Object.assign(this, data);
  }

  /**
   * Count an opening
   * @returns the number of openings
   */
  open(): number {
    return ++this.#opened;
  }

  /**
   * Count an opening, later
   * @returns the number of openings
   */
  async openLater(): Promise<number> {
    await Promise.resolve();
    return ++this.#opened;
  }

  /**
   * A getter that reads the counter
   * @returns the number of openings
   */
  get openings(): number {
    return this.#opened;
  }

  set openings(value: number) {
    this.#opened = value;
  }

  /**
   * Fail for another reason
   */
  fail(): void {
    throw new TypeError("not about the class");
  }

  /**
   * Fail for another reason, later
   */
  async failLater(): Promise<void> {
    throw new RangeError("out of range");
  }
}
Vault.registerSerializer();

/**
 * Stores its secret sealed: its `toJSON()` is its stored form
 */
class Sealing extends UuidModel {
  name!: string;
  secret!: string;

  constructor(data: any = {}) {
    super(data);
    const { sealed, ...attributes } = data;
    Object.assign(this, attributes);
    if (sealed) this.secret = sealed.replace(/^sealed:/, "");
  }

  /**
   * Seal the secret
   * @returns what is stored
   */
  toJSON(): any {
    const { secret, ...attributes } = this as any;
    return { ...attributes, sealed: `sealed:${secret}` };
  }
}
Sealing.registerSerializer();

/**
 * Repository that keeps the patches it is given
 */
class Recording extends MemoryRepository<typeof Account> {
  patches: any[] = [];
  updates = 0;
  creations = 0;

  /** @override */
  async patch(key: any, data: any, field?: any, condition?: any): Promise<void> {
    this.patches.push(data instanceof Account ? "whole" : { ...data });
    return super.patch(key, data, field, condition);
  }

  /** @override */
  async update(data: any, field?: any, condition?: any): Promise<void> {
    this.updates++;
    return super.update(data, field, condition);
  }

  /** @override */
  async create(data: any, save?: boolean): Promise<any> {
    this.creations++;
    return super.create(data, save);
  }
}

@suite
class TrackingTest {
  repo!: Recording;

  /**
   * Register a new repository holding one account
   */
  async beforeEach() {
    this.repo = new Recording(Account, ["uuid"]);
    registerRepository(Account, this.repo);
    await this.repo.create(
      new Account({
        uuid: "a",
        name: "start",
        settings: { theme: "light", nested: { level: 1 } },
        tags: ["one"],
        items: [{ name: "first" }],
        when: new Date("2026-01-01T00:00:00.000Z"),
        seen: new Set(["x"]),
        index: new Map([["x", 1]]),
        badge: Object.assign(new Badge(), { label: "gold" })
      })
    );
    this.repo.patches = [];
    this.repo.creations = 0;
  }

  @test
  async readOnlyIsNotSaved() {
    const account = await Account.ref("a").get();
    assert.ok(isLoaded(account));
    assert.ok(!isForUpdate(account));
    // @ts-expect-error a read-only model has no save()
    const save = () => account.save();
    await assert.rejects(save, /getForUpdate\(\).*forUpdate\(\)/);
    // @ts-expect-error an attribute of a read-only model cannot be assigned
    account.name = "ignored";
    // The type is the only guard: nothing is frozen
    assert.strictEqual(account.name, "ignored");
    assert.deepStrictEqual(this.repo.patches, []);
    const typed: ReadOnly<Account> = account;
    assert.strictEqual(typed.settings.theme, "light");
  }

  @test
  async savesOnlyChangedPaths() {
    const account = await Account.ref("a").getForUpdate();
    assert.ok(isForUpdate(account));
    account.name = "changed";
    account.settings.theme = "dark";
    account.settings.nested.level = 2;
    // Another request writes meanwhile
    await this.repo.patch("a", { locale: "fr", "settings.other": true });
    this.repo.patches = [];
    await account.save();
    assert.deepStrictEqual(this.repo.patches, [
      { name: "changed", "settings.theme": "dark", "settings.nested.level": 2 }
    ]);
    const stored: any = await this.repo.get("a");
    assert.strictEqual(stored.locale, "fr");
    assert.deepStrictEqual(stored.settings, { theme: "dark", nested: { level: 2 }, other: true });
    // save() does not read back
    assert.strictEqual(account.locale, undefined);
    // Nothing changed: nothing is written
    this.repo.patches = [];
    await account.save();
    assert.deepStrictEqual(this.repo.patches, []);
  }

  @test
  async forUpdateIsAViewOfTheSameObject() {
    const account = await Account.ref("a").get();
    (account as any).locale = "ignored";
    const editable = account.forUpdate();
    assert.strictEqual(account.forUpdate(), editable);
    assert.strictEqual(editable.forUpdate(), editable);
    assert.strictEqual(rawOf(editable), account);
    assert.ok(editable instanceof Account);
    editable.name = "next";
    assert.strictEqual(account.name, "next");
    await editable.save();
    // What was assigned before forUpdate() is not recorded
    assert.deepStrictEqual(this.repo.patches, [{ name: "next" }]);
    // Once asked for update, the object is saved through any of its references
    editable.name = "again";
    await (account as any).save();
    assert.deepStrictEqual(this.repo.patches[1], { name: "again" });
  }

  @test
  async unchangedAssignmentsAreNotWritten() {
    const account = await Account.ref("a").getForUpdate();
    account.name = "start";
    account.settings.theme = "light";
    assert.deepStrictEqual(changesOf(account), { patch: {}, whole: false });
    // An object is always written: it may have been changed before it was assigned
    account.tags = rawOf(account.tags);
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch), ["tags"]);
  }

  @test
  async replacedObjectsAreWrittenWhole() {
    const account = await Account.ref("a").getForUpdate();
    account.settings.theme = "dark";
    account.settings = { theme: "blue", nested: { level: 5 } };
    account.settings.nested.level = 6;
    assert.deepStrictEqual(changesOf(account)!.patch, { settings: { theme: "blue", nested: { level: 6 } } });
    await account.save();
    account.settings.nested = { level: 7 };
    account.settings.nested.extra = "x";
    assert.deepStrictEqual(changesOf(account)!.patch, { "settings.nested": { level: 7, extra: "x" } });
  }

  @test
  async removedKeys() {
    const account = await Account.ref("a").getForUpdate();
    delete (account.settings.nested as any).level;
    delete account.locale;
    delete (account as any).name;
    const { patch } = changesOf(account)!;
    assert.deepStrictEqual(Object.keys(patch).sort(), ["name", "settings.nested.level"]);
    assert.strictEqual(patch.name, undefined);
    await account.save();
    const stored: any = await this.repo.get("a");
    assert.ok(!("level" in stored.settings.nested));
    assert.strictEqual(stored.name, undefined);
    assert.strictEqual(stored.settings.theme, "light");
  }

  @test
  async listsAreWrittenWhole() {
    const account = await Account.ref("a").getForUpdate();
    account.tags.push("two");
    account.items[0].name = "renamed";
    assert.deepStrictEqual(changesOf(account)!.patch, { tags: ["one", "two"], items: [{ name: "renamed" }] });
    await account.save();
    account.settings.list = [{ deep: [1] }];
    await account.save();
    this.repo.patches = [];
    account.settings.list[0].deep.push(2);
    account.tags.pop();
    delete (account.items as any)[0];
    await account.save();
    assert.deepStrictEqual(Object.keys(this.repo.patches[0]).sort(), ["items", "settings.list", "tags"]);
    assert.deepStrictEqual(this.repo.patches[0]["settings.list"], [{ deep: [1, 2] }]);
    assert.deepStrictEqual(((await this.repo.get("a")) as any).tags, ["one"]);
  }

  @test
  async valuesChangedInPlaceAreCompared() {
    const account = await Account.ref("a").getForUpdate();
    // Read, not changed
    assert.strictEqual(account.when.getUTCFullYear(), 2026);
    assert.ok(account.seen.has("x"));
    assert.strictEqual(account.badge.label, "gold");
    assert.deepStrictEqual(changesOf(account)!.patch, {});
    account.when.setUTCFullYear(2027);
    account.seen.add("y");
    account.index.set("y", 2);
    account.badge.rename("silver");
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch).sort(), ["badge", "index", "seen", "when"]);
    await account.save();
    assert.deepStrictEqual(changesOf(account)!.patch, {});
    const stored: any = await this.repo.get("a");
    assert.strictEqual(stored.when.getUTCFullYear(), 2027);
    assert.ok(stored.seen.has("y"));
    assert.strictEqual(stored.badge.label, "silver");
    // A value kept by the code is still compared after a save
    const when = account.when;
    await account.save();
    when.setUTCFullYear(2028);
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch), ["when"]);
    // Replacing one is recorded
    account.seen = new Set();
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch).sort(), ["seen", "when"]);
    // In a list, the list is written
    await account.save();
    account.settings.dates = [new Date(0)];
    await account.save();
    account.settings.dates[0].setUTCFullYear(2000);
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch), ["settings.dates"]);
  }

  @test
  async keysWithDots() {
    const account = await Account.ref("a").getForUpdate();
    account.settings.nested["a.b"] = 1;
    account.settings.theme = "dark";
    assert.deepStrictEqual(changesOf(account), {
      patch: { "settings.theme": "dark", "settings.nested": { level: 1, "a.b": 1 } },
      whole: false
    });
    await account.save();
    account.settings.nested[""] = 1;
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch), ["settings.nested"]);
    await account.save();
    // An attribute of the model with a dot has no parent: the whole object is written
    (account as any)["x.y"] = 1;
    assert.strictEqual(changesOf(account)!.whole, true);
    await account.save();
    assert.strictEqual(this.repo.updates, 1);
    assert.strictEqual(((await this.repo.get("a")) as any)["x.y"], 1);
    assert.strictEqual(changesOf(account)!.whole, false);
  }

  @test
  async accessors() {
    const account = await Account.ref("a").getForUpdate();
    account.stamp = "2026-05-05T00:00:00.000Z";
    account.title = "Title";
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch).sort(), ["name", "slug", "stamp"]);
    await account.save();
    const stored: any = await this.repo.get("a");
    assert.strictEqual(stored.stamp.getUTCMonth(), 4);
    assert.strictEqual(stored.slug, "title");
    // A stored accessor is compared like any other value
    account.stamp!.setUTCMonth(6);
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch), ["stamp"]);
  }

  @test
  async symbolsAndConstants() {
    const account = await Account.ref("a").getForUpdate();
    const mark = Symbol("mark");
    (account as any)[mark] = 1;
    delete (account as any)[mark];
    assert.deepStrictEqual(changesOf(account)!.patch, {});
    (account.settings as any)[mark] = 1;
    delete (account.settings as any)[mark];
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch), ["settings"]);
    await account.save();
    Object.defineProperty(rawOf(account), "fixed", { value: { a: 1 }, enumerable: false });
    assert.deepStrictEqual((account as any).fixed, { a: 1 });
    assert.strictEqual(Reflect.deleteProperty(account, "fixed"), false);
    assert.throws(() => ((account as any).fixed = 2), TypeError);
    Object.freeze(rawOf(account.tags));
    assert.throws(() => account.tags.push("x"), TypeError);
    assert.deepStrictEqual(changesOf(account)!.patch, {});
  }

  @test
  async movedObjects() {
    const account = await Account.ref("a").getForUpdate();
    const nested = account.settings.nested;
    account.settings.copy = nested;
    await account.save();
    account.settings.copy.level = 9;
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch), ["settings.copy.level"]);
    // The object itself is stored, not its view
    assert.strictEqual(rawOf(account).settings.copy, rawOf(nested));
    assert.strictEqual(rawOf(null), null);
    assert.strictEqual(rawOf("text"), "text");
  }

  @test
  async newObjectsAreWrittenWhole() {
    const account = new Account({ uuid: "b", name: "new", settings: { theme: "x", nested: { level: 0 } } });
    assert.ok(!isLoaded(account));
    await account.save();
    assert.strictEqual(this.repo.creations, 1);
    account.name = "again";
    await account.save();
    assert.deepStrictEqual(this.repo.patches, ["whole"]);
    // The editable form of a new object creates it whole too
    const other = new Account({ uuid: "c", name: "new" }).forUpdate();
    other.name = "other";
    await other.save();
    assert.strictEqual(this.repo.creations, 2);
    assert.strictEqual(((await this.repo.get("c")) as any).name, "other");
    assert.strictEqual(changesOf(new Account()), undefined);
    assert.strictEqual(markLoaded(undefined), undefined);
  }

  @test
  async wholeSaveOfAReadObject() {
    const account = await Account.ref("a").get();
    (account as any).name = "replaced";
    await this.repo.patch("a", { locale: "fr" });
    this.repo.patches = [];
    await saveWhole(account as any);
    assert.deepStrictEqual(this.repo.patches, ["whole"]);
    // Still read-only
    await assert.rejects(() => (account as any).save(), /read-only/);
    const editable = account.forUpdate();
    editable.name = "pending";
    await saveWhole(editable);
    assert.deepStrictEqual(changesOf(editable)!.patch, {});
    assert.strictEqual(((await this.repo.get("a")) as any).name, "pending");
  }

  @test
  async methodsOfTheModel() {
    const account = await Account.ref("a").getForUpdate();
    await account.rename("by-method");
    assert.deepStrictEqual(this.repo.patches, [{ name: "by-method" }]);
    const readOnly = await Account.ref("a").get();
    await assert.rejects(() => readOnly.rename("refused"), /read-only/);
  }

  @test
  async explicitPatch() {
    const account = await Account.ref("a").get();
    await account.patch({ name: "patched", "settings.nested.level": 3, "settings.theme": undefined } as any);
    assert.strictEqual(account.name, "patched");
    assert.deepStrictEqual(account.settings, { nested: { level: 3 } });
    assert.deepStrictEqual(this.repo.patches, [
      { "settings.nested.level": 3, "settings.theme": undefined, name: "patched" }
    ]);
    assert.deepStrictEqual(((await this.repo.get("a")) as any).settings, { nested: { level: 3 } });
    await assert.rejects(() => account.patch({ "settings.__proto__.x": 1 } as any), /Invalid path/);
    // Typed paths
    await account.patch({ "settings.theme": "typed" });
    // @ts-expect-error the value of a path is checked
    const wrong = () => account.patch({ "settings.theme": 1 });
    assert.ok(wrong);
    // Without loading
    await Account.ref("a").patch({ "settings.nested.level": 4, name: "ref" });
    const stored: any = await this.repo.get("a");
    assert.strictEqual(stored.settings.nested.level, 4);
    assert.strictEqual(stored.settings.theme, "typed");
    // On the editable form: nothing is left to save
    const editable = account.forUpdate();
    await editable.patch({ locale: "de" });
    assert.deepStrictEqual(changesOf(editable)!.patch, {});
  }

  @test
  async behaviorChangingItself() {
    // As the generated hydration links a behavior to its model
    class Counter {
      [WEBDA_STORAGE]: any = {};
      count = 0;
      toJSON() {
        return { count: this.count };
      }
      async increment() {
        const owner = forUpdate(this[WEBDA_STORAGE].__parent__.instance as Account);
        this.count++;
        await owner.save();
      }
    }
    const patches: any[] = [];
    const patch = this.repo.patch.bind(this.repo);
    this.repo.patch = async (key: any, data: any, ...condition: any[]) => {
      patches.push(JSON.parse(JSON.stringify(data)));
      return patch(key, data, ...condition);
    };
    const link = (account: any) => {
      const counter = Object.assign(new Counter(), account.counter);
      counter[WEBDA_STORAGE].__parent__ = { instance: rawOf(account), attribute: "counter" };
      rawOf(account).counter = counter;
      return counter;
    };
    // On a model that was only read: the behavior asks for the editable form itself
    await link(await Account.ref("a").get()).increment();
    assert.deepStrictEqual(patches, [{ counter: { count: 1 } }]);
    // Through the editable form, with what else changed
    const editable: any = await Account.ref("a").getForUpdate();
    link(editable);
    editable.name = "counted";
    await editable.counter.increment();
    assert.deepStrictEqual(patches[1], { name: "counted", counter: { count: 2 } });
  }

  @test
  async modelWithItsOwnStoredForm() {
    /** Stores its name in upper case: only a whole write goes through its toJSON() */
    class Loud extends Account {
      toJSON(): any {
        return { ...super.toJSON(), name: this.name?.toUpperCase() };
      }
    }
    registerSerializer("TrackingTest/Loud", new ObjectSerializer(Loud));
    const repo = new MemoryRepository<typeof Loud>(Loud, ["uuid"]);
    registerRepository(Loud, repo);
    await repo.create(new Loud({ uuid: "l", name: "quiet", locale: "en" }) as any);
    const patches: any[] = [];
    const patch = repo.patch.bind(repo);
    repo.patch = async (key: any, data: any, ...condition: any[]) => {
      patches.push(data);
      return patch(key, data, ...condition);
    };
    const loud = await Loud.ref("l").getForUpdate();
    // Changed or not, it is written
    await loud.save();
    assert.strictEqual(patches.length, 1);
    loud.locale = "fr";
    await loud.save();
    loud.locale = "it";
    await saveWhole(loud);
    assert.ok(
      patches.every(data => data instanceof Loud),
      "a model with its own toJSON() should be written whole, not as a patch of the changes"
    );
    assert.strictEqual(((await repo.get("l")) as any).locale, "it");
    assert.deepStrictEqual(changesOf(loud)!.patch, {});
  }

  @test
  async sealedByItsToJSON() {
    const repo = new MemoryRepository<typeof Sealing>(Sealing, ["uuid"]);
    registerRepository(Sealing, repo);
    await repo.create(new Sealing({ uuid: "s", name: "one", secret: "first" }) as any);
    const written: any[] = [];
    const patch = repo.patch.bind(repo);
    repo.patch = async (key: any, data: any, field?: any, expected?: any) => {
      written.push(JSON.parse(JSON.stringify({ data, field, expected })));
      return patch(key, data, field, expected);
    };
    repo.update = async () => assert.fail("it should be written as a created object is");
    const sealing = await Sealing.ref("s").getForUpdate();
    sealing.secret = "second";
    sealing.name = "two";
    await sealing.save();
    // The object is written, not its attributes
    assert.deepStrictEqual(written, [{ data: { uuid: "s", name: "two", sealed: "sealed:second" } }]);
    // A toJSON() set on the object itself is one too
    const own = await Sealing.ref("s").getForUpdate();
    Object.defineProperty(rawOf(own), "toJSON", { value: () => ({ uuid: "s", name: "own", sealed: "sealed:third" }) });
    own.name = "two again";
    await saveWhen(own, "name", "two");
    assert.deepStrictEqual(written[1], {
      data: { uuid: "s", name: "own", sealed: "sealed:third" },
      field: "name",
      expected: "two"
    });
  }

  @test
  async changedWhileItIsSaved() {
    const account = await Account.ref("a").getForUpdate();
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const patch = this.repo.patch.bind(this.repo);
    this.repo.patch = async (key: any, data: any, field?: any, condition?: any) => {
      await patch(key, data, field, condition);
      await held;
    };
    account.name = "one";
    account.when.setUTCFullYear(2030);
    const saving = account.save();
    await Promise.resolve();
    account.locale = "fr";
    account.settings.theme = "dark";
    account.when.setUTCFullYear(2031);
    release();
    await saving;
    // What was written is no longer a change, what changed since still is
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch).sort(), ["locale", "settings.theme", "when"]);
    this.repo.patch = patch;
    await account.save();
    const stored: any = await this.repo.get("a");
    assert.strictEqual(stored.name, "one");
    assert.strictEqual(stored.locale, "fr");
    assert.strictEqual(stored.settings.theme, "dark");
    assert.strictEqual(stored.when.getUTCFullYear(), 2031);
    assert.deepStrictEqual(changesOf(account)!.patch, {});
  }

  @test
  async failedSaveKeepsItsChanges() {
    const account = await Account.ref("a").getForUpdate();
    const { patch, update } = this.repo;
    this.repo.patch = async () => {
      account.locale = "fr";
      throw new Error("store is down");
    };
    this.repo.update = this.repo.patch as any;
    account.name = "kept";
    account.settings.nested.level = 2;
    await assert.rejects(() => account.save(), /store is down/);
    assert.deepStrictEqual(changesOf(account)!.patch, { name: "kept", "settings.nested.level": 2, locale: "fr" });
    await assert.rejects(() => saveWhole(account), /store is down/);
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch).sort(), ["locale", "name", "settings.nested.level"]);
    this.repo.patch = patch;
    this.repo.update = update;
    await account.save();
    assert.strictEqual(((await this.repo.get("a")) as any).settings.nested.level, 2);
  }

  @test
  async attributesBehindAccessors() {
    await this.repo.patch("a", { box: { size: 1, lid: { open: false } }, lines: "a\nb" } as any);
    this.repo.patches = [];
    const account = await Account.ref("a").getForUpdate();
    // Given as it is kept: its paths are written
    account.box.lid!.open = true;
    assert.deepStrictEqual(changesOf(account)!.patch, { "box.lid.open": true });
    await account.save();
    // Given in another form: the attribute is written, as the model keeps it
    account.lines.push("c");
    assert.deepStrictEqual(changesOf(account)!.patch, { lines: "a\nb" });
    account.lines = [...account.lines, "c"];
    assert.deepStrictEqual(changesOf(account)!.patch, { lines: "a\nb\nc" });
    await account.save();
    assert.deepStrictEqual(this.repo.patches, [{ "box.lid.open": true }, { lines: "a\nb\nc" }]);
    const stored: any = await this.repo.get("a");
    assert.deepStrictEqual(stored.lines, ["a", "b", "c"]);
    assert.deepStrictEqual(stored.box, { size: 1, lid: { open: true } });
  }

  @test
  async privateMembers() {
    const repo = new MemoryRepository<typeof Vault>(Vault, ["uuid"]);
    registerRepository(Vault, repo);
    await repo.create(new Vault({ uuid: "v", name: "vault" }) as any);
    const read = await Vault.ref("v").get();
    assert.strictEqual(read.open(), 1);
    const vault = read.forUpdate();
    const explained = /Vault has #private members.*TypeScript 'private'/;
    assert.throws(() => vault.open(), explained);
    await assert.rejects(() => vault.openLater(), explained);
    assert.throws(() => vault.openings, explained);
    assert.throws(() => (vault.openings = 2), explained);
    // Another error is the one of the method
    assert.throws(() => vault.fail(), /not about the class/);
    await assert.rejects(() => vault.failLater(), RangeError);
    assert.strictEqual(vault.open, vault.open);
    vault.name = "renamed";
    await vault.save();
    assert.strictEqual((await Vault.ref("v").get()).name, "renamed");
  }

  @test
  async keysThatNameAPrototype() {
    const account = await Account.ref("a").getForUpdate();
    account.settings.constructor = "built";
    account.settings.nested.prototype = { a: 1 };
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch), ["settings"]);
    await account.save();
    let stored: any = await this.repo.get("a");
    assert.strictEqual(stored.settings.constructor, "built");
    assert.deepStrictEqual(stored.settings.nested.prototype, { a: 1 });
    assert.strictEqual(stored.settings.theme, "light");
    // Below such a key, its parent is written
    account.settings.nested.prototype.a = 2;
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch), ["settings.nested"]);
    await account.save();
    stored = await this.repo.get("a");
    assert.strictEqual(stored.settings.nested.prototype.a, 2);
    // What an object inherits is read as it is
    assert.strictEqual(typeof account.settings.nested.hasOwnProperty, "function");
    assert.strictEqual(({} as any).a, undefined);
  }

  @test
  async recordedByHand() {
    const account = await Account.ref("a").getForUpdate();
    // Below an attribute that is written whole, there is nothing more to record, nor to forget
    account.settings = { theme: "x", nested: { level: 1 } };
    recordChanges(account, [["settings", "theme"]])();
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch), ["settings"]);
    await account.save();
    const undo = recordChanges(account, [
      ["settings", "nested", "level"],
      ["absent", "deep"]
    ]);
    assert.deepStrictEqual(changesOf(account)!.patch, { "settings.nested.level": 1, "absent.deep": undefined });
    undo();
    assert.deepStrictEqual(changesOf(account)!.patch, {});
    // Once it is saved, there is nothing to forget
    const late = recordChanges(account, [["name"]]);
    await account.save();
    late();
    assert.deepStrictEqual(changesOf(account)!.patch, {});
  }

  @test
  async objectsThatAreNotModels() {
    /** Keeps its label behind an accessor, without the storage of a model */
    class Labelled {
      kept = { label: "a" };
      nested: any = {};
      /**
       * What the accessor keeps
       * @returns the object kept
       */
      get box(): { label: string } {
        return this.kept;
      }
      set box(value: { label: string }) {
        this.kept = value;
      }
    }
    const raw = new Labelled();
    Object.defineProperty(raw.nested, "broken", {
      get() {
        throw new RangeError("broken");
      },
      configurable: true
    });
    const view = forUpdate(raw);
    // An accessor without storage runs on the editable form: what it reads and writes there is recorded
    assert.strictEqual(rawOf(view.box), raw.kept);
    view.box.label = "c";
    assert.deepStrictEqual(changesOf(view)!.patch, { "kept.label": "c" });
    view.box = { label: "b" };
    assert.deepStrictEqual(changesOf(view)!.patch, { kept: { label: "b" } });
    // What an object inherits is not a part of it, and the error of a nested getter is its own
    assert.strictEqual(view.nested.__proto__, Object.prototype);
    assert.throws(() => view.nested.broken, RangeError);
  }

  @test
  async bytesChangedInPlace() {
    const bytes = new Uint8Array([1, 2, 3]);
    await this.repo.patch("a", { settings: { theme: "light", nested: { level: 1 } } } as any);
    const account = await Account.ref("a").getForUpdate();
    rawOf(account).settings.buffer = bytes.buffer;
    rawOf(account).settings.view = new DataView(new ArrayBuffer(2));
    assert.ok(account.settings.buffer instanceof ArrayBuffer);
    assert.ok(account.settings.view instanceof DataView);
    assert.deepStrictEqual(changesOf(account)!.patch, {});
    bytes[0] = 9;
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch), ["settings.buffer"]);
    account.settings.view.setUint8(1, 7);
    assert.deepStrictEqual(Object.keys(changesOf(account)!.patch), ["settings.buffer", "settings.view"]);
  }

  @test
  async valuesReadBeforeARefresh() {
    const account = await Account.ref("a").getForUpdate();
    const settings = account.settings;
    const tags = account.tags;
    await account.refresh();
    // They are no longer in the model: a change through them would be lost
    assert.throws(() => (settings.theme = "dark"), /'settings' was read before its model was refreshed/);
    assert.throws(() => delete settings.theme, /refreshed/);
    assert.throws(() => tags.push("two"), /refreshed/);
    assert.strictEqual(settings.theme, "light");
    account.settings.theme = "dark";
    account.name = "after";
    await account.save();
    assert.deepStrictEqual(this.repo.patches, [{ name: "after", "settings.theme": "dark" }]);
  }

  @test
  async savedAfterItsRecordWasDeleted() {
    const account = await Account.ref("a").getForUpdate();
    await this.repo.delete("a");
    account.name = "late";
    // What changed is written in a record that is gone: it is not created again
    await assert.rejects(() => account.save());
    assert.strictEqual(await this.repo.exists("a"), false);
  }

  @test
  async refreshForgetsChanges() {
    const account = await Account.ref("a").getForUpdate();
    account.name = "lost";
    await this.repo.patch("a", { locale: "it" });
    await account.refresh();
    assert.strictEqual(account.name, "start");
    assert.strictEqual(account.locale, "it");
    assert.deepStrictEqual(changesOf(account)!.patch, {});
    // What the store does not hold stays on the object, and is still to save
    account.slug = "kept";
    account.name = "lost again";
    await account.refresh();
    assert.deepStrictEqual(changesOf(account)!.patch, { slug: "kept" });
    await account.save();
    assert.strictEqual(((await this.repo.get("a")) as any).slug, "kept");
    // What another writer removed is removed from the object too, and is not written back
    await this.repo.removeAttribute("a", "slug" as any);
    account.title = "Mine";
    delete (account as any).name;
    await account.refresh();
    assert.strictEqual(account.slug, "mine");
    assert.deepStrictEqual(changesOf(account)!.patch, { slug: "mine" });
    await account.save();
    await this.repo.removeAttribute("a", "slug" as any);
    await account.refresh();
    assert.ok(!Object.keys(account).includes("slug"));
    assert.deepStrictEqual(changesOf(account)!.patch, {});
    account.locale = "fr";
    await account.save();
    assert.strictEqual(((await this.repo.get("a")) as any).slug, undefined);
    // A new object that is refreshed is still one the application created: it can be saved
    const copy = new Account({ uuid: "a" });
    await copy.refresh();
    assert.ok(!isLoaded(copy));
    copy.name = "copied";
    await copy.save();
    assert.strictEqual(((await this.repo.get("a")) as any).name, "copied");
  }

  @test
  async conditionsAndRecordedChanges() {
    const account = await Account.ref("a").getForUpdate();
    account.name = "conditional";
    await assert.rejects(() => saveWhen(account, "locale", "other"));
    await saveWhen(account, "name", "start");
    assert.strictEqual(((await this.repo.get("a")) as any).name, "conditional");
    // A change made on the object itself is told to its editable form
    rawOf(account).locale = "es";
    markChanged(account, ["locale"]);
    recordChanges(account, [["settings", "theme"]]);
    assert.deepStrictEqual(changesOf(account)!.patch, { locale: "es", "settings.theme": "light" });
    // Nothing to tell for an object that is not followed
    recordChanges(new Account(), [["name"]]);
  }

  @test
  async queriesAndLinksAreReadOnly() {
    const events = new EventRepository<typeof Account>(Account, ["uuid"], this.repo);
    registerRepository(Account, events);
    const { results } = await Account.query("");
    assert.ok(results.every(isLoaded));
    // @ts-expect-error a query result has no save()
    await assert.rejects(() => results[0].save(), /read-only/);
    for await (const account of Account.iterate("")) {
      assert.ok(isLoaded(account));
      const editable = account.forUpdate();
      editable.locale = "nl";
      await editable.save();
    }
    assert.ok((await events.getMany(["a"])).every(found => isLoaded(found as object)));
    assert.ok(isLoaded(await events.get("a")));
    const link = new ModelLink<Account>(Account).set("a");
    const linked = await link.get();
    assert.ok(isLoaded(linked));
    assert.strictEqual(linked.locale, "nl");
    assert.strictEqual((await link.getOrNull())?.forUpdate().locale, "nl");
    // An upsert gives the editable form
    const upserted = await Account.ref("a").upsert({ name: "upserted" } as any);
    upserted.locale = "pt";
    await upserted.save();
    assert.strictEqual(((await this.repo.get("a")) as any).locale, "pt");
    assert.strictEqual(forUpdate(upserted), upserted);
  }
}
