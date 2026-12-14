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
// Sign-in is not a page of this layer. In a browser it is a route of the same
// app; in the desktop app's bundled UI it is on the web app, so the redirect is
// a full navigation there (see useWebApp). Either way `redirect` carries the
// route the person was going to, and signing in lands them on it.
import { sessionGate, storeHasUser } from "#workspace-ui/utils/sessionGate";

let lastChecked = 0;

type AuthClient = ReturnType<typeof useAuthClient>;
type WebApp = ReturnType<typeof useWebApp>;

async function verifyNow(authClient: AuthClient, webApp: WebApp, redirect: string) {
  const { data } = await authClient.getSession();
  if (!data) {
    return navigateTo(webApp.pageHref("/sign-in", { redirect }), {
      external: webApp.pagesAreExternal,
    });
  }
  lastChecked = Date.now();
}

function recheckInBackground(authClient: AuthClient, webApp: WebApp, redirect: string) {
  lastChecked = Date.now();
  authClient
    .getSession()
    .then(({ data }) =>
      data ? undefined : webApp.goToPage("/sign-in", { redirect }, { replace: true }),
    )
    .catch(() => {
      // Offline or the API is down: not proof of being signed out.
      lastChecked = 0;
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