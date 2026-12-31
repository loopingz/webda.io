import { runAsSystem } from "../contexts/execution.js";
import { useUserResolver } from "../core/hooks.js";
import type { Session } from "./session.js";

/**
 * Record on a session being started whether its user has an object, see {@link Session.hadUser}
 *
 * A failing read leaves it unknown: it is read again when the session is loaded or refreshed.
 * @param session - authenticated session
 */
export async function rememberUser(session: Session): Promise<void> {
  const userId = session.userId;
  if (session.hadUser || userId === undefined) {
    return;
  }
  const user = await runAsSystem(() => useUserResolver().resolve(userId)).catch(() => undefined);
  if (user) {
    session.hadUser = true;
  }
}

/**
 * Whether the user of a session built from a stored identity (a code, a key, a launcher) was deleted since that
 * identity was stored with {@link Session.hadUser}
 * @param session - session built from the stored identity, `hadUser` included
 * @returns true when the user had an object and it is gone: the session must not be used
 * @throws the error of a user store that cannot be read
 */
export async function isUserGone(session: Session): Promise<boolean> {
  const userId = session.userId;
  if (!session.hadUser || userId === undefined) {
    return false;
  }
  return !(await runAsSystem(() => useUserResolver().resolve(userId)));
}
