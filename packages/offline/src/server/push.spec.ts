import {
  MarkdownBudget,
  registerSchema,
  runWithContext,
  ScanLimitError,
  setScanLimits,
  useApplication,
  useModelMetadata,
  useRepository
} from "@webda/core";
import { withoutMarkdownClock } from "@webda/core/lib/test/markdown.js";
import { withValidationClock } from "@webda/core/lib/test/validation.js";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { diff, VersioningBudget } from "@webda/versioning";
import { Member, Note, NOTE_SCHEMA, SyncTest, Tag, UserContext } from "../../test/fixture.js";
import { serializeKey } from "../protocol/index.js";
import { SyncChange } from "./syncchange.model.js";

@suite
class PushTest extends SyncTest {
  async push(mutations: any[], userId?: string) {
    return (await this.op("Sync.Push", { mutations }, userId)).results;
  }

  @test({ timeout: 60000 })
  async deltasAreCheckedAndTheirCostIsBoundedPerRequest() {
    const note = await Note.create({ title: "a", body: "a\n".repeat(15000) } as any);
    const mutation = (id: number, patch: any) => ({
      mutationId: `bounded${id}`,
      ref: { model: "Test/Note", key: note.uuid },
      baseRev: 1,
      op: "patch",
      patch: { __versioning: 1, ...patch }
    });
    const status = async (patches: any[]) =>
      (await this.push(patches.map((p, i) => mutation(i, p)))).map(r => r.status);
    // Not a delta: refused, and the others of the request are handled
    assert.deepStrictEqual(
      await status([{ ops: "x" }, { ops: { title: "x" } }, { ops: 5 }]),
      Array(3).fill("rejected")
    );
    // Hunks that fit nowhere: looking for their place costs one budget for the request, not one per mutation
    const lines = [...Array(500).fill(" a"), "-b", "+c"];
    const hunk = { oldStart: 1, oldLines: 501, newStart: 1, newLines: 501, lines };
    const spent: number[] = [];
    const run = this.sync["deltaBudget"].run;
    this.sync["deltaBudget"].run = function counted(budget: any, callback: any) {
      return run.call(this, budget, async () => {
        await callback();
        spent.push(budget.used);
      });
    } as any;
    try {
      const patches = Array(20).fill({ stringHunks: { "/body": { hunks: [hunk] } } });
      assert.deepStrictEqual(await status(patches), Array(20).fill("rejected"));
    } finally {
      delete (this.sync["deltaBudget"] as any).run;
    }
    assert.strictEqual(spent.length, 1);
    assert.ok(spent[0] > 0 && spent[0] <= 2_000_000, `${spent[0]} steps`);
    assert.strictEqual(((await Note.ref(note.uuid).get()) as any)._rev, 1);
    assert.deepStrictEqual(await status([{ ops: { title: ["a", "b"] } }]), ["ok"]);
  }

  @test
  async aRefusedDeltaIsInvalid() {
    const note = await Note.create({ title: "a", body: "a\nb\n" } as any);
    const hunk = (oldStart: number, lines: string[]) => {
      const count = (kind: string) => lines.filter(line => line[0] !== kind).length;
      return { oldStart, oldLines: count("+"), newStart: oldStart, newLines: count("-"), lines };
    };
    const body = (...hunks: any[]) => ({ stringHunks: { "/body": { hunks } } });
    const push = (...patches: any[]) =>
      this.push(
        patches.map((patch, i) => ({
          mutationId: `refused${i}`,
          ref: { model: "Test/Note", key: note.uuid },
          baseRev: 1,
          op: "patch",
          patch: { __versioning: 1, ...patch }
        }))
      );
    const log = vi.spyOn(this.sync as any, "log");
    const errors = () => log.mock.calls.filter(([level]) => level === "ERROR").length;
    try {
      const results = await push(
        { ops: "x" },
        { __versioning: 2 },
        // Past the end of the text
        body(hunk(5_000_000, ["+x"])),
        body(hunk(-1, ["+x"])),
        // Made for another text
        body(hunk(1, ["-z", "+x"])),
        { ops: { title: ["a", "b"] } }
      );
      assert.deepStrictEqual(
        results.map(r => r.error?.code ?? r.status),
        [...Array(5).fill("INVALID"), "ok"]
      );
      assert.match(results[2].error.message, /line hunks do not apply/);
      assert.strictEqual(errors(), 0);
      // Anything else is a fault of the server
      const measure = vi.spyOn(VersioningBudget.prototype, "measure").mockImplementationOnce(() => {
        throw new Error("broken");
      });
      const [failed] = await this.push([
        {
          mutationId: "failed",
          ref: { model: "Test/Note", key: note.uuid },
          baseRev: 2,
          op: "patch",
          patch: { __versioning: 1 }
        }
      ]);
      measure.mockRestore();
      assert.deepStrictEqual(failed.error, { code: "INTERNAL", message: "Internal error" });
      assert.strictEqual(errors(), 1);
    } finally {
      log.mockRestore();
    }
    const stored: any = await Note.ref(note.uuid).get();
    assert.deepStrictEqual([stored.title, stored.body, stored._rev], ["b", "a\nb\n", 2]);
  }

  @test
  async createWithClientKey() {
    const uuid = "11111111-1111-4111-8111-111111111111";
    const [res] = await this.push([
      { mutationId: "m1", ref: { model: "Test/Note", key: uuid }, baseRev: 0, op: "create", patch: { title: "a" } }
    ]);
    assert.strictEqual(res.status, "ok");
    assert.strictEqual(res.rev, 1);
    assert.strictEqual((await Note.ref(uuid).get()).title, "a");
    const [again] = await this.push([
      { mutationId: "m2", ref: { model: "Test/Note", key: uuid }, baseRev: 0, op: "create", patch: { title: "b" } }
    ]);
    assert.strictEqual(again.status, "conflict");
    assert.strictEqual(again.object.title, "a");
  }

  @test
  async createOnUnreadableKey() {
    const note = await Note.create({ title: "x", owner: "bob" } as any);
    const [res] = await this.push(
      [
        {
          mutationId: "m1",
          ref: { model: "Test/Note", key: note.uuid },
          baseRev: 0,
          op: "create",
          patch: { title: "y" }
        }
      ],
      "alice"
    );
    assert.strictEqual(res.status, "rejected");
    assert.strictEqual(res.error.code, "KEY_IN_USE");
    assert.ok(!JSON.stringify(res).includes('"x"'), "no content leaks");
  }

  @test
  async patchWithRevisionCheck() {
    const note = await Note.create({ title: "a", body: "1" } as any);
    const delta = diff({ ...note.toDTO() }, { ...note.toDTO(), title: "b" });
    const [ok] = await this.push([
      { mutationId: "m1", ref: { model: "Test/Note", key: note.uuid }, baseRev: 1, op: "patch", patch: delta }
    ]);
    assert.strictEqual(ok.status, "ok");
    assert.strictEqual(ok.rev, 2);
    assert.strictEqual(ok.object.title, "b");
    const [stale] = await this.push([
      { mutationId: "m2", ref: { model: "Test/Note", key: note.uuid }, baseRev: 1, op: "patch", patch: delta }
    ]);
    assert.strictEqual(stale.status, "conflict");
    assert.strictEqual(stale.rev, 2);
    assert.strictEqual(stale.object.title, "b");
  }

  @test
  async appliedMutationIsLookedUpWithinTheScanLimits() {
    const note = await Note.create({ title: "a" } as any);
    for (let i = 0; i < 8; i++) await Tag.create({ name: `t${i}` } as any);
    let id = 0;
    const mutation = () => ({
      mutationId: `lookup${id++}`,
      ref: { model: "Test/Note", key: note.uuid },
      baseRev: 1,
      op: "patch",
      patch: diff({ title: "a" }, { title: "b" })
    });
    const log = vi.spyOn(this.sync as any, "log");
    const warnings = () => log.mock.calls.filter(([level, message]) => level === "WARN" && /mutationId/.test(message));
    try {
      // A store without index on mutationId reads the log for a mutation: past the limits, it cannot tell whether
      // the mutation was applied, and the mutation is kept by the client
      setScanLimits({ maxItems: 5 });
      const [kept, next] = await this.push([mutation(), mutation()]);
      assert.deepStrictEqual([kept.status, kept.error.code], ["rejected", "BUSY"]);
      assert.strictEqual(next, undefined, "the mutations after it wait");
      assert.strictEqual((await Note.ref(note.uuid).get()).title, "a");
      assert.strictEqual(warnings().length, 1);
      // Not for each rejected mutation: once an hour
      assert.strictEqual((await this.push([mutation()]))[0].error.code, "BUSY");
      assert.strictEqual(warnings().length, 1);
      (this.sync as any).logScanWarned.tooLong -= 3600000;
      assert.strictEqual((await this.push([mutation()]))[0].error.code, "BUSY");
      assert.strictEqual(warnings().length, 2);
      log.mockClear();
      // Over half of the limits: a warning, once an hour
      setScanLimits({ maxItems: 16 });
      const written = mutation();
      assert.strictEqual((await this.push([written]))[0].status, "ok");
      assert.match(warnings()[0][1], /read \d+ entries .* push, over half of the 16 .*BUSY: index mutationId/);
      assert.strictEqual((await this.push([written]))[0].status, "ok", "found in the log");
      assert.strictEqual(warnings().length, 1);
      (this.sync as any).logScanWarned.push -= 3600000;
      assert.strictEqual((await this.push([written]))[0].status, "ok");
      assert.strictEqual(warnings().length, 2);
      setScanLimits();
      // A store that ends a page before its budget is followed, one that refuses the query is not
      const query = SyncChange.query.bind(SyncChange);
      const asked: string[] = [];
      const short = vi.spyOn(SyncChange, "query").mockImplementation(async (...args: any[]) => {
        asked.push(String(args[0]));
        return asked.length === 1 ? { results: [], continuationToken: "0" } : (query as any)(...args);
      });
      try {
        assert.strictEqual((await this.push([written]))[0].status, "ok");
        assert.deepStrictEqual(
          asked.map(q => q.replace(/'lookup\d+'/, "?")),
          ["mutationId = ? LIMIT 1", "mutationId = ? LIMIT 1 OFFSET '0'"]
        );
        short.mockRejectedValue(new ScanLimitError("Query longer than 5000 ms"));
        assert.strictEqual((await this.push([mutation()]))[0].error.code, "BUSY");
        // Any other error of the store is its own
        short.mockRejectedValue(new Error("store down"));
        assert.strictEqual((await this.push([mutation()]))[0].error.code, "INTERNAL");
      } finally {
        short.mockRestore();
      }
    } finally {
      setScanLimits();
      log.mockRestore();
    }
  }

  @test
  async replayedMutationIsOk() {
    const note = await Note.create({ title: "a" } as any);
    const delta = diff(note.toDTO(), { ...note.toDTO(), title: "b" });
    const m = {
      mutationId: "same",
      ref: { model: "Test/Note", key: note.uuid },
      baseRev: 1,
      op: "patch",
      patch: delta
    };
    assert.strictEqual((await this.push([m]))[0].status, "ok");
    const [replay] = await this.push([m]);
    assert.strictEqual(replay.status, "ok");
    assert.strictEqual(replay.rev, 2);
    assert.strictEqual((await Note.ref(note.uuid).get())._rev, 2, "not applied twice");
  }

  @test
  async preexistingObjectWithoutRev() {
    // Written before sync was enabled: bypass the repository events
    const inner: any = (useRepository(Note) as any).repository;
    const legacy: any = await inner.create({ title: "old" });
    assert.strictEqual((await Note.ref(legacy.uuid).get())._rev, undefined);
    const delta = diff({ ...(legacy.toDTO?.() ?? legacy) }, { ...(legacy.toDTO?.() ?? legacy), title: "new" });
    const [res] = await this.push([
      { mutationId: "m1", ref: { model: "Test/Note", key: legacy.uuid }, baseRev: 0, op: "patch", patch: delta }
    ]);
    assert.strictEqual(res.status, "ok");
    assert.strictEqual(res.rev, 1);
  }

  @test
  async deleteAndDeleted() {
    const note = await Note.create({ title: "a" } as any);
    const [stale] = await this.push([
      { mutationId: "m0", ref: { model: "Test/Note", key: note.uuid }, baseRev: 7, op: "delete" }
    ]);
    assert.strictEqual(stale.status, "conflict");
    const [ok] = await this.push([
      { mutationId: "m1", ref: { model: "Test/Note", key: note.uuid }, baseRev: 1, op: "delete" }
    ]);
    assert.strictEqual(ok.status, "ok");
    assert.strictEqual(await Note.ref(note.uuid).exists(), false);
    const [gone] = await this.push([
      {
        mutationId: "m2",
        ref: { model: "Test/Note", key: note.uuid },
        baseRev: 1,
        op: "patch",
        patch: diff({}, { title: "x" })
      }
    ]);
    assert.strictEqual(gone.status, "conflict");
    assert.strictEqual(gone.object, null);
  }

  @test
  async permissionsAndValidation() {
    const note = await Note.create({ title: "a", owner: "bob" } as any);
    const delta = diff(note.toDTO(), { ...note.toDTO(), title: "b" });
    const [forbidden] = await this.push(
      [{ mutationId: "m1", ref: { model: "Test/Note", key: note.uuid }, baseRev: 1, op: "patch", patch: delta }],
      "alice"
    );
    assert.strictEqual(forbidden.status, "rejected");
    const invalid = diff(note.toDTO(), { ...note.toDTO(), count: "many" });
    const [bad] = await this.push(
      [{ mutationId: "m2", ref: { model: "Test/Note", key: note.uuid }, baseRev: 1, op: "patch", patch: invalid }],
      "bob"
    );
    assert.strictEqual(bad.status, "rejected");
    assert.strictEqual(bad.error.code, "VALIDATION");
    const [unsynced] = await this.push([
      { mutationId: "m3", ref: { model: "Webda/SyncChange", key: "x" }, baseRev: 0, op: "create", patch: {} }
    ]);
    assert.strictEqual(unsynced.status, "rejected");
    assert.strictEqual(unsynced.error.code, "NOT_SYNCED");
  }

  @test
  async clientCannotForgeRev() {
    const note = await Note.create({ title: "a" } as any);
    const delta = diff(note.toDTO(), { ...note.toDTO(), title: "b", _rev: 99 });
    const [res] = await this.push([
      { mutationId: "m1", ref: { model: "Test/Note", key: note.uuid }, baseRev: 1, op: "patch", patch: delta }
    ]);
    assert.strictEqual(res.rev, 2);
    assert.strictEqual((await Note.ref(note.uuid).get())._rev, 2);
  }

  @test
  async conflictDoesNotLeakUnreadable() {
    const note = await Note.create({ title: "secret", owner: "bob" } as any);
    for (const op of ["patch", "delete"]) {
      const [res] = await this.push(
        [{ mutationId: `m-${op}`, ref: { model: "Test/Note", key: note.uuid }, baseRev: 5, op, patch: {} }],
        "alice"
      );
      assert.strictEqual(res.status, "rejected");
      assert.strictEqual(res.error.code, "NOT_FOUND");
      assert.ok(!JSON.stringify(res).includes("secret"));
    }
  }

  @test
  async replayByAnotherUserDoesNotLeak() {
    const note = await Note.create({ title: "secret", owner: "bob" } as any);
    const delta = diff(note.toDTO(), { ...note.toDTO(), title: "b" });
    const m = {
      mutationId: "shared",
      ref: { model: "Test/Note", key: note.uuid },
      baseRev: 1,
      op: "patch",
      patch: delta
    };
    assert.strictEqual((await this.push([m], "bob"))[0].status, "ok");
    const [replay] = await this.push([m], "alice");
    assert.strictEqual(replay.status, "rejected");
    assert.strictEqual(replay.error.code, "NOT_FOUND");
  }

  @test
  async deleteRaceIsConflict() {
    const note = await Note.create({ title: "a" } as any);
    const repo: any = useRepository(Note);
    const original = repo.delete;
    repo.delete = async (...args: any[]) => {
      repo.delete = original;
      // another writer: outside the push write context
      await (this.sync as any).pushContext.exit(() => Note.ref(note.uuid).patch({ title: "concurrent" } as any));
      // MemoryRepository.delete ignores its condition: fail like a conditional backend would
      throw new Error("Condition failed: _rev");
    };
    try {
      const [res] = await this.push([
        { mutationId: "m1", ref: { model: "Test/Note", key: note.uuid }, baseRev: 1, op: "delete" }
      ]);
      assert.strictEqual(res.status, "conflict");
      assert.strictEqual(res.rev, 2);
      assert.ok(!(await this.changes()).some(c => c.mutationId === "m1"), "m1 never attached to the other writer");
      const [retry] = await this.push([
        { mutationId: "m1", ref: { model: "Test/Note", key: note.uuid }, baseRev: 1, op: "delete" }
      ]);
      assert.strictEqual(retry.status, "conflict");
    } finally {
      repo.delete = original;
    }
  }

  @test
  async createRaceIsConflict() {
    const uuid = "22222222-2222-4222-8222-222222222222";
    const repo: any = useRepository(Note);
    const original = repo.create;
    repo.create = async (...args: any[]) => {
      repo.create = original;
      await (this.sync as any).pushContext.exit(() => original.call(repo, { uuid, title: "winner" }));
      return original.apply(repo, args);
    };
    try {
      const [res] = await this.push([
        {
          mutationId: "m1",
          ref: { model: "Test/Note", key: uuid },
          baseRev: 0,
          op: "create",
          patch: { title: "loser" }
        }
      ]);
      assert.strictEqual(res.status, "conflict");
      assert.strictEqual(res.object.title, "winner");
      assert.ok(!(await this.changes()).some(c => c.mutationId === "m1"), "m1 never attached to the other writer");
      const [retry] = await this.push([
        {
          mutationId: "m1",
          ref: { model: "Test/Note", key: uuid },
          baseRev: 0,
          op: "create",
          patch: { title: "loser" }
        }
      ]);
      assert.strictEqual(retry.status, "conflict");
      assert.strictEqual(retry.object.title, "winner");
    } finally {
      repo.create = original;
    }
  }

  @test
  async deltaCannotRewriteKey() {
    const note = await Note.create({ title: "a" } as any);
    const delta = diff(note.toDTO(), { ...note.toDTO(), title: "b", uuid: "33333333-3333-4333-8333-333333333333" });
    const [res] = await this.push([
      { mutationId: "m1", ref: { model: "Test/Note", key: note.uuid }, baseRev: 1, op: "patch", patch: delta }
    ]);
    assert.strictEqual(res.status, "ok");
    assert.strictEqual((await Note.ref(note.uuid).get()).title, "b");
    assert.strictEqual(await Note.ref("33333333-3333-4333-8333-333333333333").exists(), false);
  }
  @test
  async aKeyOfAPatchIsNotAPath() {
    const note = await Note.create({ title: "a", __secret: { level: "low" } } as any);
    const dto = note.toDTO();
    // The patch of a model reads a key with a dot as a path: it would write below what a client cannot write
    for (const [i, key] of ["__secret.level", "title.x", "."].entries()) {
      const [res] = await this.push([
        {
          mutationId: `path${i}`,
          ref: { model: "Test/Note", key: note.uuid },
          baseRev: 1,
          op: "patch",
          patch: diff(dto, { ...dto, title: "b", [key]: "high" })
        }
      ]);
      assert.deepStrictEqual([res.status, res.error?.code], ["rejected", "INVALID"]);
      assert.match(res.error.message, /is a path/);
    }
    const stored: any = await Note.ref(note.uuid).get();
    assert.deepStrictEqual([stored.title, stored.__secret, stored._rev], ["a", { level: "low" }, 1]);
  }

  @test
  async aPatchKeepsWhatAClientCannotWriteBelowAnAttribute() {
    const schemas: any = useModelMetadata(Note as any).Schemas;
    // What the compiler generates for a `@serverOnly` property of an object attribute
    schemas.Stored = { properties: { meta: { type: "object", properties: { internal: { serverOnly: true } } } } };
    try {
      const note = await Note.create({ title: "a", meta: { label: "one", internal: "kept" } } as any);
      const dto: any = { ...note.toDTO(), meta: { label: "one" } };
      const [res] = await this.push([
        {
          mutationId: "nested",
          ref: { model: "Test/Note", key: note.uuid },
          baseRev: 1,
          op: "patch",
          patch: diff(dto, { ...dto, meta: { label: "two", internal: "forged" } })
        }
      ]);
      assert.strictEqual(res.status, "ok");
      assert.deepStrictEqual(((await Note.ref(note.uuid).get()) as any).meta, { label: "two", internal: "kept" });
    } finally {
      delete schemas.Stored;
    }
  }

  @test
  async pushOnlyWritesChangedFields() {
    const due = new Date("2026-01-02T03:04:05.000Z");
    const note = await Note.create({ title: "a", body: "keep", due } as any);
    const repo: any = useRepository(Note);
    const original = repo.patch;
    const payloads: any[] = [];
    repo.patch = async (...args: any[]) => {
      payloads.push({ ...args[1] });
      return original.apply(repo, args);
    };
    try {
      const dto = note.toDTO();
      const [res] = await this.push([
        {
          mutationId: "m1",
          ref: { model: "Test/Note", key: note.uuid },
          baseRev: 1,
          op: "patch",
          patch: diff(dto, { ...dto, title: "b" })
        }
      ]);
      assert.strictEqual(res.status, "ok");
      assert.deepStrictEqual(Object.keys(payloads[0]).sort(), ["_rev", "title"]);
      const stored: any = await Note.ref(note.uuid).get();
      assert.strictEqual(stored.title, "b");
      assert.ok(stored.due instanceof Date, "the Date field is not rewritten as a string");
      assert.strictEqual(stored.due.getTime(), due.getTime());
      // A removal is still written explicitly
      const after = stored.toDTO();
      const { body: _body, ...without } = after;
      const [removed] = await this.push([
        {
          mutationId: "m2",
          ref: { model: "Test/Note", key: note.uuid },
          baseRev: 2,
          op: "patch",
          patch: diff(after, without)
        }
      ]);
      assert.strictEqual(removed.status, "ok");
      assert.ok("body" in payloads[1] && payloads[1].body === undefined);
      assert.strictEqual((await Note.ref(note.uuid).get()).body, undefined);
    } finally {
      repo.patch = original;
    }
  }

  /**
   * Call push() directly, bypassing the operation input schema (a transport without schema validation)
   * @param mutations - the mutations
   * @param userId - the caller
   * @returns the results
   */
  async rawPush(mutations: any, userId?: string) {
    const ctx = new UserContext(userId);
    await ctx.init();
    return runWithContext(ctx, () => this.sync.push(mutations));
  }

  @test
  async malformedMutationsAreRejectedOneByOne() {
    await assert.rejects(() => this.rawPush("nope"), /mutations must be an array/);
    const uuid = "44444444-4444-4444-8444-444444444444";
    const { results } = await this.rawPush([
      {},
      { mutationId: "m2" },
      { mutationId: "m3", ref: { model: "Test/Note", key: 7 } },
      { mutationId: "m4", ref: { model: "Test/Note", key: "" }, op: "create", baseRev: 0, patch: { title: "x" } },
      { mutationId: "m5", ref: { model: "Test/Note", key: uuid }, op: "upsert", baseRev: 0 },
      { mutationId: "m6", ref: { model: "Test/Note", key: uuid }, op: "create", baseRev: 0, patch: { title: "ok" } }
    ]);
    assert.deepStrictEqual(
      results.map(r => [r.mutationId, r.status, (r as any).error?.code]),
      [
        ["", "rejected", "INVALID"],
        ["m2", "rejected", "INVALID"],
        ["m3", "rejected", "INVALID"],
        ["m4", "rejected", "INVALID_KEY"],
        ["m5", "rejected", "INVALID"],
        ["m6", "ok", undefined]
      ]
    );
    assert.match((results[4] as any).error.message, /Unknown op upsert/);
    assert.strictEqual((await Note.ref(uuid).get()).title, "ok", "the valid mutation of the batch is applied");
  }

  @test
  async linksNeedATargetTheCallerMayRead() {
    const bobs = await Note.create({ title: "private", owner: "bob" } as any);
    const own = await Note.create({ title: "mine", owner: "alice" } as any);
    const uuid = "66666666-6666-4666-8666-666666666666";
    for (const related of [bobs.uuid, "no-such-note"]) {
      const [create, patch] = await this.push(
        [
          {
            mutationId: `c-${related}`,
            ref: { model: "Test/Note", key: uuid },
            baseRev: 0,
            op: "create",
            patch: { title: "x", related }
          },
          {
            mutationId: `p-${related}`,
            ref: { model: "Test/Note", key: own.uuid },
            baseRev: 1,
            op: "patch",
            patch: diff(own.toDTO(), { ...own.toDTO(), related })
          }
        ],
        "alice"
      );
      for (const res of [create, patch]) {
        assert.strictEqual(res.status, "rejected");
        assert.deepStrictEqual(res.error, { code: "VALIDATION", message: 'Unknown target in "related"' });
      }
    }
    assert.strictEqual(await Note.ref(uuid).exists(), false);
    assert.strictEqual((await Note.ref(own.uuid).get()).related, undefined);
    const [linked] = await this.push(
      [
        {
          mutationId: "ok",
          ref: { model: "Test/Note", key: uuid },
          baseRev: 0,
          op: "create",
          patch: { title: "x", related: own.uuid }
        }
      ],
      "alice"
    );
    assert.strictEqual(linked.status, "ok");
  }

  @test
  async createValidationAndPermissions() {
    const uuid = "55555555-5555-4555-8555-555555555555";
    const [noPatch] = await this.push([
      { mutationId: "m1", ref: { model: "Test/Note", key: uuid }, baseRev: 0, op: "create" }
    ]);
    assert.strictEqual(noPatch.status, "rejected");
    assert.strictEqual(noPatch.error.code, "VALIDATION");
    const [badType] = await this.push([
      { mutationId: "m2", ref: { model: "Test/Note", key: uuid }, baseRev: 0, op: "create", patch: { title: 5 } }
    ]);
    assert.strictEqual(badType.error.code, "VALIDATION");
    assert.strictEqual(await Note.ref(uuid).exists(), false);
    // A create refused by canAct is Forbidden: there is no object to hide
    const [forbidden] = await this.push(
      [
        {
          mutationId: "m3",
          ref: { model: "Test/Note", key: uuid },
          baseRev: 0,
          op: "create",
          patch: { title: "x", owner: "bob" }
        }
      ],
      "alice"
    );
    assert.strictEqual(forbidden.status, "rejected");
    assert.strictEqual(forbidden.error.code, "FORBIDDEN");
    assert.match(forbidden.error.message, /not allowed/);
    // A model without a JSON schema skips the validation
    const [tag] = await this.push([
      { mutationId: "m4", ref: { model: "Test/Tag", key: uuid }, baseRev: 0, op: "create", patch: { name: "t" } }
    ]);
    assert.strictEqual(tag.status, "ok");
    assert.strictEqual(tag.rev, 1);
    assert.strictEqual((await Tag.ref(uuid).get()).name, "t");
  }

  @test
  async readableButLockedIsForbidden() {
    const note = await Note.create({ title: "a", status: "locked" } as any);
    const delta = diff(note.toDTO(), { ...note.toDTO(), title: "b" });
    const [patch, del] = await this.push([
      { mutationId: "m1", ref: { model: "Test/Note", key: note.uuid }, baseRev: 1, op: "patch", patch: delta },
      { mutationId: "m2", ref: { model: "Test/Note", key: note.uuid }, baseRev: 1, op: "delete" }
    ]);
    for (const res of [patch, del]) {
      assert.strictEqual(res.status, "rejected");
      assert.strictEqual(res.error.code, "FORBIDDEN");
    }
    assert.strictEqual((await Note.ref(note.uuid).get()).title, "a");
  }

  @test
  async replayAfterTheObjectIsGone() {
    const note = await Note.create({ title: "a" } as any);
    const m = {
      mutationId: "m1",
      ref: { model: "Test/Note", key: note.uuid },
      baseRev: 1,
      op: "patch",
      patch: diff(note.toDTO(), { ...note.toDTO(), title: "b" })
    };
    assert.strictEqual((await this.push([m]))[0].status, "ok");
    await Note.ref(note.uuid).delete();
    const [replay] = await this.push([m]);
    assert.deepStrictEqual(replay, { mutationId: "m1", status: "ok", rev: 0 });
  }

  @test
  async deleteOfAMissingObjectIsOk() {
    const [res] = await this.push([
      {
        mutationId: "m1",
        ref: { model: "Test/Note", key: "66666666-6666-4666-8666-666666666666" },
        baseRev: 3,
        op: "delete"
      }
    ]);
    assert.deepStrictEqual(res, { mutationId: "m1", status: "ok", rev: 0 });
    assert.strictEqual((await this.changes()).length, 0, "nothing is logged");
  }

  /**
   * Make the next repository call of `method` run `race` outside the push context, then throw like a conditional
   * backend would
   * @param method - repository method
   * @param race - the concurrent writer
   */
  raceOn(method: string, race: () => Promise<void>): () => void {
    const repo: any = useRepository(Note);
    const original = repo[method];
    repo[method] = async () => {
      repo[method] = original;
      await (this.sync as any).pushContext.exit(race);
      throw new Error("Condition failed: _rev");
    };
    return () => (repo[method] = original);
  }

  @test
  async patchRaces() {
    const note = await Note.create({ title: "a" } as any);
    const m = (id: string) => ({
      mutationId: id,
      ref: { model: "Test/Note", key: note.uuid },
      baseRev: 1,
      op: "patch",
      patch: diff(note.toDTO(), { ...note.toDTO(), title: "b" })
    });
    // Another writer patched first: conflict with its value
    let restore = this.raceOn("patch", async () => {
      await Note.ref(note.uuid).patch({ title: "concurrent" } as any);
    });
    try {
      const [res] = await this.push([m("m1")]);
      assert.strictEqual(res.status, "conflict");
      assert.strictEqual(res.rev, 2);
      assert.strictEqual(res.object.title, "concurrent");
    } finally {
      restore();
    }
    // Another writer deleted first: conflict without object
    const other = await Note.create({ title: "a" } as any);
    restore = this.raceOn("patch", async () => {
      await Note.ref(other.uuid).delete();
    });
    try {
      const [res] = await this.push([{ ...m("m2"), ref: { model: "Test/Note", key: other.uuid } }]);
      assert.deepStrictEqual(res, { mutationId: "m2", status: "conflict", rev: 0, object: null });
    } finally {
      restore();
    }
    // Nothing changed: a backend failure is internal and logged, never leaked
    const third = await Note.create({ title: "a" } as any);
    const log = vi.spyOn(this.sync as any, "log");
    restore = this.raceOn("patch", async () => {});
    try {
      const [res] = await this.push([{ ...m("m3"), ref: { model: "Test/Note", key: third.uuid } }]);
      assert.deepStrictEqual(res, {
        mutationId: "m3",
        status: "rejected",
        error: { code: "INTERNAL", message: "Internal error" }
      });
      assert.ok(log.mock.calls.some(c => c[0] === "ERROR" && /mutation failed/.test(String(c[1]))));
    } finally {
      restore();
      log.mockRestore();
    }
  }

  @test
  async raceMovingTheObjectOutOfReachHidesIt() {
    const note = await Note.create({ title: "a", owner: "bob" } as any);
    const restore = this.raceOn("patch", async () => {
      await Note.ref(note.uuid).patch({ owner: "alice", title: "secret" } as any);
    });
    try {
      const [res] = await this.push(
        [
          {
            mutationId: "m1",
            ref: { model: "Test/Note", key: note.uuid },
            baseRev: 1,
            op: "patch",
            patch: diff(note.toDTO(), { ...note.toDTO(), title: "b" })
          }
        ],
        "bob"
      );
      assert.strictEqual(res.status, "rejected");
      assert.strictEqual(res.error.code, "NOT_FOUND");
      assert.ok(!JSON.stringify(res).includes("secret"));
    } finally {
      restore();
    }
  }

  @test
  async deleteRaces() {
    const note = await Note.create({ title: "a" } as any);
    // Another writer deleted first: the delete is still a success
    let restore = this.raceOn("delete", async () => {
      await Note.ref(note.uuid).delete();
    });
    try {
      const [res] = await this.push([
        { mutationId: "m1", ref: { model: "Test/Note", key: note.uuid }, baseRev: 1, op: "delete" }
      ]);
      assert.deepStrictEqual(res, { mutationId: "m1", status: "ok", rev: 0 });
    } finally {
      restore();
    }
    const other = await Note.create({ title: "a" } as any);
    restore = this.raceOn("delete", async () => {});
    try {
      const [res] = await this.push([
        { mutationId: "m2", ref: { model: "Test/Note", key: other.uuid }, baseRev: 1, op: "delete" }
      ]);
      assert.strictEqual(res.status, "rejected");
      assert.strictEqual(res.error.code, "INTERNAL");
      assert.strictEqual(await Note.ref(other.uuid).exists(), true);
    } finally {
      restore();
    }
  }

  @test
  async createFailureIsInternal() {
    const uuid = "77777777-7777-4777-8777-777777777777";
    const restore = this.raceOn("create", async () => {});
    try {
      const [res] = await this.push([
        { mutationId: "m1", ref: { model: "Test/Note", key: uuid }, baseRev: 0, op: "create", patch: { title: "x" } }
      ]);
      assert.strictEqual(res.status, "rejected");
      assert.strictEqual(res.error.code, "INTERNAL");
      assert.strictEqual(await Note.ref(uuid).exists(), false);
    } finally {
      restore();
    }
  }

  @test
  async compositeKeys() {
    const scopes = [{ model: "Test/Member" }];
    const start = (await this.op("Sync.Pull", { scopes })).cursor;
    const key = serializeKey(["org", "user"], { org: "acme", user: "bob" })!;
    const ref = { model: "Test/Member", key };
    const [created] = await this.push([
      { mutationId: "m1", ref, baseRev: 0, op: "create", patch: { role: "admin", org: "evil" } }
    ]);
    assert.strictEqual(created.status, "ok");
    assert.strictEqual(created.rev, 1);
    assert.deepStrictEqual([created.object.org, created.object.user, created.object.role], ["acme", "bob", "admin"]);
    const stored = await Member.ref({ org: "acme", user: "bob" } as any).get();
    assert.strictEqual(stored.role, "admin");
    const dto = stored.toDTO();
    const [patched] = await this.push([
      { mutationId: "m2", ref, baseRev: 1, op: "patch", patch: diff(dto, { ...dto, role: "member" }) }
    ]);
    assert.strictEqual(patched.status, "ok");
    assert.strictEqual(patched.rev, 2);
    assert.strictEqual((await Member.ref({ org: "acme", user: "bob" } as any).get()).role, "member");
    const res = await this.op("Sync.Pull", { scopes, cursor: start });
    assert.deepStrictEqual(
      res.upserts.map(u => [u.ref.key, u.rev]),
      [[key, 2]]
    );
    const [malformed, short] = await this.push([
      { mutationId: "m3", ref: { model: "Test/Member", key: "not-json" }, baseRev: 0, op: "create", patch: {} },
      { mutationId: "m4", ref: { model: "Test/Member", key: '["acme"]' }, baseRev: 0, op: "create", patch: {} }
    ]);
    assert.strictEqual(malformed.error.code, "INVALID_KEY");
    assert.strictEqual(short.error.code, "INVALID_KEY");
  }

  @test
  async createFollowsTheModelSanitization() {
    // Note.body is tagged `@sanitize none`, Note.title is not: the same texts as over the model operations (#1068)
    const uuid = "22222222-2222-4222-8222-222222222222";
    for (const [i, text] of ["R&D", "a && b", "Tom <3 Jerry", "A-->B"].entries()) {
      const key = uuid.slice(0, -1) + i;
      const [res] = await this.push([
        {
          mutationId: `c${i}`,
          ref: { model: "Test/Note", key },
          baseRev: 0,
          op: "create",
          patch: { title: text, body: text, tags: [text], __private: "x", constructor: { a: 1 }, toString: "x" }
        }
      ]);
      assert.strictEqual(res.status, "ok", JSON.stringify(res));
      const stored: any = await Note.ref(key).get();
      assert.strictEqual(stored.body, text, "the tagged attribute is kept verbatim");
      assert.strictEqual(res.object.body, text);
      assert.notStrictEqual(stored.title, text, "the untagged attribute is still sanitized");
      assert.notStrictEqual(stored.tags[0], text);
      // Server-only attributes and prototype keys are still stripped
      assert.strictEqual(stored.__private, undefined);
      assert.ok(!Object.hasOwn(stored, "constructor"));
      assert.ok(!Object.hasOwn(stored, "toString"));
      assert.ok(!Object.hasOwn(res.object, "toString"));
    }
    assert.strictEqual((await Note.ref(uuid.slice(0, -1) + "0").get()).title, "R&amp;D");
  }

  @test
  async patchFollowsTheModelSanitization() {
    // `status` was written by the server: a patch that leaves it alone does not rewrite it
    const note = await Note.create({ title: "a", body: "line 1\nline 2\nline 3", status: "a < b" } as any);
    const dto = note.toDTO();
    const body = "line 1\nR&D <team> && a-->b\nline 3";
    const [res] = await this.push([
      {
        mutationId: "p1",
        ref: { model: "Test/Note", key: note.uuid },
        baseRev: 1,
        op: "patch",
        patch: diff(dto, { ...dto, title: "R&D <b>bold</b>", body })
      }
    ]);
    assert.strictEqual(res.status, "ok", JSON.stringify(res));
    const stored: any = await Note.ref(note.uuid).get();
    assert.strictEqual(stored.body, body, "the delta is applied as computed, the tagged text kept verbatim");
    assert.strictEqual(stored.title, "R&amp;D bold", "the untagged attribute is sanitized");
    assert.strictEqual(stored.status, "a < b", "an attribute the patch did not change keeps its stored value");
    assert.strictEqual(res.object.body, body);
    // The stored text is the one validated: a value of the wrong type is refused, whatever its sanitized form
    const [bad] = await this.push([
      {
        mutationId: "p2",
        ref: { model: "Test/Note", key: note.uuid },
        baseRev: 2,
        op: "patch",
        patch: diff(stored.toDTO(), { ...stored.toDTO(), body: { html: "<b>x</b>" } })
      }
    ]);
    assert.strictEqual(bad.status, "rejected");
    assert.strictEqual(bad.error.code, "VALIDATION");
  }

  @test
  async pushFollowsTheSanitizationModes() {
    // Note.summary is `@sanitize markdown`, Note.content `@sanitize html`
    const uuid = "44444444-4444-4444-8444-444444444444";
    const [created] = await this.push([
      {
        mutationId: "s1",
        ref: { model: "Test/Note", key: uuid },
        baseRev: 0,
        op: "create",
        patch: {
          title: "t",
          summary: "R&D `<b>` <script>x</script> [l](javascript:x)",
          content: '<p onclick="x">R&D <b>b</b><script>x</script></p>'
        }
      }
    ]);
    assert.strictEqual(created.status, "ok", JSON.stringify(created));
    const stored: any = await Note.ref(uuid).get();
    assert.strictEqual(stored.summary, "R&D `<b>` &lt;script>x&lt;/script> [l](#)");
    assert.strictEqual(stored.content, "<p>R&amp;D <b>b</b></p>");
    const dto = stored.toDTO();
    const [patched] = await this.push([
      {
        mutationId: "s2",
        ref: { model: "Test/Note", key: uuid },
        baseRev: 1,
        op: "patch",
        patch: diff(dto, { ...dto, summary: "a < b\n\n<div>x</div>", content: "<i>i</i><style>x</style>" })
      }
    ]);
    assert.strictEqual(patched.status, "ok", JSON.stringify(patched));
    const updated: any = await Note.ref(uuid).get();
    assert.strictEqual(updated.summary, "a < b\n\n&lt;div>x&lt;/div>");
    assert.strictEqual(updated.content, "<i>i</i>");
  }

  @test({ timeout: 60000 })
  async pushRefusesTheMarkdownThatTakesTooMuch() {
    // Note.summary is `@sanitize markdown`
    const logs: any[] = [];
    const log = this.sync.log;
    this.sync.log = (...args: any[]) => logs.push(args);
    const create = (id: number, summary: string) => ({
      mutationId: `m${id}`,
      ref: { model: "Test/Note", key: `55555555-5555-4555-8555-${String(id).padStart(12, "0")}` },
      baseRev: 0,
      op: "create" as const,
      patch: { title: "t", summary }
    });
    try {
      const nested = await this.push([create(1, "a *b*"), create(2, ">".repeat(10000)), create(3, "a *b*")]);
      assert.deepStrictEqual(
        nested.map((result: any) => result.status),
        ["ok", "rejected", "ok"]
      );
      assert.deepStrictEqual(nested[1].error, {
        code: "VALIDATION",
        message: "summary: Markdown nests more than 100 block quotes and lists on a line"
      });
      // The mutations share the work of the request
      const heavy = "a\n=\n".repeat(1000);
      const shared = await withoutMarkdownClock(() =>
        this.push([...Array(12).keys()].map(id => create(10 + id, id < 11 ? heavy : "a *b*")))
      );
      // It stops at the first one that only lacks what the others used, and nothing after it is applied
      assert.ok(shared.length > 0 && shared.length < 11, `${shared.length}`);
      assert.ok(shared.every((result: any, i: number) => result.status === "ok" && result.mutationId === `m${10 + i}`));
      assert.strictEqual((await Note.query("title = 't' LIMIT 100")).results.length, 2 + shared.length);
      const [next] = await withoutMarkdownClock(() => this.push([create(10 + shared.length, heavy)]));
      assert.strictEqual(next.status, "ok");
      // The first one had everything: the server is busy, and nothing after it is applied
      const parse = MarkdownBudget.prototype.parse;
      const late = async (mutations: any[]) => {
        // The clock expires with the text of the second note
        MarkdownBudget.prototype.parse = function expire(this: MarkdownBudget, value: string, parser: any) {
          if (value.startsWith("late")) this["time"] = 0;
          return parse.call(this, value, parser) as any;
        };
        try {
          return await this.push(mutations);
        } finally {
          MarkdownBudget.prototype.parse = parse;
        }
      };
      const mutations = [create(40, "a"), create(41, "late"), create(42, "b")];
      assert.deepStrictEqual(
        (await late(mutations)).map((result: any) => result.mutationId),
        ["m40"]
      );
      const stored = (await Note.query("title = 't' LIMIT 100")).results.length;
      const again = await late(mutations.slice(1));
      assert.deepStrictEqual(
        again.map((result: any) => [result.mutationId, result.status]),
        [["m41", "rejected"]]
      );
      // Nor a mutation that needs none of what is missing
      const kept = await late([mutations[1], { ...mutations[0], op: "delete", baseRev: 1, patch: undefined }]);
      assert.deepStrictEqual(
        kept.map((result: any) => result.mutationId),
        ["m41"]
      );
      assert.strictEqual((await Note.query("title = 't' LIMIT 100")).results.length, stored);
      // A client that does not know the code has an answer like any other refusal: it does not send it again and again
      assert.deepStrictEqual(again, [
        {
          mutationId: "m41",
          status: "rejected",
          error: { code: "BUSY", message: "summary: The Markdown texts of the request take more than 2000 ms to parse" }
        }
      ]);
      assert.strictEqual((await this.push([mutations[1]]))[0].status, "ok");
      assert.strictEqual((await this.push([mutations[2]]))[0].status, "ok");
      assert.deepStrictEqual(logs, []);
    } finally {
      this.sync.log = log;
    }
  }

  @test
  async pushPutsOffWhatTakesTooLongToValidate() {
    const create = (id: number, status: string, tree?: unknown) => ({
      mutationId: `v${id}`,
      ref: { model: "Test/Note", key: `66666666-6666-4666-8666-${String(id).padStart(12, "0")}` },
      baseRev: 0,
      op: "create" as const,
      patch: { title: "t", status, tree }
    });
    // Each branch of the union validates the values below again, before it looks at the kind
    const tree = { $ref: "#/definitions/Tree" };
    const branch = (kind: object) => ({ type: "object", properties: { a: tree, kind }, required: ["a"] });
    const schema = {
      ...NOTE_SCHEMA,
      properties: { ...NOTE_SCHEMA.properties, status: { type: "string", pattern: "^([a-z]+)*$" }, tree },
      definitions: { Tree: { anyOf: [branch({ const: 1 }), branch({}), { type: "number" }] } }
    };
    const deep = (levels: number) => JSON.parse('{"a":'.repeat(levels) + "1" + ',"kind":2}'.repeat(levels));
    const summary = (results: any[]) => results.map(r => [r.mutationId, r.status, r.error?.code]);
    registerSchema("$WEBDA_Test/Note", schema, true);
    // Less work than by default, for the slow machines
    const { parameters } = useApplication().getConfiguration();
    parameters.maxValidationTime = 20;
    try {
      await withValidationClock(async () => {
        const [ok, wrong, heavy] = [create(1, "open"), create(2, "OPEN"), create(3, "open", deep(40))];
        assert.deepStrictEqual(summary(await this.push([ok, wrong])), [
          ["v1", "ok", undefined],
          ["v2", "rejected", "VALIDATION"]
        ]);
        // Alone, it has an answer. After another one, the client sends it again
        const [refused] = await this.push([heavy]);
        assert.deepStrictEqual(refused.error, {
          code: "VALIDATION",
          message: "The input takes too much work to validate"
        });
        assert.deepStrictEqual(summary(await this.push([create(4, "open", deep(13)), heavy, create(5, "open")])), [
          ["v4", "ok", undefined]
        ]);
      });
      // The pattern never ends on the second one: only the clock stops it
      const endless = `${"a".repeat(60)}!`;
      const late = (value: any) => (value.status === endless ? 50 : 1e6);
      const mutations = [create(6, "open"), create(7, endless), create(8, "open")];
      assert.deepStrictEqual(summary(await withValidationClock(() => this.push(mutations), late)), [
        ["v6", "ok", undefined]
      ]);
      assert.deepStrictEqual(summary(await withValidationClock(() => this.push(mutations.slice(1)), late)), [
        ["v7", "rejected", "BUSY"]
      ]);
    } finally {
      delete parameters.maxValidationTime;
      registerSchema("$WEBDA_Test/Note", NOTE_SCHEMA, true);
    }
  }

  @test
  async patchReplacingTheWholeObject() {
    // A delta can replace the object by a value that is not one: there is no attribute to sanitize then
    const sync: any = this.sync;
    for (const value of ["<b>text</b>", null, ["<b>x</b>"]]) {
      assert.strictEqual(await sync.sanitizeChanges(Note, { title: "a" }, value), value);
    }
    // Without a previous object, every attribute is a change
    assert.deepStrictEqual(await sync.sanitizeChanges(Note, undefined, { title: "<b>t</b>", body: "<b>b</b>" }), {
      title: "t",
      body: "<b>b</b>"
    });
    const note = await Note.create({ title: "a" } as any);
    const [res] = await this.push([
      {
        mutationId: "r1",
        ref: { model: "Test/Note", key: note.uuid },
        baseRev: 1,
        op: "patch",
        patch: diff(note.toDTO(), "<b>text</b>")
      }
    ]);
    assert.strictEqual(res.status, "rejected", JSON.stringify(res));
    assert.strictEqual((await Note.ref(note.uuid).get()).title, "a");
  }

  @test
  async pushWithoutRequestBody() {
    // Called directly (no request body to read): the mutations are used as given, and sanitized all the same
    const uuid = "33333333-3333-4333-8333-333333333333";
    const mutation: any = {
      mutationId: "d1",
      ref: { model: "Test/Note", key: uuid },
      baseRev: 0,
      op: "create",
      patch: { title: "R&D", body: "R&D" }
    };
    const run = (body: any, mutations: any[]) =>
      runWithContext(new UserContext(undefined, body), () => this.sync.push(mutations));
    const { results } = await run(undefined, [mutation]);
    assert.strictEqual(results[0].status, "ok", JSON.stringify(results));
    const stored: any = await Note.ref(uuid).get();
    assert.deepStrictEqual([stored.title, stored.body], ["R&amp;D", "R&D"]);
    // A body that does not list the same mutations is ignored
    const other = { ...mutation, mutationId: "d2", ref: { model: "Test/Note", key: uuid.slice(0, -1) + "4" } };
    const mismatch = await run({ mutations: [] }, [other]);
    assert.strictEqual(mismatch.results[0].status, "ok");
    const notArray = await run({ mutations: "none" }, [{ ...other, mutationId: "d3" }, null]);
    assert.deepStrictEqual(
      notArray.results.map(r => r.status),
      ["conflict", "rejected"]
    );
    // A mutation without patch (a delete) and a malformed one are left as they are
    const mixed = await run({ mutations: [{}, null, { patch: { title: "<i>t</i>", list: [{ __proto__: 1 }] } }] }, [
      { mutationId: "d4", ref: { model: "Test/Note", key: uuid }, baseRev: 1, op: "delete" },
      null,
      { ...mutation, mutationId: "d5", ref: { model: "Test/Note", key: uuid.slice(0, -1) + "5" } }
    ]);
    assert.deepStrictEqual(
      mixed.results.map(r => r.status),
      ["ok", "rejected", "ok"]
    );
    assert.strictEqual((await Note.ref(uuid.slice(0, -1) + "5").get()).title, "t");
  }

  @test
  async objectsWrittenBeforeSyncHaveRevisionZero() {
    // Written before sync was enabled: bypass the repository events
    const inner: any = (useRepository(Note) as any).repository;
    const legacy: any = await inner.create({ title: "old" });
    const ref = { model: "Test/Note", key: legacy.uuid };
    // A stale base revision conflicts with the stored object, reported at revision 0
    const [stale] = await this.push([
      { mutationId: "m1", ref, baseRev: 3, op: "patch", patch: diff({ title: "old" }, { title: "new" }) }
    ]);
    assert.strictEqual(stale.status, "conflict");
    assert.strictEqual(stale.rev, 0);
    assert.strictEqual(stale.object.title, "old");
    // A failing delete that changed nothing is internal: the object is still at revision 0
    const restore = this.raceOn("delete", async () => {});
    try {
      const [res] = await this.push([{ mutationId: "m2", ref, baseRev: 0, op: "delete" }]);
      assert.strictEqual(res.status, "rejected");
      assert.strictEqual(res.error.code, "INTERNAL");
      assert.strictEqual(await Note.ref(legacy.uuid).exists(), true);
    } finally {
      restore();
    }
    // A plain write outside of Sync.Push starts counting from 0
    await Note.ref(legacy.uuid).patch({ title: "patched" } as any);
    assert.strictEqual((await Note.ref(legacy.uuid).get())._rev, 1);
  }

  @test
  async replayOnAnObjectWithoutRevision() {
    const uuid = "99999999-9999-4999-8999-999999999999";
    const m = {
      mutationId: "m1",
      ref: { model: "Test/Note", key: uuid },
      baseRev: 0,
      op: "create",
      patch: { title: "a" }
    };
    assert.strictEqual((await this.push([m]))[0].rev, 1);
    // The object was replaced by a writer bypassing the repository events: it has no revision anymore
    const inner: any = (useRepository(Note) as any).repository;
    await inner.delete(uuid);
    await inner.create({ uuid, title: "restored" });
    const [replay] = await this.push([m]);
    assert.strictEqual(replay.status, "ok");
    assert.strictEqual(replay.rev, 0);
    assert.strictEqual(replay.object.title, "restored");
  }

  @test
  async objectGoneRightAfterTheWrite() {
    const note = await Note.create({ title: "a" } as any);
    const service: any = this.sync;
    const load = service.load.bind(service);
    let calls = 0;
    // Deleted by another writer between the patch and the reload of the result
    const spy = vi
      .spyOn(service, "load")
      .mockImplementation((...args: any[]) => (++calls > 1 ? undefined : load(...args)));
    try {
      const [res] = await this.push([
        {
          mutationId: "m1",
          ref: { model: "Test/Note", key: note.uuid },
          baseRev: 1,
          op: "patch",
          patch: diff(note.toDTO(), { ...note.toDTO(), title: "b" })
        }
      ]);
      assert.strictEqual(res.status, "ok");
      assert.strictEqual(res.rev, 0);
      assert.strictEqual(res.object, undefined);
    } finally {
      spy.mockRestore();
    }
    assert.strictEqual((await Note.ref(note.uuid).get()).title, "b");
  }

  @test
  async modelsWithoutDeclaredPrimaryKeyUseTheUuid() {
    const declared = Object.getOwnPropertyDescriptor(Tag, "Metadata");
    const metadata: any = (Tag as any).Metadata;
    try {
      for (const [i, primaryKey] of [undefined, []].entries()) {
        Object.defineProperty(Tag, "Metadata", { value: { ...metadata, PrimaryKey: primaryKey }, configurable: true });
        const uuid = `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${i}`;
        const [res] = await this.push([
          { mutationId: `m${i}`, ref: { model: "Test/Tag", key: uuid }, baseRev: 0, op: "create", patch: { name: "t" } }
        ]);
        assert.strictEqual(res.status, "ok");
        assert.strictEqual(res.object.uuid, uuid);
        assert.strictEqual((await Tag.ref(uuid).get()).name, "t");
      }
    } finally {
      if (declared) Object.defineProperty(Tag, "Metadata", declared);
      else delete (Tag as any).Metadata;
    }
  }

  @test
  async pushLimitIsMaxMutations() {
    const mutation = (i: number) => ({
      mutationId: `m${i}`,
      ref: { model: "Test/Note", key: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` },
      baseRev: 0,
      op: "create",
      patch: { title: `n${i}` }
    });
    assert.strictEqual(this.sync.getParameters().maxMutations, 100);
    this.sync.getParameters().pageSize = 2;
    const results = await this.push([0, 1, 2, 3].map(mutation));
    assert.strictEqual(results.length, 4);
    this.sync.getParameters().maxMutations = 3;
    await assert.rejects(() => this.push([4, 5, 6, 7].map(mutation)), /At most 3 mutations/);
  }
}
