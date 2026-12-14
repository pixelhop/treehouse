import { posthogSourceMapCredentials, uploadPosthogSourceMaps } from "./scripts/posthog-sourcemaps";

const sourceMapCredentials = posthogSourceMapCredentials(process.env);

// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  // The workspace UI (pages under /w, the dashboard, and everything they use)
  // lives in the shared layer. This app adds what only the website needs:
  // sign-in and sign-up, invites, public shares, OAuth consent, the PWA and the
  // Cloudflare deploy. It provides the layer's platform (plugins/platform.client.ts).
  extends: ["workspace-ui"],
  compatibilityDate: "2025-07-15",
  devtools: { enabled: true },
  ssr: false,
  app: {
    head: {
      // Treehouse favicon set (generated from the branding illustration).
      // favicon.ico is multi-resolution (16/32/48); the PNGs cover modern
      // browsers and the home-screen icon on iOS.
      link: [
        { rel: "icon", type: "image/x-icon", href: "/favicon.ico" },
        { rel: "icon", type: "image/png", sizes: "32x32", href: "/favicon-32x32.png" },
        { rel: "icon", type: "image/png", sizes: "16x16", href: "/favicon-16x16.png" },
        { rel: "apple-touch-icon", sizes: "180x180", href: "/apple-touch-icon.png" },
        // PWA manifest, linked statically rather than via the module's client
        // plugin (disabled — see the `pwa` block). Filename is the module's
        // stable default.
        { rel: "manifest", href: "/manifest.webmanifest" },
      ],
      meta: [
        // Matches the manifest theme_color (brand cream) for browser UI tinting.
        { name: "theme-color", content: "#F7F4EC" },
      ],
    },
  },
  // Imports the layer's stylesheet and adds this app's files to what Tailwind
  // scans (see the file).
  css: ["~/assets/css/tailwind.css"],
  experimental: { appManifest: false },
  // Flat component names, as in the layer. Basenames are unique across this
  // app's components and the layer's together.
  components: [{ path: "~/components", pathPrefix: false }],
  modules: ["@vite-pwa/nuxt"],
  // Installable PWA (phone home-screen install; offline app shell). The service
  // worker is NOT auto-registered: plugins/pwa.client.ts registers it in real
  // browsers only, so the desktop shell keeps loading straight from the network
  // and never grows a second (SW-cached) update path.
  pwa: {
    // Prompt-style updates: a new worker installs and WAITS; the plugin
    // activates it (SKIP_WAITING → reload) only when no editor holds unsaved
    // work. Immediate activation (skipWaiting/clientsClaim) would reload a
    // long-lived tab over a dirty buffer and discard it.
    registerType: "prompt",
    injectRegister: false,
    client: { registerPlugin: false },
    manifest: {
      name: "Treehouse",
      short_name: "Treehouse",
      description: "A shared file workspace for you and your agents.",
      display: "standalone",
      // Brand canvas cream (design.md `colors.cream`) so the installed app's
      // splash/title bar match the app background.
      theme_color: "#F7F4EC",
      background_color: "#F7F4EC",
      icons: [
        { src: "/pwa-192x192.png", sizes: "192x192", type: "image/png" },
        { src: "/pwa-512x512.png", sizes: "512x512", type: "image/png" },
        {
          src: "/maskable-icon-512x512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        },
      ],
    },
    workbox: {
      // Prompt-style pair: NO skipWaiting (a new worker waits for the plugin's
      // deliberate SKIP_WAITING message), but clientsClaim on — once activated,
      // the worker must take control of open tabs or the activation's reload
      // never fires and the tab keeps running the old build indefinitely
      // (verified empirically: without it, controllerchange never arrives).
      clientsClaim: true,
      cleanupOutdatedCaches: true,
      // SPA: unknown navigations get the cached app shell…
      navigateFallback: "/",
      // …except server-rendered routes that must hit the network: the
      // deployment descriptor (see server/routes/.well-known) and anything
      // API-shaped on this origin.
      navigateFallbackDenylist: [/^\/\.well-known\//, /^\/api\//],
      globPatterns: ["**/*.{js,css,html,svg,png,ico,woff,woff2}"],
    },
  },
  runtimeConfig: {
    public: {
      // The rest of the public config (apiUrl, tabs, hopdate) is the layer's.
      //
      // PostHog. Unset key = analytics fully off: the client plugin returns a
      // no-op stub and the browser makes no requests at all. That is the
      // default for local dev, CI, and self-hosted instances, none of which
      // should need a PostHog account or should be polluting the real project.
      //
      // The host is our OWN /ph proxy (server/routes/ph/[...path].ts), not
      // posthog.com — see that file for why. Overridable so a self-hosted
      // instance can point at its own PostHog.
      posthog: {
        key: process.env.NUXT_PUBLIC_POSTHOG_KEY || "",
        host: process.env.NUXT_PUBLIC_POSTHOG_HOST || "/ph",
      },
    },
  },
  // "hidden" generates source maps but emits no //# sourceMappingURL comment,
  // so they are uploaded to PostHog for readable stack traces without being
  // discoverable by anyone reading the deployed bundle. The upload hook below
  // deletes them from the output afterwards, so we never serve our own source.
  sourcemap: { client: sourceMapCredentials ? "hidden" : false },
  hooks: {
    // Inject a build id into the bundles and upload the maps to PostHog, so
    // exceptions resolve to real .vue files and line numbers instead of
    // chunk-a1b2c3.js:1:48210.
    //
    // No-ops without both upload credentials. Upload failures do not fail the
    // build, but source-map cleanup failures do: publishing our source is worse
    // than losing a deploy.
    "nitro:build:public-assets": () => {
      if (!sourceMapCredentials) return;
      uploadPosthogSourceMaps({
        ...sourceMapCredentials,
        dir: ".output/public",
        host: process.env.NUXT_PUBLIC_POSTHOG_UPLOAD_HOST || "https://eu.posthog.com",
      });
    },
  },
  // Deployment target: Cloudflare Workers (static-asset SPA).
  // Override with NITRO_PRESET=node-server for a plain Node build if needed.
  nitro: {
    preset: process.env.NITRO_PRESET ?? "cloudflare_module",
    cloudflare: {
      nodeCompat: true,
    },
    // Prerender the SPA shell to a static index.html. Required by the PWA
    // service worker: its navigation fallback is bound to "/", and Workbox can
    // only bind to a URL that exists in the precache manifest — without this
    // the shell is rendered at runtime by the worker and the SW throws
    // `non-precached-url` on every offline navigation.
    prerender: { routes: ["/"] },
  },
});