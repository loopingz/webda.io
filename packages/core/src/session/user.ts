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
  if (session.hadUser || session.userId === undefined) {
    return;
  }
  const user = await runAsSystem(() => useUserResolver().resolve(session.userId)).catch(() => undefined);
  if (user) {
    session.hadUser = true;
  }
}
