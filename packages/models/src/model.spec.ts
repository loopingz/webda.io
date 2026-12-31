import { suite, test } from "@webda/test";
import * as assert from "assert";
import { ExceptPartial, Model, UuidModel } from "./model.model.js";
import { isStorable, isModelClass, PrimaryKeyEquals, ModelClass, WEBDA_PRIMARY_KEY } from "./storable";
import { MemoryRepository } from "./repositories/memory";
import { DTO, SelfDTO, SelfJSONed, WebdaFieldsMixIn } from "./types";
import { registerRepository } from "./repositories/hooks";
import { serverOnlySchemas } from "./visibility";
import { Merge } from "@webda/utils";
import { changesOf } from "./tracking";
import { hasSerializer, serializeRaw, unregisterSerializer } from "@webda/serialize";
import { supportsAtomicOperations, supportsCollectionOperations } from "./repositories/repository";

// Import index to cover re-exports
import * as IndexExports from "./index";

export class TestModel extends Model {
  [WEBDA_PRIMARY_KEY] = ["id", "name"] as const;
  id!: string;
  name!: string;
  age!: number;
  email!: string;
  createdAt!: Date;
  updatedAt!: Date;

  constructor(data?: Merge<SelfJSONed<TestModel>, TestModel>) {
    super();
    data ??= {} as any;
    data!.createdAt ??= new Date(data!.createdAt);
    data!.updatedAt ??= new Date(data!.updatedAt);
    this.load(data as any);
  }

  static getDeserializers<T extends ModelClass>(
    this: T
  ): Partial<Record<keyof InstanceType<T>, (value: any) => any>> | undefined {
    return {
      createdAt: Model.DefaultDeserializer.Date,
      updatedAt: Model.DefaultDeserializer.Date
    } as any;
  }
}

interface TestModelInterface extends TestModel {
  get createdAt(): Date;
  set createdAt(value: number | string | Date);
}

TestModel.registerSerializer();

export class SubClassModel extends UuidModel {
  name: string;
  age: number;
  readonly test: number;
  collection: { name: string; type: string }[];
  createdAt: Date;
  metadata: {
    counter: number;
  };

  constructor(data: SelfJSONed<ExceptPartial<SubClassModel, "createdAt">> = {} as any) {
    super(data);
    this.name = data.name;
    this.age = data.age;
    if (data.age < 0) {
      throw new Error("Age cannot be negative");
    }
    this.test = data.test || data.age * 4;
    this.collection = data.collection;
    this.createdAt = data.createdAt ? new Date(data.createdAt) : new Date();
    this.metadata = {
      counter: data.metadata?.counter ?? 0
    };
  }

  static getDeserializers<T extends ModelClass>(
    this: T
  ): Partial<Record<keyof InstanceType<T>, (value: any) => any>> | undefined {
    return {
      createdAt: Model.DefaultDeserializer.Date
    } as any;
  }
}

SubClassModel.registerSerializer();

/**
 * The instance canAct keeps the (context, action) order: swapping them is a compile error
 */
export class SwappedCanActModel extends UuidModel {
  // @ts-expect-error - the context comes first, the action second
  async canAct(action: string, _context?: unknown): Promise<string | boolean> {
    return action === "get";
  }
}

@suite
class ModelTest {
  @test
  toDTOKeepsStructuralType() {
    // Compile-time: DTO<TestModel> must not collapse to any
    type IsAny<T> = 0 extends 1 & T ? true : false;
    const notAny: IsAny<DTO<TestModel>> = false;
    const sameAsSelf: DTO<TestModel> extends SelfDTO<TestModel> ? true : false = true;
    assert.strictEqual(notAny, false);
    assert.strictEqual(sameAsSelf, true);
    const name: string = new TestModel().toDTO().name;
    assert.strictEqual(name, undefined);
  }

  @test
  toDTOKeepsWhatTheModelDoesNotMark() {
    // The name of an attribute means nothing: a `_` or `__` prefix does not hide it
    const model = new TestModel();
    Object.assign(model, { id: "1", name: "n", __secret: "s", nested: { __hash: "h", ok: 1 } });
    const dto: any = model.toDTO();
    assert.strictEqual(dto.__secret, "s");
    assert.deepStrictEqual(dto.nested, { __hash: "h", ok: 1 });
    assert.strictEqual(dto.name, "n");
  }

  @test
  toDTOStripsServerOnly() {
    // The compiler records the `@serverOnly` attributes of the model in its `ServerOnly` schema
    class Account extends TestModel {
      static Metadata: any = {
        Schemas: { ServerOnly: { properties: { passwordHash: { serverOnly: true } } } }
      };
    }
    const model = new Account();
    Object.assign(model, { id: "1", name: "n", passwordHash: "h", nested: { passwordHash: "kept: not an attribute" } });
    const dto: any = model.toDTO();
    assert.strictEqual(dto.passwordHash, undefined);
    assert.strictEqual(dto.name, "n");
    assert.deepStrictEqual(dto.nested, { passwordHash: "kept: not an attribute" });
    // The stored form keeps it
    assert.strictEqual(JSON.parse(JSON.stringify(model)).passwordHash, "h");
  }

  @test
  async theServerOnlyAttributesOfTheParentClassesAreStripped() {
    // The module of a package, and the ones of the applications extending its model
    const Credential = { properties: { hash: { serverOnly: true } } };
    class Base extends TestModel {
      static Metadata: any = {
        Schemas: {
          ServerOnly: { properties: { password: { $ref: "#/definitions/Credential" } }, definitions: { Credential } }
        }
      };
    }
    // As a former compiler wrote it: no `ServerOnly`, the `Credential` is not described
    class Former extends Base {
      static Metadata: any = {
        Schemas: {
          Output: { $webda: "toDto$auto", properties: { password: { type: "object", additionalProperties: {} } } }
        }
      };
    }
    // The definition of the same name is another one here
    class Leaf extends Former {
      static Metadata: any = {
        Schemas: {
          ServerOnly: {
            properties: { token: { serverOnly: true }, own: { $ref: "#/definitions/Credential" } },
            definitions: { Credential: { properties: { key: { serverOnly: true } } } }
          }
        }
      };
    }
    class Undescribed extends Leaf {}
    for (const [type, dto] of [
      [Former, { password: { changedAt: 1 }, token: "t", own: { key: "k", hash: "h" } }],
      [Leaf, { password: { changedAt: 1 }, own: { hash: "h" } }],
      [Undescribed, { password: { changedAt: 1 }, own: { hash: "h" } }]
    ] as const) {
      const model = new type();
      Object.assign(model, {
        password: { hash: "h", changedAt: 1 },
        "password.hash": "h",
        token: "t",
        own: { key: "k", hash: "h" }
      });
      const { createdAt: _createdAt, updatedAt: _updatedAt, ...sent } = JSON.parse(JSON.stringify(model.toDTO()));
      assert.deepStrictEqual(sent, dto, type.name);
      const repository = new MemoryRepository(type as any, ["id"] as any);
      await assert.rejects(() => repository.updateMany("UPDATE SET password.hash = 'x'"), /server-only field/);
    }
    assert.strictEqual(serverOnlySchemas(Undescribed).length, 2);
    assert.deepStrictEqual(serverOnlySchemas(TestModel), []);
    assert.deepStrictEqual(serverOnlySchemas(undefined), []);
  }

  @test
  toDTOStripsServerOnlyAtAnyDepth() {
    // A behavior or an object the model holds marks its own `@serverOnly` attributes
    class Holder extends TestModel {
      static Metadata: any = {
        Schemas: {
          ServerOnly: {
            properties: {
              password: { $ref: "#/definitions/Password" },
              items: { items: { $ref: "#/definitions/Item" } }
            },
            definitions: {
              Password: { properties: { hash: { serverOnly: true } } },
              Item: { properties: { token: { serverOnly: true } } }
            }
          }
        }
      };
    }
    const model = new Holder();
    Object.assign(model, {
      id: "1",
      password: { hash: "h", changedAt: 1 },
      items: [{ token: "t", ok: 1 }, "plain", { ok: 2 }]
    });
    const dto: any = model.toDTO();
    assert.deepStrictEqual(dto.password, { changedAt: 1 });
    assert.deepStrictEqual(dto.items, [{ ok: 1 }, "plain", { ok: 2 }]);
    // The stored form keeps them
    assert.strictEqual(JSON.parse(JSON.stringify(model)).password.hash, "h");
  }

  @test
  toDTOUsesTheDTOOfTheModelsItHolds() {
    class Hiding extends TestModel {
      /** @override */
      toDTO(): any {
        const { secret, ...dto } = super.toDTO() as any;
        return dto;
      }
    }
    /** Keeps the model as its public form, serialized by its toJSON() */
    class Same extends TestModel {
      /** @override */
      toJSON(): any {
        return { id: this.id };
      }
      /** @override */
      toDTO(): any {
        return this;
      }
    }
    /** Has another model as its public form */
    class Alias extends TestModel {
      /** The other model */
      target: any;
      /** @override */
      toDTO(): any {
        return this.target;
      }
    }
    /** Has no public form */
    class Hidden extends TestModel {
      /** @override */
      toDTO(): any {
        return undefined;
      }
    }
    const hiding = Object.assign(new Hiding(), { id: "h", secret: "s" });
    const model: any = new TestModel();
    Object.assign(model, {
      id: "1",
      direct: hiding,
      list: [hiding],
      nested: { wrapped: { hiding } },
      serialized: { toJSON: () => hiding },
      same: Object.assign(new Same(), { id: "s", secret: "s" }),
      alias: Object.assign(new Alias(), { id: "a", target: hiding }),
      hidden: Object.assign(new Hidden(), { id: "x" })
    });
    const dto: any = model.toDTO();
    assert.ok(!JSON.stringify(dto).includes("secret"));
    for (const held of [dto.direct, dto.list[0], dto.nested.wrapped.hiding, dto.serialized, dto.alias]) {
      assert.strictEqual(held.id, "h");
    }
    assert.deepStrictEqual(dto.same, { id: "s" });
    assert.ok(!("hidden" in dto));
    // The stored form keeps it
    assert.strictEqual(JSON.parse(JSON.stringify(model)).direct.secret, "s");
  }

  @test
  async toDTOStripsServerOnlySetByPath() {
    class Vault extends UuidModel {
      static Metadata: any = {
        Schemas: {
          ServerOnly: {
            properties: { password: { properties: { hash: { serverOnly: true } } } }
          }
        }
      };
      password!: { hash?: string; changedAt?: number };
    }
    Vault.registerSerializer();
    const repository = new MemoryRepository(Vault, ["uuid"]);
    await repository.create({ uuid: "v1", password: { hash: "h0", changedAt: 1 } } as any);
    // A path writes the value it names
    await repository.setAttribute("v1", "password.hash", "h1");
    await repository.setAttribute("v1", "password.changedAt", 2);
    const dto = (await repository.get("v1")).toDTO();
    assert.ok(!JSON.stringify(dto).includes("h1") && !JSON.stringify(dto).includes("h0"));
    assert.deepStrictEqual(dto, { uuid: "v1", password: { changedAt: 2 } });
  }

  @test
  async repositories() {
    // Ensuring that the repositories are re  gistered correctly
    const repo1 = new MemoryRepository(UuidModel, ["uuid"]);
    const repo2 = new MemoryRepository<typeof TestModel>(TestModel, ["id", "name"]);
    assert.throws(() => UuidModel.getRepository(), /No repository found/);
    registerRepository(UuidModel, repo1);
    registerRepository(TestModel, repo2);
    assert.strictEqual(UuidModel.getRepository(), repo1);
    assert.strictEqual(TestModel.getRepository(), repo2);
    assert.strictEqual(SubClassModel.getRepository(), repo1);
    assert.strictEqual(
      new SubClassModel({
        uuid: "plop",
        age: 0,
        collection: [],
        createdAt: "",
        name: "",
        test: 123
      }).getRepository(),
      repo1
    );
    assert.strictEqual(new UuidModel().getRepository(), repo1);
    assert.strictEqual(new TestModel().getRepository(), repo2);
    await TestModel.create({
      id: "123",
      name: "Test",
      age: 10,
      email: "test@example.com"
    });
  }

  @test
  async basicMethods() {
    // Ensuring that the primary keys are set correctly
    const model = new TestModel();
    model.id = "123";
    model.name = "Test";
    const pk = model.getPrimaryKey();
    assert.strictEqual(pk.id, "123");
    assert.strictEqual(pk.name, "Test");
    assert.strictEqual(model.getUUID(), "123_Test");
    assert.strictEqual(pk.toString(), "123_Test");
    assert.ok(model.createdAt instanceof Date);
    assert.ok(model.updatedAt instanceof Date);

    const model2 = new UuidModel();
    model2.uuid = "456";
    assert.strictEqual(model2.getPrimaryKey(), "456");
    assert.strictEqual(model2.getUUID(), "456");

    if (isStorable(model2)) {
      assert.ok(typeof model2.getPrimaryKey === "function");
    }

    const model3 = new UuidModel();
    model3.uuid = "456";

    assert.ok(PrimaryKeyEquals(model2.getPrimaryKey(), model3.getPrimaryKey()));

    const model4 = new TestModel();
    model4.id = "123";
    model4.name = "Test";

    assert.ok(PrimaryKeyEquals(model.getPrimaryKey(), model4.getPrimaryKey()));
    assert.ok(PrimaryKeyEquals(model, model4));

    // toJSON return itself for now
    assert.deepStrictEqual(model4.toJSON(), model4);

    TestModel.ref({
      id: "123",
      name: "Test"
    });

    model4.setPrimaryKey({
      id: "124",
      name: "Test"
    });
    assert.ok(!PrimaryKeyEquals(model, model4));
  }

  @test
  async upsert() {
    const repo1 = new MemoryRepository<typeof SubClassModel>(SubClassModel, ["uuid"]);
    registerRepository(SubClassModel, repo1);
    const model1 = await SubClassModel.ref("test").upsert({
      name: "Test",
      collection: [],
      createdAt: "2025-01-01T00:00:00Z",
      age: 0,
      test: 123
    });
    assert.strictEqual(model1.uuid, "test");
    assert.strictEqual(model1.name, "Test");
    assert.strictEqual(model1.age, 0);
    assert.strictEqual(model1.test, 123);
    assert.ok(model1.createdAt instanceof Date);
    assert.strictEqual(model1.createdAt.toISOString(), "2025-01-01T00:00:00.000Z");

    // Retrieving again should not create a new one
    const model2 = await SubClassModel.ref("test").upsert({
      name: "Test2",
      collection: [],
      createdAt: "2025-01-01T00:00:00Z",
      age: 1,
      test: 123
    });
    assert.strictEqual(model2.uuid, "test");
    assert.strictEqual(model2.name, "Test2");
    assert.strictEqual(model2.age, 1);
    assert.strictEqual(model2.test, 123);
    assert.ok(model2.createdAt instanceof Date);
    assert.strictEqual(model2.createdAt.toISOString(), "2025-01-01T00:00:00.000Z");

    assert.strictEqual((await repo1.query("")).results.length, 1);
  }

  @test
  async deleteAndIsDeleted() {
    const repo1 = new MemoryRepository<typeof SubClassModel>(SubClassModel, ["uuid"]);
    registerRepository(SubClassModel, repo1);
    const model = await SubClassModel.ref("del-test").create({
      name: "ToDelete",
      collection: [],
      createdAt: "",
      age: 5
    } as any);
    assert.strictEqual(model.isDeleted(), undefined);
    await model.delete();
    assert.ok(!(await repo1.exists("del-test")));
  }

  @test
  async patch() {
    const repo1 = new MemoryRepository<typeof SubClassModel>(SubClassModel, ["uuid"]);
    registerRepository(SubClassModel, repo1);
    const model = await SubClassModel.ref("patch-test").create({
      name: "Original",
      collection: [],
      createdAt: "",
      age: 10
    } as any);
    await model.patch({ name: "Patched" });
    assert.strictEqual(model.name, "Patched");
    const fromRepo = await repo1.get("patch-test");
    assert.strictEqual(fromRepo.name, "Patched");

    // A refused write leaves the object as it was
    const failing: any = repo1;
    const patchRows = failing.patch;
    failing.patch = async () => {
      throw new Error("store is down");
    };
    (model as any).settings = { theme: "dark" };
    await assert.rejects(
      () => model.patch({ name: "Lost", age: undefined, "settings.theme": "light", "extra.deep": 1 } as any),
      /store is down/
    );
    assert.deepStrictEqual(
      [model.name, (model as any).age, (model as any).settings, (model as any).extra],
      ["Patched", 10, { theme: "dark" }, undefined]
    );
    failing.patch = patchRows;
    await repo1.delete("patch-test");
    await assert.rejects(() => model.patch({ name: "Gone" }), /Item not found patch-test/);
    assert.strictEqual(model.name, "Patched");

    // Calling this.patch({ ... }) from inside a subclass method must type-check without casting (#1150)
    class PatchableModel extends UuidModel {
      done: boolean = false;
      settings: { theme: string; size?: number } = { theme: "light" };
      async complete() {
        await this.patch({ done: true });
        await this.patch({ "settings.theme": "dark" });
      }
    }
    const { registerSerializer } = await import("@webda/serialize");
    registerSerializer(PatchableModel, {
      serializer: (obj: PatchableModel) => obj.toJSON(),
      deserializer: (data: any) => Object.assign(new PatchableModel(), data)
    });
    const patchRepo = new MemoryRepository<typeof PatchableModel>(PatchableModel, ["uuid"]);
    registerRepository(PatchableModel, patchRepo);
    const p = await PatchableModel.ref("p1").create({ done: false });
    const patches: any[] = [];
    const patch = patchRepo.patch.bind(patchRepo);
    patchRepo.patch = (key: any, data: any) => {
      patches.push(data);
      return patch(key, data);
    };
    await p.complete();
    assert.strictEqual(p.done, true);
    assert.strictEqual(p.settings.theme, "dark");
    assert.deepStrictEqual(patches, [{ done: true }, { "settings.theme": "dark" }]);
  }

  @test
  async saveWithDirty() {
    const repo1 = new MemoryRepository<typeof SubClassModel>(SubClassModel, ["uuid"]);
    registerRepository(SubClassModel, repo1);
    const model = await SubClassModel.ref("dirty-test").create({
      name: "Original",
      collection: [],
      createdAt: "",
      age: 10
    } as any);
    assert.strictEqual(changesOf(model), undefined);
    const trackedModel = await SubClassModel.ref("dirty-test").getForUpdate();
    assert.deepStrictEqual(changesOf(trackedModel)!.patch, {});
    trackedModel.name = "DirtySave";
    assert.deepStrictEqual(changesOf(trackedModel)!.patch, { name: "DirtySave" });
    await trackedModel.save();
    assert.deepStrictEqual(changesOf(trackedModel)!.patch, {});
    const fromRepo = await repo1.get("dirty-test");
    assert.strictEqual(fromRepo.name, "DirtySave");
  }

  @test
  async deserializeWithoutInstance() {
    // Test deserialize creating a new instance (no instance param)
    const result = TestModel.deserialize({ id: "1", name: "Deserialized" });
    assert.strictEqual(result.id, "1");
    assert.strictEqual(result.name, "Deserialized");
  }

  @test
  async deserializeWithInstance() {
    // Test DefaultDeserializer.Date with undefined value (falsy branch)
    const date = Model.DefaultDeserializer.Date(undefined);
    assert.ok(date instanceof Date);

    // Test deserialize with instance on class WITH deserializers
    // Covers the deserializer branch and the else branch for non-deserialized keys
    const existing = new TestModel();
    existing.id = "old";
    TestModel.deserialize({ id: "new", name: "NewName", createdAt: "2025-01-01T00:00:00Z" }, existing);
    assert.strictEqual(existing.id, "new");
    assert.strictEqual(existing.name, "NewName");
    assert.ok(existing.createdAt instanceof Date);

    // Test deserialize with instance on class WITHOUT deserializers (UuidModel)
    const uuidModel = new UuidModel();
    UuidModel.deserialize({ uuid: "test-uuid" }, uuidModel);
    assert.strictEqual(uuidModel.uuid, "test-uuid");

    // Test deserialize where getDeserializers doesn't exist (covers false branch of ternary at line 241)
    const target = { name: "old" };
    Model.deserialize.call({} as any, { name: "new" }, target);
    assert.strictEqual(target.name, "new");
  }

  @test
  coverageHelpers() {
    // isModelClass
    assert.ok(isModelClass(TestModel));
    assert.ok(isModelClass(SubClassModel));
    assert.ok(!isModelClass({}));
    assert.ok(!isModelClass("string"));
    assert.ok(!isModelClass(null));
    assert.ok(!isModelClass(function notAModel() {}));

    // WebdaFieldsMixIn - just returns the class unchanged
    const result = WebdaFieldsMixIn(TestModel);
    assert.strictEqual(result, TestModel);

    // IndexExports should be defined (covers index.ts re-exports)
    assert.ok(IndexExports.Model);
    assert.ok(IndexExports.MemoryRepository);

    // supportsAtomicOperations / supportsCollectionOperations
    const repo = new MemoryRepository<typeof SubClassModel>(SubClassModel, ["uuid"]);
    assert.ok(supportsAtomicOperations(repo as any));
    assert.ok(supportsCollectionOperations(repo as any));
    // Test with a plain object that doesn't support them
    assert.ok(!supportsAtomicOperations({ get: () => {} } as any));
    assert.ok(!supportsCollectionOperations({ get: () => {} } as any));

    // toProxy
    const model = new SubClassModel({ name: "Test", age: 1, collection: [], test: 1 } as any);
    assert.strictEqual(model.toProxy(), model);
  }

  @test
  async emitDelegatesToRepository() {
    const repo = new MemoryRepository<typeof SubClassModel>(SubClassModel, ["uuid"]);
    registerRepository(SubClassModel, repo);
    const model = await SubClassModel.ref("emit-test").create({
      name: "EmitTest",
      collection: [],
      createdAt: "",
      age: 1
    } as any);

    // Listen for an event on the repository
    let received: any;
    repo.on("Created", (payload: any) => {
      received = payload;
    });

    // Call the protected emit via bracket notation
    const payload = { object_id: "emit-test", object: model };
    await (model as any).emit("Created", payload);

    assert.deepStrictEqual(received, payload);
  }

  /**
   * An identifier keys the serializer by the fully-qualified model name, so two classes sharing a
   * JS constructor name do not collide, and a model with no accessor storage serializes as usual.
   */
  @test
  async registerSerializerUsesIdentifierAndPlainFields() {
    class IdentifiedModel extends Model {
      [WEBDA_PRIMARY_KEY] = ["uuid"] as const;
      uuid = "u1";
      title = "plain";
    }
    IdentifiedModel.registerSerializer(true, "Tests/Identified");
    assert.ok(hasSerializer("@webda/models/Tests/Identified"));
    assert.ok(!hasSerializer("@webda/models/IdentifiedModel"));
    const model = new IdentifiedModel();
    // No WEBDA_STORAGE content: falls back to the plain ObjectSerializer walk
    const raw = serializeRaw(model);
    assert.strictEqual(raw.value.title, "plain");
    assert.strictEqual(raw.value.uuid, "u1");
    unregisterSerializer("@webda/models/Tests/Identified");
  }

  /**
   * The framework asks the static `canAct(context, action, object?)`: the base implementation delegates to an
   * instance `canAct(context, action)` when the object defines one, and denies in every other case
   */
  @test
  async instanceCanActDeniesByDefault() {
    const ctx = { getCurrentUserId: () => "u1" };
    assert.strictEqual(await new UuidModel().canAct(ctx, "get"), false);
    assert.strictEqual(await new TestModel().canAct(ctx, "create"), false);
  }

  @test
  async staticCanActDeniesByDefaultAndDelegatesToTheInstance() {
    const ctx: any = { getCurrentUserId: () => "u1" };
    class Closed extends UuidModel {}
    // No override at all: denied, with and without object
    assert.strictEqual(await Closed.canAct(ctx, "get", new Closed()), false);
    assert.strictEqual(await Closed.canAct(ctx, "rebuild"), false);
    // An instance override is reached through the static form
    class Owned extends UuidModel {
      owner: string;
      async canAct(context: any, action: string): Promise<boolean | string> {
        return context.getCurrentUserId() === this.owner ? true : `refused ${action}`;
      }
    }
    const mine = new Owned();
    mine.owner = "u1";
    const theirs = new Owned();
    theirs.owner = "u2";
    assert.strictEqual(await Owned.canAct(ctx, "get", mine), true);
    assert.strictEqual(await Owned.canAct(ctx, "update", theirs), "refused update");
    // Without an object (a static action) the instance override cannot answer: denied
    assert.strictEqual(await Owned.canAct(ctx, "rebuild"), false);
    // A static override controls static actions and may call super for objects
    class Both extends Owned {
      static canAct(context: any, action: string, object?: Both): Promise<boolean | string> | boolean | string {
        if (object === undefined) {
          return action === "rebuild";
        }
        return super.canAct(context, action, object);
      }
    }
    assert.strictEqual(await Both.canAct(ctx, "rebuild"), true);
    assert.strictEqual(await Both.canAct(ctx, "other"), false);
    const both = new Both();
    both.owner = "u1";
    assert.strictEqual(await Both.canAct(ctx, "get", both), true);
    // The explicit opt-in
    class Open extends UuidModel {
      static canAct(): boolean {
        return true;
      }
    }
    assert.strictEqual(await Open.canAct(ctx, "get", new Open()), true);
    assert.strictEqual(await Open.canAct(ctx, "anything"), true);
  }

  @test
  async mockAndRepositoryEdgeCases() {
    const { Mock, readMockMeta } = IndexExports;
    class Mocked {
      @Mock.float({ min: 0, max: 1 })
      f!: number;
      @Mock.pastDate({ within: "day" })
      past!: Date;
      @Mock.futureDate({ within: "week" })
      future!: Date;
      @Mock.custom(() => 42)
      customVal!: number;
      @Mock.ai({ prompt: "test" })
      aiVal!: string;
    }
    const meta = readMockMeta(Mocked);
    assert.strictEqual(meta.f.kind, "float");
    assert.strictEqual(meta.past.kind, "pastDate");
    assert.strictEqual(meta.future.kind, "futureDate");
    assert.strictEqual(meta.customVal.kind, "custom");
    assert.strictEqual((meta.customVal.options?.fn as any)(), 42);
    assert.strictEqual(meta.aiVal.kind, "ai");

    // Plain class without .load() method for buildItem and hydratePlainRow
    class PlainItem {
      id?: string;
      name?: string;
    }
    const plainRepo = new MemoryRepository(PlainItem as any, ["id"]);
    const created = await plainRepo.create({ id: "p1", name: "plain" } as any);
    assert.strictEqual((created as any).name, "plain");
    const hydrated = (plainRepo as any).hydratePlainRow({ id: "p2", name: "hydrated" });
    assert.strictEqual(hydrated.name, "hydrated");

    // getPrimaryKey edge cases
    assert.throws(() => plainRepo.getPrimaryKey(undefined), /Cannot get primary key of undefined\/null/);
    assert.throws(() => plainRepo.getPrimaryKey(null), /Cannot get primary key of undefined\/null/);
    assert.strictEqual(plainRepo.getPrimaryKey({ id: "p1" }, true).toString(), "p1");
    assert.throws(() => plainRepo.getPrimaryKey({}), /Missing primary key field 'id' on object/);

    class AutoIdItem {
      id = "auto-id";
    }
    const autoRepo = new MemoryRepository(AutoIdItem as any, ["id"]);
    assert.strictEqual(autoRepo.getPrimaryKey({}), "auto-id");
    assert.strictEqual(autoRepo.getPrimaryKey({}, true).toString(), "auto-id");

    // incrementAttributes with uninitialized intermediate object and prototype guard
    const memRepo = new MemoryRepository(SubClassModel, ["uuid"]);
    await memRepo.create({ uuid: "inc1", name: "n", age: 1, collection: [] } as any);
    const updated = await memRepo.incrementAttributes("inc1", ["nested.deep.count" as any]);
    assert.strictEqual((updated as any)["nested.deep.count"], 1);

    const origResolvePath = (memRepo as any).resolvePath.bind(memRepo);
    (memRepo as any).resolvePath = () => ({ holder: Object.prototype, key: "x" });
    await assert.rejects(() => memRepo.incrementAttributes("inc1", ["x" as any]), /Invalid path segment in 'x'/);
    (memRepo as any).resolvePath = origResolvePath;
  }
}
