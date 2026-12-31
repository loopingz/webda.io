import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import {
  EventRepository,
  MemoryRepository,
  ModelLink,
  ModelLinksArray,
  ModelLinksSimpleArray,
  ModelRefCustomMap,
  registerRepository,
  useRepository,
  UuidModel
} from "@webda/models";
import { changeParameters, WebdaApplicationTest } from "../test/index.js";
import { TestApplication } from "../test/objects.js";
import { useApplication } from "../application/hooks.js";
import { useCore } from "../core/hooks.js";
import type { Application } from "../application/application.js";
import { Mapper, MapperParameters } from "./mapper.service.js";

/*
 * Test models: plain attributes holding the keys, the relations are declared by the metadata given to addModel
 */
class MpCompany extends UuidModel {
  name?: string;
  staff?: any[];
  crew?: any[];
  fans?: any[];
  kids?: any[];
}
class MpSubsidiary extends MpCompany {}
class MpMember extends UuidModel {
  name?: string;
  role?: string;
  rank?: number;
  visits?: number;
  employer?: any;
  companies?: any[];
  byKey?: Record<string, any>;
  view?: string;
  alien?: string;
  sponsor?: ModelLink<MpCompany>;
  partners?: ModelLinksSimpleArray<MpCompany>;
  clients?: ModelLinksArray<MpCompany, { since: number }>;
  rivals?: Record<string, ModelRefCustomMap<MpCompany, { since: number }>>;
  hired?: Date;
}
class MpManager extends MpMember {}
class MpChild extends UuidModel {
  company?: string;
}
class MpView extends UuidModel {
  members?: any[];
}
/** A model without a primary key: no store registers a repository for it */
class MpAlien {
  uuid?: string;
}

/**
 * A repository whose store can fail, or that computes its attributes
 */
class FlakyRepository extends EventRepository<any> {
  /** `get` calls that succeed before the next ones fail */
  gets = Infinity;
  /** collection writes that fail before the next ones succeed */
  failures = 0;
  computes = false;

  computesAttribute(attribute: string): boolean {
    return this.computes || super.computesAttribute(attribute);
  }

  async get(key: any): Promise<any> {
    if (this.gets-- <= 0) throw new Error("store down");
    return super.get(key);
  }

  async upsertItemToCollection(...args: any[]): Promise<void> {
    if (this.failures-- > 0) throw new Error("the list moved");
    return (super.upsertItemToCollection as any)(...args);
  }
}

const NS = "WebdaTest";
const MEMBER = `${NS}/MpMember`;
/** Attributes of a member copied in `fans`: a link of each kind, and a date */
const COPIED = ["sponsor", "partners", "clients", "rivals", "hired"];
const MODELS: [string, any, any][] = [
  [
    "MpCompany",
    MpCompany,
    {
      maps: [
        {
          attribute: "staff",
          model: MEMBER,
          targetLink: "employer",
          targetAttributes: ["name", "role", "rank", "uuid"]
        },
        { attribute: "crew", model: MEMBER, targetLink: "companies", targetAttributes: ["uuid"] },
        { attribute: "fans", model: MEMBER, targetLink: "byKey", targetAttributes: ["name", ...COPIED, "uuid"] },
        { attribute: "kids", model: `${NS}/MpChild`, targetLink: "company", targetAttributes: ["uuid"] },
        // An unknown model lists nothing
        { attribute: "ghosts", model: `${NS}/MpNobody`, targetLink: "company", targetAttributes: ["uuid"] }
      ]
    }
  ],
  ["MpSubsidiary", MpSubsidiary, {}],
  [
    "MpMember",
    MpMember,
    {
      links: [
        { attribute: "employer", model: `${NS}/MpCompany`, type: "LINK" },
        { attribute: "companies", model: `${NS}/MpCompany`, type: "LINKS_ARRAY" },
        { attribute: "byKey", model: `${NS}/MpCompany`, type: "LINKS_MAP" },
        { attribute: "sponsor", model: `${NS}/MpCompany`, type: "LINK" },
        { attribute: "partners", model: `${NS}/MpCompany`, type: "LINKS_SIMPLE_ARRAY" },
        { attribute: "clients", model: `${NS}/MpCompany`, type: "LINKS_ARRAY" },
        { attribute: "rivals", model: `${NS}/MpCompany`, type: "LINKS_MAP" }
      ]
    }
  ],
  ["MpManager", MpManager, {}],
  ["MpChild", MpChild, { parent: { attribute: "company", model: `${NS}/MpCompany` } }],
  // The link is not declared by the mapped model: a single one
  [
    "MpView",
    MpView,
    { maps: [{ attribute: "members", model: MEMBER, targetLink: "view", targetAttributes: ["uuid"] }] }
  ],
  [
    "MpAlien",
    MpAlien,
    { maps: [{ attribute: "staff", model: MEMBER, targetLink: "alien", targetAttributes: ["uuid"] }] }
  ]
];

for (const [name, clazz] of MODELS) {
  clazz.registerSerializer?.(true, `${NS}/${name}`);
}

/**
 * Register the test models, with their relations, in the application
 * @param app - the application
 */
function addModels(app: Application): void {
  for (const [name, clazz, relations] of MODELS) {
    // An ancestor is compiled as an identifier, and replaced by its class once loaded
    const ancestors = clazz === MpManager ? [MpMember] : clazz === MpSubsidiary ? [`${NS}/MpCompany`] : [];
    app.addModel(`${NS}/${name}`, clazz, {
      Identifier: `${NS}/${name}`,
      Ancestors: ancestors,
      Subclasses: [],
      Relations: relations,
      PrimaryKey: clazz === MpAlien ? undefined : ["uuid"],
      Events: [],
      Schemas: {},
      Actions: {},
      Import: "",
      Plural: name + "s",
      Reflection: {}
    } as any);
  }
}

/**
 * One event repository per model; a subclass shares the storage of its ancestor
 */
function registerRepositories(): void {
  const companies = new Map<string, string>();
  const members = new Map<string, string>();
  for (const [, clazz] of MODELS) {
    if (clazz === MpAlien) continue;
    const storage =
      clazz === MpCompany || clazz === MpSubsidiary
        ? companies
        : clazz === MpMember || clazz === MpManager
          ? members
          : undefined;
    registerRepository(
      clazz,
      new FlakyRepository(clazz, ["uuid"], new MemoryRepository(clazz, ["uuid"], undefined, storage)) as any
    );
  }
}

/**
 * @param model - a model
 * @returns its repository
 */
function repo(model: any): FlakyRepository {
  return useRepository(model) as any;
}

/**
 * @param uuid - a company
 * @returns the company as stored
 */
async function company(uuid: string): Promise<any> {
  return JSON.parse(JSON.stringify(await repo(MpCompany).get(uuid)));
}

/**
 * Count the writes of a repository
 * @param model - the model
 * @returns the events emitted after a write
 */
function writesOf(model: any): string[] {
  const writes: string[] = [];
  for (const event of ["Patched", "PartialUpdated", "Updated"]) {
    useRepository(model).on(event as any, () => {
      writes.push(event);
    });
  }
  return writes;
}

@suite
class MapperTest extends WebdaApplicationTest {
  getTestConfiguration(): string | undefined {
    return process.cwd() + "/../../sample-app";
  }

  protected async buildWebda() {
    const core = await super.buildWebda();
    addModels(useApplication<Application>());
    return core;
  }

  /**
   * @returns the service declared by the Core
   */
  get mapper(): Mapper {
    return useCore().getService<Mapper>("Mapper");
  }

  async beforeEach() {
    await super.beforeEach();
    registerRepositories();
    this.mapper.hookRepositories();
    // Idempotent: an item is written once
    this.mapper.hookRepositories();
  }

  @test
  async declaredByTheCore() {
    assert.ok(this.mapper instanceof Mapper);
    assert.strictEqual(this.mapper.getParameters().enabled, true);
    assert.strictEqual(this.mapper.getParameters().attempts, 3);
    assert.strictEqual(this.mapper.isCritical(), true);
    assert.deepStrictEqual(this.mapper.mappedOf("Unknown"), []);
    assert.deepStrictEqual(this.mapper.ownedOf("Unknown"), []);
    // An entry of the application models can be undefined
    this.mapper["buildIndex"]({ ...useApplication().getModels(), Broken: undefined } as any);
    assert.strictEqual(this.mapper.ownedOf(`${NS}/MpSubsidiary`).length, 4);
    assert.strictEqual(this.mapper.mappedOf(`${NS}/MpManager`).length, 5);
  }

  @test
  async aNewOwnerStartsEmpty() {
    await MpCompany.create({ uuid: "c1", name: "one" } as any);
    assert.deepStrictEqual(await company("c1"), { uuid: "c1", name: "one", staff: [], crew: [], fans: [], kids: [] });
    await MpSubsidiary.create({ uuid: "c2", staff: [{ uuid: "kept" }] } as any);
    const subsidiary = await company("c2");
    assert.deepStrictEqual(subsidiary.staff, [{ uuid: "kept" }]);
    assert.deepStrictEqual(subsidiary.kids, []);
    // Created from plain data
    await repo(MpCompany).create({ uuid: "c3" } as any);
    assert.ok(await repo(MpCompany).exists("c3"));
  }

  @test
  async createdObjectsAreListed() {
    await MpCompany.create({ uuid: "c1" } as any);
    await MpMember.create({ uuid: "m1", name: "Ada", role: "cto", visits: 3, employer: "c1" } as any);
    await MpManager.create({ uuid: "m2", name: "Bob", employer: "c1" } as any);
    await MpMember.create({ uuid: "m3", name: "Nobody" } as any);
    await MpMember.create({ uuid: "m4", employer: "missing" } as any);
    await MpChild.create({ uuid: "k1", company: "c1" } as any);
    const c1 = await company("c1");
    assert.deepStrictEqual(c1.staff, [
      { uuid: "m1", name: "Ada", role: "cto" },
      { uuid: "m2", name: "Bob" }
    ]);
    assert.deepStrictEqual(c1.kids, [{ uuid: "k1" }]);
    assert.deepStrictEqual(c1.crew, []);
  }

  @test
  async withoutReadBackTheObjectIsNotReadAgain() {
    const read = vi.spyOn(this.mapper as any, "readStored");
    await MpCompany.create({ uuid: "c1" } as any);
    await MpCompany.create({ uuid: "c2" } as any);
    await MpMember.create({ uuid: "m1", name: "Ada", employer: "c1" } as any);
    assert.strictEqual(read.mock.calls.length, 1);
    const parameters = this.mapper.getParameters();
    const former = parameters.readBack;
    try {
      // A single instance writes the objects
      parameters.readBack = false;
      await MpMember.create({ uuid: "m2", name: "Bob", employer: "c1" } as any);
      await (await MpMember.ref("m1").get()).patch({ employer: "c2" } as any);
      assert.strictEqual(read.mock.calls.length, 1);
      assert.deepStrictEqual((await company("c1")).staff, [{ uuid: "m2", name: "Bob" }]);
      assert.deepStrictEqual((await company("c2")).staff, [{ uuid: "m1", name: "Ada" }]);
    } finally {
      parameters.readBack = former;
    }
  }

  /**
   * Keep the lists as written from the object of the event: the test models are not compiled, a link object is
   * stored with its internals and is not read back as a link
   */
  eventObjectsAreStored(): void {
    vi.spyOn(this.mapper as any, "readStored").mockImplementation(async (_repository, _id, current) => current);
  }

  async afterEach() {
    vi.restoreAllMocks();
    await super.afterEach();
  }

  @test
  async everyKindOfLink() {
    this.eventObjectsAreStored();
    for (const uuid of ["c1", "c2", "3"]) await MpCompany.create({ uuid } as any);
    await MpMember.create({
      uuid: "m1",
      name: "Ada",
      // A reference, twice the same owner, a number and what is not a key
      employer: { getPrimaryKey: () => "c1" },
      companies: ["c1", { uuid: "c2" }, "c1", 3, null],
      byKey: { c2: { since: 1 } }
    } as any);
    assert.deepStrictEqual((await company("c1")).staff, [{ uuid: "m1", name: "Ada" }]);
    assert.deepStrictEqual((await company("c1")).crew, [{ uuid: "m1" }]);
    assert.deepStrictEqual((await company("c2")).crew, [{ uuid: "m1" }]);
    assert.deepStrictEqual((await company("3")).crew, [{ uuid: "m1" }]);
    assert.deepStrictEqual((await company("c2")).fans, [{ uuid: "m1", name: "Ada" }]);
    assert.deepStrictEqual((await company("c1")).fans, []);
  }

  @test
  async copiedLinksKeepTheirKeys() {
    this.eventObjectsAreStored();
    await MpCompany.create({ uuid: "c1" } as any);
    const companies = useRepository(MpCompany);
    const sponsor = new ModelLink(MpCompany);
    sponsor.set("c2");
    const hired = new Date("2026-01-02T03:04:05.000Z");
    const member = {
      uuid: "m1",
      byKey: { c1: {} },
      sponsor,
      partners: new ModelLinksSimpleArray(MpCompany, ["c2", "c3"] as any),
      clients: new ModelLinksArray(companies as any, [{ uuid: "c2", since: 1 }] as any),
      rivals: { c3: new ModelRefCustomMap("c3" as any, companies as any, { since: 2 }) },
      hired
    };
    const expected = {
      uuid: "m1",
      sponsor: "c2",
      partners: ["c2", "c3"],
      clients: [{ uuid: "c2", since: 1 }],
      rivals: { c3: { since: 2 } },
      hired: hired.toISOString()
    };
    await repo(MpMember).create(member as any);
    assert.deepStrictEqual((await company("c1")).fans, [expected]);
    // What is not a link is copied as it is
    assert.ok((await repo(MpCompany).get("c1")).fans[0].hired instanceof Date);

    // The same links are the same item
    const writes = writesOf(MpCompany);
    await repo(MpMember).update(member as any);
    assert.deepStrictEqual(writes, []);

    // An item written without its key is corrected
    await repo(MpCompany).patch("c1", { fans: [{ ...expected, hired, sponsor: {} }] } as any);
    await repo(MpMember).update(member as any);
    assert.deepStrictEqual((await company("c1")).fans, [expected]);

    sponsor.set("c3");
    await repo(MpMember).update(member as any);
    assert.strictEqual((await company("c1")).fans[0].sponsor, "c3");
  }

  @test
  async updatesMoveAndRefreshTheItem() {
    await MpCompany.create({ uuid: "c1" } as any);
    await MpCompany.create({ uuid: "c2" } as any);
    await MpMember.create({ uuid: "m0", name: "Zed", employer: "c1" } as any);
    const member = await MpMember.create({ uuid: "m1", name: "Ada", employer: "c1" } as any);
    const writes = writesOf(MpCompany);

    // Nothing changed for the owner
    await repo(MpMember).update(member as any);
    assert.deepStrictEqual(writes, []);

    member.name = "Ada L.";
    await repo(MpMember).update(member as any);
    assert.deepStrictEqual((await company("c1")).staff, [
      { uuid: "m0", name: "Zed" },
      { uuid: "m1", name: "Ada L." }
    ]);

    member.employer = "c2";
    await repo(MpMember).update(member as any);
    assert.deepStrictEqual((await company("c1")).staff, [{ uuid: "m0", name: "Zed" }]);
    assert.deepStrictEqual((await company("c2")).staff, [{ uuid: "m1", name: "Ada L." }]);

    // The owners could not be read before the write: the item is still written
    repo(MpMember).gets = 0;
    await repo(MpMember).update({ uuid: "m1", name: "Plain", employer: "c2" } as any);
    repo(MpMember).gets = Infinity;
    assert.deepStrictEqual((await company("c2")).staff, [{ uuid: "m1", name: "Plain" }]);
  }

  @test
  async patchesReadTheOwnersOnlyWhenNeeded() {
    await MpCompany.create({ uuid: "c1" } as any);
    await MpCompany.create({ uuid: "c2" } as any);
    await MpMember.create({ uuid: "m1", name: "Ada", employer: "c1" } as any);
    const writes = writesOf(MpCompany);

    // Not copied: the object is not read
    repo(MpMember).gets = 1;
    await repo(MpMember).patch("m1", { visits: 2 } as any);
    assert.deepStrictEqual(writes, []);
    repo(MpMember).gets = Infinity;

    await repo(MpMember).patch("m1", { role: "cto" } as any);
    assert.deepStrictEqual((await company("c1")).staff, [{ uuid: "m1", name: "Ada", role: "cto" }]);
    await repo(MpMember).patch("m1", { employer: "c2" } as any);
    assert.deepStrictEqual((await company("c1")).staff, []);
    assert.deepStrictEqual((await company("c2")).staff, [{ uuid: "m1", name: "Ada", role: "cto" }]);
  }

  @test
  async partialUpdates() {
    await MpCompany.create({ uuid: "c1" } as any);
    await MpCompany.create({ uuid: "c2" } as any);
    await MpMember.create({ uuid: "m1", name: "Ada", role: "cto", rank: 1, visits: 1, employer: "c1" } as any);
    const members = repo(MpMember);
    const writes = writesOf(MpCompany);

    await members.incrementAttribute("m1", "visits" as any);
    await members.incrementAttributes("m1", { visits: 1 } as any);
    assert.deepStrictEqual(writes, []);
    await members.incrementAttribute("m1", { property: "rank", value: 2 } as any);
    assert.deepStrictEqual((await company("c1")).staff, [{ uuid: "m1", name: "Ada", role: "cto", rank: 3 }]);
    await members.removeAttribute("m1", "role" as any);
    assert.deepStrictEqual((await company("c1")).staff, [{ uuid: "m1", name: "Ada", rank: 3 }]);

    await members.upsertItemToCollection("m1", "companies" as any, "c2" as any);
    await members.upsertItemToCollection("m1", "companies" as any, "c1" as any);
    assert.deepStrictEqual((await company("c2")).crew, [{ uuid: "m1" }]);
    await members.deleteItemFromCollection("m1", "companies" as any, 0);
    assert.deepStrictEqual((await company("c2")).crew, []);
    assert.deepStrictEqual((await company("c1")).crew, [{ uuid: "m1" }]);

    await members.removeAttribute("m1", "employer" as any);
    assert.deepStrictEqual((await company("c1")).staff, []);

    // Gone once written: left to its Deleted event
    await members.patch("m1", { employer: "c1" } as any);
    members.gets = 1;
    await members.removeAttribute("m1", "rank" as any);
    members.gets = Infinity;
    assert.deepStrictEqual((await company("c1")).staff, [{ uuid: "m1", name: "Ada", rank: 3 }]);
  }

  @test
  async deletedObjectsAreRemoved() {
    await MpCompany.create({ uuid: "c1" } as any);
    await MpMember.create({ uuid: "m1", employer: "c1", companies: ["c1"] } as any);
    await MpMember.create({ uuid: "m2", employer: "c1" } as any);
    await MpMember.create({ uuid: "m3", employer: "c1" } as any);
    await repo(MpMember).delete("m1");
    assert.deepStrictEqual((await company("c1")).staff, [{ uuid: "m2" }, { uuid: "m3" }]);
    assert.deepStrictEqual((await company("c1")).crew, []);

    // The owners could not be read before the delete: the item stays until the lists are computed again
    repo(MpMember).gets = 0;
    await repo(MpMember).delete("m2");
    repo(MpMember).gets = Infinity;
    assert.deepStrictEqual((await company("c1")).staff, [{ uuid: "m2" }, { uuid: "m3" }]);
    assert.strictEqual(await this.mapper.recompute(), 1);
    assert.deepStrictEqual((await company("c1")).staff, [{ uuid: "m3" }]);

    // Already removed from the list
    await repo(MpCompany).patch("c1", { staff: [] } as any);
    await repo(MpMember).delete("m3");
    assert.deepStrictEqual((await company("c1")).staff, []);
  }

  @test
  async computedAndUnstoredOwnersAreLeftAlone() {
    repo(MpView).computes = true;
    await MpView.create({ uuid: "v1" } as any);
    await MpMember.create({ uuid: "m1", view: "v1", alien: "a1" } as any);
    const view = JSON.parse(JSON.stringify(await repo(MpView).get("v1")));
    assert.deepStrictEqual(view, { uuid: "v1" });
    assert.strictEqual(await this.mapper.recompute(), 0);

    repo(MpView).computes = false;
    assert.strictEqual(await this.mapper.recompute(`${NS}/MpView`, true), 1);
    assert.strictEqual(await this.mapper.recompute(`${NS}/MpChild`), 0);
    assert.strictEqual(await this.mapper.recompute(MEMBER), 1);
    assert.deepStrictEqual((await repo(MpView).get("v1")).members, [{ uuid: "m1" }]);
  }

  @test
  async aListThatMovesIsReadAgain() {
    await MpCompany.create({ uuid: "c1" } as any);
    const logs: string[] = [];
    const log = this.mapper.log;
    this.mapper.log = (level: any, ...args: any[]) => void logs.push(`${level} ${args[0]}`);
    try {
      repo(MpCompany).failures = 2;
      await MpMember.create({ uuid: "m1", employer: "c1" } as any);
      assert.deepStrictEqual((await company("c1")).staff, [{ uuid: "m1" }]);
      assert.deepStrictEqual(logs, []);

      // The write of the object is kept, the list is corrected later
      repo(MpCompany).failures = 3;
      await MpMember.create({ uuid: "m2", employer: "c1" } as any);
      repo(MpCompany).failures = 0;
      assert.ok(await repo(MpMember).exists("m2"));
      assert.deepStrictEqual(logs, [
        `WARN ${NS}/MpCompany.staff is not up to date for ${MEMBER} "m2": run 'webda mapper recompute'`
      ]);
      assert.deepStrictEqual((await company("c1")).staff, [{ uuid: "m1" }]);
    } finally {
      this.mapper.log = log;
    }
  }

  @test
  async concurrentWritesOfOneObject() {
    for (const uuid of ["c1", "c2", "c3"]) await MpCompany.create({ uuid } as any);
    await MpMember.create({ uuid: "m1", name: "Ada", employer: "c1" } as any);
    // A patch of a copied attribute while another one moves the object
    await Promise.all([
      repo(MpMember).patch("m1", { name: "Ada L." } as any),
      repo(MpMember).patch("m1", { employer: "c2" } as any)
    ]);
    assert.deepStrictEqual((await company("c1")).staff, []);
    assert.deepStrictEqual((await company("c2")).staff, [{ uuid: "m1", name: "Ada L." }]);
    // Whatever the order
    await Promise.all([
      repo(MpMember).patch("m1", { employer: "c3" } as any),
      repo(MpMember).patch("m1", { name: "Ada" } as any),
      repo(MpMember).patch("m1", { visits: 2 } as any),
      repo(MpMember).incrementAttributes("m1", [{ property: "rank", value: 1 }] as any)
    ]);
    assert.deepStrictEqual((await company("c2")).staff, []);
    assert.deepStrictEqual((await company("c3")).staff, [{ uuid: "m1", name: "Ada", rank: 1 }]);
    // A patch racing a delete leaves no item
    await Promise.all([repo(MpMember).patch("m1", { name: "Gone" } as any), repo(MpMember).delete("m1")]);
    assert.deepStrictEqual((await company("c3")).staff, []);
    assert.strictEqual(this.mapper["pending"].get(repo(MpMember))!.size, 0);
    assert.strictEqual(await this.mapper.recompute(undefined, true), 0);
  }

  @test
  async writesThatFailedInTheStoreAreForgotten() {
    await MpCompany.create({ uuid: "c1" } as any);
    await MpCompany.create({ uuid: "c2" } as any);
    await MpMember.create({ uuid: "m1", employer: "c1" } as any);
    const members = repo(MpMember);
    const pending = this.mapper["pending"].get(members)!;
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(1_000);
      // The owners are read, the write never completes
      await this.mapper["before"](members, "m1");
      await this.mapper["before"](members, "missing");
      assert.strictEqual(pending.get("m1")!.writes, 1);
      // Soon after, the next write may overlap it: the object is read again
      now.mockReturnValue(2_000);
      await members.patch("m1", { employer: "c2" } as any);
      assert.deepStrictEqual((await company("c1")).staff, []);
      assert.deepStrictEqual((await company("c2")).staff, [{ uuid: "m1" }]);
      assert.strictEqual(pending.get("m1")!.overlap, true);
      // A creation while a write of the same key is known: its object is read again too
      await this.mapper["before"](members, "m2");
      await MpMember.create({ uuid: "m2", employer: "c2" } as any);
      assert.strictEqual(pending.get("m2")!.overlap, true);
      assert.deepStrictEqual((await company("c2")).staff, [{ uuid: "m1" }, { uuid: "m2" }]);
      await members.delete("m2");
      pending.delete("m2");
      // Later, it is taken as failed
      now.mockReturnValue(120_000);
      await members.patch("m1", { employer: "c1" } as any);
      assert.deepStrictEqual((await company("c1")).staff, [{ uuid: "m1" }]);
      assert.strictEqual(pending.has("m1"), false);
      // The ones of other objects are removed once they are many
      assert.strictEqual(pending.has("missing"), true);
      for (let i = 0; i < 1024; i++) {
        pending.set(`o${i}`, { ...pending.get("missing")!, updates: i % 2, since: 120_000 - (i < 10 ? 0 : 90_000) });
      }
      await this.mapper["before"](members, "m1");
      assert.strictEqual(pending.has("missing"), false);
      // The recent ones and the ones whose lists are being updated are kept
      assert.strictEqual(pending.size, 10 + 507 + 1);
    } finally {
      now.mockRestore();
    }
  }

  @test
  async recomputeSkipsAnObjectWithoutItsLinkKey() {
    await MpCompany.create({ uuid: "c1" } as any);
    await MpMember.create({ uuid: "m1", byKey: { c1: {} } } as any);
    await MpMember.create({ uuid: "m2", byKey: { c1: {} } } as any);
    await repo(MpCompany).patch("c1", { fans: [] } as any);
    const logs: string[] = [];
    const log = this.mapper.log;
    const itemOf = this.mapper["itemOf"].bind(this.mapper);
    this.mapper["itemOf"] = (map: any, uuid: string, object: any) => {
      // What a link without a key does when it is copied
      if (uuid === "m1" && map.attribute === "fans") throw new Error("Link has no key");
      return itemOf(map, uuid, object);
    };
    this.mapper.log = (level: any, ...args: any[]) => void logs.push(`${level} ${args[0]}`);
    try {
      assert.strictEqual(await this.mapper.recompute(), 1);
    } finally {
      this.mapper.log = log;
      delete (this.mapper as any).itemOf;
    }
    assert.deepStrictEqual((await company("c1")).fans, [{ uuid: "m2" }]);
    assert.deepStrictEqual(logs, [
      `WARN ${MEMBER} "m1" cannot be listed in ${NS}/MpCompany.fans: skipped`,
      "WARN 1 item(s) could not be computed and are not listed: see the warnings above"
    ]);
  }

  @test
  async recompute() {
    await MpCompany.create({ uuid: "c1" } as any);
    await MpCompany.create({ uuid: "c2" } as any);
    await MpMember.create({ uuid: "m1", name: "Ada", employer: "c1", companies: ["c1", "c2"] } as any);
    await MpManager.create({ uuid: "m2", name: "Bob", employer: "c1" } as any);
    assert.strictEqual(await this.mapper.recompute(), 0);

    // Written without the service, or in another order
    await repo(MpCompany).patch("c1", {
      staff: [
        { uuid: "m2", name: "Bob" },
        { uuid: "m1", name: "Ada" }
      ]
    } as any);
    assert.strictEqual(await this.mapper.recompute(), 0);
    await repo(MpCompany).patch("c1", { staff: [{ uuid: "m9" }, { uuid: "m1", name: "Old" }] } as any);
    await repo(MpCompany).removeAttribute("c2", "crew" as any);

    assert.strictEqual(await this.mapper.recomputeCommand(undefined, true), 0);
    assert.strictEqual(await this.mapper.recompute(undefined, true), 2);
    assert.strictEqual((await company("c1")).staff.length, 2);
    assert.strictEqual((await company("c1")).staff[0].uuid, "m9");

    assert.strictEqual(await this.mapper.recomputeCommand(), 0);
    assert.deepStrictEqual((await company("c1")).staff, [
      { uuid: "m1", name: "Ada" },
      { uuid: "m2", name: "Bob" }
    ]);
    assert.deepStrictEqual((await company("c2")).crew, [{ uuid: "m1" }]);
    assert.strictEqual(await this.mapper.recompute(), 0);
  }
}

/**
 * The mapper of another instance of the application: its own repositories, on the storage the instances share
 */
class ReplicaMapper extends Mapper {
  repositories = new Map<string, FlakyRepository>();

  /**
   * @param name - the name of the service
   * @param storages - the storage of the companies and of the members, shared by the instances
   */
  constructor(name: string, storages: { companies: Map<string, string>; members: Map<string, string> }) {
    super(name, new MapperParameters().load({ enabled: true, attempts: 3 }));
    for (const [identifier, clazz, storage] of [
      [`${NS}/MpCompany`, MpCompany, storages.companies],
      [MEMBER, MpMember, storages.members]
    ] as const) {
      this.repositories.set(
        identifier,
        new FlakyRepository(clazz, ["uuid"], new MemoryRepository(clazz, ["uuid"], undefined, storage)) as any
      );
    }
    this.hookRepositories();
  }

  /** @override */
  protected repositoryOf(identifier: string): any {
    return this.repositories.get(identifier);
  }

  /**
   * @returns the repository of the members of this instance
   */
  get members(): FlakyRepository {
    return this.repositories.get(MEMBER)!;
  }

  /**
   * @param uuid - a company
   * @returns its `staff`, as stored
   */
  async staff(uuid: string): Promise<any> {
    return JSON.parse(JSON.stringify(await this.repositories.get(`${NS}/MpCompany`)!.get(uuid))).staff;
  }
}

@suite
class MapperReplicasTest extends WebdaApplicationTest {
  getTestConfiguration(): string | undefined {
    return process.cwd() + "/../../sample-app";
  }

  protected async buildWebda() {
    const core = await super.buildWebda();
    addModels(useApplication<Application>());
    return core;
  }

  /**
   * @returns two instances of the application on one store, with the companies `c1` to `c3`
   */
  async replicas(): Promise<[ReplicaMapper, ReplicaMapper]> {
    const storages = { companies: new Map<string, string>(), members: new Map<string, string>() };
    const instances: [ReplicaMapper, ReplicaMapper] = [
      new ReplicaMapper("Replica1", storages),
      new ReplicaMapper("Replica2", storages)
    ];
    for (const uuid of ["c1", "c2", "c3"]) {
      await instances[0].repositories.get(`${NS}/MpCompany`)!.create({ uuid } as any);
    }
    return instances;
  }

  @test
  async eachInstanceKeepsTheLists() {
    const [first, second] = await this.replicas();
    await first.members.create({ uuid: "m1", name: "Ada", employer: "c1" } as any);
    await second.members.patch("m1", { employer: "c2" } as any);
    await first.members.patch("m1", { name: "Ada L." } as any);
    assert.deepStrictEqual(await first.staff("c1"), []);
    assert.deepStrictEqual(await second.staff("c2"), [{ uuid: "m1", name: "Ada L." }]);
    await second.members.delete("m1");
    assert.deepStrictEqual(await first.staff("c2"), []);
  }

  @test
  async anEventOlderThanTheStoreDoesNotBringAnItemBack() {
    const [first, second] = await this.replicas();
    await first.members.create({ uuid: "m1", name: "Ada", employer: "c1" } as any);
    // Both instances read the member, then write it: the second one renames what the first one moves
    await (first as any).before(first.members, "m1");
    await (second as any).before(second.members, "m1");
    const renamed = { ...(await second.members.get("m1")), name: "Ada L." };
    const stored = new MemoryRepository(MpMember, ["uuid"], undefined, (first.members as any).repository.storage);
    await stored.patch("m1", { employer: "c2" } as any);
    await (first as any).after(first.members, "m1", await first.members.get("m1"));
    await stored.patch("m1", { name: "Ada L." } as any);
    // The event of the second one carries the member as it read it: still in c1
    assert.strictEqual(renamed.employer, "c1");
    await (second as any).after(second.members, "m1", renamed);
    assert.deepStrictEqual(await first.staff("c1"), []);
    assert.deepStrictEqual(await first.staff("c2"), [{ uuid: "m1", name: "Ada L." }]);

    // Deleted by the other instance while the lists were written: no item is left
    await (second as any).before(second.members, "m1");
    const moved = { ...(await second.members.get("m1")), employer: "c3" };
    await stored.delete("m1");
    await (second as any).after(second.members, "m1", moved);
    assert.deepStrictEqual(await first.staff("c2"), []);
    assert.deepStrictEqual(await first.staff("c3"), []);

    // A store that does not answer says nothing of the member: the item written is kept
    await first.members.create({ uuid: "m2", employer: "c1" } as any);
    second.members.gets = 0;
    await (second as any).after(second.members, "m2", { uuid: "m2", name: "Kept", employer: "c1" });
    second.members.gets = Infinity;
    assert.deepStrictEqual(await first.staff("c1"), [{ uuid: "m2", name: "Kept" }]);
  }

  @test
  async aMemberWrittenWithoutEndIsReported() {
    const [first] = await this.replicas();
    await first.members.create({ uuid: "m1", name: "v0", employer: "c1" } as any);
    const logs: string[] = [];
    first.log = (level: any, ...args: any[]) => void logs.push(`${level} ${args[0]}`);
    // Another instance writes the member each time this one reads it
    let version = 0;
    vi.spyOn(first as any, "readStored").mockImplementation(async () => ({
      uuid: "m1",
      name: `v${++version}`,
      employer: "c1"
    }));
    await first.members.patch("m1", { name: "mine" } as any);
    assert.deepStrictEqual(logs, [
      `WARN ${MEMBER} "m1" is written faster than the lists of its owners: run 'webda mapper recompute'`
    ]);
    // The lists hold the last state that was read before the last attempt
    assert.deepStrictEqual(await first.staff("c1"), [{ uuid: "m1", name: "v2" }]);
    vi.restoreAllMocks();
    // An item that cannot be computed is reported when it is written, not compared
    vi.spyOn(first as any, "itemOf").mockImplementation(() => {
      throw new Error("no item");
    });
    assert.strictEqual((first as any).sameListing(first.members, "m1", { employer: "c1" }, { employer: "c2" }), true);
    vi.restoreAllMocks();
  }

  @test
  async anItemAddedByTwoInstancesIsListedOnce() {
    const [first, second] = await this.replicas();
    const stored = new MemoryRepository(MpMember, ["uuid"], undefined, (first.members as any).repository.storage);
    await stored.create({ uuid: "m1", name: "Ada", employer: "c1" } as any);
    const member = await first.members.get("m1");
    // Both read the list of c1 before one of them writes it
    await Promise.all([
      (first as any).after(first.members, "m1", member, undefined, false),
      (second as any).after(second.members, "m1", member, undefined, false)
    ]);
    assert.deepStrictEqual(await first.staff("c1"), [{ uuid: "m1", name: "Ada" }]);
    // A list that already holds it twice is corrected by the next write, or its removal
    const companies = first.repositories.get(`${NS}/MpCompany`)!;
    await companies.upsertItemToCollection("c1", "staff", { uuid: "m1", name: "Ada" });
    assert.strictEqual((await first.staff("c1")).length, 2);
    await first.members.patch("m1", { name: "Ada L." } as any);
    assert.deepStrictEqual(await first.staff("c1"), [{ uuid: "m1", name: "Ada L." }]);
    await companies.upsertItemToCollection("c1", "staff", { uuid: "m1", name: "Ada L." });
    await second.members.delete("m1");
    assert.deepStrictEqual(await first.staff("c1"), []);
  }
}

@suite
class MapperWithoutModuleTest extends WebdaApplicationTest {
  getTestConfiguration(): string | undefined {
    return process.cwd() + "/../../sample-app";
  }

  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    // An application not loading the @webda/core module
    delete app.getModdas()["Webda/Mapper"];
  }

  @test
  async declaredFromTheClass() {
    const service = useCore().getService<Mapper>("Mapper");
    assert.ok(service instanceof Mapper);
    assert.strictEqual(service.getParameters().enabled, true);
  }
}

@suite
class MapperDisabledTest extends WebdaApplicationTest {
  getTestConfiguration(): string | undefined {
    return process.cwd() + "/../../sample-app";
  }

  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    app.getCurrentConfiguration().services.Mapper = { type: "Webda/Mapper", enabled: false };
  }

  protected async buildWebda() {
    const core = await super.buildWebda();
    addModels(useApplication<Application>());
    return core;
  }

  async beforeEach() {
    await super.beforeEach();
    registerRepositories();
    useCore().getService<Mapper>("Mapper").hookRepositories();
  }

  @test
  async theListsAreKeptOnceEnabled() {
    await MpCompany.create({ uuid: "c1" } as any);
    await MpMember.create({ uuid: "m1", employer: "c1" } as any);
    assert.strictEqual((await company("c1")).staff, undefined);
    try {
      assert.deepStrictEqual(await changeParameters({ Mapper: { enabled: true } }), []);
      await MpCompany.create({ uuid: "c2" } as any);
      await MpMember.create({ uuid: "m2", employer: "c2" } as any);
      assert.deepStrictEqual((await company("c2")).staff, [{ uuid: "m2" }]);
      // An owner created without its lists
      await MpMember.create({ uuid: "m0", employer: "c1" } as any);
      assert.deepStrictEqual((await company("c1")).staff, [{ uuid: "m0" }]);
    } finally {
      await changeParameters({});
    }
    // Every listener is silent again
    await MpCompany.create({ uuid: "c3" } as any);
    await MpMember.create({ uuid: "m3", employer: "c3" } as any);
    await repo(MpMember).patch("m3", { employer: "c2" } as any);
    await repo(MpMember).delete("m3");
    assert.strictEqual((await company("c3")).staff, undefined);
    assert.deepStrictEqual((await company("c2")).staff, [{ uuid: "m2" }]);
  }
}
