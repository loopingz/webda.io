import { suite, test } from "@webda/test";
import * as assert from "assert";
import { Operation } from "../core/operations.js";
import { FatalInitError } from "../errors/errors.js";
import { ActionAccessResolver, declaredActionAccess, recordAction } from "./actionaccess.js";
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
    assert.deepStrictEqual(declaredActionAccess(Child, "missing", false), undefined);
    assert.deepStrictEqual(declaredActionAccess(class {}, "run", false), undefined);
    assert.deepStrictEqual(declaredActionAccess(undefined, "run", false), undefined);
    // Applied by hand, without metadata
    recordAction({ kind: "method", name: "run", static: false } as any);
  }

  /**
   * Resolve the options of a method `run`
   * @param declared - the options of its decorator, undefined for no decorator
   * @param action - its metadata
   * @param recorded - whether the module states that it has the options
   * @returns the options and the message about the module
   */
  resolve(declared: any, action: any, recorded: boolean = false): [any, string | undefined] {
    class Note {
      run() {}
    }
    const metadata = {};
    if (declared) recordAction({ kind: "method", name: "run", static: false, metadata } as any, declared);
    Object.defineProperty(Note, Symbol.metadata, { value: metadata });
    const access = new ActionAccessResolver("Note", Note, recorded);
    return [access.resolve("run", action), access.report()];
  }

  @test
  theDecoratorAppliesWhenTheModuleDiffers() {
    const mcp = { readOnly: true };
    assert.deepStrictEqual(this.resolve({}, { global: false, hidden: true }), [{ hidden: true }, undefined]);
    assert.deepStrictEqual(this.resolve({ mcp }, { mcp: { ...mcp } }), [{ mcp }, undefined]);
    const older = { permission: "old", rest: { path: "x" } };
    for (const recorded of [true, false]) {
      const [options, message] = this.resolve({ permission: "new", rest: false }, older, recorded);
      assert.deepStrictEqual(options, { permission: "new", rest: false });
      assert.match(message!, /^Note: .* decorator apply to run \(permission, rest\)\. Rebuild the module$/);
    }
  }

  @test
  anActionNothingTellsAboutIsClosed() {
    const [options, message] = this.resolve(undefined, { permission: "role = 'a'", rest: { path: "x" } });
    assert.deepStrictEqual(options, { hidden: true, permission: "FALSE", rest: { path: "x" } });
    assert.match(message!, /^Note: .*only the system can call run\. Rebuild the module$/);
    // The module states that it has the options: the decorator of another copy of the core is not needed
    assert.deepStrictEqual(this.resolve(undefined, { permission: "role = 'a'" }, true), [
      { permission: "role = 'a'" },
      undefined
    ]);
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
          () => this.resolve({ [option]: value }, {}),
          (err: Error) => err instanceof FatalInitError && err.message.includes(`Note.run: ${option} of its decorator`),
          `${option}: ${JSON.stringify(value)}`
        );
      }
    }
    const access = { hidden: false, maxMfaAge: 60, featureFlag: true, graphql: { query: "run" } };
    assert.deepStrictEqual(this.resolve(access, {})[0], access);
  }
}
