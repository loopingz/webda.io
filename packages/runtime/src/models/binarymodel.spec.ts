import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import {
  BinaryParameters,
  BinaryService,
  CoreModel,
  installConfigurationFactories,
  useModelId,
  useRouter,
  useService
} from "@webda/core";
import { parse } from "@webda/ql";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { BinaryModel } from "./binarymodel.model.js";

/**
 * Keeps the binaries in memory
 */
class MemoryBinaryService extends BinaryService<any> {
  files: Map<string, Buffer> = new Map();
  uploads = 0;
  downloads = 0;
  owners: string[] = [];
  failure?: Error;

  /** @override */
  async store(object: any, property: string, file: any): Promise<void> {
    if (this.failure) throw this.failure;
    this.checkMap(object, property);
    await file.getHashes();
    this.files.set(file.hash, await BinaryService.streamToBuffer(await file.get()));
    this.uploads++;
    this.owners.push(`${useModelId(object.constructor)} ${object.getUUID()}`);
    await this.uploadSuccess(object, property, file);
  }

  /** @override */
  async _get(info: any): Promise<Readable> {
    this.downloads++;
    return Readable.from([this.files.get(info.hash)]);
  }

  /** @override */
  async getUsageCount(): Promise<number> {
    return 0;
  }

  /** @override */
  async delete(): Promise<void> {}

  /** @override */
  async cascadeDelete(): Promise<void> {}
}

/** The binary model of an application */
class Report extends BinaryModel {
  title?: string;
  count?: number;

  /** @returns true: everybody can do everything */
  async canAct(): Promise<boolean> {
    return true;
  }
}

/** Another one, of the same store */
class Memo extends BinaryModel {}

@suite
class BinaryModelTest extends WebdaApplicationTest {
  getTestConfiguration(): any {
    return {
      parameters: {},
      services: {
        Models: { type: "Webda/MemoryStore" },
        DomainService: { type: "Webda/DomainService" },
        REST: { type: "Webda/RESTOperationsTransport" },
        Binaries: { type: "Test/Binaries", models: { "*": ["*"] } }
      }
    };
  }

  async tweakApp(app: any): Promise<void> {
    await super.tweakApp(app);
    installConfigurationFactories(MemoryBinaryService, BinaryParameters);
    app.addModda("Test/Binaries", MemoryBinaryService);
    // The build generates this method: the one of the compiled model runs on the sources
    const compiled = app.getModel("Webda/BinaryModel");
    (BinaryModel.prototype as any).__hydrateBehaviors = compiled.prototype.__hydrateBehaviors;
    app.addModel("Webda/BinaryModel", BinaryModel, compiled.Metadata);
    (BinaryModel as any).registerSerializer(true, "Webda/BinaryModel");
    for (const [model, plural] of [
      [Report, "Reports"],
      [Memo, "Memos"]
    ] as [any, string][]) {
      // In the namespace of the application: the others are not exposed
      const id = app.completeNamespace(model.name);
      const metadata = structuredClone(compiled.Metadata);
      for (const schema of ["Input", "Output", "Stored"]) {
        metadata.Schemas[schema].properties.title = { type: "string" };
        metadata.Schemas[schema].properties.count = { type: "number" };
      }
      app.addModel(id, model, { ...metadata, Identifier: id, Plural: plural, Subclasses: [] });
      model.registerSerializer(true, id);
    }
  }

  async beforeAll(): Promise<void> {
    await super.beforeAll();
    useRouter().remapRoutes();
  }

  async afterEach(): Promise<void> {
    delete this.binaries.failure;
    await super.afterEach();
  }

  /**
   * @param method - the HTTP method
   * @param url - the path
   * @param body - the JSON body
   * @returns the answer
   */
  async rest(method: any, url: string, body: any): Promise<any> {
    return this.http({ method, url, body, context: await this.newContext() });
  }

  /**
   * @param uuid - the report
   * @param model - its class
   * @returns the data, read from the binary of the stored object
   */
  async stored(uuid: string, model: any = Report): Promise<any> {
    const report: BinaryModel = await model.ref(uuid).get();
    assert.strictEqual(report.__data, undefined, "the data is not in the object");
    await report.loadData();
    return report.__data;
  }

  get binaries(): MemoryBinaryService {
    return useService("Binaries" as any) as any;
  }

  /**
   * @param uuid - the model
   * @returns the model as stored
   */
  async load(uuid: string): Promise<BinaryModel> {
    return (BinaryModel as any).ref(uuid).get();
  }

  @test
  async theDataIsInTheBinaryOnly() {
    const model: BinaryModel = new BinaryModel({ uuid: "one" });
    assert.strictEqual(model.uuid, "one");
    assert.strictEqual(model.needsUpload(), false);
    model.data = { test: "OK" };
    assert.strictEqual(model.needsUpload(), true);
    await model.save();
    assert.strictEqual(model.needsUpload(), false);
    assert.strictEqual(this.binaries.uploads, 1);
    const [file] = [...this.binaries.files.values()];
    assert.deepStrictEqual(JSON.parse(gunzipSync(file).toString()), { test: "OK" });
    // Nothing changed: nothing to send
    await model.save();
    assert.strictEqual(this.binaries.uploads, 1);

    const stored = await this.load("one");
    assert.strictEqual(stored.__data, undefined);
    assert.strictEqual(stored.needsUpload(), false);
    assert.deepStrictEqual(Object.keys(JSON.parse(JSON.stringify(stored))).sort(), ["__binary", "uuid"]);
    await stored.loadData();
    assert.deepStrictEqual(stored.__data, { test: "OK" });
    // Downloaded once, unless asked
    await stored.loadData();
    assert.strictEqual(this.binaries.downloads, 1);
    stored.__data.test = "changed";
    await stored.loadData(true);
    assert.strictEqual(this.binaries.downloads, 2);
    assert.strictEqual(stored.data.test, "OK");
  }

  @test
  async everyChangeIsSeen() {
    const model: BinaryModel = await (BinaryModel as any).create({ uuid: "two" });
    model.data = { test: "OK", array: [1, 2, 3], nested: { list: [{ a: 1 }] } };
    await model.save();
    assert.strictEqual(model.data.array.length, 3);
    assert.strictEqual(model.data.nested.list[0].a, 1);
    assert.strictEqual(model.needsUpload(), false, "reading is not a change");
    const changes: [string, (data: any) => void][] = [
      ["set", data => (data.test = "OK2")],
      ["push", data => data.array.push(4)],
      ["delete", data => delete data.test],
      ["deep set", data => (data.nested.list[0].a = 2)],
      ["deep delete", data => delete data.nested.list[0].a]
    ];
    for (const [name, change] of changes) {
      change(model.data);
      assert.strictEqual(model.needsUpload(), true, name);
      await model.save();
      assert.strictEqual(model.needsUpload(), false, name);
    }
    const stored = await this.load("two");
    await stored.loadData();
    assert.deepStrictEqual(stored.__data, { array: [1, 2, 3, 4], nested: { list: [{}] } });
  }

  @test
  async theDataIsKeptOverREST() {
    const { uuid } = await this.rest("POST", "/reports", { title: "one", data: { a: 1 } });
    assert.deepStrictEqual(await this.stored(uuid), { a: 1 });
    await this.rest("PUT", `/reports/${uuid}`, { uuid, title: "two", data: { b: 2 } });
    assert.deepStrictEqual(await this.stored(uuid), { b: 2 });
    await this.rest("PATCH", `/reports/${uuid}`, { data: { c: 3 } });
    assert.deepStrictEqual(await this.stored(uuid), { c: 3 });
    await this.rest("PATCH", `/reports/${uuid}`, { title: "three" });
    assert.deepStrictEqual(await this.stored(uuid), { c: 3 });
    assert.strictEqual(((await (Report as any).ref(uuid).get()) as Report).title, "three");
  }

  @test
  async dataChangedThroughTheEditableForm() {
    const R: any = Report;
    await R.create({ uuid: "e", title: "one", data: { a: 1, nested: { x: 1 } } });
    const report = await R.ref("e").getForUpdate();
    await report.loadData();
    // Its data is behind an accessor of the model, which follows its changes itself
    report.data.b = 2;
    report.data.nested.x = 3;
    report.title = "two";
    assert.strictEqual(report.needsUpload(), true);
    await report.save();
    assert.deepStrictEqual(await this.stored("e"), { a: 1, nested: { x: 3 }, b: 2 });
    assert.strictEqual((await R.ref("e").get()).title, "two");
    // Replaced whole, then deleted from
    report.data = { c: 3, d: 4 };
    delete report.data.d;
    await report.save();
    assert.deepStrictEqual(await this.stored("e"), { c: 3 });
  }

  @test
  async everyWriteKeepsTheData() {
    const R: any = Report;
    const created: Report = await R.create({ uuid: "w", title: "one", data: { a: 1 } });
    assert.strictEqual(created.needsUpload(), false);
    assert.deepStrictEqual(await this.stored("w"), { a: 1 });
    const writes: [string, (data: any) => Promise<any>][] = [
      ["patch", data => created.patch({ data } as any)],
      ["save", data => Object.assign(created, { data }).save()],
      ["updateBinary", data => Object.assign(created, { data }).updateBinary()],
      ["ref.patch", data => R.ref("w").patch({ data })],
      ["ref.setAttribute", data => R.ref("w").setAttribute("data", data)],
      ["ref.update", data => R.ref("w").update({ title: "one", data })],
      ["ref.upsert", data => R.ref("w").upsert({ title: "one", data })],
      ["repository.update", data => R.getRepository().update(new R({ uuid: "w", title: "one", data }))],
      ["parent class", data => (BinaryModel as any).ref("w").patch({ data })]
    ];
    this.binaries.owners.length = 0;
    for (const [name, write] of writes) {
      await write({ name });
      assert.deepStrictEqual(await this.stored("w"), { name }, name);
      const stored = await R.ref("w").get();
      assert.ok(stored instanceof Report, name);
      assert.strictEqual(stored.title, "one", name);
    }
    assert.deepStrictEqual(this.binaries.owners, Array(writes.length).fill(`${useModelId(Report as any)} w`));
    // The instance follows its own patch
    await created.patch({ data: { last: true } } as any);
    await created.loadData(true);
    assert.deepStrictEqual([created.__data, created.needsUpload()], [{ last: true }, false]);

    // Nothing to send
    const { uploads } = this.binaries;
    await created.updateBinary();
    await created.patch({ title: "two" });
    await R.ref("w").patch({ title: "three" });
    await R.create({ uuid: "unsaved", data: {} }, false);
    assert.strictEqual(this.binaries.uploads, uploads);
    assert.strictEqual(await R.ref("unsaved").exists(), false);

    // An instance of another class, copied by the repository
    await R.create(new Memo({ uuid: "copy", data: { memo: 1 } }));
    assert.deepStrictEqual(await this.stored("copy"), { memo: 1 });
  }

  @test
  async theDataFoundInAnObjectMovesToTheBinary() {
    const R: any = Report;
    const writes: [string, (data: any) => Promise<any>][] = [
      ["save", async data => Object.assign(await R.ref("save").getForUpdate(), { data }).save()],
      ["patch", async data => (await R.ref("patch").get()).patch({ data })],
      ["ref", data => R.ref("ref").patch({ data })],
      ["update", data => R.ref("update").update({ title: "two", data })],
      ["updateBinary", async data => Object.assign(await R.ref("updateBinary").get(), { data }).updateBinary()]
    ];
    for (const [uuid, write] of writes) {
      // The repository of a class that knows nothing of the binary keeps the data in the object
      await (CoreModel as any).getRepository().create(new Report({ uuid, title: "one", data: { old: 1 } }));
      await R.ref(uuid).patch({ title: "two" });
      const found: Report = await R.ref(uuid).get();
      assert.deepStrictEqual([found.title, found.__data], ["two", { old: 1 }], uuid);
      await write({ last: 1 });
      assert.deepStrictEqual(await this.stored(uuid), { last: 1 }, uuid);
      assert.strictEqual((await R.ref(uuid).get()).title, "two", uuid);
    }
  }

  @test
  async aFailedUploadStoresNothing() {
    const R: any = Report;
    const report: Report = await R.create({ uuid: "f", title: "one", data: { a: 1 } });
    this.binaries.failure = new Error("Disk full");
    const data = { b: 2 };
    for (const write of [
      () => this.rest("POST", "/reports", { uuid: "g", data }),
      () => R.create({ uuid: "g", data }),
      () => new Report({ uuid: "g", data }).save(),
      () => this.rest("PATCH", "/reports/f", { title: "two", data }),
      () => R.ref("f").patch({ title: "two", data }),
      () => Object.assign(report, { title: "two", data }).save()
    ]) {
      await assert.rejects(write, /Disk full/);
    }
    assert.strictEqual(await R.ref("g").exists(), false);
    assert.strictEqual((await R.ref("f").get()).title, "one");
    assert.deepStrictEqual(await this.stored("f"), { a: 1 });
    // Sent again by the next save
    assert.strictEqual(report.needsUpload(), true);
    delete this.binaries.failure;
    await report.save();
    assert.deepStrictEqual(await this.stored("f"), data);
  }

  @test
  async aPartOfTheDataIsRefused() {
    const R: any = Report;
    await R.create({ uuid: "p", count: 1, data: { count: 1, list: [] } });
    const ref = R.ref("p");
    const repository = R.getRepository();
    for (const write of [
      () => ref.patch({ "data.count": 2 }),
      () => repository.incrementAttributes("p", ["data.count"]),
      () => repository.incrementAttributes("p", [{ property: "data.count", value: 2 }]),
      () => repository.incrementAttributes("p", { "data.count": 2 }),
      () => repository.upsertItemToCollection("p", "data.list", 1),
      () => repository.deleteItemFromCollection("p", "data.list", 0),
      () => repository.removeAttribute("p", "data"),
      () => repository.updateMany("UPDATE SET data.count = 2 WHERE uuid = 'p'"),
      () => repository.updateMany("UPDATE SET data = ? WHERE uuid = 'p'", ["text"]),
      () => repository.updateMany(parse("UPDATE SET data.count = 2 WHERE uuid = 'p'"))
    ]) {
      await assert.rejects(write, /the data of a BinaryModel is replaced as a whole/);
    }
    await assert.rejects(() => repository.updateMany("DELETE WHERE uuid = 'p'"));
    await assert.rejects(() => ref.patch({ data: undefined }), /must be a JSON value/);
    assert.deepStrictEqual(await this.stored("p"), { count: 1, list: [] });

    // The other attributes are written as usual
    await repository.incrementAttributes("p", ["count"]);
    assert.strictEqual((await ref.get()).count, 2);
    assert.strictEqual(await repository.updateMany("UPDATE SET title = 'many' WHERE uuid = 'p'"), 1);
    assert.strictEqual((await ref.get()).title, "many");
    await repository.upsertItemToCollection("p", "tags", "a");
    assert.deepStrictEqual((await ref.get()).tags, ["a"]);
    await repository.deleteItemFromCollection("p", "tags", 0);
    assert.deepStrictEqual((await ref.get()).tags, []);
    await repository.removeAttribute("p", "title");
    assert.strictEqual((await ref.get()).title, undefined);
    assert.deepStrictEqual(await this.stored("p"), { count: 1, list: [] });
  }
}

export { BinaryModelTest };
