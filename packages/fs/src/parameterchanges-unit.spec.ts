import { suite, test } from "@webda/test";
import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { useCore, useModel } from "@webda/core";
import { changeParameters, getStartReads, type TestApplication, WebdaApplicationTest } from "@webda/core/lib/test";
import { FileBinary, FileBinaryParameters } from "./filebinary.service.js";
import { FileQueue, FileQueueParameters } from "./filequeue.service.js";
import { FileStore, FileStoreParameters } from "./filestore.service.js";

@suite
class FsParameterChangesTest extends WebdaApplicationTest {
  dir: string = fs.mkdtempSync(path.join(os.tmpdir(), "fs-parameters-"));

  /** @override */
  getTestConfiguration(): any {
    return {
      parameters: { ignoreBeans: true },
      services: {
        Files: { type: "Webda/FileStore", folder: path.join(this.dir, "store"), models: ["Webda/User"] },
        Queue: { type: "Webda/FileQueue", folder: path.join(this.dir, "queue") },
        Binaries: { type: "Webda/FileBinary", folder: path.join(this.dir, "binaries"), models: [] }
      }
    };
  }

  /** @override */
  async tweakApp(app: TestApplication) {
    await super.tweakApp(app);
    const services: [string, any, any][] = [
      ["Webda/FileStore", FileStore, FileStoreParameters],
      ["Webda/FileQueue", FileQueue, FileQueueParameters],
      ["Webda/FileBinary", FileBinary, FileBinaryParameters]
    ];
    for (const [type, service, parameters] of services) {
      service.createConfiguration = (params: any = {}) => new parameters().load(params);
      app.addModda(type, service);
    }
  }

  /** @override */
  async afterAll() {
    await super.afterAll();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  /**
   * What a service reads only at its start: its change is applied with a warning. A parameter that a service starts to
   * read in its constructor, its resolve() or its init() goes in a parameters.with() callback, or here
   */
  @test
  parametersReadOnlyAtTheStart() {
    assert.deepStrictEqual(getStartReads("Files"), [
      "aggregationFallback",
      "maxGroups",
      "models",
      "strict",
      "typeCheck"
    ]);
    assert.deepStrictEqual(getStartReads("Queue"), []);
    assert.deepStrictEqual(getStartReads("Binaries"), ["bucket", "contentStorage", "models", "url"]);
  }

  @test
  async storeFollowsItsFolder() {
    const User = useModel<any>("Webda/User");
    const moved = path.join(this.dir, "moved", "store");
    await User.create({ uuid: "first" });
    assert.ok(fs.existsSync(path.join(this.dir, "store", "first.json")));

    assert.deepStrictEqual(await changeParameters({ Files: { folder: moved, beautify: 2 } }), []);
    await User.create({ uuid: "second" });
    assert.ok(fs.readFileSync(path.join(moved, "second.json"), "utf-8").includes("\n  "));
    assert.ok(!fs.existsSync(path.join(this.dir, "store", "second.json")));
    await assert.rejects(() => User.ref("first").get(), /Not found/);

    assert.deepStrictEqual(await changeParameters({}), []);
    assert.strictEqual((await User.ref("first").get()).uuid, "first");
  }

  @test
  async queueFollowsItsFolder() {
    const queue: any = useCore().getServices()["Queue"];
    const moved = path.join(this.dir, "moved", "queue");
    await queue.sendMessage({ id: 1 });

    assert.deepStrictEqual(await changeParameters({ Queue: { folder: moved, timeout: 0 } }), []);
    assert.strictEqual(await queue.size(), 0);
    await queue.sendMessage({ id: 2 });
    assert.strictEqual(fs.readdirSync(moved).length, 1);

    assert.deepStrictEqual(await changeParameters({}), []);
    assert.strictEqual(await queue.size(), 1);
  }

  @test
  async binaryFollowsItsFolder() {
    const binary: any = useCore().getServices()["Binaries"];
    const moved = path.join(this.dir, "moved", "binaries");

    assert.deepStrictEqual(await changeParameters({ Binaries: { folder: moved } }), []);
    assert.ok(fs.existsSync(moved));
    assert.strictEqual(binary._getPath("0a5b"), `${moved}/0a5b`);
  }
}
