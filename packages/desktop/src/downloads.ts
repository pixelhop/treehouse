import { basename, extname, join } from "node:path";

/**
 * Where a download from the workspace window is saved: the Downloads folder,
 * under the name the server gave it, numbered like a browser does when that
 * name is taken ("notes.md", then "notes (1).md").
 *
 * Only the basename of the suggested name is used, so a name carrying a path
 * cannot place the file anywhere but `dir`. Chromium already sanitises it; this
 * keeps the guarantee local.
 */
export function uniqueDownloadPath(
  dir: string,
  suggested: string,
  exists: (path: string) => boolean,
): string {
  const name = basename(suggested.replace(/\\/g, "/")).trim() || "download";
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let candidate = join(dir, name);
  for (let n = 1; exists(candidate); n++) candidate = join(dir, `${stem} (${n})${ext}`);
  return candidate;
}
/**
 * What to tell someone whose download came back as a page instead of a file,
 * from that page's HTTP status.
 */
export function failedDownloadDetail(status: number): string {
  if (status === 404 || status === 410) {
    return "The file isn't there any more. Someone may have moved or deleted it.";
  }
  if (status === 401 || status === 403) {
    return "You may have been signed out, or no longer have access to it.";
  }
  return "Treehouse couldn't reach the server. Check your connection and try again.";
}