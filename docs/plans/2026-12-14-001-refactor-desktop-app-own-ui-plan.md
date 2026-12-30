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
   pages first, then onboarding itself. Both implemented; see "Where step 4 landed"
   below.
5. **Server compatibility check.** The app tells an out-of-date app or server apart
   from a broken one, and says which to update. Implemented; see "Where step 5
   landed" below.
6. **Remove the shell-only web pages.** Implemented; see "Where step 6 landed" below.
   Merge only after the new desktop build has replaced the old shells, which still load
   the website for set-up until they update.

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
- Sign-in and sign-up response bodies carry the session `token`, which the forwarder
  passes to bundle script; the trust doc says what that does and does not expose.

Onboarding itself:

- **The screen.** The bundle's `/setup` page (`pages/setup.vue` and the `Setup*`
  components in `packages/desktop-ui`) renders whichever step main publishes: sign-in
  (with sign-up and forgot-password), the workspace picker, the folder step, "Ready to
  sync" with "Limit what this device can do", working, and done with "Also bring these
  home?". It has no workspace chrome. Without the bridge, or with no flow running and
  nothing just finished, it goes to `/workspace`. The picker and the done screen are
  layer components (`WorkspacePicker` with `WorkspaceNameForm` and
  `WorkspaceChoiceRow`, and `WorkspaceGrowing`), which the web app's old-shell pages
  (`/connect/workspace`, `/link` in app mode) now use too, so the two cannot drift
  before those pages go.
- **The bridge.** An `onboarding` namespace on the bundle origin only, `BRIDGE_VERSION`
  2: `getState`, `subscribe`, `chooseWorkspace` and `confirmSync({ access, folder })`.
  Main publishes a view (`onboarding/view.ts`) with no paths and no error text, only a
  "needs a decision" flag; retry and cancel stay native dialogs. Answers are hints,
  accepted only while that question is awaited, from the workspace window's top frame
  on a bundle URL. The four folder methods are unchanged.
- **The machine** keeps its steps. The confirmation is part of the grant step: the grant
  waits for "Ready to sync", then mints. A cancel by the person (closing the window at
  sign-in, the workspace choice or the confirmation, or cancelling the folder picker)
  ends the flow quietly, and the app does not reopen the window for it. Quitting is not
  a cancel, so the flow resumes on the next launch.
- **The session watcher** (`session-watch.ts`) replaces cookie polling: the partition's
  cookie `changed` event for the session cookie, debounced, then `get-session`.
- **The direct mint** (`mintFolderKey` in `auth.ts`) replaces the device grant:
  `POST /api/keys` with the session, named "Treehouse Desktop", human actor, the
  workspace and the limits. It checks the answer, writes the config atomically and
  revokes the key when the flow was superseded, the answer names another workspace or
  the write fails. A 401 sends the flow back to sign-in; a 403 or 404 reads as "this
  account doesn't have access to that workspace". The key never reaches the renderer
  or the onboarding journal. No API change.
- **Entry paths.** Re-authenticate starts at sign-in when there is no session and at the
  confirmation when there is. Deep links and "Add a Folder…" use the window's origins
  when a window is open. A second workspace from the switcher, the dashboard or "Also
  bring these home?" goes through `usePlatform().startFolderSetup`.
- **Gone from the app:** the device-grant client, the step-URL builders, sentinel
  parsing and its navigation listener, cookie polling and their tests. Main logs
  `[onboarding] web page committed during flow: …` if a web page commits while a flow
  holds the window, which should never happen.
- **The e2e harness** has a tray mailbox (`tray-menu.json`, `tray-click.json`), gated
  like the dialog mailbox, and `scripts/desktop-e2e.mjs tray` to read and click it.

### Open question: signing in as another account

Signing in accepts whichever account is typed, on the set-up screen as on the bundle's
`/sign-in`. Nothing ties a computer's folders to one account.

A concrete case: Ana syncs "Studio" on her Mac. She signs out from the tray, and her
colleague Ben signs in on the same Mac to look something up. Ben's workspaces show in
the window, while Ana's "Studio" folder stays linked to Ana's paused key. If Ben then
chooses Re-authenticate, the confirmation names "Studio", the mint answers 403 and the
dialog says Ben's account doesn't have access to that workspace; Retry repeats it.
If Ben is a member of "Studio" too, the mint succeeds and the folder now syncs as Ben.

Signing out from the window now does what the tray's Sign Out does: every folder is
paused and its key revoked, so the case above no longer depends on which control Ana
used (see "Where the sign-out and unreachable-server follow-up landed"). What is left to decide: whether a sign-in that
changes account is allowed while folders are linked, what it does to the paused folders
(leave them paused, unlink them, or offer them to the new account), and whether
Re-authenticate should name the account the folder was set up with.

### Open question: a key whose mint was never answered

If the server mints the folder's key and the answer is lost on the way back, the app
cannot revoke a key it never learned the id of, and Retry mints a second one. The first
stays in key management as an unused "Treehouse Desktop" key. It needs a dropped
connection in the moment between the server committing and the app reading the answer,
so it should be rare, and the key is visible and deletable. Closing it properly means
the server recognising a repeated mint (an idempotency key on `POST /api/keys`), which
is an API change this work has avoided. The device grant had no such gap, because the
app polled for a key the server kept until it was collected.

### For step 6, the removal

Merge only once no supported shell loads the website for onboarding. Then remove:

- Web pages that exist only for the old shell: `packages/app/app/pages/connect/workspace.vue`,
  `connect/folder.vue` and `connect/chosen.vue`, and `utils/connect.ts` (the sentinel
  path, `isAppMode` and the `#linked=` fragment reader) with
  `packages/app/test/connect.test.ts`, which pins those paths for released builds.
- App mode in `packages/app/app/pages/link.vue` (the `?app=1&workspace=…` branch, its
  onboarding layout and shell copy), and the helpers only it uses in
  `packages/workspace-ui/app/utils/desktopApp.ts`: `isLinkAppMode`,
  `requestedWorkspaceId`, `linkKeyName` and the app-mode half of `linkCopy`.
  `/link?code=…` stays for the CLI.
- In `packages/app/app/platform/desktopShell.ts`: `startFolderSetup` (the sentinel
  navigation) and `generatesOwnDeviceCodes`; then the field itself in
  `packages/workspace-ui/app/platform/types.ts` and `browser.ts`, if nothing else reads it.
- In `/connect` (`connect/index.vue`), whatever only the old shell's first run reached;
  it reads `linkCopy` or the other helpers above.
- In `packages/desktop/src/windows.ts`: `handOffWorkspaceRoutes` and
  `loadInWorkspaceWindow`, if no remaining web page (invites, plans, verification)
  returns to a workspace route by navigation by then.
- Check `isAppMode`, `?app=1` and `connect/chosen` have no readers left.

## Where step 5 landed

- **The levels** live in `packages/shared/compat.ts` (`shared/compat`): four whole
  numbers and `judgeCompat`. The server reads `SERVER_COMPAT_LEVEL` and
  `MIN_CLIENT_COMPAT_LEVEL`; the app reads `CLIENT_COMPAT_LEVEL` and
  `MIN_SERVER_COMPAT_LEVEL`. Each build bakes in its own copy, so a change takes effect
  only in the server or app built from it. All start at 1, except `MIN_SERVER` at 0,
  which is a server from before the handshake. Every self-hosted server today is one, and
  they work, so nothing is refused yet.
- **The server** adds `compat: { level, minClient }` to `GET /api/health`. Nothing else
  changes on the server.
- **The app** (`packages/desktop-ui` only) asks `/api/health` through the forwarder
  (`useServerCompat`, `utils/compat.ts`) until the server has answered, then not again in
  that app load. While there is no answer, each navigation asks again, one question at a
  time, so an app opened with no connection finds out once the server is back. An answer without a usable
  `compat` block reads as level 0 with no minimum. A request that fails (offline,
  timed out, a 5xx, not JSON) is not a compatibility problem and leaves the verdict as it
  was, so a server that is merely down still produces the errors it produced before, and
  "Try again" pressed while offline keeps the notice.
- **Where it shows.** A global route middleware sends every route, `/setup` and the
  sign-in pages included, to `/update-required` while the verdict is "update-app" or
  "update-server", and sends that page back to where the person was going (its `to`, a
  path in the bundle) or `/workspace` once it is "ok". The page uses the onboarding
  layout and `OnboardingStep`, names the server's host, points at the update
  item in the menu bar icon's menu for an old app (not by its label, which changes with
  the updater's state), and says whoever runs the server has to
  update it for an old server. "Try again" asks once more.
- **Waiting rule.** The first navigation of an app load waits for the answer for at
  most 800 ms (`FIRST_ANSWER_WAIT_MS`). Later navigations never wait. An answer that
  arrives after that moves the window when it lands, so on a slow server the workspace
  can show for a moment before the notice replaces it.
- **Checked in the real app** against the local stack: the normal case, a server asking
  for a newer app, an app asking for a newer server, a server with no `compat` block,
  and a server that is down (the bundle's sign-in page, as before this step). The web app
  does not check: it deploys with its server.
- Not covered: any negotiation beyond the two numbers, and every API call made outside
  the bundle. Those are the sync daemon's, the CLI's and the main process's own, which
  include the calls set-up makes before it shows its first page (is anyone signed in,
  which workspaces, minting the key). If a server stops serving one of those to an old
  app, set-up fails with its usual "didn't finish" dialog instead of the notice, and
  a folder stops syncing with the daemon's usual error. The window shows the notice as
  soon as it loads a page. Covering them means a check in the main process and a
  decision about what set-up and the menu bar show for it; not built.

## Where the sign-out and unreachable-server follow-up landed

- **One sign-out.** The sidebar's Sign out, the web app's header, the "switch account"
  link on a workspace the account cannot open, and the menu bar's Sign Out now do the
  same thing in the desktop app: every folder is paused and its key revoked while the
  session is still valid, the session is ended at the server, and the window's partition
  is cleared. Main has one function for it (`signOutOfApp` in `packages/desktop/src/tray.ts`,
  with the order in `sign-out-steps.ts`); the page reaches it through the bridge's
  `signOut()` (`BRIDGE_VERSION` 3), from the bundle and from web pages in the window.
  A key that could not be revoked is reported in the same native dialog as the menu
  bar's, and the menu bar is refreshed either way. The page then re-reads its session,
  forgets its open tabs and goes to sign-in. The bundle's sign-out has no confirmation,
  like the menu bar's; one asked for by a web page in the window is confirmed in a native
  dialog first, because sign-out stops the folders of every server the app syncs with
  and a page from one server has no business doing that to another's unasked. A sign-out that
  stopped partway (a folder's pause could not be saved, say) is reported in a
  "Couldn't sign out" dialog, from the menu bar too, and the bridge answers false so
  the page stays where it is.
- **The menu bar's Sign Out ends the session at the server now.** Before, it cleared the
  partition and left the session valid on the server until it expired. If the server
  does not answer, sign-out carries on and logs it.
- **The layer asks the platform.** `Platform.signOut(session)` takes "end the session"
  and "re-read the session" and decides: a browser only ends it; the bundle and the web
  app in a shell with `signOut` ask main and then re-read; the web app in an older shell
  only ends it, as before. Components call `useSignOut()`. Who may ask for it, and
  which requests need a dialog, is in the trust-model document's 2026-12-15 amendment.
- **A server that can't be reached is not a sign-out.** The `auth` middleware and the
  web app's landing redirect used to read a failed session lookup as "signed out". Now
  only the server's answer of no session is (`readSessionAnswer` in
  `workspace-ui/app/utils/serverReach.ts`, tested); anything else sends the person to
  `/unreachable?to=<where they were going>`. The page uses the onboarding layout in
  both apps, names the server's host, and its "Try again" (also run on the window's
  `online` and `focus` events, with no polling) carries on when signed in, goes to
  sign-in with the destination when the server says the session ended, and says it is
  still waiting otherwise. With the compatibility check, "Try again" lands on
  `/update-required` when the server answers that an update is needed, and the notice's
  own "Try again" stays put while the server is down again.
- **Errors people read.** The file viewer and a file's version preview show
  `errorForPeople` (`workspace-ui/app/utils/apiError.ts`): a server message meant for
  people, "Treehouse couldn't be reached…" for a failed connection or a 502, 503 or 504,
  and otherwise a plain fallback, never the request line. Other places still show
  `err.message` from `$fetch`: the trash, the activity feed, comments, MCP connections,
  members, API keys, orphaned items, a file's restore and share controls, node access,
  recovery and the local-folder section. They should move to the same helper.
- **Not changed:** `/setup` still shows its own errors for a server that is down, and the
  menu bar's Sign Out still leaves the window showing the workspace until the page
  next checks its session.

## Where step 6 landed

What went:

- **The old shell's set-up pages** in `packages/app`: `pages/connect/workspace.vue`,
  `connect/folder.vue` and `connect/chosen.vue`, and `utils/connect.ts` (the sentinel
  path, `isAppMode`, `hashParam` and the `#linked=` reader), with
  `test/connect.test.ts`. Those addresses now get the web app's not-found page ("404,
  Page not found: <address>", with "Go back home").
- **`/link`'s app mode**: the `?app=1&workspace=…&name=…` branch, its `#folder=`
  fragment, the onboarding layout it switched to, the short "Ready to sync"
  confirmation, the by-id workspace lookup, the "Treehouse Desktop" key name and the
  `WorkspaceGrowing` ending with "Also bring these home?". The page always has the
  `app` layout and the CLI's copy now, so the copy is in the page and `LinkCopy`,
  `LINK_CLI_COPY`, `LINK_APP_COPY` and `linkCopy` went from
  `workspace-ui/app/utils/desktopApp.ts`, with `isLinkAppMode` and `linkKeyName`.
  `approveDevice` in `useTreehouseApi` lost its `keyName` argument, which nothing
  passed any more; the API still accepts the field.
- **`generatesOwnDeviceCodes`**: `/link`'s app mode was its only reader, so it went from
  `Platform` and from all three platforms.
- **The sentinel navigation** in `desktopShellPlatform.startFolderSetup`. Web pages in
  the app's window now ask the bridge's `connectFolder`, as the bundle does. The new app
  no longer watched for the sentinel, so before this a web page there that offered to
  sync a workspace led to `/connect/chosen` and stopped. The bridge and its four folder
  methods are unchanged.
- Nothing in `packages/desktop/src` was left reacting to those pages: step 4 had already
  removed the sentinel parsing, the `#linked=` fragment and cookie polling. Only test
  fixtures naming the old paths changed.

What stayed, and why:

- **`/link?code=…`**, the CLI's device-code approval, unchanged for the CLI.
- **`/connect`**, for a browser visitor: the download offer, the CLI steps and the
  `treehouse://open` link. Its in-app branch ("Choose a folder…") stays too. It is what
  `/connect` shows when a page in the app's window reaches it, and its button now
  works, through the same `startFolderSetup`. `requestedWorkspaceId` stays because
  `/connect` reads `?workspace=` with it; `preselectedWorkspaceId` stays for the CLI's
  `--workspace`.
- **`desktopShellPlatform`** and the user-agent detection: `/plans`, invites and shares
  still load in the app's window and must know it (no "Download the Mac app", billing
  in the system browser, no service worker).
- **`handOffWorkspaceRoutes`** in `windows.ts`: accepting an invite goes on to `/w/<id>`
  and `/plans` goes on to `/dashboard`, both by client-side navigation on the web
  origin, and main still has to move the window onto the bundle for them.
- **`loadInWorkspaceWindow`**: `main.ts` opens the bundle with it.
- **`WorkspacePicker`, `WorkspaceGrowing`, `OnboardingStep` and the `onboarding`
  layout** in the layer: the bundle's set-up screen uses them, and `/connect` and
  `/plans` use the layout. The picker and the ending are now used only by
  `packages/desktop-ui` and could move there.

What a person still running an old shell sees once this is deployed. An old shell is a
build from before step 3: its window loads the deployed web app, and its set-up flow
loads `/connect/workspace?app=1#linked=…`, then `/connect/folder?app=1&workspace=…`
behind the folder picker, then `/link?code=…&workspace=…&name=Treehouse+Desktop&app=1#folder=…`
for the device grant, and watches for a navigation to `/connect/chosen?workspace=…`.

- **First run, or "Add a Folder…" for a workspace not chosen yet.** Sign-in works (the
  web `/sign-in` is unchanged). The workspace step is the web app's not-found page, so
  nothing can be chosen and the shell waits, with no deadline, for a sentinel that never
  comes. "Go back home" on that page leads into the web workspace, but the flow keeps
  waiting; closing the window is the way out of it. Nobody can set up a new folder
  this way.
- **A workspace already chosen** (an invite or `treehouse://open` deep link, or a sync
  offer in the workspace UI). The window behind the native folder picker is the
  not-found page instead of "Where should … live?"; the picker itself still works.
  Re-authenticating a folder skips that step, since the folder exists, and starts at
  the approval. The approval is then the CLI's `/link`: the code to compare with
  a terminal that does not exist, the workspace list from the session's active
  organisation (an invited workspace can be missing from it, and a lone other workspace
  is preselected instead), "Connect to …", and "Head back to your terminal". Approving
  the right workspace finishes the grant and the folder syncs, under the default key
  name rather than "Treehouse Desktop". Approving another workspace gets a key the shell
  rejects and revokes, and it asks again.
- **Already-synced folders keep syncing.** The daemon and the keys do not depend on
  these pages, and the workspace UI in the old shell works as before. Its "sync this
  workspace" offers now reach the shell through the bridge's `connectFolder` rather
  than the sentinel; the old shell routes both into the same flow, which then meets the
  pages above.

So this merges only once the auto-updater has moved the released shells to a build with
the bundled UI.

## Costs accepted

- UI fixes reach desktop users through auto-update rather than on deploy.
- A bundled UI must work with a newer hosted API and with whatever a self-hoster runs.
  Step 5 makes a mismatch visible; keeping old apps working is still each API change's
  job, and the levels say when it has stopped.