// Which platform is this page running on? Decided here and nowhere else, then
// provided to the workspace UI layer by plugins/platform.client.ts.
//
// The answer comes from the user agent, never from the URL: a marker on one
// address is gone the moment the person navigates, and anyone can put one on a
// link. The desktop app declares itself in the user agent (`shellUserAgent` in
// packages/desktop/src/security.ts) for every page its window loads, and
// Electron's default UA carries an `Electron/<version>` token for builds that
// predate that.

// `isDesktopShellUserAgent` itself lives in `shared`, because the API asks the
// same question (it keeps the shell's navigations off the byte Worker).
import { isDesktopShellUserAgent } from "shared";
import { browserPlatform } from "./browser";
import { desktopShellPlatform, type TreehouseBridge } from "./desktopShell";
import type { Platform } from "workspace-ui/app/platform/types";

/** Pick the platform from what the page can observe about its surface. */
export function resolvePlatform(surface: {
  userAgent: string | null | undefined;
  bridge: TreehouseBridge | null | undefined;
}): Platform {
  if (!isDesktopShellUserAgent(surface.userAgent)) return browserPlatform;
  return desktopShellPlatform(surface.bridge ?? null);
}

/**
 * The platform this page is running on, read from the live page.
 *
 * Client-only: called by plugins/platform.client.ts, which hands the answer to
 * the workspace UI layer before anything renders. Nothing is decided at build or
 * prerender time, so no build-time guess is ever frozen into the page. Neither
 * input changes within a document: the user agent is fixed, and the shell's
 * preload has exposed its bridge before any page script runs.
 */
export function currentPlatform(): Platform {
  return resolvePlatform({
    userAgent: navigator.userAgent,
    bridge: (window as Window & { treehouse?: TreehouseBridge }).treehouse,
  });
}