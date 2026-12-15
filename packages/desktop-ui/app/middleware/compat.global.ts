// Every route, `/setup` and the sign-in pages included, goes to the notice
// while the app or the server needs updating, and the notice goes back to
// where the person was going once nothing does. The decision is
// `compatRedirect` in utils/compat.ts.
//
// Waiting rule: the first navigation of an app load waits for the server's
// answer for at most FIRST_ANSWER_WAIT_MS, so a server that answers promptly
// shows the notice before anything else. After that no navigation waits; an
// answer that arrives late moves the window when it lands. While the server
// has not answered at all, each navigation asks again (useServerCompat).
import { compatRedirect } from "~/utils/compat";

export default defineNuxtRouteMiddleware(async (to) => {
  const target = compatRedirect(await useServerCompat().beforeRoute(to), to);
  if (target) return navigateTo(target, { replace: true });
});