---
title: Give the desktop app its own UI, sharing the workspace UI with the web app
status: in-progress
created: 2026-12-14
---

# The desktop app gets its own UI

Today the desktop app (`packages/desktop`) loads the **deployed** web app as remote
content. That makes the page untrusted, so the shell and the page talk through side
channels: a user-agent token, `?app=1` URLs, state in URL fragments, cookie polling,
and "sentinel" navigations the shell intercepts. Onboarding is split across a state
machine in the shell and web pages that exist only for it, and the two halves version
independently.

The target is three pieces:

- **`packages/workspace-ui`**, a Nuxt layer holding the workspace UI both apps share.
- **`packages/app`**, the web app. It extends the layer and keeps what is web-only:
  sign-up, invites, public shares, OAuth consent, the PWA, the Cloudflare deploy.
- **`packages/desktop-ui`**, the desktop renderer. It extends the same layer, builds to
  static files, and ships inside the Electron app, which serves it from a custom
  protocol. It owns onboarding and folder management as real screens.

Shared UI never asks which surface it is on. It asks `usePlatform()` what the surface
can do, and each app supplies an implementation.

## Stacked PRs

1. **Platform interface in the web app.** Done: PR #19.
2. **Extract the shared layer.** The web app extends it. No behaviour change.
3. **Bundled desktop renderer.** The workspace window loads the bundled UI. Onboarding
   still uses the web pages, in the same window.
4. **Onboarding in the renderer.** The existing state machine stays; the sentinel,
   fragment and cookie-polling plumbing goes.
5. **Server compatibility check.** The app tells an out-of-date app or server apart
   from a broken one, and says which to update.
6. **Remove the shell-only web pages.** Merge only after the new desktop build has
   replaced the old shells, which still load the website until they update.

## Decisions

### A Nuxt layer, not a component library

Dozens of shared files call Nuxt-only APIs (`useState`, `useRoute`, `navigateTo`,
`useRuntimeConfig`). A layer keeps them working unchanged; a framework-free library
would mean rewriting them.

### The platform is injected, not resolved, in the layer

The layer defines the `Platform` type and a `usePlatform()` that returns whatever the
consuming app provided. The web app provides the browser platform or today's
remote-shell platform. The desktop renderer provides its own.

### Signing in from a bundled UI

The session cookie is `SameSite=Lax` and the API allows only the web app's origin, so
a page served from a custom protocol cannot call the API with the user's session.

The renderer therefore calls the API through the Electron main process. The custom
protocol serves the bundled UI, and its `/api/*` path forwards to the real API using
the window session's cookie jar.

- **No API change**, so the app keeps working against a self-hosted server that has
  not been updated for it.
- **The cookie stays `HttpOnly`** in Electron's jar. Page script never holds a token.
- **The forwarder is ambient authority**, so it must only serve the app's own frames.
  Workspace HTML previews run in sandboxed frames and video embeds in third-party
  frames; neither may reach `/api/*`. This guard is security-critical and tested.

Fallback, if the forwarder cannot be made sound: better-auth's bearer plugin with the
token held by the main process. That needs an API change and an audit of every place
the UI loads a file by URL.

### Bundling does not widen the bridge

The preload bridge stays "read and request, never perform": the page asks, the main
process acts behind a native dialog. Workspace content (markdown, HTML files) is still
untrusted even though the code around it is now ours.

### What the web app keeps showing in the API address

Some screens show the API address to the user (the MCP URL, CLI set-up). In the
desktop renderer that is the real server address from the server descriptor, never the
internal forwarding address.

## Costs accepted

- UI fixes reach desktop users through auto-update rather than on deploy.
- A bundled UI must work with a newer hosted API and with whatever a self-hoster runs,
  which is what PR 5 addresses.