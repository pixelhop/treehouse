# Workspace UI layer

A Nuxt layer with the signed-in workspace UI: the `/w/**`, `/workspace` and `/dashboard` pages, the `app` layout, and the components, composables, utils and plugins behind them (file tree, viewers, editors, comments, activity, search, tabs, settings, members, keys, plans and billing, the workspace switcher), plus the theme and Tailwind stylesheet, the auth and API clients, the `auth` middleware, vue-query, PostHog and the `Platform` interface. `packages/app` (the web app) extends it; a desktop renderer will too.

## Layer or app?

Ask whether someone signed in to a workspace inside a desktop app with its own bundled UI would need it. If so, it belongs here. Sign-up, invites, public shares, OAuth consent, the PWA and anything about how one app is deployed belong in that app. Code here never imports from an app.

## Rules

- **Imports.** `~/` and `@/` point at the consuming app, never at this layer. Import this layer's own files as `#workspace-ui/...` (defined in `nuxt.config.ts`). Files that plain unit tests load use relative imports instead.
- **The platform is injected.** This layer never decides which surface it is on. `usePlatform()` returns what the app provided and throws if it provided nothing. An app calls `providePlatform()` from a client plugin with `enforce: "pre"`, so the platform is in place before any other plugin, middleware or component runs (see `packages/app/app/plugins/platform.client.ts`). Decide the platform on the client, never at build or prerender time. Add a capability by adding a member to `Platform` in `app/platform/types.ts`, named for what the UI needs, and implementing it in every app.
- **Styles.** `app/assets/css/tailwind.css` scans only this layer. An app registers its own CSS entry that imports this file first and adds an `@source` for its own files (see `packages/app/app/assets/css/tailwind.css`). The layer does not register the stylesheet itself, so each app gets exactly one Tailwind build.
- **Config.** `nuxt.config.ts` holds what this UI needs to work: `ssr: false`, its components directory, Pinia, unplugin-icons, the Tailwind plugin and the public runtime config it reads (`apiUrl`, `tabs`, `hopdate`, and `posthog`, which has no key or host here: the app sets them). Deploy targets, the PWA, head tags and server routes belong to the app.
- Component basenames must be unique across this layer and every app that extends it (`pathPrefix: false`).
- Tests live in `test/` and run from the repository root with `vp test`. `nuxt typecheck` runs here on its own, so this layer must typecheck without an app.