import { homedir } from "node:os";
import { basename } from "node:path";
import type { DirNotice, DirStatus } from "cli/src/daemon";

// Pure mapping from daemon folder states to what the menubar renders. Kept out of
// tray.ts so the icon/label logic is exhaustively unit-testable (the Electron
// menu construction itself is covered by the U12 checklist). Tolerant of an
// unknown `state` from a newer daemon (degrades to the error rendering), matching
// the cli's own forward-compatibility rule.

export type AggregateState =
  | "synced"
  | "transferring"
  | "error"
  | "auth-lost"
  | "paused"
  | "stopped"
  | "idle";

/**
 * The state the menu shows for a folder. With the daemon down, `dir` is only the
 * last state the folder recorded, which can say "synced" for a folder nothing
 * has looked at since. A pause and a lost sign-in stay true without a daemon,
 * so they are kept; anything else is shown as sync not running.
 */
function shownState(dir: DirStatus, running: boolean): DirStatus["state"] | "stopped" {
  if (running || dir.state === "paused" || dir.state === "auth-lost") return dir.state;
  return "stopped";
}

/**
 * The single state the tray icon reflects across all folders. Priority is
 * attention-first: an auth-loss or error outranks sync not running, which
 * outranks in-progress transfer, which outranks steady states — so a problem is
 * never hidden behind a green icon. `running` is whether the daemon answered.
 */
export function aggregateState(dirs: DirStatus[], running = true): AggregateState {
  if (dirs.length === 0) return "idle";
  const states = dirs.map((d) => shownState(d, running));
  if (states.includes("auth-lost")) return "auth-lost";
  if (states.includes("error")) return "error";
  if (states.includes("stopped")) return "stopped";
  if (states.some((s) => s === "transferring" || s === "syncing")) return "transferring";
  if (states.every((s) => s === "paused")) return "paused";
  // Every folder, not just one: a state this build doesn't know (from a newer
  // daemon) must not be covered by a healthy folder next to it.
  if (states.every((s) => s === "synced" || s === "paused")) return "synced";
  return "idle";
}

/** A short tooltip summarising the aggregate state. */
export function trayTooltip(state: AggregateState): string {
  switch (state) {
    case "synced":
      return "Treehouse — up to date";
    case "transferring":
      return "Treehouse — syncing…";
    case "error":
      return "Treehouse — a folder needs attention";
    case "auth-lost":
      return "Treehouse — sign in needed";
    case "paused":
      return "Treehouse — paused";
    case "stopped":
      return "Treehouse — sync isn't running";
    default:
      return "Treehouse";
  }
}

/**
 * Icon variant name the tray should show for an aggregate state. Mapped to a
 * template image in tray.ts; kept as a string here so the mapping is testable.
 */
export function trayIconKind(state: AggregateState): "ok" | "sync" | "warn" | "idle" {
  switch (state) {
    case "synced":
      return "ok";
    case "transferring":
      return "sync";
    case "error":
    case "auth-lost":
    case "stopped":
      return "warn";
    default:
      return "idle";
  }
}

/**
 * A short text glyph shown as the tray TITLE so the menubar item is VISIBLE even
 * before template icon assets exist (an empty NativeImage renders zero-width). One
 * glyph per icon kind; swap for `setImage` once the template art lands.
 */
export function trayGlyph(kind: ReturnType<typeof trayIconKind>): string {
  switch (kind) {
    case "ok":
      return "🌳";
    case "sync":
      return "🔄";
    case "warn":
      return "⚠️";
    default:
      return "🌱";
  }
}

/**
 * A folder's state in a few words, for its menu title. Never the error's
 * reason: a menu title is one line, and a long reason made the whole menu as
 * wide as the screen. The reason is in the folder's submenu (`reasonLines`).
 */
export function humanState(dir: DirStatus, running = true): string {
  switch (shownState(dir, running)) {
    case "synced":
      return "Up to date";
    case "transferring":
      return "Syncing…";
    case "syncing":
      return dir.degraded ? "Reconnecting…" : "Starting…";
    case "paused":
      return "Paused";
    case "auth-lost":
      return "Sign in needed";
    case "stopped":
      return "Sync isn't running";
    default:
      // `error`, and any state a newer daemon reports that this build doesn't know.
      return "Error";
  }
}

/** The menu title for a folder: its basename + its state. */
export function folderTitle(dir: DirStatus, running = true): string {
  return `${basename(dir.root)} — ${humanState(dir, running)}`;
}

/** Past this many characters a menu line is cut at a word. */
const MENU_LINE = 70;

/**
 * Why a folder can't sync, as menu lines: one per sentence, each cut at a word
 * when it is too long for a menu. Empty when there is no reason to show, which
 * includes a daemon that isn't running: the reason it last recorded may no
 * longer be true.
 */
export function reasonLines(dir: DirStatus, running = true, width = MENU_LINE): string[] {
  if (!running || !dir.error) return [];
  return dir.error
    .trim()
    .split(/(?<=[.!?])\s+/)
    .flatMap((sentence) => wrapWords(sentence, width));
}

/** `text` in lines of at most `width` characters, cut between words. A word
 * longer than that has a line of its own. */
function wrapWords(text: string, width: number): string[] {
  return text.match(new RegExp(`\\S(?:.{0,${width - 1}}(?=\\s|$)|\\S*)`, "g")) ?? [];
}

// How long a refused change stays on the menu. Long enough to be seen by someone
// who only opens the menu once a day; the sync log keeps the record after that.
const NOTICE_WINDOW_MS = 24 * 60 * 60_000;
const NOTICES_SHOWN = 5;

/** A folder's refused changes from the last day. Tolerates an older daemon's status. */
export function recentNotices(dir: DirStatus, now = Date.now()): DirNotice[] {
  return (dir.notices ?? []).filter((n) => now - Date.parse(n.at) < NOTICE_WINDOW_MS);
}

/** The one-line headline for a folder's refused changes, or null when there are none. */
export function noticeHeadline(dir: DirStatus, now = Date.now()): string | null {
  const count = recentNotices(dir, now).length;
  if (count === 0) return null;
  const changes = count === 1 ? "1 change" : `${count} changes`;
  const why =
    dir.notices?.[0]?.reason === "key_folder" ? "outside this key's folder" : "view-only access";
  return `${changes} not synced, ${why}`;
}

/** One refused change, as a menu line: what happened to the user's work. */
export function noticeLine(notice: DirNotice): string {
  if (notice.outcome === "reverted") return `${notice.path}: reverted, your edit is saved`;
  if (notice.outcome === "restored") return `${notice.path}: restored after delete`;
  return `${notice.path}: not uploaded`;
}

/** Whether any folder is in the auth-lost state (drives the re-authenticate action). */
export function hasAuthLoss(dirs: DirStatus[]): boolean {
  return dirs.some((d) => d.state === "auth-lost");
}

/** The actions a folder's submenu can offer. tray.ts maps each id to a click. */
export type FolderActionId =
  | "open-folder"
  | "open-workspace"
  | "reauthenticate"
  | "pause"
  | "resume"
  | "relocate"
  | "unlink";

export interface FolderAction {
  id: FolderActionId;
  label: string;
}

export interface FolderMenu {
  /** Non-interactive line showing where the folder actually lives (R8). */
  path: string;
  /** Why the folder can't sync, when it can't: informational lines. */
  reason: string[];
  /** Refused local changes, informational: a headline, then the latest few. */
  notices: string[];
  actions: FolderAction[];
}

/** A path with the home directory collapsed to `~`, for display only. */
export function displayPath(path: string, home: string = homedir()): string {
  const h = home.endsWith("/") ? home.slice(0, -1) : home;
  if (path === h) return "~";
  return path.startsWith(`${h}/`) ? `~${path.slice(h.length)}` : path;
}

/**
 * What a folder's submenu shows. Which actions apply is a DECISION, so it lives
 * here rather than in the Electron menu builder (the convention doc names
 * per-folder action selection in tray.ts as exactly the smell to avoid).
 *
 * Pause/resume/re-authenticate are state-dependent; "Change Location…" and
 * "Unlink…" are always offered. Relocation deliberately stays available even for
 * an errored or auth-lost folder: a folder that has gone missing is one of the
 * cases the user most wants to fix from here, and `planRelocation` refuses with
 * its own explanation if the move can't be made safely — hiding the item would
 * only replace that explanation with silence.
 */
export function folderMenu(
  dir: DirStatus,
  opts: { home?: string; now?: number; running?: boolean; keyGone?: boolean } = {},
): FolderMenu {
  const { home, now = Date.now(), running = true } = opts;
  return {
    path: displayPath(dir.root, home),
    reason: reasonLines(dir, running),
    notices: [
      ...(noticeHeadline(dir, now) ? [noticeHeadline(dir, now) as string] : []),
      ...recentNotices(dir, now).slice(0, NOTICES_SHOWN).map(noticeLine),
    ],
    actions: [
      { id: "open-folder", label: "Open in Finder" },
      { id: "open-workspace", label: "Open Workspace" },
      stateAction(dir, opts.keyGone === true),
      { id: "relocate", label: "Change Location…" },
      { id: "unlink", label: "Stop Syncing This Folder…" },
    ],
  };
}

/** Pause, resume or re-authenticate, by state. A folder paused by signing out
 * has no key left to resume with (`Link.keyRevoked`): resuming it means
 * connecting it again, so it says Resume and does that. */
function stateAction(dir: DirStatus, keyGone: boolean): FolderAction {
  if (dir.state === "auth-lost") return { id: "reauthenticate", label: "Re-authenticate…" };
  if (dir.state !== "paused") return { id: "pause", label: "Pause Syncing" };
  return keyGone
    ? { id: "reauthenticate", label: "Resume Syncing…" }
    : { id: "resume", label: "Resume Syncing" };
}

/** What the menu's own Start, Pause and Resume items do; empty lists mean no item. */
export interface SyncControls {
  /** The sync service isn't running: offer to start it. */
  start: boolean;
  /** The folders Pause Syncing pauses. None while nothing runs: nothing is syncing. */
  pause: string[];
  /** The paused folders Resume Syncing resumes directly. */
  resume: string[];
  /** A folder paused by signing out, which Resume Syncing connects again. One:
   * connecting is a flow in the window, and the rest say Resume in their own menus. */
  reconnect?: string;
}

export function syncControls(
  dirs: DirStatus[],
  opts: { running: boolean; keyGone: (root: string) => boolean },
): SyncControls {
  const paused = dirs.filter((d) => d.state === "paused");
  return {
    start: !opts.running,
    pause: opts.running ? dirs.filter((d) => d.state !== "paused").map((d) => d.root) : [],
    resume: paused.filter((d) => !opts.keyGone(d.root)).map((d) => d.root),
    reconnect: paused.find((d) => opts.keyGone(d.root))?.root,
  };
}