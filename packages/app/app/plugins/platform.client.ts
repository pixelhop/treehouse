// Hands the workspace UI layer the platform this page runs on.
//
// `enforce: "pre"` puts this ahead of every plugin without it, the layer's
// included, and plugins all run before the router's first navigation, so route
// middleware, composables and components can all call usePlatform(). Client-only,
// so prerendering `/` decides nothing about the surface.
import { currentPlatform } from "~/platform";

export default defineNuxtPlugin({
  name: "platform",
  enforce: "pre",
  setup() {
    providePlatform(currentPlatform());
  },
});