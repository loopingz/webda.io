/**
 * Tests for CoreModelAdapter.
 *
 * CoreModel API findings (Step 1):
 *  - @webda/core's `CoreModel` is a thin wrapper: `class CoreModel extends UuidModel {}`,
 *    where `UuidModel` lives in `@webda/models`.
 *  - We test against `UuidModel` directly (from the built `@webda/models` lib),
 *    since `@webda/core` is not yet rebuilt on this branch. The adapter works
 *    identically for any UuidModel subclass.
 *  - Constructor: `new SubClass(data?)` — data is optional. UuidModel generates
 *    a random uuid when none is provided.
 *  - Serialization: `model.toJSON()` returns `this` (self-reference). No
 *    `toStoredJSON()` exists. We use `JSON.parse(JSON.stringify(model))`.
 *  - Rehydration: `model.load(plainData)` calls `constructor.deserialize(data, this)`
 *    which does Object.assign + optional per-field deserializers. Returns `this`.
 *  - Static: `Model.deserialize(data, instance?)` for more control.
 */
import { expect } from "vitest";
import { suite, test } from "@webda/test";
import { defineCritical, UuidModel } from "@webda/models";

import { CoreModelAdapter } from "./coremodel.js";

class TestTask extends UuidModel {
  title!: string;
  description!: string;
  done!: boolean;
}

/**
 * Build a TestTask with controlled field values.
 * We pass uuid explicitly so the same uuid is shared across "version" instances
 * (diff/patch doesn't care, but it keeps the plain-JSON snapshots cleaner).
 */
function buildTask(init: Partial<TestTask>): TestTask {
  const t = new TestTask(init);
  // Use load() to apply any remaining fields (done, description, etc.)
  // that aren't set by UuidModel's constructor.
  t.load({ title: "", description: "", done: false, ...init } as any);
  return t;
}

@suite("CoreModelAdapter")
class CoreModelAdapterTest {
  @test({ name: "round-trips diff + patch on a UuidModel subclass" })
  roundTripsDiffPatchOnAUuidModelSubclass() {
    const uuid = "00000000-0000-0000-0000-000000000001";
    const a = buildTask({ uuid, title: "t1", description: "hello", done: false });
    const b = buildTask({ uuid, title: "t1", description: "hello world", done: true });

    const d = CoreModelAdapter.diff(a, b);
    const patched = CoreModelAdapter.patch(a, d);

    expect(patched).toBeInstanceOf(TestTask);
    expect(patched.title).toBe("t1");
    expect(patched.description).toBe("hello world");
    expect(patched.done).toBe(true);
  }

  @test({ name: "returns no-op delta when models are equal" })
  returnsNoOpDeltaWhenModelsAreEqual() {
    const uuid = "00000000-0000-0000-0000-000000000002";
    const a = buildTask({ uuid, title: "same", description: "same", done: false });
    const b = buildTask({ uuid, title: "same", description: "same", done: false });

    const d = CoreModelAdapter.diff(a, b);
    expect(d.ops).toBeUndefined();
  }

  @test({ name: "reverse produces inverse delta" })
  reverseProducesInverseDelta() {
    const uuid = "00000000-0000-0000-0000-000000000003";
    const a = buildTask({ uuid, title: "before", description: "x", done: false });
    const b = buildTask({ uuid, title: "after", description: "x", done: true });

    const d = CoreModelAdapter.diff(a, b);
    const reversed = CoreModelAdapter.reverse(d);
    const restored = CoreModelAdapter.patch(b, reversed);

    expect(restored).toBeInstanceOf(TestTask);
    expect(restored.title).toBe("before");
    expect(restored.done).toBe(false);
  }

  @test({ name: "3-way merges UuidModel instances without conflict" })
  threeWayMergesUuidModelInstancesWithoutConflict() {
    const uuid = "00000000-0000-0000-0000-000000000004";
    const base = buildTask({ uuid, title: "t", description: "base", done: false });
    const ours = buildTask({ uuid, title: "t ours", description: "base", done: false });
    const theirs = buildTask({ uuid, title: "t", description: "theirs", done: false });

    const r = CoreModelAdapter.merge3(base, ours, theirs);

    expect(r.clean).toBe(true);
    expect(r.merged).toBeInstanceOf(TestTask);
    expect(r.merged.title).toBe("t ours");
    expect(r.merged.description).toBe("theirs");
    expect(r.merged.done).toBe(false);
  }

  @test({ name: "a patched or merged model keeps its critical attributes, and a delta never holds them" })
  criticalAttributesAreKept() {
    /** Held by the model, as a behavior is */
    class Credential {
      declare __hash?: string;
      changedAt?: number;

      static {
        defineCritical(this, ["__hash"]);
      }

      toJSON(): any {
        return { ...this };
      }
    }
    /** Has a secret of its own */
    class Vault extends UuidModel {
      note?: string;
      declare __token?: string;
      credential?: Credential;

      static {
        defineCritical(this, ["__token"]);
      }

      __hydrateBehaviors(data?: any): void {
        const value = data?.credential ?? this.credential;
        this.credential = value instanceof Credential ? value : Object.assign(new Credential(), value);
      }
    }
    const vault = (note: string, token: string, hash: string) =>
      new Vault().load({
        uuid: "00000000-0000-0000-0000-000000000006",
        note,
        __token: token,
        credential: Object.assign(new Credential(), { __hash: hash, changedAt: 1 })
      } as any);
    const before = vault("a", "token1", "hash1");
    const after = vault("b", "token2", "hash2");

    const delta = CoreModelAdapter.diff(before, after);
    expect(JSON.stringify(delta)).not.toMatch(/token|hash/);
    const patched = CoreModelAdapter.patch(before, delta);
    expect([patched.note, patched.__token, patched.credential.__hash]).toEqual(["b", "token1", "hash1"]);
    expect(patched.credential).not.toBe(before.credential);
    expect(JSON.stringify(patched)).not.toMatch(/token|hash/);

    const { merged } = CoreModelAdapter.merge3(before, vault("a", "token3", "hash3"), after);
    expect([merged.note, merged.__token, merged.credential.__hash]).toEqual(["b", "token3", "hash3"]);
  }

  @test({ name: "3-way merge detects conflicts when both sides change the same field differently" })
  threeWayMergeDetectsConflictsWhenBothSidesChangeTheSameFieldDifferently() {
    const uuid = "00000000-0000-0000-0000-000000000005";
    const base = buildTask({ uuid, title: "original", description: "d", done: false });
    const ours = buildTask({ uuid, title: "ours title", description: "d", done: false });
    const theirs = buildTask({ uuid, title: "theirs title", description: "d", done: false });

    const r = CoreModelAdapter.merge3(base, ours, theirs);

    expect(r.clean).toBe(false);
    expect(r.conflicts.length).toBeGreaterThan(0);
  }
}
