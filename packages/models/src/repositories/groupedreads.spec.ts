import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { AsyncLocalStorage } from "node:async_hooks";
import { toPublicFormAsync } from "../dto.js";
import { UuidModel } from "../model.model.js";
import { InvalidKeyError, ModelNotFoundError } from "../errors.js";
import { ModelLink, ModelLinksSimpleArray } from "../relations.js";
import { EventRepository } from "./event.js";
import { hasReadGrouping, setReadGrouping, setReadGroupScope } from "./groupedreads.js";
import { registerRepository } from "./hooks.js";
import { MemoryRepository } from "./memory.js";

class Owner extends UuidModel {
  name: string;
  tags: string[];

  constructor(data?: { name?: string; uuid?: string; tags?: string[] }) {
    super(data);
    this.name = data?.name || "";
    this.tags = data?.tags || [];
  }
}
Owner.registerSerializer();

class Project extends UuidModel {
  name: string;

  constructor(data?: { name?: string; uuid?: string }) {
    super(data);
    this.name = data?.name || "";
  }
}
Project.registerSerializer();

/**
 * Register a repository counting its reads
 * @param model - the model
 * @returns the repository and its reads: the keys of each `get` and of each `getMany`
 */
function counted(model: any) {
  const memory: any = new MemoryRepository(model, ["uuid"]);
  const repository: any = new EventRepository(model, ["uuid"], memory);
  const reads = { get: [] as string[], getMany: [] as string[][] };
  const get = repository.get.bind(repository);
  const getMany = repository.getMany.bind(repository);
  repository.get = (key: string) => (reads.get.push(key), get(key));
  repository.getMany = (keys: string[]) => (reads.getMany.push([...keys]), getMany(keys));
  registerRepository(model, repository);
  return { repository, reads };
}

/**
 * Build a link
 * @param model - the model linked
 * @param key - the key of the target
 * @returns the link
 */
function link<T extends UuidModel>(model: new (...args: any[]) => T, key: string): ModelLink<T> {
  return new ModelLink<T>(model as any).set(key);
}

@suite
class GroupedReadsTest {
  owners: ReturnType<typeof counted>;
  projects: ReturnType<typeof counted>;

  async beforeEach() {
    this.owners = counted(Owner);
    this.projects = counted(Project);
    for (let i = 0; i < 5; i++) {
      await Owner.create({ uuid: `o${i}`, name: `owner ${i}`, tags: ["a"] } as any);
      await Project.create({ uuid: `p${i}`, name: `project ${i}` } as any);
    }
    setReadGroupScope(undefined);
  }

  @test
  async theLinksReadByThePublicFormsOfAPageAreOneRead() {
    /** Sends the name of its owner */
    class Task extends UuidModel {
      owner: ModelLink<Owner>;
      /**
       * Read the owner
       * @returns the public form
       */
      async toDTOAsync(): Promise<{ uuid: string; owner: string }> {
        return { uuid: this.uuid, owner: (await this.owner.get()).name };
      }
    }
    const page = Array.from({ length: 5 }, (_, i) =>
      Object.assign(new Task(), { uuid: `t${i}`, owner: link(Owner, `o${i % 3}`) })
    );
    assert.deepStrictEqual(await toPublicFormAsync(page), [
      { uuid: "t0", owner: "owner 0" },
      { uuid: "t1", owner: "owner 1" },
      { uuid: "t2", owner: "owner 2" },
      { uuid: "t3", owner: "owner 0" },
      { uuid: "t4", owner: "owner 1" }
    ]);
    assert.deepStrictEqual(this.owners.reads, { get: [], getMany: [["o0", "o1", "o2", "o0", "o1"]] });
  }

  @test
  async readsOfATickAreGroupedOutsideNode() {
    const node = globalThis.process;
    let reads: Promise<Owner>[];
    (globalThis as any).process = undefined;
    try {
      reads = [link(Owner, "o0").get(), link(Owner, "o1").get()];
    } finally {
      globalThis.process = node;
    }
    assert.deepStrictEqual(
      (await Promise.all(reads)).map(owner => owner.name),
      ["owner 0", "owner 1"]
    );
    assert.deepStrictEqual(this.owners.reads, { get: [], getMany: [["o0", "o1"]] });
  }

  @test
  async linksAskedTogetherAreReadTogether() {
    const owners = await Promise.all(["o3", "o0", "o4"].map(key => link(Owner, key).get()));
    assert.deepStrictEqual(
      owners.map(owner => owner.name),
      ["owner 3", "owner 0", "owner 4"]
    );
    assert.ok(owners.every(owner => owner instanceof Owner));
    assert.deepStrictEqual(this.owners.reads, { get: [], getMany: [["o3", "o0", "o4"]] });
  }

  @test
  async oneReadPerRepository() {
    const [owner, project, other] = await Promise.all([
      link(Owner, "o1").get(),
      link(Project, "p1").get(),
      link(Project, "p2").get()
    ]);
    assert.deepStrictEqual([owner.name, project.name, other.name], ["owner 1", "project 1", "project 2"]);
    // A read alone is the one of get()
    assert.deepStrictEqual(this.owners.reads, { get: ["o1"], getMany: [] });
    assert.deepStrictEqual(this.projects.reads, { get: [], getMany: [["p1", "p2"]] });
  }

  @test
  async referencesAndListsOfLinksAreGrouped() {
    const list = new ModelLinksSimpleArray<Owner>(Owner as any, ["o0", "o1"]);
    const owners = await Promise.all([...list.map(item => item.get()), Owner.ref("o2").get()]);
    assert.deepStrictEqual(
      owners.map(owner => owner.name),
      ["owner 0", "owner 1", "owner 2"]
    );
    assert.deepStrictEqual(this.owners.reads, { get: [], getMany: [["o0", "o1", "o2"]] });
  }

  @test
  async readsAskedAfterAnAwaitJoinTheGroup() {
    const later = async (key: string) => {
      await Promise.resolve();
      await Promise.resolve();
      return link(Owner, key).get();
    };
    await Promise.all([link(Owner, "o0").get(), later("o1"), later("o2")]);
    assert.deepStrictEqual(this.owners.reads, { get: [], getMany: [["o0", "o1", "o2"]] });
  }

  @test
  async aLoopIsNotGrouped() {
    for (const key of ["o0", "o1"]) {
      await link(Owner, key).get();
    }
    assert.deepStrictEqual(this.owners.reads, { get: ["o0", "o1"], getMany: [] });
  }

  @test
  async aMissingTargetRejectsItsCallerOnly() {
    const results = await Promise.allSettled([
      link(Owner, "o0").get(),
      link(Owner, "missing").get(),
      link(Owner, "missing").getOrNull(),
      link(Owner, "o1").get()
    ]);
    assert.deepStrictEqual(
      results.map(result => result.status),
      ["fulfilled", "rejected", "fulfilled", "fulfilled"]
    );
    const alone = await link(Owner, "missing")
      .get()
      .catch(err => err);
    assert.ok(alone instanceof ModelNotFoundError);
    const grouped = (results[1] as PromiseRejectedResult).reason;
    assert.ok(grouped instanceof ModelNotFoundError);
    assert.strictEqual(grouped.message, alone.message);
    assert.strictEqual((results[2] as PromiseFulfilledResult<any>).value, null);
    assert.strictEqual((results[3] as PromiseFulfilledResult<any>).value.name, "owner 1");
  }

  @test
  async aRefusedKeyRejectsItsCallerOnly() {
    const results = await Promise.allSettled([
      link(Owner, "o0").get(),
      Owner.ref("o\u0000").get(),
      link(Owner, "o1").get()
    ]);
    assert.deepStrictEqual(
      results.map(result => result.status),
      ["fulfilled", "rejected", "fulfilled"]
    );
    assert.ok((results[1] as PromiseRejectedResult).reason instanceof InvalidKeyError);
    assert.deepStrictEqual(this.owners.reads.getMany, [["o0", "o1"]]);
  }

  @test
  async aFailedGroupIsReadOneByOne() {
    const getMany = this.owners.repository.getMany;
    this.owners.repository.getMany = async (keys: string[]) => {
      getMany(keys);
      throw new Error("store is down");
    };
    const failing = this.owners.repository.get;
    this.owners.repository.get = async (key: string) => {
      if (key === "o1") throw new Error(`cannot read ${key}`);
      return failing(key);
    };
    const results = await Promise.allSettled(["o0", "o1", "o2"].map(key => link(Owner, key).get()));
    assert.deepStrictEqual(
      results.map(result => (result.status === "fulfilled" ? result.value.name : result.reason.message)),
      ["owner 0", "cannot read o1", "owner 2"]
    );
    assert.deepStrictEqual(this.owners.reads.getMany, [["o0", "o1", "o2"]]);
  }

  @test
  async theSameTargetIsAnObjectPerCaller() {
    const [first, second] = await Promise.all([link(Owner, "o0").get(), link(Owner, "o0").get()]);
    assert.notStrictEqual(first, second);
    first.name = "changed";
    first.tags.push("b");
    assert.strictEqual(second.name, "owner 0");
    assert.deepStrictEqual(second.tags, ["a"]);
    assert.deepStrictEqual(this.owners.reads, { get: [], getMany: [["o0", "o0"]] });
  }

  @test
  async groupingCanBeTurnedOff() {
    assert.strictEqual(hasReadGrouping(this.owners.repository), true);
    setReadGrouping(this.owners.repository, false);
    assert.strictEqual(hasReadGrouping(this.owners.repository), false);
    await Promise.all([
      link(Owner, "o0").get(),
      link(Owner, "o1").get(),
      link(Project, "p0").get(),
      Project.ref("p1").get()
    ]);
    assert.deepStrictEqual(this.owners.reads, { get: ["o0", "o1"], getMany: [] });
    assert.deepStrictEqual(this.projects.reads, { get: [], getMany: [["p0", "p1"]] });
    setReadGrouping(this.owners.repository, true);
    await Promise.all([link(Owner, "o0").get(), link(Owner, "o1").get()]);
    assert.deepStrictEqual(this.owners.reads.getMany, [["o0", "o1"]]);
  }

  @test
  async aRepositoryWithoutGetManyIsReadOneByOne() {
    this.owners.repository.getMany = undefined;
    const owners = await Promise.all([link(Owner, "o0").get(), link(Owner, "o1").get()]);
    assert.deepStrictEqual(
      owners.map(owner => owner.name),
      ["owner 0", "owner 1"]
    );
    assert.deepStrictEqual(this.owners.reads.get, ["o0", "o1"]);
  }

  @test
  async callersOfTwoScopesAreNotGrouped() {
    const storage = new AsyncLocalStorage<{ name: string }>();
    const seen: (string | undefined)[] = [];
    const getMany = this.owners.repository.getMany;
    this.owners.repository.getMany = (keys: string[]) => {
      seen.push(storage.getStore()?.name);
      return getMany(keys);
    };
    setReadGroupScope(() => [storage.getStore()]);
    const first = { name: "first" };
    const second = { name: "second" };
    const read = (scope: { name: string }, keys: string[]) =>
      storage.run(scope, async () => {
        const owners = await Promise.all(keys.map(key => link(Owner, key).get()));
        // Each caller goes on where it was
        assert.strictEqual(storage.getStore(), scope);
        return owners.map(owner => owner.name);
      });
    const results = await Promise.all([
      read(first, ["o0", "o1"]),
      read(second, ["o2", "o3"]),
      read(first, ["o4", "o0"])
    ]);
    assert.deepStrictEqual(results, [
      ["owner 0", "owner 1"],
      ["owner 2", "owner 3"],
      ["owner 4", "owner 0"]
    ]);
    assert.deepStrictEqual(this.owners.reads.getMany, [
      ["o0", "o1", "o4", "o0"],
      ["o2", "o3"]
    ]);
    // The group is read where its callers are
    assert.deepStrictEqual(seen, ["first", "second"]);
  }
}
