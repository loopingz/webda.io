import { useLog } from "../loggers/hooks.js";
import type { Session } from "../session/session.js";
import type { IOperationContext } from "./icontext.js";

/**
 * Roles of a user as last read from the user object
 */
type CachedRoles = { roles: string[] | undefined; at: number };

/**
 * Number of users whose roles are kept
 */
const MAX_ENTRIES = 1000;

const cache = new Map<string, CachedRoles>();
let maxAge = 10000;

/**
 * Set for how long the roles read from a user are reused before the user is read again
 *
 * It is the longest time a role removed from a user keeps working on its sessions. `0` reads the user on every
 * request.
 * @param ms - the duration in milliseconds, 10 seconds by default
 */
export function setSessionRolesMaxAge(ms: number): void {
  maxAge = ms;
  cache.clear();
}

/**
 * Forget the roles read from a user, or from every user: the next request reads them again
 * @param userId - the user, every user when omitted
 */
export function clearSessionRoles(userId?: string): void {
  if (userId === undefined) {
    cache.clear();
  } else {
    cache.delete(userId);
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
 * @param current - the roles of the session, kept when the user object has no `getRoles`
 * @returns the roles, and whether they can be reused by another request
 */
async function readRoles(
  context: { getCurrentUser(refresh?: boolean): Promise<any> },
  current: string[] | undefined
): Promise<{ roles: string[] | undefined; reusable: boolean }> {
  try {
    // The context may hold the user as it was when a long connection started
    const user = await context.getCurrentUser(true);
    if (!user) {
      return { roles: undefined, reusable: false };
    }
    return typeof user.getRoles === "function"
      ? { roles: user.getRoles(), reusable: true }
      : { roles: current, reusable: false };
  } catch (err) {
    useLog("WARN", "Cannot read the roles of the user, request continues without roles", err?.message);
    return { roles: undefined, reusable: false };
  }
}

/**
 * Set the roles of the session from its user
 *
 * The roles of a session are a copy of `user.getRoles()`: they are read again from the user once older than
 * {@link setSessionRolesMaxAge}, so they follow the user the session is logged as and the roles it has now. A user
 * that does not exist anymore, or cannot be read, has no role. The roles asserted by a credential of another issuer
 * (client certificate, external access token) are kept: the credential is verified on every request and bounds them.
 * @param context - the execution context
 * @returns the roles of the session
 */
export async function refreshSessionRoles(context: IOperationContext): Promise<string[] | undefined> {
  const session = context.getSession?.();
  if (!session) {
    return undefined;
  }
  const userId = context.isGlobalContext?.() ? undefined : context.getCurrentUserId?.();
  if (!userId || hasAssertedRoles(session) || typeof context.getCurrentUser !== "function") {
    return session.roles;
  }
  const now = Date.now();
  const entry = cache.get(userId);
  let roles = entry?.roles;
  if (!entry || now - entry.at >= maxAge) {
    const read = await readRoles(context as any, session.roles);
    roles = read.roles;
    cache.delete(userId);
    if (read.reusable) {
      cache.set(userId, { roles, at: now });
      if (cache.size > MAX_ENTRIES) {
        cache.delete(cache.keys().next().value);
      }
    }
  }
  if (session.stateless) {
    derived.add(session);
  }
  if (!sameRoles(session.roles, roles)) {
    session.roles = roles === undefined ? undefined : [...roles];
  }
  return session.roles;
}
