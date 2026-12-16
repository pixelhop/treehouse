import { mkdirSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

// The folder picker opens ON the suggested folder. macOS ignores a starting
// folder that doesn't exist and opens wherever it likes (Documents), so a
// suggestion of ~/Treehouse/<Name> that hadn't been made yet put Documents on
// screen under "Treehouse suggests the folder that's open", and "Sync here"
// then chose Documents. So the suggestion is made before the picker opens, and
// what was made for it is taken away again if the person doesn't use it.

/**
 * Make `path` (and any missing parents) so a picker can open on it. Returns the
 * undo: it removes exactly the folders this call made, deepest first, and only
 * while they are still empty (Finder's `.DS_Store` aside). A folder that was
 * already there is never touched, and neither is one the person put anything in,
 * nor `keep`, the folder they chose, which can be a parent made here.
 */
export function makeForPicker(path: string): (keep?: string) => void {
  let first: string | undefined;
  try {
    first = mkdirSync(path, { recursive: true });
  } catch {
    // Can't make it: the picker opens where macOS chooses, as before.
    return () => {};
  }
  if (first === undefined) return () => {}; // it was already there
  const made = first;
  return (keep) => {
    for (let dir = path; dir !== keep && removeIfEmpty(dir) && dir !== made; dir = dirname(dir)) {
      // keep climbing until the topmost folder this call made is gone
    }
  };
}

/** Remove an empty directory. False when it holds anything or can't be removed. */
function removeIfEmpty(dir: string): boolean {
  try {
    const entries = readdirSync(dir);
    if (entries.some((e) => e !== ".DS_Store")) return false;
    rmSync(join(dir, ".DS_Store"), { force: true });
    rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}