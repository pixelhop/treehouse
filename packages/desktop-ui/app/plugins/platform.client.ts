// Hands the workspace UI layer the bundled desktop platform. `enforce: "pre"`
// puts this ahead of every other plugin, the layer's included, so route
// middleware, composables and components can all call usePlatform().
import { bundledDesktopPlatform, type TreehouseBridge } from "~/platform/bundled";
import { readRendererConfig } from "~/platform/config";

export default defineNuxtPlugin({
  name: "platform",
  enforce: "pre",
  setup() {
    // Every API call goes to this page's own origin, where the main process
    // forwards it. A build that baked any other `apiUrl` (an environment
    // override at generate time) would send requests nowhere useful, or to a
    // server directly without the session: fail loudly instead.
    const { apiUrl } = useRuntimeConfig().public;
    if (apiUrl !== window.location.origin) {
      throw new Error(
        `Treehouse: this build calls the API at ${String(apiUrl)}, not at its own origin ${window.location.origin}. Rebuild without NUXT_PUBLIC_API_URL set.`,
      );
    }
    const bridge = (window as Window & { treehouse?: TreehouseBridge }).treehouse ?? null;
    providePlatform(bundledDesktopPlatform(readRendererConfig(document), bridge));
  },
});