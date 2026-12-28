import {
  DomainService,
  EventRepository,
  Ident,
  MemoryRepository,
  OperationContext,
  registerRepository,
  runWithContext,
  User
} from "@webda/core";
import { UuidModel } from "@webda/models";
import { WebdaApplicationTest } from "@webda/core/lib/test";
import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { PostgresRepository } from "./sqlstore.js";

/**
 * A model without a list of protected attributes stores the records that the code before these lists stored. They are
 * in the fixture, written by that code: see `fixtures/records-of-main.sh`
 */
const FIXTURE = join(import.meta.dirname, "../fixtures/records-of-main.json");
const RECORD = process.env.RECORDS_OF_MAIN;

/** The behaviors of `User`, and the attribute of the model with a random default */
const DEFAULTS = ["mfa", "keys", "password", "box"];

/** Every attribute but the special one, for the models that list them */
const LISTED = ["name", "note", "role", "nested", "count", "added", ...DEFAULTS];

/**
 * With a list, a value that nobody changed stays as it is stored: the sequences that start from a record without it, or
 * with an older one, and the models whose `load()` or `toJSON()` gives another value each time
 */
const ABSENT = ["storedBefore", "storedBeforeThenSaves", "storedWithoutDefaults"];
const OWN_FORM = /^(sealed|masked|ignored)\b/;

/** The one of `Ident` */
const SEPARATOR = ":";

/** Whether the current request is the one of a user, for the `toJSON()` that depend on it */
let asUser = false;

/** A model of the comparison */
interface Case {
  /** The class */
  model: any;
  /** Its attribute that is not stored as it is, and two values */
  special: [string, any, any];
  /** Other attributes */
  data?: any;
  /** Whether its `toJSON()` depends on the request */
  context?: boolean;
}

/**
 * Declare a model
 * @param name - its name
 * @param toJSON - its `toJSON()`, given its attributes
 * @param options - what else it has
 * @param options.load - changes what is read
 * @param options.declared - the attributes its metadata know
 * @param options.parent - its parent class
 * @returns the class
 */
function declare(
  name: string,
  toJSON?: (attributes: any) => any,
  options: { load?: (data: any) => any; declared?: string[]; parent?: any } = {}
): any {
  const { load, declared, parent = UuidModel } = options;
  /** The model */
  class Declared extends parent {
    /**
     * @param data - what is read
     * @returns the object
     */
    load(data: any): this {
      return super.load(load ? load(data) : data);
    }
  }
  if (toJSON) {
    (Declared.prototype as any).toJSON = function form(this: any) {
      return toJSON({ ...this });
    };
  }
  (Declared as any).registerSerializer(true, `Test/${name}`);
  (Declared as any).Metadata = {
    Identifier: `Test/${name}`,
    Subclasses: [],
    Schemas: {},
    ...(declared ? { Reflection: Object.fromEntries(declared.map(key => [key, { type: "string" }])) } : {})
  };
  return Declared;
}

/** A value whose `toJSON()` leaves a field out */
class Money {
  /**
   * @param amount - the amount
   * @param currency - only kept by the memory stores
   */
  constructor(
    public amount: number,
    public currency: string
  ) {}
  /** @returns the amount */
  toJSON() {
    return { amount: this.amount };
  }
}

const seal = (value: any) => (value === undefined ? undefined : `sealed:${Math.random()}:${value}`);
const pinHash = ({ pin, ...form }: any) => (pin === undefined ? form : { ...form, pinHash: `#${pin}` });
const computed = (form: any) => ({ ...form, full: `${form.name} ${form.x}` });
const common = ["uuid", "name", "note", "role", "nested"];

/**
 * Create the models: again for each store
 * @returns the models by name
 */
const cases = (): Record<string, Case> => ({
  plain: { model: declare("Plain"), special: ["x", "1", "2"] },
  tutorialUser: {
    model: declare("TutorialUser", ({ __password: _password, __email: email, ...profile }) =>
      asUser ? { ...profile, email } : profile
    ),
    special: ["__password", "hash1", "hash2"],
    data: { __email: "a@webda.io" },
    context: true
  },
  sampleUser: {
    model: declare("SampleUser", ({ email: _email, ...form }) => (asUser ? { ...form, email: form.__email } : form)),
    special: ["__password", "hash1", "hash2"],
    data: { __email: "a@webda.io" },
    context: true
  },
  hidden: { model: declare("Hidden", ({ x: _x, ...form }) => form), special: ["x", "1", "2"] },
  hiddenFromUsers: {
    model: declare("HiddenFromUsers", ({ x, ...form }) => (asUser ? form : { ...form, x })),
    special: ["x", "1", "2"],
    context: true
  },
  masked: {
    model: declare("Masked", form => (asUser ? { ...form, x: "***" } : form), { declared: [...common, "x"] }),
    special: ["x", "1", "2"],
    context: true
  },
  ignored: {
    model: declare("Ignored", form => (asUser ? { ...form, x: "***" } : form), { declared: common }),
    special: ["x", "1", "2"],
    context: true
  },
  computed: { model: declare("Computed", computed, { declared: [...common, "x"] }), special: ["x", "1", "2"] },
  computedDeclared: {
    model: declare("ComputedDeclared", computed, { declared: [...common, "x", "full"] }),
    special: ["x", "1", "2"]
  },
  computedDropped: {
    model: declare("ComputedDropped", computed, { load: ({ full: _full, ...data }) => data }),
    special: ["x", "1", "2"]
  },
  pinHash: { model: declare("PinHash", pinHash, { declared: [...common, "pin"] }), special: ["pin", "1", "2"] },
  pinHashDeclared: {
    model: declare("PinHashDeclared", pinHash, { declared: [...common, "pin", "pinHash"] }),
    special: ["pin", "1", "2"]
  },
  sealed: { model: declare("Sealed", form => ({ ...form, x: seal(form.x) })), special: ["x", "1", "2"] },
  sealedOpened: {
    model: declare("SealedOpened", form => ({ ...form, x: seal(form.x) }), {
      load: data => ("x" in data ? { ...data, x: data.x?.replace(/^sealed:[^:]*:/, "") } : data)
    }),
    special: ["x", "1", "2"]
  },
  renamed: {
    model: declare("Renamed", ({ x, ...form }) => (x === undefined ? form : { ...form, stored: `<${x}` }), {
      load: ({ stored, ...data }) => (stored === undefined ? data : { ...data, x: stored.slice(1) })
    }),
    special: ["x", "1", "2"]
  },
  normalized: {
    model: declare("Normalized", undefined, {
      load: data => {
        // In place, as well as in a copy
        if (data.nested) data.nested.version = 2;
        return { added: "default", ...data, ...(data.x === undefined ? {} : { x: data.x?.toLowerCase() }) };
      }
    }),
    special: ["x", "a", "b"]
  },
  nested: { model: declare("Nested"), special: ["x", new Money(1, "EUR"), new Money(1, "USD")] },
  child: {
    model: declare("Child", undefined, { parent: declare("Parent", pinHash) }),
    special: ["pin", "1", "2"]
  },
  dateOrUndefined: {
    model: declare("DateOrUndefined", undefined, {
      load: data => ({ ...data, x: data.x ? new Date(data.x) : undefined })
    }),
    special: ["x", new Date("2026-01-01T00:00:00Z"), new Date("2026-01-02T00:00:00Z")]
  },
  randomDefault: {
    model: declare("RandomDefault", undefined, {
      load: data => ({ ...data, box: data.box ?? { key: seal("key") } })
    }),
    special: ["x", "1", "2"]
  },
  behavior: { model: User, special: ["displayName", "1", "2"], data: { password: { hash: "h" }, email: "a@webda.io" } },
  accessor: {
    model: Ident,
    special: ["verifiedAt", new Date("2026-01-01T00:00:00Z"), new Date("2026-01-02T00:00:00Z")],
    data: { provider: "email", providerUid: "a", _user: "u" }
  }
});

/** What a sequence uses */
interface Run {
  /** The repository, with its events */
  repo: EventRepository<any>;
  /** The one it writes to */
  stored: any;
  /** The key of the record */
  key: any;
  /** The model */
  model: any;
  /** Its special attribute, and its second value */
  special: { [name: string]: any };
  /** Reads the object */
  load: () => Promise<any>;
  /** Runs a `PUT` */
  put: (input: any) => Promise<any>;
  /** Runs a `PATCH` */
  patch: (input: any) => Promise<any>;
}

/**
 * Do something to what is written, once
 * @param repo - the repository
 * @param change - the change
 * @param events - the events
 */
function listen(repo: any, change: (object: any) => void, events = ["Patch", "Update"]) {
  events.forEach(event => repo.on(event, (e: any) => void change(e.object)));
}

const admin = { name: "b", role: "admin" };
const sequences: Record<string, (run: Run) => Promise<unknown>> = {
  created: async () => {},
  same: async ({ load }) => (await load()).save(),
  save: async ({ load }) => Object.assign(await load(), { note: "2" }).save(),
  saveSpecial: async ({ load, special }) => Object.assign(await load(), special).save(),
  saveNested: async ({ load }) => {
    const object = await load();
    object.nested.deep.x = 2;
    object.nested.list.push("b");
    await object.save();
  },
  saves: async ({ load, special }) => {
    const object = await load();
    await Object.assign(object, { note: "2" }).save();
    await Object.assign(object, special).save();
    await Object.assign(object, { note: "3" }).save();
    await object.save();
  },
  savesSpecialBack: async ({ load, special }) => {
    const object = await load();
    const [name] = Object.keys(special);
    const former = object[name];
    await Object.assign(object, special).save();
    await Object.assign(object, { [name]: former }).save();
  },
  patch: async ({ load }) => (await load()).patch({ note: "2" }),
  patchSpecial: async ({ load, special }) => (await load()).patch({ ...special }),
  patchThenSave: async ({ load, special }) => {
    const object = await load();
    await object.patch({ ...special });
    await Object.assign(object, { note: "2" }).save();
  },
  patchWithPending: async ({ load, special }) => {
    const object = Object.assign(await load(), special);
    await object.patch({ note: "2" });
    await object.save();
  },
  put: async ({ put }) => put({ note: "2" }),
  putSpecial: async ({ put, special }) => put({ ...special }),
  httpPatch: async ({ patch, special }) => patch({ note: "2", ...special }),
  emptied: async ({ load }) => Object.assign(await load(), { note: "" }).save(),
  nulled: async ({ load }) => Object.assign(await load(), { note: null }).save(),
  undefinedSave: async ({ load }) => Object.assign(await load(), { note: undefined }).save(),
  deletedSave: async ({ load }) => {
    const object = await load();
    delete object.note;
    await object.save();
  },
  undefinedPatch: async ({ load }) => (await load()).patch({ note: undefined }),
  undefinedPut: async ({ put }) => put({ note: undefined }),
  listenerDeletesInSave: async ({ repo, load }) => {
    listen(repo, object => delete object.role);
    const object = Object.assign(await load(), admin);
    await object.save();
    await object.save();
  },
  listenerDeletesInPatch: async ({ repo, load }) => {
    listen(repo, object => delete object.role);
    const object = await load();
    await object.patch({ ...admin });
    await Object.assign(object, { note: "2" }).save();
  },
  listenerDeletesInPatchOnce: async ({ repo, load }) => {
    let calls = 0;
    listen(repo, object => calls++ || delete object.role);
    const object = await load();
    await object.patch({ ...admin });
    await Object.assign(object, { note: "2" }).save();
  },
  listenerDeletesInPut: async ({ repo, put }) => {
    listen(repo, object => delete object.role);
    await put({ ...admin });
  },
  listenerDeletesSpecial: async ({ repo, load, special }) => {
    listen(repo, object => delete object[Object.keys(special)[0]]);
    await Object.assign(await load(), special).save();
  },
  listenerUnsets: async ({ repo, load }) => {
    listen(repo, object => (object.role = undefined));
    const object = Object.assign(await load(), admin);
    await object.save();
    await object.save();
  },
  listenerUnsetsInPatch: async ({ repo, load }) => {
    listen(repo, object => (object.role = undefined));
    const object = await load();
    await object.patch({ ...admin });
    await object.save();
  },
  listenerSets: async ({ repo, load, special }) => {
    listen(repo, object => Object.assign(object, special, { added: "a" }));
    const object = await load();
    await Object.assign(object, { note: "2" }).save();
    await object.save();
  },
  listenerSetsInPatch: async ({ repo, load, special }) => {
    listen(repo, object => Object.assign(object, special, { added: "a", note: "c" }));
    const object = await load();
    await object.patch({ note: "2" });
    await object.save();
  },
  listenerOfUpdate: async ({ repo, load, special }) => {
    listen(repo, object => Object.assign(object, special), ["Update"]);
    const object = await load();
    delete object.role;
    await repo.update(object);
    await Object.assign(object, { note: "2" }).save();
  },
  listenerOfPartialUpdate: async ({ repo, key, load }) => {
    repo.on("PartialUpdate" as any, ({ partial_update }: any) => {
      partial_update.increments.forEach((entry: any) => (entry.value = 5));
    });
    await repo.incrementAttributes(key, [{ property: "count", value: 1 }] as any);
    await Object.assign(await load(), { note: "2" }).save();
  },
  update: async ({ repo, load, special }) => {
    const object = Object.assign(await load(), special);
    await repo.update(object);
    await Object.assign(object, { note: "2" }).save();
  },
  upsert: async ({ repo, load, special }) => repo.upsert(Object.assign(await load(), special)),
  repositoryPatch: async ({ repo, key, special }) => repo.patch(key, { ...special, note: undefined } as any),
  storedBefore: async ({ stored, key, load, special }) => {
    // By an earlier version, or another program
    const old = Object.fromEntries(Object.keys(special).map(name => [name, "OLD"]));
    await stored.patch(key, { ...old, nested: { list: [], deep: {} } });
    await stored.removeAttribute(key, "added");
    await Object.assign(await load(), { note: "2" }).save();
  },
  newOverExisting: async ({ model, key, special }) => new model().load({ ...key, ...special, note: "2" }).save(),
  createdThenSaved: async ({ repo, model, key, special }) => {
    await repo.delete(key);
    const object = new model().load({ ...key, name: "c", note: "1", ...special });
    await object.save();
    await Object.assign(object, { note: "2" }).save();
    asUser = !asUser;
    await Object.assign(object, { note: "3" }).save();
  },
  queried: async ({ repo, special }) =>
    Object.assign((await repo.query("name = 'a'")).results[0] as any, special).save(),
  refreshed: async ({ load, special }) => {
    const object = Object.assign(await load(), special, { other: "o" });
    await object.refresh();
    await Object.assign(object, { note: "2" }).save();
  },
  storedBeforeThenSaves: async run => {
    await sequences.storedBefore(run);
    await Object.assign(await run.load(), { note: "3" }).save();
  },
  storedWithoutDefaults: async ({ stored, key, load }) => {
    for (const name of DEFAULTS) await stored.removeAttribute(key, name);
    await Object.assign(await load(), { note: "2" }).save();
  },
  deletedThenSaved: async ({ load, special }) => {
    const object = Object.assign(await load(), special);
    await object.delete();
    await object.save();
  },
  savedByBoth: async ({ load }) => {
    const object = await load();
    await Object.assign(object, { note: "2" }).save();
    asUser = !asUser;
    await Object.assign(object, { note: "3" }).save();
  }
};

/**
 * Make a record short: what is not as in the created one
 * @param result - what a sequence gave
 * @param result.error - its error
 * @param result.stored - the record
 * @param created - the created record
 * @returns the attributes that changed, and the names of the ones that are gone
 */
function sinceCreation({ error, stored }: { error?: string; stored?: any }, created: any): any {
  if (!stored) return { ...(error ? { error } : {}), gone: true };
  const changed = Object.entries(stored).filter(([name, value]) => !isDeepStrictEqual(value, created[name]));
  const removed = Object.keys(created).filter(name => !(name in stored));
  return { ...(error ? { error } : {}), ...Object.fromEntries(changed), ...(removed.length ? { removed } : {}) };
}

/**
 * Leave out of the types of the memory store the attributes that have no value
 * @param types - the types
 * @returns the other ones
 */
function typesOf(types: any): any {
  if (typeof types !== "object") return types;
  const entries = Object.entries<any>(types).filter(([, value]) => value?.type !== "undefined");
  return Object.fromEntries(entries.map(([name, value]) => [name, typesOf(value)]));
}

/** The two stores, by the record each one holds */
type Store = (model: any, pks: string[]) => Promise<{ repository: any; record: (key: string) => Promise<any> }>;

@suite
class RecordsOfMainTest extends WebdaApplicationTest {
  /**
   * @param method - the operation of the service
   * @param model - the model
   * @param key - the key of the record
   * @param input - the body of the request
   */
  async request(method: "modelUpdate" | "modelPatch", model: any, key: any, input: any) {
    const service: any = Object.create(DomainService.prototype);
    Object.assign(service, { getModelInput: async () => ({ ...input }), checkPermission: async () => {} });
    service.checkReparent = async () => {};
    service.emit = async () => {};
    const context: any = new OperationContext();
    context.setExtension("operationContext", { model, pkFields: Object.keys(key) });
    context.getParameters = () => key;
    await runWithContext(context, () => service[method]());
  }

  /**
   * Run every sequence on every model
   * @param store - creates the repository
   * @param listed - whether the models list their attributes as protected
   * @returns the records by model, request and sequence
   */
  async records(store: Store, listed: boolean): Promise<Record<string, any>> {
    const res: Record<string, any> = {};
    for (const [name, { model, special, data, context }] of Object.entries(cases())) {
      // The ones of the framework have a list
      const former = model.WriteProtectedAttributes;
      model.WriteProtectedAttributes = listed ? [special[0], ...LISTED] : [];
      const [attribute, first, second] = special;
      let created: any;
      for (const [reader, writer] of context
        ? [
            [false, false],
            [false, true],
            [true, false],
            [true, true]
          ]
        : [[false, false]]) {
        for (const [sequence, run] of Object.entries(sequences)) {
          const pks: string[] = model === Ident ? ["providerUid", "provider"] : ["uuid"];
          const { repository, record } = await store(model, pks);
          const repo = new EventRepository<any>(model, pks, repository, SEPARATOR);
          registerRepository(model, repo as any);
          asUser = false;
          const values = { uuid: "r", ...data, name: "a", note: "1", role: "user", count: 1, [attribute]: first };
          await repo.create(new model().load({ ...values, nested: { deep: { x: 1 }, list: ["a"] } }));
          const key = Object.fromEntries(pks.map(pk => [pk, (values as any)[pk]]));
          let error: string | undefined;
          try {
            await run({
              repo,
              stored: repository,
              model,
              key,
              special: { [attribute]: second },
              load: async () => {
                asUser = reader;
                const object = await repo.get(repo.getPrimaryKey(key));
                asUser = writer;
                return object;
              },
              put: input => ((asUser = writer), this.request("modelUpdate", model, key, input)),
              patch: input => ((asUser = writer), this.request("modelPatch", model, key, input))
            });
          } catch (err: any) {
            error = err.message;
          }
          const stored = await record(String(repo.getPrimaryKey(key)));
          const text = JSON.stringify({ error, stored }).replace(/sealed:0?\.?[\d.e-]+:/g, "sealed:*:");
          const requests = context
            ? ` read by ${reader ? "user" : "system"}, written by ${writer ? "user" : "system"}`
            : "";
          const result = JSON.parse(text);
          if (sequence === "created") created = result.stored;
          // The models of the framework may have other attributes since
          const given = (record: any) =>
            Object.fromEntries(
              Object.entries<any>(record).filter(([attr]) => attr in values || ["nested", "__type"].includes(attr))
            );
          res[`${name}${requests}: ${sequence}`] =
            sequence === "created" ? given(created) : sinceCreation(result, created);
        }
      }
      model.WriteProtectedAttributes = former;
    }
    return res;
  }

  /**
   * Compare the records of a store with the fixture, or write it
   * @param name - the name of the store
   * @param store - creates the repository
   * @param listed - whether the models list their attributes as protected
   */
  async compare(name: string, store: Store, listed = false) {
    const records = await this.records(store, listed);
    const file = RECORD ?? FIXTURE;
    const fixture = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    if (RECORD && !listed) {
      // One line for each record
      const lines = Object.entries({ ...fixture, [name]: records }).map(([key, values]) => {
        const entries = Object.entries<any>(values).map(
          ([id, value]) => `${JSON.stringify(id)}: ${JSON.stringify(value)}`
        );
        return `${JSON.stringify(key)}: {\n${entries.join(",\n")}\n}`;
      });
      writeFileSync(file, `{\n${lines.join(",\n")}\n}\n`);
      return;
    }
    assert.deepStrictEqual(Object.keys(records), Object.keys(fixture[name]));
    const differences: string[] = [];
    for (const [id, expected] of Object.entries<any>(fixture[name])) {
      if (listed && (OWN_FORM.test(id) || ABSENT.includes(id.split(": ")[1]))) continue;
      try {
        assert.deepStrictEqual(records[id], expected);
      } catch {
        differences.push(`${id}\n    main   ${JSON.stringify(expected)}\n    branch ${JSON.stringify(records[id])}`);
      }
    }
    assert.strictEqual(differences.length, 0, `${differences.length} records\n${differences.join("\n")}`);
  }

  @test({ timeout: 120000 })
  async memory() {
    await this.compare("memory", async (model, pks) => {
      const storage = new Map<string, string>();
      return {
        repository: new MemoryRepository(model, pks, SEPARATOR, storage),
        record: async key => {
          const { value, $serializer, ...row } = JSON.parse(storage.get(key) ?? "{}");
          return value && { ...value, ...row, $serializer: typesOf($serializer) };
        }
      };
    });
  }

  /**
   * Compare the records of a table with the fixture
   * @param listed - whether the models list their attributes as protected
   */
  async compareTable(listed = false) {
    const client = new pg.Client({ host: "localhost", user: "webda.io", database: "webda.io", password: "webda.io" });
    await client.connect();
    try {
      await client.query("DROP TABLE IF EXISTS records_of_main");
      await client.query("CREATE TABLE records_of_main (uuid VARCHAR(255) PRIMARY KEY, data jsonb)");
      await this.compare(
        "postgres",
        async (model, pks) => {
          await client.query("TRUNCATE TABLE records_of_main");
          return {
            repository: new PostgresRepository<any>(model, pks, client, "records_of_main", SEPARATOR),
            record: async key =>
              (await client.query("SELECT data FROM records_of_main WHERE uuid = $1", [key])).rows[0]?.data
          };
        },
        listed
      );
    } finally {
      await client.query("DROP TABLE IF EXISTS records_of_main");
      await client.end();
    }
  }

  @test({ timeout: 120000 })
  async database() {
    await this.compareTable();
  }

  @test({ timeout: 120000 })
  async protectedAttributes() {
    await this.compareTable(true);
  }
}
