import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Operation } from "../core/operations.js";
import { FatalInitError } from "../errors/errors.js";
import { declaredActionAccess, recordAction, resolveActionAccess, unrecordedAccess } from "./actionaccess.js";
import { Action } from "./decorator.js";

@suite
class ActionAccessTest {
  @test
  aSubclassOverridesTheOptionsOfItsParent() {
    class Parent {
      @Operation({ hidden: true })
      run() {}
      @Action({ permission: "role = 'a'", rest: { path: "x" } })
      kept() {}
      @Action({ hidden: true })
      static run() {}
    }
    class Child extends Parent {
      @Action
      run() {}
    }
    assert.deepStrictEqual(declaredActionAccess(Parent, "run", false), { hidden: true });
    assert.deepStrictEqual(declaredActionAccess(Child, "run", false), {});
    assert.deepStrictEqual(declaredActionAccess(Child, "run", true), { hidden: true });
    assert.deepStrictEqual(declaredActionAccess(Child, "kept", false), { permission: "role = 'a'" });
    assert.deepStrictEqual(declaredActionAccess(Child, "missing", false), {});
    assert.deepStrictEqual(declaredActionAccess(class {}, "run", false), {});
    // Applied by hand, without metadata
    recordAction({ kind: "method", name: "run", static: false } as any);
  }

  @test
  theDecoratorAppliesWhenTheModuleDiffers() {
    const warnings: string[] = [];
    const resolve = (declared: any, action: any) =>
      resolveActionAccess("Note.run", declared, action, message => warnings.push(message));
    assert.deepStrictEqual(resolve({}, { global: true, hidden: true }), { hidden: true });
    assert.deepStrictEqual(resolve({ mcp: { readOnly: true } }, { mcp: { readOnly: true } }), {
      mcp: { readOnly: true }
    });
    assert.deepStrictEqual(warnings, []);
    assert.deepStrictEqual(resolve({ permission: "new", rest: false }, { permission: "old", rest: { path: "x" } }), {
      permission: "new",
      rest: false
    });
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /^Action Note\.run: .* permission, rest as in the decorator/);
    assert.deepStrictEqual(unrecordedAccess({ hidden: true }, {}), ["hidden"]);
  }

  @test
  aValueThatCannotBeAppliedIsRefused() {
    for (const [option, values] of Object.entries({
      hidden: ["true", 1, null],
      permission: ["", " ", {}, null, false],
      maxMfaAge: [true, {}],
      featureFlag: [false, "", 1],
      rest: [true, null],
      graphql: [true, null, "no"],
      grpc: [0],
      mcp: ["x"]
    })) {
      for (const value of values) {
        assert.throws(
          () => resolveActionAccess("Note.run", { [option]: value }, {}, assert.fail),
          (err: Error) => err instanceof FatalInitError && err.message.includes(`Note.run: ${option} of its decorator`),
          `${option}: ${JSON.stringify(value)}`
        );
      }
    }
    const access = { hidden: false, maxMfaAge: 60, featureFlag: true, graphql: { query: "run" } };
    assert.deepStrictEqual(
      resolveActionAccess("Note.run", access, {}, () => {}),
      access
    );
  }
}
