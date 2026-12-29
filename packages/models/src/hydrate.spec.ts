import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { ModelNotFoundError } from "./errors";
import { hydrateLinks, type HydratePath } from "./hydrate";
import { UuidModel } from "./model.model";
import { changesOf } from "./tracking";
import { ModelLink, ModelLinksArray, ModelLinksSimpleArray, ModelParent, ModelRef, ModelRelated } from "./relations";
import { registerRepository, useRepository } from "./repositories/hooks";
import { MemoryRepository } from "./repositories/memory";
import { WEBDA_STORAGE } from "./storable";
import type { NumericPropertyPaths, PropertyPaths } from "./types";

/**
 * Accessor of a relation, as `@webda/content-mapper` generates it
 * @param name - the attribute
 * @param type - the class of the relation
 * @param create - builds the relation from a stored value
 * @returns the property descriptor
 */
function relation(name: string, type: any, create: (value: any, current?: any) => any): PropertyDescriptor {
  return {
    get() {
      return this[WEBDA_STORAGE][name];
    },
    set(value: any) {
      this[WEBDA_STORAGE][name] =
        value instanceof type || value === undefined || value === null
          ? value
          : create(value, this[WEBDA_STORAGE][name]);
    }
  };
}

/**
 * Accessor of a single link
 * @param name - the attribute
 * @param target - the linked model
 * @returns the property descriptor
 */
function link(name: string, target: () => any): PropertyDescriptor {
  return relation(name, ModelLink, (value, current) => (current || new ModelLink(target())).set(value));
}

class Customer extends UuidModel {
  name: string;
  constructor(data?: any) {
    super(data);
    this.name = data?.name;
  }
}

class User extends UuidModel {
  name: string;
  declare manager: ModelLink<User>;
  constructor(data?: any) {
    super(data);
    this.name = data?.name;
    this.manager = data?.manager;
  }
}
Object.defineProperty(
  User.prototype,
  "manager",
  link("manager", () => User)
);

class Project extends UuidModel {
  name: string;
  declare customer: ModelLink<Customer>;
  tasks: ModelRelated<Task, Project, "project">;
  constructor(data?: any) {
    super(data);
    this.name = data?.name;
    this.customer = data?.customer;
  }
}
Object.defineProperty(
  Project.prototype,
  "customer",
  link("customer", () => Customer)
);

class Task extends UuidModel {
  title: string;
  status: string;
  declare owner: ModelLink<User>;
  declare reviewer?: ModelLink<User>;
  declare project: ModelParent<Project>;
  declare watchers: ModelLinksSimpleArray<User>;
  declare assignees: ModelLinksArray<User, { role: string }>;
  constructor(data?: any) {
    super(data);
    this.title = data?.title;
    this.status = data?.status ?? "open";
    this.owner = data?.owner;
    this.reviewer = data?.reviewer;
    this.project = data?.project;
    this.watchers = data?.watchers ?? [];
    this.assignees = data?.assignees ?? [];
  }
  toJSON(): any {
    return {
      uuid: this.uuid,
      title: this.title,
      status: this.status,
      owner: this.owner,
      reviewer: this.reviewer,
      project: this.project,
      watchers: this.watchers,
      assignees: this.assignees
    };
  }
}
for (const [name, target] of [
  ["owner", () => User],
  ["reviewer", () => User],
  ["project", () => Project]
] as const) {
  Object.defineProperty(Task.prototype, name, link(name, target));
}
Object.defineProperty(
  Task.prototype,
  "watchers",
  relation("watchers", ModelLinksSimpleArray, value => new ModelLinksSimpleArray(User, value))
);
Object.defineProperty(
  Task.prototype,
  "assignees",
  relation("assignees", ModelLinksArray, value => new ModelLinksArray(useRepository(User), value))
);
for (const model of [Customer, User, Project, Task]) {
  model.registerSerializer();
}

/**
 * Store reads of a repository
 */
type Reads = { get: number; getMany: number; keys: number };

/**
 * Count the reads of a repository
 * @param repository - the repository
 * @returns the counters
 */
function countReads(repository: MemoryRepository<any>): Reads {
  const reads = { get: 0, getMany: 0, keys: 0 };
  const get = repository.get.bind(repository);
  const single = async (key: any) => {
    reads.get++;
    return get(key);
  };
  repository.get = single as any;
  // A store that reads several keys with one request
  repository.getMany = async (keys: any[]) => {
    reads.getMany++;
    reads.keys += keys.length;
    return Promise.all(keys.map(key => get(key).catch((): undefined => undefined)));
  };
  return reads;
}

@suite
class HydrateTest {
  reads: { customers: Reads; users: Reads; projects: Reads; tasks: Reads };

  async beforeEach() {
    const repositories = {
      customers: new MemoryRepository<typeof Customer>(Customer, ["uuid"]),
      users: new MemoryRepository<typeof User>(User, ["uuid"]),
      projects: new MemoryRepository<typeof Project>(Project, ["uuid"]),
      tasks: new MemoryRepository<typeof Task>(Task, ["uuid"])
    };
    registerRepository(Customer, repositories.customers);
    registerRepository(User, repositories.users);
    registerRepository(Project, repositories.projects);
    registerRepository(Task, repositories.tasks);
    await Customer.create(new Customer({ uuid: "c1", name: "Acme" }));
    await Customer.create(new Customer({ uuid: "c2", name: "Globex" }));
    await User.create(new User({ uuid: "boss", name: "Boss" }));
    for (let i = 0; i < 5; i++) {
      await User.create(new User({ uuid: `u${i}`, name: `User ${i}`, manager: "boss" }));
    }
    await Project.create(new Project({ uuid: "p1", name: "One", customer: "c1" }));
    await Project.create(new Project({ uuid: "p2", name: "Two", customer: "c2" }));
    await Project.create(new Project({ uuid: "p3", name: "Three", customer: "gone" }));
    for (let i = 0; i < 20; i++) {
      await Task.create(
        new Task({
          uuid: `t${String(i).padStart(2, "0")}`,
          title: `Task ${i}`,
          status: i < 10 ? "open" : "closed",
          owner: `u${i % 5}`,
          reviewer: i % 2 ? `u${(i + 1) % 5}` : undefined,
          project: `p${(i % 2) + 1}`,
          watchers: [`u${i % 5}`, `u${(i + 2) % 5}`],
          assignees: [{ uuid: `u${(i + 3) % 5}`, role: "dev" }]
        })
      );
    }
    this.reads = {
      customers: countReads(repositories.customers),
      users: countReads(repositories.users),
      projects: countReads(repositories.projects),
      tasks: countReads(repositories.tasks)
    };
  }

  @test
  async notHydrated() {
    const task = await Task.ref("t01").get();
    assert.throws(() => task.owner.loaded, /not hydrated/);
    assert.throws(() => task.watchers[0].loaded, /not hydrated/);
    assert.strictEqual((await task.owner.get()).name, "User 1");
    assert.strictEqual((await task.owner.get()).name, "User 1");
    // Every get() of a link that was not hydrated reads the store
    assert.strictEqual(this.reads.users.get, 2);
  }

  @test
  async getWithLinks() {
    const task = await Task.ref("t01").get({ hydrate: ["owner", "project.customer"] });
    assert.deepStrictEqual(this.reads.users, { get: 0, getMany: 1, keys: 1 });
    assert.deepStrictEqual(this.reads.projects, { get: 0, getMany: 1, keys: 1 });
    assert.deepStrictEqual(this.reads.customers, { get: 0, getMany: 1, keys: 1 });

    const owner = await task.owner.get();
    assert.ok(owner instanceof User);
    assert.strictEqual(owner.name, "User 1");
    assert.strictEqual(task.owner.loaded, owner);
    assert.strictEqual(await task.owner.getOrNull(), owner);
    assert.strictEqual(task.project.loaded.customer.loaded.name, "Globex");
    // Still a link
    assert.ok(task.owner instanceof ModelLink);
    assert.strictEqual(task.owner.getPrimaryKey(), "u1");
    assert.strictEqual(JSON.parse(JSON.stringify(task)).owner, "u1");
    assert.strictEqual((task.toDTO() as any).owner, "u1");
    // Nothing more was read
    assert.deepStrictEqual(this.reads.users, { get: 0, getMany: 1, keys: 1 });
    assert.deepStrictEqual(this.reads.customers, { get: 0, getMany: 1, keys: 1 });
    // What was not asked is not hydrated
    assert.throws(() => task.reviewer.loaded, /not hydrated/);
    assert.throws(() => task.owner.loaded.manager.loaded, /not hydrated/);
  }

  @test
  async queryBatches() {
    const { results } = await Task.query("status = 'open'", { hydrate: ["owner", "reviewer", "project.customer"] });
    assert.strictEqual(results.length, 10);
    // owner and reviewer target the same model: one read for both, each user asked once
    assert.deepStrictEqual(this.reads.users, { get: 0, getMany: 1, keys: 5 });
    assert.deepStrictEqual(this.reads.projects, { get: 0, getMany: 1, keys: 2 });
    assert.deepStrictEqual(this.reads.customers, { get: 0, getMany: 1, keys: 2 });
    for (const task of results) {
      assert.strictEqual(task.owner.loaded.uuid, task.owner.getPrimaryKey());
      assert.strictEqual(task.project.loaded.customer.loaded.uuid, task.project.loaded.uuid === "p1" ? "c1" : "c2");
    }
    // An unset link is hydrated to nothing
    assert.strictEqual(results[0].reviewer, undefined);
    assert.strictEqual(results[1].reviewer.loaded.uuid, "u2");
    // One target is one object, whatever the link or the result that leads to it
    assert.strictEqual(results[0].owner.loaded, results[5].owner.loaded);
    assert.strictEqual(results[0].project.loaded, results[2].project.loaded);
    assert.strictEqual(results[1].reviewer.loaded, results[2].owner.loaded);
  }

  @test
  async queryForms() {
    let res = await Task.query("status = ? AND owner = ?", ["open", "u1"], { hydrate: ["owner"] });
    assert.deepStrictEqual(
      res.results.map(t => t.owner.loaded.name),
      ["User 1", "User 1"]
    );
    res = await Task.query("status = :status LIMIT 3", { status: "open" }, { hydrate: ["owner"] });
    assert.strictEqual(res.results.length, 3);
    assert.ok(res.results.every(t => t.owner.loaded));
    res = await Task.query({ status: "closed" }, { limit: 4, hydrate: ["owner.manager"] });
    assert.strictEqual(res.results.length, 4);
    assert.ok(res.results.every(t => t.owner.loaded.manager.loaded.name === "Boss"));
    // Without the option nothing is read
    this.reads.users.getMany = 0;
    res = await Task.query("status = 'open'");
    assert.strictEqual(this.reads.users.getMany, 0);
    assert.throws(() => res.results[0].owner.loaded, /not hydrated/);
    // A named parameter keeps its meaning
    res = await Task.query("uuid = :hydrate", { hydrate: "t03" } as any);
    assert.deepStrictEqual(
      res.results.map(t => t.uuid),
      ["t03"]
    );
  }

  @test
  async iterateBatches() {
    const seen: string[] = [];
    for await (const task of Task.iterate("", { hydrate: ["owner", "project"] })) {
      seen.push(`${task.uuid}:${task.owner.loaded.name}:${task.project.loaded.name}`);
    }
    assert.strictEqual(seen.length, 20);
    assert.strictEqual(seen[3], "t03:User 3:Two");
    assert.deepStrictEqual(this.reads.users, { get: 0, getMany: 1, keys: 5 });
    assert.deepStrictEqual(this.reads.projects, { get: 0, getMany: 1, keys: 2 });

    let count = 0;
    for await (const task of Task.iterate("status = ?", ["open"], { hydrate: ["owner"] })) {
      assert.ok(task.owner.loaded);
      count++;
    }
    assert.strictEqual(count, 10);
    for await (const task of Task.iterate({ status: "open" }, { hydrate: ["owner"] })) {
      assert.ok(task.owner.loaded);
      count++;
    }
    assert.strictEqual(count, 20);
  }

  @test
  async lists() {
    const { results } = await Task.query("status = 'open'", { hydrate: ["watchers.manager", "assignees"] });
    // The users of both lists with one read, their manager with another
    assert.deepStrictEqual(this.reads.users, { get: 0, getMany: 2, keys: 6 });
    const task = results[1];
    assert.deepStrictEqual(
      task.watchers.map(w => w.loaded.name),
      ["User 1", "User 3"]
    );
    assert.strictEqual(await task.watchers[0].get(), task.watchers[0].loaded);
    assert.strictEqual(task.watchers[1].loaded.manager.loaded.name, "Boss");
    // The data of each item stays next to what was loaded
    assert.strictEqual(task.assignees[0].role, "dev");
    assert.strictEqual(task.assignees[0].loaded.name, "User 4");
    assert.strictEqual(await task.assignees[0].get(), task.assignees[0].loaded);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(task.assignees)), [{ uuid: "u4", role: "dev" }]);
    assert.deepStrictEqual(this.reads.users, { get: 0, getMany: 2, keys: 6 });
    // An item added afterwards is not hydrated
    task.watchers.push("u0");
    assert.throws(() => task.watchers[2].loaded, /not hydrated/);
    assert.strictEqual((await task.watchers[2].get()).name, "User 0");
    task.watchers.set(["u1"]);
    assert.throws(() => task.watchers[0].loaded, /not hydrated/);
  }

  @test
  async missingTarget() {
    const project = await Project.ref("p3").get({ hydrate: ["customer"] });
    assert.strictEqual(project.customer.loaded, null);
    await assert.rejects(
      () => project.customer.get(),
      (err: any) => err instanceof ModelNotFoundError && err.message === "Not found: gone"
    );
    assert.strictEqual(await project.customer.getOrNull(), null);
    assert.deepStrictEqual(this.reads.customers, { get: 0, getMany: 1, keys: 1 });

    await Task.ref("t00").patch({ watchers: ["u1", "nobody"] } as any);
    const task = await Task.ref("t00").get({ hydrate: ["watchers.manager"] });
    assert.strictEqual(task.watchers[0].loaded.manager.loaded.name, "Boss");
    assert.strictEqual(task.watchers[1].loaded, null);
    await assert.rejects(() => task.watchers[1].get(), ModelNotFoundError);
    assert.strictEqual(await task.watchers[1].getOrNull(), null);

    // A link that points to nothing
    const user = await User.ref("boss").get({ hydrate: ["manager"] });
    assert.strictEqual(user.manager, undefined);
    const empty = new ModelLink(User);
    user.manager = empty;
    await hydrateLinks([user], ["manager"]);
    assert.strictEqual(empty.loaded, null);
    await assert.rejects(() => empty.get(), /Relation key is not initialized/);
    assert.strictEqual(await empty.getOrNull(), null);

    // A missing model has no link to hydrate
    await assert.rejects(() => Task.ref("nope").get({ hydrate: ["owner"] }), ModelNotFoundError);
    assert.strictEqual(await Task.ref("nope").getOrNull({ hydrate: ["owner"] }), null);
    await hydrateLinks([null, undefined], ["owner"] as HydratePath<Task>[]);
  }

  @test
  async changedLink() {
    const task = await Task.ref("t01").get({ hydrate: ["owner"] });
    assert.strictEqual(task.owner.loaded.name, "User 1");
    task.owner.set("u2");
    assert.throws(() => task.owner.loaded, /not hydrated/);
    assert.strictEqual((await task.owner.get()).name, "User 2");
    assert.strictEqual(this.reads.users.get, 1);
    // The generated setter sets the link it holds
    await hydrateLinks([task], ["owner"]);
    assert.strictEqual(task.owner.loaded.name, "User 2");
    task.owner = "u3" as any;
    assert.throws(() => task.owner.loaded, /not hydrated/);
  }

  @test
  async linkOptions() {
    const task = await Task.ref("t01").get();
    const owner = await task.owner.get({ hydrate: ["manager"] });
    assert.strictEqual(owner.manager.loaded.name, "Boss");
    assert.strictEqual((await task.project.getOrNull({ hydrate: ["customer"] })).customer.loaded.name, "Globex");
    // More links on what is already loaded
    await hydrateLinks([task], ["owner"]);
    this.reads.users.getMany = 0;
    const again = await task.owner.get({ hydrate: ["manager"] });
    assert.strictEqual(again, task.owner.loaded);
    assert.strictEqual(again.manager.loaded.name, "Boss");
    assert.strictEqual(this.reads.users.getMany, 1);
    assert.strictEqual(this.reads.users.get, 1);
  }

  @test
  async trackedModel() {
    const task = await Task.ref("t01").getForUpdate();
    await hydrateLinks([task], ["watchers", "assignees"]);
    // Loading is not a change of the model
    assert.deepStrictEqual(changesOf(task), { patch: {}, whole: false });
    assert.strictEqual(task.watchers[0].loaded.name, "User 1");
    assert.strictEqual(task.assignees[0].loaded.name, "User 4");
  }

  @test
  async refused() {
    const project = await Project.ref("p1").get();
    project.tasks = new ModelRelated(Task, project, "project");
    await assert.rejects(() => hydrateLinks([project], ["tasks" as any]), /'tasks' of Project: it is not a link/);
    await assert.rejects(() => hydrateLinks([project], ["name" as any]), /'name' of Project: it is not a link/);
    await assert.rejects(
      () => Project.query("", { hydrate: ["name.first"] as any }),
      /'name' of Project: it is not a link/
    );
  }

  @test
  async withoutGetMany() {
    const users = useRepository(User);
    users.getMany = undefined;
    const { results } = await Task.query("status = 'open'", { hydrate: ["owner"] });
    assert.strictEqual(results[3].owner.loaded.name, "User 3");
    // One read per distinct target
    assert.strictEqual(this.reads.users.get, 5);
    await Task.ref("t00").patch({ owner: "nobody" } as any);
    assert.strictEqual((await Task.ref("t00").get({ hydrate: ["owner"] })).owner.loaded, null);
  }

  @test
  async storeFailure() {
    const users = useRepository(User);
    users.getMany = undefined;
    users.get = async () => {
      throw new Error("Connection lost");
    };
    // Only a missing target is hydrated to nothing
    await assert.rejects(() => Task.ref("t01").get({ hydrate: ["owner"] }), /Connection lost/);
  }

  @test
  async iterateGroups() {
    for (let i = 0; i < 130; i++) {
      await Task.create(new Task({ uuid: `more${i}`, title: `More ${i}`, owner: `u${i % 5}`, project: "p1" }));
    }
    let count = 0;
    for await (const task of Task.iterate("", { hydrate: ["owner"] })) {
      assert.strictEqual(task.owner.loaded.uuid, task.owner.getPrimaryKey());
      count++;
    }
    assert.strictEqual(count, 150);
    // One read of the owners per group of 100 objects
    assert.deepStrictEqual(this.reads.users, { get: 0, getMany: 2, keys: 10 });
  }

  @test
  async pathsAndNoPath() {
    // A path and its beginning are one read of the link they share
    const task = await Task.ref("t01").get({ hydrate: ["project", "project.customer", "owner", "owner"] });
    assert.strictEqual(task.project.loaded.customer.loaded.name, "Globex");
    assert.deepStrictEqual(this.reads.projects, { get: 0, getMany: 1, keys: 1 });
    assert.deepStrictEqual(this.reads.users, { get: 0, getMany: 1, keys: 1 });
    // A target read at one level is not read again at the next
    await User.create(new User({ uuid: "self", name: "Self", manager: "self" }));
    this.reads.users.getMany = this.reads.users.keys = 0;
    const self = await User.ref("self").get({ hydrate: ["manager.manager"] });
    assert.strictEqual(self.manager.loaded, self.manager.loaded.manager.loaded);
    assert.deepStrictEqual(this.reads.users, { get: 1, getMany: 1, keys: 1 });
    this.reads.users.get = 0;
    // Nothing is read for no path
    const { results } = await Task.query("status = 'open'", { hydrate: [] });
    assert.strictEqual(results.length, 10);
    assert.throws(() => results[0].owner.loaded, /not hydrated/);
    assert.deepStrictEqual(this.reads.users, { get: 0, getMany: 1, keys: 1 });
    for await (const other of Task.iterate("status = 'open'", { hydrate: [] })) {
      assert.throws(() => other.owner.loaded, /not hydrated/);
    }
  }

  @test
  async dataNamedLoaded() {
    // A list of links declared before the accessor existed keeps its own `loaded` data
    const links = new ModelLinksArray<User, { loaded: boolean }>(useRepository(User), [{ uuid: "u1", loaded: true }]);
    assert.strictEqual(links[0].loaded, true);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(links)), [{ uuid: "u1", loaded: true }]);
  }

  @test
  typing() {
    const paths: HydratePath<Task>[] = [
      "owner",
      "reviewer",
      "project",
      "watchers",
      "assignees",
      "project.customer",
      "owner.manager",
      "watchers.manager.manager"
    ];
    assert.strictEqual(paths.length, 8);
    // @ts-expect-error unknown name
    void (() => Task.ref("t01").get({ hydrate: ["ownr"] }));
    // @ts-expect-error reverse relation
    void (() => Project.ref("p1").get({ hydrate: ["tasks"] }));
    // @ts-expect-error not a link
    void (() => Task.ref("t01").get({ hydrate: ["title"] }));
    // @ts-expect-error unknown name behind a link
    void (() => Task.ref("t01").get({ hydrate: ["project.owner"] }));
    // @ts-expect-error reverse relation behind a link
    void (() => Task.ref("t01").get({ hydrate: ["project.tasks"] }));
    // @ts-expect-error the path stops at a model without links
    void (() => Task.ref("t01").get({ hydrate: ["project.customer.name"] }));
    // @ts-expect-error unknown name
    void (() => Task.query("status = 'open'", { hydrate: ["ownr"] }));
    // @ts-expect-error unknown name
    void (() => Task.query("status = ?", ["open"], { hydrate: ["ownr"] }));
    // @ts-expect-error reverse relation
    void (() => Project.query({ name: "One" }, { hydrate: ["tasks"] }));
    // @ts-expect-error unknown name
    void (() => Task.iterate("", { hydrate: ["ownr"] }));
    // @ts-expect-error unknown name
    void (() => new ModelLink(Task).get({ hydrate: ["ownr"] }));
    // @ts-expect-error reverse relation
    void (() => hydrateLinks([new Project()], ["tasks"]));
    // @ts-expect-error checked on three levels
    void (() => Task.ref("t01").get({ hydrate: ["owner.manager.manager.manager"] }));
    void (() => Task.ref("t01").get({ hydrate: ["owner.manager.manager", "project.customer"] }));
    void (() => Task.query("status = 'open'", { hydrate: ["owner", "watchers.manager"] }));
    void (() => new ModelLink(Task).get({ hydrate: ["assignees"] }));
    // A reference or a link to a model is one to the model it extends
    const reference: ModelRef<UuidModel> = Task.ref("t01");
    const parent: ModelLink<UuidModel> = new ModelLink(Task);
    assert.ok(reference && parent);
    // The paths of a model stop at its links, so a model that links to itself still has paths
    const path: PropertyPaths<User> = "manager";
    assert.strictEqual(path, "manager");
    // @ts-expect-error what a link loaded is not a path of the model
    const inside: PropertyPaths<User> = "manager.loaded";
    // @ts-expect-error nor a numeric path
    const numeric: NumericPropertyPaths<User> = "manager.loaded.name";
    assert.ok(inside && numeric);
    void (() => User.query({ manager: "boss" as any, name: { $like: "User%" } }));
    // @ts-expect-error what a link loaded is not a path of a filter
    void (() => User.query({ "manager.loaded.name": "Boss" }));
  }
}
