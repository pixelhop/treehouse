// Route middleware that gates pages behind authentication.
// Usage in a page: definePageMeta({ middleware: "auth" })
//
// Every file you open is a navigation (/w/<id>/<path>), so this runs on every
// click in the tree. Awaiting a fresh session request each time put a full API
// round trip in front of every file open. Instead, once the session is known to
// be signed in, navigation goes straight through and the session is re-checked
// in the background (at most once a minute), redirecting to sign-in if it has
// ended. This gate is only UX — the API refuses every request without a valid
// session regardless — so trusting a just-confirmed session for a minute
// exposes nothing the server would hand over. The decision is utils/sessionGate.
//
// Sign-in is not a page of this layer: each app has its own (see useWebApp),
// so the redirect is a route change to that app's sign-in page. Either way
// `redirect` carries the route the person was going to, and signing in lands
// them on it.
//
// Only the server answering that there is no session is a reason to sign in.
// A lookup that got no answer (offline, the server down, a gateway's error,
// the desktop app's forwarder saying it couldn't reach the server) goes to the
// "can't reach the server" screen instead, which carries the route on in `to`.
// The boundary is `askSession` in utils/serverReach.
import { sessionGate, storeHasUser } from "#workspace-ui/utils/sessionGate";
import { askSession, SERVER_UNREACHABLE, unreachableQuery } from "#workspace-ui/utils/serverReach";

let lastChecked = 0;

type AuthClient = ReturnType<typeof useAuthClient>;
type WebApp = ReturnType<typeof useWebApp>;

async function verifyNow(authClient: AuthClient, webApp: WebApp, redirect: string) {
  const answer = await askSession(() => authClient.getSession());
  if (answer === "unreachable") {
    return navigateTo({ path: SERVER_UNREACHABLE, query: unreachableQuery(redirect) });
  }
  if (answer === "signed-out") {
    return navigateTo(webApp.pageHref("/sign-in", { redirect }), {
      external: webApp.isExternalPage("/sign-in"),
    });
  }
  lastChecked = Date.now();
}

function recheckInBackground(authClient: AuthClient, webApp: WebApp, redirect: string) {
  lastChecked = Date.now();
  void askSession(() => authClient.getSession()).then((answer) => {
    if (answer === "signed-out") {
      return webApp.goToPage("/sign-in", { redirect }, { replace: true });
    }
    // No answer is not proof of being signed out. The page stays, its own
    // requests say what failed, and the next navigation asks again.
    if (answer === "unreachable") lastChecked = 0;
  });
}

export default defineNuxtRouteMiddleware((to) => {
  const authClient = useAuthClient();
  const webApp = useWebApp();
  // Read the session store directly: `useSession()` subscribes for the life of
  // a component, and middleware has none, so each navigation would leak one.
  const gate = sessionGate({
    signedIn: storeHasUser(authClient.$store.atoms.session),
    lastChecked,
    now: Date.now(),
  });
  if (gate === "verify") return verifyNow(authClient, webApp, to.fullPath);
  if (gate === "recheck") recheckInBackground(authClient, webApp, to.fullPath);
});