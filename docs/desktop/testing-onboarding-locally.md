# Testing onboarding end to end, locally

> **Prefer `scripts/desktop-e2e.mjs`** (see `e2e-harness.md`). It runs this same setup
> in a sandbox and also answers the native dialogs and delivers deep links, so an agent
> can drive the whole flow. This page stays as the manual recipe and the explanation of
> the address details.
>
> If you run the commands below from an Electron-based terminal (T3 Code, VS Code),
> unset `ELECTRON_RUN_AS_NODE` first. Otherwise Electron boots as plain Node and crashes
> on `app.isPackaged`.

How to run the desktop app against a local stack and walk the whole flow. Every
command here was run and verified on 2026-07-30; the two IP-address details in
step 2 are not cosmetic and the flow fails without them.

**Why a local stack?** To test the app against the API on your branch. Setting the
app up runs in the app's own `/setup` screen and calls only API routes production
already has (sign-in, `get-session`, the workspace list, `POST /api/keys`), so the
app no longer needs a web deploy to match it.

---

## 1. Prerequisites

```bash
open -a OrbStack                 # the API needs Postgres
pnpm env:setup                   # per-worktree db + .env files (once)
```

## 2. Start the stack — on IPv4, deliberately

Run these in two terminals, from the repo root.

```bash
# API — must bind IPv4 explicitly
cd packages/api && HOST=127.0.0.1 pnpm dev --host 127.0.0.1

# App — must be reached over 127.0.0.1, not localhost
cd packages/app && NUXT_PUBLIC_API_URL=http://127.0.0.1:3010 pnpm dev --port 3000 --host 127.0.0.1
```

**Both address details matter, and each fails differently:**

- **The app must be `127.0.0.1`, not `localhost`.** On `localhost` the dev server
  answers `/.well-known/treehouse` with a `308` trailing-slash redirect, and
  `fetchDescriptor` passes `redirect: "error"` — so the shell reports "That
  doesn't look like a Treehouse server" and never starts.
- **The API must be bound to IPv4.** Nitro's dev server otherwise listens on
  `[::1]` only, so the `http://127.0.0.1:3010` the descriptor advertises refuses
  the connection and every API call fails after sign-in.

Neither applies to production, where the app is served over https on a real
hostname. They're artifacts of the dev servers.

Check both before continuing — this should print the descriptor with a
`127.0.0.1` apiUrl, with no redirect:

```bash
curl -s http://127.0.0.1:3000/.well-known/treehouse
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3010/api/health
```

## 3. Run the desktop app against it

Use an isolated `TREEHOUSE_HOME` so the run cannot touch your real links,
daemon, or synced folders.

```bash
export TREEHOUSE_HOME=~/.treehouse-e2e
rm -rf "$TREEHOUSE_HOME" && mkdir -p "$TREEHOUSE_HOME"

# A daemon in the same isolated home, so the app never installs a launchd service
node packages/cli/bin/treehouse.mjs daemon &

# The workspace UI the app bundles, then the app itself
TMPDIR=/tmp pnpm --filter desktop-ui run generate
node packages/desktop/scripts/build.mjs
TREEHOUSE_APP_ORIGIN=http://127.0.0.1:3000 NODE_ENV=test \
  npx electron packages/desktop/dist/main.cjs
```

Generate the bundled UI again after changing `packages/desktop-ui` or
`packages/workspace-ui`: the app serves `packages/desktop-ui/.output/public` as it is.
Build it without `NUXT_PUBLIC_API_URL` set, or it refuses to start. It calls the API
through the app's main process, which forwards to the API of the server
`TREEHOUSE_APP_ORIGIN` names.

`NODE_ENV=test` is a safety belt: it stops the CLI installing or rewriting the
real `~/Library/LaunchAgents/io.treehouse.daemon.plist`, which is **not** isolated
by `TREEHOUSE_HOME`. Without it a dev run can point your real launchd service at
the Electron binary.

## 4. Walk the flow

Every screen below is the bundle's `/setup` page: the address stays
`treehouse-app://app/setup` throughout.

1. **Sign in** (or sign up). With email verification on, sign-up shows "check your
   email"; open the link in a browser, then sign in.
2. **Workspace step** — pick one or create one. Workspaces already synced on this
   Mac appear marked and unpickable.
3. **Folder step** — a native dialog, defaulted to `~/Treehouse/<workspace name>`.
   Confirm it is named after the _real_ workspace, never `Workspace`.
4. **Ready to sync** — optionally limit the device to read-only or one folder, then
   confirm. The app mints a key named "Treehouse Desktop", which shows in the
   workspace's API keys.
5. **Done** — "Open the workspace" opens it on the bundled UI, signed in.

Then exercise the menubar: the folder's path, Change Location, Stop Syncing, and
Add a Folder.

## 5. Watch what it's doing

```bash
tail -f "$TREEHOUSE_HOME/onboarding-journal.log"   # step transitions + failures
cat "$TREEHOUSE_HOME/onboarding.json"              # resume record (cleared at the end)
cat "$TREEHOUSE_HOME/links.json"                   # what the daemon supervises
grep '\[onboarding\]' "$TREEHOUSE_HOME/logs/app.log"  # the app's own log lines
```

The journal is the thing to reach for when a run dies: it records the step,
the previous step, and the failure reason, with secrets redacted.

Attach a debugger or drive the window by adding `--remote-debugging-port=9222`
to the electron command, then `agent-browser --cdp 9222 snapshot`.

## 6. Tear down

```bash
pkill -f "dist/main.cjs"; pkill -f "treehouse.mjs daemon"
rm -rf ~/.treehouse-e2e
```

Your real daemon and its launchd service are untouched throughout — the isolated
home plus `NODE_ENV=test` is what guarantees that.