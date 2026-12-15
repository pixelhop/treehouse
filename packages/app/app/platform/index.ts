// Which platform is this page running on? Decided here and nowhere else.
//
// `?app=1` (see ~/utils/connect) does NOT answer this. That marker is put on a
// specific URL the shell loads for one step; it is gone the moment the user
// navigates anywhere else, so any page reached normally inside the shell — the
// workspace UI, and anything it navigates to — has no marker at all. That gap is
// exactly how "Download the Mac app" ended up being shown inside the Mac app.
//
// The user agent is the thing that survives navigation. The shell declares
// itself there (`shellUserAgent` in packages/desktop/src/security.ts), and
// Electron's default UA carries an `Electron/<version>` token for shells that
// predate that.

// `isDesktopShellUserAgent` itself lives in `shared`, because the API asks the
// same question (it keeps the shell's navigations off the byte Worker).
import { isDesktopShellUserAgent } from "shared";
import { browserPlatform } from "./browser";
import { desktopShellPlatform, type TreehouseBridge } from "./desktopShell";
import type { Platform } from "./types";

export type { DesktopFolder, Platform } from "./types";

/** Pick the platform from what the page can observe about its surface. */
export function resolvePlatform(surface: {
  userAgent: string | null | undefined;
  bridge: TreehouseBridge | null | undefined;
}): Platform {
  if (!isDesktopShellUserAgent(surface.userAgent)) return browserPlatform;
  return desktopShellPlatform(surface.bridge ?? null);
}

let resolved: Platform | undefined;

/**
 * The platform this page is running on.
 *
 * Client-only: without a window (prerender, SSR) it answers as a browser and
 * remembers nothing, so no build-time guess is ever frozen into the page. On the
 * client it is resolved once and kept. Neither input changes within a document:
 * the user agent is fixed, and the shell's preload has exposed its bridge before
 * any page script runs.
 */
export function usePlatform(): Platform {
  if (typeof window === "undefined" || typeof navigator === "undefined") return browserPlatform;
  resolved ??= resolvePlatform({
    userAgent: navigator.userAgent,
    bridge: (window as Window & { treehouse?: TreehouseBridge }).treehouse,
  });
  return resolved;
}