// Pure two-way reconcile core. Given the three states for a path — local
// (on disk), remote (cloud version), and index (last-synced baseline) — decide
// the single action to take. Keeping this pure makes the dangerous logic
// (especially deletes) unit-testable without any IO.
//
// The guiding rule, mirrored from the server: an edit always beats a stale
// delete (resurrection over loss); deletes propagate only when the other side
// didn't touch the file.

export interface LocalState {
  hash: string;
}
export interface RemoteState {
  version: number;
  /** sha256 of the server's bytes, when the server says (its file list does). */
  hash?: string;
}
export interface IndexEntry {
  version: number;
  hash: string;
  // Optional fast-path metadata: when a file's mtime+size are unchanged from the
  // last sync, scanLocal reuses `hash` instead of re-reading and re-hashing.
  mtime?: number;
  size?: number;
}

export type Action =
  | { type: "noop" }
  | { type: "pull" } // download remote -> local, update index
  // Upload a new local file (If-None-Match: *); on 412 pull conflicted copy.
  // `onRemote`: the server already has this path too, so this is not really new.
  | { type: "create"; onRemote?: true }
  | { type: "push"; baseVersion: number } // update remote (If-Match); on 412 pull conflicted copy
  | { type: "pushDelete"; baseVersion: number } // delete remote (If-Match)
  | { type: "deleteLocal" } // remove local file, drop index
  | { type: "accessLost" } // server revoked our access: drop local + index, never re-push
  | { type: "dropIndex" }; // both gone; forget the path

// `accessLost` is NOT produced by reconcile() — it is driven externally by an
// `access_revoked` change-feed event (the owner made the node private). Unlike
// `deleteLocal` it must fire even when the file has unpushed local edits: the
// member has lost access, so the edit can't be pushed and the local copy must
// go. That is why it bypasses the resurrection-over-loss rule below.

export function reconcile(
  local: LocalState | undefined,
  remote: RemoteState | undefined,
  index: IndexEntry | undefined,
): Action {
  if (!index) return firstSight(local, remote);
  // The same version with other bytes: deleted and recreated on the server
  // under a number this baseline already holds (history from before versions
  // carried on past a delete). The baseline then describes neither side, so an
  // edit here goes up as a new file, which the server keeps as a conflicted
  // copy: pushed on base v1 it would be accepted, over bytes never seen here.
  if (recreated(remote, index)) {
    return local && local.hash !== index.hash
      ? { type: "create", onRemote: true }
      : { type: "pull" };
  }
  return sinceBaseline(local, remote, index);
}

/** The server holds other bytes under the very version this baseline records. */
export function recreated(remote: RemoteState | undefined, index: IndexEntry | undefined): boolean {
  return (
    index !== undefined &&
    remote?.version === index.version &&
    remote.hash !== undefined &&
    remote.hash !== index.hash
  );
}

// No baseline: the path is new to sync on one or both sides.
function firstSight(local: LocalState | undefined, remote: RemoteState | undefined): Action {
  if (local && remote) return { type: "create", onRemote: true }; // both-new same path -> server arbitrates (412 -> pull copy)
  if (local) return { type: "create" };
  if (remote) return { type: "pull" };
  return { type: "noop" };
}

function sinceBaseline(
  local: LocalState | undefined,
  remote: RemoteState | undefined,
  index: IndexEntry,
): Action {
  if (!local || !remote) return deletedOnASide(local, remote, index);
  // Edits. Both changed -> push -> 412 -> pull conflicted copy.
  if (local.hash !== index.hash) return { type: "push", baseVersion: index.version };
  return remote.version !== index.version ? { type: "pull" } : { type: "noop" };
}

function deletedOnASide(
  local: LocalState | undefined,
  remote: RemoteState | undefined,
  index: IndexEntry,
): Action {
  // Both sides deleted -> converge.
  if (!local && !remote) return { type: "dropIndex" };
  // Delete vs edit -> the edit wins (resurrection over loss); delete vs
  // untouched -> propagate the delete.
  if (!local) {
    return remote?.version !== index.version
      ? { type: "pull" }
      : { type: "pushDelete", baseVersion: index.version };
  }
  return local.hash !== index.hash ? { type: "create" } : { type: "deleteLocal" };
}