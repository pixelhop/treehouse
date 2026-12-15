import { describe, expect, it } from "vite-plus/test";
import { BUNDLE_ORIGIN } from "../src/bundle-urls";
import {
  FRAME_STAMP_HEADER,
  type FrameFacts,
  frameFacts,
  frameStamp,
  type GuardRequest,
  mayForward,
  parseFrameStamp,
} from "../src/forward-guard";

// The forwarder's guard is the only thing between any frame in the workspace
// window and an authenticated API call (see the header of forward-guard.ts).
// Every case mirrors a request observed in the real app, or a way to forge one.

const B = BUNDLE_ORIGIN;
const NONCE = "8a0d6b0e-0f7b-4b0e-9a55-3a5a0f6f1c11";

/** The facts as webRequest would vouch for them, round-tripped through a stamp. */
function stamped(resourceType: string, topFrame: boolean): FrameFacts | null {
  return parseFrameStamp(frameStamp(NONCE, { resourceType, topFrame }), NONCE);
}
const top = (rt: string) => stamped(rt, true);
const sub = (rt: string) => stamped(rt, false);

const cases: Array<[string, GuardRequest, boolean]> = [
  // The app's own top-level document: everything it does.
  ["app fetch (top, xhr)", { method: "GET", initiatorOrigin: B, frame: top("xhr") }, true],
  ["app sign-out POST", { method: "POST", initiatorOrigin: B, frame: top("xhr") }, true],
  ["app upload PUT", { method: "PUT", initiatorOrigin: B, frame: top("xhr") }, true],
  ["app delete", { method: "DELETE", initiatorOrigin: B, frame: top("xhr") }, true],
  ["app <img>", { method: "GET", initiatorOrigin: B, frame: top("image") }, true],
  ["app <video> range", { method: "GET", initiatorOrigin: B, frame: top("media") }, true],
  ["app download navigation", { method: "GET", initiatorOrigin: B, frame: top("mainFrame") }, true],
  ["app download (other)", { method: "GET", initiatorOrigin: B, frame: top("other") }, true],

  // The inert HTML preview: a same-origin subframe, display resources only.
  ["inert preview <img>", { method: "GET", initiatorOrigin: B, frame: sub("image") }, true],
  ["inert preview <video>", { method: "GET", initiatorOrigin: B, frame: sub("media") }, true],
  ["inert preview font", { method: "GET", initiatorOrigin: B, frame: sub("font") }, true],
  ["inert preview CSS", { method: "GET", initiatorOrigin: B, frame: sub("stylesheet") }, true],
  ["inert preview HEAD", { method: "HEAD", initiatorOrigin: B, frame: sub("image") }, true],
  ["same-origin subframe xhr", { method: "GET", initiatorOrigin: B, frame: sub("xhr") }, false],
  [
    "same-origin subframe script",
    { method: "GET", initiatorOrigin: B, frame: sub("script") },
    false,
  ],
  [
    "same-origin subframe navigation",
    { method: "GET", initiatorOrigin: B, frame: sub("subFrame") },
    false,
  ],
  [
    "same-origin subframe POST image",
    { method: "POST", initiatorOrigin: B, frame: sub("image") },
    false,
  ],
  [
    "same-origin subframe PUT media",
    { method: "PUT", initiatorOrigin: B, frame: sub("media") },
    false,
  ],
  ["same-origin subframe ping", { method: "POST", initiatorOrigin: B, frame: sub("ping") }, false],
  ["same-origin subframe other", { method: "GET", initiatorOrigin: B, frame: sub("other") }, false],

  // The "run scripts" HTML preview: a sandboxed srcdoc frame, opaque origin.
  ["sandboxed fetch", { method: "GET", initiatorOrigin: "null", frame: sub("xhr") }, false],
  ["sandboxed <img>", { method: "GET", initiatorOrigin: "null", frame: sub("image") }, false],
  [
    "sandboxed form POST",
    { method: "POST", initiatorOrigin: "null", frame: sub("subFrame") },
    false,
  ],
  [
    "sandboxed self-navigation",
    { method: "GET", initiatorOrigin: "null", frame: sub("subFrame") },
    false,
  ],
  [
    "sandboxed top navigation",
    { method: "GET", initiatorOrigin: "null", frame: top("mainFrame") },
    false,
  ],
  [
    "sandboxed frame, top stamp",
    { method: "GET", initiatorOrigin: "null", frame: top("xhr") },
    false,
  ],

  // Third-party frames (the video players release notes embed).
  [
    "cross-origin frame fetch",
    { method: "GET", initiatorOrigin: "https://www.youtube.com", frame: sub("xhr") },
    false,
  ],
  [
    "cross-origin frame <img>",
    { method: "GET", initiatorOrigin: "https://player.vimeo.com", frame: sub("image") },
    false,
  ],
  [
    "cross-origin form POST",
    { method: "POST", initiatorOrigin: "https://www.loom.com", frame: sub("subFrame") },
    false,
  ],
  [
    "web app origin",
    { method: "GET", initiatorOrigin: "https://app.trytree.house", frame: top("xhr") },
    false,
  ],

  // Requests nobody vouched for.
  [
    "browser-initiated (loadURL)",
    { method: "GET", initiatorOrigin: undefined, frame: top("mainFrame") },
    false,
  ],
  ["no stamp", { method: "GET", initiatorOrigin: B, frame: null }, false],
  ["empty initiator", { method: "GET", initiatorOrigin: "", frame: top("xhr") }, false],

  // Look-alikes of the bundle origin.
  [
    "look-alike host",
    { method: "GET", initiatorOrigin: "treehouse-app://app.evil", frame: top("xhr") },
    false,
  ],
  [
    "other host",
    { method: "GET", initiatorOrigin: "treehouse-app://other", frame: top("xhr") },
    false,
  ],
  ["trailing slash", { method: "GET", initiatorOrigin: `${B}/`, frame: top("xhr") }, false],
  [
    "upper-case scheme",
    { method: "GET", initiatorOrigin: "TREEHOUSE-APP://app", frame: top("xhr") },
    false,
  ],
  ["with a port", { method: "GET", initiatorOrigin: `${B}:443`, frame: top("xhr") }, false],
];

describe("mayForward", () => {
  for (const [name, req, expected] of cases) {
    it(`${expected ? "forwards" : "refuses"}: ${name}`, () => {
      expect(mayForward(req, B).ok).toBe(expected);
    });
  }

  it("says why it refused", () => {
    const v = mayForward({ method: "GET", initiatorOrigin: "null", frame: sub("xhr") }, B);
    expect(v).toEqual({ ok: false, reason: "initiator null" });
    const absent = mayForward({ method: "GET", initiatorOrigin: undefined, frame: null }, B);
    expect(absent).toEqual({ ok: false, reason: "initiator <absent>" });
  });

  it("checks the initiator before anything the stamp says", () => {
    // A perfect stamp cannot rescue a foreign initiator.
    const v = mayForward({ method: "GET", initiatorOrigin: "null", frame: top("xhr") }, B);
    expect(v.ok).toBe(false);
  });
});

describe("frame stamps", () => {
  it("round-trips what webRequest vouched for", () => {
    expect(stamped("xhr", true)).toEqual({ resourceType: "xhr", topFrame: true });
    expect(stamped("image", false)).toEqual({ resourceType: "image", topFrame: false });
  });

  it("rejects a stamp the page forged without the nonce", () => {
    expect(parseFrameStamp("guess;xhr;top", NONCE)).toBeNull();
    expect(parseFrameStamp(";xhr;top", NONCE)).toBeNull();
    expect(parseFrameStamp(`${NONCE.slice(0, -1)};xhr;top`, NONCE)).toBeNull();
  });

  it("rejects malformed stamps", () => {
    expect(parseFrameStamp(`${NONCE};xhr;maybe`, NONCE)).toBeNull();
    expect(parseFrameStamp(`${NONCE};;top`, NONCE)).toBeNull();
    expect(parseFrameStamp(`${NONCE};xhr`, NONCE)).toBeNull();
    expect(parseFrameStamp(`${NONCE};xhr;top;extra`, NONCE)).toBeNull();
    expect(parseFrameStamp(`${NONCE};xhr;top, ${NONCE};xhr;top`, NONCE)).toBeNull();
  });

  it("rejects a missing stamp, and any stamp when there is no nonce", () => {
    expect(parseFrameStamp(undefined, NONCE)).toBeNull();
    expect(parseFrameStamp(null, NONCE)).toBeNull();
    expect(parseFrameStamp("", NONCE)).toBeNull();
    expect(parseFrameStamp(";xhr;top", "")).toBeNull();
  });

  it("is a lower-case header name, as Headers.get and webRequest see it", () => {
    expect(FRAME_STAMP_HEADER).toBe(FRAME_STAMP_HEADER.toLowerCase());
  });
});

describe("frameFacts", () => {
  it("treats a main-frame request as the top frame, whatever frame is reported", () => {
    expect(frameFacts("mainFrame", null)).toEqual({ resourceType: "mainFrame", topFrame: true });
    expect(frameFacts("mainFrame", { isTop: false })?.topFrame).toBe(true);
  });

  it("treats a subframe navigation as a subframe, even if its parent is reported", () => {
    // The requesting frame of a child-frame navigation can be its parent, the
    // top frame. The navigation is still the child's.
    expect(frameFacts("subFrame", { isTop: true })).toEqual({
      resourceType: "subFrame",
      topFrame: false,
    });
    expect(frameFacts("subFrame", null)?.topFrame).toBe(false);
  });

  it("uses the requesting frame for everything else", () => {
    expect(frameFacts("xhr", { isTop: true })?.topFrame).toBe(true);
    expect(frameFacts("image", { isTop: false })?.topFrame).toBe(false);
  });

  it("vouches for nothing when the frame is unknown", () => {
    expect(frameFacts("xhr", null)).toBeNull();
    expect(frameFacts("image", null)).toBeNull();
  });
});