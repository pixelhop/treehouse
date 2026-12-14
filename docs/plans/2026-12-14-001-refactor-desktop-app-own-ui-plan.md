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
2. **Extract the shared layer.** The web app extends it. No behaviour change. Done: PR
   #20.
3. **Bundled desktop renderer.** The workspace window loads the bundled UI. Onboarding
   still uses the web pages, in the same window. Implemented; see "Where step 3
   landed" below.
4. **Onboarding in the renderer.** The existing state machine stays; the sentinel,
   fragment and cookie-polling plumbing goes. In two parts: the bundle's own sign-in
   pages first, then onboarding itself. See "Where step 4 landed" below.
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

## Where step 3 landed

- `packages/desktop-ui` is generated with `nuxt generate` and packaged as
  `Contents/Resources/ui`. Main serves it from `treehouse-app://app` and forwards
  `/api/*` with `ses.fetch` on the workspace partition. The guard is
  `packages/desktop/src/forward-guard.ts`; the trust model is written up in
  `docs/solutions/architecture-patterns/electron-remote-content-shell.md`.
- No API change. The forwarder adds the web origin as `Origin` to main's own requests,
  so the API's existing CORS and trusted-origin checks apply unchanged.
- The `Platform` interface gained `webAppOrigin` and `serverAddress`, read through
  `useWebApp()`. Leaving for a web page is a navigation, and main hands a web page's
  navigation to a workspace route back to the bundle.
- Downloads are navigations to an attachment URL: Chromium's download manager skips the
  stamp the guard requires.
- Off in the bundle for now: PostHog (no `/ph` proxy on this origin, and its remote
  extension scripts) and Hopdate's `embed.js`.
- API redirects are refused by the forwarder (Electron's `ses.fetch` cannot hand a 3xx
  back). Surfacing them to the renderer, so each hop re-enters the guard, is a later
  step and a prerequisite for the byte-Worker redirect. One way: forward with
  `net.request` and `redirect: "manual"`, whose `redirect` event carries the status
  and `Location`, abort, and answer the renderer with that 3xx; that means streaming
  request and response bodies by hand.
- A download that fails leaves the window where it was, with a dialog saying what went
  wrong: the forwarder answers the failed navigation with 204, which Chromium does not
  commit.
- Not yet decided, for later steps: whether the bundle should filter forwarded response
  headers to what CORS would expose on the web (today only auth tokens are stripped);
  where the bundle's own local state lives, since theme, last workspace and open tabs
  are per origin and do not carry over from the web origin.

## Where step 4 landed

The bundle's own sign-in pages:

- The layer holds the pieces both apps build sign-in pages from: `SignInForm`,
  `SignUpForm` with `useEmailSignUp` and `SignUpCheckEmail`, `ForgotPasswordForm`,
  `AuthCanopy`, `HeardAboutField`, the `onboarding` layout, `OnboardingStep` and
  `normalizeWorkspaceName`. The forms never navigate and take their email-link
  addresses as props. The web app's pages became shells around them and look and behave
  as they did.
- `packages/desktop-ui` has `/sign-in`, `/sign-up` and `/forgot-password`. They follow
  only a `redirect` that is a path in the bundle, and default to `/workspace`. Sign-up
  goes straight to the workspace rather than the web app's `/plans`. Verification and
  reset links go to the web app.
- Which pages the bundle has is its router's answer, with no list in the platform:
  `useWebApp` treats a path as the web app's when the platform names a web origin and
  the path matches only a catch-all marked `webAppPage`. Signing out from the sidebar,
  the auth middleware and "switch account" now reach the bundle's own sign-in page.
- Signing in on the bundle's page goes through the forwarder, and the API's
  `Set-Cookie` lands in the workspace partition's cookie jar (checked in the real app:
  `get-session` through the forwarder returns the user afterwards, and sign-out clears
  it). So the cookie-jar `changed` event onboarding is to watch fires for a bundle
  sign-in as it does for a web one.
- Onboarding's sign-in step still loads the web app's `/sign-in` and polls the cookie.
  Main's hand-off only reacts to web-origin workspace routes, so a bundle sign-in never
  triggers it, and setting the app up is unchanged.
- Sign-in and sign-up response bodies carry the session `token`, which the forwarder
  passes to bundle script; the trust doc says what that does and does not expose.
- Learned for onboarding itself: signing in after a sign-out accepts whichever account
  is typed, including one other than the account whose workspace this computer syncs,
  on the bundle's page as it did on the web app's.
  The workspace window then shows that account's workspace while the synced folder
  belongs to the first. Onboarding in the renderer should decide whether a sign-in
  outside setup that changes account is allowed, and what it does to the folder links.

## Costs accepted

- UI fixes reach desktop users through auto-update rather than on deploy.
- A bundled UI must work with a newer hosted API and with whatever a self-hoster runs,
  which is what PR 5 addresses.