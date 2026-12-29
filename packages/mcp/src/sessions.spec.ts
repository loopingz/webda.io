import { suite, test } from "@webda/test";
import * as assert from "assert";
import { McpSessionManager } from "./sessions.js";

const entry = (id: string, closed: string[]) => ({
  id,
  userId: "u",
  lastSeen: 0,
  server: { close: async () => void closed.push(`server:${id}`) } as any,
  transport: { close: async () => void closed.push(`transport:${id}`) }
});

@suite
class McpSessionManagerTest {
  @test
  async touchesAndEvictsIdleSessions() {
    let now = 1000;
    const closed: string[] = [];
    const manager = new McpSessionManager(
      () => 500,
      () => now
    );
    manager.add(entry("a", closed));
    manager.add(entry("b", closed));
    now = 1400;
    manager.touch(manager.get("a")!);
    assert.ok(manager.get("b")); // Finding a session is not an activity
    now = 1600;
    assert.strictEqual(await manager.evictIdle(), 1);
    assert.deepStrictEqual(
      manager.all().map(e => e.id),
      ["a"]
    );
    assert.deepStrictEqual(closed, ["transport:b", "server:b"]);
  }

  @test
  async evictsTheLeastRecentlyUsedSession() {
    let now = 1000;
    const closed: string[] = [];
    const manager = new McpSessionManager(
      () => 10_000,
      () => now
    );
    manager.add(entry("a", closed));
    now = 1100;
    manager.add(entry("b", closed));
    now = 1200;
    manager.add(entry("c", closed));
    now = 1300;
    manager.touch(manager.get("a")!); // a is now the most recently used
    assert.strictEqual(await manager.evictOldest(), "b");
    assert.deepStrictEqual(
      manager.all().map(e => e.id),
      ["a", "c"]
    );
    assert.deepStrictEqual(closed, ["transport:b", "server:b"]);
    await manager.closeAll();
    assert.strictEqual(await manager.evictOldest(), undefined);
  }

  @test
  async closesAll() {
    const closed: string[] = [];
    const manager = new McpSessionManager(() => 500);
    manager.add(entry("a", closed));
    await manager.closeAll();
    assert.strictEqual(manager.all().length, 0);
    assert.deepStrictEqual(closed, ["transport:a", "server:a"]);
  }

  @test
  async protectsAuthenticatedSessionsFromAnonymousEviction() {
    let now = 1000;
    const closed: string[] = [];
    const manager = new McpSessionManager(
      () => 10_000,
      () => now
    );
    manager.add(entry("auth-1", closed));
    assert.strictEqual(await manager.evictOldest(false), undefined);
    assert.strictEqual(manager.all().length, 1);

    now = 1100;
    manager.add({ ...entry("anon-1", closed), userId: undefined });
    assert.strictEqual(await manager.evictOldest(false), "anon-1");
    assert.deepStrictEqual(
      manager.all().map(e => e.id),
      ["auth-1"]
    );
  }

  @test
  async logsWarningWhenClosingSessionFails() {
    const manager = new McpSessionManager(() => 500);
    manager.add({
      id: "broken",
      lastSeen: 1000,
      transport: {
        close: async () => {
          throw new Error("transport close error");
        }
      } as any,
      server: { close: async () => {} } as any
    });
    await manager.closeAll();
    assert.strictEqual(manager.all().length, 0);
  }
}
