import { suite, test } from "@webda/test";
import * as assert from "node:assert";
import { installConfigurationFactories, useApplication, useRouter } from "@webda/core";
import { WebdaApplicationTest } from "@webda/core/lib/test/application.js";
import { VersionService, VersionServiceParameters } from "./version.service.js";

@suite
class VersionTest extends WebdaApplicationTest {
  getTestConfiguration(): any {
    return {
      parameters: {},
      services: {
        VersionService: { type: "Webda/VersionService" },
        Forced: { type: "Webda/VersionService", version: "9.9.9-test", url: "/forced" }
      }
    };
  }

  async tweakApp(app: any): Promise<void> {
    await super.tweakApp(app);
    installConfigurationFactories(VersionService, VersionServiceParameters);
    app.addModda("Webda/VersionService", VersionService);
  }

  async beforeAll(): Promise<void> {
    await super.beforeAll();
    useRouter().remapRoutes();
  }

  @test
  async servesTheVersion() {
    const { version } = useApplication().getPackageDescription();
    assert.match(version, /^\d+\.\d+\.\d+/);
    const context: any = await this.newContext();
    assert.strictEqual(await this.http({ url: "/version", context }), version);
    assert.strictEqual(context.getResponseHeaders()["Content-Type"], "text/plain");
    assert.strictEqual(await this.http({ url: "/forced", context }), "9.9.9-test");
  }
}

export { VersionTest };
