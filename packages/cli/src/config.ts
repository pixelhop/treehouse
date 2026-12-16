import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface Config {
  apiBase: string;
  apiKey: string;
  workspaceId: string;
  /** The minted key's id (the revocation handle). Optional — absent on configs
   * written before the device flow returned it, or by older CLIs. */
  keyId?: string;
}

const MISSING =
  "Missing config. Set TREEHOUSE_API_BASE, TREEHOUSE_API_KEY, TREEHOUSE_WORKSPACE_ID " +
  "or create .treehouse/config.json with { apiBase, apiKey, workspaceId }.";

// The daemon runs without a terminal, so this is what the app shows when macOS
// hasn't granted it the folder (Desktop, Documents, a removable drive…).
const NOT_ALLOWED =
  process.platform === "darwin"
    ? "Treehouse isn't allowed to read this folder. Allow it in System Settings > Privacy & Security > Files & Folders."
    : "Treehouse isn't allowed to read this folder. Check the folder's permissions.";

/** Why the config file couldn't be used, or undefined when it simply isn't there. */
function readProblem(e: unknown): string | undefined {
  const code = (e as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") return undefined;
  if (code === "EPERM" || code === "EACCES") return NOT_ALLOWED;
  // A fixed text: the parser's message quotes the file, and so can quote the key.
  return "This folder's .treehouse/config.json can't be read: it is damaged. Connect the folder again to repair it.";
}

/**
 * Resolve config from `<root>/.treehouse/config.json` with env-var overrides
 * (TREEHOUSE_API_BASE / TREEHOUSE_API_KEY / TREEHOUSE_WORKSPACE_ID). The key is
 * a workspace-scoped API key minted in the web app. Throws when the result is
 * incomplete, saying whether the file is absent, not allowed, or damaged.
 */
export function loadConfig(root: string): Config {
  let file: Partial<Config> = {};
  // Not fatal by itself: env vars may supply everything.
  let problem: string | undefined;
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(root, ".treehouse", "config.json"), "utf8"),
    );
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not a JSON object");
    }
    file = parsed as Partial<Config>;
  } catch (e) {
    problem = readProblem(e);
  }

  const apiBase = process.env.TREEHOUSE_API_BASE ?? file.apiBase;
  const apiKey = process.env.TREEHOUSE_API_KEY ?? file.apiKey;
  const workspaceId = process.env.TREEHOUSE_WORKSPACE_ID ?? file.workspaceId;

  if (!apiBase || !apiKey || !workspaceId) {
    throw new Error(problem ?? MISSING);
  }
  // Carry the revocation handle through only when the effective key is the one
  // the file recorded it for. If TREEHOUSE_API_KEY overrode the secret, the
  // file's keyId belongs to a different key — pairing them would hand a caller a
  // handle that revokes the wrong key.
  const keyId = process.env.TREEHOUSE_API_KEY ? undefined : file.keyId;
  return { apiBase, apiKey, workspaceId, ...(keyId ? { keyId } : {}) };
}

/**
 * Identity of the credential an engine is running with. A running engine holds
 * the key it was constructed with for the life of the process, so after a
 * re-auth (which mints a NEW key into the folder and revokes the old one) the
 * daemon must notice and restart that engine — otherwise it keeps authenticating
 * with a revoked key and 401s forever while every other client, using the new
 * key from the same file, works fine. Compared as a string so a caller can hold
 * it without holding the secret itself.
 */
export function configFingerprint(cfg: Config): string {
  return [cfg.apiBase, cfg.workspaceId, cfg.apiKey].join("|");
}