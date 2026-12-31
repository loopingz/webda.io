import { describe, it } from "vitest";
import * as assert from "assert";
import { GraphQLError } from "graphql";
import { runWithInstanceStorage, WebdaError } from "@webda/core";
import { QueryCostError } from "@webda/ql";
import {
  asGraphQL,
  createFromInput,
  isInputAttribute,
  loadForAction,
  operationError,
  updateFromInput
} from "./mutations.js";

/**
 * Minimal model double: a `password` behavior attribute, a `@serverOnly` and two `@readOnly` attributes, an
 * in-memory store
 */
class FakeModel {
  static Metadata = {
    PrimaryKey: ["uuid"],
    Relations: { behaviors: [{ attribute: "password", behavior: "Webda/Password" }] },
    Schemas: {
      Stored: {
        type: "object",
        properties: {
          _roles: { type: "array", readOnly: true },
          _groups: { type: "array", readOnly: true },
          profile: { properties: { verified: { readOnly: true }, __risk: { serverOnly: true } } }
        }
      },
      ServerOnly: { properties: { __secret: { serverOnly: true } } }
    }
  };
  static stored = new Map<string, FakeModel>();
  static allow = true;
  [key: string]: any;

  /**
   * @param uuid - primary key
   * @returns a reference
   */
  static ref(uuid: string) {
    return { get: async () => FakeModel.stored.get(uuid) };
  }

  /**
   * @param data - data to merge
   * @returns this
   */
  load(data: any) {
    Object.assign(this, data);
    return this;
  }

  /**
   * @returns the permission answer
   */
  async canAct(_context: any, action: string) {
    if ((FakeModel.allow as any) === "get-only") {
      return action === "get";
    }
    return FakeModel.allow;
  }

  /**
   * @returns a repository whose create refuses existing keys, like the real ones
   */
  getRepository() {
    return {
      create: async (object: FakeModel) => {
        if (FakeModel.stored.has(object.uuid)) {
          throw new Error(`Already exists: ${object.uuid}`);
        }
        FakeModel.stored.set(object.uuid, object);
        return object;
      }
    };
  }

  /**
   * @returns this
   */
  async save() {
    FakeModel.stored.set(this.uuid, this);
    return this;
  }
}

describe("GraphQL mutations", () => {
  it("create strips behavior and server-only attributes", async () => {
    FakeModel.allow = true;
    const created: any = await createFromInput(
      FakeModel as any,
      { uuid: "c1", name: "N", password: { __hash: "x" }, __secret: 1, nested: { __hash: "y", ok: 1 } },
      {} as any
    );
    assert.strictEqual(created.name, "N");
    assert.strictEqual(created.password, undefined);
    assert.strictEqual(created.__secret, undefined);
    // The name of a key means nothing: `nested.__hash` is not marked
    assert.deepStrictEqual(created.nested, { __hash: "y", ok: 1 });
  });

  it("create refuses an object without its required parent", async () => {
    FakeModel.allow = true;
    class Child extends FakeModel {
      static Metadata: any = {
        ...FakeModel.Metadata,
        Relations: { behaviors: [], parent: { attribute: "folder", model: "Test/Folder" } },
        Schemas: { Stored: { type: "object", properties: { folder: { type: "string" } }, required: ["folder"] } }
      };
    }
    await assert.rejects(
      () => createFromInput(Child as any, { uuid: "orphan", name: "N" }, {} as any),
      (err: any) => operationError(err).extensions.code === "BAD_USER_INPUT" && /"folder" is required/.test(err.message)
    );
    assert.strictEqual(FakeModel.stored.has("orphan"), false);
  });

  it("update keeps the stored behavior state", async () => {
    FakeModel.allow = true;
    const stored = new FakeModel().load({ uuid: "u1", name: "Old", password: { __hash: "orig", changedAt: 1 } });
    FakeModel.stored.set("u1", stored);
    const updated: any = await updateFromInput(
      FakeModel as any,
      "u1",
      { name: "New", password: { __hash: "evil", changedAt: 2 }, __secret: 2 },
      {} as any
    );
    assert.strictEqual(updated.name, "New");
    assert.deepStrictEqual(updated.password, { __hash: "orig", changedAt: 1 });
    assert.strictEqual(updated.__secret, undefined);
  });

  it("refuses without permission", async () => {
    FakeModel.allow = false;
    await assert.rejects(() => createFromInput(FakeModel as any, { uuid: "c2" }, {} as any), /Permission denied/);
    FakeModel.stored.set("u2", new FakeModel().load({ uuid: "u2" }));
    // Not readable: answers like a missing object
    await assert.rejects(() => updateFromInput(FakeModel as any, "u2", {}, {} as any), /Object not found/);
    FakeModel.allow = true;
  });

  it("input types omit behavior attributes", () => {
    const graph: any = { behaviors: [{ attribute: "password", behavior: "Webda/Password" }] };
    assert.strictEqual(isInputAttribute("name", graph), true);
    assert.strictEqual(isInputAttribute("password", graph), false);
    // `@readOnly` and `@serverOnly` attributes are not in the input schema; a name alone means nothing
    assert.strictEqual(isInputAttribute("__hash", graph), true);
    assert.strictEqual(isInputAttribute("name", undefined), true);
  });

  it("create over an existing key is a conflict, the stored object is unchanged", async () => {
    FakeModel.allow = true;
    const original = new FakeModel().load({ uuid: "dup", name: "Original" });
    FakeModel.stored.set("dup", original);
    await assert.rejects(
      () => createFromInput(FakeModel as any, { uuid: "dup", name: "pwned" }, {} as any),
      (err: any) => err.extensions?.code === "CONFLICT"
    );
    assert.strictEqual(FakeModel.stored.get("dup"), original);
    assert.strictEqual(original.name, "Original");
  });

  it("update cannot swap the primary key", async () => {
    FakeModel.allow = true;
    const victim = new FakeModel().load({ uuid: "victim", name: "V" });
    const mine = new FakeModel().load({ uuid: "mine", name: "M" });
    FakeModel.stored.set("victim", victim);
    FakeModel.stored.set("mine", mine);
    await assert.rejects(
      () => updateFromInput(FakeModel as any, "mine", { uuid: "victim", name: "pwned" }, {} as any),
      (err: any) => err.extensions?.code === "BAD_USER_INPUT"
    );
    assert.strictEqual(FakeModel.stored.get("victim").name, "V");
    assert.strictEqual(FakeModel.stored.get("mine").name, "M");
    const ok: any = await updateFromInput(FakeModel as any, "mine", { uuid: "mine", name: "M2" }, {} as any);
    assert.strictEqual(ok.uuid, "mine");
    assert.strictEqual(ok.name, "M2");
  });

  it("read-only attributes are never taken from the input", async () => {
    FakeModel.allow = true;
    const created: any = await createFromInput(
      FakeModel as any,
      { uuid: "r1", _roles: ["admin"], _groups: ["admins"], _user: "other" },
      {} as any
    );
    assert.strictEqual(created._roles, undefined);
    assert.strictEqual(created._groups, undefined);
    // Not marked by this model: its name alone does not protect it
    assert.strictEqual(created._user, "other");
    const updated: any = await updateFromInput(FakeModel as any, "r1", { _roles: ["admin"] }, {} as any);
    assert.strictEqual(updated._roles, undefined);
    assert.strictEqual(isInputAttribute("_roles", undefined), true);
  });

  it("an update keeps what a client cannot write below an attribute", async () => {
    FakeModel.allow = true;
    FakeModel.stored.set(
      "nested",
      Object.assign(new FakeModel(), { uuid: "nested", profile: { name: "stored", verified: true, __risk: 3 } })
    );
    const updated: any = await updateFromInput(
      FakeModel as any,
      "nested",
      { profile: { name: "client", verified: false } },
      {} as any
    );
    assert.deepStrictEqual(updated.profile, { name: "client", verified: true, __risk: 3 });
  });

  it("the caller context reaches getProtectedAttributes; a missing input is an empty one", async () => {
    FakeModel.allow = true;
    /**
     * `roles` is protected unless the caller is an admin
     */
    class Guarded extends FakeModel {
      static getProtectedAttributes(context?: any): string[] {
        return context?.admin ? [] : ["roles"];
      }
    }
    const created: any = await createFromInput(Guarded as any, { uuid: "g1", roles: ["admin"], name: "n" }, {} as any);
    assert.strictEqual(created.roles, undefined);
    assert.strictEqual(created.name, "n");
    assert.strictEqual((await updateFromInput(Guarded as any, "g1", { roles: ["admin"] }, {} as any)).roles, undefined);
    assert.deepStrictEqual(
      (await updateFromInput(Guarded as any, "g1", { roles: ["admin"] }, { admin: true } as any)).roles,
      ["admin"]
    );
    const admin: any = await createFromInput(Guarded as any, { uuid: "g2", roles: ["user"] }, { admin: true } as any);
    assert.deepStrictEqual(admin.roles, ["user"]);
    // No input: nothing to load
    assert.strictEqual((await updateFromInput(Guarded as any, "g2", undefined, {} as any)).name, undefined);
    const empty: any = await createFromInput(Guarded as any, undefined, {} as any);
    assert.strictEqual(empty.uuid, undefined);
    FakeModel.stored.delete(undefined);
  });

  it("a refused update or delete answers like a missing object unless the object is readable", async () => {
    FakeModel.stored.set("hidden", new FakeModel().load({ uuid: "hidden", name: "H" }));
    const error = async (fn: () => Promise<any>) => {
      try {
        await fn();
      } catch (err) {
        return { message: err.message, code: err.extensions?.code };
      }
      return undefined;
    };
    FakeModel.allow = false;
    const refused = await error(() => updateFromInput(FakeModel as any, "hidden", { name: "x" }, {} as any));
    const missing = await error(() => updateFromInput(FakeModel as any, "nope", { name: "x" }, {} as any));
    assert.deepStrictEqual(refused, { message: "Object not found", code: "NOT_FOUND" });
    assert.deepStrictEqual(refused, missing);
    assert.deepStrictEqual(await error(() => loadForAction(FakeModel, "hidden", {}, "delete")), refused);
    // Readable but refused: permission denied
    FakeModel.allow = "get-only" as any;
    assert.deepStrictEqual(await error(() => updateFromInput(FakeModel as any, "hidden", { name: "x" }, {} as any)), {
      message: "Permission denied",
      code: "PERMISSION_DENIED"
    });
    FakeModel.allow = true;
    assert.strictEqual(FakeModel.stored.get("hidden").name, "H");
  });

  it("create and move check the parent: an unreadable parent answers like a missing one", async () => {
    /**
     * Parent readable only by alice
     */
    class FakeParent {
      static stored = new Map<string, any>();
      static ref(uuid: string) {
        return { get: async () => FakeParent.stored.get(uuid) };
      }
    }
    const parent = (uuid: string, owner: string) => ({
      uuid,
      canAct: async (ctx: any) => ctx.getCurrentUserId() === owner
    });
    FakeParent.stored.set("p-alice", parent("p-alice", "alice"));
    FakeParent.stored.set("p-bob", parent("p-bob", "bob"));
    /**
     * Child linked to FakeParent through `parent`
     */
    class FakeChild extends FakeModel {
      static Metadata: any = {
        PrimaryKey: ["uuid"],
        Relations: { parent: { attribute: "parent", model: "Fake/Parent" } }
      };
    }
    const application: any = { getModel: (name: string) => (name === "Fake/Parent" ? FakeParent : undefined) };
    const bob: any = { getCurrentUserId: () => "bob" };
    const error = async (fn: () => Promise<any>) => {
      try {
        await fn();
      } catch (err) {
        return { message: err.message, code: err.extensions?.code };
      }
      return undefined;
    };
    await runWithInstanceStorage({ application }, async () => {
      FakeModel.allow = true;
      const refused = await error(() => createFromInput(FakeChild, { uuid: "k1", parent: "p-alice" }, bob));
      const missing = await error(() => createFromInput(FakeChild, { uuid: "k2", parent: "p-none" }, bob));
      assert.deepStrictEqual(refused, { message: "Object not found", code: "NOT_FOUND" });
      assert.deepStrictEqual(refused, missing);
      assert.ok(!FakeModel.stored.has("k1") && !FakeModel.stored.has("k2"), "nothing created");
      // Under a readable parent it works, then moving it under the unreadable one is refused like a missing parent
      await createFromInput(FakeChild, { uuid: "k3", parent: "p-bob" }, bob);
      assert.strictEqual(FakeModel.stored.get("k3").parent, "p-bob");
      const move = await error(() => updateFromInput(FakeChild, "k3", { parent: "p-alice" }, bob));
      assert.deepStrictEqual(move, refused);
      assert.strictEqual(FakeModel.stored.get("k3").parent, "p-bob");
    });
  });

  it("create and update check the links: an unreadable target answers like a missing one", async () => {
    const targets = new Map<string, any>(
      ["alice", "bob"].map(owner => [
        `t-${owner}`,
        { uuid: `t-${owner}`, canAct: async (ctx: any) => ctx.getCurrentUserId() === owner }
      ])
    );
    /**
     * Target readable by its owner
     */
    class FakeTarget {
      static Metadata = { PrimaryKey: ["uuid"] };

      static ref(uuid: string) {
        return { get: async () => targets.get(uuid) };
      }
    }
    /**
     * Model linked to FakeTarget through `target`
     */
    class FakeLinked extends FakeModel {
      static Metadata: any = {
        PrimaryKey: ["uuid"],
        Relations: { links: [{ attribute: "target", model: "Fake/Target", type: "LINK" }] }
      };
    }
    const application: any = { getModel: (name: string) => (name === "Fake/Target" ? FakeTarget : undefined) };
    const bob: any = { getCurrentUserId: () => "bob" };
    const refused = { message: 'Unknown target in "target"', extensions: { code: "BAD_USER_INPUT" } };
    await runWithInstanceStorage({ application }, async () => {
      FakeModel.allow = true;
      for (const target of ["t-alice", "t-none"]) {
        await assert.rejects(() => createFromInput(FakeLinked, { uuid: "l1", target }, bob), refused);
      }
      assert.ok(!FakeModel.stored.has("l1"), "nothing created");
      await createFromInput(FakeLinked, { uuid: "l2", target: "t-bob" }, bob);
      await assert.rejects(() => updateFromInput(FakeLinked, "l2", { target: "t-alice" }, bob), refused);
      assert.strictEqual(FakeModel.stored.get("l2").target, "t-bob");
    });
  });

  it("propagates unexpected errors and maps 4xx CodeErrors and broken metadata", async () => {
    await assert.rejects(
      () =>
        asGraphQL(async () => {
          throw new Error("boom");
        }),
      /boom/
    );
    const gqlErr = new GraphQLError("already graphql");
    assert.strictEqual(operationError(gqlErr), gqlErr);
    // An error of a query that is no WebdaError, a 400 over REST
    const costErr = operationError(new QueryCostError(50));
    assert.strictEqual(costErr.extensions.code, "BAD_USER_INPUT");
    assert.match(costErr.message, /more than 50 steps/);
    const unverified = operationError(new WebdaError.SessionUnverified());
    assert.strictEqual(unverified.extensions.code, "SESSION_UNVERIFIED");
    assert.strictEqual(unverified.message, "Session cannot be verified");
    const conflictErr = operationError(new WebdaError.Conflict("already exists"));
    assert.strictEqual(conflictErr.extensions?.code, "OPERATION_REFUSED");

    class FailingRepoModel extends FakeModel {
      getRepository() {
        return {
          create: async () => {
            throw new Error("storage failure");
          }
        };
      }
    }
    await assert.rejects(() => createFromInput(FailingRepoModel as any, { uuid: "f1" }, {} as any), /storage failure/);

    let throwMeta = false;
    class BrokenMetaModel extends FakeModel {
      static getProtectedAttributes(): string[] {
        throwMeta = true;
        return [];
      }
      static get Metadata(): any {
        if (throwMeta) {
          throwMeta = false;
          throw new Error("broken metadata");
        }
        return FakeModel.Metadata;
      }
    }
    FakeModel.stored.set("bm1", new BrokenMetaModel().load({ uuid: "bm1", name: "Old" }));
    const updated = await updateFromInput(BrokenMetaModel as any, "bm1", { uuid: "bm1", name: "New" }, {} as any);
    assert.strictEqual(updated.name, "New");

    // Metadata without primary key: the key is `uuid`
    class KeylessModel extends FakeModel {
      static Metadata: any = {};
    }
    FakeModel.stored.set("kl1", new KeylessModel().load({ uuid: "kl1", name: "Old" }));
    await assert.rejects(
      () => updateFromInput(KeylessModel as any, "kl1", { uuid: "other", name: "New" }, {} as any),
      /Primary key mismatch/
    );
    assert.strictEqual(FakeModel.stored.get("kl1").name, "Old");
  });
});
