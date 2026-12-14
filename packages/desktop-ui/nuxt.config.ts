// The desktop app's own UI: the shared workspace UI layer, built to static files
// that ship inside the Electron app (packages/desktop), which serves them from
// `treehouse-app://app` and forwards `/api` to the real server through its main
// process (packages/desktop/src/bundle-server.ts).
//
// This app adds what being bundled needs: the platform
// (plugins/platform.client.ts), its own sign-in, sign-up and forgot-password
// pages, the set-up screen the main process drives (`/setup`), a landing route,
// and a route that hands anything else to the web app, loaded in the same window.

/** The bundle's own origin. `apiUrl` points here, and the main process forwards
 * `/api/*` from it. Mirrors BUNDLE_ORIGIN in packages/desktop/src/bundle-urls.ts. */
const BUNDLE_ORIGIN = "treehouse-app://app";

export default defineNuxtConfig({
  extends: ["workspace-ui"],
  compatibilityDate: "2025-07-15",
  devtools: { enabled: false },
  ssr: false,
  app: {
    head: { title: "Treehouse" },
  },
  // Imports the layer's stylesheet and adds this app's files to what Tailwind
  // scans (see the file).
  css: ["~/assets/css/tailwind.css"],
  experimental: { appManifest: false },
  runtimeConfig: {
    public: {
      // Fixed, not configurable: one build serves every server the desktop app
      // is pointed at, and the main process decides where `/api` goes. What does
      // vary (the web app's origin, the server's real address) is written into
      // each page as it is served and read by the platform plugin.
      apiUrl: BUNDLE_ORIGIN,
      // Off in the bundle. Everything on this origin can spend the signed-in
      // session through the forwarder, so it runs no remote script: not
      // Hopdate's embed.js (the sidebar row hides without a project key), and
      // not PostHog, which loads its extensions from its own host and is proxied
      // through the web app's `/ph`, which this origin does not have.
      hopdate: { apiUrl: "", projectKey: "" },
      posthog: { key: "", host: "" },
    },
  },
  // Static files for the main process to serve. No server and no prerendered
  // routes beyond the SPA shell: every route is client-side.
  nitro: { preset: "static" },
  sourcemap: { client: false },
});