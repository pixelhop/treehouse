// Trusted-origin model for the shell. The workspace window shows the bundled UI
// (bundle-urls.ts) and, for the pages it does not have, the REMOTE web app; every
// security decision (navigation allow-list, trust-on-first-use) keys off which
// origins are trusted. This module is pure (no Electron) so the policy is
// unit-testable.

import { bundleOrigin } from "./bundle-urls";
import { parseDescriptor } from "./descriptor";

export interface TrustedOrigins {
  /** The web app origin: the deployed SPA whose invite, share and other pages
   * the workspace window loads, whose descriptor names the API, and whose
   * address the bundled UI uses for shareable links. */
  app: string;
  /** The API origin the SPA + daemon talk to (discovered via the well-known
   * descriptor, U4/U7). */
  api: string;
}

// The default hosted app origin. It (and any already-linked server) is trusted
// without prompting; ANY other origin must clear a trust-on-first-use
// confirmation (U7) before the shell loads it or mutates the allow-list.
// Overridable so dev / self-host builds can retarget — the exact value is a
// product config detail, not load-bearing to the security model.
export const DEFAULT_APP_ORIGIN = process.env.TREEHOUSE_APP_ORIGIN ?? "https://app.trytree.house";

/**
 * The origin of a URL string, or null if it doesn't parse or has no origin of
 * its own.
 *
 * Node's URL reports the origin "null" for every opaque URL: `data:`,
 * `javascript:`, `file:`, `about:srcdoc`, and any scheme it does not know,
 * including the bundled UI's `treehouse-app://app`. Passed through, "null"
 * would compare equal to every other "null", so this returns null for all of
 * them, and spells the bundle's origin out explicitly.
 */
export function normalizeOrigin(url: string): string | null {
  const bundle = bundleOrigin(url);
  if (bundle !== null) return bundle;
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/**
 * Whether two sets of origins name the same server: the same web app origin and
 * the same API origin. An origin that does not parse matches nothing.
 */
export function sameServer(a: TrustedOrigins, b: TrustedOrigins): boolean {
  const app = normalizeOrigin(a.app);
  const api = normalizeOrigin(a.api);
  return (
    app !== null && api !== null && app === normalizeOrigin(b.app) && api === normalizeOrigin(b.api)
  );
}

/** Whether an app origin is the built-in default hosted one (no TOFU needed). */
function isDefaultOrigin(appOrigin: string): boolean {
  const o = normalizeOrigin(appOrigin);
  return o !== null && o === normalizeOrigin(DEFAULT_APP_ORIGIN);
}

/**
 * Trust-on-first-use gate: does this app origin need an explicit confirmation
 * before the shell loads it, mutates the navigation allow-list, or trusts its
 * descriptor? True for ANY origin that is neither the default hosted one nor an
 * already-linked server. Any web page can fire a `treehouse://` URL with an
 * attacker-controlled origin, so an unknown origin is untrusted input — the shell
 * must supply the trust signal a browser's address bar normally provides.
 */
export function needsTrustPrompt(appOrigin: string, linkedOrigins: string[] = []): boolean {
  if (isDefaultOrigin(appOrigin)) return false;
  const o = normalizeOrigin(appOrigin);
  if (o === null) return true; // unparseable → prompt (and it will fail validation)
  return !linkedOrigins.some((l) => normalizeOrigin(l) === o);
}

/**
 * The server to open the window on when `appOrigin` can't be asked for its API
 * address right now (it is down, or this Mac is offline): the API address
 * recorded in the config of a folder connected through that same web app.
 * Null when no folder records one.
 *
 * Opening the window anyway is what lets the bundled UI say the server can't
 * be reached, and carry on by itself once it can. Trust is unchanged: the
 * caller passes only an origin this Mac already trusts, and the API address is
 * one this Mac already syncs with, held to the descriptor's own rules (https,
 * or a local address in development).
 */
export function recordedServer(
  appOrigin: string,
  folders: readonly { appOrigin?: string; apiBase?: string }[],
  opts: { allowInsecure?: boolean } = {},
): TrustedOrigins | null {
  const app = normalizeOrigin(appOrigin);
  if (app === null) return null;
  for (const folder of folders) {
    if (!folder.appOrigin || !folder.apiBase || normalizeOrigin(folder.appOrigin) !== app) continue;
    const recorded = parseDescriptor({ product: "treehouse", apiUrl: folder.apiBase }, opts);
    if (recorded) return { app: appOrigin, api: recorded.apiUrl };
  }
  return null;
}

/**
 * The web app origin to open the window for: `preferred` (a link's own) when
 * this Mac trusts it, else the first trusted one, else the default. A link is
 * untrusted input, and opening a window on an origin nobody vetted would skip
 * the trust-on-first-use prompt.
 */
export function pickAppOrigin(preferred: string | undefined, trusted: readonly string[]): string {
  const known = [DEFAULT_APP_ORIGIN, ...trusted];
  if (preferred && known.includes(preferred)) return preferred;
  return trusted[0] ?? DEFAULT_APP_ORIGIN;
}