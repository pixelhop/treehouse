// OpenAnalytics (Pixelhop's self-hosted analytics) wiring for the browser
// plugin (plugins/open-analytics.client.ts).
//
// Unlike Plausible this is NOT proxied through our Worker: OpenAnalytics reads
// the visitor's IP for its country lookup, and a first-party proxy would hand it
// the Worker's address instead. The script and its events stay on its origin.

export const OPEN_ANALYTICS_ORIGIN = "https://oa.apps.pixelhop.io";

/** The tracker script for one site. It posts page views to `${origin}/collect`. */
export function openAnalyticsScriptUrl(siteId: string): string {
  return `${OPEN_ANALYTICS_ORIGIN}/script.js?siteId=${encodeURIComponent(siteId)}`;
}