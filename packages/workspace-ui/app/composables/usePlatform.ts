// The platform this UI is running on, as the consuming app provided it.
//
// The layer never decides which surface it is on. Each app that extends it
// resolves its own platform and hands it over with `providePlatform()` from a
// client plugin with `enforce: "pre"`, so it is in place before any other plugin,
// route middleware or component runs (see packages/app/app/plugins/platform.client.ts).
//
// Module state rather than `useNuxtApp()`: callers reach for the platform after an
// `await` in event handlers (billing redirects), where there is no Nuxt context.
import type { Platform } from "#workspace-ui/platform/types";

let provided: Platform | undefined;

/** Hand the layer this surface's platform. Call once, before anything renders. */
export function providePlatform(platform: Platform): void {
  provided = platform;
}

/** The platform the consuming app provided. Throws if it provided none. */
export function usePlatform(): Platform {
  if (!provided) {
    throw new Error(
      'workspace-ui: no platform was provided. The app extending this layer must call providePlatform() from a client plugin with enforce: "pre".',
    );
  }
  return provided;
}