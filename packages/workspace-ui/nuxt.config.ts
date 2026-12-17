import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";

// The workspace UI as a Nuxt layer: pages, layouts, components, composables and
// utils that every app showing a signed-in workspace shares. An app extends it
// with `extends: ["workspace-ui"]`, supplies the platform (see
// app/composables/usePlatform.ts) and registers the stylesheet (see AGENTS.md).
export default defineNuxtConfig({
  $meta: { name: "workspace-ui" },
  // The UI is client-only: it reads window, IndexedDB and the session cookie.
  ssr: false,
  // `~` and `@` resolve against the CONSUMING app, so files in this layer reach
  // each other through this alias instead: `#workspace-ui/utils/treehouse`.
  alias: {
    "#workspace-ui": fileURLToPath(new URL("./app", import.meta.url)),
  },
  vite: {
    plugins: [tailwindcss()],
  },
  // Flat component names (basename, no directory prefix) so nested components
  // like components/viewers/CodeViewer.vue resolve as <CodeViewer>. Basenames
  // are unique across the components tree. A relative path, not `~/components`:
  // `~` would point at the consuming app's components.
  components: [{ path: "components", pathPrefix: false }],
  // Solar icons via unplugin-icons — compiled to inline SVG components at build
  // time (zero runtime, Worker-safe). Import as `~icons/solar/<name>`. The set
  // is pinned via the @iconify-json/solar devDependency for reproducible builds.
  modules: ["@pinia/nuxt", ["unplugin-icons/nuxt", { autoInstall: false }]],
  // `shared` ships raw TypeScript (no build step), so Vite must transpile it.
  build: { transpile: ["shared"] },
  runtimeConfig: {
    public: {
      // Overridden at runtime by NUXT_PUBLIC_API_URL. `||`, not `??`: an empty
      // value means "not configured", not "use the empty string". With `??` an
      // empty NUXT_PUBLIC_API_URL baked apiUrl:"", which makes the app request
      // `/api/...` against its OWN origin instead of the API, and 500s the
      // /.well-known/treehouse route — while looking nothing like the localhost
      // default the deploy preflight scans for.
      apiUrl: process.env.NUXT_PUBLIC_API_URL || "http://localhost:3010",
      // PostHog (plugins/posthog.client.ts). Unset key = analytics fully off:
      // the plugin returns a no-op stub and the page makes no requests at all.
      // The app sets the key and host; the host is the app's own proxy, so the
      // layer has no default for it.
      posthog: { key: "", host: "" },
      // Workspace tabs (components/WorkspaceTabs.vue). On by default, with a
      // toggle in the account menu to turn them off. `opt-in` starts them off
      // with the toggle offered; `off` hides them. See useTabsEnabled.
      tabs: process.env.NUXT_PUBLIC_TABS || "on",
      // "What's new" release notes from Hopdate (components/WhatsNew.vue). The
      // project key is public: it only reads published entries. Empty = the
      // sidebar row is hidden, which is the default for local dev, CI and
      // self-hosted instances.
      hopdate: {
        apiUrl: process.env.NUXT_PUBLIC_HOPDATE_API_URL || "https://api.hopdate.pixelhop.io",
        projectKey: process.env.NUXT_PUBLIC_HOPDATE_PROJECT_KEY || "",
      },
    },
  },
});