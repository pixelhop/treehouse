// The cli is consumed as a raw-TS library via its declared `./src/*` export map
// (packages/cli/package.json) — the shell bundles it rather than shelling out to
// the binary, so that subpath is an intentional public surface, not workspace luck.
import type { Config } from "cli/src/config";
import { saveConfig } from "cli/src/write-config";
import type { KeyLimits } from "shared/desktopOnboarding";

// Minting a synced folder's key, app side. The person is signed in inside the
// app and has confirmed the workspace, the folder and any limits on its screen,
// so main asks the API for the key directly, with the workspace partition's
// session, and writes it STRAIGHT into the folder's .treehouse/config.json. The
// key is never held anywhere else: not in the renderer, not in the resume record.
//
// The API's mint is membership-checked, so a workspace this account cannot use
// is refused there (403 or 404), whatever the screen sent.
//
// Pure and fetch-based, with everything injectable, so the request, the checks
// on the answer and the clean-up are unit-testable without Electron.

/** The mint answered with a key for another workspace than the one asked for. */
export class WorkspaceMismatchError extends Error {
  constructor(
    readonly expected: string,
    readonly got: string,
  ) {
    super(`minted workspace ${got} does not match onboarding workspace ${expected}`);
    this.name = "WorkspaceMismatchError";
  }
}

/** The session ended (the API answered 401), so the person has to sign in again. */
export class SessionEndedError extends Error {
  constructor() {
    super("Your session ended. Sign in again to finish.");
    this.name = "SessionEndedError";
  }
}

/** The signed-in account may not mint a key for that workspace (403 or 404). */
export class NoWorkspaceAccessError extends Error {
  constructor() {
    super(
      "This account doesn't have access to that workspace. Accept an invite to it with this account, or sign out and sign in with an account that has access.",
    );
    this.name = "NoWorkspaceAccessError";
  }
}

/** The flow was superseded or abandoned while the key was being minted. */
export class GrantAbortedError extends Error {
  constructor() {
    super("key mint aborted");
    this.name = "GrantAbortedError";
  }
}

export interface MintOptions {
  /** API origin (from the descriptor). Also written into the folder's config. */
  apiBase: string;
  /** The folder whose config the key is written into. */
  folderRoot: string;
  /** The workspace the key is for. The answer must name it. */
  workspaceId: string;
  /** The key's name in key management. */
  keyName: string;
  /** What the key may do. Omitted, it may do everything its owner can. */
  limits?: KeyLimits;
}

export interface MintDeps {
  /** A fetch that carries the workspace partition's session. */
  fetch: typeof fetch;
  /** Revoke a key by id with the same session. */
  revokeKey: (keyId: string) => Promise<void>;
  /** Aborts when the flow is superseded. */
  signal?: AbortSignal;
  /** Write the folder's config atomically. Defaults to the CLI's `saveConfig`. */
  writeConfig?: (root: string, cfg: Config) => void;
  /** Reports a clean-up revoke that failed (default: console.error). */
  onRevokeError?: (keyId: string, err: unknown) => void;
  /** How long the request may take. */
  timeoutMs?: number;
}

const MINT_TIMEOUT_MS = 15_000;

interface MintAnswer {
  id: string;
  key: string;
  workspaceId: string;
}

/** The parts of the API's answer the folder needs, or null when it is not one. */
export function parseMintAnswer(body: unknown): MintAnswer | null {
  if (typeof body !== "object" || body === null) return null;
  const { id, key, workspaceId } = body as Record<string, unknown>;
  if (typeof id !== "string" || id === "") return null;
  if (typeof key !== "string" || key === "") return null;
  if (typeof workspaceId !== "string" || workspaceId === "") return null;
  return { id, key, workspaceId };
}

/** What the person reads when the mint failed for a reason other than access. */
function failureMessage(status: number): string {
  if (status === 429) {
    return "Treehouse is busy right now. Wait a minute, then press Retry.";
  }
  if (status === 400) {
    return "Treehouse couldn't use those limits for this device. Press Retry to choose again.";
  }
  return `Treehouse couldn't connect this folder (HTTP ${status}). Check your connection, then press Retry.`;
}

/** Ask the server for the folder's key. */
function requestKey(opts: MintOptions, deps: MintDeps): Promise<Response> {
  const limits = opts.limits ? { access: opts.limits.access, folder: opts.limits.folder } : {};
  return deps.fetch(`${opts.apiBase}/api/keys`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: opts.keyName,
      actorType: "human",
      workspaceId: opts.workspaceId,
      ...limits,
    }),
    // A superseded flow does not abort the request itself: if the server has
    // already minted, the answer is needed to revoke what it minted.
    signal: AbortSignal.timeout(deps.timeoutMs ?? MINT_TIMEOUT_MS),
  });
}

/**
 * Mint a key for the folder and write it into the folder's config.
 *
 * Once the request has gone out a key may exist, so every way of not using it
 * revokes it: the flow was superseded meanwhile, the answer named another
 * workspace, or the config could not be written. The revoke is best-effort and
 * never hides the reason the mint did not finish.
 */
export async function mintFolderKey(
  opts: MintOptions,
  deps: MintDeps,
): Promise<{ keyId: string; workspaceId: string }> {
  const aborted = () => deps.signal?.aborted === true;
  const onRevokeError =
    deps.onRevokeError ??
    ((keyId: string, err: unknown) =>
      console.error(`[onboarding] couldn't revoke an unused key ${keyId}:`, err));
  const discard = (keyId: string) =>
    deps.revokeKey(keyId).catch((err: unknown) => onRevokeError(keyId, err));

  if (aborted()) throw new GrantAbortedError();
  const res = await requestKey(opts, deps).catch(() => {
    throw aborted()
      ? new GrantAbortedError()
      : new Error(
          "Treehouse couldn't reach the server to connect this folder. Check your connection, then press Retry.",
        );
  });
  if (res.status === 401) throw new SessionEndedError();
  if (res.status === 403 || res.status === 404) throw new NoWorkspaceAccessError();
  if (!res.ok) throw new Error(failureMessage(res.status));

  const answer = parseMintAnswer(await res.json().catch(() => null));
  if (!answer) {
    // A key may exist, but without its id there is nothing to revoke it by.
    throw new Error("Treehouse's server gave an answer this app doesn't understand.");
  }
  if (aborted()) {
    await discard(answer.id);
    throw new GrantAbortedError();
  }
  if (answer.workspaceId !== opts.workspaceId) {
    await discard(answer.id);
    throw new WorkspaceMismatchError(opts.workspaceId, answer.workspaceId);
  }
  const cfg: Config = {
    apiBase: opts.apiBase,
    apiKey: answer.key,
    workspaceId: answer.workspaceId,
    keyId: answer.id,
  };
  try {
    // force: a resumed flow may find a config the previous run left behind, and
    // the fresh key is the one that counts.
    (deps.writeConfig ?? ((root, c) => saveConfig(root, c, true)))(opts.folderRoot, cfg);
  } catch (err) {
    await discard(answer.id);
    throw err;
  }
  return { keyId: answer.id, workspaceId: answer.workspaceId };
}