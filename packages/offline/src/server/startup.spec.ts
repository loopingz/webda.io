import { Restrict, WebdaError } from "@webda/core";
import type { TestApplication } from "@webda/core/lib/test/objects.js";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Note, SyncTest } from "../../test/fixture.js";

/** A model whose reads are not served */
@Restrict("get", "query")
class PrivateNote extends Note {}

/** An application that lists a model that cannot be synced */
@suite
class SyncStartupTest extends SyncTest {
  models: string[] = [];

  /** @returns the configuration of the test */
  getTestConfiguration(): any {
    return {
      version: 4,
      parameters: { ignoreBeans: true },
      services: { sync: { type: "Webda/SyncService", models: this.models } }
    };
  }

  /** @param app - the test application */
  async tweakApp(app: TestApplication): Promise<void> {
    await super.tweakApp(app);
    app.addModel("Test/PrivateNote", PrivateNote, {
      ...(Note as any).Metadata,
      Identifier: "Test/PrivateNote",
      Plural: "PrivateNotes",
      Schemas: {}
    });
    (PrivateNote as any).registerSerializer(true, "Test/PrivateNote");
  }

  /** Each start is the one of the test */
  async beforeAll(): Promise<void> {}

  /** Nothing to prepare */
  async beforeEach(): Promise<void> {}

  /** Nothing to clean: no application is started */
  async afterEach(): Promise<void> {}

  @test
  async stopsTheStart() {
    for (const [model, message] of <[string, RegExp][]>[
      ["Test/PrivateNote", /Test\/PrivateNote cannot be synced, its @Restrict covers get and query/],
      ["Test/Unknown", /SyncService: .*Test\/Unknown/]
    ]) {
      this.models = [model];
      const core = await this.buildWebda();
      try {
        await assert.rejects(
          () => core.init(),
          (err: Error) => err instanceof WebdaError.FatalInitError && message.test(err.message)
        );
      } finally {
        await core.stop();
      }
    }
  }
}
