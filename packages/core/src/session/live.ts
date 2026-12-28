import { useLog } from "../loggers/hooks.js";
import { runAsSystem } from "../contexts/execution.js";
import { useService } from "../core/hooks.js";
import { type HttpError, SessionEnded, SessionUnverified } from "../errors/errors.js";
import { getSessionCredential, type Session, type SessionCredential } from "./session.js";
import type { SessionManager } from "./manager.model.js";

/**
 * Seconds between two checks of the session of an open connection, and for how long a session that cannot be checked
 * is kept, when the session manager does not define them
 */
const CHECK_INTERVAL = 60;
const GRACE = 300;

/**
 * For how long (ms) a check may last, a failed one is not tried again by the operations of the connection, and at
 * most between two tries when nothing calls it
 */
const CHECK_TIMEOUT = 5000;
const FAILURE_AGE = 5000;
const RETRY_INTERVAL = 10000;

/**
 * What holds the session of a connection
 */
export interface SessionHolder {
  /**
   * Get the session
   * @returns the session
   */
  getSession(): Session | undefined;
}

/**
 * Called once when the session of a connection ends, with the error to report to its client
 */
export type SessionEndListener = (error: HttpError) => void;

/**
 * Sessions of the open connections: every context of a connection holds the same session object
 */
const liveSessions = new WeakMap<object, LiveSession>();

/**
 * When a check that failed was last logged: a store that does not answer fails the one of every connection
 */
let loggedAt = 0;

/**
 * The session of an open connection, checked again as long as something watches it
 */
class LiveSession {
  /**
   * Called when it ends
   */
  readonly listeners = new Set<SessionEndListener>();
  /**
   * What the connection was opened with
   */
  private readonly credential?: SessionCredential;
  /**
   * Checks the session
   */
  private readonly manager: SessionManager;
  /**
   * Next check
   */
  private timer?: NodeJS.Timeout;
  /**
   * Check in progress, shared by the operations that need it
   */
  private running?: Promise<void>;
  /**
   * When the last check failed (ms), undefined once one succeeded
   */
  private failedAt?: number;
  /**
   * When the first check failed since the session was last known to be active (ms)
   */
  private failingSince?: number;
  /**
   * Why it ended
   */
  private error?: HttpError;

  /**
   * Create a new LiveSession instance
   * @param holder - holds the session
   * @param session - the session when the connection was opened
   */
  constructor(
    private readonly holder: SessionHolder,
    session: Session
  ) {
    this.credential = getSessionCredential(session);
    this.manager = useService("SessionManager");
    this.schedule();
  }

  /**
   * Read a duration of the session manager
   * @param name - the parameter
   * @param missing - seconds when it is not defined
   * @returns milliseconds
   */
  private duration(name: "connectionCheckInterval" | "connectionGrace", missing: number): number {
    return Number((this.manager.getParameters() as Record<string, any>)[name] ?? missing) * 1000;
  }

  /**
   * Plan the next check: at the expiry of the credential, or after the interval. Connections opened together are not
   * checked together
   */
  private schedule(): void {
    let delay = Math.max(1000, this.duration("connectionCheckInterval", CHECK_INTERVAL));
    if (this.failedAt !== undefined) {
      delay = Math.min(delay, RETRY_INTERVAL);
    }
    delay *= 0.8 + Math.random() * 0.2;
    if (this.credential?.expiresAt !== undefined) {
      delay = Math.min(delay, this.credential.expiresAt - Date.now() + 1);
    }
    this.timer = setTimeout(
      () => {
        this.check().then(
          () => this.listeners.size && this.schedule(),
          () => undefined
        );
      },
      Math.max(1, delay)
    );
    this.timer.unref();
  }

  /**
   * Stop checking
   */
  stop(): void {
    clearTimeout(this.timer);
  }

  /**
   * End it
   * @param error - why
   */
  private end(error: HttpError): void {
    this.error = error;
    this.stop();
    for (const listener of [...this.listeners]) {
      try {
        listener(error);
      } catch (err) {
        useLog("WARN", "Cannot end a connection whose session is over", err);
      }
    }
  }

  /**
   * Refuse a session that is over
   * @throws the error it ended with
   */
  private assertAlive(): void {
    if (!this.error && this.credential?.expiresAt !== undefined && this.credential.expiresAt <= Date.now()) {
      this.end(new SessionEnded());
    }
    if (this.error) {
      throw this.error;
    }
  }

  /**
   * Check the session
   * @throws SessionEnded once it is over
   * @throws SessionUnverified once it could not be checked for too long
   */
  async check(): Promise<void> {
    this.assertAlive();
    if (this.failedAt === undefined || Date.now() - this.failedAt >= FAILURE_AGE) {
      this.running ??= this.verify().finally(() => {
        this.running = undefined;
      });
      await this.running;
      this.assertAlive();
    }
  }

  /**
   * Ask the session manager. An answer that does not come is not an end: the last one is kept for a while
   */
  private async verify(): Promise<void> {
    let timer: NodeJS.Timeout;
    try {
      const active = await Promise.race([
        runAsSystem(() => this.manager.isActive(this.holder.getSession(), this.credential)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`No answer after ${CHECK_TIMEOUT}ms`)), CHECK_TIMEOUT);
          timer.unref();
        })
      ]);
      this.failedAt = this.failingSince = undefined;
      if (!active && !this.error) {
        this.end(new SessionEnded());
      }
    } catch (err) {
      const now = Date.now();
      this.failedAt = now;
      this.failingSince ??= now;
      if (now - loggedAt >= RETRY_INTERVAL) {
        loggedAt = now;
        useLog("WARN", "Cannot check the sessions of the open connections, they are kept for now", err?.message);
      }
      if (now - this.failingSince >= this.duration("connectionGrace", GRACE) && !this.error) {
        this.end(new SessionUnverified());
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Watch the session of a connection that stays open after its request was authorized
 *
 * Until it is stopped, the operations started with this session check it as a new request would, and it is checked
 * every `connectionCheckInterval` of the session manager when there is none.
 * @param holder - the context of the connection
 * @param onEnd - called once when the session is over, to end the connection
 * @returns a function to call when the connection is closed
 */
export function watchSession(holder: SessionHolder, onEnd: SessionEndListener): () => void {
  const session = holder.getSession();
  if (!session) {
    return () => {};
  }
  let live = liveSessions.get(session);
  if (!live) {
    live = new LiveSession(holder, session);
    liveSessions.set(session, live);
  }
  live.listeners.add(onEnd);
  return () => {
    live.listeners.delete(onEnd);
    if (live.listeners.size === 0) {
      live.stop();
      liveSessions.delete(session);
    }
  };
}

/**
 * Check the session of a context that belongs to an open connection. The one of a normal request was just loaded:
 * nothing is done
 * @param holder - the execution context
 * @throws SessionEnded once the session is over
 * @throws SessionUnverified once it could not be checked for too long
 */
export async function checkLiveSession(holder: SessionHolder): Promise<void> {
  const session = holder.getSession?.();
  await (session && liveSessions.get(session))?.check();
}

/**
 * Run a stream as long as the session of its caller lives
 * @param context - the context of the stream; its `endSession` makes the next write of the stream throw
 * @param run - runs the stream
 * @returns the result of the stream
 * @throws SessionEnded or SessionUnverified as soon as the session is over, even when the stream is quiet
 */
export async function whileSessionLives<R>(
  context: SessionHolder & { endSession(error: HttpError): void },
  run: () => Promise<R>
): Promise<R> {
  let stop: () => void;
  const over = new Promise<never>((_, reject) => {
    stop = watchSession(context, error => {
      context.endSession(error);
      reject(error);
    });
  });
  try {
    return await Promise.race([run(), over]);
  } finally {
    stop();
  }
}

/**
 * How to close a WebSocket whose session is over: clients do not connect again by themselves after 4401 (a new
 * session is needed), and wait before they do after 1013 (Try Again Later)
 * @param error - why it is over
 * @returns the close code and reason
 */
export function toSocketClose(error: HttpError): { code: number; reason: string } {
  return { code: error instanceof SessionUnverified ? 1013 : 4000 + error.getResponseCode(), reason: error.message };
}
