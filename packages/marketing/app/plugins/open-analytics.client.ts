// OpenAnalytics page counts for the marketing site and docs, running alongside
// Plausible (plugins/plausible.client.ts) while we compare the two.
//
// Same posture as Plausible: not behind the cookie banner, no cookies, page
// views only. Single-page navigations are picked up by the script itself (it
// hooks the History API), so there is nothing to wire into the router.
//
// Off unless NUXT_PUBLIC_OPEN_ANALYTICS_SITE_ID is set, which only the
// production deploy does (.github/workflows/cloudflare.yml), so preview, staging
// and local visits are not counted as production traffic.
import { openAnalyticsScriptUrl } from "../utils/open-analytics";

export default defineNuxtPlugin(() => {
  const { siteId } = useRuntimeConfig().public.openAnalytics as { siteId: string };
  if (!siteId) return;

  const script = document.createElement("script");
  script.defer = true;
  script.src = openAnalyticsScriptUrl(siteId);
  document.head.appendChild(script);
});