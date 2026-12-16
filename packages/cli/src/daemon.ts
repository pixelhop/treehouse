import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuthError } from "./api-client";
import { configFingerprint, loadConfig } from "./config";
import { createEngine, type Engine } from "./engine";
import { serveIpc } from "./ipc";
import { rotatingLog } from "./log-file";
import { type Link, loadLinks } from "./links-store";
import { ensureAppDir, ensureLogDir, logFilePath, pidPath } from "./paths";
import { FOLDER_PROBLEM, rootAlive, type SyncNotice } from "./sync-core";
import { fetchLatest, writeLatestSeen } from "./update";

// The background daemon: supervises one sync engine per linked directory (from
// links.json), isolating per-directory failures so one bad folder can't take the
// rest down, and serves status/stop/reload over the IPC socket. A single-instance
// pid guard prevents two daemons; SIGTERM drains every engine and exits cleanly.

export interface DirStatus {
  root: string;
  workspaceId: string;
  // `syncing` = starting/running; `synced` = caught up & idle; `transferring` =
  // actively moving bytes; `error` = transient/root-lost (see `error` reason);
  // `auth-lost` = key revoked/expired (terminal until re-auth); `paused`.
  // Old on-disk state.json files only ever carry syncing/error/paused — readers
  // must tolerate the narrower set.
  state: "syncing" | "synced" | "transferring" | "error" | "auth-lost" | "paused";
  degraded: boolean;
  error?: string;
  since: string;
  /** Recent local changes the server refused (newest first). Absent from older daemons. */
  notices?: DirNotice[];
}

export type DirNotice = SyncNotice & { at: string };

// A few are enough to say what happened. The sync log keeps the full record.
const NOTICE_LIMIT = 20;

const RETRY_MS = 30_000;
// A folder whose key was refused backs off to a longer wait: signing in again
// sends a reload, which starts it at once, so this retry only matters if
// nothing else happens — but a key that was refused for a moment (a deploy, a
// clock skew) shouldn't keep the folder stopped for five minutes.
const AUTH_RETRY_MAX_MS = 5 * 60_000;

/** Wait before retrying a folder that failed to start, `attempt` refusals in. */
export function startRetryMs(auth: boolean, attempt: number): number {
  return auth ? Math.min(AUTH_RETRY_MAX_MS, RETRY_MS * 2 ** attempt) : RETRY_MS;
}
const UPDATE_CHECK_MS = 24 * 60 * 60_000;

export function readPid(): number | undefined {
  try {
    const pid = Number.parseInt(readFileSync(pidPath(), "utf8").trim(), 10);
    return Number.isInteger(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** True if a daemon process is recorded and still alive. */
export function isDaemonAlive(): boolean {
  const pid = readPid();
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0); // signal 0 = liveness probe
    return true;
  } catch {
    return false; // stale pid (process gone) or not ours
  }
}

let appendLog: ((line: string) => void) | undefined;
function logLine(scope: string, msg: string): void {
  appendLog ??= rotatingLog(logFilePath());
  appendLog(`${new Date().toISOString()} [${scope}] ${msg}\n`);
}

export async function runDaemon(): Promise<void> {
  if (isDaemonAlive()) {
    console.error("treehouse daemon is already running");
    process.exit(1);
  }
  ensureAppDir();
  ensureLogDir();
  writeFileSync(pidPath(), String(process.pid));

  const engines = new Map<string, Engine>();
  const statuses = new Map<string, DirStatus>();
  const notices = new Map<string, DirNotice[]>();
  // Credential each running engine was built with, so `reload` can spot a folder
  // that has been re-keyed underneath it.
  const fingerprints = new Map<string, string>();
  // The last start failure logged per folder, so a folder retried every 30
  // seconds for days logs its failure once, not on every attempt.
  const startErrors = new Map<string, string>();
  const authRefusals = new Map<string, number>(); // start-ups refused in a row, per folder
  let stopping = false;

  /** True when the folder's on-disk credential differs from the running engine's. */
  function credentialChanged(root: string): boolean {
    const running = fingerprints.get(root);
    if (running === undefined) return false;
    try {
      return configFingerprint(loadConfig(root)) !== running;
    } catch {
      // Unreadable/absent config: nothing trustworthy to compare against, so
      // leave the engine alone rather than tearing down a working sync.
      return false;
    }
  }

  function record(link: Link, state: DirStatus["state"], engine?: Engine, error?: string): void {
    const status: DirStatus = {
      root: link.root,
      workspaceId: link.workspaceId,
      state,
      degraded: engine?.degraded() ?? false,
      error,
      since: new Date().toISOString(),
      notices: notices.get(link.root),
    };
    statuses.set(link.root, status);
    // Never mkdir/write into a root that failed its liveness check (R12):
    // recreating `.treehouse/` under a moved/trashed folder would leave a stray
    // empty dir and could fake a "reappeared" signal. The in-memory status above
    // still carries the error for IPC/`status`; only the on-disk mirror is
    // skipped while lost.
    if (!rootAlive(link.root)) return;
    try {
      mkdirSync(join(link.root, ".treehouse"), { recursive: true });
      writeFileSync(join(link.root, ".treehouse", "state.json"), JSON.stringify(status, null, 2));
    } catch {
      // a missing/unwritable dir is surfaced via the error state instead
    }
  }

  async function startDir(link: Link): Promise<void> {
    if (link.paused) {
      record(link, "paused");
      return;
    }
    // Claim the root BEFORE any await. `engine.start()` runs a full bootstrap —
    // minutes on a large folder over a flaky link — and registering only after
    // it resolved left a window where `reload()` (the desktop shell sends one on
    // sign-in, folder changes, "Start sync") saw no engine for this root and
    // started a SECOND one. The map keeps the last, so every earlier duplicate
    // kept running unreferenced — same folder, same credential, its own
    // in-memory baseline. Each duplicate then answers the same filesystem event with its
    // own `create`, and one snapshot-then-rebase becomes a pile of byte-
    // identical conflicted copies stamped milliseconds apart.
    if (engines.has(link.root)) return;
    let engine: Engine | undefined;
    try {
      const cfg = loadConfig(link.root);
      // The link remembers which workspace this folder belongs to. Another
      // workspace's folder put at the path would otherwise be synced with the
      // key it carries — the engine refuses it too, once running.
      if (cfg.workspaceId !== link.workspaceId) throw new Error(FOLDER_PROBLEM.foreign);
      engine = createEngine(link.root, cfg, {
        log: (m) => logLine(link.root, m),
        // Surface the engine's live folder-state transitions (synced /
        // transferring / error / auth-lost) so `status` reflects them in real
        // time. `record` skips the on-disk mirror while the root is lost; the
        // in-memory status still carries the reason for IPC.
        onNotice: (ns) => {
          const at = new Date().toISOString();
          const next = [...ns.map((n) => ({ ...n, at })), ...(notices.get(link.root) ?? [])].slice(
            0,
            NOTICE_LIMIT,
          );
          notices.set(link.root, next);
          const current = statuses.get(link.root);
          if (current) current.notices = next;
        },
        onState: (s) => {
          const e = engines.get(link.root);
          if (s.state === "error") record(link, "error", e, s.reason);
          else if (s.state === "auth-lost") record(link, "auth-lost", e, s.reason);
          else record(link, s.state, e);
        },
      });
      engines.set(link.root, engine);
      fingerprints.set(link.root, configFingerprint(cfg));
      await engine.start();
      // A `reload` during startup may have unlinked or re-keyed this folder and
      // already stopped us. Don't report a stopped engine as syncing.
      if (engines.get(link.root) !== engine) return;
      record(link, "syncing", engine);
      logLine(link.root, "syncing");
      startErrors.delete(link.root);
      authRefusals.delete(link.root);
    } catch (e) {
      // Release the claim so the retry below — or a later reload — can try
      // again, and make sure a half-started engine isn't left watching.
      if (engines.get(link.root) === engine) {
        engines.delete(link.root);
        fingerprints.delete(link.root);
      }
      await engine?.stop().catch(() => {});
      retryStart(link, e);
    }
  }

  // Report why a folder failed to start, and try again later.
  function retryStart(link: Link, e: unknown): void {
    const msg = e instanceof Error ? e.message : String(e);
    // Classify by TYPE, exactly as the running engine does for the same
    // failure mid-poll. An auth loss during bootstrap is still an auth loss:
    // reported as a generic folder error it surfaces as whichever file
    // happened to be in flight ("put <path> failed: 401") and the tray offers
    // no way out, when the actionable state is auth-lost + "Re-authenticate…".
    const auth = e instanceof AuthError;
    const attempt = auth ? (authRefusals.get(link.root) ?? 0) : 0;
    if (auth) authRefusals.set(link.root, attempt + 1);
    else authRefusals.delete(link.root);
    const retryMs = startRetryMs(auth, attempt);
    if (auth) {
      record(
        link,
        "auth-lost",
        undefined,
        "sign-in required — the workspace key was revoked or expired",
      );
    } else {
      record(link, "error", undefined, msg);
    }
    const line = `${auth ? "auth lost" : "error"}: ${msg}`;
    if (startErrors.get(link.root) !== line) {
      logLine(
        link.root,
        auth
          ? `${line} — retrying from ${retryMs / 1000}s, backing off to ${AUTH_RETRY_MAX_MS / 60_000} min`
          : `${line} — retrying every ${retryMs / 1000}s`,
      );
      startErrors.set(link.root, line);
    }
    setTimeout(() => {
      // Don't resurrect a dir the user has since unlinked or paused.
      const stillActive = loadLinks().some((l) => l.root === link.root && !l.paused);
      if (!stopping && stillActive && !engines.has(link.root)) void startDir(link);
    }, retryMs).unref();
  }

  // Forget every folder that is no longer linked, engine or not. A paused
  // folder has no engine, so a move or unlink of one used to leave its old
  // path in `status` for good: a phantom row in the app's menu per move.
  function forgetUnlinked(links: Link[]): void {
    const linked = new Set(links.map((l) => l.root));
    for (const root of statuses.keys()) {
      if (linked.has(root)) continue;
      statuses.delete(root);
      notices.delete(root);
      startErrors.delete(root);
    }
  }

  // Re-read links.json and reconcile running engines with the desired set.
  async function reload(): Promise<void> {
    const links = loadLinks();
    const wanted = new Set(links.filter((l) => !l.paused).map((l) => l.root));
    for (const [root, engine] of engines) {
      // A folder that was re-keyed under a running engine (the menubar's
      // "Re-authenticate…" mints a fresh key into .treehouse/config.json and
      // revokes the old one) must be restarted, not left alone: the engine
      // captured its credential at construction and would keep 401-ing with the
      // revoked key while every other client works with the new one. Reconciling
      // by root alone silently made re-auth a no-op for exactly the folders that
      // needed it.
      const rekeyed = wanted.has(root) && credentialChanged(root);
      if (rekeyed) logLine(root, "credentials changed — restarting sync");
      if (rekeyed || !wanted.has(root)) {
        await engine.stop().catch(() => {});
        engines.delete(root);
        fingerprints.delete(root);
      }
    }
    forgetUnlinked(links);
    for (const link of links) {
      if (!engines.has(link.root)) await startDir(link);
    }
    // A reload is someone acting on their folders (signing in, resuming, a
    // `treehouse` command): retry anything that is waiting out a failure now.
    for (const engine of engines.values()) engine.wake();
  }

  async function shutdown(): Promise<void> {
    if (stopping) return;
    stopping = true;
    logLine("daemon", "shutting down");
    for (const engine of engines.values()) await engine.stop().catch(() => {});
    await ipc.close();
    rmSync(pidPath(), { force: true });
    process.exit(0);
  }

  const ipc = serveIpc(async (req) => {
    if (req.cmd === "status") return { ok: true, dirs: [...statuses.values()] };
    if (req.cmd === "reload") {
      await reload();
      return { ok: true };
    }
    if (req.cmd === "stop") {
      setTimeout(() => void shutdown(), 50).unref();
      return { ok: true };
    }
    // Structured error (with a machine-readable code) so a newer client probing
    // an unknown verb fails cleanly instead of hanging on no response.
    return { ok: false, code: "unknown_command", error: `unknown command: ${req.cmd}` };
  });

  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());

  // Passive update awareness: record the latest published version on start and
  // daily, so `treehouse status` can surface "update available" with no network.
  const checkUpdate = async (): Promise<void> => {
    try {
      writeLatestSeen((await fetchLatest()).version);
    } catch {
      // offline / transient — try again next interval
    }
  };
  void checkUpdate();
  const updateTimer = setInterval(() => void checkUpdate(), UPDATE_CHECK_MS);
  updateTimer.unref();

  for (const link of loadLinks()) await startDir(link);
  logLine("daemon", `supervising ${engines.size} director(ies)`);

  await new Promise<void>(() => {}); // run until a signal/stop
}