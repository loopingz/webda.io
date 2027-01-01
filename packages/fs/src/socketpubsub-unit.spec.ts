import { runWithInstanceStorage } from "@webda/core";
import { suite, test } from "@webda/test";
import * as assert from "assert";
import { EventEmitter } from "events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import fsMutable from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "os";
import { join } from "path";
import { vi } from "vitest";
import { makeFrameReader, SocketPubSubParameters, SocketPubSubService } from "./socketpubsub.service.js";

const inProcessBrokers = new Map<string, { onConnection: (s: any) => void; clients: Set<any> }>();

vi.mock("net", async importOriginal => {
  const actual = await importOriginal<typeof import("net")>();
  return {
    ...actual,
    createServer: (onConnection?: (socket: any) => void) => {
      const server = actual.createServer(onConnection);
      const origListen = server.listen.bind(server);
      let boundPath: string | undefined;
      (server as any).listen = (path: any, cb?: () => void) => {
        if (typeof path === "string" && onConnection) {
          boundPath = path;
          inProcessBrokers.set(path, { onConnection, clients: new Set() });
        }
        return origListen(path, cb);
      };
      const origClose = server.close.bind(server);
      (server as any).close = (cb?: (err?: Error) => void) => {
        if (boundPath) {
          const entry = inProcessBrokers.get(boundPath);
          inProcessBrokers.delete(boundPath);
          if (entry) {
            for (const c of entry.clients) c.destroy();
          }
        }
        return origClose(cb);
      };
      return server;
    },
    createConnection: (path: string) => {
      const realSock = actual.createConnection(path);
      const origOnce = realSock.once.bind(realSock);
      (realSock as any).once = (event: string, listener: (...args: any[]) => void) => {
        if (event === "error") {
          return origOnce("error", (err: NodeJS.ErrnoException) => {
            if (err.code === "EPERM" && inProcessBrokers.has(path)) {
              const broker = inProcessBrokers.get(path)!;
              const serverSide: any = new EventEmitter();
              serverSide.write = (chunk: Buffer) => clientSide.emit("data", chunk);
              serverSide.destroy = () => {
                serverSide.emit("close");
                clientSide.emit("close");
              };
              const clientSide: any = realSock;
              clientSide.write = (chunk: Buffer) => serverSide.emit("data", chunk);
              clientSide.destroy = () => {
                broker.clients.delete(clientSide);
                serverSide.emit("close");
                clientSide.emit("close");
              };
              broker.clients.add(clientSide);
              broker.onConnection(serverSide);
              clientSide.emit("connect");
              return;
            }
            if (err.code === "EPERM" && !existsSync(path)) {
              err.code = "ENOENT";
            } else if (err.code === "EPERM" && existsSync(path)) {
              err.code = "ECONNREFUSED";
            }
            listener(err);
          });
        }
        return origOnce(event, listener);
      };
      return realSock;
    }
  };
});

/**
 * Wait for `predicate()` to return true, polling every `intervalMs` for up
 * to `timeoutMs`. Throws if the deadline is reached.
 * @param predicate - condition to wait for
 * @param timeoutMs - maximum total wait
 * @param intervalMs - poll interval
 */
async function waitFor(predicate: () => boolean, timeoutMs = 1000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
}

@suite
class SocketPubSubUnitTest {
  tmpDir!: string;
  socketPath!: string;
  services: SocketPubSubService[] = [];

  beforeEach() {
    this.tmpDir = mkdtempSync(join(tmpdir(), "socket-pubsub-"));
    this.socketPath = join(this.tmpDir, "channel.sock");
    this.services = [];
  }

  async afterEach() {
    for (const s of this.services) {
      try {
        await s.stop();
      } catch {
        /* already stopped */
      }
    }
    rmSync(this.tmpDir, { recursive: true, force: true });
  }

  /**
   * Construct + init a fresh SocketPubSub peer pointing at the shared
   * socket. The first peer becomes broker; subsequent peers connect as
   * clients. Bypasses the full Webda bootstrap (no resolve()) so the
   * service runs without a Core context — metrics are accessed via
   * optional chaining and silently no-op.
   * @param name - service name (must be unique within a test)
   * @returns the initialized service
   */
  async makePeer(name: string): Promise<SocketPubSubService> {
    const params = new SocketPubSubParameters().load({ path: this.socketPath, reconnectDelay: 50 });
    const service = new SocketPubSubService(name, params);
    await service.init();
    this.services.push(service);
    return service;
  }

  @test
  async brokerBindsTheSocketFile() {
    await this.makePeer("broker");
    assert.ok(existsSync(this.socketPath), "broker should create the socket file");
  }

  @test
  async brokerToClientFanout() {
    const broker = await this.makePeer("broker");
    const client = await this.makePeer("client");

    const received: string[] = [];
    const sub = client.consume(async (msg: string) => {
      received.push(msg);
    });

    await broker.sendMessage("hello");
    await broker.sendMessage("world");
    await waitFor(() => received.length >= 2);
    assert.deepStrictEqual(received, ["hello", "world"]);
    sub.cancel();
    await client.stop();
  }

  @test
  async clientToBrokerFanout() {
    const broker = await this.makePeer("broker");
    const client = await this.makePeer("client");

    const received: string[] = [];
    const sub = broker.consume(async (msg: string) => {
      received.push(msg);
    });

    await client.sendMessage("from-client");
    await waitFor(() => received.length >= 1);
    assert.deepStrictEqual(received, ["from-client"]);
    sub.cancel();
  }

  @test
  async multiSubscriberFanout() {
    const broker = await this.makePeer("broker");
    const c1 = await this.makePeer("c1");
    const c2 = await this.makePeer("c2");
    const c3 = await this.makePeer("c3");

    const received: Record<string, number[]> = { c1: [], c2: [], c3: [] };
    const subs = [
      c1.consume(async (n: number) => {
        received.c1.push(n);
      }),
      c2.consume(async (n: number) => {
        received.c2.push(n);
      }),
      c3.consume(async (n: number) => {
        received.c3.push(n);
      })
    ];

    for (let i = 0; i < 5; i++) await broker.sendMessage(i);
    await waitFor(() => received.c1.length >= 5 && received.c2.length >= 5 && received.c3.length >= 5);

    assert.deepStrictEqual(received.c1, [0, 1, 2, 3, 4]);
    assert.deepStrictEqual(received.c2, [0, 1, 2, 3, 4]);
    assert.deepStrictEqual(received.c3, [0, 1, 2, 3, 4]);
    subs.forEach(s => s.cancel());
  }

  @test
  async publisherSeesItsOwnMessages() {
    const broker = await this.makePeer("broker");

    const received: string[] = [];
    const sub = broker.consume(async (msg: string) => {
      received.push(msg);
    });

    await broker.sendMessage("self");
    await waitFor(() => received.length >= 1);
    assert.deepStrictEqual(received, ["self"]);
    sub.cancel();
  }

  @test
  async clientReceivesItsOwnMessages() {
    await this.makePeer("broker");
    const client = await this.makePeer("client");

    const received: string[] = [];
    const sub = client.consume(async (msg: string) => {
      received.push(msg);
    });

    await client.sendMessage("client-self");
    await waitFor(() => received.length >= 1);
    assert.deepStrictEqual(received, ["client-self"]);
    sub.cancel();
  }

  @test
  async cancelStopsDeliveringMessages() {
    const broker = await this.makePeer("broker");
    const client = await this.makePeer("client");

    const received: string[] = [];
    const sub = client.consume(async (msg: string) => {
      received.push(msg);
    });

    await broker.sendMessage("first");
    await waitFor(() => received.length >= 1);
    sub.cancel();

    await broker.sendMessage("after-cancel");
    // Give the message time to fully traverse without being delivered.
    await new Promise(r => setTimeout(r, 50));
    assert.deepStrictEqual(received, ["first"]);
  }

  @test
  async errorsInOneCallbackDoNotBreakOthers() {
    const broker = await this.makePeer("broker");

    const ok: string[] = [];
    const subBad = broker.consume(async () => {
      throw new Error("boom");
    });
    const subGood = broker.consume(async (msg: string) => {
      ok.push(msg);
    });

    await broker.sendMessage("survives");
    await waitFor(() => ok.length >= 1);
    assert.deepStrictEqual(ok, ["survives"]);
    subBad.cancel();
    subGood.cancel();
  }

  @test
  async eventPrototypeRehydratesPlainJson() {
    class Wrapped {
      value!: string;
      shout(): string {
        return this.value.toUpperCase();
      }
    }
    const broker = await this.makePeer("broker");
    const received: Wrapped[] = [];
    const sub = broker.consume(async (msg: Wrapped) => {
      received.push(msg);
    }, Wrapped);

    await broker.sendMessage({ value: "hi" } as any);
    await waitFor(() => received.length >= 1);
    assert.ok(received[0] instanceof Wrapped);
    assert.strictEqual(received[0].shout(), "HI");
    sub.cancel();
  }

  @test
  async sizeAlwaysReturnsZero() {
    const broker = await this.makePeer("broker");
    assert.strictEqual(await broker.size(), 0);
    await broker.sendMessage("x");
    assert.strictEqual(await broker.size(), 0);
  }

  @test
  async sendingBeforeConnectThrows() {
    const params = new SocketPubSubParameters().load({ path: this.socketPath, reconnectDelay: 50 });
    const orphan = new SocketPubSubService("orphan", params);
    // Skip init() so neither server nor clientSocket is set.
    await assert.rejects(() => orphan.sendMessage("nope"), /not connected/);
  }

  @test
  async surviveBrokerDeathClientTakesOver() {
    const broker = await this.makePeer("broker");
    const client = await this.makePeer("client");

    const received: string[] = [];
    const sub = client.consume(async (msg: string) => {
      received.push(msg);
    });

    let missed = 0;
    client.on("PubSub.MessagesMissed", () => void missed++);

    assert.ok(broker.isConnected() && client.isConnected());

    // Verify normal operation first.
    await broker.sendMessage("before-death");
    await waitFor(() => received.length >= 1);

    // Kill the broker. The client's broker socket closes, triggering a
    // reconnect via handleBrokerDisconnect. With no other peer alive, the
    // client wins the bind race and becomes the new broker.
    await broker.stop();
    this.services = this.services.filter(s => s !== broker);

    // Wait for client to take over the bind.
    await waitFor(() => existsSync(this.socketPath), 1500);

    // Now the (formerly client) peer publishes — and as the new broker, it
    // also dispatches to its own callbacks.
    await client.sendMessage("after-takeover");
    await waitFor(() => received.length >= 2, 1500);
    assert.deepStrictEqual(received, ["before-death", "after-takeover"]);
    assert.strictEqual(missed, 1);
    sub.cancel();
  }

  @test
  async aFailedReconnectionReportsNoInterruption() {
    const peer = await this.makePeer("broker");
    let missed = 0;
    let attempts = 0;
    peer.on("PubSub.MessagesMissed", () => void missed++);
    (peer as any).connect = async () => {
      attempts++;
      throw new Error("cannot bind");
    };
    (peer as any).handleBrokerDisconnect();
    await waitFor(() => attempts === 1);
    assert.ok(peer.isConnected(), "still the broker");
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(missed, 0);
  }

  @test
  rejectsOversizedFrame() {
    const reader = makeFrameReader(() => {});
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(32 * 1024 * 1024, 0);
    assert.throws(() => reader(header), /Frame size exceeds maximum allowed/);
    const errors: Error[] = [];
    const callbackReader = makeFrameReader(
      () => {},
      err => errors.push(err)
    );
    callbackReader(header);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0].message, /Frame size exceeds maximum allowed/);
  }

  @test
  frameSplitAcrossChunks() {
    const frames: string[] = [];
    const reader = makeFrameReader(b => frames.push(b.toString()));
    const f1 = Buffer.allocUnsafe(9);
    f1.writeUInt32BE(5, 0);
    f1.write("hello", 4);
    const f2 = Buffer.allocUnsafe(9);
    f2.writeUInt32BE(5, 0);
    f2.write("world", 4);
    // Less than 4 bytes buffered first (hits totalLength < 4 early return)
    reader(f1.subarray(0, 2));
    assert.deepStrictEqual(frames, []);
    // Second partial chunk brings length >= 4 while payload still incomplete (hits chunks.length > 1 with offset === 0)
    reader(f1.subarray(2, 6));
    assert.deepStrictEqual(frames, []);
    // Complete f1 plus partial f2 in a single chunk (hits offset > 0 remainder copy)
    reader(Buffer.concat([f1.subarray(6), f2.subarray(0, 6)]));
    assert.deepStrictEqual(frames, ["hello"]);
    reader(f2.subarray(6));
    assert.deepStrictEqual(frames, ["hello", "world"]);
    // Single chunk >= 4 bytes with incomplete payload (hits offset === 0 && chunks.length === 1)
    const singleFrames: string[] = [];
    const singleReader = makeFrameReader(b => singleFrames.push(b.toString()));
    singleReader(f1.subarray(0, 6));
    assert.deepStrictEqual(singleFrames, []);
    singleReader(f1.subarray(6));
    assert.deepStrictEqual(singleFrames, ["hello"]);
  }

  @test
  async brokerCreatesMissingSocketFolder() {
    this.socketPath = join(this.tmpDir, "nested", "deeper", "channel.sock");
    await this.makePeer("broker");
    assert.ok(existsSync(this.socketPath), "broker should create the folder and the socket file");
  }

  @test
  async noReconnectOnceStopped() {
    const params = new SocketPubSubParameters().load({ path: this.socketPath, reconnectDelay: 10 });
    const svc = new SocketPubSubService("stopped", params);
    let connects = 0;
    (svc as any).connect = async () => {
      connects++;
    };
    // Calling disconnect twice replaces the pending timer; stopped while scheduled cancels it
    (svc as any).handleBrokerDisconnect();
    (svc as any).handleBrokerDisconnect();
    await svc.stop();
    await new Promise(r => setTimeout(r, 150));
    assert.strictEqual(connects, 0);
    // Nor scheduled at all after the stop
    (svc as any).handleBrokerDisconnect();
    await new Promise(r => setTimeout(r, 150));
    assert.strictEqual(connects, 0);
  }

  @test
  async connectEdgeCasesAndInvalidJsonFrame() {
    const params = new SocketPubSubParameters().load({ path: this.socketPath, reconnectDelay: 50 });
    const svc = new SocketPubSubService("edge", params);

    // 1. dispatchToCallbacks with invalid JSON frame
    (svc as any).dispatchToCallbacks(Buffer.from("{not valid json"));

    // 2. connect() when connectAsClient throws non-ENOENT/ECONNREFUSED
    (svc as any).connectAsClient = async () => {
      throw Object.assign(new Error("perm"), { code: "EACCES" });
    };
    await assert.rejects(() => (svc as any).connect(), /perm/);

    // 3. connect() when stale socket file exists, connectAsClient fails with ECONNREFUSED, and bindAsBroker fails with EADDRINUSE then succeeds as client
    const { writeFileSync } = await import("fs");
    writeFileSync(this.socketPath, "stale");
    let clientCalls = 0;
    (svc as any).connectAsClient = async () => {
      clientCalls++;
      if (clientCalls === 1) {
        throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      }
    };
    (svc as any).bindAsBroker = async () => {
      throw Object.assign(new Error("inuse"), { code: "EADDRINUSE" });
    };
    await (svc as any).connect();
    assert.strictEqual(clientCalls, 2);

    // 4. connect() when bindAsBroker throws non-EADDRINUSE
    (svc as any).connectAsClient = async () => {
      throw Object.assign(new Error("noent"), { code: "ENOENT" });
    };
    (svc as any).bindAsBroker = async () => {
      throw Object.assign(new Error("bind fail"), { code: "EACCES" });
    };
    await assert.rejects(() => (svc as any).connect(), /bind fail/);
  }

  @test
  async aMessageOnlyFillsTheData() {
    class Order {
      id!: string;
      isValid() {
        return true;
      }
    }
    const broker = await this.makePeer("broker");
    const client = await this.makePeer("client");
    const received: any[] = [];
    const sub = broker.consume(async (msg: any) => {
      received.push(msg);
    }, Order);
    await client.sendMessage(JSON.parse('{"id":"o1","__proto__":{"admin":true},"isValid":"no"}'));
    await waitFor(() => received.length >= 1);
    assert.ok(received[0] instanceof Order);
    assert.deepStrictEqual(
      [received[0].id, (received[0] as any).admin, received[0].isValid()],
      ["o1", undefined, true]
    );
    sub.cancel();
  }

  @test
  async oversizedFrameDropsPeerAndClientAndUnlinksStaleSocket() {
    const broker = await this.makePeer("broker");
    const client = await this.makePeer("client");
    const badHeader = Buffer.allocUnsafe(4);
    badHeader.writeUInt32BE(32 * 1024 * 1024, 0);

    // Client sends oversized frame -> broker drops peer
    const clientSock = (client as any).clientSocket;
    clientSock.write(badHeader);
    await waitFor(() => (broker as any).subscribers.size === 0);

    // Reconnect a fresh client, then broker sends oversized frame -> client closes connection
    const client2 = await this.makePeer("client2");
    const subSock = [...(broker as any).subscribers][0];
    subSock.write(badHeader);
    await waitFor(() => (client2 as any).clientSocket === undefined);
    await client2.stop();

    // Stop broker while socket path still exists and reports isSocket() === true
    const sockPath = this.socketPath;
    const origLstat = fsMutable.lstatSync;
    const lstatSpy = vi.spyOn(fsMutable, "lstatSync").mockImplementation((p: any, ...rest: any[]) => {
      if (p === sockPath) {
        return { isSocket: () => true } as any;
      }
      return (origLstat as any)(p, ...rest);
    });
    syncBuiltinESMExports();
    try {
      // Simulate server.close leaving the socket file behind so stop() unlinks it
      const origClose = (broker as any).server.close.bind((broker as any).server);
      (broker as any).server.close = (cb?: () => void) =>
        origClose(() => {
          writeFileSync(sockPath, "");
          cb?.();
        });
      await broker.stop();
      this.services = this.services.filter(s => s !== broker);
      assert.strictEqual(existsSync(sockPath), false);

      // Connect cleans up a stale socket file when lstatSync().isSocket() is true
      writeFileSync(sockPath, "");
      const svc = new SocketPubSubService("stale-cleaner", new SocketPubSubParameters().load({ path: sockPath }));
      (svc as any).connectAsClient = async () => {
        throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      };
      (svc as any).bindAsBroker = async () => {};
      await (svc as any).connect();
      assert.strictEqual(existsSync(sockPath), false);
    } finally {
      lstatSpy.mockRestore();
      syncBuiltinESMExports();
    }
  }

  @test
  async stopWaitsForTheCallbacksInProgress() {
    await runWithInstanceStorage({ core: { getParameters: () => ({ stopTimeout: 300 }) } } as any, async () => {
      const pub = await this.makePeer("pub");
      const sub = await this.makePeer("sub");
      let started = 0;
      let ended = 0;
      let release: () => void = () => {};
      sub.consume(async () => {
        started++;
        await new Promise<void>(resolve => (release = resolve));
        ended++;
      });
      await pub.sendMessage("one");
      await waitFor(() => started === 1);
      // The application waits for the service while a callback is in progress
      assert.strictEqual(sub.getStopTimeout(), 300);
      assert.strictEqual(pub.getStopTimeout(), 0);
      let stopped = false;
      const stop = sub.stop().then(() => (stopped = true));
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.strictEqual(stopped, false);
      release();
      await stop;
      assert.strictEqual(ended, 1);
      assert.strictEqual(sub.getStopTimeout(), 0);

      // For the stopTimeout of the application at most
      const late = await this.makePeer("late");
      late.consume(async () => {
        started++;
        await new Promise<void>(() => {});
      });
      await pub.sendMessage("two");
      await waitFor(() => started === 2);
      const begin = Date.now();
      await late.stop();
      assert.ok(Date.now() - begin >= 250, "the callback in progress was not waited for");
    });
  }
}
