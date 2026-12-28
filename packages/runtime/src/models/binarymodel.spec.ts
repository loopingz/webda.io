import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import { BinaryParameters, BinaryService, installConfigurationFactories, useService } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { BinaryModel } from "./binarymodel.model.js";

/**
 * Keeps the binaries in memory
 */
class MemoryBinaryService extends BinaryService<any> {
  files: Map<string, Buffer> = new Map();
  uploads = 0;
  downloads = 0;

  /** @override */
  async store(object: any, property: string, file: any): Promise<void> {
    await file.getHashes();
    this.files.set(file.hash, await BinaryService.streamToBuffer(await file.get()));
    this.uploads++;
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

@suite
class BinaryModelTest extends WebdaApplicationTest {
  getTestConfiguration(): any {
    return {
      parameters: {},
      services: {
        Models: { type: "Webda/MemoryStore" },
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
}

export { BinaryModelTest };
