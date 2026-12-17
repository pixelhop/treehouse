// `/` is a doorway, not a page: nobody should ever see it render.
//
// A signed-in visitor drops straight back into the workspace they last had
// open — /workspace does the resolving (last opened → first in the active org
// → dashboard when they have none). Everyone else goes to sign-in, which links
// to sign-up. A lookup that got no answer (offline, API down) goes to the
// "can't reach the server" screen, which carries on to the workspace once the
// server answers (utils/serverReach).
// Usage in a page: definePageMeta({ middleware: "landing" })
import { askSession, SERVER_UNREACHABLE } from "#workspace-ui/utils/serverReach";

const NEXT = {
  "signed-in": "/workspace",
  "signed-out": "/sign-in",
  unreachable: SERVER_UNREACHABLE,
} as const;

export default defineNuxtRouteMiddleware(async () => {
  const authClient = useAuthClient();
  const answer = await askSession(() => authClient.getSession());
  return navigateTo(NEXT[answer], { replace: true });
});