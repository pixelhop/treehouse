// Desktop-app handoff helpers (U5). The invite page and the device-link page both
// need to (a) work out whether *this* visitor can run the macOS desktop app, and
// (b) build the `treehouse://` deep link the shell consumes. Keeping the logic here
// as pure functions lets both pages share one implementation and lets it be unit
// tested without mounting the Vue components.

// ── Platform detection ──────────────────────────────────────────────────────
// Mirrors link.vue's existing UA/arch handling exactly, extracted so the invite
// page reuses it rather than growing a second copy.

export type DetectedOS = "mac" | "windows" | "linux" | "mobile" | "unknown";
export type DetectedArch = "arm64" | "x64" | "unknown";

export interface PlatformInput {
  /** `navigator.userAgentData?.platform ?? navigator.platform` */
  platform?: string | null;
  /** `navigator.userAgent` */
  userAgent?: string | null;
  /** `navigator.maxTouchPoints` — modern iPads report a macOS UA but expose touch. */
  maxTouchPoints?: number;
  /** `navigator.userAgentData?.mobile` */
  uaMobile?: boolean;
}

export function detectOS(input: PlatformInput): DetectedOS {
  const plat = (input.platform ?? "").toLowerCase();
  const ua = (input.userAgent ?? "").toLowerCase();
  // Modern iPads report a macOS UA but expose touch points.
  if (/mac/.test(plat) && (input.maxTouchPoints ?? 0) > 1) return "mobile";
  if (input.uaMobile || /android|iphone|ipad|mobile/.test(ua)) return "mobile";
  if (/mac/.test(plat) || /mac os/.test(ua)) return "mac";
  if (/win/.test(plat) || /windows/.test(ua)) return "windows";
  if (/linux|x11/.test(plat) || /linux/.test(ua)) return "linux";
  return "unknown";
}

/** Classify the high-entropy arch hints Chromium exposes (best-effort). */
export function classifyArch(architecture?: string | null, bitness?: string | null): DetectedArch {
  const a = String(architecture ?? "").toLowerCase();
  if (a.includes("arm")) return "arm64";
  if (a === "x86" && String(bitness) === "64") return "x64";
  return "unknown";
}

/** The part of `navigator.userAgentData` that reports the architecture. */
export interface HighEntropySource {
  getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string; bitness?: string }>;
}

/**
 * The CPU architecture, where the browser exposes it (Chromium only, and
 * asynchronously). "unknown" everywhere else and whenever the browser refuses.
 */
export async function detectArch(source: HighEntropySource | undefined): Promise<DetectedArch> {
  try {
    const hv = await source?.getHighEntropyValues?.(["architecture", "bitness"]);
    return classifyArch(hv?.architecture, hv?.bitness);
  } catch {
    return "unknown";
  }
}

// ── Desktop-app support ─────────────────────────────────────────────────────
// v1 ships the macOS Apple-Silicon build only (the bundled SEA daemon is
// darwin-arm64-only). Everyone else gets the web path first-class; Intel Macs are
// told they're unsupported rather than being offered a download that won't run.

export interface DesktopSupport {
  /** Human label for the detected platform. */
  label: string;
  /** Whether the desktop app can be installed here (Mac Apple Silicon only). */
  supported: boolean;
  /** Why it's unsupported (empty when supported). */
  note: string;
}

const WEB_FALLBACK = "You can keep using Treehouse right here in your browser.";

// Folder sync has only been tested on a Mac. The Windows and Linux CLI builds
// exist, but until they have been tested nothing offers them.
export const COMING_SOON_NOTE = `Windows and Linux are coming soon — syncing a folder is Mac-only for now. ${WEB_FALLBACK}`;

export function desktopAppSupport(os: DetectedOS, arch: DetectedArch): DesktopSupport {
  switch (os) {
    case "mac":
      if (arch === "x64") {
        return {
          label: "macOS · Intel",
          supported: false,
          note: `The Treehouse desktop app is Apple-Silicon-only for now. ${WEB_FALLBACK}`,
        };
      }
      // arch === "unknown" reaches here on Safari/Firefox, where the high-entropy
      // UA hints that identify the CPU are Chromium-only. We can't tell an Intel Mac
      // from an Apple Silicon one there, and refusing the download outright would be
      // wrong for the majority — so offer it with a caveat rather than the silent
      // "supported" claim, which sent Intel users to a build that won't launch.
      return {
        label: arch === "arm64" ? "macOS · Apple Silicon" : "macOS",
        supported: true,
        note:
          arch === "unknown"
            ? "If the app doesn't open, your Mac may have an Intel chip — the desktop app is Apple-Silicon-only for now."
            : "",
      };
    case "windows":
      return {
        label: "Windows",
        supported: false,
        note: COMING_SOON_NOTE,
      };
    case "linux":
      return {
        label: "Linux",
        supported: false,
        note: COMING_SOON_NOTE,
      };
    case "mobile":
      return {
        label: "a phone or tablet",
        supported: false,
        note: `The desktop app runs on a Mac — Treehouse syncs a folder on your computer. ${WEB_FALLBACK}`,
      };
    default:
      return {
        label: "your computer",
        supported: false,
        note: `The desktop app is macOS-only for now. ${WEB_FALLBACK}`,
      };
  }
}

// The signed/notarized DMG is published by U11 to the R2 download bucket under a
// `desktop/` prefix that mirrors the CLI's `latest` layout. arm64-only for v1.
export const DESKTOP_DOWNLOAD_URL = "https://dl.trytree.house/desktop/latest/Treehouse-arm64.dmg";

// ── Deep link ───────────────────────────────────────────────────────────────
// Shape consumed by the desktop shell's URL router (U9):
//
//   treehouse://invite?token=<inviteToken>&workspace=<workspaceId>&origin=<appOrigin>
//
//   host `invite`  — selects the onboarding machine's invite entry point (U7/U9).
//   token          — the invite token. An ACCELERATOR only: acceptance already
//                    happened in the browser, so a lost/never-fired deep link costs
//                    nothing — first sign-in resolves membership by account.
//   workspace      — the joined workspace id, so the shell preselects it in the
//                    device grant (link.vue app mode) and focuses the window if the
//                    workspace is already linked.
//   origin         — the app (web) origin the invite was served from, so a
//                    self-hosted shell can discover the matching API origin via the
//                    well-known descriptor (U4/R15) with no user input.
//
// A scheme URL is untrusted input on the shell side: the router validates `origin`
// through the same TOFU + descriptor checks before it loads anything (U9).

export interface InviteDeepLinkParams {
  token: string;
  workspaceId?: string;
  appOrigin?: string;
}

export function buildInviteDeepLink(p: InviteDeepLinkParams): string {
  const q = new URLSearchParams();
  q.set("token", p.token);
  if (p.workspaceId) q.set("workspace", p.workspaceId);
  if (p.appOrigin) q.set("origin", p.appOrigin);
  return `treehouse://invite?${q.toString()}`;
}

// The second deep-link host (U7):
//
//   treehouse://open?workspace=<workspaceId>&origin=<appOrigin>
//
//   host `open`  — an *already installed* app is asked to take this workspace on.
//                  The shell focuses its window when the workspace is already
//                  linked to a folder, and enters onboarding at the folder step
//                  when it isn't (U6) — so this is safe to offer to someone who
//                  has never connected this particular workspace.
//   workspace    — required; without it there is nothing to open.
//   origin       — the web origin the link was served from, so a self-hosted shell
//                  finds the matching API (omitted → the shell's default origin).
//
// Shape mirrored in packages/desktop/src/contract.ts (`parseDeepLink`), which is
// the side that treats it as untrusted input.

export interface OpenDeepLinkParams {
  workspaceId: string;
  appOrigin?: string;
}

export function buildOpenDeepLink(p: OpenDeepLinkParams): string {
  const q = new URLSearchParams();
  q.set("workspace", p.workspaceId);
  if (p.appOrigin) q.set("origin", p.appOrigin);
  return `treehouse://open?${q.toString()}`;
}

// ── The connect hand-off (/connect) ─────────────────────────────────────────
// Creating a workspace on the web leaves the folder-sync half of the product
// invisible. /connect closes that gap, and the one decision it makes is which
// way to send this visitor. There are exactly three, and none of them is a dead
// end:
//
//   "download" — the desktop app runs here (Apple Silicon, or a Mac whose arch we
//                can't read). Offer the DMG, plus a treehouse://open link for
//                someone who already has it.
//   "cli"      — a computer the app won't run on (an Intel Mac), or one we
//                couldn't classify. Offer the CLI instead of a build that won't
//                launch.
//   "web"      — nothing to install here: a phone or tablet has no folder to
//                sync, and Windows and Linux are coming soon (their CLI builds
//                exist but have never been tested, so we don't offer them).
//                Stay in the browser.

export type ConnectOffer = "download" | "cli" | "web";

export function connectOffer(os: DetectedOS, arch: DetectedArch): ConnectOffer {
  if (desktopAppSupport(os, arch).supported) return "download";
  return os === "mac" || os === "unknown" ? "cli" : "web";
}

/** Where the CLI install scripts live (same host as the desktop DMG). */
export const CLI_DOWNLOAD_BASE = "https://dl.trytree.house";

const POSIX_INSTALL = `curl -fsSL ${CLI_DOWNLOAD_BASE}/install.sh | sh`;

/** One labelled install one-liner. */
export interface InstallOption {
  label: string;
  command: string;
}

/**
 * The install one-liner(s) for this platform.
 *
 * Windows and Linux get none: they are coming soon, and `connectOffer` keeps
 * them on the web path. Everything else gets the installer, labelled so a
 * machine we could not classify can tell the line is for a Mac.
 */
export function cliInstallOptions(os: DetectedOS): InstallOption[] {
  if (os === "windows" || os === "linux") return [];
  return [{ label: "macOS", command: POSIX_INSTALL }];
}

// ── Invite page view state ──────────────────────────────────────────────────
// The invite page's success state offers the app instead of auto-redirecting.
// `inviteView` is the single branch decision the template renders from.

export type InviteView = "loading" | "offer" | "invalid" | "invite";

export function inviteView(s: {
  loading: boolean;
  /** Accepted just now, or the viewer is already a member (idempotent accept). */
  accepted: boolean;
  error: boolean;
  previewValid: boolean;
}): InviteView {
  if (s.loading) return "loading";
  // Accepted (or already-a-member) wins over an "unavailable" preview: a returning
  // member of a spent single-use invite still gets the app offer, not a dead end.
  if (s.accepted) return "offer";
  if (s.error || !s.previewValid) return "invalid";
  return "invite";
}

// ── Workspace ids in a query ────────────────────────────────────────────────

/**
 * The workspace `/link` starts with selected: the one the query names when it is
 * one of the user's (the CLI's `--workspace`, which an agent setting up a
 * workspace passes), else a lone workspace, else none. Only a default: the
 * person still checks the code and can choose another.
 */
export function preselectedWorkspaceId(
  query: Record<string, unknown>,
  workspaceIds: string[],
): string {
  const id = requestedWorkspaceId(query);
  if (id && workspaceIds.includes(id)) return id;
  return workspaceIds.length === 1 ? (workspaceIds[0] ?? "") : "";
}

/** The raw workspace id from the query's `workspace`, unvalidated. `/connect` uses
 * it to name the workspace in its links; whatever it names is still checked by
 * the API. */
export function requestedWorkspaceId(query: Record<string, unknown>): string {
  // Vue router query values are string | null | (string | null)[].
  const raw = query.workspace;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw) && typeof raw[0] === "string") return raw[0];
  return "";
}