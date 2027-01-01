import { describe, expect, it, vi } from "vitest";
import { OfflineClient, type OfflineClientOptions } from "./client.js";
import { FakeServer } from "./fake-transport.js";
import { MemoryStorage } from "./storage/memory.js";
import { PushStalledError, REFUSAL_WAIT_MAX, ResyncLoopError, ServerBusyError } from "./sync.js";
import { rebase } from "./conflicts.js";
import type { LocalRecord } from "./record.js";

const SCOPES = [{ model: "App/Task", query: "archived = FALSE" }];

/**
 * @param options - client overrides
 * @returns server, client, tasks
 */
async function setup(options: Partial<OfflineClientOptions> = {}) {
  const server = new FakeServer();
  const storage = new MemoryStorage();
  const client = new OfflineClient({ storage, transport: server, scopes: SCOPES, syncInterval: 0, ...options });
  return { server, storage, client, tasks: client.collection<any>("App/Task") };
}

describe("sync", () => {
  it("resyncs on first sync, then pulls changes", async () => {
    const { server, client, tasks } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    server.serverWrite("App/Task", "b", { uuid: "b", title: "B", archived: true });
    await client.sync();
    expect((await tasks.query()).map(t => t.uuid)).toEqual(["a"]);
    server.serverWrite("App/Task", "c", { uuid: "c", title: "C", archived: false });
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: true });
    const events: any[] = [];
    client.on("change", e => events.push([e.origin, e.ref.key, e.object?.title ?? null]));
    await client.sync();
    expect((await tasks.query()).map(t => t.uuid)).toEqual(["c"]);
    expect(events).toEqual(
      expect.arrayContaining([
        ["remote", "c", "C"],
        ["remote", "a", null]
      ])
    );
  });

  it("pushes local creates, patches and deletes", async () => {
    const { server, client, tasks, storage } = await setup();
    await client.sync();
    const t = await tasks.create({ title: "x", archived: false });
    await client.sync();
    expect(server.objects.get(`App/Task|${t.uuid}`)?.object.title).toBe("x");
    expect((await storage.getRecord(`App/Task|${t.uuid}`))?.state).toBe("synced");
    await tasks.patch(t.uuid, { title: "y" });
    await tasks.patch(t.uuid, { done: true });
    await client.sync();
    expect(server.received.at(-1)!.mutations).toHaveLength(1);
    expect(server.objects.get(`App/Task|${t.uuid}`)?.object).toMatchObject({ title: "y", done: true });
    await tasks.delete(t.uuid);
    await client.sync();
    expect(server.objects.has(`App/Task|${t.uuid}`)).toBe(false);
    expect(await storage.getRecord(`App/Task|${t.uuid}`)).toBeUndefined();
  });

  it("auto-merges a concurrent edit of another field", async () => {
    const { server, client, tasks } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", body: "1", archived: false });
    await client.sync();
    await tasks.patch("a", { title: "mine" });
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", body: "theirs", archived: false });
    await client.sync();
    expect(server.objects.get("App/Task|a")?.object).toMatchObject({ title: "mine", body: "theirs" });
    expect(await tasks.get("a")).toMatchObject({ title: "mine", body: "theirs" });
    expect(await client.conflicts()).toEqual([]);
  });

  it("manual conflicts wait for resolve()", async () => {
    const { server, client, tasks } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    await client.sync();
    await tasks.patch("a", { title: "mine" });
    server.serverWrite("App/Task", "a", { uuid: "a", title: "theirs", archived: false });
    const seen: any[] = [];
    client.on("conflict", c => seen.push(c.ref.key));
    await client.sync();
    expect(seen).toEqual(["a"]);
    const [open] = await client.conflicts();
    expect(open.result.conflicts.map(c => c.path)).toEqual(["/title"]);
    await expect(tasks.patch("a", { title: "again" })).rejects.toThrow(/conflict/);
    await client.resolve(open.ref, new Map([["/title", { choose: "ours" }]]));
    await client.sync();
    expect(server.objects.get("App/Task|a")?.object.title).toBe("mine");
  });

  it("server-wins and client-wins strategies", async () => {
    for (const [strategy, expected] of [
      ["server-wins", "theirs"],
      ["client-wins", "mine"]
    ] as const) {
      const { server, client, tasks } = await setup({ onConflict: strategy });
      server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
      await client.sync();
      await tasks.patch("a", { title: "mine" });
      server.serverWrite("App/Task", "a", { uuid: "a", title: "theirs", archived: false });
      await client.sync();
      expect(server.objects.get("App/Task|a")?.object.title).toBe(expected);
      expect((await tasks.get("a")).title).toBe(expected);
    }
  });

  it("keeps an edit made while the push was in flight", async () => {
    const { server, client, tasks } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    await client.sync();
    await tasks.patch("a", { title: "first" });
    const push = server.push.bind(server);
    server.push = async req => {
      await tasks.patch("a", { title: "second" });
      return push(req);
    };
    await client.sync();
    server.push = push;
    expect((await tasks.get("a")).title).toBe("second");
    await client.sync();
    expect(server.objects.get("App/Task|a")?.object.title).toBe("second");
  });

  it("retries a lost push with the same mutationId", async () => {
    const { server, client, tasks, storage } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    await client.sync();
    await tasks.patch("a", { title: "B" });
    const push = server.push.bind(server);
    server.push = async req => {
      await push(req);
      throw new Error("connection reset");
    };
    await expect(client.sync()).rejects.toThrow(/reset/);
    server.push = push;
    const pending = await storage.getRecord("App/Task|a");
    expect(pending?.pendingMutationId).toBeDefined();
    await client.sync();
    const ids = server.received.map(r => r.mutations[0].mutationId);
    expect(ids[0]).toBe(ids[1]);
    expect(await client.conflicts()).toEqual([]);
    expect((await storage.getRecord("App/Task|a"))?.state).toBe("synced");
  });

  it("rejected mutations become errors and can be discarded", async () => {
    const { server, client, tasks, storage } = await setup();
    await client.sync();
    const t = await tasks.create({ title: "x", archived: false });
    server.push = async req => ({
      results: req.mutations.map(m => ({
        mutationId: m.mutationId,
        status: "rejected" as const,
        error: { code: "VALIDATION", message: "bad" }
      }))
    });
    await client.sync();
    const record = await storage.getRecord(`App/Task|${t.uuid}`);
    expect(record?.state).toBe("error");
    expect(record?.error?.code).toBe("VALIDATION");
    await client.discard(record!.ref);
    expect(await storage.getRecord(`App/Task|${t.uuid}`)).toBeUndefined();
  });

  it("evicts only synced records", async () => {
    const { server, client, tasks } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    server.serverWrite("App/Task", "b", { uuid: "b", title: "B", archived: false });
    await client.sync();
    await tasks.patch("b", { title: "mine" });
    // Push fails: b stays dirty while both leave the scope
    server.failNext(new Error("offline"));
    await expect(client.sync()).rejects.toThrow();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: true });
    server.serverWrite("App/Task", "b", { uuid: "b", title: "B", archived: true });
    server.push = async req => ({
      results: req.mutations.map(m => ({
        mutationId: m.mutationId,
        status: "rejected" as const,
        error: { code: "X", message: "x" }
      }))
    });
    await client.sync();
    expect(await tasks.get("a")).toBeUndefined();
    expect(await tasks.get("b")).toBeDefined();
  });

  it("setScopes resyncs", async () => {
    const { server, client, tasks } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: true });
    await client.sync();
    expect(await tasks.query()).toEqual([]);
    await client.setScopes([{ model: "App/Task", query: "archived = TRUE" }]);
    await client.sync();
    expect((await tasks.query()).map(t => t.uuid)).toEqual(["a"]);
  });
});

describe("never-confirmed records (base === null)", () => {
  it("pushes as create with baseRev 0 whatever the state", async () => {
    const { server, client, tasks, storage } = await setup();
    await client.sync();
    const t = await tasks.create({ title: "x", archived: false });
    const id = `App/Task|${t.uuid}`;
    const rec = (await storage.getRecord(id))!;
    await storage.putRecords([{ ...rec, state: "dirty" }]);
    await client.sync();
    const m = server.received.at(-1)!.mutations[0];
    expect(m.op).toBe("create");
    expect(m.baseRev).toBe(0);
    expect(server.objects.has(id)).toBe(true);
  });

  it("an errored never-confirmed record is pushed as create again after patch", async () => {
    const { server, client, tasks, storage } = await setup();
    await client.sync();
    const t = await tasks.create({ title: "x", archived: false });
    const id = `App/Task|${t.uuid}`;
    const rec = (await storage.getRecord(id))!;
    await storage.putRecords([{ ...rec, state: "error", error: { code: "X", message: "x" } }]);
    await tasks.patch(t.uuid, { title: "y" });
    const after = (await storage.getRecord(id))!;
    expect(after.state).toBe("created");
    expect(after.error).toBeUndefined();
    await client.sync();
    expect(server.received.at(-1)!.mutations[0].op).toBe("create");
    expect(server.objects.get(id)?.object.title).toBe("y");
  });

  it("delete forgets any never-confirmed record", async () => {
    const { tasks, storage } = await setup();
    const t = await tasks.create({ title: "x", archived: false });
    const id = `App/Task|${t.uuid}`;
    const rec = (await storage.getRecord(id))!;
    await storage.putRecords([{ ...rec, state: "error", error: { code: "X", message: "x" } }]);
    await tasks.delete(t.uuid);
    expect(await storage.getRecord(id)).toBeUndefined();
    expect(await tasks.get(t.uuid)).toBeUndefined();
  });

  it("re-creating over a tombstone clears the error but keeps the in-flight mutation", async () => {
    const { server, client, tasks, storage } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    await client.sync();
    await tasks.delete("a");
    const id = "App/Task|a";
    const rec = (await storage.getRecord(id))!;
    await storage.putRecords([{ ...rec, pendingMutationId: "m1", sent: null, error: { code: "X", message: "x" } }]);
    await tasks.create({ uuid: "a", title: "again", archived: false });
    const after = (await storage.getRecord(id))!;
    expect(after.state).toBe("dirty");
    expect(after.pendingMutationId).toBe("m1");
    expect(after.sent).toBeNull();
    expect(after.error).toBeUndefined();
  });
});

describe("options", () => {
  it("explicit undefined options keep the defaults", async () => {
    const { client } = await setup({
      onConflict: undefined,
      syncInterval: undefined,
      primaryKeys: undefined,
      versioning: undefined,
      retry: undefined
    });
    expect(client.options.onConflict).toBe("manual");
    expect(client.options.syncInterval).toBe(30000);
    expect(client.options.primaryKeys).toEqual({});
    expect(client.options.versioning).toEqual({});
    expect(client.options.retry).toEqual({ base: 1000, max: 60000 });
  });
});

describe("in-flight edge cases", () => {
  /**
   * @returns a synced task "a" and helpers
   */
  async function synced() {
    const ctx = await setup();
    ctx.server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    await ctx.client.sync();
    return ctx;
  }

  it("keeps an edit made after a lost push response", async () => {
    const { server, client, tasks, storage } = await synced();
    await tasks.patch("a", { title: "B" });
    const push = server.push.bind(server);
    server.push = async req => {
      await push(req);
      throw new Error("reset");
    };
    await expect(client.sync()).rejects.toThrow();
    server.push = push;
    await tasks.patch("a", { title: "C" });
    await client.sync();
    const ids = server.received.map(r => r.mutations[0].mutationId);
    expect(ids[0]).toBe(ids[1]);
    expect(server.received[1].mutations[0]).toEqual(server.received[0].mutations[0]);
    expect((await tasks.get("a")).title).toBe("C");
    await client.sync();
    expect(server.objects.get("App/Task|a")?.object.title).toBe("C");
    expect((await storage.getRecord("App/Task|a"))?.state).toBe("synced");
  });

  it("keeps a patch made after a lost create response", async () => {
    const { server, client, tasks } = await synced();
    const t = await tasks.create({ title: "x", archived: false });
    const push = server.push.bind(server);
    server.push = async req => {
      await push(req);
      throw new Error("reset");
    };
    await expect(client.sync()).rejects.toThrow();
    server.push = push;
    await tasks.patch(t.uuid, { title: "y" });
    await client.sync();
    await client.sync();
    expect(server.objects.get(`App/Task|${t.uuid}`)?.object.title).toBe("y");
    expect((await tasks.get(t.uuid)).title).toBe("y");
  });

  it("a delete during an in-flight patch is pushed next", async () => {
    const { server, client, tasks, storage } = await synced();
    await tasks.patch("a", { title: "B" });
    const push = server.push.bind(server);
    server.push = async req => {
      server.push = push;
      await tasks.delete("a");
      return push(req);
    };
    await client.sync();
    server.push = push;
    await client.sync();
    expect(server.objects.has("App/Task|a")).toBe(false);
    expect(await storage.getRecord("App/Task|a")).toBeUndefined();
  });

  it("FakeServer rejects a patch that would remove the object instead of crashing", async () => {
    const { server } = await synced();
    const res = await server.push({
      mutations: [
        { mutationId: "m", ref: { model: "App/Task", key: "a" }, op: "patch", baseRev: 1, patch: null as any }
      ]
    });
    expect(res.results[0].status).not.toBe("ok");
  });

  it("re-create while the delete is in flight becomes a create", async () => {
    const { server, client, tasks, storage } = await synced();
    await tasks.delete("a");
    const push = server.push.bind(server);
    server.push = async req => {
      server.push = push;
      await tasks.create({ uuid: "a", title: "again", archived: false });
      return push(req);
    };
    await client.sync();
    server.push = push;
    expect(server.received.map(r => r.mutations[0].op)).toEqual(["delete", "create"]);
    expect(server.received[1].mutations[0].baseRev).toBe(0);
    expect((await storage.getRecord("App/Task|a"))?.state).toBe("synced");
    await client.sync();
    expect(await client.conflicts()).toEqual([]);
    expect(server.objects.get("App/Task|a")?.object.title).toBe("again");
  });

  it("a patch made while an async strategy awaits is kept", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>(r => (entered = r));
    const { server, client, tasks } = await setup({
      onConflict: async info => {
        entered();
        await gate;
        return new Map(info.result.conflicts.map(c => [c.path, { choose: "theirs" as const }]));
      }
    });
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", body: "1", archived: false });
    await client.sync();
    await tasks.patch("a", { title: "mine" });
    server.serverWrite("App/Task", "a", { uuid: "a", title: "theirs", body: "1", archived: false });
    const run = client.sync();
    await inside;
    await tasks.patch("a", { body: "edited" });
    release();
    await run;
    await client.sync();
    expect((await tasks.get("a")).body).toBe("edited");
  });

  it("setScopes during a running pull is not undone", async () => {
    const { server, client, tasks, storage } = await synced();
    const pull = server.pull.bind(server);
    server.pull = async req => {
      const res = await pull(req);
      await client.setScopes([{ model: "App/Task", query: "archived = TRUE" }]);
      return res;
    };
    await client.sync();
    server.pull = pull;
    expect(await storage.getMeta("cursor")).toBeUndefined();
    server.serverWrite("App/Task", "z", { uuid: "z", title: "Z", archived: true });
    await client.sync();
    expect((await tasks.query()).map(t => t.uuid)).toEqual(["z"]);
  });

  it("setScopes evicts synced records of models leaving the scopes", async () => {
    const { client, tasks, storage } = await synced();
    const local = await tasks.create({ title: "mine", archived: false });
    const events: any[] = [];
    client.on("change", e => events.push([e.ref.key, e.object]));
    await client.setScopes([{ model: "App/Other" }]);
    expect(await storage.getRecord("App/Task|a")).toBeUndefined();
    expect(events).toEqual([["a", null]]);
    expect(await storage.getRecord(`App/Task|${local.uuid}`)).toBeDefined();
  });

  it("ignores stale upserts and results of a discarded mutation", async () => {
    const { server, client, tasks, storage } = await synced();
    await tasks.patch("a", { title: "B" });
    const push = server.push.bind(server);
    server.push = async req => {
      await client.discard({ model: "App/Task", key: "a" });
      return push(req);
    };
    await client.sync();
    server.push = push;
    expect((await storage.getRecord("App/Task|a"))?.pendingMutationId).toBeUndefined();
    expect((await tasks.get("a")).title).toBe("B");
  });

  it("a never-confirmed record deleted during an async strategy stays deleted", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>(r => (entered = r));
    const { server, client, tasks, storage } = await setup({
      onConflict: async info => {
        entered();
        await gate;
        return new Map(info.result.conflicts.map(c => [c.path, { choose: "ours" as const }]));
      }
    });
    server.serverWrite("App/Task", "k", { uuid: "k", title: "server", archived: false });
    await tasks.create({ uuid: "k", title: "mine", archived: false });
    const run = client.sync();
    await inside;
    await tasks.delete("k");
    release();
    await run;
    // The local record is not written back with "mine"; the pull then brings the server value
    expect(server.received).toHaveLength(1);
    expect(server.objects.get("App/Task|k")?.object.title).toBe("server");
    expect(await tasks.get("k")).toMatchObject({ title: "server" });
    expect((await storage.getRecord("App/Task|k"))?.state).toBe("synced");
  });

  it("delete during the create push is pushed next", async () => {
    const { server, client, tasks, storage } = await setup();
    const t = await tasks.create({ title: "x", archived: false });
    const push = server.push.bind(server);
    server.push = async req => {
      server.push = push;
      await tasks.delete(t.uuid);
      return push(req);
    };
    await client.sync();
    expect(server.objects.has(`App/Task|${t.uuid}`)).toBe(false);
    expect(await storage.getRecord(`App/Task|${t.uuid}`)).toBeUndefined();
  });

  it("discard during the create push is pushed as a delete", async () => {
    const { server, client, tasks, storage } = await setup();
    const t = await tasks.create({ title: "x", archived: false });
    const push = server.push.bind(server);
    server.push = async req => {
      server.push = push;
      await client.discard({ model: "App/Task", key: t.uuid });
      return push(req);
    };
    await client.sync();
    expect(server.objects.has(`App/Task|${t.uuid}`)).toBe(false);
    expect(await storage.getRecord(`App/Task|${t.uuid}`)).toBeUndefined();
  });
});

describe("lost create response", () => {
  /**
   * Create a task whose create the server applied but whose response was lost
   * @returns the context and the task
   */
  async function lostCreate() {
    const ctx = await setup();
    await ctx.client.sync();
    const t = await ctx.tasks.create({ title: "x", archived: false });
    const push = ctx.server.push.bind(ctx.server);
    ctx.server.push = async req => {
      await push(req);
      throw new Error("reset");
    };
    await expect(ctx.client.sync()).rejects.toThrow(/reset/);
    ctx.server.push = push;
    expect(ctx.server.objects.has(`App/Task|${t.uuid}`)).toBe(true);
    return { ...ctx, t };
  }

  it("delete after a lost create response deletes on the server", async () => {
    const { server, client, tasks, storage, t } = await lostCreate();
    await tasks.delete(t.uuid);
    expect(await tasks.get(t.uuid)).toBeUndefined();
    await client.sync();
    expect(server.objects.has(`App/Task|${t.uuid}`)).toBe(false);
    expect(await storage.getRecord(`App/Task|${t.uuid}`)).toBeUndefined();
    expect(await tasks.get(t.uuid)).toBeUndefined();
  });

  it("discard after a lost create response deletes on the server", async () => {
    const { server, client, tasks, storage, t } = await lostCreate();
    await client.discard({ model: "App/Task", key: t.uuid });
    expect(await tasks.get(t.uuid)).toBeUndefined();
    await client.sync();
    expect(server.objects.has(`App/Task|${t.uuid}`)).toBe(false);
    expect(await storage.getRecord(`App/Task|${t.uuid}`)).toBeUndefined();
  });
});

describe("server re-creates a key", () => {
  it("a lower revision after a delete + re-create replaces the replica", async () => {
    const { server, client, tasks } = await setup();
    for (let i = 1; i <= 5; i++) server.serverWrite("App/Task", "a", { uuid: "a", title: `v${i}`, archived: false });
    await client.sync();
    expect((await tasks.get("a")).title).toBe("v5");
    server.serverWrite("App/Task", "a", null);
    server.serverWrite("App/Task", "a", { uuid: "a", title: "new", archived: false });
    expect(server.objects.get("App/Task|a")?.rev).toBe(1);
    await client.sync();
    expect((await tasks.get("a")).title).toBe("new");
  });

  it("a snapshot also loads the lower revision", async () => {
    const { server, client, tasks } = await setup();
    for (let i = 1; i <= 3; i++) server.serverWrite("App/Task", "a", { uuid: "a", title: `v${i}`, archived: false });
    await client.sync();
    server.serverWrite("App/Task", "a", null);
    server.serverWrite("App/Task", "a", { uuid: "a", title: "new", archived: false });
    server.horizon = server.log.length + 1;
    await client.sync();
    expect((await tasks.get("a")).title).toBe("new");
  });
});

describe("changes made during a sync", () => {
  /**
   * Run something during a sync, just before one of the calls to the storage or to the server, or just after the server
   * answered
   * @param target - the storage or the transport
   * @param point - called at each of these points
   * @returns the target
   */
  const interrupted = <T extends object>(target: T, point: () => Promise<void>): T =>
    new Proxy(target, {
      get(object: any, key) {
        const value = object[key];
        if (typeof value !== "function") return value;
        return async (...args: any[]) => {
          await point();
          const result = await value.apply(object, args);
          if (key === "push") await point();
          return result;
        };
      }
    });

  const changes: Record<string, (tasks: any) => Promise<unknown>> = {
    "patch of a new object": tasks => tasks.patch("b", { title: "changed" }),
    "patch of a stored object": tasks => tasks.patch("d", { title: "changed" }),
    "delete of a new object": tasks => tasks.delete("b"),
    "delete of a stored object": tasks => tasks.delete("d"),
    "delete then create": async tasks => {
      await tasks.delete("d");
      await tasks.create({ uuid: "d", title: "again", archived: false });
    }
  };

  for (const [name, change] of Object.entries(changes)) {
    for (const [pushBatchSize, remote] of [
      [1, false],
      [2, false],
      [100, false],
      [1, true],
      [100, true]
    ] as [number, boolean][]) {
      it(`${name}, batches of ${pushBatchSize}${remote ? ", changed on the server too" : ""}`, async () => {
        let points = Infinity;
        for (let at = 0; at < points; at++) {
          let count = 0;
          let changed: Promise<unknown> | undefined;
          let syncing = false;
          const server = new FakeServer();
          const point = async () => {
            if (!syncing || count++ !== at) return;
            changed = change(tasks);
            // It ends now, unless the client makes it wait
            await new Promise(resolve => setTimeout(resolve, 0));
          };
          const client = new OfflineClient({
            storage: interrupted(new MemoryStorage(), point),
            transport: interrupted(server, point),
            scopes: SCOPES,
            syncInterval: 0,
            onConflict: "client-wins",
            pushBatchSize
          });
          const tasks = client.collection<any>("App/Task");
          for (const uuid of ["d", "e"]) server.serverWrite("App/Task", uuid, { uuid, title: uuid, archived: false });
          await client.sync();
          for (const uuid of ["a", "b", "c"]) await tasks.create({ uuid, title: uuid, archived: false });
          for (const uuid of ["d", "e"]) await tasks.patch(uuid, { done: true });
          if (remote) {
            // Another device: the push of "d" is answered with a conflict
            server.serverWrite("App/Task", "d", { uuid: "d", title: "d", archived: false, remote: true });
          }
          syncing = true;
          await client.sync();
          syncing = false;
          await changed;
          points = count;
          await client.sync();
          await client.sync();
          const expected = (await tasks.query()).sort((x, y) => x.uuid.localeCompare(y.uuid));
          const context = `point ${at} of ${points}`;
          const stored = [...server.objects.values()].map(({ object }) => object).filter(Boolean);
          stored.sort((x, y) => x.uuid.localeCompare(y.uuid));
          const byId = Object.fromEntries(stored.map(object => [object.uuid, object]));
          expect(stored, context).toEqual(expected);
          expect(await client.storage.scanPending(), context).toEqual([]);
          if (at >= points) continue;
          const id = name.includes("new") ? "b" : "d";
          if (name.startsWith("patch")) expect(byId[id]?.title, context).toBe("changed");
          else if (name.includes("then")) expect(byId[id]?.title, context).toBe("again");
          else expect(byId[id], context).toBeUndefined();
          if (name.startsWith("patch of a stored")) expect(byId.d.done, context).toBe(true);
        }
        expect(points).toBeGreaterThan(10);
      });
    }
  }
});

describe("mutations without a result", () => {
  /**
   * Answer only the first mutations of each push, the others are not applied
   * @param server - the server
   * @param count - the mutations answered
   */
  const answerOnly = (server: FakeServer, count: number) => {
    const push = server.push.bind(server);
    server.push = req => push({ mutations: req.mutations.slice(0, count) });
  };

  it("are sent again in the same sync, in order and with the same id", async () => {
    const { server, client, tasks } = await setup({ pushBatchSize: 5 });
    const sent: string[][] = [];
    answerOnly(server, 2);
    const push = server.push;
    server.push = async req => {
      sent.push(req.mutations.map(m => m.mutationId));
      return push(req);
    };
    for (let i = 0; i < 12; i++) await tasks.create({ uuid: `t${i}`, title: `T${i}`, archived: false });
    await client.sync();
    expect([...server.objects.keys()]).toEqual(Array.from({ length: 12 }, (_, i) => `App/Task|t${i}`));
    // A batch starts with what the previous one left
    for (let i = 1; i < sent.length; i++) expect(sent[i][0]).toBe(sent[i - 1][2]);
    expect(sent.length).toBe(6);
  });

  it("keep the later changes of the record", async () => {
    const { server, client, tasks } = await setup();
    answerOnly(server, 1);
    await tasks.create({ uuid: "a", title: "A", archived: false });
    await tasks.create({ uuid: "b", title: "B", archived: false });
    const push = server.push;
    let edited = false;
    server.push = async req => {
      const res = await push(req);
      if (!edited) {
        edited = true;
        await tasks.patch("a", { title: "A2" });
        await tasks.patch("b", { title: "B2" });
      }
      return res;
    };
    await client.sync();
    // What changed during the last push is for the next sync
    await client.sync();
    expect(server.objects.get("App/Task|a")!.object.title).toBe("A2");
    expect(server.objects.get("App/Task|b")!.object.title).toBe("B2");
    expect(server.received.map(({ mutations }) => mutations[0].op).filter(op => op === "create").length).toBe(2);
  });

  it("stop the push when there is no other", async () => {
    const { server, client, tasks } = await setup();
    let pushes = 0;
    server.push = async () => {
      pushes++;
      return { results: [] };
    };
    await tasks.create({ uuid: "a", title: "A", archived: false });
    await expect(client.sync()).rejects.toBeInstanceOf(PushStalledError);
    expect(pushes).toBe(1);
    expect((await tasks.get("a")).title).toBe("A");
  });

  it("do not make a push that always changes endless", async () => {
    const { server, client, tasks } = await setup();
    answerOnly(server, 1);
    const push = server.push;
    let pushes = 0;
    server.push = async req => {
      const res = await push(req);
      // The first record changes again during each push
      await tasks.patch("a", { title: `A${++pushes}` });
      return res;
    };
    await tasks.create({ uuid: "a", title: "A", archived: false });
    await tasks.create({ uuid: "b", title: "B", archived: false });
    await client.sync();
    expect(pushes).toBe(3);
  });
});

describe("changes made while a refused mutation is on its way", () => {
  /**
   * Refuse the objects titled "bad", and change the object before the first refusal arrives
   * @param change - the change
   * @param stored - the server already has the object
   * @returns server, client, tasks, storage
   */
  const refuse = async (change: (tasks: any) => Promise<unknown>, stored: boolean) => {
    const env = await setup();
    const { server, client, tasks } = env;
    if (stored) {
      server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
      await client.sync();
      await tasks.patch("a", { title: "bad" });
    } else {
      await tasks.create({ uuid: "a", title: "bad", archived: false });
    }
    const push = server.push.bind(server);
    let changed = false;
    server.push = async req => {
      if (changed) return push(req);
      changed = true;
      await change(tasks);
      const [{ mutationId }] = req.mutations;
      return { results: [{ mutationId, status: "rejected", error: { code: "VALIDATION", message: "bad title" } }] };
    };
    await client.sync();
    return env;
  };

  for (const stored of [false, true]) {
    const name = stored ? "a stored object" : "a new object";
    it(`${name}: the correction is sent`, async () => {
      const { server, client, tasks } = await refuse(t => t.patch("a", { title: "good" }), stored);
      expect(server.objects.get("App/Task|a")!.object.title).toBe("good");
      expect((await tasks.get("a")).title).toBe("good");
      expect(await client.storage.scanPending()).toEqual([]);
    });

    it(`${name}: the delete is sent`, async () => {
      const { server, client, storage } = await refuse(t => t.delete("a"), stored);
      expect(server.objects.has("App/Task|a")).toBe(false);
      expect(await storage.getRecord("App/Task|a")).toBeUndefined();
      expect(await client.storage.scanPending()).toEqual([]);
    });

    it(`${name}: an object created again is sent`, async () => {
      const { server, client } = await refuse(async t => {
        await t.delete("a");
        await t.create({ uuid: "a", title: "again", archived: false });
      }, stored);
      expect(server.objects.get("App/Task|a")!.object.title).toBe("again");
      expect(await client.storage.scanPending()).toEqual([]);
    });

    it(`${name}: without a change, the error stays`, async () => {
      const { client, storage } = await refuse(async () => {}, stored);
      await client.sync();
      expect(await storage.getRecord("App/Task|a")).toMatchObject({
        state: "error",
        current: { title: "bad" },
        error: { code: "VALIDATION", message: "bad title" }
      });
    });
  }
});

describe("a server too busy", () => {
  /**
   * Have no time for the objects titled "slow": like the server, the first one of a push is answered, and nothing is
   * applied after it
   * @param server - the server
   * @returns what is counted, and whether the server is busy
   */
  const slow = (server: FakeServer) => {
    const state = { pushes: 0, attempts: 0, busy: true };
    const push = server.push.bind(server);
    server.push = async req => {
      state.pushes++;
      const at = state.busy ? req.mutations.findIndex(m => JSON.stringify(m.patch)?.includes("slow")) : -1;
      if (at < 0) return push(req);
      if (at > 0) return push({ mutations: req.mutations.slice(0, at) });
      state.attempts++;
      const { mutationId } = req.mutations[0];
      return { results: [{ mutationId, status: "rejected", error: { code: "BUSY", message: "late" } }] };
    };
    return state;
  };

  it("keeps the change, sends the others, and gives up after 5 attempts", async () => {
    const storage = new MemoryStorage();
    const server = new FakeServer();
    const state = slow(server);
    // A new client each time: the application restarts
    const start = () => new OfflineClient({ storage, transport: server, scopes: SCOPES, syncInterval: 0 });
    const tasks = start().collection<any>("App/Task");
    for (const uuid of ["a", "b", "c"]) {
      await tasks.create({ uuid, title: uuid === "b" ? "slow" : uuid, archived: false });
    }
    server.serverWrite("App/Task", "d", { uuid: "d", title: "D", archived: false });
    for (let attempt = 1; attempt < 5; attempt++) {
      const error = await start()
        .sync()
        .catch(err => err);
      expect(error).toBeInstanceOf(ServerBusyError);
      expect(error.status).toBe(503);
      // Once in a sync
      expect(state.attempts).toBe(attempt);
      expect([...server.objects.keys()].sort()).toEqual(["App/Task|a", "App/Task|c", "App/Task|d"]);
      expect(await storage.getRecord("App/Task|b")).toMatchObject({ state: "created", busy: attempt });
      expect((await tasks.get("d")).title).toBe("D");
    }
    await start().sync();
    expect(await storage.getRecord("App/Task|b")).toMatchObject({
      state: "error",
      current: { title: "slow" },
      error: { code: "BUSY", message: "late" }
    });
    const { pushes } = state;
    await start().sync();
    expect(state.pushes).toBe(pushes);
  });

  it("applies the change once it has time", async () => {
    const { server, storage, client, tasks } = await setup();
    const state = slow(server);
    await tasks.create({ uuid: "a", title: "slow", archived: false });
    await expect(client.sync()).rejects.toBeInstanceOf(ServerBusyError);
    state.busy = false;
    await client.sync();
    expect(server.objects.get("App/Task|a")!.object.title).toBe("slow");
    expect((await storage.getRecord("App/Task|a"))!.busy).toBeUndefined();
  });

  it("does not block a queue of slow changes", async () => {
    const { server, client, tasks } = await setup({ pushBatchSize: 3 });
    const state = slow(server);
    for (let i = 0; i < 8; i++) await tasks.create({ uuid: `s${i}`, title: "slow", archived: false });
    await tasks.create({ uuid: "z", title: "Z", archived: false });
    await expect(client.sync()).rejects.toThrow("8 change(s)");
    expect(state.attempts).toBe(8);
    expect([...server.objects.keys()]).toEqual(["App/Task|z"]);
  });

  it("starts the count again after an edit", async () => {
    const { server, storage, client, tasks } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    await client.sync();
    const state = slow(server);
    const busy = async () => (await storage.getRecord("App/Task|a"))!.busy;
    await tasks.patch("a", { title: "slow" });
    await expect(client.sync()).rejects.toBeInstanceOf(ServerBusyError);
    expect(await busy()).toBe(1);
    await tasks.patch("a", { archived: false });
    expect(await busy()).toBeUndefined();
    await expect(client.sync()).rejects.toBeInstanceOf(ServerBusyError);
    expect(await busy()).toBe(1);
    await tasks.delete("a");
    expect(await busy()).toBeUndefined();
    await client.sync();
    expect(server.objects.size).toBe(0);
    expect(state.attempts).toBe(2);
  });

  it("is asked again after the retry delay by a started client", async () => {
    const { server, client, tasks } = await setup({ retry: { base: 1, max: 2 } });
    const state = slow(server);
    await tasks.create({ uuid: "a", title: "slow", archived: false });
    const idle = new Promise<void>(resolve => client.on("status", status => status === "idle" && resolve()));
    await client.start();
    expect(state.attempts).toBe(1);
    await idle;
    client.stop();
    // Then the change is in error: nothing is sent anymore
    expect(state.attempts).toBe(5);
  });
});

describe("a caller asked to come back later", () => {
  /**
   * Refuse every push the way a server does for a caller its model operation bans: the first mutation is answered
   * `BUSY`, marked as a refusal, and nothing is applied after it
   * @param server - the server
   * @param retryAfter - the delay the refusal gives, in seconds
   * @returns what is counted, and whether the caller is banned
   */
  const ban = (server: FakeServer, retryAfter?: number) => {
    const state = { attempts: 0, banned: true };
    const push = server.push.bind(server);
    server.push = async req => {
      if (!state.banned) return push(req);
      state.attempts++;
      const { mutationId } = req.mutations[0];
      const error = { code: "BUSY", message: "Access temporarily blocked", refused: true, retryAfter };
      return { results: [{ mutationId, status: "rejected", error }] };
    };
    return state;
  };

  it("keeps the change however long the ban lasts", async () => {
    const { server, storage, client, tasks } = await setup();
    const state = ban(server);
    await tasks.create({ uuid: "a", title: "A", archived: false });
    for (let attempt = 1; attempt <= 8; attempt++) {
      const error = await client.sync().catch(err => err);
      expect(error).toBeInstanceOf(ServerBusyError);
      expect(error.retryAfter).toBe(0);
      expect(state.attempts).toBe(attempt);
      const record = (await storage.getRecord("App/Task|a"))!;
      expect(record).toMatchObject({ state: "created", current: { title: "A" } });
      expect(record.busy).toBeUndefined();
      expect(record.error).toBeUndefined();
    }
    state.banned = false;
    await client.sync();
    expect(server.objects.get("App/Task|a")!.object.title).toBe("A");
    expect(await storage.getRecord("App/Task|a")).toMatchObject({ state: "synced", retryAt: undefined });
  });

  it("does not count the refusals with the times the server was busy", async () => {
    const { server, storage, client, tasks } = await setup();
    await tasks.create({ uuid: "a", title: "A", archived: false });
    const answers = [
      { code: "BUSY", message: "late" },
      { code: "BUSY", message: "banned", refused: true }
    ];
    server.push = async req => ({
      results: [{ mutationId: req.mutations[0].mutationId, status: "rejected", error: answers.shift()! }]
    });
    await expect(client.sync()).rejects.toBeInstanceOf(ServerBusyError);
    expect(await storage.getRecord("App/Task|a")).toMatchObject({ busy: 1, retryAt: undefined });
    await expect(client.sync()).rejects.toBeInstanceOf(ServerBusyError);
    const record = (await storage.getRecord("App/Task|a"))!;
    expect(record.busy).toBe(1);
    expect(record.retryAt).toBeLessThanOrEqual(Date.now());
  });

  it("waits the delay of the refusal before sending the change again, and sends the others", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    try {
      const { server, storage, client, tasks } = await setup();
      const state = ban(server, 120);
      await tasks.create({ uuid: "a", title: "A", archived: false });
      let error = await client.sync().catch(err => err);
      expect(error).toBeInstanceOf(ServerBusyError);
      expect(error.retryAfter).toBe(120_000);
      expect((await storage.getRecord("App/Task|a"))!.retryAt).toBe(1_120_000);
      // An edit does not shorten the wait: the caller is refused, not the change
      await tasks.patch("a", { title: "A2" });
      state.banned = false;
      await tasks.create({ uuid: "b", title: "B", archived: false });
      vi.setSystemTime(1_060_000);
      error = await client.sync().catch(err => err);
      expect(error).toMatchObject({ retryAfter: 60_000, message: expect.stringContaining("1 change(s)") });
      expect(state.attempts).toBe(1);
      expect([...server.objects.keys()]).toEqual(["App/Task|b"]);
      vi.setSystemTime(1_120_000);
      await client.sync();
      expect(server.objects.get("App/Task|a")!.object.title).toBe("A2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds the delay, and does not trust one its clock cannot have set", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    try {
      const { server, storage, client, tasks } = await setup();
      const state = ban(server, 86400);
      await tasks.create({ uuid: "a", title: "A", archived: false });
      await expect(client.sync()).rejects.toMatchObject({ retryAfter: REFUSAL_WAIT_MAX });
      expect((await storage.getRecord("App/Task|a"))!.retryAt).toBe(1_000_000 + REFUSAL_WAIT_MAX);
      // The clock went back: the change would wait longer than any refusal asks
      vi.setSystemTime(1_000);
      await expect(client.sync()).rejects.toBeInstanceOf(ServerBusyError);
      expect(state.attempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is asked again by a started client once the delay is over, not before", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const { server, client, tasks } = await setup({ retry: { base: 1000, max: 2000 } });
      const state = ban(server, 30);
      await tasks.create({ uuid: "a", title: "A", archived: false });
      await client.start();
      expect(client.status).toBe("error");
      state.banned = false;
      await vi.advanceTimersByTimeAsync(29_000);
      expect(state.attempts).toBe(1);
      expect(server.objects.size).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(server.objects.size).toBe(1);
      expect(client.status).toBe("idle");
      client.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("resync loop guard", () => {
  it("a server that always asks to resync fails the sync after one snapshot pass", async () => {
    const { server, client, tasks } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    let snapshots = 0;
    const snapshot = server.snapshot.bind(server);
    server.snapshot = async req => {
      snapshots++;
      return snapshot(req);
    };
    server.pull = async () => ({ upserts: [], evicts: [], cursor: "0", hasMore: false, resync: true });
    await expect(client.sync()).rejects.toBeInstanceOf(ResyncLoopError);
    expect(snapshots).toBe(1);
    // The one snapshot pass is kept, the server fault is reported as such
    expect((await tasks.get("a")).title).toBe("A");
    await expect(client.sync()).rejects.toMatchObject({ status: 500, message: /resync cursor "0"/ });
  });

  it("a resync cursor at the horizon pulls normally afterwards", async () => {
    const { server, client, tasks } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    await client.sync();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A2", archived: false });
    server.horizon = server.log.length;
    await client.sync();
    expect((await tasks.get("a")).title).toBe("A2");
    const before = server.pullCalls;
    server.serverWrite("App/Task", "b", { uuid: "b", title: "B", archived: false });
    await client.sync();
    expect(server.pullCalls).toBe(before + 1);
    expect((await tasks.get("b")).title).toBe("B");
  });
});

describe("constructor scopes", () => {
  it("new constructor scopes resync the replica", async () => {
    const server = new FakeServer();
    const storage = new MemoryStorage();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    server.serverWrite("App/Task", "b", { uuid: "b", title: "B", archived: true });
    const v1 = new OfflineClient({ storage, transport: server, scopes: SCOPES, syncInterval: 0 });
    await v1.sync();
    expect((await v1.collection("App/Task").query()).map(t => t.uuid)).toEqual(["a"]);
    // The app ships new scopes: the persisted cursor belonged to the old ones
    const v2 = new OfflineClient({
      storage,
      transport: server,
      scopes: [{ model: "App/Task", query: "archived = TRUE" }],
      syncInterval: 0
    });
    await v2.sync();
    expect((await v2.collection("App/Task").query()).map(t => t.uuid)).toEqual(["b"]);
  });

  it("models leaving the constructor scopes are evicted", async () => {
    const server = new FakeServer();
    const storage = new MemoryStorage();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    await new OfflineClient({ storage, transport: server, scopes: SCOPES, syncInterval: 0 }).sync();
    const v2 = new OfflineClient({ storage, transport: server, scopes: [{ model: "App/Other" }], syncInterval: 0 });
    await v2.sync();
    expect(await storage.getRecord("App/Task|a")).toBeUndefined();
  });

  it("setScopes wins until the constructor scopes change", async () => {
    const server = new FakeServer();
    const storage = new MemoryStorage();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    server.serverWrite("App/Task", "b", { uuid: "b", title: "B", archived: true });
    const archived = [{ model: "App/Task", query: "archived = TRUE" }];
    const first = new OfflineClient({ storage, transport: server, scopes: SCOPES, syncInterval: 0 });
    await first.setScopes(archived);
    await first.sync();
    // Same constructor scopes (app restart): the explicit scopes are kept
    const restarted = new OfflineClient({ storage, transport: server, scopes: SCOPES, syncInterval: 0 });
    expect(await restarted.getScopes()).toEqual(archived);
    await restarted.sync();
    expect((await restarted.collection("App/Task").query()).map(t => t.uuid)).toEqual(["b"]);
    // New constructor scopes: they replace the explicit ones
    const all = [{ model: "App/Task" }];
    const upgraded = new OfflineClient({ storage, transport: server, scopes: all, syncInterval: 0 });
    expect(await upgraded.getScopes()).toEqual(all);
    await upgraded.sync();
    expect((await upgraded.collection("App/Task").query()).map(t => t.uuid).sort()).toEqual(["a", "b"]);
  });
});

describe("push failures", () => {
  it("a refused push still pulls, then reports the push error", async () => {
    const { server, client, tasks } = await setup();
    await client.sync();
    await tasks.create({ title: "mine", archived: false });
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    server.failNext(Object.assign(new Error("forbidden"), { status: 403 }));
    await expect(client.sync()).rejects.toThrow(/forbidden/);
    expect((await tasks.get("a"))?.title).toBe("A");
  });

  it("a network push failure does not pull", async () => {
    const { server, client, tasks } = await setup();
    await client.sync();
    await tasks.create({ title: "mine", archived: false });
    const before = server.pullCalls;
    server.failNext(Object.assign(new Error("offline"), { status: 0 }));
    await expect(client.sync()).rejects.toThrow(/offline/);
    expect(server.pullCalls).toBe(before);
  });

  it("pushes in batches of pushBatchSize", async () => {
    const { server, client, tasks } = await setup({ pushBatchSize: 2 });
    await client.sync();
    for (let i = 0; i < 5; i++) await tasks.create({ title: `t${i}`, archived: false });
    await client.sync();
    expect(server.received.map(r => r.mutations.length)).toEqual([2, 2, 1]);
  });

  it("pushBatchSize defaults to 100", async () => {
    const { client } = await setup();
    expect(client.options.pushBatchSize).toBe(100);
  });
});

describe("delete-modify strategies through push", () => {
  /**
   * @param onConflict - the strategy
   * @returns a replica holding a synced "a" with a change event log
   */
  async function synced(onConflict: OfflineClientOptions["onConflict"]) {
    const ctx = await setup({ onConflict });
    ctx.server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    await ctx.client.sync();
    const events: any[] = [];
    ctx.client.on("change", e => events.push([e.origin, e.object?.title ?? null]));
    return { ...ctx, events };
  }

  it("server-wins accepts a server delete of a locally edited object", async () => {
    const { server, client, tasks, storage, events } = await synced("server-wins");
    await tasks.patch("a", { title: "mine" });
    server.serverWrite("App/Task", "a", null);
    await client.sync();
    expect(server.received).toHaveLength(1);
    expect(await storage.getRecord("App/Task|a")).toBeUndefined();
    expect(events).toEqual([
      ["local", "mine"],
      ["remote", null]
    ]);
  });

  it("client-wins re-creates a server-deleted object", async () => {
    const { server, client, tasks, storage } = await synced("client-wins");
    await tasks.patch("a", { title: "mine" });
    server.serverWrite("App/Task", "a", null);
    await client.sync();
    expect(server.received.map(r => [r.mutations[0].op, r.mutations[0].baseRev])).toEqual([
      ["patch", 1],
      ["create", 0]
    ]);
    expect(server.objects.get("App/Task|a")?.object.title).toBe("mine");
    expect((await storage.getRecord("App/Task|a"))?.state).toBe("synced");
    expect(await client.conflicts()).toEqual([]);
  });

  it("client-wins keeps a local delete over a server edit", async () => {
    const { server, client, tasks, storage } = await synced("client-wins");
    await tasks.delete("a");
    server.serverWrite("App/Task", "a", { uuid: "a", title: "theirs", archived: false });
    await client.sync();
    expect(server.received.map(r => [r.mutations[0].op, r.mutations[0].baseRev])).toEqual([
      ["delete", 1],
      ["delete", 2]
    ]);
    expect(server.objects.has("App/Task|a")).toBe(false);
    expect(await storage.getRecord("App/Task|a")).toBeUndefined();
  });

  it("a local delete answered by a conflict on an already deleted object forgets the record", async () => {
    const { server, client, tasks, storage, events } = await synced("manual");
    await tasks.delete("a");
    const push = server.push.bind(server);
    server.push = async req => {
      server.push = push;
      server.received.push(structuredClone(req));
      // The object was deleted on the server meanwhile, and the server reports it as a conflict
      server.serverWrite("App/Task", "a", null);
      return {
        results: req.mutations.map(m => ({ mutationId: m.mutationId, status: "conflict", rev: 0, object: null }))
      };
    };
    await client.sync();
    expect(server.received).toHaveLength(1);
    expect(await storage.getRecord("App/Task|a")).toBeUndefined();
    expect(await client.conflicts()).toEqual([]);
    expect(events).toEqual([
      ["local", null],
      ["remote", null]
    ]);
  });

  it("server-wins drops a local delete when the server edited the object", async () => {
    const { server, client, tasks, storage, events } = await synced("server-wins");
    await tasks.delete("a");
    server.serverWrite("App/Task", "a", { uuid: "a", title: "theirs", archived: false });
    await client.sync();
    expect(server.received).toHaveLength(1);
    expect((await storage.getRecord("App/Task|a"))?.state).toBe("synced");
    expect((await tasks.get("a")).title).toBe("theirs");
    expect(events).toEqual([
      ["local", null],
      ["remote", "theirs"]
    ]);
  });

  it("a new server value rebases an open conflict on its original ancestor", async () => {
    const { server, client, tasks } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", body: "1", archived: false });
    await client.sync();
    await tasks.patch("a", { title: "mine" });
    server.serverWrite("App/Task", "a", { uuid: "a", title: "theirs", body: "1", archived: false });
    await client.sync();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "theirs2", body: "2", archived: false });
    await client.sync();
    const [open] = await client.conflicts();
    expect(open.ancestor.title).toBe("A");
    expect(open.ours.title).toBe("mine");
    expect(open.theirs).toMatchObject({ title: "theirs2", body: "2" });
    expect(open.result.conflicts.map(c => c.path)).toEqual(["/title"]);
    await client.resolve(open.ref, new Map([["/title", { choose: "ours" }]]));
    await client.sync();
    expect(server.objects.get("App/Task|a")?.object).toMatchObject({ title: "mine", body: "2" });
  });
});

describe("push settle edge cases", () => {
  /**
   * @returns a synced task "a"
   */
  async function synced() {
    const ctx = await setup();
    ctx.server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    await ctx.client.sync();
    return ctx;
  }

  it("ignores results for unknown mutation ids", async () => {
    const { server, client, tasks, storage } = await synced();
    await tasks.patch("a", { title: "B" });
    const push = server.push.bind(server);
    server.push = async req => {
      const res = await push(req);
      res.results.unshift({ mutationId: "ghost", status: "ok", rev: 9 });
      return res;
    };
    await client.sync();
    expect((await storage.getRecord("App/Task|a"))?.state).toBe("synced");
    expect(server.objects.get("App/Task|a")?.object.title).toBe("B");
  });

  it("an ok answer without the object settles on the sent value", async () => {
    const { server, client, tasks, storage } = await synced();
    await tasks.patch("a", { title: "B" });
    const push = server.push.bind(server);
    server.push = async req => {
      const res = await push(req);
      for (const result of res.results) delete (result as any).object;
      return res;
    };
    await client.sync();
    const record = (await storage.getRecord("App/Task|a"))!;
    expect(record.state).toBe("synced");
    expect(record.baseRev).toBe(2);
    expect(record.base).toEqual({ uuid: "a", title: "B", archived: false });
    expect(record.sent).toBeUndefined();
  });

  it("an in-flight edit equal to the server answer settles synced", async () => {
    const { server, client, tasks, storage } = await synced();
    await tasks.patch("a", { title: "B" });
    const push = server.push.bind(server);
    server.push = async req => {
      server.push = push;
      // The app sets the field the server computes during the write as well
      await tasks.patch("a", { done: true });
      const res = await push(req);
      const stored = server.objects.get("App/Task|a")!;
      stored.object.done = true;
      for (const result of res.results) (result as any).object = structuredClone(stored.object);
      return res;
    };
    await client.sync();
    expect((await storage.getRecord("App/Task|a"))?.state).toBe("synced");
    expect(await tasks.get("a")).toMatchObject({ title: "B", done: true });
    await client.sync();
    expect(server.received).toHaveLength(1);
  });

  it("a record removed from storage during its create push is deleted on the server", async () => {
    const { server, client, tasks, storage } = await setup();
    const t = await tasks.create({ title: "x", archived: false });
    const id = `App/Task|${t.uuid}`;
    const push = server.push.bind(server);
    server.push = async req => {
      server.push = push;
      // Another tab cleaned the store while the create was in flight; this server answers without the object
      await storage.deleteRecords([id]);
      const res = await push(req);
      for (const result of res.results) delete (result as any).object;
      return res;
    };
    await client.sync();
    expect(server.received.map(r => [r.mutations[0].op, r.mutations[0].baseRev])).toEqual([
      ["create", 0],
      ["delete", 1]
    ]);
    expect(server.objects.has(id)).toBe(false);
    expect(await storage.getRecord(id)).toBeUndefined();
  });

  it("a record removed from storage during its patch push is left to the next pull", async () => {
    const { server, client, tasks, storage } = await synced();
    await tasks.patch("a", { title: "B" });
    const push = server.push.bind(server);
    server.push = async req => {
      server.push = push;
      await storage.deleteRecords(["App/Task|a"]);
      return push(req);
    };
    await client.sync();
    // The patch was applied, nothing else is pushed, the pull brings the server value back
    expect(server.received).toHaveLength(1);
    expect(server.objects.get("App/Task|a")?.object.title).toBe("B");
    const record = (await storage.getRecord("App/Task|a"))!;
    expect(record.state).toBe("synced");
    expect(record.current.title).toBe("B");
  });

  it("a pull re-delivering the same revision leaves a dirty record alone", async () => {
    const { server, client, tasks, storage } = await synced();
    await tasks.patch("a", { title: "mine" });
    const events: any[] = [];
    client.on("change", e => events.push(e));
    // The push is refused, the pull replays the log from the start: "a" comes back at the known revision
    server.failNext(Object.assign(new Error("read-only"), { status: 403 }));
    await storage.setMeta("cursor", "0");
    await expect(client.sync()).rejects.toThrow(/read-only/);
    const record = (await storage.getRecord("App/Task|a"))!;
    expect(record.state).toBe("dirty");
    expect(record.current.title).toBe("mine");
    expect(events).toEqual([]);
  });

  it("a never-sent create is kept when its response names it", async () => {
    // A conflict answer never carries an object the strategy could not handle
    const { server, client, tasks, storage } = await setup({ onConflict: "server-wins" });
    server.serverWrite("App/Task", "k", { uuid: "k", title: "server", archived: false });
    await tasks.create({ uuid: "k", title: "mine", archived: false });
    await client.sync();
    expect((await storage.getRecord("App/Task|k"))?.state).toBe("synced");
    expect((await tasks.get("k")).title).toBe("server");
  });
});

describe("pull paging and scopes", () => {
  it("pulls every page when the server has more", async () => {
    const requests: any[] = [];
    const pages = [
      {
        upserts: [{ ref: { model: "App/Task", key: "a" }, rev: 1, object: { uuid: "a", title: "A" } }],
        evicts: [],
        cursor: "1",
        hasMore: true
      },
      {
        upserts: [{ ref: { model: "App/Task", key: "b" }, rev: 1, object: { uuid: "b", title: "B" } }],
        evicts: [{ model: "App/Task", key: "zzz" }],
        cursor: "2",
        hasMore: false
      }
    ];
    const storage = new MemoryStorage();
    const client = new OfflineClient({
      storage,
      scopes: [{ model: "App/Task" }],
      syncInterval: 0,
      transport: {
        pull: async req => {
          requests.push(req.cursor);
          return pages.shift()!;
        },
        push: async () => ({ results: [] }),
        snapshot: async () => ({ objects: [] })
      }
    });
    await client.sync();
    expect(requests).toEqual([undefined, "1"]);
    expect((await client.collection("App/Task").query()).map(t => t.uuid)).toEqual(["a", "b"]);
    expect(await storage.getMeta("cursor")).toBe("2");
  });

  it("a client without scopes neither pulls nor pushes", async () => {
    const { server, client, tasks } = await setup({ scopes: [] });
    await client.sync();
    expect(server.pullCalls).toBe(0);
    await tasks.create({ title: "local only", archived: false });
    await client.sync();
    expect(server.received).toHaveLength(1);
    expect(server.pullCalls).toBe(0);
  });

  it("setScopes during the snapshot of a resync is not undone", async () => {
    const { server, client, tasks, storage } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    const snapshot = server.snapshot.bind(server);
    server.snapshot = async req => {
      server.snapshot = snapshot;
      const res = await snapshot(req);
      await client.setScopes([{ model: "App/Task", query: "archived = TRUE" }]);
      return res;
    };
    await client.sync();
    expect(await storage.getMeta("cursor")).toBeUndefined();
    server.serverWrite("App/Task", "z", { uuid: "z", title: "Z", archived: true });
    await client.sync();
    expect((await tasks.query()).map(t => t.uuid)).toEqual(["z"]);
  });

  it("setScopes while a page is applied is not undone", async () => {
    const { server, client, tasks, storage } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    await client.sync();
    server.serverWrite("App/Task", "b", { uuid: "b", title: "B", archived: false });
    const put = storage.putRecords.bind(storage);
    storage.putRecords = async records => {
      storage.putRecords = put;
      await put(records);
      await client.setScopes([{ model: "App/Task", query: "archived = TRUE" }]);
    };
    await client.sync();
    expect(await storage.getMeta("cursor")).toBeUndefined();
    server.serverWrite("App/Task", "z", { uuid: "z", title: "Z", archived: true });
    await client.sync();
    expect((await tasks.query()).map(t => t.uuid)).toEqual(["z"]);
  });

  it("a replica synced before its scopes were recorded is resynced", async () => {
    const { server, client, tasks, storage } = await setup();
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    await client.sync();
    // Written by an older client version: a cursor but no syncedScopes
    await storage.setMeta("syncedScopes", undefined);
    const cursors: any[] = [];
    const pull = server.pull.bind(server);
    server.pull = async req => {
      cursors.push(req.cursor);
      return pull(req);
    };
    server.serverWrite("App/Task", "b", { uuid: "b", title: "B", archived: false });
    await client.sync();
    expect(cursors[0]).toBeUndefined();
    expect((await tasks.query()).map(t => t.uuid).sort()).toEqual(["a", "b"]);
    expect(await storage.getMeta("syncedScopes")).toEqual(SCOPES);
  });
});

describe("client API", () => {
  /**
   * @param options - client overrides
   * @returns a replica with a synced "a" edited locally while the server deleted it, conflict open
   */
  async function serverDeleted(options: Partial<OfflineClientOptions> = {}) {
    const ctx = await setup(options);
    ctx.server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    await ctx.client.sync();
    await ctx.tasks.patch("a", { title: "mine" });
    ctx.server.serverWrite("App/Task", "a", null);
    await ctx.client.sync();
    const [open] = await ctx.client.conflicts();
    expect(open.theirs).toBeNull();
    return { ...ctx, open };
  }

  it("resolve needs an open conflict", async () => {
    const { client, tasks } = await setup();
    await tasks.create({ uuid: "a", title: "x", archived: false });
    await expect(client.resolve({ model: "App/Task", key: "a" }, new Map())).rejects.toThrow(/No open conflict/);
    await expect(client.resolve({ model: "App/Task", key: "nope" }, new Map())).rejects.toThrow(/No open conflict/);
  });

  it("resolve accepting a server delete removes the record", async () => {
    const { client, tasks, storage, open } = await serverDeleted();
    const events: any[] = [];
    client.on("change", e => events.push([e.origin, e.object]));
    await client.resolve(open.ref, new Map([["", { choose: "theirs" }]]));
    expect(await storage.getRecord("App/Task|a")).toBeUndefined();
    expect(await tasks.get("a")).toBeUndefined();
    expect(events).toEqual([["local", null]]);
  });

  it("resolve with a typed value re-creates the object", async () => {
    const { server, client, tasks, open } = await serverDeleted();
    await client.resolve(open.ref, new Map([["", { value: { uuid: "a", title: "typed", archived: false } }]]));
    expect((await tasks.get("a")).title).toBe("typed");
    await client.sync();
    expect(server.objects.get("App/Task|a")?.object.title).toBe("typed");
    expect(server.received.at(-1)!.mutations[0].op).toBe("create");
  });

  it("discard of an unknown object is a no-op", async () => {
    const { client } = await setup();
    const events: any[] = [];
    client.on("change", e => events.push(e));
    await client.discard({ model: "App/Task", key: "nope" });
    expect(events).toEqual([]);
  });

  it("applyConflictStrategy stores a rebased record through the strategy", async () => {
    const { client, storage, tasks } = await setup({ onConflict: "server-wins" });
    const events: any[] = [];
    client.on("change", e => events.push([e.origin, e.object?.title]));
    const record: LocalRecord = {
      id: "App/Task|a",
      ref: { model: "App/Task", key: "a" },
      base: { uuid: "a", title: "A" },
      baseRev: 1,
      current: { uuid: "a", title: "mine" },
      state: "dirty"
    };
    await storage.putRecords([record]);
    const out = await client.applyConflictStrategy(rebase(record, { uuid: "a", title: "theirs" }, 2, {}));
    expect(out?.state).toBe("synced");
    expect((await tasks.get("a")).title).toBe("theirs");
    expect(events).toEqual([["remote", "theirs"]]);
    expect(await client.applyConflictStrategy(null)).toBeNull();
    expect(await client.conflicts()).toEqual([]);
  });

  it("concurrent sync calls share one run and run once more", async () => {
    const { server, client } = await setup();
    await client.sync();
    const before = server.pullCalls;
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const pull = server.pull.bind(server);
    server.pull = async req => {
      server.pull = pull;
      await gate;
      return pull(req);
    };
    const first = client.sync();
    const second = client.sync();
    expect(second).toBe(first);
    release();
    await first;
    // The run in progress, then one more for the call that joined it
    expect(server.pullCalls).toBe(before + 2);
    await client.sync();
    expect(server.pullCalls).toBe(before + 3);
  });

  it("a strategy that keeps losing to local edits leaves the conflict open", async () => {
    let calls = 0;
    const { server, client, tasks, storage } = await setup({
      onConflict: async info => {
        calls++;
        await tasks.patch("a", { body: `edit${calls}` });
        return new Map(info.result.conflicts.map(c => [c.path, { choose: "theirs" as const }]));
      }
    });
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", body: "0", archived: false });
    await client.sync();
    await tasks.patch("a", { title: "mine" });
    server.serverWrite("App/Task", "a", { uuid: "a", title: "theirs", body: "0", archived: false });
    const conflicts: any[] = [];
    client.on("conflict", c => conflicts.push(c.ours.body));
    await client.sync();
    expect(calls).toBe(3);
    expect(conflicts).toEqual(["edit3"]);
    const record = (await storage.getRecord("App/Task|a"))!;
    expect(record.state).toBe("conflict");
    expect(record.current).toMatchObject({ title: "mine", body: "edit3" });
    expect(record.base.title).toBe("theirs");
  });

  for (const [name, stored, theirs] of [
    ["a new object", false, { uuid: "a", title: "theirs", body: "0", archived: false }],
    ["an object deleted on the server", true, null]
  ] as [string, boolean, any][]) {
    it(`a delete after the last answer of the strategy is kept: ${name}`, async () => {
      let calls = 0;
      let deleted: Promise<void> | undefined;
      const { server, client, tasks, storage } = await setup({
        onConflict: async info => {
          if (++calls <= 3) await tasks.patch("a", { body: `edit${calls}` });
          if (calls === 3) {
            // Asked while the client compares the record with the answer: it runs right after
            const getRecord = storage.getRecord.bind(storage);
            storage.getRecord = id => {
              storage.getRecord = getRecord;
              deleted = tasks.delete("a");
              return getRecord(id);
            };
          }
          return new Map(info.result.conflicts.map(c => [c.path, { choose: "ours" as const }]));
        }
      });
      if (stored) {
        server.serverWrite("App/Task", "a", { uuid: "a", title: "A", body: "0", archived: false });
        await client.sync();
        await tasks.patch("a", { title: "mine" });
      } else {
        await tasks.create({ uuid: "a", title: "mine", body: "0", archived: false });
      }
      server.serverWrite("App/Task", "a", theirs);
      await client.sync();
      await deleted;
      expect(calls).toBe(3);
      expect(server.objects.get("App/Task|a")?.object ?? null).toEqual(theirs);
      expect((await storage.getRecord("App/Task|a"))?.current ?? null).toEqual(theirs);
      expect(await storage.scanPending()).toEqual([]);
    });
  }

  it("a change discarded while the server answers with a conflict stays discarded", async () => {
    let calls = 0;
    const { server, client, tasks } = await setup({
      onConflict: async () => {
        calls++;
        return "defer";
      }
    });
    server.serverWrite("App/Task", "a", { uuid: "a", title: "A", archived: false });
    await client.sync();
    await tasks.patch("a", { title: "mine" });
    server.serverWrite("App/Task", "a", { uuid: "a", title: "theirs", archived: false });
    const push = server.push.bind(server);
    server.push = async req => {
      const answer = await push(req);
      await client.discard({ model: "App/Task", key: "a" });
      return answer;
    };
    await client.sync();
    expect(calls).toBe(0);
    expect((await tasks.get("a")).title).toBe("theirs");
    expect(await client.storage.scanPending()).toEqual([]);
  });
});

describe("pull cursor", () => {
  it("never sends a null cursor", async () => {
    const { server, client } = await setup();
    const requests: any[] = [];
    const pull = server.pull.bind(server);
    server.pull = async req => {
      requests.push(req);
      return pull(req);
    };
    await client.sync();
    expect(requests[0].cursor).toBeUndefined();
  });
});
