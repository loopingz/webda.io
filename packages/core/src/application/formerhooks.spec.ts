import { suite, test } from "@webda/test";
import * as assert from "assert";
import { FORMER_MODEL_HOOKS as BUILD_HOOKS } from "@webda/content-mapper";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { FORMER_MODEL_HOOKS, warnFormerModelHooks } from "./formerhooks.js";

/**
 * Messages logged for the hooks of models
 * @param models - the model classes
 * @returns the messages
 */
function warnings(...models: any[]): string[] {
  const logger = new MemoryLogger(useWorkerOutput());
  try {
    warnFormerModelHooks(models);
    return logger.getLogs().map(({ log }) => `${log!.level} ${log!.args.join(" ")}`);
  } finally {
    logger.close();
  }
}

@suite
class FormerModelHooksTest {
  @test
  sameListAsTheBuild() {
    assert.deepStrictEqual(FORMER_MODEL_HOOKS, BUILD_HOOKS);
  }

  @test
  declaredHooks() {
    class Base {
      attributePermission() {}
    }
    class Note extends Base {
      static Metadata = { Identifier: "MyApp/Note" };
      validate() {}
      static _onSave() {}
    }
    class Child extends Note {
      static Metadata = { Identifier: "MyApp/Child" };
      _onDelete = "an attribute";
    }
    const messages = warnings(Note, Child, undefined);
    // Each one once, under the class that declares it
    assert.strictEqual(messages.length, 2, messages.join("\n"));
    assert.match(messages[0], /^WARN MyApp\/Note\.validate\(\) .*never called\. Use the schema, canAct\(\)/);
    assert.match(messages[1], /^WARN Base\.attributePermission\(\) .*getProtectedAttributes\(context\).*toDTO\(\)/);
  }

  @test
  notReported() {
    class Checked {
      static Metadata = { Identifier: "MyApp/Checked", Actions: { validate: {}, saved: { handler: "_onSaved" } } };
      validate() {}
      _onSaved() {}
      get _onGet() {
        return "computed";
      }
    }
    class Framework {
      static Metadata = { Identifier: "Webda/Framework" };
      validate() {}
    }
    assert.deepStrictEqual(warnings(Checked, Framework), []);
  }
}
