import { useLog } from "../loggers/hooks.js";
import type { Session } from "../session/session.js";
import { checkLiveSession } from "../session/live.js";
import type { IOperationContext } from "./icontext.js";

/**
 * What reading a user said about its roles
 */
type UserRoles = {
  /**
   * `user`: the user object defines its roles. `session`: it does not, the ones of the session are kept. `failed`:
   * the user could not be read
   */
  from: "user" | "session" | "failed";
  roles?: string[];
  /**
   * The user does not exist
   */
  missing?: boolean;
};

/**
 * A read of the roles of a user, shared by the requests that need them while it runs and once it answered
 */
type RolesRead = {
  /**
   * When the read started: what it returns may be as old as that. Undefined once forgotten
   */
  at?: number;
  /**
   * The value of {@link clears} when the read started
   */
  clears: number;
  result?: UserRoles;
  promise: Promise<UserRoles>;
};

/**
 * Number of users whose roles are kept
 */
const MAX_ENTRIES = 1000;

/**
 * For how long a user that could not be read is not read again, and for how long a read may last
 */
const FAILURE_AGE = 1000;
const READ_TIMEOUT = 5000;

/**
 * For how long one context reuses an answer that is not shared (failure, or no reuse between requests): a request
 * reads its user once, a connection that stays open reads it again
 */
const CONTEXT_AGE = 10000;

const cache = new Map<string, RolesRead>();
const contexts = new WeakMap<object, { userId: string; read: RolesRead }>();
let maxAge = 10000;

/**
 * How many times roles were forgotten: a read a context still holds is not in the cache anymore once dropped for more
 * recent ones, so it is not used after the next time
 */
let clears = 0;

/**
 * When roles were last forgotten (ms)
 */
let clearedAt = 0;

/**
 * `getRoles` methods that define no role
 */
const undefinedRoles = new WeakSet<object>();

/**
 * Declare that a `getRoles` method is a default that defines no role: a user model that only inherits it lets the
 * application write the roles in the session
 * @param method - the method
 */
export function markUndefinedRoles(method: () => string[]): void {
  undefinedRoles.add(method);
}

/**
 * Set for how long the roles read from a user are reused before the user is read again
 *
 * It is the longest time a role removed from a user keeps working on its sessions. `0` reads the user on every
 * request.
 * @param ms - the duration in milliseconds, 10 seconds by default
 */
export function setSessionRolesMaxAge(ms: number): void {
  maxAge = ms;
  clearSessionRoles();
}

/**
 * Forget the roles read from a user, or from every user: they are read again when next needed, and a read that is
 * running is not used
 *
 * Only the process that calls it forgets them.
 * @param userId - the user, every user when omitted
 */
export function clearSessionRoles(userId?: string): void {
  clears++;
  clearedAt = Date.now();
  for (const id of userId === undefined ? [...cache.keys()] : [userId]) {
    const read = cache.get(id);
    if (read) {
      read.at = undefined;
      cache.delete(id);
    }
  }
}

/**
 * Whether two lists hold the same roles in the same order
 * @param a - a list of roles
 * @param b - another list of roles
 * @returns true when they are the same
 */
function sameRoles(a: string[] | undefined, b: string[] | undefined): boolean {
  return a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((r, i) => r === b[i]));
}

/**
 * Stateless sessions whose credential asserted no role: theirs were read from the user
 */
const derived = new WeakSet<object>();

/**
 * Whether the roles of a session are the ones its credential asserts
 *
 * A token issued by this application (it has a refresh family) names a local user: its roles are read from the user.
 * @param session - the session
 * @returns true when the roles must be kept
 */
function hasAssertedRoles(session: Session): boolean {
  return !!session.stateless && !session.refreshFamily && session.roles !== undefined && !derived.has(session);
}

/**
 * Read the roles of the current user
 * @param context - the execution context
 * @param context.getCurrentUser - reads the user of the context
 * @returns what the user says, `failed` when it cannot be read in time
 */
async function readRoles(context: { getCurrentUser(refresh?: boolean): Promise<any> }): Promise<UserRoles> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return rolesOf(
      await Promise.race([
        // The context may hold the user as it was when a long connection started
        context.getCurrentUser(true),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`No answer after ${READ_TIMEOUT}ms`)), READ_TIMEOUT);
          timer.unref();
        })
      ])
    );
  } catch (err: any) {
    useLog("WARN", "Cannot read the roles of the user, request continues without roles", err?.message);
    return { from: "failed" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What a user says of its roles
 * @param user - the user, undefined when it does not exist
 * @returns its roles
 */
function rolesOf(user: any): UserRoles {
  if (!user) {
    return { from: "user", missing: true };
  }
  if (typeof user.getRoles !== "function") {
    return { from: "session" };
  }
  return { from: undefinedRoles.has(user.getRoles) ? "session" : "user", roles: user.getRoles() };
}

/**
 * Whether the roles of a user were forgotten since a read started
 * @param userId - the user
 * @param read - the read
 * @returns true when the read must not be used
 */
function isForgotten(userId: string, read: RolesRead): boolean {
  return read.at === undefined || (read.clears !== clears && cache.get(userId) !== read);
}

/**
 * Whether a read can still be used
 * @param userId - the user
 * @param read - the read
 * @param sameContext - whether the context already used it
 * @returns true when the user does not have to be read again
 */
function isUsable(userId: string, read: RolesRead | undefined, sameContext: boolean): read is RolesRead {
  if (!read || read.at === undefined || isForgotten(userId, read)) {
    return false;
  }
  if (!read.result) {
    return true;
  }
  let age = read.result.from === "failed" ? Math.min(FAILURE_AGE, maxAge) : maxAge;
  if (sameContext && (read.result.from === "failed" || maxAge === 0)) {
    age = CONTEXT_AGE;
  }
  return Date.now() - read.at < age;
}

/**
 * The roles of a user: from the read the context used, from the one other requests share, or from a new one
 * @param context - the execution context
 * @param userId - the user
 * @param recent - a read of the user another check just did
 * @returns what the user says
 */
async function getUserRoles(context: any, userId: string, recent?: RecentUser): Promise<UserRoles> {
  const known = contexts.get(context);
  let read = known?.userId === userId ? known.read : undefined;
  if (recent && recent.at > clearedAt && !(read?.at !== undefined && read.at >= recent.at)) {
    read = { at: recent.at, clears, promise: recent.value.then(rolesOf) };
    contexts.set(context, { userId, read });
  }
  if (!isUsable(userId, read, true)) {
    read = cache.get(userId);
    if (!isUsable(userId, read, false)) {
      read = { at: Date.now(), clears, promise: readRoles(context) };
      // Last in the map: the oldest reads are dropped first
      cache.delete(userId);
      cache.set(userId, read);
      if (cache.size > MAX_ENTRIES) {
        cache.delete(cache.keys().next().value!);
      }
    }
    contexts.set(context, { userId, read });
  }
  read.result ??= await read.promise;
  // Forgotten while it was running: the user may have changed after it was read
  return isForgotten(userId, read) ? getUserRoles(context, userId) : read.result;
}

/**
 * Roles taken off a session because its user could not be read: the application may have written them, so the session
 * is saved with them
 */
const held = new WeakMap<object, { userId: string; roles: string[] }>();

/**
 * Give back to a session the roles it had before its user could not be read
 *
 * To call only when the user was read, or once nothing is authorized with the session anymore.
 * @param session - the session
 */
export function restoreSessionRoles(session: Session): void {
  const before = held.get(session);
  held.delete(session);
  if (before && before.userId === session.userId && session.roles === undefined) {
    session.roles = before.roles;
  }
}

/**
 * A user that was just read
 */
type RecentUser = {
  /**
   * When the read started (ms)
   */
  at: number;
  value: Promise<any>;
};

/**
 * Sessions whose user could not be read
 */
const unread = new WeakSet<object>();

/**
 * Whether the roles of a session are missing because its user could not be read
 * @param session - the session, after {@link refreshSessionRoles}
 * @returns true when nothing can be decided from its roles
 */
export function areRolesUnread(session: Session | undefined): boolean {
  return session !== undefined && unread.has(session);
}

/**
 * Set the roles of the session from its user
 *
 * The roles of a session are a copy of `user.getRoles()`: they are read again from the user once older than
 * {@link setSessionRolesMaxAge}, so they follow the user the session is logged as and the roles it has now. A user
 * that does not exist anymore, or cannot be read, has no role. The roles asserted by a credential of another issuer
 * (client certificate, external access token) are kept: the credential is verified on every request and bounds them.
 * The ones the application wrote in the session are kept when the user model defines none.
 *
 * On a connection that stays open, the session itself is checked first.
 * @param context - the execution context
 * @param recent - gives a read of the user another check just did, instead of a new one
 * @returns the roles of the session
 * @throws SessionEnded or SessionUnverified when the session of an open connection is over
 */
export async function refreshSessionRoles(
  context: IOperationContext,
  recent?: (userId: string) => RecentUser | undefined
): Promise<string[] | undefined> {
  const session = context.getSession?.();
  if (!session) {
    return undefined;
  }
  await checkLiveSession(context);
  const userId = context.isGlobalContext?.() ? undefined : context.getCurrentUserId?.();
  if (!userId || hasAssertedRoles(session) || typeof context.getCurrentUser !== "function") {
    return session.roles;
  }
  const { from, roles: read, missing } = await getUserRoles(context, userId, recent?.(userId));
  if (missing) {
    // Read after the session was checked, maybe with an older read of the user: on an open connection, a user
    // deleted meanwhile is the end of the session, not a user without role
    await checkLiveSession(context);
  }
  if (from === "failed") {
    unread.add(session);
  } else {
    unread.delete(session);
  }
  if (from !== "failed") {
    restoreSessionRoles(session);
  } else if (session.roles) {
    held.set(session, { userId, roles: [...session.roles] });
  }
  const roles = from === "session" ? (session.roles ?? read) : read;
  if (session.stateless) {
    derived.add(session);
  }
  if (!sameRoles(session.roles, roles)) {
    session.roles = roles === undefined ? undefined : [...roles];
  }
  return session.roles;
}
