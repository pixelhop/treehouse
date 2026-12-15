# Desktop UI

The desktop app's own workspace UI. A Nuxt app that extends `packages/workspace-ui` (read its `AGENTS.md` first), is generated to static files, and ships inside the Electron app (`packages/desktop`). Once someone is signed in, the workspace window shows this instead of the deployed web app.

## How it runs

- **Served by the main process** from the custom protocol `treehouse-app://app` (`packages/desktop/src/bundle-server.ts`), with SPA fallback to `200.html`. A packaged app reads it from `Contents/Resources/ui` (electron-builder.yml `extraResources`); a dev run reads `packages/desktop-ui/.output/public`.
- **The API is forwarded.** `apiUrl` is fixed to `treehouse-app://app`, and `treehouse-app://app/api/*` is forwarded by the main process to the real API with the workspace partition's session cookie. Page script never holds the cookie. The forwarder only serves this app's own frames; the guard that decides it is `packages/desktop/src/forward-guard.ts`. Read the trust model in `docs/solutions/architecture-patterns/electron-remote-content-shell.md` before changing anything that makes requests.
- **One build serves every server.** The main process writes a JSON data block into each HTML page it serves, with the web app's public origin and the API's real address. `app/platform/config.ts` reads it; the contract is `shared/desktopRenderer.ts`. The platform plugin throws if the block is missing, or if `apiUrl` is not the page's own origin (a build made with `NUXT_PUBLIC_API_URL` set).
- **Its own sign-in pages.** `/sign-in`, `/sign-up` and `/forgot-password` are this app's, built from the layer's forms, for someone whose session ended or who signed out. They follow only a `redirect` that is a path in this app (`signInDestination` in `app/utils/signIn.ts`), and default to `/workspace`. The links in their emails (verification, password reset) go to the web app, because an email link opens in a browser.
- **Setting the app up is `/setup`.** `app/pages/setup.vue` and the `Setup*` components render whichever onboarding step the main process publishes (`useOnboarding`, over `window.treehouse.onboarding`): sign-in with sign-up and forgot-password, the workspace picker, the folder step, "Ready to sync", working and done. It never shows the workspace chrome. The page decides nothing: it passes the person's answers back, and main checks each one and decides what comes next. Errors, retry and cancel are native dialogs, so the page shows only that a decision is needed. Without the bridge, or with no flow running, it goes to `/workspace`.
- **Other web pages stay on the web.** `/plans`, invites, `/reset-password` and email verification are the web app's, loaded in the same window. The layer reaches them through `useWebApp()`. `app/pages/[...elsewhere].vue` is marked `webAppPage` and sends any route this app does not have to the web origin; adding a page here is all it takes to stop leaving for the web app's copy. Main hands the window back to the bundle when a web page navigates to a workspace route (`handOffWorkspaceRoutes` in `packages/desktop/src/windows.ts`).

## The platform

`app/platform/bundled.ts` answers the layer's `Platform` questions for this surface. The synced-folder UI uses the preload bridge (`window.treehouse`), which the main process exposes on this origin; its four folder methods are the same as on the web pages. The `onboarding` namespace exists only on this origin and only for `/setup`. Neither may grow into something that performs an action: the page reads and asks, and the main process acts. `startFolderSetup` asks main to set up a folder for another workspace, which opens `/setup`. Links people share use the web origin, never `treehouse-app://`. Billing opens in the system browser.

## Rules

- **Nothing remote runs here.** Every script on this origin can spend the signed-in session through the forwarder. No Hopdate `embed.js` (its project key is empty, so the sidebar row hides) and no PostHog (it loads its extensions from its own host, and the `/ph` proxy is the web app's).
- **No Node or Electron imports.** This is renderer code; the main process lives in `packages/desktop`.
- Downloads are plain links to an attachment URL; see the layer's `AGENTS.md`.
- Files that plain unit tests load use relative imports or workspace packages, not `~/`.

## Build and test

- `pnpm --filter desktop-ui run generate` writes `.output/public`. On macOS run it with `TMPDIR=/tmp` (the vite-node socket path caveat). `pnpm --filter desktop run build` runs it first, and `scripts/desktop-e2e.mjs launch` regenerates it when its sources changed.
- `pnpm --filter desktop-ui run typecheck` runs `nuxt prepare && vue-tsc -b --noEmit`, which is what `nuxt typecheck` runs. It is spelled out so the code-health check (Fallow) sees `vue-tsc` used; the other Nuxt packages are credited for it through a peer dependency this package does not have. Tests live in `test/` and run from the repository root with `vp test`.
- To see it working, follow `docs/desktop/testing-onboarding-locally.md`: the e2e harness serves this build, and the forwarder targets the local API.