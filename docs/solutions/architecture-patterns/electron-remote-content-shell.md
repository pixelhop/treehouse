---
title: Electron remote-content shell — security posture and the webview cookie-partition trap
module: desktop
date: 2026-07-07
problem_type: architecture_pattern
component: tooling
severity: high
applies_when:
  - "building or modifying packages/desktop windows that load the deployed web app"
  - "adding any flow that assumes browser state (session, active org) reaches the shell's webview"
  - "handling treehouse:// deep links or any externally-supplied origin"
  - "changing the bundled workspace UI's custom protocol, API forwarder or forward guard"
related_components:
  - authentication
tags:
  - electron
  - webview
  - cookie-partition
  - tofu
  - deep-links
  - sandbox
  - custom-protocol
  - forward-guard
---

# Electron remote-content shell — security posture and the webview cookie-partition trap

## Context

The desktop app (`packages/desktop`) rendered the _deployed_ web app in an Electron window rather than bundling a second UI. Since 2026-12-14 the workspace itself is a bundled UI (`packages/desktop-ui`) served from a custom protocol, with its own sign-in, sign-up and forgot-password pages, and setting the app up is the bundle's `/setup` screen; the remaining web pages (invites, email verification, password reset, plans) still load in the same window. See "Amended 2026-12-14" below for what that changes. Remote content in a native shell is a privileged-escalation surface: anything the page can reach, a compromised or phished page can reach too. Separately, the shell's webview looks like "the browser" but is not — which broke the hero invite flow in a validated P0.

## Guidance

**Security posture (see `packages/desktop/src/security.ts` — policy is pure and snapshot-tested):**

- The workspace window is sandboxed, context-isolated and `nodeIntegration: false`.

**Amended 2026-07-30.** This originally said "no preload script at all — zero IPC
surface", with local actions confined to the tray. That held until the workspace UI
needed to answer "where does this workspace sync on this Mac?". The shell could only
push state at page-load time (URL fragments), which is useless for a window the user
navigates around in, so the honest options were a bridge or leaving folders
undiscoverable outside the menubar.

A preload now exists. What replaces "no surface" as the safety argument is the SHAPE
of that surface, and it is worth stating so nobody widens it casually:

- **Read and request, never perform.** The page can read what is synced and ask for
  an action. Every mutation runs in the main process behind a native dialog the user
  answers. Compromising the page buys the ability to open a dialog, not to touch the
  filesystem. `signOut` (see the 2026-12-15 amendment below) keeps to this for web
  pages; only the bundled UI signs out without a dialog.
- **No paths outward.** Only basenames cross. The page never learns the user's home
  directory or a folder's location.
- **Ids are validated before use** (`isValidWorkspaceId`) — anything with a path
  separator, dot, whitespace or control character is refused before it reaches the
  registry.
- **Origin-scoped.** A preload attaches to the webContents, so it re-runs on every
  permitted navigation including to the API origin. The bridge is exposed only on the
  app origin, and the origin is injected per window rather than baked — a baked one
  would withhold the bridge from every self-hosted instance.
- Sandbox and context isolation stay on, so `contextBridge` remains the only crossing.

The cost, stated plainly: an XSS on the app origin can now make a dialog appear. It
still cannot move, unlink, or read a path.

- Navigation is allow-listed to exactly the app origin + API origin (`will-navigate`, `will-redirect` and `will-frame-navigate`, which covers iframes). The one exception is for subframes, never the main frame: they may load the YouTube, Vimeo and Loom player paths in `EMBEDDED_PLAYERS` (`security.ts`), so videos in the "What's new" release notes play instead of leaving a blank box. `setWindowOpenHandler` denies and routes validated `https:`-only URLs to the system browser.
- The session lives in a named persistent partition (`persist:treehouse-workspace`) so sign-in survives restarts — and **sign-out must clear the partition**, not just revoke sync keys, or a "signed out" shared machine still opens an authenticated workspace UI.
- Any origin arriving from outside (deep link, pasted URL) gets a **trust-on-first-use confirmation in shell chrome before anything loads** — a chrome-less window has no address bar, so the shell must supply the signal the browser normally provides. Never persist an untrusted origin before the user confirms it: a declined hostile deep link that was persisted pre-consent re-hijacked every subsequent launch until fixed.

**Amended 2026-12-14: the bundled workspace UI and its API forwarder.**

The workspace window now shows two kinds of page:

- **The bundled UI** at `treehouse-app://app` (`packages/desktop-ui`, generated to static
  files and shipped in the app's resources). Every workspace route (`/w/…`,
  `/workspace`, `/dashboard`) is served from it. Main hands a navigation to one of
  those routes on the web origin over to the bundle (`handOffWorkspaceRoutes` in
  `windows.ts`), which is how returning from a web page such as an invite or `/plans`
  lands on the bundle. The bundle also has its own `/sign-in`, `/sign-up` and
  `/forgot-password` pages, for a session that ended or a sign-out, and `/setup`, the
  first-run and add-a-folder screen; these sign in through the forwarder.
- **Web pages** from the web origin, as before: `/plans`, invites, email verification
  and password reset. Setting the app up no longer visits the web app's `/sign-in`,
  `/connect` or `/link`. The bundle sends
  people to them with ordinary navigations (`useWebApp().goToPage`); a route the bundle
  does not have resolves to its catch-all page, which is marked as the web app's.

The bundle cannot call the API itself: the session cookie is `SameSite=Lax` and the API
trusts only the web origin. So `treehouse-app://app/api/*` is forwarded by the main
process with `ses.fetch` on the workspace partition, which sends that partition's
cookies. Signing in on the web pages signs the bundle in, and so does signing in on the
bundle's own pages: the API's `Set-Cookie` lands in the partition's cookie jar. Clearing
the partition on sign-out signs it out. The cookie never reaches renderer code: `Set-Cookie`, and
better-auth's `set-auth-jwt` and `set-auth-token`, are stripped from forwarded responses
(`forwarder.ts`). Main adds the trusted `Origin` to its own API requests in
`webRequest.onBeforeSendHeaders`, not in the `ses.fetch` options, where it would turn
the request into a CORS request.

**The forwarder is ambient authority, so the guard is load-bearing.** Anything that can
get a request through `treehouse-app://app/api/*` acts as the signed-in user. The guard
(`forward-guard.ts`, pure and exhaustively tested) forwards only when **both**:

1. the request's `initiatorOrigin` is exactly the bundle origin, and
2. it carries a valid **frame stamp**: a header written by `onBeforeSendHeaders` with a
   per-launch nonce, the resource type and whether the frame is the top frame. Any
   stamp the page sent is removed first, and the stamp is removed again before the
   request leaves for the API.

The top frame may make any request. A subframe may only GET or HEAD an image, media,
font or stylesheet. Everything else fails closed. The decision never looks at
`Origin`, `Sec-Fetch-*` or `Referer`.

What that buys, checked in the real app: a workspace HTML file previewed with scripts on
runs in an opaque-origin sandboxed frame, so its `fetch` (cors and no-cors), `<img>` of
JSON and self-navigation to `/api/*` are refused with `initiator null` in the app log,
and form posts are stopped by the sandbox. Previews without scripts are same-origin
subframes, so their images load.

What it does not buy:

- **Script in the bundle's top frame is the user.** An XSS in the bundled UI can call
  the API with the session, exactly as an XSS on the web app can. The bundle renders
  untrusted markdown and HTML, so the layer's sanitising and the preview sandbox stay
  as important as on the web.
- **CORS is not a second line.** A protocol handler's responses are not protected the
  way a cross-origin HTTP response is: the scripts-mode preview could read the body of
  the forwarder's own 403. Only the guard keeps a frame from reading `/api/*`.
- **The download manager carries no stamp.** Chromium's download requests (an
  `<a download>` click, `downloadURL`) skip `onBeforeSendHeaders`, so the guard refuses
  them. Download links in the layer are plain links to an attachment URL
  (`?download=1`): the top frame navigates, which is stamped, the API answers with
  `Content-Disposition: attachment`, and Chromium turns the navigation into a download
  without leaving the page. `will-download` saves it to Downloads. When the answer is
  an error instead (the file is gone, the session expired, the server is down or
  answered with a redirect), committing it would leave a window with no chrome and no
  back button on a line of text or JSON. So the forwarder answers a failed top-frame
  navigation with 204 No Content, which Chromium does not commit, and main says what
  went wrong in a dialog (`isFailedNavigation`, `setFailedNavigationHandler`). The page
  never reloads, which matters when the server is down: a reload could not check the
  session and would put the window on the "Can't reach Treehouse" screen. Anything
  that still commits on `treehouse-app://app/api/…` (`isBundleApiPage`), such as the
  guard's 403, is taken back to the page it came from.
- **API redirects are refused, not followed and not passed on.** The forwarder asks
  `ses.fetch` for `redirect: "error"`. Following a redirect would serve another
  origin's response as the bundle's own `/api`, which turns any open redirect on the
  API into script on the bundle origin. Handing the 3xx back to the renderer, so each
  hop re-enters the guard, is not possible with `ses.fetch`: in Electron 45 it rejects
  a redirect under `redirect: "manual"` too ("Redirect was cancelled") instead of
  returning it. A refused redirect is a 502 whose body says so, logged as
  `[bundle] refused a redirect for …`, distinct from "couldn't reach the server". The
  forwarder also drops `x-treehouse-byte-redirect` from requests, so the API is never
  asked for the download-host redirect.
- **Scripts in the bundle can read every forwarded response header** apart from the
  stripped ones, because the bundle calls its own origin. On the web, CORS exposes only
  a few. The auth tokens are stripped for that reason; anything new and sensitive the
  API sends in a header needs adding to the list.
- **Sign-in and sign-up response bodies carry a token.** better-auth answers
  `sign-in/email` and `sign-up/email` with JSON that includes the new session's `token`
  (the sign-up form reads it to tell "signed in" from "check your email"). The
  forwarder passes bodies through unchanged, so script in the bundle's top frame sees
  it. It is the session id without the cookie's signature, and the API has no bearer
  plugin, so it does not authenticate a request on its own; but it is the same
  session, and script that can sign in can already act as the user through the
  forwarder. Enabling a plugin that accepts a bare session token (bearer) would make
  this a credential that script can carry off the machine.

Known limits of the bundled UI:

- A link inside a scripts-mode HTML preview that opens in a new window does nothing
  unless it is an https link, which opens in the default browser. The preview's own
  document is untrusted and runs in an opaque origin, so its in-app links cannot be
  honoured from there.
- Links to other apps (the setup card's `claude://` and `codex://` buttons) are
  stopped by the navigation allow-list, as they were in the shell.

**Origins in main.** `new URL("treehouse-app://app").origin` is `"null"` in Node, so
every origin check in main (`normalizeOrigin`, `mayExposeBridge`, the navigation
allow-list, permissions, the argv origin) handles the bundle origin explicitly and
refuses any other `"null"` origin. Each case is unit-tested. The bridge's four folder
methods are exposed on the bundle and the web origin as before; the `onboarding`
namespace below is exposed on the bundle origin only.

**Amended 2026-12-14: onboarding in the bundle.**

Setting the app up used to be split between the main process's state machine and web
pages that existed only for it. Main learnt what the page did from the outside: it
polled the partition's cookies for a session, read sentinel navigations such as
`/connect/chosen?workspace=…` for the person's choices, and ran the device-code grant
(`/link?code=…` in app mode) to get a key. All of that is gone from the app. The
machine still decides every step; the bundle's `/setup` page only shows the step main
publishes and passes the person's answers back.

- **The `onboarding` bridge namespace** (`BRIDGE_VERSION` 2): `getState()`,
  `subscribe(cb)`, `chooseWorkspace(id)` and `confirmSync({ access, folder })`. The
  preload adds it only when the page is on the bundle origin (`mayExposeOnboarding`),
  so the web origin's bridge is unchanged. Every handler checks the sender too
  (`isOnboardingSender`): the call must come from the workspace window's top frame on
  a bundle URL. A subframe gets no preload in the first place.
- **Still read and request.** What crosses out is a view built for display
  (`onboarding/view.ts`): the step, which question is awaited, workspace ids and names,
  folder basenames, a "needs a decision" flag and whether the flow finished. No paths,
  no error text, no key. What crosses in are answers, and an answer is a hint: it is
  accepted only while the machine is waiting for that exact question, and it is
  validated first. `chooseWorkspace` refuses a malformed id, a workspace this computer
  already syncs and one the signed-in account cannot open (checked against the API).
  `confirmSync` refuses limits that are not `read`/`write` with an optional
  folder path of at most 1024 characters and no control characters. There is no
  `retry` or `cancel`: retrying, cancelling and choosing the folder still happen behind
  native dialogs, so compromising the page buys at most answering the two questions the
  person was about to answer on the same screen, with values the person could have
  typed there.
- **The session watcher** (`session-watch.ts`) replaces cookie polling. It listens to
  the partition's cookie `changed` event, filtered to the session cookie and debounced,
  and confirms with `get-session` through the API before telling the flow the person is
  signed in. The cookie's value is never read.
- **The direct mint** (`mintFolderKey` in `auth.ts`) replaces the device grant. Main
  posts `POST /api/keys` with the session (name "Treehouse Desktop", human actor, the
  chosen workspace and limits), checks the answer names that workspace and writes the
  folder's config atomically. If the flow was superseded meanwhile, the answer names
  another workspace or the write fails, it revokes the key it minted. A 401 means the
  session ended and sends the flow back to sign-in; a 403 or 404 reads as "this account
  doesn't have access to that workspace". The key goes to the folder's config file and
  nowhere else: not to the renderer, not to the onboarding journal.
  One gap is left open: if the server mints the key and the answer never arrives (the
  connection drops, or the request passes its 15-second limit), the app has no id to
  revoke by, and Retry mints another. The unanswered key stays listed as "Treehouse
  Desktop" in key management, used by nothing, until its owner deletes it. Closing the
  gap needs the server to recognise a repeated request, which is a server change.
- **A sign-in whose lookup fails is asked about again.** The watcher's one cue is the
  cookie change, so a `get-session` that fails right after it would otherwise leave the
  screen saying "signed in" for good. A failed lookup is repeated every few seconds
  until it answers.

The web pages that existed only for that older flow are gone from the web app too: the
workspace step (`/connect/workspace`), the page behind the folder picker
(`/connect/folder`), the sentinel page (`/connect/chosen`) and `/link`'s app mode
(`?app=1&workspace=…`). `/connect` stays for browser visitors, and `/link?code=…` stays
for the CLI's device-code login. The web app's pages that still load in the app's window
(`/plans`, invites, shares) set up a folder the way the bundle does, by asking the
bridge's `connectFolder`. A shell from before the bundle that still loads the website
for set-up meets a missing page at the workspace step; see the step 6 section of
`docs/plans/2026-12-14-001-refactor-desktop-app-own-ui-plan.md`.

**Amended 2026-12-15: signing out from the window.**

Signing out from the workspace window used to end only the session. The folders kept
syncing with keys the account that had just signed out still owned, so the next person
at the computer was syncing into someone else's workspace. Signing out from the window
now does what the menu bar's Sign Out does, through one function in main
(`signOutOfApp` in `tray.ts`):

1. Every folder is paused and its key revoked, while the session can still authorise
   the revocation. A key that could not be revoked is reported in a native dialog
   (`reportPartialSignOut`), and the menu bar is refreshed either way.
2. The session is ended at the server (`POST /api/auth/sign-out` on the partition,
   `endServerSession` in `signout.ts`). Before this, the menu bar's Sign Out only
   cleared the partition, which left the session valid on the server until it expired.
   If the server does not answer, the sign-out carries on and the failure is logged.
3. The partition's storage is cleared, as before.

The page reaches it through **`signOut()` on the bridge** (`BRIDGE_VERSION` 3), on the
bundle and the web origin alike. Afterwards the page re-reads its session, forgets its
open tabs and goes to sign-in. A shell older than version 3 has no `signOut`, and the
web app then only ends the session, as it did before.

Who asked decides what the request needs (`signOutRequester` in `bridge.ts`):

- **The bundled UI signs out at once.** It is the app's own code, and its sidebar's
  "Sign out" is the same control as the menu bar's, which has no confirmation either.
- **A web page in the window is asked about in a native dialog** ("Sign out of
  Treehouse?"), like every other request from a page. Sign-out acts on every folder the
  app syncs, on every server: it pauses them all and revokes their keys with whatever
  sessions the partition holds. Script on a page from one server can already end that
  server's session and revoke that account's keys, but it has no hold on another
  server's. Without the dialog, a compromised page from server A could stop the folders
  that sync with server B. With it, the most the page can do is make the dialog appear,
  and only one: a request made while another is under way joins it (`oneAtATime`).
- **Anything else is refused** and logged as `[bridge] refused…`: another window, a
  subframe (which gets no preload anyway), a page the bridge is not exposed on.

The call takes no argument, and all that crosses back is whether the person is now
signed out, so that a page whose sign-out was declined or failed partway stays where it
is instead of showing sign-in to someone who is still signed in. Main reports a failure
itself, in a "Couldn't sign out" dialog.

**Amended 2026-12-15: a server that cannot be reached is not a sign-out.** The bundle's
`auth` middleware used to read any failed session lookup as "no session" and send the
window to sign-in, which in the desktop app looks like being signed out whenever the
server or the connection is down. Now only the server's answer that there is no session
counts as signed out (`readSessionAnswer` in `workspace-ui/app/utils/serverReach.ts`);
a lookup that fails goes to `/unreachable`, which waits for the server and then
carries on. Nothing about the partition or the keys changes while the server is down.

**Amended 2026-12-16: the window opens while the server is down, and the menu bar's
Sign Out clears it.** Opening the window asks the web app origin for its descriptor,
and a failed lookup used to mean no window at all, so the screen above was never seen.
Now main falls back to the API origin recorded in the config of a folder connected
through that same web app (`recordedServer` in `origins.ts`), held to the descriptor's
rules. Trust is unchanged: the app origin is still one this Mac already trusts, and the
API origin is one it already syncs with. With nothing recorded, a native dialog names
the server. Separately, a sign-out the page didn't ask for (the menu bar's) takes the
window to the bundle's sign-in page and clears its history; wiping the partition alone
left the page that was on screen readable.

## Why This Matters

**The cookie-partition trap (validated P0):** the shell's partition is a _separate cookie jar_ from the user's browser. Anything a web flow sets browser-side — session, and critically better-auth's _active organization_ — does not exist in the webview's session. The invite flow accepted membership in the browser (which called `setActive`), but the webview session fell back to the user's personal org, so the org-scoped workspace list omitted the invited workspace and the device grant livelocked (mint → mismatch → revoke → identical retry).

**Rule: never build a shell flow on org/session state a browser flow set.** Resolve what you need authoritatively by id with membership checked server-side (see the bundle's `chooseWorkspace` check, which looks the workspace up by id through the API instead of trusting the active-org list, and its direct mint, which names the workspace in the request and checks the answer names the same one).

## When to Apply

Any new window, webview, deep-link handler, or onboarding step in `packages/desktop`; any web-page change that expects to interoperate with the shell.