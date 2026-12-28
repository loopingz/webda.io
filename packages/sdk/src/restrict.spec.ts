import { suite, test } from "@webda/test";
import * as assert from "assert";
import { useApplication } from "@webda/core";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { SampleAppTest } from "../test/sample-app.js";

/** A model of the framework listed by name, in an application with its own namespace */
@suite
class SdkListedModelTest extends SampleAppTest {
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.getCurrentConfiguration().services.DomainService.models = ["*", "AuditEntry"];
  }

  @test
  async describesTheListedModelOfTheFramework() {
    const manifest = this.generator.manifest();
    assert.strictEqual(manifest.operations["AuditEntry.Get"]?.model, "Webda/AuditEntry");
    assert.ok(manifest.operations["AuditEntry.Get"].rest);
    assert.ok(manifest.models["Webda/AuditEntry"]);
    assert.strictEqual(manifest.models["Webda/User"], undefined);
  }
}

/** `@Restrict` in the manifest the SDK is generated from */
@suite
class SdkRestrictTest extends SampleAppTest {
  /**
   * Restrict models of the sample application, as their module metadata does
   * @param app - the test application
   */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    for (const [id, Restrict] of [
      ["WebdaDemo/Company", true],
      ["WebdaDemo/Teacher", ["create", "query"]]
    ] as const) {
      const model: any = app.getModels()[id];
      model.Metadata = Object.freeze({ ...model.Metadata, Restrict });
    }
  }

  @test
  async leavesOutTheRestrictedModels() {
    const manifest = this.generator.manifest();
    assert.ok(useApplication().getModels()["WebdaDemo/Company"]);
    assert.strictEqual(manifest.models["WebdaDemo/Company"], undefined);
    assert.ok(manifest.models["WebdaDemo/Teacher"]);
    const ids = Object.keys(manifest.operations);
    assert.ok(!ids.some(id => /^Compan(y|ies)\./.test(id)));
    assert.deepStrictEqual(ids.filter(id => /^Teachers?\./.test(id)).sort(), [
      "Teacher.Delete",
      "Teacher.Get",
      "Teacher.Patch",
      "Teacher.Update"
    ]);
    // A relation of an exposed model to a missing one still generates
    const files = await this.generator.files();
    assert.ok(Object.keys(files).length);
    assert.ok(!Object.values(files).some(content => /\bclass Company\b/.test(content)));
  }
}
