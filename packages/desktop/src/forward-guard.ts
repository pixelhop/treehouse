// The guard on the API forwarder. Security-critical: read all of this before
// changing any of it.
//
// The bundled UI calls the API at `treehouse-app://app/api/*`, and the main
// process forwards those requests to the real API with the session cookie from
// the workspace partition (bundle-server.ts). That makes the forwarder ambient
// authority: anything that can get a request to `/api/*` onto the bundle
// scheme spends the signed-in user's session. And responses from a custom
// scheme are readable from other origins, so the browser's usual same-origin
// protection does not stand behind it. This guard is the control.
//
// Who must be refused:
//  - the HTML viewer's "run scripts" frame: untrusted workspace HTML running in
//    a sandboxed `srcdoc` frame with an opaque origin;
//  - any third-party frame (the video players release notes embed) and anything
//    else that is not the bundle's own document;
//  - requests the browser starts by itself, such as `loadURL` from main.
// Who must be served:
//  - the bundle's own top-level document, for everything the app does;
//  - the inert HTML preview (a same-origin, script-less `srcdoc` frame), for
//    the images, media, fonts and stylesheets a previewed document shows. Those
//    are the requests a browser would send the `SameSite=Lax` cookie with.
//
// The decision uses only facts Chromium supplies, never the page:
//  - `initiatorOrigin` on the protocol request. Electron documents it as not
//    controlled by the requesting page. It is "null" for an opaque origin and
//    absent for a request the browser started itself.
//  - a frame stamp: a header `webRequest.onBeforeSendHeaders` writes on every
//    request to the scheme, carrying a per-launch nonce the page never sees,
//    the resource type and whether the request came from the top frame. The
//    page can send any header it likes, so a stamp without the nonce, or no
//    stamp, means webRequest did not vouch for the request, and it is refused.
//
// What it deliberately does NOT read: `Origin`, `Sec-Fetch-*` and `Referer`.
// Measured in Electron 45 with this scheme, `Origin` and `Sec-Fetch-*` never
// arrive, not even on a cross-origin form POST, and `Referer` is set by the page.
//
// Pure, so every case is unit-tested (test/forward-guard.test.ts).

/** The header webRequest stamps on every bundle-scheme request. */
export const FRAME_STAMP_HEADER = "x-treehouse-frame-stamp";

/** What webRequest knows about the frame a request came from. */
export interface FrameFacts {
  /** Chromium's resource type: `mainFrame`, `subFrame`, `xhr`, `image`… */
  resourceType: string;
  topFrame: boolean;
}

/**
 * The facts to stamp on a request, or null when webRequest cannot tell where
 * it came from (then no stamp is written, and the guard refuses it).
 *
 * The resource type decides when it is conclusive: a `mainFrame` request is a
 * navigation of the top frame, and a `subFrame` request is a navigation of a
 * child frame, whichever frame Electron reports alongside it. Otherwise the
 * requesting frame decides, and an unknown frame (null: already navigated or
 * destroyed) is not guessed at.
 */
export function frameFacts(
  resourceType: string,
  frame: { isTop: boolean } | null,
): FrameFacts | null {
  if (resourceType === "mainFrame") return { resourceType, topFrame: true };
  if (resourceType === "subFrame") return { resourceType, topFrame: false };
  if (frame === null) return null;
  return { resourceType, topFrame: frame.isTop };
}

/** The stamp value webRequest writes. */
export function frameStamp(nonce: string, facts: FrameFacts): string {
  return `${nonce};${facts.resourceType};${facts.topFrame ? "top" : "sub"}`;
}

/** Parse a stamp, or null if it is missing, malformed, or not made with `nonce`. */
export function parseFrameStamp(
  value: string | null | undefined,
  nonce: string,
): FrameFacts | null {
  if (!value || !nonce) return null;
  const parts = value.split(";");
  if (parts.length !== 3) return null;
  const [n, resourceType, where] = parts;
  if (n !== nonce || !resourceType || (where !== "top" && where !== "sub")) return null;
  return { resourceType, topFrame: where === "top" };
}

/**
 * What a same-origin subframe may load with the session. Read-only display
 * resources, the ones an inert document shows. No `xhr` (that needs script), no
 * `subFrame` (a navigation would render an API response inside the frame), no
 * `script`.
 */
const SUBFRAME_RESOURCES = new Set(["image", "media", "font", "stylesheet"]);

export type Verdict = { ok: true } | { ok: false; reason: string };

export interface GuardRequest {
  method: string;
  /** `request.initiatorOrigin` from `protocol.handle`. */
  initiatorOrigin: string | undefined;
  /** The parsed frame stamp, or null when there was none or it was forged. */
  frame: FrameFacts | null;
}

/** Whether a request to `<bundle>/api/*` may be forwarded with the session. */
export function mayForward(req: GuardRequest, bundleOrigin: string): Verdict {
  // 1) Only a document on the bundle's own origin. Opaque ("null"), foreign
  //    and browser-initiated (absent) initiators are all refused.
  if (req.initiatorOrigin !== bundleOrigin) {
    return { ok: false, reason: `initiator ${req.initiatorOrigin ?? "<absent>"}` };
  }
  // 2) webRequest must have vouched for the frame.
  if (req.frame === null) return { ok: false, reason: "no frame stamp" };
  // 3) The top-level document is the app itself: it may do anything the app does.
  if (req.frame.topFrame) return { ok: true };
  // 4) A same-origin subframe gets read-only display resources, nothing else.
  const readOnly = req.method === "GET" || req.method === "HEAD";
  if (readOnly && SUBFRAME_RESOURCES.has(req.frame.resourceType)) return { ok: true };
  return { ok: false, reason: `subframe ${req.method} ${req.frame.resourceType}` };
}