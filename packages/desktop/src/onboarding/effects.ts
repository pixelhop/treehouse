import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { app, type BrowserWindow, dialog, session } from "electron";
import { GrantAbortedError, mintFolderKey } from "../auth";
import type { KeyLimits } from "shared/desktopOnboarding";
import { isValidWorkspaceId, parseKeyLimits } from "../bridge";
import { loadLinks, WorkspaceAlreadyLinkedError } from "cli/src/links-store";
import { stableDaemonPath } from "cli/src/paths";
import { bundleWorkspaceUrl } from "../bundle-urls";
import { startSyncFolder } from "../daemon";
import { fetchDescriptor } from "../descriptor";
import { readFolderConfig } from "../folder-config";
import type { TrustedOrigins } from "../origins";
import { WORKSPACE_PARTITION } from "../security";
import { checkSession, waitForSignIn } from "../session-watch";
import { revokeFolderKey } from "../signout";
import { getWorkspaceWindow, openWorkspaceWindow } from "../windows";
import {
  checkOverride,
  filesOutsideBaseline,
  type FolderPlan,
  isOwnEarlierFolder,
  newFilesQuestion,
  planFolder,
} from "./folder";
import { loadIndex } from "cli/src/index-store";
import { ignored } from "cli/src/sync-core";
import {
  FolderPickCancelledError,
  type OnboardingContext,
  type OnboardingEffects,
} from "./machine";
import { type Flow, showFolderSuggestion, showSetup, stopOnClose, waitForAnswer } from "./screen";
import { makeForPicker } from "./suggested-folder";
import { rememberTrustedOrigin } from "./state";

// The REAL Electron/fs/HTTP wiring behind the onboarding machine's effects. Kept
// out of the machine so the state logic stays unit-testable; this glue is covered
// by the U12 packaged-app checklist. Nothing here is imported by tests.

// Insecure transport (http app origins / http://localhost descriptors) is a DEV
// affordance only. Gate it on `!app.isPackaged` — a packaged build does not set
// NODE_ENV=production, so keying off NODE_ENV would silently relax the https-only
// posture in the shipped app.
const allowInsecure = !app.isPackaged;
const KEY_LABEL = "Treehouse Desktop";

/** The workspace-window partition's cookie jar / credentialed fetch. */
function partitionSession() {
  return session.fromPartition(WORKSPACE_PARTITION);
}

/** How long a workspace-name lookup may take before the step gives up. Generous —
 * it is one small request, and the cost of being wrong is a step that appears to
 * hang. */
const WORKSPACE_LOOKUP_MS = 15_000;

/** Resolve a workspace's display name via the authed partition session — a
 * membership-checked lookup by id, so it also serves as the authorisation check on
 * an id that arrived from untrusted input (a deep link or the set-up screen).
 * Returns undefined on any failure; callers treat that as "no access", NOT as a
 * cue to invent a name. */
async function fetchWorkspaceName(
  apiOrigin: string,
  workspaceId?: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!workspaceId) return undefined;
  try {
    // Bounded, and cancellable by the supersede signal. Unbounded, an unreachable
    // server left the workspace step hanging with no step visible and no way out
    // but quitting — and a superseded flow kept its request alive behind the one
    // that replaced it. Any failure (timeout, abort, refusal) lands in the same
    // `undefined`, which callers already treat as "no access" rather than a cue to
    // invent a name.
    const res = await partitionSession().fetch(
      `${apiOrigin}/api/workspaces/${encodeURIComponent(workspaceId)}`,
      {
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(WORKSPACE_LOOKUP_MS)])
          : AbortSignal.timeout(WORKSPACE_LOOKUP_MS),
      },
    );
    if (!res.ok) return undefined;
    const body = (await res.json()) as { name?: unknown };
    return typeof body.name === "string" && body.name.trim() ? body.name : undefined;
  } catch {
    return undefined;
  }
}

/** Best-effort current account id (link attribution). */
async function fetchAccountId(apiOrigin: string): Promise<string | undefined> {
  try {
    const res = await partitionSession().fetch(`${apiOrigin}/api/auth/get-session`);
    if (!res.ok) return undefined;
    const body = (await res.json()) as { user?: { id?: string } };
    return body.user?.id;
  } catch {
    return undefined;
  }
}

/** Revoke a minted key by id using the partition's cookie session. Throws on a real
 * failure (so the caller's cleanup path logs it); a 404 means already-gone → success. */
async function revokeKey(apiOrigin: string, keyId: string): Promise<void> {
  const res = await partitionSession().fetch(`${apiOrigin}/api/keys/${encodeURIComponent(keyId)}`, {
    method: "DELETE",
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`revoke failed for ${keyId}: HTTP ${res.status}`);
  }
}

interface PickOptions {
  workspaceName: string;
  parent: BrowserWindow | null;
  isReclaimable: (p: string) => boolean;
}

/**
 * Native folder picker, open on the suggested folder. Returns the folder the
 * person chose instead, or null to use the suggestion. Cancelling throws
 * `FolderPickCancelledError` and leaves no folder behind.
 *
 * A chosen folder that already holds files is refused and re-asked: bootstrap sync
 * pushes everything local, so adopting a populated folder would upload unrelated
 * personal documents into a shared workspace.
 */
async function pickFolder(suggested: string, opts: PickOptions): Promise<string | null> {
  for (;;) {
    const options: Electron.OpenDialogOptions = {
      title: `Choose where “${opts.workspaceName}” lives`,
      // macOS shows `message` at the top of the panel — the one place that can
      // say WHICH workspace this is for. The title alone is invisible on a sheet.
      message: `Choose where “${opts.workspaceName}” syncs on this Mac. Treehouse suggests “${basename(suggested)}”, the folder that's open.`,
      defaultPath: suggested,
      buttonLabel: "Sync here",
      properties: ["openDirectory", "createDirectory"],
    };
    // Made so the panel opens on it, and taken away again unless it's chosen.
    // Before the choice is judged: left there, it would make an otherwise empty
    // ~/Treehouse count as holding something.
    const undo = makeForPicker(suggested);
    let chosen: string | undefined;
    try {
      chosen = await askForFolder(opts.parent, options);
    } finally {
      if (chosen !== suggested) undo(chosen);
    }
    // Cancel means cancel. It used to mean "use the default" — so the one button
    // that looks like "not now" created a folder and started syncing anyway.
    if (!chosen) throw new FolderPickCancelledError();
    if (chosen === suggested) return null;

    const rejection = checkOverride(chosen, {
      isReclaimable: opts.isReclaimable,
      isEmpty: (p) => {
        try {
          return readdirSync(p).filter((e) => e !== ".DS_Store").length === 0;
        } catch {
          // Unreadable (or gone) — treat as unusable rather than empty, so we
          // don't hand the daemon a root it can't scan.
          return false;
        }
      },
    });
    if (rejection === null) return chosen;

    const refusal: Electron.MessageBoxOptions = {
      type: "warning",
      buttons: ["Choose another", "Use the suggested folder"],
      defaultId: 0,
      cancelId: 0,
      title: "That folder isn't empty",
      message: "Pick an empty folder",
      detail:
        `Treehouse uploads everything in the folder you choose, so it has to start empty — otherwise your existing files would be shared with everyone in “${opts.workspaceName}”.\n\n` +
        `The suggested folder is ${basename(suggested)}.`,
    };
    const { response } = opts.parent
      ? await dialog.showMessageBox(opts.parent, refusal)
      : await dialog.showMessageBox(refusal);
    if (response === 1) return null;
  }
}

/** Show the folder panel; undefined when it was cancelled. Attached to the
 * workspace window as a sheet, so it opens in front of it and reads as belonging
 * to the step on screen rather than floating free. */
async function askForFolder(
  parent: BrowserWindow | null,
  options: Electron.OpenDialogOptions,
): Promise<string | undefined> {
  const { canceled, filePaths } = parent
    ? await dialog.showOpenDialog(parent, options)
    : await dialog.showOpenDialog(options);
  return canceled ? undefined : filePaths[0];
}

/** A message box attached to the window as a sheet when there is one. */
function showMessage(
  parent: BrowserWindow | null,
  options: Electron.MessageBoxOptions,
): Promise<Electron.MessageBoxReturnValue> {
  return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
}

/** Every syncable file under `root`, as the engine would see it (relative POSIX
 * paths, the engine's own ignore rules, `.treehouse/` excluded). */
function localFiles(root: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const rel = relative(root, join(e.parentPath, e.name)).split(sep).join("/");
    if (!ignored(rel)) out.push(rel);
  }
  return out;
}

/**
 * Retire the stale key in a folder being picked back up, so the grant mints a fresh
 * one into it. The folder keeps its files, its sync index and its cursor — which is
 * the point: the engine resumes from where it stopped instead of re-uploading.
 *
 * Revocation is best-effort. The menubar's Stop Syncing already revoked it (a 404
 * here is success); `treehouse unlink` did not, and a key left live with nothing
 * pointing at it is the one kind no in-app path can clean up later. The key is
 * then removed from the config, which is what makes resume see "grant not done"
 * rather than adopting a dead key.
 */
async function reclaimFolder(root: string, apiOrigin: string | undefined): Promise<void> {
  const path = join(root, ".treehouse", "config.json");
  let cfg: Record<string, unknown>;
  try {
    cfg = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return; // nothing to retire
  }
  if (apiOrigin && typeof cfg.keyId === "string") {
    await revokeKey(apiOrigin, cfg.keyId).catch((err: unknown) => {
      console.error("[onboarding] couldn't revoke a reclaimed folder's old key:", err);
    });
  }
  delete cfg.apiKey;
  delete cfg.keyId;
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * The workspace name the folder is named after. The workspace step guarantees a
 * real one by now, so there is no "Workspace" fallback: that fallback WAS the
 * naming defect. An absent name means the machine reached this step out of
 * order, a bug worth surfacing rather than papering over with a generic folder.
 */
function settledWorkspaceName(ctx: OnboardingContext): string {
  if (!ctx.workspaceName) throw new Error("folder step reached before the workspace was settled");
  return ctx.workspaceName;
}

/** What the folder step asks of the disk and the link registry. */
interface FolderProbes {
  exists: (p: string) => boolean;
  /** Holds THIS workspace's files from an earlier sync here, and nothing links it. */
  isReclaimable: (p: string) => boolean;
  /** An empty directory nothing links. */
  isUnusedEmpty: (p: string) => boolean;
  /** The folder about to be used is still what it was judged to be. */
  stillSafe: (plan: FolderPlan) => boolean;
}

/**
 * The probes for a flow's folder step. Stop Syncing leaves the files on disk by
 * design, so coming back must find the workspace's earlier folder, not step
 * around it to "<Name> 2" and leave the folder the person knows about dead.
 *
 * Every probe re-reads the registry and the disk when it is called. The picker
 * can sit open for minutes, so a decision taken before it opened is re-taken
 * after it closes (`stillSafe`).
 */
function folderProbes(ctx: OnboardingContext): FolderProbes {
  const isLinked = (p: string): boolean => loadLinks().some((l) => l.root === p);
  const isReclaimable = (p: string): boolean =>
    !isLinked(p) && isOwnEarlierFolder(readFolderConfig(p), ctx);
  const isUnusedEmpty = (p: string): boolean => !isLinked(p) && isEmptyDir(p);
  return {
    exists: (p) => existsSync(p),
    isReclaimable,
    isUnusedEmpty,
    // A folder that isn't there yet is created fresh.
    stillSafe: (plan) =>
      !existsSync(plan.root) ||
      (plan.reclaim ? isReclaimable(plan.root) : isUnusedEmpty(plan.root)),
  };
}

/** An empty directory, ignoring Finder's `.DS_Store`. A file, or anything
 * unreadable, is not: it is a real collision. */
function isEmptyDir(p: string): boolean {
  try {
    return readdirSync(p).filter((e) => e !== ".DS_Store").length === 0;
  } catch {
    return false;
  }
}

/**
 * One pass of the folder step: suggest, let the person pick, and check the
 * pick. Resolves to the folder to use, created, or null to ask again.
 */
async function chooseFolder(
  flow: Flow,
  ctx: OnboardingContext,
  name: string,
  probes: FolderProbes,
): Promise<FolderPlan | null> {
  const suggested = planFolder(name, probes);
  const parent = showPickerBackdrop(flow, ctx, suggested);
  const override = await pickFolder(suggested.root, {
    workspaceName: name,
    parent,
    isReclaimable: probes.isReclaimable,
  });
  const plan = planForPick(name, override, suggested, probes);
  // Re-check AFTER the dialog. The suggestion was judged empty (or ours) when
  // the picker opened; anything could have been written into it since, and
  // accepting the suggestion would otherwise upload it unexamined.
  if (!probes.stillSafe(plan)) {
    await showMessage(parent, folderChanged(plan.root, FOLDER_GREW));
    return null;
  }
  if (plan.reclaim && !(await reclaimWithConsent(plan, ctx, name, parent, probes))) return null;
  mkdirSync(plan.root, { recursive: true });
  await warnIfProtected(parent, plan);
  return plan;
}

/**
 * Put the question on screen behind the picker, which opens as a sheet on the
 * window. On a deep link the window was still showing another workspace, so
 * "choose a folder" arrived under the wrong name.
 */
function showPickerBackdrop(
  flow: Flow,
  ctx: OnboardingContext,
  suggested: FolderPlan,
): BrowserWindow | null {
  if (!ctx.apiOrigin) return getWorkspaceWindow();
  const win = showSetup({ app: ctx.appOrigin, api: ctx.apiOrigin });
  showFolderSuggestion(flow, { folderName: suggested.name, reclaim: suggested.reclaim === true });
  return win;
}

/** The plan for what the picker returned: the suggestion, or the person's own. */
function planForPick(
  name: string,
  override: string | null,
  suggested: FolderPlan,
  probes: FolderProbes,
): FolderPlan {
  if (!override) return suggested;
  return planFolder(name, { override, exists: probes.exists, isReclaimable: probes.isReclaimable });
}

const FOLDER_GREW =
  "Files were added to it, or it's now used by something else, so it isn't safe to sync any more. Pick a folder again.";
const FOLDER_TAKEN =
  "It's now used by something else, so it isn't safe to sync. Pick a folder again.";

function folderChanged(root: string, detail: string): Electron.MessageBoxOptions {
  return {
    type: "warning",
    buttons: ["Choose Again"],
    title: "That folder changed",
    message: `“${basename(root)}” changed while you were choosing`,
    detail,
  };
}

/**
 * Pick a folder back up, once the person agreed to share anything new in it.
 * False to choose again.
 */
async function reclaimWithConsent(
  plan: FolderPlan,
  ctx: OnboardingContext,
  name: string,
  parent: BrowserWindow | null,
  probes: FolderProbes,
): Promise<boolean> {
  if (!(await consentToNewFiles(plan, ctx.workspaceId, name, parent, probes.stillSafe))) {
    return false;
  }
  if (!probes.stillSafe(plan)) {
    await showMessage(parent, folderChanged(plan.root, FOLDER_TAKEN));
    return false;
  }
  await reclaimFolder(plan.root, ctx.apiOrigin);
  return true;
}

/**
 * Only the workspace's own files are safe to pick back up. Anything the sync
 * baseline doesn't know was added after syncing stopped, and the first
 * reconcile would upload it to everyone in the workspace. Asks until what the
 * person approved is exactly what's there: the consent dialog is itself a window
 * in which more files can arrive, and those were never shown to them. Stops
 * asking once the folder is no longer safe; the caller checks that again.
 */
async function consentToNewFiles(
  plan: FolderPlan,
  workspaceId: string | undefined,
  name: string,
  parent: BrowserWindow | null,
  stillSafe: (plan: FolderPlan) => boolean,
): Promise<boolean> {
  const baseline = Object.keys(loadIndex(plan.root, workspaceId));
  let approved = new Set<string>();
  do {
    const unknown = filesOutsideBaseline(localFiles(plan.root), baseline);
    if (unknown.every((f) => approved.has(f))) return true;
    if (!(await askToUploadNewFiles(parent, plan.root, name, unknown))) return false;
    approved = new Set(unknown);
  } while (stillSafe(plan));
  return true;
}

async function askToUploadNewFiles(
  parent: BrowserWindow | null,
  root: string,
  name: string,
  files: string[],
): Promise<boolean> {
  const { response } = await showMessage(parent, {
    type: "warning",
    buttons: ["Choose Another Folder", "Upload and Sync"],
    defaultId: 0,
    cancelId: 0,
    title: "Upload new files?",
    ...newFilesQuestion(files, basename(root), name),
  });
  return response === 1;
}

/** The TCC-protected-path warning, before the grant (getting-started promises a
 * warning on protected locations). */
async function warnIfProtected(parent: BrowserWindow | null, plan: FolderPlan): Promise<void> {
  if (!plan.tccWarning) return;
  await showMessage(parent, {
    type: "warning",
    buttons: ["OK"],
    title: "Protected folder",
    message: "This folder is in a protected location",
    detail: plan.tccWarning,
  });
}

/** The partition's credentialed fetch, in the shape the key mint expects. */
const partitionFetch: typeof fetch = (input, init) =>
  partitionSession().fetch(input instanceof Request ? input.url : String(input), init);

/**
 * The flow's effects. `flow` identifies the flow on the set-up screen, so a
 * superseded flow cannot change what its successor shows.
 */
export function createOnboardingEffects(flow: Flow): OnboardingEffects {
  return {
    async confirmTrust(ctx: OnboardingContext): Promise<boolean> {
      // TOFU in shell chrome: show the FULL origin and require an explicit continue
      // BEFORE any webview load / allow-list mutation / descriptor trust.
      const { response } = await dialog.showMessageBox({
        type: "warning",
        buttons: ["Cancel", "Continue"],
        defaultId: 1,
        cancelId: 0,
        title: "Connect to a Treehouse server",
        message: "Connect to this server?",
        detail: `You're about to sign in to:\n\n${ctx.appOrigin}\n\nOnly continue if you trust this address.`,
      });
      const confirmed = response === 1;
      // Remember the origin as trusted at CONFIRMATION time (not only on completion)
      // so a mid-flow relaunch of a self-hosted onboarding doesn't re-prompt — and a
      // DECLINE never persists trust for an attacker-supplied origin.
      if (confirmed) rememberTrustedOrigin(ctx.appOrigin);
      return confirmed;
    },

    async resolveApiOrigin(ctx: OnboardingContext): Promise<string | null> {
      const descriptor = await fetchDescriptor(ctx.appOrigin, { allowInsecure });
      return descriptor?.apiUrl ?? null;
    },

    // Asked of the API, not read off the cookie jar: a cookie that has expired or
    // was revoked is still in the jar. An unreachable server throws, which offers
    // Retry rather than showing sign-in to someone who is only offline.
    async hasSession(ctx: OnboardingContext): Promise<boolean> {
      return (await checkSession(ctx.apiOrigin ?? ctx.appOrigin)) === "signed-in";
    },

    // Deliberately NO deadline. A first-run user is exactly the person who
    // wanders off to find a password, reset it, or check an email, and coming
    // back to a "Setup didn't finish" dialog for having been slow is the
    // opposite of a smooth first run. Closing the window is the real "I've
    // stopped" signal; while it is open, waiting is correct.
    async signIn(
      _ctx: OnboardingContext,
      origins: TrustedOrigins,
      signal?: AbortSignal,
    ): Promise<void> {
      const win = showSetup(origins);
      await waitForSignIn(origins.api, { signal, stop: stopOnClose(win) });
    },

    async chooseWorkspace(
      ctx: OnboardingContext,
      origins: TrustedOrigins,
      signal?: AbortSignal,
    ): Promise<{ workspaceId: string; workspaceName: string }> {
      // Already decided elsewhere (invite / deep link): only the NAME is missing.
      // Resolve it rather than asking the user to re-pick what they already picked.
      if (ctx.workspaceId) {
        const known = await fetchWorkspaceName(origins.api, ctx.workspaceId, signal);
        if (known) return { workspaceId: ctx.workspaceId, workspaceName: known };
        // The id came from an invite or a deep link — untrusted, and possibly for a
        // workspace this account can't see. Fail rather than inventing a name and
        // creating a folder for a workspace the grant will then reject.
        throw new Error("You don't have access to that workspace yet.");
      }

      // Create path: the set-up screen's picker. It lists and creates
      // workspaces itself, through the forwarder, and answers with an id. The id
      // is a request from a page, not proof of membership: it is resolved with
      // the membership-checked lookup before it is accepted, and a refused one
      // leaves the picker waiting instead of ending the flow. No deadline, for
      // the same reason as sign-in.
      const win = showSetup(origins);
      const chosen = await waitForAnswer(
        flow,
        "workspace-choice",
        win,
        async (
          id,
        ): Promise<
          | { value: { workspaceId: string; workspaceName: string } }
          | { refusal: "invalid" | "already-linked" | "no-access" }
        > => {
          if (!isValidWorkspaceId(id)) return { refusal: "invalid" };
          if (loadLinks().some((l) => l.workspaceId === id)) return { refusal: "already-linked" };
          const name = await fetchWorkspaceName(origins.api, id, signal);
          if (!name) return { refusal: "no-access" };
          return { value: { workspaceId: id, workspaceName: name } };
        },
        signal,
      );
      // Superseded: the driver checks `cancelled` and stays silent.
      if (chosen === null) throw new Error("Workspace selection was superseded.");
      return chosen;
    },

    async createFolder(ctx: OnboardingContext): Promise<FolderPlan> {
      // Resume/retry: reuse the folder already created for THIS flow rather than
      // re-planning (which would collide and mint "<Name> 2", stranding the first).
      if (ctx.folderRoot) {
        mkdirSync(ctx.folderRoot, { recursive: true });
        return { name: basename(ctx.folderRoot), root: ctx.folderRoot };
      }
      const name = settledWorkspaceName(ctx);
      const probes = folderProbes(ctx);
      for (;;) {
        const plan = await chooseFolder(flow, ctx, name, probes);
        if (plan) return plan;
      }
    },

    async discardEmptyFolder(root: string): Promise<void> {
      // Undo for a superseded run. `rmdirSync` WITHOUT `recursive` is the safety
      // property, not an oversight: it refuses on a non-empty directory, so the
      // only thing this can ever remove is a directory we just made and never
      // wrote to. If the user picked an existing folder of their own, or anything
      // landed in it meanwhile, this throws ENOTEMPTY and we leave it alone.
      // Failure is never worth surfacing — the flow that owned this run is already
      // gone, and a stray empty directory is a cosmetic problem, not a broken one.
      try {
        rmdirSync(root);
      } catch {
        // non-empty, already gone, or not ours to remove — all fine.
      }
    },

    async runGrant(ctx: OnboardingContext, origins: TrustedOrigins, signal?: AbortSignal) {
      if (!ctx.folderRoot) throw new Error("folder not created before grant");
      // Idempotent resume safety net: if the folder already holds a valid config
      // (a prior grant completed before the crash), adopt it instead of minting a
      // second key. Belt-and-braces with entryStep's `configPresent` fact. Re-auth
      // (forceGrant) deliberately bypasses this — the on-disk key is revoked.
      if (!ctx.forceGrant) {
        const existing = readFolderConfig(ctx.folderRoot);
        if (existing?.keyId && existing.workspaceId) {
          return { keyId: existing.keyId, workspaceId: existing.workspaceId };
        }
      }
      const workspaceId = ctx.workspaceId;
      if (!workspaceId) throw new Error("workspace not settled before grant");

      // The person's go-ahead, on the set-up screen's "Ready to sync": this
      // workspace, into this folder, with any limits on what the device may do.
      // The limits are a request from a page, so only their shape is accepted
      // here; the server decides whether they make sense.
      const win = showSetup(origins);
      const limits = await waitForAnswer<KeyLimits, "invalid">(
        flow,
        "sync-confirmation",
        win,
        async (value) => {
          const parsed = parseKeyLimits(value);
          return parsed ? { value: parsed } : { refusal: "invalid" as const };
        },
        signal,
      );
      if (limits === null) throw new GrantAbortedError();

      return mintFolderKey(
        {
          apiBase: origins.api,
          folderRoot: ctx.folderRoot,
          workspaceId,
          keyName: KEY_LABEL,
          // A key that may do everything its owner can is the default; only real
          // limits are sent.
          limits: limits.access === "read" || limits.folder ? limits : undefined,
        },
        { fetch: partitionFetch, revokeKey: (keyId) => revokeKey(origins.api, keyId), signal },
      );
    },

    async startSync(ctx: OnboardingContext): Promise<void> {
      if (!ctx.folderRoot || !ctx.workspaceId) throw new Error("incomplete grant context");
      // In a packaged app, NEVER install/start the launchd service while the stable
      // daemon binary is missing: cli's daemonInvocation() would fall back to
      // process.execPath — the Electron GUI — and bake that into the plist. Surface a
      // real (retryable) error instead; the ownership monitor installs the daemon.
      if (app.isPackaged && !existsSync(stableDaemonPath())) {
        throw new Error(
          "Treehouse's sync engine isn't installed yet. Please reopen the app and try again.",
        );
      }
      const account = await fetchAccountId(ctx.apiOrigin ?? ctx.appOrigin);
      try {
        await startSyncFolder({
          root: ctx.folderRoot,
          workspaceId: ctx.workspaceId,
          keyId: ctx.keyId,
          account,
          appOrigin: ctx.appOrigin,
        });
      } catch (e) {
        // `addLink` refuses a SECOND root for a workspace — but by this point the
        // grant has already minted a key and written it into the folder's config.
        // Rethrowing plainly left that key live on the server with no links.json
        // record, which is the one state no in-app path can revoke from (sign-out
        // and unlink both find keys by walking links.json). Same failure mode as an
        // unrevoked legacy link, reached from the other end.
        //
        // Revocation is best-effort and must not mask the real error: if it fails
        // too, the original refusal is still the thing the user needs to read.
        if (e instanceof WorkspaceAlreadyLinkedError) {
          await revokeFolderKey(ctx.folderRoot).catch((revokeErr: unknown) => {
            console.error("[onboarding] couldn't revoke the stranded key:", revokeErr);
          });
          throw new Error(
            `That workspace already syncs to ${e.existingRoot} on this Mac. ` +
              "A workspace can only have one folder here — move that folder instead, " +
              "or stop syncing it first.",
          );
        }
        throw e;
      }
    },

    // An open window shows the set-up screen's done screen ("… is growing", with
    // its offer to sync another workspace), whose link leads into the workspace.
    // With the window closed, the workspace itself opens.
    openWorkspace(ctx: OnboardingContext, origins: TrustedOrigins): void {
      if (getWorkspaceWindow()) showSetup(origins);
      else openWorkspaceWindow(bundleWorkspaceUrl(ctx.workspaceId), origins);
    },
  };
}