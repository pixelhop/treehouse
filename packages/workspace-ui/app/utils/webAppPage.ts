// Whether a page lives on the web app rather than in the app showing this UI.
// Pure, so the rule is tested without a router; `useWebApp` feeds it the
// router's answer.

/** What a router reports for each route record a path matched. */
interface MatchedRoute {
  meta: Record<PropertyKey, unknown>;
}

/**
 * True when a path should be opened on the web app.
 *
 * Only an app that names a web origin has pages elsewhere; in the web app itself
 * every page is its own. Otherwise the path is elsewhere when this app's router
 * matched nothing for it, or matched only routes marked `webAppPage`, which is
 * how a catch-all that forwards to the web app says it is not a real page.
 */
export function isWebAppPage(
  webAppOrigin: string | null,
  matched: readonly MatchedRoute[],
): boolean {
  if (!webAppOrigin) return false;
  return matched.every((r) => r.meta.webAppPage === true);
}