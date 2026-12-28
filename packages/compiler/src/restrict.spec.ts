import { suite, test } from "@webda/test";
import * as assert from "assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRestrictedBehaviors } from "./module.js";

/**
 * `@Restrict` naming the action of a behavior a dependency declares
 */
@suite
class RestrictTest {
  @test
  checksTheBehaviorsOfDependencies() {
    const appPath = mkdtempSync(join(tmpdir(), "webda-restrict-"));
    try {
      const dependency = join(appPath, "node_modules", "lib");
      mkdirSync(dependency, { recursive: true });
      writeFileSync(join(appPath, "package.json"), JSON.stringify({ name: "app", dependencies: { lib: "*" } }));
      writeFileSync(join(dependency, "package.json"), JSON.stringify({ name: "lib" }));
      writeFileSync(
        join(dependency, "webda.module.json"),
        JSON.stringify({
          $schema: "https://webda.io/schemas/webda.module.v4.json",
          behaviors: { "Lib/Lock": { Actions: { open: {}, close: {} } } }
        })
      );
      const errorsOf = (Restrict: any, behaviors: any = {}) =>
        checkRestrictedBehaviors(appPath, {
          models: {
            "App/Door": {
              Restrict,
              Relations: {
                behaviors: [
                  { attribute: "lock", behavior: "Lib/Lock" },
                  { attribute: "gone", behavior: "Lib/Gone" }
                ]
              }
            },
            "App/City": {},
            // Without relation nothing here declares it: reported by the content mapper
            "App/Gate": { Restrict: ["lock.brake"] }
          },
          behaviors
        });
      assert.deepStrictEqual(errorsOf(undefined), []);
      assert.deepStrictEqual(errorsOf(true), []);
      assert.deepStrictEqual(errorsOf(["create", "lock.open"]), []);
      assert.deepStrictEqual(errorsOf(["lock.brake", "gone.open"]), [
        '@Restrict of App/Door: unknown operation "lock.brake", the actions of lock are open, close',
        '@Restrict of App/Door: unknown operation "gone.open", the actions of gone are unknown (no module has Lib/Gone)'
      ]);
      // Declared by the project itself: already checked by the content mapper
      assert.deepStrictEqual(errorsOf(["lock.brake"], { "Lib/Lock": { Actions: {} } }), []);
      assert.deepStrictEqual(checkRestrictedBehaviors(appPath, {}), []);
      // Two dependencies declaring one behavior: the application would not start
      const other = join(appPath, "node_modules", "other");
      mkdirSync(other, { recursive: true });
      writeFileSync(
        join(appPath, "package.json"),
        JSON.stringify({ name: "app", dependencies: { lib: "*", other: "*" } })
      );
      writeFileSync(join(other, "package.json"), JSON.stringify({ name: "other" }));
      writeFileSync(
        join(other, "webda.module.json"),
        JSON.stringify({
          $schema: "https://webda.io/schemas/webda.module.v4.json",
          behaviors: { "Lib/Lock": { Actions: {} } }
        })
      );
      assert.match(
        errorsOf(["lock.brake"])[0],
        /^The behavior 'Lib\/Lock' is declared by the packages 'lib' and 'other'/
      );
    } finally {
      rmSync(appPath, { recursive: true, force: true });
    }
  }
}
