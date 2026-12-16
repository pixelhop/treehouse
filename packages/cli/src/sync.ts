import { ApiClient, AuthError } from "./api-client";
import type { Config } from "./config";
import { loadIndex, saveIndex } from "./index-store";
import { type Action, reconcile, recreated, type RemoteState } from "./reconcile";
import {
  applyAction,
  dirIdentity,
  folderProblem,
  localStateOf,
  NAME_CLASH,
  nameKey,
  type ScanEntry,
  FolderChangedError,
  ScanIncompleteError,
  ignored,
  scanLocal,
  type SyncContext,
  type SyncSummary,
  UNREADABLE,
} from "./sync-core";

export type { SyncSummary } from "./sync-core";

// A full pass that would delete at least this many local files is treated as a
// destructive accident (remote reset, or a baseline from another workspace),
// not a real batch of user deletions — so the files are kept and re-uploaded.
const MASS_DELETE_LIMIT = 25;

// Flush the baseline to disk every N applied paths. A full pass over a large
// workspace takes minutes; without an intermediate flush, a quit/crash/kill
// midway loses EVERY baseline the pass earned, and the next pass sees a tree
// full of files with no index — which reconciles to `create`, i.e. re-uploading
// the whole workspace. Flushing bounds that loss to the last batch. saveIndex is
// atomic (tmp + rename), so a partial baseline is always a valid one.
const INDEX_FLUSH_EVERY = 100;

interface Decision {
  path: string;
  localEntry: ScanEntry | undefined;
  action: Action;
}

// Decide every action first, so a destructive mass-delete can be detected
// before any file is touched. A local delete only fires when a baselined file
// is missing from the remote; if the remote came back empty (reset/wrong
// workspace) or a large batch would be deleted at once, that's almost never a
// real intent to wipe the folder — keep the local files and re-upload them.
function decideAll(
  { root, index, summary }: SyncContext,
  local: Map<string, ScanEntry>,
  remote: Map<string, RemoteState>,
): Decision[] {
  const paths = new Set<string>(
    [...local.keys(), ...remote.keys(), ...Object.keys(index)].filter((path) => !ignored(path)),
  );
  const clashing = nameClashes(root, remote.keys());
  const decisions = [...paths].map((path): Decision => {
    const localEntry = local.get(path);
    // A file we couldn't read is a file we know nothing about, and BOTH ways of
    // guessing lose data: "absent" deletes the team's copy, "unchanged" lets a
    // remote change pull over an unpushed local edit with no conflicted copy.
    // Decide nothing, report it, retry next pass (see scanOne).
    if (localEntry?.unreadable) {
      summary.failed.push({ path, reason: UNREADABLE, standing: "unreadable" });
      return { path, localEntry, action: { type: "noop" } };
    }
    // Two server files this folder holds as one: whichever is acted on, the
    // other is overwritten or deleted. Leave both, and the disk, as they are.
    if (clashing(path)) {
      summary.failed.push({ path, reason: NAME_CLASH, standing: "clash" });
      return { path, localEntry, action: { type: "noop" } };
    }
    const action = reconcile(localStateOf(localEntry), remote.get(path), index[path]);
    // That baseline is about bytes the server no longer has. Dropped now, so
    // nothing later (a retry, a file edited during its download) trusts its
    // version, which the server would accept, and replaces or deletes the new.
    if (recreated(remote.get(path), index[path])) delete index[path];
    return { path, localEntry, action };
  });
  // A rename that only changes capitals is a removal and a new file, and the
  // new one can only be written once the old one is gone. Only those go first:
  // after any other rename the new files are better up before the old ones go.
  const shared = nameClashes(root, paths);
  const goesFirst = (d: Decision) => REMOVALS.has(d.action.type) && shared(d.path);
  decisions.sort((a, b) => Number(goesFirst(b)) - Number(goesFirst(a)));

  // Not a file the server only renamed in capitals (a whole folder, perhaps):
  // it isn't gone, and uploading its old name again would make the two clash.
  const key = nameKey(root);
  const held = new Set([...remote.keys()].map(key));
  const deletions = decisions.filter(
    (d) => d.action.type === "deleteLocal" && !held.has(key(d.path)),
  );
  if (remote.size === 0 || deletions.length >= MASS_DELETE_LIMIT) {
    for (const d of deletions) {
      d.action = { type: "create" }; // keep local as the source of truth
      summary.refusedDeletes.push(d.path);
    }
  }
  return decisions;
}

const REMOVALS = new Set<Action["type"]>(["deleteLocal", "pushDelete", "dropIndex"]);

/** Whether a path names the same file here as another one in `known`. */
function nameClashes(root: string, known: Iterable<string>): (path: string) => boolean {
  const key = nameKey(root);
  const seen = new Map<string, number>();
  for (const p of known) seen.set(key(p), (seen.get(key(p)) ?? 0) + 1);
  return (path) => (seen.get(key(path)) ?? 0) > 1;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Apply per path, isolating failures. One unlucky path (a flaky upload, a
// transient 5xx, an unreadable local file) must NOT abort the pass: an
// exception escaping here would skip the caller's saveIndex, throwing away every
// baseline the pass earned. The next attempt would then re-decide `create` for
// everything already pulled and re-upload the whole workspace — and hit the
// same bad path again, so a folder could never finish its first sync. Failed
// paths keep their old baseline and are retried by the next pass.
//
// Two failures do end the pass, and are returned for the caller to act on: the
// folder is no longer the one the pass started in, or the key was refused (every
// remaining request would fail the same way).
async function applyAll(
  ctx: SyncContext,
  decisions: Decision[],
  stillMine: () => boolean,
  save: () => boolean,
  cancelled: () => boolean,
): Promise<FolderChangedError | AuthError | undefined> {
  let applied = 0;
  for (const { path, action, localEntry } of decisions) {
    if (cancelled()) return undefined;
    if (!stillMine()) return new FolderChangedError();
    try {
      await applyAction(ctx, path, action, localEntry);
    } catch (e) {
      if (e instanceof FolderChangedError || e instanceof AuthError) return e;
      ctx.summary.failed.push({ path, reason: errorText(e) });
      continue;
    }
    if (++applied % INDEX_FLUSH_EVERY === 0) save();
  }
  return undefined;
}

// Full reconcile pass: scan the whole tree, list the whole remote, reconcile the
// union of paths. Used for the one-shot `treehouse sync`, for the engine's
// initial bootstrap, and as the engine's periodic safety net. The per-path
// decision/apply logic lives in sync-core.ts.
// `oversizeWarned` lets a long-running caller (the watch engine) share one set
// across passes, so a file that stays over the limit is reported once for the
// process lifetime instead of on every full reconcile.
export async function runSync(
  root: string,
  cfg: Config,
  api: ApiClient = new ApiClient(cfg),
  oversizeWarned: Set<string> = new Set(),
  refusedCreates: Map<string, string> = new Map(),
  /** Set by a long-running caller that is stopping: the pass ends at the next path. */
  cancelled: () => boolean = () => false,
): Promise<SyncSummary> {
  const summary: SyncSummary = {
    pulled: [],
    pushed: [],
    deleted: [],
    conflicts: [],
    refusedDeletes: [],
    oversize: [],
    readOnly: [],
    failed: [],
  };

  // Root-liveness gate (R12): if the marker file is gone/unreadable, the tree
  // scan below would come back empty and every baselined file would reconcile to
  // a remote delete. Refuse the whole pass instead — leave the index untouched
  // and report the lost state — so a moved/trashed folder never wipes the team's
  // files. The full pass is one of the two propagation paths this guards; the
  // engine's watcher drain is the other.
  // The same gate also refuses a folder whose config names another workspace
  // (one moved into this one's place), which would otherwise be uploaded here.
  const problem = folderProblem(root, cfg);
  if (problem) {
    summary.rootLost = problem;
    return summary;
  }
  // And it holds for the whole pass, not just its start: a folder moved away
  // part-way would make every file not yet reached look deleted, and writing
  // the baseline would recreate `.treehouse/` at the vacated path.
  // Its config is checked each time too: relinked in place to another workspace,
  // it is no more this pass's folder than one moved in.
  const dir = dirIdentity(root);
  const stillMine = () => !folderProblem(root, cfg) && dirIdentity(root) === dir;

  const index = loadIndex(root, cfg.workspaceId);
  // `oversizeWarned` is the CALLER's set, not a fresh one: the watch engine shares
  // one across passes so a persistently-oversized file is reported once per
  // process rather than on every full reconcile.
  const ctx: SyncContext = {
    root,
    api,
    index,
    summary,
    oversizeWarned,
    refusedCreates,
    stillMine,
  };

  // A failed tree walk yields no entries, not "no files" — acting on it would
  // reconcile every baselined path to a remote delete. Refuse the pass the same
  // way a lost root does: nothing scanned, nothing propagated, index untouched.
  let local: Map<string, ScanEntry>;
  try {
    local = scanLocal(root, index);
  } catch (e) {
    if (e instanceof ScanIncompleteError) {
      summary.rootLost = "unreadable";
      return summary;
    }
    throw e;
  }
  const remoteList = await api.list();
  if (!stillMine()) {
    summary.rootLost = folderProblem(root, cfg) ?? "missing";
    return summary;
  }
  const remote = new Map<string, RemoteState>(
    remoteList.map((e) => [e.path, { version: e.version, hash: e.hash }]),
  );

  // Writes the baseline, unless the folder is no longer this pass's to write to.
  const save = () => {
    const mine = stillMine();
    if (mine) saveIndex(root, index, cfg.workspaceId);
    return mine;
  };
  const ended = await applyAll(ctx, decideAll(ctx, local, remote), stillMine, save, cancelled);
  if (ended instanceof FolderChangedError || !save()) {
    summary.rootLost = folderProblem(root, cfg) ?? "missing";
    return summary; // the baseline stays as it was: nothing more is written
  }
  // Surface a refused key only now that the baseline is safely on disk.
  if (ended) throw ended;
  return summary;
}