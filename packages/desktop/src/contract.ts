// The deep-link URL contract. The treehouse:// links are produced by the web
// invite page and consumed by the shell's deep-link router, so their shape MUST
// stay in lock-step with the web app (packages/app). This module is the single
// source of truth on the shell side.
//
// Deep links are UNTRUSTED input (any web page can fire one), so the router
// validates every field and an unknown `origin` goes through TOFU before
// anything loads.
//
//    treehouse://invite?token=<inviteToken>&workspace=<workspaceId>&origin=<appOrigin>
//        → onboarding entry for an invited teammate (workspace preselected).
//    treehouse://open?workspace=<workspaceId>&origin=<appOrigin>
//        → focus an already-linked workspace's window (or onboard it if new).

import { DEFAULT_APP_ORIGIN } from "./origins";

export type DeepLink =
  | { kind: "invite"; appOrigin: string; workspaceId?: string; inviteToken?: string }
  | { kind: "open"; appOrigin: string; workspaceId: string };

// A deep-link URL is hard-capped: anything larger is not a legitimate accelerator
// link and is dropped without parsing (untrusted-input hygiene).
const MAX_DEEP_LINK_LENGTH = 2048;

/** Validate the `origin` param into a safe app origin, or null. Absent → default. */
function safeAppOrigin(raw: string | null): string | null {
  if (raw === null) return DEFAULT_APP_ORIGIN;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const isLocalhost = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol === "https:" || (u.protocol === "http:" && isLocalhost)) return u.origin;
  return null;
}

/**
 * Parse a treehouse:// deep link into a validated intent, or null for anything
 * that isn't a well-formed one (wrong scheme, oversized, unknown host, missing
 * required params, hostile `origin`). The result is never fed to `openExternal`
 * or navigation — deep links are UNTRUSTED input; an unknown origin still goes
 * through U7's TOFU downstream.
 */
export function parseDeepLink(raw: string): DeepLink | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_DEEP_LINK_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "treehouse:") return null;

  const host = url.hostname || url.host;
  const q = url.searchParams;

  if (host === "invite") {
    const appOrigin = safeAppOrigin(q.get("origin"));
    if (!appOrigin) return null;
    return {
      kind: "invite",
      appOrigin,
      workspaceId: q.get("workspace") ?? undefined,
      inviteToken: q.get("token") ?? undefined,
    };
  }
  if (host === "open") {
    const appOrigin = safeAppOrigin(q.get("origin"));
    const workspaceId = q.get("workspace");
    if (!appOrigin || !workspaceId) return null;
    return { kind: "open", appOrigin, workspaceId };
  }
  return null;
}