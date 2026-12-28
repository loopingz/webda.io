import * as assert from "assert";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { GrpcSessions } from "./grpc-sessions.js";

/** A server-side HTTP/2 session, as far as the calls are concerned */
class FakeSession extends EventEmitter {
  destroyed = false;
  closed = false;
  socket: any = { bytesWritten: 0 };
  timeout?: number;
  rearmed = 0;
  pings: ((err: Error | null) => void)[] = [];
  canPing = true;
  streams: FakeStream[] = [];

  ping(callback: (err: Error | null) => void) {
    this.pings.push(callback);
    return this.canPing;
  }
  setTimeout() {
    this.rearmed++;
  }
  close() {
    this.closed = true;
  }
  destroy() {
    this.destroyed = true;
    for (const stream of this.streams.splice(0)) stream.end();
    this.emit("close");
  }
}

/** One of its streams */
class FakeStream extends EventEmitter {
  destroyed = false;
  writableFinished = true;
  constructor(public session: FakeSession) {
    super();
    session.streams.push(this);
  }
  end() {
    this.destroyed = true;
    this.emit("close");
  }
}

describe("gRPC sessions", () => {
  let sessions: any;
  let maxAnswered: number;

  beforeEach(() => {
    vi.useFakeTimers();
    maxAnswered = 100;
    sessions = new GrpcSessions({
      grace: () => 10_000,
      maxAnswered: () => maxAnswered,
      maxConnectionsPerClient: () => 2
    });
  });
  afterEach(() => vi.useRealTimers());

  /**
   * Open a call
   * @param session - its connection
   * @param client - who holds the connection, undefined for a trusted proxy
   * @returns the stream and what answers it
   */
  const open = (session: FakeSession, client?: string) => {
    const stream = new FakeStream(session);
    return { stream, answer: sessions.track(stream, client) as () => void };
  };

  it("leaves alone the connection of a client that ends its streams", () => {
    const session = new FakeSession();
    for (let i = 0; i < 3; i++) {
      const { stream, answer } = open(session);
      answer();
      answer();
      vi.advanceTimersByTime(5000);
      stream.end();
      answer();
    }
    vi.advanceTimersByTime(100_000);
    assert.strictEqual(session.destroyed || session.closed, false);
    assert.strictEqual(sessions.answeredStreams.size, 0);
    assert.strictEqual(sessions.sessions.get(session).active, 0);
    // What did not come over HTTP/2, or is already closed, is not followed
    sessions.track(undefined)();
    sessions.track({ destroyed: false })();
    const { stream } = open(session);
    stream.end();
    sessions.track(stream)();
    assert.strictEqual(sessions.answeredStreams.size, 0);
  });

  it("closes the connection of an answered stream left open", () => {
    const session = new FakeSession();
    open(session).answer();
    vi.advanceTimersByTime(4000);
    open(session).answer();
    vi.advanceTimersByTime(5999);
    assert.strictEqual(session.destroyed, false);
    vi.advanceTimersByTime(1);
    assert.strictEqual(session.destroyed, true);
    vi.advanceTimersByTime(100_000);
    assert.strictEqual(sessions.sessions.size, 0);
    assert.strictEqual(sessions.answeredStreams.size, 0);
    assert.strictEqual(vi.getTimerCount(), 0);
  });

  it("lets the calls in progress end first, not for ever", () => {
    const session = new FakeSession();
    open(session).answer();
    const running = open(session);
    vi.advanceTimersByTime(10_000);
    // No new call, but the one in progress goes on
    assert.deepStrictEqual([session.closed, session.destroyed], [true, false]);
    running.answer();
    running.stream.end();
    vi.advanceTimersByTime(10_000);
    assert.strictEqual(session.destroyed, true);
    const other = new FakeSession();
    open(other).answer();
    open(other);
    vi.advanceTimersByTime(39_999);
    assert.strictEqual(other.destroyed, false);
    vi.advanceTimersByTime(1);
    assert.strictEqual(other.destroyed, true);
  });

  it("waits for an answer the client is still receiving", () => {
    const session = new FakeSession();
    const { stream, answer } = open(session);
    stream.writableFinished = false;
    answer();
    for (let i = 0; i < 5; i++) {
      session.socket.bytesWritten += 16 * 1024;
      vi.advanceTimersByTime(10_000);
    }
    assert.strictEqual(session.closed || session.destroyed, false);
    // It does not read anymore
    session.socket.bytesWritten += 100;
    vi.advanceTimersByTime(10_000);
    assert.strictEqual(session.destroyed, true);
    const gone = new FakeSession();
    const left = open(gone);
    left.answer();
    gone.destroyed = true;
    vi.advanceTimersByTime(10_000);
    assert.strictEqual(sessions.answeredStreams.size, 0);
  });

  it("closes the connection with the most answered streams above the limit", async () => {
    maxAnswered = 4;
    const small = new FakeSession();
    const large = new FakeSession();
    open(small).answer();
    for (let i = 0; i < 4; i++) open(large).answer();
    await vi.advanceTimersByTimeAsync(0);
    assert.deepStrictEqual([small.destroyed, large.destroyed], [false, true]);
    assert.strictEqual(sessions.answeredStreams.size, 1);
  });

  it("closes a connection of the client with the most answered streams", async () => {
    maxAnswered = 5;
    // Three connections of one client, against the larger one of another
    const spread = [new FakeSession(), new FakeSession()];
    const single = new FakeSession();
    for (let i = 0; i < 2; i++) for (const session of spread) open(session, "a").answer();
    open(single, "b").answer();
    open(spread[1], "a").answer();
    await vi.advanceTimersByTimeAsync(0);
    assert.deepStrictEqual([spread[0].destroyed, spread[1].destroyed, single.destroyed], [false, true, false]);
    assert.strictEqual(sessions.answeredStreams.size, 3);
    // A trusted proxy carries many clients: each of its connections counts apart
    const proxies = [new FakeSession(), new FakeSession()];
    maxAnswered = 100;
    for (const proxy of proxies) open(proxy).answer();
    assert.strictEqual(sessions.answered.held.size, 4);
    for (const session of [...proxies, single, ...spread]) session.destroy();
    assert.deepStrictEqual([sessions.answered.total, sessions.connections.total], [0, 0]);
  });

  it("refuses the calls of the connections above the limit of a client", () => {
    const [first, second, third] = [new FakeSession(), new FakeSession(), new FakeSession()];
    assert.strictEqual(sessions.isRefused(open(first, "a").stream), false);
    assert.strictEqual(sessions.isRefused(open(second, "a").stream), false);
    const { stream } = open(third, "a");
    assert.strictEqual(sessions.isRefused(stream), true);
    sessions.close(stream);
    sessions.close(undefined);
    assert.strictEqual(third.closed, true);
    assert.strictEqual(sessions.isRefused(open(new FakeSession(), "b").stream), false);
    assert.strictEqual(sessions.isRefused(undefined), false);
    first.destroy();
    third.destroy();
    assert.strictEqual(sessions.isRefused(open(new FakeSession(), "a").stream), false);
  });

  it("does not take a connection the server closes for a silent client", async () => {
    const session = new FakeSession();
    const { stream } = open(session);
    const pinged = sessions.isAlive(stream);
    session.closed = true;
    session.pings[0](new Error("closing"));
    assert.strictEqual(await pinged, true);
    assert.strictEqual(await sessions.isAlive(stream), true);
    assert.strictEqual(session.pings.length, 1);
  });

  it("pings the client of a silent connection", async () => {
    const session = new FakeSession();
    session.timeout = 300_000;
    const { stream } = open(session);
    // One ping for all the streams of the connection
    const both = Promise.all([sessions.isAlive(stream), sessions.isAlive(open(session).stream)]);
    assert.strictEqual(session.pings.length, 1);
    session.pings[0](null);
    assert.deepStrictEqual(await both, [true, true]);
    assert.strictEqual(session.rearmed, 2);
    const failed = sessions.isAlive(stream);
    session.pings[1](new Error("cancelled"));
    assert.strictEqual(await failed, false);
    const silent = sessions.isAlive(stream);
    await vi.advanceTimersByTimeAsync(20_000);
    assert.strictEqual(await silent, false);
    session.canPing = false;
    assert.strictEqual(await sessions.isAlive(stream), false);
    assert.strictEqual(session.rearmed, 2);
    session.destroyed = true;
    assert.strictEqual(await sessions.isAlive(stream), false);
    assert.strictEqual(await sessions.isAlive(undefined), false);
  });
});
