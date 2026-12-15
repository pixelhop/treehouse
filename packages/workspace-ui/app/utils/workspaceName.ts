// The name a person typed for a new workspace, made into one the API accepts.
// The web app's and the desktop app's workspace steps both create workspaces, so
// both use this.

/** Matches MAX_NAME in packages/api/server/routes/api/workspaces/index.post.ts.
 * Capping lower here would silently truncate a name the server would have
 * accepted; capping higher would POST one it rejects. */
const MAX_WORKSPACE_NAME = 100;

/** A workspace name the API will accept: trimmed, non-empty, length-capped.
 * Returns null when there's nothing usable, so the caller can keep the button
 * disabled rather than POSTing a name the server will reject. */
export function normalizeWorkspaceName(raw: string): string | null {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_WORKSPACE_NAME);
}