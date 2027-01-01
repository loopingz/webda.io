import { AsyncLocalStorage } from "node:async_hooks";
import { useLog } from "../loggers/hooks.js";
import { runAsSystem } from "../contexts/execution.js";
import { useService } from "../core/hooks.js";
import { runWithInstanceStorage, useInstanceStorage } from "../core/instancestorage.js";
import { type HttpError, isHttpError, SessionEnded, SessionUnverified } from "../errors/errors.js";
import { getSessionCredential, type Session, type SessionCredential } from "./session.js";
import { inTime } from "./groupedreads.js";
import type { SessionManager } from "./manager.model.js";
import type { ClientCertificate } from "../contexts/clientcertificate.js";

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
 * For how long (ms) a connection waits for the grouped reads, above what the session managers of this package need
 */
const PREPARE_TIMEOUT = 30000;

/**
 * Longest delay (ms) of a Node.js timer: a longer one fires at once
 */
const MAX_DELAY = 2 ** 31 - 1;

/**
 * What holds the session of a connection
 */
export interface SessionHolder {
  /**
   * Get the session
   * @returns the session
   */
  getSession(): Session | undefined;
  /**
   * Get the request that opened the connection
   * @returns the request, undefined without one
   */
  getHttpContext?(): { getClientCertificate(): ClientCertificate | undefined } | undefined;
}

/**
 * Called once when the session of a connection ends, with the error to report to its client
 */
export type SessionEndListener = (error: HttpError) => void;

/**
 * Sessions of the open connections: every context of a connection holds the same session object
 *
 * A session stays here once its connection is closed: what still runs for it is checked as before.
 */
const liveSessions = new WeakMap<object, LiveSession>();

/**
 * Watched sessions of the connections opened with a client certificate
 */
const certifiedSessions = new Set<LiveSession>();

/**
 * What the certificates of a server were checked with, shared by all the ones checked with the same revocation lists
 */
export interface CertificateCheck {
  /**
   * Whether the lists changed since
   */
  outdated: boolean;
}

/**
 * The check of each certificate presented on a connection
 */
const certificateChecks = new WeakMap<ClientCertificate, CertificateCheck>();

/**
 * Remember what a certificate was checked with
 * @param certificate - the certificate of a request
 * @param check - the check, given to {@link endCertifiedSessions} once it is outdated
 */
export function setCertificateCheck(certificate: ClientCertificate, check: CertificateCheck): void {
  certificateChecks.set(certificate, check);
}

/**
 * When a check that failed was last logged: a store that does not answer fails the one of every connection
 */
let loggedAt = 0;

/**
 * Report a check that could not be done
 * @param err - why
 */
function logFailure(err: any): void {
  const now = Date.now();
  if (now - loggedAt >= RETRY_INTERVAL) {
    loggedAt = now;
    useLog("WARN", "Cannot check the sessions of the open connections, they are kept for now", err?.message);
  }
}

/**
 * Where a user falls in the check interval: all its connections are checked together, whatever opened them and when
 * @param userId - the user
 * @returns a number that depends on the user only
 */
function phaseOf(userId: string): number {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = (Math.imul(hash, 31) + userId.charCodeAt(i)) >>> 0;
  }
  return hash;
}

/**
 * The checks of a second, that read the stores together
 */
type Slot = { timer: NodeJS.Timeout; sessions: Set<LiveSession> };

/**
 * Leaves the operation that opened a connection: its transaction and its user are not the ones of the next checks
 */
const outside = AsyncLocalStorage.snapshot();

/**
 * Periodic checks of the sessions of a manager, one timer for the ones of the same second
 */
class CheckPlan {
  /**
   * Checks to come, by second
   */
  private readonly slots = new Map<number, Slot>();

  /**
   * Create a new CheckPlan instance
   * @param manager - checks the sessions
   */
  constructor(private readonly manager: SessionManager) {}

  /**
   * Where the checks run
   */
  private readonly storage = useInstanceStorage();

  /**
   * Plan a check
   * @param live - the session
   * @param second - when (seconds)
   * @returns a function that cancels it
   */
  add(live: LiveSession, second: number): () => void {
    let slot = this.slots.get(second);
    if (!slot) {
      const sessions = new Set<LiveSession>();
      const run = () => runWithInstanceStorage(this.storage, () => this.run(second, sessions));
      const timer = outside(() => setTimeout(run, Math.max(1, second * 1000 - Date.now())));
      timer.unref();
      slot = { timer, sessions };
      this.slots.set(second, slot);
    }
    const { sessions, timer } = slot;
    sessions.add(live);
    return () => {
      if (sessions.delete(live) && sessions.size === 0) {
        clearTimeout(timer);
        this.slots.delete(second);
      }
    };
  }

  /**
   * Check the sessions of a slot
   * @param second - the slot
   * @param sessions - its sessions
   */
  private async run(second: number, sessions: Set<LiveSession>): Promise<void> {
    this.slots.delete(second);
    const due: LiveSession[] = [];
    for (const live of sessions) {
      if (live.hasJustFailed) {
        // Decided here: checked later in this round, it would read the stores alone
        live.schedule();
      } else {
        due.push(live);
      }
    }
    sessions.clear();
    if (due.length === 0) {
      return;
    }
    const known = due.filter(
      (live): live is LiveSession & { credential: SessionCredential } => live.credential !== undefined
    );
    const ready = new Map<LiveSession, Promise<void>>();
    let failure: any;
    try {
      await runAsSystem(async () => {
        const reads = await inTime(
          async () => this.manager.prepareChecks?.(known.map(live => live.credential)),
          PREPARE_TIMEOUT
        );
        reads?.forEach((read, i) => {
          // Nothing may wait for it: one more than asked, or later than the longest wait
          Promise.resolve(read).catch(() => {});
          ready.set(known[i], read);
        });
      });
    } catch (err) {
      failure = err ?? new Error("Cannot read the sessions");
    }
    // Each one goes on as soon as it can: the others may wait for a slow read
    await Promise.all(
      due.map(async live => {
        let reason = failure;
        try {
          await inTime(async () => ready.get(live), PREPARE_TIMEOUT);
        } catch (err) {
          reason = err ?? new Error("Cannot read the session");
        }
        await live.checkNow(reason);
      })
    );
  }
}

/**
 * Plan of each session manager
 */
const plans = new WeakMap<SessionManager, CheckPlan>();

/**
 * What watches a session
 */
type Watcher = {
  onEnd: SessionEndListener;
  /**
   * Asks again whether what it runs is still allowed
   */
  renew?: () => Promise<void>;
  /**
   * When it could not be asked anymore (ms)
   */
  failingSince?: number;
};

/**
 * The session of an open connection, checked again periodically as long as something watches it
 */
class LiveSession {
  /**
   * What is told when it ends
   */
  private readonly watchers = new Set<Watcher>();
  /**
   * What the connection was opened with
   */
  readonly credential?: SessionCredential;
  /**
   * Certificate of the connection
   */
  private readonly certificate?: ClientCertificate;
  /**
   * Checks the session
   */
  private readonly manager: SessionManager;
  /**
   * Position in the check interval
   */
  private readonly phase: number;
  /**
   * Cancels the next check
   */
  private cancel?: () => void;
  /**
   * Expiry of the credential
   */
  private expiry?: NodeJS.Timeout;
  /**
   * Check in progress, shared by the operations that need it
   */
  private running?: Promise<void>;
  /**
   * When the last check failed (ms), undefined once one succeeded
   */
  private failedAt?: number;
  /**
   * Why it ended
   */
  private error?: HttpError;

  /**
   * Create a new LiveSession instance
   * @param holder - holds the session
   * @param session - the session when the connection was opened
   * @param failingSince - when the first check failed since the session was last known to be active (ms)
   */
  constructor(
    private readonly holder: SessionHolder,
    session: Session,
    private failingSince?: number
  ) {
    this.credential = getSessionCredential(session);
    this.certificate = holder.getHttpContext?.()?.getClientCertificate();
    this.manager = useService("SessionManager");
    const userId = this.credential?.userId ?? session.userId;
    this.phase = userId === undefined ? Math.floor(Math.random() * 2 ** 32) : phaseOf(userId);
  }

  /**
   * Whether it ended because it could not be checked: it may be active
   * @returns true when a new connection has to check it again
   */
  get isUnverified(): boolean {
    return this.error instanceof SessionUnverified;
  }

  /**
   * Whether its last check failed a moment ago: the store is not asked again yet
   * @returns true when the last answer is kept
   */
  get hasJustFailed(): boolean {
    return this.failedAt !== undefined && Date.now() - this.failedAt < FAILURE_AGE;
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
   * Plan the next check, at the second of the interval given by the user
   */
  schedule(): void {
    let interval = Math.max(1000, this.duration("connectionCheckInterval", CHECK_INTERVAL));
    if (this.failedAt !== undefined) {
      interval = Math.min(interval, RETRY_INTERVAL);
    }
    const period = Math.floor(Math.min(interval, MAX_DELAY) / 1000);
    // A timer may fire slightly early: the next check is not the one that was just done
    const now = Date.now() / 1000 + 0.05;
    const offset = this.phase % period;
    let plan = plans.get(this.manager);
    if (!plan) {
      plan = new CheckPlan(this.manager);
      plans.set(this.manager, plan);
    }
    this.cancel?.();
    this.cancel = plan.add(this, offset + period * Math.ceil((now - offset) / period));
  }

  /**
   * End it when its credential expires
   */
  private awaitExpiry(): void {
    if (this.credential?.expiresAt === undefined) {
      return;
    }
    const delay = Math.min(MAX_DELAY, Math.max(1, this.credential.expiresAt - Date.now() + 1));
    this.expiry = setTimeout(() => {
      if (!this.hasExpired()) {
        this.awaitExpiry();
      }
    }, delay);
    this.expiry.unref();
  }

  /**
   * Tell when it is over
   * @param onEnd - called once, at once when it is already over
   * @param renew - asks again whether what the watcher runs is still allowed, after each periodic check: it throws an
   * HttpError to refuse, any other error when it cannot tell
   * @returns a function that stops watching
   */
  watch(onEnd: SessionEndListener, renew?: () => Promise<void>): () => void {
    // The request may have been accepted before the certificate had to be checked again
    if (this.hasExpired()) {
      onEnd(this.error!);
      return () => {};
    }
    const watcher: Watcher = { onEnd, renew };
    this.watchers.add(watcher);
    if (this.watchers.size === 1) {
      if (this.certificate) {
        certifiedSessions.add(this);
      }
      this.schedule();
      this.awaitExpiry();
    }
    return () => this.unwatch(watcher);
  }

  /**
   * Forget a watcher. Nothing checks the session periodically without one
   * @param watcher - the watcher
   */
  private unwatch(watcher: Watcher): void {
    if (this.watchers.delete(watcher) && this.watchers.size === 0) {
      certifiedSessions.delete(this);
      this.cancel?.();
      clearTimeout(this.expiry);
    }
  }

  /**
   * Tell a watcher that it is over
   * @param watcher - the watcher
   * @param error - why
   */
  private notify(watcher: Watcher, error: HttpError): void {
    this.unwatch(watcher);
    try {
      watcher.onEnd(error);
    } catch (err) {
      useLog("WARN", "Cannot end a connection whose session is over", err);
    }
  }

  /**
   * End it
   * @param error - why
   */
  end(error: HttpError): void {
    this.error = error;
    for (const watcher of [...this.watchers]) {
      this.notify(watcher, error);
    }
  }

  /**
   * End it once its credential expired, or its certificate has to be checked again
   * @returns whether it is over
   */
  hasExpired(): boolean {
    const expired = this.credential?.expiresAt !== undefined && this.credential.expiresAt <= Date.now();
    if (!this.error && (expired || (this.certificate && certificateChecks.get(this.certificate)?.outdated))) {
      this.end(new SessionEnded());
    }
    return this.error !== undefined;
  }

  /**
   * Refuse a session that is over
   * @throws the error it ended with
   */
  private assertAlive(): void {
    if (this.hasExpired()) {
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
    if (!this.hasJustFailed) {
      this.running ??= this.verify().finally(() => {
        this.running = undefined;
      });
      await this.running;
      this.assertAlive();
    }
  }

  /**
   * Do the periodic check: the session, then what it runs
   * @param failure - why the stores could not be read
   */
  async checkNow(failure?: any): Promise<void> {
    try {
      if (failure === undefined) {
        await this.check();
      } else if (!this.hasExpired()) {
        this.fail(failure);
      }
    } catch {
      return;
    }
    if (this.failedAt === undefined) {
      await Promise.all([...this.watchers].map(watcher => this.renew(watcher)));
    }
    if (this.watchers.size) {
      this.schedule();
    }
  }

  /**
   * Ask again whether what a watcher runs is allowed
   * @param watcher - the watcher
   */
  private async renew(watcher: Watcher): Promise<void> {
    if (!watcher.renew) {
      return;
    }
    let error: HttpError;
    try {
      await inTime(watcher.renew, CHECK_TIMEOUT);
      watcher.failingSince = undefined;
      return;
    } catch (err) {
      if (isHttpError(err)) {
        error = <HttpError>err;
      } else {
        logFailure(err);
        watcher.failingSince ??= Date.now();
        if (!this.isPastGrace(watcher.failingSince)) {
          return;
        }
        error = new SessionUnverified();
      }
    }
    if (this.watchers.has(watcher)) {
      this.notify(watcher, error);
    }
  }

  /**
   * Whether something cannot be checked for too long
   * @param since - when it could not be checked anymore (ms)
   * @returns true when the connection must end
   */
  private isPastGrace(since: number): boolean {
    return Date.now() - since >= this.duration("connectionGrace", GRACE);
  }

  /**
   * Ask the session manager. An answer that does not come is not an end: the last one is kept for a while
   */
  private async verify(): Promise<void> {
    try {
      const active = await inTime(
        () => runAsSystem(() => this.manager.isActive(this.holder.getSession(), this.credential)),
        CHECK_TIMEOUT
      );
      this.failedAt = this.failingSince = undefined;
      if (!active && !this.error) {
        this.end(new SessionEnded());
      }
    } catch (err) {
      this.fail(err);
    }
  }

  /**
   * Remember that a check could not be done
   * @param err - why
   */
  private fail(err: any): void {
    logFailure(err);
    this.failedAt = Date.now();
    this.failingSince ??= this.failedAt;
    if (this.isPastGrace(this.failingSince) && !this.error) {
      this.end(new SessionUnverified());
    }
  }
}

/**
 * Watch the session of a connection that stays open after its request was authorized
 *
 * It is checked every `connectionCheckInterval` of the session manager until the watch stops. The operations started
 * with this session, and its accesses to the models that check permissions, check it as a new request would: also once
 * the watch is stopped, for what still runs after the connection is closed.
 * @param holder - the context of the connection
 * @param onEnd - called once when the session is over, to end the connection
 * @param renew - called after each periodic check, to ask again whether what the connection runs is allowed: an
 * HttpError ends this connection, any other error means that it cannot tell
 * @returns a function to call when the connection is closed
 */
export function watchSession(
  holder: SessionHolder,
  onEnd: SessionEndListener,
  renew?: () => Promise<void>
): () => void {
  const session = holder.getSession();
  if (!session) {
    return () => {};
  }
  let live = liveSessions.get(session);
  if (!live || live.isUnverified) {
    // One that could not be checked has no grace left
    live = new LiveSession(holder, session, live ? 0 : undefined);
    liveSessions.set(session, live);
  }
  return live.watch(onEnd, renew);
}

/**
 * End the sessions of the open connections whose client certificate has to be checked again, and the ones that a request
 * already accepted starts to watch later: a certificate is only verified when its connection opens
 * @param check - the check of these certificates
 */
export function endCertifiedSessions(check: CertificateCheck): void {
  check.outdated = true;
  for (const live of [...certifiedSessions]) {
    live.hasExpired();
  }
}

/**
 * Check the session of a context that belongs to an open connection. The one of a normal request was just loaded:
 * nothing is done
 * @param holder - the execution context
 * @throws SessionEnded once the session is over
 * @throws SessionUnverified once it could not be checked for too long
 */
export async function checkLiveSession(holder: SessionHolder): Promise<void> {
  const session = holder?.getSession?.();
  await (session && liveSessions.get(session))?.check();
}

/**
 * Name of the extension of a context that asks again whether the operation it runs is still allowed
 */
export const OPERATION_RENEWAL = "operationRenewal";

/**
 * Run a stream as long as the session of its caller lives and may call the operation of the stream
 * @param context - the context of the stream; its `endSession` makes the next write of the stream throw
 * @param run - runs the stream
 * @returns the result of the stream
 * @throws SessionEnded or SessionUnverified as soon as the session is over, even when the stream is quiet
 * @throws HttpError once the caller lost the right to call the operation
 */
export async function whileSessionLives<R>(
  context: SessionHolder & {
    endSession(error: HttpError): void;
    getExtension(name: string): any;
    readonly isCancelled?: boolean;
  },
  run: () => Promise<R>
): Promise<R> {
  let stop: (() => void) | undefined;
  const over = new Promise<never>((_, reject) => {
    stop = watchSession(
      context,
      error => {
        context.endSession(error);
        reject(error);
      },
      async () => {
        if (context.isCancelled) {
          // Nobody reads the stream anymore, whenever its operation notices
          stop?.();
          return;
        }
        await context.getExtension(OPERATION_RENEWAL)?.();
      }
    );
  });
  // `run` may throw before the race waits for it
  over.catch(() => {});
  try {
    return await Promise.race([run(), over]);
  } finally {
    stop?.();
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
