import type { Http2Session, ServerHttp2Stream } from "node:http2";
import { Shares } from "./grpc-clients.js";

/** Time the client of a connection has to answer a ping, in milliseconds */
const PING_TIMEOUT = 20_000;
/** Bytes a connection must take during a grace period for its unfinished answers to be waited for */
const MIN_PROGRESS = 16 * 1024;
/** Grace periods the calls in progress on a connection have to end once the connection is to be closed */
const DRAIN_PERIODS = 3;

/** An answered call whose HTTP/2 stream is still open */
type AnsweredStream = { session: Http2Session; since: number; written: number };

/** What is known of a connection */
type SessionState = {
  /** The client at the other end, or a name of its own for a trusted proxy, which carries the calls of many */
  owner: string;
  /** Whether it is over the connections its client may have */
  refused: boolean;
  /** Calls not answered yet */
  active: number;
  /** Answered calls whose stream is still open */
  answered: Set<ServerHttp2Stream>;
  /** When the connection was told to end */
  closing?: number;
  /** Ping whose answer is awaited */
  ping?: Promise<boolean>;
};

/**
 * Follows the HTTP/2 streams of the calls on their connections
 *
 * A client can keep the stream of an answered call open by never ending its side. Such a stream is not reset: Node.js
 * may abort the process when a connection ends after one of its streams was reset that way. Its whole connection is
 * closed instead.
 */
export class GrpcSessions {
  /** The connections with a call, until they close */
  private readonly sessions = new Map<Http2Session, SessionState>();
  /** Answered calls whose stream is still open, the oldest first */
  private readonly answeredStreams = new Map<ServerHttp2Stream, AnsweredStream>();
  /** The same streams, by owner of their connection */
  private readonly answered = new Shares({ perClient: () => 0 });
  /** Connections, by client */
  private readonly connections: Shares;
  /** Trusted proxies seen so far, to name their connections */
  private proxies = 0;
  /** Next check of the answered streams */
  private timer?: NodeJS.Timeout;

  /**
   * Create the follower
   * @param limits - read each time they are needed
   * @param limits.grace - milliseconds the client of an answered call has to end its stream
   * @param limits.maxAnswered - most answered calls whose stream is open, on all connections
   * @param limits.maxConnectionsPerClient - most connections of one client, 0 for no limit
   */
  constructor(
    private readonly limits: {
      grace: () => number;
      maxAnswered: () => number;
      maxConnectionsPerClient: () => number;
    }
  ) {
    this.connections = new Shares({ perClient: limits.maxConnectionsPerClient });
  }

  /**
   * Follow the stream of a call, from its start to its close
   * @param stream - the stream, undefined when the call did not come over HTTP/2
   * @param client - the client of the connection, undefined for a trusted proxy
   * @returns the function to call once the call is answered
   */
  track(stream: ServerHttp2Stream | undefined, client?: string): () => void {
    const session = stream?.session;
    if (!stream || !session || stream.destroyed) return () => {};
    let state = this.sessions.get(session);
    if (!state) {
      state = this.follow(session, client);
    }
    const followed = state;
    state.active++;
    let active = true;
    const end = () => {
      if (active) followed.active--;
      active = false;
    };
    stream.once("close", () => {
      end();
      this.forget(followed, stream);
    });
    return () => {
      if (!active || stream.destroyed) return;
      end();
      followed.answered.add(stream);
      this.answered.add(followed.owner);
      this.answeredStreams.set(stream, { session, since: Date.now(), written: session.socket?.bytesWritten });
      if (this.answeredStreams.size > this.limits.maxAnswered()) this.closeLargest();
      this.schedule();
    };
  }

  /**
   * Follow a connection until it closes
   * @param session - the connection
   * @param client - its client, undefined for a trusted proxy
   * @returns its state
   */
  private follow(session: Http2Session, client: string | undefined): SessionState {
    const proxy = client === undefined;
    const owner = client ?? `proxy:${++this.proxies}`;
    const refused = !proxy && this.connections.refuses(owner);
    const state: SessionState = { owner, refused, active: 0, answered: new Set() };
    this.sessions.set(session, state);
    if (!refused) this.connections.add(owner);
    session.once("close", () => {
      this.sessions.delete(session);
      if (!refused) this.connections.remove(owner);
    });
    return state;
  }

  /**
   * Stop following the stream of an answered call
   * @param state - its connection
   * @param stream - the stream
   */
  private forget(state: SessionState, stream: ServerHttp2Stream): void {
    this.answeredStreams.delete(stream);
    if (state.answered.delete(stream)) this.answered.remove(state.owner);
  }

  /**
   * Tell whether the connection of a call is one too many for its client
   * @param stream - the stream of the call
   * @returns true when its calls are to be refused
   */
  isRefused(stream: ServerHttp2Stream | undefined): boolean {
    return (stream?.session && this.sessions.get(stream.session)?.refused) ?? false;
  }

  /**
   * Tell the client of a connection to open no more calls on it: it closes once the last one ends
   * @param stream - a stream of the connection
   */
  close(stream: ServerHttp2Stream | undefined): void {
    stream?.session?.close();
  }

  /**
   * Tell whether the client of a stream is still there: its HTTP/2 implementation answers a ping
   * @param stream - the stream, undefined when the call did not come over HTTP/2
   * @returns true when it answered in time
   */
  async isAlive(stream: ServerHttp2Stream | undefined): Promise<boolean> {
    const session = stream?.session;
    const state = session && this.sessions.get(session);
    if (!state || session.destroyed) return false;
    // The server is closing it, and it cannot be pinged anymore: that ends its calls in time
    if (session.closed) return true;
    // The silent streams of a connection share one ping
    state.ping ??= new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), PING_TIMEOUT).unref();
      const sent = session.ping(err => {
        clearTimeout(timer);
        resolve(!err || (session.closed && !session.destroyed));
      });
      if (!sent) resolve(false);
    }).finally(() => (state.ping = undefined));
    const alive = await state.ping;
    // Node.js does not count a ping as activity: a silent connection would reach the timeout of the server
    const { timeout } = session as { timeout?: number };
    if (alive && timeout && !session.destroyed) session.setTimeout(timeout);
    return alive;
  }

  /**
   * Check the answered streams when the oldest reaches the end of its grace period
   */
  private schedule(): void {
    const [oldest] = this.answeredStreams.values();
    if (this.timer || !oldest) return;
    const delay = Math.max(0, oldest.since + this.limits.grace() - Date.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.sweep();
      this.schedule();
    }, delay).unref();
  }

  /**
   * End the connections whose client did not end the stream of an answered call in time
   */
  private sweep(): void {
    const now = Date.now();
    const grace = this.limits.grace();
    for (const [stream, entry] of [...this.answeredStreams]) {
      if (now - entry.since < grace) return;
      const { session } = entry;
      const state = this.sessions.get(session);
      const written = session.socket?.bytesWritten;
      if (!state || session.destroyed) {
        this.answeredStreams.delete(stream);
      } else if (state.closing !== undefined || stream.writableFinished || !(written - entry.written >= MIN_PROGRESS)) {
        state.closing ??= now;
        if (state.active === 0 || now - state.closing >= DRAIN_PERIODS * grace) {
          session.destroy();
        } else if (!session.closed) {
          // The client is told to open its next calls on another connection
          session.close();
        }
      }
      // Still there: looked at again after another grace period
      if (this.answeredStreams.delete(stream) && !session.destroyed) {
        this.answeredStreams.set(stream, { session, since: now, written });
      }
    }
  }

  /**
   * Close the connection that keeps the most answered streams open, of the client that keeps the most: a client with
   * many connections does not hide behind them
   */
  private closeLargest(): void {
    const [owner] = [...this.answered.held].reduce((most, entry) => (entry[1] > most[1] ? entry : most));
    let largest: [Http2Session, SessionState] | undefined;
    for (const entry of this.sessions) {
      if (entry[1].owner === owner && entry[1].answered.size > (largest?.[1].answered.size ?? 0)) largest = entry;
    }
    const [session, state] = largest!;
    for (const stream of [...state.answered]) this.forget(state, stream);
    // Never from a callback of the connection itself
    setImmediate(() => session.destroy());
  }
}
