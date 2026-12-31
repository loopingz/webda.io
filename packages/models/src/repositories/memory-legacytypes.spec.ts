import { suite, test } from "@webda/test";
import * as assert from "assert";
import { UuidModel } from "../model.model.js";
import { MemoryRepository } from "./memory.js";
import { EventRepository } from "./event.js";
import { registerRepository, Repositories } from "./hooks.js";
import { ModelTypeResolver, setTypeResolver } from "../types-resolver.js";
import { SerializerContext } from "@webda/serialize";

class Animal extends UuidModel {
  name: string;
}
class Dog extends Animal {}
class Puppy extends Dog {}
class Plant extends UuidModel {
  name: string;
}
// The Webda 3 base model: every Webda 3 model extended it, a Webda 4 model may not (Plant)
class V3CoreModel extends UuidModel {}
// A model the installed resolver does not know, and a class without Metadata
class Stray extends Animal {}
class Loose extends UuidModel {
  name: string;
}
for (const clazz of [Animal, Dog, Puppy, Plant, Stray, Loose]) {
  (clazz as any).registerSerializer();
}
// Subclasses are direct only, as Application.setModelMetadata sets them
(Animal as any).Metadata = { Identifier: "Zoo/Animal", Subclasses: [Dog], PrimaryKey: ["uuid"] };
(Dog as any).Metadata = { Identifier: "Zoo/Dog", Subclasses: [Puppy], PrimaryKey: ["uuid"] };
(Puppy as any).Metadata = { Identifier: "Zoo/Puppy", Subclasses: [], PrimaryKey: ["uuid"] };
(Plant as any).Metadata = { Identifier: "Zoo/Plant", Subclasses: [], Aliases: ["Zoo/Flora"], PrimaryKey: ["uuid"] };
(Stray as any).Metadata = { Identifier: "Zoo/Stray", Subclasses: [], PrimaryKey: ["uuid"] };
(V3CoreModel as any).Metadata = { Identifier: "Webda/CoreModel", Subclasses: [], PrimaryKey: ["uuid"] };

@suite
class MemoryRepositoryLegacyTypesTest {
  shared: Map<string, string>;
  repos: Record<string, MemoryRepository<any>>;

  /**
   * One shared storage, one repository per model, the table root set as MemoryStore does
   * @param install - install an application resolver for the four models
   */
  setup(install: boolean) {
    this.shared = new Map();
    this.repos = {};
    for (const [name, model] of [
      ["animal", Animal],
      ["dog", Dog],
      ["puppy", Puppy],
      ["plant", Plant]
    ] as [string, any][]) {
      const repo = new MemoryRepository(model, ["uuid"], "_", this.shared).setTableRoot(Animal as any);
      registerRepository(model, repo);
      this.repos[name] = repo;
    }
    if (install) {
      setTypeResolver(
        new ModelTypeResolver({ "Zoo/Animal": Animal, "Zoo/Dog": Dog, "Zoo/Puppy": Puppy, "Zoo/Plant": Plant } as any, {
          namespace: "Zoo"
        })
      );
    }
  }

  /**
   * Write Webda 3 plain rows
   * @param rows - data by key
   */
  seed(rows: Record<string, any>) {
    for (const [key, data] of Object.entries(rows)) {
      this.shared.set(key, JSON.stringify({ uuid: key, ...data }));
    }
  }

  /**
   * @param repo - the repository
   * @param query - the query
   * @returns the sorted uuids
   */
  async uuids(repo: MemoryRepository<any>, query: string = ""): Promise<string[]> {
    return (await repo.query(query)).results.map((item: any) => item.uuid).sort();
  }

  afterEach() {
    setTypeResolver(undefined);
    for (const model of [Animal, Dog, Puppy, Plant]) {
      Repositories.delete(model as any);
    }
  }

  @test
  async subclassFilterIsTransitive() {
    this.setup(false);
    await (Puppy as any).create({ uuid: "p", name: "puppy" });
    await (Dog as any).create({ uuid: "d", name: "dog" });
    await (Animal as any).create({ uuid: "a", name: "animal" });
    assert.deepStrictEqual(await this.uuids(this.repos.animal), ["a", "d", "p"]);
    assert.deepStrictEqual(await this.uuids(this.repos.dog), ["d", "p"]);
    assert.deepStrictEqual((this.repos.animal as any).buildClassFilterIdentifiers(), [
      "Zoo/Animal",
      "Zoo/Dog",
      "Zoo/Puppy"
    ]);
  }

  @test
  async legacyRowsAreVisibleAndNormalized() {
    this.setup(true);
    this.seed({
      a1: { __type: "Zoo/Animal", name: "current" },
      a2: { __type: "Animal", name: "short" },
      a3: { name: "untyped" },
      d1: { __type: "zoo/dog", name: "lower" },
      p1: { __type: "PUPPY", name: "upper short" },
      g1: { __type: "Zoo/Flora", name: "alias" },
      // The short name of a renamed model
      g2: { __type: "flora", name: "short alias" },
      u1: { __type: "Gone/Thing", name: "unknown" }
    });
    assert.deepStrictEqual(await this.uuids(this.repos.animal), ["a1", "a2", "a3", "d1", "p1"]);
    assert.deepStrictEqual(await this.uuids(this.repos.dog), ["d1", "p1"]);
    assert.deepStrictEqual(await this.uuids(this.repos.puppy), ["p1"]);
    assert.deepStrictEqual(await this.uuids(this.repos.plant), ["g1", "g2"]);
    assert.deepStrictEqual(await this.uuids(this.repos.animal, "name = 'short'"), ["a2"]);
    // Rows load as the resolved class, with the current identifier attached (not enumerable)
    const p1: any = await this.repos.animal.get("p1");
    assert.ok(p1 instanceof Puppy);
    assert.strictEqual(p1.__type, "Zoo/Puppy");
    assert.ok(!Object.keys(p1).includes("__type"));
    // A row of an unknown type belongs to no model, a row of another model is not found
    await assert.rejects(() => this.repos.animal.get("u1"), /Not found: u1/);
    await assert.rejects(() => this.repos.plant.get("d1"), /Not found: d1/);
    // Saving writes the current identifier; a subclass row keeps its subclass identifier
    await this.repos.animal.patch("a2", { name: "patched" } as any);
    await this.repos.animal.patch("p1", { name: "patched" } as any);
    await this.repos.plant.patch("g2", { name: "patched" } as any);
    assert.strictEqual(JSON.parse(this.shared.get("a2")!).__type, "Zoo/Animal");
    assert.strictEqual(JSON.parse(this.shared.get("p1")!).__type, "Zoo/Puppy");
    assert.strictEqual(JSON.parse(this.shared.get("g2")!).__type, "Zoo/Plant");
    assert.strictEqual(JSON.parse(this.shared.get("u1")!).__type, "Gone/Thing");
  }

  @test
  async unknownModelFallsBackToExactHierarchy() {
    // The installed resolver does not know these hand-stamped models
    this.setup(false);
    setTypeResolver(new ModelTypeResolver({}, { namespace: "Other" }));
    this.seed({ a: { __type: "Zoo/Animal" }, p: { __type: "Zoo/Puppy" }, s: { __type: "Animal" } });
    assert.deepStrictEqual(await this.uuids(this.repos.animal), ["a", "p"]);
    assert.deepStrictEqual(await this.uuids(this.repos.dog), ["p"]);
  }

  @test
  async renamedEnvelopeRowLoadsAsTheAliasedModel() {
    this.setup(true);
    await (Plant as any).create({ uuid: "g", name: "renamed" });
    // A Webda 4 row written when the model was still Zoo/Flora
    const envelope = JSON.parse(this.shared.get("g")!);
    envelope.__type = "Zoo/Flora";
    envelope.$serializer.type = "@webda/models/Flora";
    this.shared.set("g", JSON.stringify(envelope));
    const plant: any = await this.repos.plant.get("g");
    assert.ok(plant instanceof Plant);
    assert.strictEqual(plant.name, "renamed");
    assert.strictEqual(plant.__type, "Zoo/Plant");
    assert.deepStrictEqual(await this.uuids(this.repos.plant), ["g"]);
  }

  @test
  repositoryExposesTypeHelpers() {
    this.setup(true);
    assert.deepStrictEqual(this.repos.dog.acceptedTypes(), [
      "Zoo/Dog",
      "Dog",
      "zoo/dog",
      "dog",
      "Zoo/Puppy",
      "Puppy",
      "zoo/puppy",
      "puppy"
    ]);
    assert.strictEqual(this.repos.dog.belongsToModel("PUPPY"), true);
    assert.strictEqual(this.repos.dog.belongsToModel(undefined), false);
    assert.strictEqual(this.repos.animal.belongsToModel(undefined), true);
    const inner = new MemoryRepository(Dog as any, ["uuid"], "_", new Map());
    const events = new EventRepository(Dog as any, ["uuid"], inner).setTableRoot(Animal as any);
    assert.strictEqual(inner.getTableRoot(), Animal);
    assert.strictEqual(events.getTableRoot(), Animal);
  }

  @test
  storedTypeHelpersForDocumentStores() {
    // A table whose root, Dog, extends Animal: Animal-typed rows belong to Dog, as untyped rows
    this.setup(true);
    const repo = (model: any) => new MemoryRepository(model, ["uuid"], "_", new Map()).setTableRoot(Dog as any) as any;
    assert.deepStrictEqual(repo(Dog).tableRootAncestorTypes(), ["Zoo/Animal", "Animal", "zoo/animal", "animal"]);
    assert.deepStrictEqual(repo(Animal).tableRootAncestorTypes(), ["Zoo/Animal", "Animal", "zoo/animal", "animal"]);
    assert.deepStrictEqual(repo(Puppy).tableRootAncestorTypes(), [], "a subclass of the root owns no untyped row");
    assert.deepStrictEqual(repo(Plant).tableRootAncestorTypes(), []);
    assert.deepStrictEqual(
      new MemoryRepository(Dog as any, ["uuid"], "_", new Map()).tableRootAncestorTypes(),
      [],
      "no table root"
    );
    assert.deepStrictEqual(repo(Dog).legacyTypeRewrites(), {
      "zoo/animal": "Zoo/Dog",
      animal: "Zoo/Dog",
      "zoo/dog": "Zoo/Dog",
      dog: "Zoo/Dog",
      "zoo/puppy": "Zoo/Puppy",
      puppy: "Zoo/Puppy"
    });
    assert.deepStrictEqual(repo(Plant).legacyTypeRewrites(), {
      "zoo/plant": "Zoo/Plant",
      plant: "Zoo/Plant",
      "zoo/flora": "Zoo/Plant",
      flora: "Zoo/Plant"
    });
    assert.deepStrictEqual(new MemoryRepository(Loose as any, ["uuid"], "_", new Map()).legacyTypeRewrites(), {});
    // Without a table root, only the forms of the model family are rewritten
    assert.deepStrictEqual(new MemoryRepository(Plant as any, ["uuid"], "_", new Map()).legacyTypeRewrites(), {
      "zoo/plant": "Zoo/Plant",
      plant: "Zoo/Plant",
      "zoo/flora": "Zoo/Plant",
      flora: "Zoo/Plant"
    });
  }

  @test
  storedTypeHelpersWithClassesUnknownToTheResolver() {
    // The application resolver knows Dog only: Animal, an ancestor, and Puppy, the table root, fall back to their
    // own identifier
    setTypeResolver(new ModelTypeResolver({ "Zoo/Dog": Dog } as any, { namespace: "Zoo" }));
    const dogs = new MemoryRepository(Dog as any, ["uuid"], "_", new Map()).setTableRoot(Puppy as any) as any;
    assert.deepStrictEqual(dogs.tableRootAncestorTypes(), ["Zoo/Dog", "Dog", "zoo/dog", "dog", "Zoo/Animal"]);
    assert.deepStrictEqual(dogs.legacyTypeRewrites(), {
      "zoo/animal": "Zoo/Puppy",
      "zoo/dog": "Zoo/Dog",
      dog: "Zoo/Dog"
    });
  }

  @test
  async unresolvedStoredTypeIsLeftUntouched() {
    this.setup(true);
    this.seed({ u1: { __type: "Gone/Thing", name: "unknown" }, a1: { __type: "Zoo/Animal", name: "current" } });
    const stored = this.shared.get("u1");
    await assert.rejects(() => this.repos.animal.patch("u1", { name: "patched" } as any), /Item not found u1/);
    await this.repos.animal.delete("u1");
    await assert.rejects(() => (Animal as any).create({ uuid: "u1", name: "new" }), /Already exists/);
    assert.strictEqual(this.shared.get("u1"), stored);
    await this.repos.animal.patch("a1", { name: "patched" } as any);
    assert.strictEqual(JSON.parse(this.shared.get("a1")!).__type, "Zoo/Animal");
  }

  /**
   * Store a Webda 4 envelope of a row, its serializer replaced by the one of another class
   * @param key - the key of a row created through the repository
   * @param clazz - the class whose serializer the envelope names
   * @param __type - the stored type
   */
  rewriteEnvelope(key: string, clazz: any, __type: string) {
    const envelope = JSON.parse(this.shared.get(key)!);
    envelope.$serializer.type = SerializerContext.globalContext.getSerializer(clazz).type;
    envelope.__type = __type;
    this.shared.set(key, JSON.stringify(envelope));
  }

  @test
  async modelWithoutMetadataIsNotFiltered() {
    const repo = new MemoryRepository(Loose as any, ["uuid"], "_", new Map());
    assert.deepStrictEqual(repo.acceptedTypes(), []);
    assert.strictEqual(repo.belongsToModel("Any/Thing"), true);
    assert.strictEqual(repo.belongsToModel(undefined), true);
    // Its rows load as the model, the stored type kept as is
    (repo as any).storage.set("x", JSON.stringify({ uuid: "x", __type: "Any/Thing", name: "loose" }));
    const loaded: any = await repo.get("x" as any);
    assert.strictEqual(loaded.constructor, Loose);
    assert.strictEqual(loaded.name, "loose");
    assert.strictEqual(loaded.__type, "Any/Thing");
  }

  @test
  async renamedEnvelopeOfAnUnrelatedModelIsRefused() {
    this.setup(true);
    await (Plant as any).create({ uuid: "g", name: "plant" });
    // The serializer named by the envelope no longer exists and its type resolves to a model outside the hierarchy
    const envelope = JSON.parse(this.shared.get("g")!);
    envelope.$serializer.type = "@webda/models/Gone";
    envelope.__type = "Zoo/Dog";
    this.shared.set("g", JSON.stringify(envelope));
    await assert.rejects(() => this.repos.plant.get("g"), /Not found: g/);
  }

  @test
  async loadedClassOutsideTheResolverKeepsItsIdentifier() {
    // The envelope serializer decides the class; its __type resolves, but the class is not indexed
    this.setup(true);
    await (Animal as any).create({ uuid: "s", name: "stray" });
    await (Animal as any).create({ uuid: "l", name: "loose" });
    this.rewriteEnvelope("s", Stray, "Zoo/Animal");
    this.rewriteEnvelope("l", Loose, "Zoo/Dog");
    const stray: any = await this.repos.animal.get("s");
    assert.ok(stray instanceof Stray);
    assert.strictEqual(stray.__type, "Zoo/Stray");
    // A class without Metadata: the stored type is kept
    const loose: any = await this.repos.animal.get("l");
    assert.ok(loose instanceof Loose);
    assert.strictEqual(loose.__type, "Zoo/Dog");
  }

  @test
  async webda3CoreModelRowsBelongToAnyTableRoot() {
    // Webda 3 wrote the Registry entries as a bare `CoreModel`: a table whose root does not extend the Webda 4
    // CoreModel (RegistryEntry extends Model) must still read them as its root
    const shared = new Map<string, string>();
    const plants = new MemoryRepository(Plant as any, ["uuid"], "_", shared).setTableRoot(Plant as any);
    registerRepository(Plant, plants);
    setTypeResolver(
      new ModelTypeResolver({ "Zoo/Plant": Plant, "Zoo/Animal": Animal, "Webda/CoreModel": V3CoreModel } as any, {
        namespace: "Zoo"
      })
    );
    for (const [key, type] of [
      ["keys", "CoreModel"],
      ["tiny-url", "webda/coremodel"],
      ["other", "Zoo/Animal"]
    ]) {
      shared.set(key, JSON.stringify({ uuid: key, __type: type, name: key }));
    }
    const keys: any = await plants.get("keys");
    assert.strictEqual(keys.constructor, Plant);
    assert.strictEqual(keys.__type, "Zoo/Plant");
    assert.strictEqual(((await plants.get("tiny-url")) as any).name, "tiny-url");
    assert.deepStrictEqual((await plants.query("")).results.map((item: any) => item.uuid).sort(), ["keys", "tiny-url"]);
    // A row of another Webda 4 model is still refused
    await assert.rejects(() => plants.get("other"), /Not found: other/);
    // The document stores filter on these types, and a write keeps them: nothing proves the row is one of the root
    assert.ok(plants.tableRootAncestorTypes().includes("Webda/CoreModel"));
    assert.ok(plants.tableRootAncestorTypes().includes("CoreModel"));
    assert.strictEqual(plants.legacyTypeRewrites()["coremodel"], undefined);
    await plants.patch("keys", { name: "patched" } as any);
    assert.strictEqual(JSON.parse(shared.get("keys")!).__type, "CoreModel");
    assert.deepStrictEqual(
      ["CoreModel", "", null, undefined, "plant", "Zoo/Gone"].map(type => plants.writtenType(type)),
      ["CoreModel", "", undefined, undefined, "Zoo/Plant", "Zoo/Gone"]
    );
    assert.strictEqual(plants.writtenType("plant", "Zoo/Tree"), "Zoo/Tree");
    assert.strictEqual(plants.writtenType("CoreModel", "Zoo/Tree"), "CoreModel");
    // A root that extends the base model already owns its rows through the class hierarchy
    assert.strictEqual(
      new ModelTypeResolver({ "Webda/CoreModel": V3CoreModel } as any).isTableRootAncestor(V3CoreModel, V3CoreModel),
      false
    );
  }
}
