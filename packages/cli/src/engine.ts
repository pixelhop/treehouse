import { ApiClient, AuthError, type RemoteChange, unreachable } from "./api-client";
import type { Config } from "./config";
import { loadCursor, saveCursor } from "./cursor-store";
import { type IndexMap, loadIndex, saveIndex } from "./index-store";
import type { RemoteState } from "./reconcile";
import {
  applyAction,
  dirIdentity,
  FOLDER_PROBLEM,
  FolderChangedError,
  type FolderProblem,
  folderProblem,
  maxFileBytes,
  NAME_CLASH,
  nameKey,
  reconcilePath,
  type SyncContext,
  type SyncNotice,
  type SyncSummary,
} from "./sync-core";
import { runSync } from "./sync";
import { startWatcher, type Watcher, type WatcherOptions } from "./watcher";

// ---------------------------------------------------------------------------
// Incremental near-real-time engine. Replaces the 5s full-scan poll loop with:
//   • a bootstrap (full reconcile once), then
//   • a change-feed poller (cloud->local deltas via ?sinceSeq), and
//   • a filesystem watcher (local->cloud, instant), feeding
//   • a coalescing queue whose work is SERIALIZED so index.json and cursor.json
//     never have racing writers, with a periodic full reconcile as the safety net.
// The pure reconcile decision (reconcile.ts) and per-path apply (sync-core.ts)
// are reused unchanged; this module only schedules them.
// ---------------------------------------------------------------------------

const DEFAULT_POLL_MS = 2000;
const DEFAULT_RECONCILE_MS = 5 * 60_000;
const PAGE_LIMIT = 500;
// How many paths to reconcile at once when draining a burst (e.g. a deleted
// folder with hundreds of children). Bounded so we don't flood the API.
const CONCURRENCY = 8;

// How long the poll loop waits after a poll that failed, or that left paths it
// couldn't apply: doubling from the poll interval up to a cap, and back to the
// poll interval after the first clean poll. A revoked key can wait longest:
// signing in again restarts the folder's engine (the daemon's reload spots the
// new key), so nothing waits on this retry. A lost network keeps a short cap so
// sync resumes soon after it returns. Paths that keep failing hold the feed
// cursor (their window is refetched and re-applied each time), so this cap is
// how late other remote changes in the folder can arrive while they fail;
// local changes upload through the watcher regardless.
const RETRY_CAP_MS = { auth: 5 * 60_000, network: 30_000, paths: 10_000 } as const;
export type RetryCause = keyof typeof RETRY_CAP_MS;

/** Wait before the next poll after `streak` failed polls in a row (1 = the first). */
export function retryDelay(streak: number, pollMs: number, cause: RetryCause): number {
  return Math.min(RETRY_CAP_MS[cause], pollMs * 2 ** Math.max(0, streak - 1));
}

/** Consecutive failures counted per cause: a new cause starts from the poll interval. */
export function createBackoff(pollMs: number): {
  after(cause: RetryCause): number;
  reset(): void;
} {
  let streak = 0;
  let last: RetryCause | undefined;
  return {
    after(cause) {
      if (cause !== last) streak = 0;
      last = cause;
      return retryDelay(++streak, pollMs, cause);
    },
    reset() {
      streak = 0;
      last = undefined;
    },
  };
}

// What a queued path needs reconciling against:
//   { remote }      — a poller event hint (the remote version, or undefined=deleted)
//   { local }       — a watcher event (remote derived from the index at process time)
//   { accessLost }  — an access_revoked event: drop the local copy unconditionally
export type Hint = { remote: RemoteState | undefined } | { local: true } | { accessLost: true };

/** Coalesce a new hint onto any pending one for the same path. */
export function coalesceHint(existing: Hint | undefined, incoming: Hint): Hint {
  // Losing access supersedes any other pending work for the path — the local
  // copy is going away regardless of a concurrent edit or remote version.
  if ("accessLost" in incoming) return incoming;
  if (existing && "accessLost" in existing) return existing;
  // A poller hint carries real remote state and always wins; a watcher hint must
  // not clobber a pending poller hint (local change is re-detected from disk
  // anyway when the path is reconciled).
  if ("local" in incoming) return existing && "remote" in existing ? existing : incoming;
  return incoming;
}

/**
 * Skip a change-feed event we already reflect: a non-delete event whose version
 * equals our index baseline for that path. Covers self-echo (our own push) and
 * already-applied pulls. Deletes never skip — they must drive deleteLocal /
 * resurrection through reconcile.
 */
export function shouldSkipChange(
  index: IndexMap,
  c: RemoteChange,
  // Paths an earlier event in the same page already queued. The index predates
  // the page, so for them it can't say whether this event is an echo: a file at
  // v1 that is deleted and then restored from the trash comes back as v1, and
  // skipping that restore would leave the delete to win until the next full
  // reconcile. Hints coalesce last-wins, so the later event must be queued.
  queuedThisPage?: ReadonlySet<string>,
): boolean {
  // Deletes and access-revocations never skip — both drive a local removal that
  // an index-version match must not suppress. (access_revoked carries a null
  // version today, but guard on the op so a future non-null version can't make
  // it skip and silently leave a private file on disk.)
  if (c.op === "delete" || c.op === "access_revoked") return false;
  if (queuedThisPage?.has(c.path)) return false;
  return c.version !== null && index[c.path]?.version === c.version;
}

/** What a change-feed event asks the engine to reconcile its path against. */
function hintFor(c: RemoteChange): Hint {
  if (c.op === "access_revoked") return { accessLost: true };
  if (c.op === "delete" || c.version === null) return { remote: undefined };
  return { remote: { version: c.version } };
}

const ACCESS_WORDS: Record<string, string> = {
  role: "you have view-only access to this workspace",
  grant: "you have view-only access to this item",
  key: "this folder's key is read-only",
  key_folder: "that's outside what this folder's key can reach",
};

/** One refused change, in words for the sync log and `treehouse sync`. */
export function readOnlyLine(n: SyncNotice): string {
  const why = ACCESS_WORDS[n.reason] ?? "you don't have write access";
  if (n.outcome === "reverted") {
    return `reverted ${n.path} — ${why}. Your edit is saved at ${n.savedTo}`;
  }
  if (n.outcome === "restored") return `restored ${n.path} — ${why}, so it can't be deleted`;
  return `not uploaded: ${n.path} — ${why}`;
}

const emptySummary = (): SyncSummary => ({
  pulled: [],
  pushed: [],
  deleted: [],
  conflicts: [],
  refusedDeletes: [],
  oversize: [],
  readOnly: [],
  failed: [],
});

// A live folder-state transition reported to the supervising daemon so `status`
// reflects real progress instead of a single write-at-start.
//   synced       — caught up and idle
//   transferring — actively pushing/pulling this cycle
//   error        — root lost, or a transient network failure (reason attached)
//   auth-lost    — 401/403: key revoked/expired, terminal until re-auth
export type EngineState =
  | { state: "synced" }
  | { state: "transferring" }
  | { state: "error"; reason: string }
  | { state: "auth-lost"; reason: string };

export interface EngineOptions {
  pollIntervalMs?: number;
  reconcileIntervalMs?: number;
  log?: (msg: string) => void;
  /** Injected client (tests); defaults to a real ApiClient(cfg). */
  api?: ApiClient;
  /** Injected filesystem-watcher backend (tests); defaults to chokidar. */
  watchFactory?: WatcherOptions["watchFactory"];
  /** Notified of local changes the server refused, once per change. */
  onNotice?: (notices: SyncNotice[]) => void;
  /** Notified when the folder's live state changes (root lost / recovered). */
  onState?: (s: EngineState) => void;
}

export interface Engine {
  bootstrap(): Promise<void>;
  /** Run one poll cycle; returns whether the page was full (more to drain) and
   * how many paths it couldn't apply. */
  pollOnce(): Promise<PollResult>;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** End a retry wait now, so the next poll runs at once. */
  wake(): void;
  degraded(): boolean;
}

export interface PollResult {
  applied: number;
  head: number;
  full: boolean;
  failed: number;
}

export function createEngine(root: string, cfg: Config, opts: EngineOptions = {}): Engine {
  const api = opts.api ?? new ApiClient(cfg);
  const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_MS;
  const reconcileMs = opts.reconcileIntervalMs ?? DEFAULT_RECONCILE_MS;
  const log = opts.log ?? (() => {});
  const onState = opts.onState ?? (() => {});

  let index: IndexMap = loadIndex(root, cfg.workspaceId);
  let cursor = 0;
  let indexDirty = false;
  // Oversized-file warnings are emitted once per path for the process lifetime,
  // not on every poll — this set survives across drains for that dedup.
  const oversizeWarned = new Set<string>();
  // Likewise new files the server refused, so they aren't re-offered every pass.
  const refusedCreates = new Map<string, string>();
  // Paths that failed to apply, with the reason last logged. A path that keeps
  // failing is retried on every pass; logging each attempt once filled
  // daemon.log to a gigabyte in a few days. Logged when a failure first
  // appears, when its reason changes, and when the path syncs again.
  const failing = new Map<string, string>();
  function noteFailure(path: string, reason: string): void {
    if (failing.get(path) === reason) return;
    failing.set(path, reason);
    log(`⚠ ${path} — ${reason} (will retry)`);
  }
  function noteSuccess(path: string): void {
    if (failing.delete(path)) log(`${path} — synced again`);
  }

  const pending = new Map<string, Hint>();
  let watcher: Watcher | undefined;
  let running = false;
  // Set by stop(). `start()` is a long await (a full bootstrap) that the
  // supervisor can stop midway — on shutdown, or on a reload that unlinks or
  // re-keys the folder. Without this flag the rest of start() would carry on
  // afterwards and bring up a watcher and poll loop nobody holds a handle to.
  let stopped = false;
  let reconcileTimer: ReturnType<typeof setInterval> | undefined;
  let endSleep: (() => void) | undefined; // ends the poll loop's current wait early
  let woken = false; // wake() arrived while no wait was under way

  // Is this still my folder? (R12) The watcher, the in-memory index and the
  // cursor all describe one directory: the one at the path when they were last
  // brought up to date. The path can stop holding it at any moment — a Finder
  // rename, a move to the Bin, a different folder put in its place — and then
  // a file that looks deleted only looks so because the folder has gone, and
  // the watcher reports nothing for whatever comes back. So:
  //   `syncedDir`  the directory (device + inode) the index and cursor are in
  //                step with; nothing local is applied unless the path still
  //                holds it, and every batch checks again.
  //   `watchedDir` the directory the current watcher reports on; cleared when
  //                it reports its root gone.
  //   `problem`    why the folder can't be synced at all (missing, unreadable,
  //                or another workspace's folder in its place), as reported.
  // When the path holds a usable folder that isn't `syncedDir`, or the watcher
  // is stale, the next poll or reconcile catches up first: a fresh watcher,
  // then a full pass, which reads the index that lives in that folder.
  let syncedDir: string | undefined;
  let watchedDir: string | undefined;
  let watchGen = 0; // the current watcher, so an old one's late calls are ignored
  let problem: FolderProblem | undefined;
  // Names the last full pass found two server files for that this folder can't
  // tell apart (see NAME_CLASH), by the folder's own name comparison.
  let clashes = new Set<string>();
  // A path's event couldn't be judged alone (see applyHint): the next poll
  // runs a full pass, which sees every name the server has.
  let passWanted = false;
  // A drain couldn't reach the server, so local changes it knows of didn't go
  // up and its hints are gone. The full pass that passWanted asks for finds
  // them on disk; until it has run, the folder doesn't read as synced and
  // further local hints aren't sent one by one into the outage.
  let cutOff = false;

  // Reported folder state, deduped: onState fires only on an actual transition,
  // so an idle caught-up engine doesn't re-emit `synced` every poll.
  let reportedState: EngineState | undefined;
  function report(s: EngineState): void {
    if (reportedState && JSON.stringify(reportedState) === JSON.stringify(s)) return;
    reportedState = s;
    onState(s);
  }

  /** Whether the folder can be synced at all, reporting any change in that. */
  function folderOk(): boolean {
    const now = folderProblem(root, cfg);
    if (now !== problem) {
      problem = now;
      if (now) {
        // Whatever comes back gets a fresh watcher and a full catch-up: a
        // watcher on a folder that was renamed away and back reports nothing.
        syncedDir = watchedDir = undefined;
        log(`sync suspended: ${FOLDER_PROBLEM[now]}`);
        report({ state: "error", reason: FOLDER_PROBLEM[now] });
      } else {
        log("folder reappeared — resuming sync");
        report({ state: "synced" });
      }
    }
    return now === undefined;
  }

  /** The path still holds the directory the index describes, still linked to
   * this workspace. A stat and a small read: cheap enough for every path. */
  function stillMine(): boolean {
    return syncedDir !== undefined && !folderProblem(root, cfg) && dirIdentity(root) === syncedDir;
  }

  /** In step: local changes can be applied as they come. */
  function inStep(): boolean {
    return stillMine() && (watcher === undefined || watchedDir === syncedDir);
  }

  // Single-threaded executor: every index/cursor mutation runs here, in order,
  // so there is never more than one writer and "flush index before cursor" holds.
  let chain: Promise<unknown> = Promise.resolve();
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = chain.then(fn, fn);
    chain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  function enqueue(path: string, hint: Hint): void {
    pending.set(path, coalesceHint(pending.get(path), hint));
  }

  // Whether there is pending work it is safe to apply, dropping what isn't. A
  // Finder move of the root fires an `unlink` per file, each of which would
  // reconcile to a `pushDelete`; a watcher on a folder that was swapped for
  // another reports on the wrong directory. Unless the folder is in step, the
  // whole queue goes: the catch-up that comes first looks at the disk instead.
  function drainable(): boolean {
    if (pending.size === 0) return false;
    if (!folderOk() || !inStep()) {
      pending.clear();
      return false;
    }
    return true;
  }

  // False when the path was left for a full pass instead.
  async function applyHint(
    ctx: SyncContext,
    path: string,
    hint: Hint,
    namesake: (path: string, removed: boolean) => boolean,
  ): Promise<boolean> {
    if ("accessLost" in hint) {
      // Forced removal — bypass reconcile() so an unpushed local edit can't
      // resurrect a node we no longer have access to.
      await applyAction(ctx, path, { type: "accessLost" });
      return true;
    }
    // An event alone can't tell a rename that only changes capitals from a
    // second file this folder can't hold, and acting on the wrong one
    // overwrites or deletes the other. A full pass sees every server name. But
    // an edit to a known clash stays here, as the pass would leave it: only a
    // removal on the server can end one.
    const removed = "remote" in hint && !hint.remote;
    if (!removed && clashes.has(nameKey(root)(path))) {
      ctx.summary.failed.push({ path, reason: NAME_CLASH, standing: "clash" });
      return true;
    }
    if (namesake(path, removed)) {
      passWanted = true;
      return false;
    }
    const known = index[path];
    const remote: RemoteState | undefined =
      "remote" in hint ? hint.remote : known ? { version: known.version } : undefined;
    await reconcilePath(ctx, path, remote);
    return true;
  }

  /** Whether a path shares its name here with another known path, or a known clash. */
  function namesakes(): (path: string, removed: boolean) => boolean {
    const key = nameKey(root);
    const known = new Map<string, number>();
    for (const p of Object.keys(index)) known.set(key(p), (known.get(key(p)) ?? 0) + 1);
    return (path, removed) => {
      const k = key(path);
      if (clashes.has(k)) return true;
      // A removal of a name this folder doesn't hold (one replayed after the
      // pass dealt with it) touches nothing: the scan reads the exact name.
      if (removed && !index[path]) return false;
      return (known.get(k) ?? 0) > (index[path] ? 1 : 0);
    };
  }

  // Drain the coalescing queue to empty, then persist the index once. Newly
  // enqueued paths (e.g. from the watcher firing mid-drain) are picked up by the
  // while-loop, so a burst collapses to one apply per path. Returns the number
  // of paths whose reconcile threw — the poller uses this to avoid advancing the
  // cursor past an event it failed to apply (which would otherwise skip it until
  // the periodic reconcile).
  async function drainPending(): Promise<number> {
    if (!drainable()) return 0;
    report({ state: "transferring" });
    const ctx: SyncContext = {
      root,
      api,
      index,
      summary: emptySummary(),
      oversizeWarned,
      refusedCreates,
      stillMine,
    };
    let failures = 0;
    // A revoked key surfaces on the transfer path too (get/put/delete), not only
    // on `changes()`. Left as a plain per-path failure it would be logged and
    // then buried under this drain's closing `synced` report — the daemon would
    // read as healthy while every write 401s. Hold the first one and finish the
    // drain (so successful paths still flush), then report + rethrow below.
    let authFailure: AuthError | undefined;

    const namesake = namesakes();
    // False when the folder stopped being this one during the path.
    const reconcileOne = async (path: string, hint: Hint): Promise<boolean> => {
      if (cutOff && "local" in hint) return true; // the coming pass sends it
      try {
        if (!(await applyHint(ctx, path, hint, namesake))) return true;
        indexDirty = true;
        failures += unapplied(ctx, path, hint);
      } catch (e) {
        if (e instanceof FolderChangedError) return false;
        failures += 1;
        authFailure ??= threw(path, e);
      }
      return true;
    };

    const kept = await applyInBatches(reconcileOne);
    // Never written into a folder that has gone (it would recreate `.treehouse/`
    // at the vacated path) or into another one; the catch-up reloads it.
    if (indexDirty && kept && stillMine()) saveIndex(root, index, cfg.workspaceId);
    indexDirty = false;
    logSummary(ctx.summary);
    if (!kept) {
      folderOk(); // say why, if the folder is gone
      // It may be back already. What was queued is lost either way, so catch up.
      syncedDir = undefined;
    }
    // A typed auth failure is terminal, so it must not be papered over by the
    // `synced` report below. Report it here (covering the watcher drain, which
    // has no poll-loop wrapper) and rethrow so the poll path leaves the cursor
    // put and backs off instead of advancing over events it never applied. It
    // goes first even when the folder also went: only signing in again fixes it.
    if (authFailure) failAuth(authFailure);
    // Cut short by the folder: its error stands, or the catch-up that follows
    // says how things are. Saying synced here would be wrong either way.
    if (!kept) return failures;
    // Transfer done: settle back to idle. A non-auth failure leaves the drain to
    // be retried, but the folder is still "synced" from the user's view (the
    // poller's own error reporting owns the transient unhappy paths).
    settle();
    return failures;
  }

  // Some paths end without throwing but unapplied: changed during the
  // download, say. They hold the cursor like a throw does (1), unless they are
  // standing conditions that no retry changes.
  function unapplied(ctx: SyncContext, path: string, hint: Hint): number {
    const failed = ctx.summary.failed.findLast((f) => f.path === path);
    if (failed) {
      noteFailure(path, failed.reason);
      return failed.standing ? 0 : 1;
    }
    // A `local` hint knows nothing of the remote side, so for a path whose
    // download failed it is a no-op, not a success; a full pass clears it.
    if (!("local" in hint)) noteSuccess(path);
    return 0;
  }

  /** A path's apply threw: note why, and hand back a lost sign-in. */
  function threw(path: string, e: unknown): AuthError | undefined {
    // Not this file's fault, and not logged per file (an offline burst is
    // thousands): the poll says the server is unreachable. Unless a full pass
    // got through and this file still failed (it always times out, say): asking
    // for another pass would run one on every poll, for as long as it fails.
    if (unreachable(e) && !failing.has(path)) {
      cutOff = passWanted = true;
      return undefined;
    }
    noteFailure(path, errMsg(e));
    return e instanceof AuthError ? e : undefined;
  }

  /** Idle again, unless local changes are known not to have gone up. */
  function settle(): void {
    report(cutOff ? { state: "error", reason: "waiting to reconnect" } : { state: "synced" });
  }

  function failAuth(e: AuthError): never {
    report({
      state: "auth-lost",
      reason: "sign-in required — the workspace key was revoked or expired",
    });
    throw e;
  }

  // Apply the queue in bounded-parallel batches so a bulk change (deleting a
  // folder with hundreds of children, an unzip, a big pull) doesn't become a
  // long line of one-at-a-time round trips. Paths are independent (distinct
  // index keys); the whole drain runs inside one `exclusive` turn and the index
  // is persisted once after, so the single-writer invariant holds. Paths
  // enqueued mid-drain (e.g. the watcher firing) are picked up by the loop.
  // The folder is checked before every batch, not just once: renamed while the
  // first batch uploads, the next one would see its files as deleted. Returns
  // false, with the rest of the queue dropped, if it stopped being this one.
  async function applyInBatches(
    apply: (path: string, hint: Hint) => Promise<boolean>,
  ): Promise<boolean> {
    while (pending.size > 0 && !stopped) {
      const kept =
        stillMine() &&
        !(await Promise.all(takeBatch().map(([p, h]) => apply(p, h)))).includes(false);
      if (!kept) {
        pending.clear();
        return false;
      }
    }
    return true;
  }

  function takeBatch(): Array<[string, Hint]> {
    const batch: Array<[string, Hint]> = [];
    for (const entry of pending) {
      batch.push(entry);
      if (batch.length >= CONCURRENCY) break;
    }
    for (const [path] of batch) pending.delete(path);
    return batch;
  }

  function logSummary(s: SyncSummary): void {
    const parts: string[] = [];
    if (s.pulled.length) parts.push(`↓ ${s.pulled.length}`);
    if (s.pushed.length) parts.push(`↑ ${s.pushed.length}`);
    if (s.deleted.length) parts.push(`✗ ${s.deleted.length}`);
    if (parts.length) log(`synced  ${parts.join("  ")}`);
    for (const c of s.conflicts) log(`⚠ conflict — both kept: ${c}`);
    logOversize(s);
    reportReadOnly(s);
  }

  // A change the server refused is the user's own work coming back, so it gets
  // said twice: the sync log for the record, and `onNotice` for the desktop app,
  // which has no other way to learn of it (the folder itself is still healthy).
  function reportReadOnly(s: SyncSummary): void {
    for (const n of s.readOnly) log(`⚠ ${readOnlyLine(n)}`);
    if (s.readOnly.length > 0) opts.onNotice?.(s.readOnly);
  }

  function logOversize(s: SyncSummary): void {
    for (const o of s.oversize) {
      log(`⚠ skipped ${o} — exceeds the ${maxFileBytes()}-byte upload limit`);
    }
  }

  // Paths a full pass couldn't apply. They kept their old baseline, so the next
  // pass (or a watcher event) retries them; the rest of the workspace is synced
  // and baselined either way. Logged rather than raised as a folder error: a
  // handful of flaky transfers is a transient condition the retry loop owns.
  function logFailures(s: SyncSummary): void {
    if (s.rootLost) return; // nothing was attempted
    const failed = new Set(s.failed.map((f) => f.path));
    for (const path of failing.keys()) if (!failed.has(path)) noteSuccess(path);
    for (const f of s.failed) noteFailure(f.path, f.reason);
  }

  // The full pass, shared by bootstrap / the periodic safety net / an access
  // regain. Threads the engine-owned `oversizeWarned` set through so an
  // over-limit file is reported once per process instead of being skipped
  // silently here (runSync's own summary is otherwise discarded) or re-warned on
  // every reconcile. Also adopts the baseline runSync persisted.
  async function fullSync(): Promise<SyncSummary> {
    const summary = await runSync(root, cfg, api, oversizeWarned, refusedCreates, () => stopped);
    if (summary.rootLost) {
      // The pass refused the folder or gave up part-way; it wrote nothing, and
      // the index it would have read is not this one's.
      folderOk();
      return summary;
    }
    index = loadIndex(root, cfg.workspaceId); // runSync persisted its own baseline; adopt it
    logOversize(summary);
    reportReadOnly(summary);
    logFailures(summary);
    const key = nameKey(root);
    clashes = new Set(summary.failed.filter((f) => f.standing === "clash").map((f) => key(f.path)));
    // Retry the paths that failed on the next poll rather than waiting for the
    // 5-minute safety net. A `local` hint makes the drain re-derive both sides
    // (disk scan + the now-persisted baseline) rather than trusting a stale
    // remote version from this pass. Not standing ones: no retry changes them.
    for (const f of summary.failed) if (!f.standing) enqueue(f.path, { local: true });
    return summary;
  }

  // A full pass, with the cursor moved to the head read before it (read BEFORE
  // the full list, so a write landing during the pass gets seq > cursor and is
  // replayed by the poller). It is the first sync, the periodic safety net and
  // the catch-up for a folder that came back or was replaced: then a fresh
  // watcher comes first, so a file saved before it is ready is found by the
  // pass and one saved after is reported by it. The pass reads the index that
  // lives in the folder, so unchanged files are not uploaded again. Returns the
  // pass's summary, or undefined if it didn't complete (the folder changed, a
  // stop) — then nothing is marked in step, and the next poll tries again.
  // Like a poll, a later pass leaves the cursor where it was if a path failed,
  // so the poll replays that window and retries it rather than leave it for
  // the next pass. Not past one page, though: the poll never gets beyond the
  // page a failing file is on, so staying there would leave every later change
  // to the next pass for as long as that file fails. The first sync always
  // moves it, rather than replay the whole feed for one failing file.
  async function fullPass(first = false): Promise<SyncSummary | undefined> {
    const dir = dirIdentity(root);
    if (!(await watching(dir))) return undefined;
    const headBefore = (await api.changes(0, 0)).head;
    const summary = await fullSync();
    if (summary.rootLost || stopped || dirIdentity(root) !== dir) return undefined;
    syncedDir = dir;
    passWanted = cutOff = false;
    const retrying = summary.failed.some((f) => !f.standing);
    const replay = !first && retrying && headBefore - cursor < PAGE_LIMIT;
    if (!replay) cursor = Math.max(cursor, headBefore);
    saveCursor(root, cursor);
    return summary;
  }

  /** Make sure the watcher reports on `dir`; false if stopped meanwhile. */
  async function watching(dir: string | undefined): Promise<boolean> {
    if (!watcher || watchedDir === dir) return true;
    await watcher.close();
    if (stopped) return false;
    watcher = watch();
    await watcher.ready; // close() releases this, so a stop() here can't hang
    if (stopped) return false;
    log("watching the folder again");
    return true;
  }

  async function bootstrap(): Promise<void> {
    const summary = await fullPass(true);
    if (!summary) return;
    log(
      `bootstrap: ${summary.pulled.length}↓ ${summary.pushed.length}↑ ${summary.deleted.length}✗`,
    );
    if (summary.refusedDeletes.length) {
      log(
        `⚠ kept ${summary.refusedDeletes.length} local file(s) the remote was missing (looks like a reset or wrong workspace) — re-uploaded instead of deleting`,
      );
    }
  }

  const IDLE: PollResult = { applied: 0, head: 0, full: false, failed: 0 };

  async function pollOnce(): Promise<PollResult> {
    return exclusive(async () => {
      // While the folder is missing, unreadable or another workspace's, skip
      // the whole cycle — no network, no apply (a pull would write into a dead
      // root). The next cycle checks again.
      if (!folderOk()) return IDLE;
      try {
        return await pollBody();
      } catch (e) {
        // Classify a network/API failure by TYPE, never by message string: a
        // 401/403 is a terminal auth loss (key revoked/expired), anything else is
        // transient. Report the state, then rethrow so the poll loop backs off and
        // retries — a transient error recovers to `synced` on the next good poll.
        if (e instanceof AuthError) {
          report({
            state: "auth-lost",
            reason: "sign-in required — the workspace key was revoked or expired",
          });
        } else {
          report({ state: "error", reason: "waiting to reconnect" });
          // Files a pass failed on may have failed because of this outage.
          if (unreachable(e) && failing.size > 0) passWanted = true;
        }
        throw e;
      }
    });
  }

  function watch(): Watcher {
    const gen = ++watchGen;
    watchedDir = dirIdentity(root);
    return startWatcher({
      root,
      onEvent: (e) => {
        if (gen !== watchGen) return; // a replaced watcher
        enqueue(e.path, { local: true });
        void exclusive(drainPending).catch((err) => {
          log(`watcher drain failed: ${errMsg(err)}`);
        });
      },
      onDegrade: (reason) => log(`watcher degraded to polling (${reason})`),
      // The root may already be back (a quick rename and undo) before any poll
      // sees it missing, so this alone must lead to a fresh watcher and a
      // catch-up for whatever changed in between.
      onRootGone: () => {
        if (gen === watchGen) watchedDir = undefined;
      },
      watchFactory: opts.watchFactory,
    });
  }

  // Queue a page of the change feed for the drain.
  function queueChanges(changes: RemoteChange[]): { applied: number; regainedAccess: boolean } {
    let applied = 0;
    let regainedAccess = false;
    const queued = new Set<string>();
    for (const c of changes) {
      // Regaining access to a subtree: the files aren't local yet, so a
      // single-path hint can't enumerate them (the event sits on the folder
      // root). Defer to a full reconcile after the drain, which re-lists.
      if (c.op === "access_granted") {
        regainedAccess = true;
        applied++;
        continue;
      }
      if (shouldSkipChange(index, c, queued)) continue;
      enqueue(c.path, hintFor(c));
      queued.add(c.path);
      applied++;
    }
    return { applied, regainedAccess };
  }

  // Move the cursor past a fully applied page; true when more pages remain.
  //
  // Advance on `nextSeq` (the last *scanned* seq, ACL-blind) not the last
  // visible event, so a page filtered entirely to `[]` for this caller still
  // moves the cursor forward instead of livelocking on the same window. Fall
  // back to the last visible event for a server that predates nextSeq.
  function advanceCursor(changes: RemoteChange[], head: number, nextSeq?: number): boolean {
    const advanceTo = nextSeq ?? changes.at(-1)?.seq ?? cursor;
    if (advanceTo > cursor) {
      cursor = advanceTo;
      saveCursor(root, cursor);
    }
    // More to drain immediately when the scan stopped short of head (a page
    // truncated by the limit, whether or not its rows were visible to us).
    return nextSeq !== undefined ? nextSeq < head : changes.length >= PAGE_LIMIT;
  }

  async function pollBody(): Promise<PollResult> {
    // Catch up first with a folder that came back or was replaced; until that
    // succeeds nothing local is applied to it.
    if ((passWanted || !inStep()) && !(await fullPass())) return IDLE;
    const { changes, head, nextSeq } = await api.changes(cursor, PAGE_LIMIT);
    const { applied, regainedAccess } = queueChanges(changes);
    const failures = await drainPending(); // applies + flushes index BEFORE the cursor advances
    // The folder went away while this window was in flight (checked even for
    // an empty page): the cursor must not pass it — and saving it would
    // recreate `.treehouse/` at the vacated path. The catch-up covers it.
    if (!stillMine()) return IDLE;
    // Pull the now-visible files. runSync re-lists the whole workspace, so it
    // picks up everything the access grant exposed regardless of subtree size.
    // Via fullSync (not a bare runSync) so this path keeps sharing the engine's
    // `oversizeWarned` set and still reports oversize files.
    if (regainedAccess && (await fullSync()).rootLost) return IDLE;
    // Only advance the cursor when every event in this window applied. If any
    // failed, leave the cursor put so the next poll re-fetches and retries the
    // window (succeeded paths re-apply as no-ops). Don't drain-immediately on a
    // failed full page, or we'd busy-loop the same failing window — the poll
    // loop backs off instead.
    const full = failures === 0 && advanceCursor(changes, head, nextSeq);
    // Caught up (no more to drain) → settle to idle. When `full`, more pages
    // remain — stay in whatever transferring state the drain reported.
    if (!full) settle();
    return { applied, head, full, failed: failures };
  }

  async function periodicReconcile(): Promise<void> {
    // Swallow transient network/API errors — a failed reconcile must not crash
    // the long-running daemon; the next interval retries.
    try {
      await exclusive(async () => {
        // A lost root would make runSync short-circuit and loadIndex read an
        // empty baseline off the dead path, clobbering our in-memory index — so
        // skip the whole reconcile while lost (and never advance the cursor).
        if (folderOk() && (await fullPass())) log("periodic reconcile complete");
      });
    } catch (e) {
      // Started, or due, while the server was down: the first poll that gets
      // through runs it, rather than the next interval.
      if (unreachable(e)) passWanted = true;
      log(`periodic reconcile failed: ${errMsg(e)}`);
    }
  }

  const backoff = createBackoff(pollMs); // polls in a row that failed or left paths unapplied
  let pollError: string | undefined; // the poll error last logged

  /** How long to wait after a poll; 0 when a full page means more to drain now. */
  function waitAfter({ full, failed }: PollResult): number {
    if (pollError !== undefined) log("poll working again");
    pollError = undefined;
    if (failed > 0) return backoff.after("paths");
    backoff.reset();
    return full ? 0 : pollMs;
  }

  function waitAfterError(e: unknown): number {
    const msg = errMsg(e);
    if (msg !== pollError) log(`poll error: ${msg} — retrying with backoff`);
    pollError = msg;
    return backoff.after(e instanceof AuthError ? "auth" : "network");
  }

  async function pollLoop(): Promise<void> {
    while (running) {
      let wait: number;
      try {
        wait = waitAfter(await pollOnce());
      } catch (e) {
        wait = waitAfterError(e);
      }
      if (wait > 0) await sleep(wait);
    }
  }

  function sleep(ms: number): Promise<void> {
    if (woken) {
      woken = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done(): void {
        clearTimeout(t);
        endSleep = undefined;
        resolve();
      }
      endSleep = done;
    });
  }

  function wake(): void {
    if (endSleep) endSleep();
    else woken = true; // mid-poll: skip the wait that follows it
  }

  async function start(): Promise<void> {
    // If the folder is already unusable at start, skip bootstrap (a full pass
    // that would misread the empty scan and, worse, recreate dirs under the
    // dead path). The poll loop checks again and catches up once it is back.
    if (folderOk()) {
      const existing = loadCursor(root);
      if (existing !== undefined) {
        cursor = existing;
        syncedDir = dirIdentity(root); // its own index came with it
      } else {
        // In the exclusive turn, so a stop() waits for it rather than return
        // while it is still downloading and about to save a cursor.
        await exclusive(bootstrap);
      }
    }
    if (stopped) return;

    watcher = watch();
    await watcher.ready;
    if (stopped) {
      await watcher.close();
      return;
    }

    running = true;
    void pollLoop();
    reconcileTimer = setInterval(() => void periodicReconcile(), reconcileMs);

    // The watcher ignores files that exist when it starts — so local files
    // added while the daemon was down, left unsynced by an interrupted run, or
    // saved between the first sync's scan and the watcher being ready, would
    // wait a whole reconcile interval to upload. Run one reconcile now.
    void periodicReconcile();

    log(`watching ${root} (poll ${pollMs}ms, cursor ${cursor})`);
  }

  async function stop(): Promise<void> {
    stopped = true;
    running = false;
    wake();
    if (reconcileTimer) clearInterval(reconcileTimer);
    await watcher?.close();
    await chain; // let the in-flight exclusive turn finish
  }

  return {
    bootstrap,
    pollOnce,
    start,
    stop,
    wake,
    degraded: () => watcher?.degraded() ?? false,
  };
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}