import { suite, test } from "@webda/test";
import * as assert from "assert";
import { vi } from "vitest";
import { scanBudget, ScanBudget, setScanLimits, useDynamicService, useRepository } from "@webda/core";
import { Note, SyncTest, Tag } from "../../test/fixture.js";
import type { SyncService } from "./sync.service.js";
import { SyncChange } from "./syncchange.model.js";

const MINE = [{ model: "Test/Note", query: "status = 'open'" }];

@suite
class PullTest extends SyncTest {
  /** First pull: resync */
  async start(scopes = MINE, userId?: string): Promise<string> {
    const res = await this.op("Sync.Pull", { scopes }, userId);
    assert.strictEqual(res.resync, true);
    return res.cursor;
  }

  @test
  async resyncWithoutCursor() {
    const res = await this.op("Sync.Pull", { scopes: MINE });
    assert.strictEqual(res.resync, true);
    assert.deepStrictEqual(res.upserts, []);
    assert.ok(res.cursor);
  }

  @test
  async upsertsAndEvicts() {
    const cursor = await this.start();
    const a = await Note.create({ title: "a", status: "open" } as any);
    const b = await Note.create({ title: "b", status: "closed" } as any);
    let res = await this.op("Sync.Pull", { scopes: MINE, cursor });
    assert.deepStrictEqual(
      res.upserts.map(u => [u.ref.key, u.rev, u.object.title]),
      [[a.uuid, 1, "a"]]
    );
    assert.ok(res.evicts.map(e => e.key).includes(b.uuid));
    // a leaves the scope (changed by someone else), then is deleted
    await a.patch({ status: "closed" } as any);
    res = await this.op("Sync.Pull", { scopes: MINE, cursor: res.cursor });
    assert.ok(res.evicts.map(e => e.key).includes(a.uuid));
    assert.ok(!res.upserts.some(u => u.ref.key === a.uuid));
    await a.delete();
    res = await this.op("Sync.Pull", { scopes: MINE, cursor: res.cursor });
    assert.ok(res.evicts.map(e => e.key).includes(a.uuid));
    assert.strictEqual(res.hasMore, false);
  }

  @test
  async unsortedChangeLogIsRefused() {
    const cursor = await this.start();
    const note = await Note.create({ title: "a", status: "open" } as any);
    await Note.create({ title: "b", status: "open" } as any);
    await note.ref().delete();
    await Note.create({ uuid: note.uuid, title: "again", status: "open" } as any);
    await (Note as any).ref(note.uuid).delete();
    // A store that skips the ORDER BY: the last entry of a page is not the latest one
    const query = SyncChange.query.bind(SyncChange);
    const unsorted = vi.spyOn(SyncChange, "query").mockImplementation(async (...args: any[]) => {
      const page = await (query as any)(...args);
      return { ...page, results: [...page.results].reverse() };
    });
    try {
      await assert.rejects(() => this.op("Sync.Pull", { scopes: MINE, cursor }), /did not sort a page by seq/);
      await assert.rejects(() => this.sync.forget("Test/Note", note.uuid), /did not sort a page by seq/);
    } finally {
      unsorted.mockRestore();
    }
    const res = await this.op("Sync.Pull", { scopes: MINE, cursor });
    assert.strictEqual(res.upserts.length, 1);
  }

  @test
  async dedupsByKey() {
    const cursor = await this.start();
    const a = await Note.create({ title: "a", status: "open" } as any);
    await a.patch({ title: "a2" } as any);
    await a.patch({ title: "a3" } as any);
    const res = await this.op("Sync.Pull", { scopes: MINE, cursor });
    const mine = res.upserts.filter(u => u.ref.key === a.uuid);
    assert.strictEqual(mine.length, 1);
    assert.strictEqual(mine[0].object.title, "a3");
    assert.strictEqual(mine[0].rev, 3);
  }

  @test
  async unreadableIsLeftOut() {
    const cursor = await this.start(MINE, "alice");
    const note = await Note.create({ title: "secret", status: "open", owner: "bob" } as any);
    const res = await this.op("Sync.Pull", { scopes: MINE, cursor }, "alice");
    // Neither its content nor its key
    assert.deepStrictEqual(res.upserts, []);
    assert.deepStrictEqual(res.evicts, []);
    assert.ok(!JSON.stringify(res).includes(note.uuid));
    // Its owner gets it
    const own = await this.op("Sync.Pull", { scopes: MINE, cursor }, "bob");
    assert.deepStrictEqual(
      own.upserts.map(u => u.ref.key),
      [note.uuid]
    );
  }

  @test
  async changesOfUnreadableObjectsAreNotTold() {
    const scopes = [{ model: "Test/Note", query: "status = 'open'" }];
    const cursor = await this.start(scopes, "alice");
    const mine = await Note.create({ title: "mine", status: "open", owner: "alice" } as any);
    const outOfScope = await Note.create({ title: "draft", status: "draft", owner: "alice" } as any);
    const secret = await Note.create({ title: "secret", status: "draft", owner: "bob" } as any);
    const deleted = await Note.create({ title: "deleted secret", status: "open", owner: "bob" } as any);
    const mineDeleted = await Note.create({ title: "mine, deleted", status: "open", owner: "alice" } as any);
    const shared = await Note.create({ title: "public, deleted", status: "open" } as any);
    await deleted.ref().delete();
    await mineDeleted.ref().delete();
    await shared.ref().delete();
    const keys = (refs: { key: string }[]) => refs.map(r => r.key).sort();

    const alice = await this.op("Sync.Pull", { scopes, cursor }, "alice");
    assert.deepStrictEqual(
      alice.upserts.map(u => u.ref.key),
      [mine.uuid]
    );
    // What alice may read and left her scope, and what she could read and was deleted
    assert.deepStrictEqual(keys(alice.evicts), [outOfScope.uuid, mineDeleted.uuid, shared.uuid].sort());
    for (const hidden of [secret.uuid, deleted.uuid]) {
      assert.ok(!JSON.stringify(alice).includes(hidden), "the key of an object alice cannot read");
    }
    // Somebody who is not signed in only learns about what everybody could read
    const anonymous = await this.op("Sync.Pull", { scopes, cursor });
    assert.deepStrictEqual(anonymous.upserts, []);
    assert.deepStrictEqual(keys(anonymous.evicts), [shared.uuid]);
    // The owner is told
    const bob = await this.op("Sync.Pull", { scopes, cursor }, "bob");
    assert.deepStrictEqual(keys(bob.evicts), [secret.uuid, deleted.uuid, shared.uuid].sort());

    // A delete the repository events did not see keeps nothing: nobody is told before a resync
    const bulk = await Note.create({ title: "bulk", status: "open" } as any);
    const next = (await this.op("Sync.Pull", { scopes, cursor }, "alice")).cursor;
    await (useRepository(Note) as any).repository.delete(bulk.uuid);
    await useDynamicService<SyncService>("sync").touch("Test/Note", [bulk.uuid]);
    const after = await this.op("Sync.Pull", { scopes, cursor: next }, "alice");
    assert.ok(!keys(after.evicts).includes(bulk.uuid));
    // What a tombstone keeps is not sent
    assert.ok(!JSON.stringify([alice, bob, anonymous]).includes("deleted secret"));
  }

  @test
  async sameMillisecondWriteIsDelivered() {
    this.sync.getParameters().overlap = "1h";
    const base = Date.now() + 10_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(base);
    try {
      const cursor = await this.start();
      // First note is newer than the settle point (now - overlap) and is served by the first pull
      const a = await Note.create({ title: "a", status: "open" } as any);
      const first = await this.op("Sync.Pull", { scopes: MINE, cursor });
      assert.ok(first.upserts.some(u => u.ref.key === a.uuid));
      // Second note written by a server whose clock sits exactly on the previous pull's settle millisecond
      now.mockReturnValue(base - 3_600_000);
      (this.sync as any).lastMs = 0;
      const b = await Note.create({ title: "b", status: "open" } as any);
      const res = await this.op("Sync.Pull", { scopes: MINE, cursor: first.cursor });
      assert.ok(res.upserts.some(u => u.ref.key === b.uuid));
    } finally {
      now.mockRestore();
    }
  }

  @test
  async rejectsLimitOffsetOrderBy() {
    for (const query of [
      "status = 'open' LIMIT 5",
      "status = 'open' ORDER BY title ASC",
      "status = 'open' LIMIT 5 OFFSET 'x'"
    ]) {
      await assert.rejects(
        () => this.op("Sync.Pull", { scopes: [{ model: "Test/Note", query }] }),
        /LIMIT|ORDER|OFFSET/i
      );
      await assert.rejects(
        () => this.op("Sync.Snapshot", { scope: { model: "Test/Note", query } }),
        /LIMIT|ORDER|OFFSET/i
      );
    }
  }

  @test
  async snapshotSurvivesUnreadableGap() {
    await Note.create({ title: "a", status: "open" } as any);
    for (let i = 0; i < 5; i++) await Note.create({ title: `x${i}`, status: "open", owner: "bob" } as any);
    await Note.create({ title: "z", status: "open" } as any);
    this.sync.getParameters().pageSize = 1;
    const titles: string[] = [];
    let token: string | undefined;
    let pages = 0;
    do {
      const res = await this.op("Sync.Snapshot", { scope: MINE[0], continuationToken: token }, "alice");
      titles.push(...res.objects.map(o => o.object.title));
      token = res.continuationToken;
      assert.ok(++pages < 20);
    } while (token);
    assert.deepStrictEqual(titles.sort(), ["a", "z"]);
  }

  @test
  async snapshotAsksTheStoreForWhatTheModelLetsRead() {
    for (let i = 0; i < 3; i++) await Note.create({ title: `x${i}`, status: "open", owner: "bob" } as any);
    await Note.create({ title: "mine", status: "open", owner: "carol" } as any);
    this.sync.getParameters().pageSize = 1;
    const scope = { model: "Test/Note", query: "status = 'open'" };
    // The filter of the model for its reader, as a model with owners declares it
    (Note as any).getPermissionQuery = (context: any) => ({
      partial: false,
      query: `owner = '${context.getCurrentUserId()}'`
    });
    try {
      // A token would tell that notes of somebody else match the scope
      assert.deepStrictEqual(await this.op("Sync.Snapshot", { scope }, "dave"), { objects: [] });
      const first = await this.op("Sync.Snapshot", { scope }, "carol");
      assert.deepStrictEqual(
        first.objects.map(o => o.object.title),
        ["mine"]
      );
      if (first.continuationToken) {
        const next = await this.op("Sync.Snapshot", { scope, continuationToken: first.continuationToken }, "carol");
        assert.deepStrictEqual(next, { objects: [] });
      }
    } finally {
      delete (Note as any).getPermissionQuery;
    }
  }

  @test
  async rejectsHiddenFields() {
    // Stored and not in the output schema: refused whether a note matches or not
    await Note.create({ title: "a", status: "open", margin: "hidden" } as any);
    for (const value of ["hidden", "other"]) {
      const scope = { model: "Test/Note", query: `margin = '${value}'` };
      await assert.rejects(() => this.op("Sync.Pull", { scopes: [scope] }), /Unknown field "margin"/);
      await assert.rejects(() => this.op("Sync.Snapshot", { scope }), /Unknown field "margin"/);
    }
    await assert.rejects(
      () => this.op("Sync.Pull", { scopes: [{ model: "Test/Note", query: "__secret = 'a'" }] }),
      /Unknown field "__secret"/
    );
    await assert.rejects(
      () => this.op("Sync.Snapshot", { scope: { model: "Test/Note", query: "__secret = 'a'" } }),
      /Unknown field "__secret"/
    );
  }

  @test
  async pagingTerminatesInsideOverlap() {
    this.sync.getParameters().overlap = "1h";
    const cursor = await this.start();
    for (let i = 0; i < 7; i++) await Note.create({ title: `n${i}`, status: "open" } as any);
    let next = cursor;
    let pages = 0;
    let more = true;
    const seen = new Set<string>();
    while (more) {
      const res = await this.op("Sync.Pull", { scopes: MINE, cursor: next, limit: 3 });
      res.upserts.forEach(u => seen.add(u.ref.key));
      more = res.hasMore;
      if (more) assert.ok(res.cursor > next, "a hasMore page moves the cursor forward");
      next = res.cursor;
      assert.ok(++pages < 10, "paging terminates");
    }
    assert.strictEqual(seen.size, 7);
  }

  @test
  async aChangeWrittenBehindAFullPageIsDelivered() {
    this.sync.getParameters().overlap = "5s";
    const base = Date.now() + 100_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(base);
    try {
      const cursor = await this.start();
      for (let i = 0; i < 3; i++) await Note.create({ title: `n${i}`, status: "open" } as any);
      // A full page, read past the settle point (now - overlap): its cursor moves to its last entry
      now.mockReturnValue(base + 1000);
      const first = await this.op("Sync.Pull", { scopes: MINE, cursor, limit: 3 });
      assert.strictEqual(first.hasMore, true);
      assert.ok(first.cursor > cursor, "a hasMore page moves the cursor forward");
      // Another server, whose write started before these, ends it now: its entry sorts before the cursor
      now.mockReturnValue(base - 1000);
      (this.sync as any).lastMs = 0;
      const late = await Note.create({ title: "late", status: "open" } as any);
      // The client goes on, later than the overlap
      now.mockReturnValue(base + 10_000);
      (this.sync as any).lastMs = 0;
      const after = await Note.create({ title: "after", status: "open" } as any);
      const seen = new Set<string>();
      let next = first.cursor;
      for (let pulls = 0; pulls < 2; pulls++) {
        let more = true;
        let pages = 0;
        while (more) {
          const res = await this.op("Sync.Pull", { scopes: MINE, cursor: next, limit: 3 });
          res.upserts.forEach(u => seen.add(u.ref.key));
          more = res.hasMore;
          if (more) assert.ok(res.cursor > next, "a hasMore page moves the cursor forward");
          next = res.cursor;
          assert.ok(++pages < 10, "paging terminates");
        }
      }
      assert.ok(seen.has(after.uuid));
      assert.ok(seen.has(late.uuid), "a change written behind a full page should be delivered");
      // Once every page is read below the settle point, the cursor no longer comes back
      now.mockReturnValue(base + 100_000);
      const settled = await this.op("Sync.Pull", { scopes: MINE, cursor: next, limit: 3 });
      const idle = await this.op("Sync.Pull", { scopes: MINE, cursor: settled.cursor, limit: 3 });
      assert.deepStrictEqual([idle.upserts.length, idle.hasMore, idle.cursor], [0, false, settled.cursor]);
    } finally {
      now.mockRestore();
    }
  }

  @test
  async rejectsBadScopes() {
    await assert.rejects(() => this.op("Sync.Pull", { scopes: [] }), /scope/i);
    await assert.rejects(() => this.op("Sync.Pull", { scopes: [{ model: "Webda/SyncChange" }] }), /not synced/);
    await assert.rejects(
      () => this.op("Sync.Pull", { scopes: [{ model: "Test/Note", query: "DELETE WHERE title = 'a'" }] }),
      /DELETE/
    );
    // Whole models are synced: a field list stays refused, here and in a snapshot
    await assert.rejects(
      () => this.op("Sync.Pull", { scopes: [{ model: "Test/Note", query: "SELECT title WHERE title = 'a'" }] }),
      /SELECT field lists are not accepted/
    );
    await assert.rejects(
      () => this.op("Sync.Snapshot", { scope: { model: "Test/Note", query: "SELECT title" } }),
      /SELECT field lists are not accepted/
    );
    await assert.rejects(
      () => this.op("Sync.Pull", { scopes: [{ model: "Test/Note", query: "title = " }] }),
      /syntax/i
    );
    const many = Array.from({ length: 21 }, () => ({ model: "Test/Note" }));
    await assert.rejects(() => this.op("Sync.Pull", { scopes: many }), /scopes/);
  }

  @test
  async rejectsLongOrNonStringQueries() {
    const long = `title = '${"x".repeat(1024)}'`;
    await assert.rejects(() => this.op("Sync.Pull", { scopes: [{ model: "Test/Note", query: long }] }), /too long/);
    await assert.rejects(() => this.op("Sync.Snapshot", { scope: { model: "Test/Note", query: long } }), /too long/);
    // Bypassing the operation input schema
    await assert.rejects(() => this.sync.pull([{ model: "Test/Note", query: 5 as any }]), /too long/);
    await assert.rejects(() => this.sync.pull([null as any]), /not synced/);
  }

  @test
  async scopesOverSeveralModels() {
    const scopes = [...MINE, { model: "Test/Tag" }];
    // Other tests of the suite shrink the shared page size
    this.sync.getParameters().pageSize = 500;
    const cursor = await this.start(scopes);
    const note = await Note.create({ title: "a", status: "open" } as any);
    const tag = await Tag.create({ name: "t" } as any);
    const res = await this.op("Sync.Pull", { scopes, cursor });
    assert.deepStrictEqual(
      res.upserts.map(u => [u.ref.model, u.ref.key, u.rev]).sort(),
      [
        ["Test/Note", note.uuid, 1],
        ["Test/Tag", tag.uuid, 1]
      ].sort()
    );
    // Only the scoped models are read
    const notesOnly = await this.op("Sync.Pull", { scopes: MINE, cursor });
    assert.deepStrictEqual(
      notesOnly.upserts.map(u => u.ref.model),
      ["Test/Note"]
    );
    assert.ok(!notesOnly.evicts.some(e => e.model === "Test/Tag"));
  }

  @test
  async changeLogIsReadByModelInOrder() {
    const scopes = [...MINE, { model: "Test/Tag" }];
    const cursor = await this.start(scopes);
    const created: string[] = [];
    for (let i = 0; i < 4; i++) {
      created.push((await Note.create({ title: `n${i}`, status: "open" } as any)).uuid);
      created.push((await Tag.create({ name: `t${i}` } as any)).uuid);
    }
    const queries: string[] = [];
    const budgets = new Set<unknown>();
    const query = SyncChange.query.bind(SyncChange);
    const spy = vi.spyOn(SyncChange, "query").mockImplementation(async (...args: any[]) => {
      queries.push(String(args[0]));
      budgets.add(scanBudget());
      return (query as any)(...args);
    });
    try {
      // One query per model, on its key and a range of seq, under one budget
      const first = await this.op("Sync.Pull", { scopes, cursor, limit: 3 });
      assert.strictEqual(queries.length, 2);
      assert.match(queries[0], /^subjectModel = .Test\/Note. AND seq > .* ORDER BY seq ASC LIMIT 3$/);
      assert.match(queries[1], /^subjectModel = .Test\/Tag. AND seq > /);
      assert.strictEqual(budgets.size, 1);
      assert.ok([...budgets][0] instanceof ScanBudget);
      // The pages follow the log, whatever the model
      const seen = first.upserts.map(u => u.ref.key);
      assert.deepStrictEqual(seen, created.slice(0, 3));
      let res = first;
      while (res.hasMore) {
        res = await this.op("Sync.Pull", { scopes, cursor: res.cursor, limit: 3 });
        seen.push(...res.upserts.map(u => u.ref.key));
      }
      assert.deepStrictEqual([...new Set(seen)], created);
    } finally {
      spy.mockRestore();
    }
  }

  @test
  async changeLogReadFollowsAShortPage() {
    const scopes = [...MINE, { model: "Test/Tag" }];
    const cursor = await this.start(scopes);
    const tags = [];
    for (let i = 0; i < 5; i++) tags.push(await Tag.create({ name: `t${i}` } as any));
    const query = SyncChange.query.bind(SyncChange);
    const asked: string[] = [];
    // A store that ends its pages after two entries, or with none, while its budget is not spent
    const spy = vi.spyOn(SyncChange, "query").mockImplementation(async (...args: any[]) => {
      const q = String(args[0]);
      if (!q.includes("Test/Tag")) return (query as any)(...args);
      asked.push(q);
      const from = Number(/OFFSET ['"](\d+)['"]/.exec(q)?.[1] ?? 0);
      const all = (await (query as any)(q.replace(/ LIMIT \d+( OFFSET .*)?$/, " LIMIT 100"))).results;
      const limit = Number(/LIMIT (\d+)/.exec(q)![1]);
      const size = asked.length === 2 ? 0 : Math.min(2, limit);
      const next = from + size;
      return { results: all.slice(from, next), continuationToken: next < all.length ? String(next) : undefined };
    });
    try {
      const res = await this.op("Sync.Pull", { scopes, cursor });
      assert.deepStrictEqual(
        res.upserts.map(u => u.ref.key),
        tags.map(t => t.uuid)
      );
      assert.strictEqual(res.hasMore, false);
      assert.ok(asked.length >= 4, "the tokens of the short pages are followed");
    } finally {
      spy.mockRestore();
    }
  }

  @test
  async warnsBeforeTheChangeLogIsTooLargeToRead() {
    // The memory store sorts the log itself: it reads every entry for each pull, the ones of the other models too
    for (let i = 0; i < 7; i++) await Tag.create({ name: `t${i}` } as any);
    const cursor = await this.start();
    await Note.create({ title: "last", status: "open" } as any);
    const warnings = () => log.mock.calls.filter(([level, message]) => level === "WARN" && /maxItems/.test(message));
    const log = vi.spyOn(this.sync as any, "log");
    setScanLimits({ maxItems: 20 });
    try {
      // Under half of what a pull may read
      assert.strictEqual((await this.op("Sync.Pull", { scopes: MINE, cursor })).upserts.length, 1);
      assert.deepStrictEqual(warnings(), []);
      setScanLimits({ maxItems: 10 });
      assert.strictEqual((await this.op("Sync.Pull", { scopes: MINE, cursor })).upserts.length, 1);
      assert.strictEqual(warnings().length, 1);
      assert.match(warnings()[0][1], /read 7 entries .* pull, over half of the 10 \(maxItems\).*SYNC_LOG_SCAN.*seq/);
      // Once an hour
      await this.op("Sync.Pull", { scopes: MINE, cursor });
      assert.strictEqual(warnings().length, 1);
      (this.sync as any).logScanWarned.pull -= 3600000;
      await this.op("Sync.Pull", { scopes: MINE, cursor });
      assert.strictEqual(warnings().length, 2);
    } finally {
      setScanLimits();
      log.mockRestore();
    }
  }

  @test
  async changeLogReadStopsWithItsBudget() {
    const scopes = [...MINE, { model: "Test/Tag" }];
    this.sync.getParameters().pageSize = 500;
    const cursor = await this.start(scopes);
    const tags = [await Tag.create({ name: "t0" } as any)];
    const note = await Note.create({ title: "n", status: "open" } as any);
    tags.push(await Tag.create({ name: "t1" } as any));
    const query = SyncChange.query.bind(SyncChange);
    const spend = () => scanBudget()!.take(scanBudget()!.limits.maxItems);
    // A store that spent its budget after one entry of the tags
    const spy = vi.spyOn(SyncChange, "query").mockImplementation(async (...args: any[]) => {
      const page = await (query as any)(...args);
      if (!String(args[0]).includes("Test/Tag")) return page;
      spend();
      return { results: page.results.slice(0, 1), continuationToken: "more" };
    });
    try {
      // The page ends where the read of the tags stopped: the note written after it is for the next one
      const res = await this.op("Sync.Pull", { scopes, cursor });
      assert.deepStrictEqual(
        res.upserts.map(u => u.ref.key),
        [tags[0].uuid]
      );
      assert.strictEqual(res.hasMore, true);
      spy.mockRestore();
      const next = await this.op("Sync.Pull", { scopes, cursor: res.cursor });
      assert.deepStrictEqual(
        next.upserts.map(u => u.ref.key),
        [note.uuid, tags[1].uuid]
      );
      assert.strictEqual(next.hasMore, false);
    } finally {
      spy.mockRestore();
    }
    // Every model stopped: the page ends at the first of these places, whatever the order of the scopes
    const all = vi.spyOn(SyncChange, "query").mockImplementation(async (...args: any[]) => {
      const page = await (query as any)(...args);
      spend();
      return { results: page.results.slice(0, 1), continuationToken: "more" };
    });
    try {
      for (const ordered of [scopes, [...scopes].reverse()]) {
        const res = await this.op("Sync.Pull", { scopes: ordered, cursor });
        assert.deepStrictEqual(
          res.upserts.map(u => u.ref.key),
          [tags[0].uuid]
        );
        assert.strictEqual(res.hasMore, true);
      }
    } finally {
      all.mockRestore();
    }
    // No entry is reached: the pull fails instead of answering a page that never moves
    const stuck = vi.spyOn(SyncChange, "query").mockImplementation(async (...args: any[]) => {
      const page = await (query as any)(...args);
      if (!String(args[0]).includes("Test/Tag")) return page;
      spend();
      return { results: [], continuationToken: "more" };
    });
    try {
      await assert.rejects(() => this.op("Sync.Pull", { scopes, cursor }), /reads too many entries/);
    } finally {
      stuck.mockRestore();
    }
    // A store that sorts the log itself refuses to sort more than the budget reads
    setScanLimits({ maxItems: 2 });
    try {
      await assert.rejects(
        () => this.sync.pull(scopes, cursor),
        (err: any) => err.code === "SYNC_LOG_SCAN"
      );
    } finally {
      setScanLimits();
    }
    // Any other error of the store is its own
    const failing = vi.spyOn(SyncChange, "query").mockRejectedValue(new Error("store down"));
    try {
      await assert.rejects(() => this.sync.pull(scopes, cursor), /store down/);
    } finally {
      failing.mockRestore();
    }
  }

  @test
  async oldCursorResyncs() {
    const res = await this.op("Sync.Pull", { scopes: MINE, cursor: "000000000000001" });
    assert.strictEqual(res.resync, true);
  }

  @test
  async snapshot() {
    await Note.create({ title: "a", status: "open" } as any);
    await Note.create({ title: "b", status: "open" } as any);
    await Note.create({ title: "c", status: "closed" } as any);
    await Note.create({ title: "d", status: "open", owner: "bob" } as any);
    this.sync.getParameters().pageSize = 1;
    const titles: string[] = [];
    let token: string | undefined;
    let pages = 0;
    do {
      const res = await this.op("Sync.Snapshot", { scope: MINE[0], continuationToken: token }, "alice");
      titles.push(...res.objects.map(o => o.object.title));
      res.objects.forEach(o => assert.strictEqual(o.rev, 1));
      token = res.continuationToken;
      assert.ok(++pages < 10);
    } while (token);
    assert.deepStrictEqual(titles.sort(), ["a", "b"]);
  }

  @test
  async snapshotTokensAreSealed() {
    for (const title of ["a", "b", "c"]) await Note.create({ title, status: "open" } as any);
    this.sync.getParameters().pageSize = 1;
    const snapshot = (scope: any, continuationToken: any, user: string) =>
      this.op("Sync.Snapshot", { scope, continuationToken }, user);
    const { continuationToken: token } = await snapshot(MINE[0], undefined, "alice");
    // Not the token of the store, and not one of it
    assert.ok(token.length > 60);
    for (const forged of ["1", "2", `${token}x`]) {
      await assert.rejects(() => snapshot(MINE[0], forged, "alice"), /Invalid continuation token/);
    }
    // Another caller, another query, another model
    await assert.rejects(() => snapshot(MINE[0], token, "bob"), /Invalid continuation token/);
    await assert.rejects(
      () => snapshot({ model: "Test/Note", query: "status = 'closed'" }, token, "alice"),
      /Invalid continuation token/
    );
    await assert.rejects(() => snapshot({ ...MINE[0], model: "Test/Tag" }, token, "alice"));
    assert.strictEqual((await snapshot(MINE[0], token, "alice")).objects.length, 1);
    await assert.rejects(
      () => snapshot({ model: "Test/Note", query: "OFFSET '1'" }, undefined, "alice"),
      /cannot contain LIMIT, OFFSET or ORDER BY/
    );
  }

  @test
  async scopeQueryIsNotSanitizedItsLiteralsAre() {
    // Written by a client: `title` is stored with the default sanitization, `body` as sent (`@sanitize none`)
    const uuid = "55555555-5555-4555-8555-555555555555";
    await this.op("Sync.Push", {
      mutations: [
        {
          mutationId: "q1",
          ref: { model: "Test/Note", key: uuid },
          baseRev: 0,
          op: "create",
          patch: { title: "R&D <b>x</b>", body: "R&D <b>x</b>", count: 3 }
        }
      ]
    });
    await Note.create({ title: "other", body: "other", count: 1 } as any);
    const titles = async (query: string) =>
      (await this.op("Sync.Snapshot", { scope: { model: "Test/Note", query } })).objects.map(o => o.object.title);
    // A literal finds a text with the value the client wrote, whatever the mode of the attribute
    assert.deepStrictEqual(await titles("title = 'R&D <b>x</b>'"), ["R&amp;D x"]);
    assert.deepStrictEqual(await titles("body = 'R&D <b>x</b>'"), ["R&amp;D x"]);
    // Comparisons parse: the query is not HTML-sanitized with the body of the request
    assert.deepStrictEqual(await titles("count > 2 AND count < 4"), ["R&amp;D x"]);
    assert.deepStrictEqual(await titles("count < 2"), ["other"]);
    // The same scope decides what a pull sends
    const start = (await this.op("Sync.Pull", { scopes: [{ model: "Test/Note" }] })).cursor;
    await Note.ref(uuid).patch({ count: 4 } as any);
    const pulled = await this.op("Sync.Pull", {
      scopes: [{ model: "Test/Note", query: "body = 'R&D <b>x</b>' AND count > 3" }],
      cursor: start
    });
    assert.deepStrictEqual(
      pulled.upserts.map(u => u.ref.key),
      [uuid]
    );
  }

  // Spends whole step budgets, slow with coverage on a loaded machine
  @test({ timeout: 60000 })
  async boundsWhatAScopeCosts() {
    const start = (await this.op("Sync.Pull", { scopes: [{ model: "Test/Note" }] })).cursor;
    await Note.create({ title: "t1", body: "a".repeat(700000), count: 1 } as any);
    // Within the length of a scope query, and cheap on one short text
    const query = Array.from({ length: 40 }, (_, i) => `body LIKE '%b${i}%'`).join(" OR ");
    await assert.rejects(
      () => this.op("Sync.Pull", { scopes: [{ model: "Test/Note", query }], cursor: start }),
      /more than 50000000 steps/
    );
    await assert.rejects(
      () => this.op("Sync.Snapshot", { scope: { model: "Test/Note", query } }),
      /more than 50000000 steps/
    );
    const narrow = await this.op("Sync.Pull", {
      scopes: [{ model: "Test/Note", query: "body LIKE '%b%' OR title = 't1'" }],
      cursor: start
    });
    assert.deepStrictEqual(
      narrow.upserts.map(u => u.object.title),
      ["t1"]
    );
  }
}
