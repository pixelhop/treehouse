import { describe, expect, it, vi } from "vite-plus/test";
import {
  APP_ORIGIN_ARG,
  appOriginFromArgv,
  BRIDGE_CHANNELS,
  BRIDGE_VERSION,
  isOnboardingSender,
  isValidWorkspaceId,
  signOutRequester,
  mayExposeBridge,
  mayExposeOnboarding,
  oneAtATime,
  ONBOARDING_CHANNELS,
  parseKeyLimits,
} from "../src/bridge";

// The bridge is the only privileged surface the remote page can see, so its two
// guards carry real weight: what counts as a workspace id, and which origins get
// the bridge at all.

describe("isValidWorkspaceId", () => {
  it("accepts an opaque server-issued id", () => {
    expect(isValidWorkspaceId("bdc29328-3009-4168-a834-8d7ca8568692")).toBe(true);
    expect(isValidWorkspaceId("ws_1")).toBe(true);
  });

  it("rejects anything with a path separator or a dot", () => {
    // These reach code that looks up folders; an id shaped like a path is not an
    // id, and letting one through is how traversal bugs start.
    expect(isValidWorkspaceId("../etc/passwd")).toBe(false);
    expect(isValidWorkspaceId("a/b")).toBe(false);
    expect(isValidWorkspaceId("a\\b")).toBe(false);
    expect(isValidWorkspaceId("a.b")).toBe(false);
  });

  it("rejects whitespace, control characters and NUL", () => {
    expect(isValidWorkspaceId("has space")).toBe(false);
    expect(isValidWorkspaceId("a\nb")).toBe(false);
    expect(isValidWorkspaceId("a\0b")).toBe(false);
  });

  it("rejects empty and oversized ids", () => {
    expect(isValidWorkspaceId("")).toBe(false);
    expect(isValidWorkspaceId("w".repeat(129))).toBe(false);
    expect(isValidWorkspaceId("w".repeat(128))).toBe(true);
  });

  it("rejects non-strings", () => {
    expect(isValidWorkspaceId(null)).toBe(false);
    expect(isValidWorkspaceId(undefined)).toBe(false);
    expect(isValidWorkspaceId(42)).toBe(false);
    expect(isValidWorkspaceId({})).toBe(false);
  });
});

describe("mayExposeBridge", () => {
  const APP = "https://treehouse.pixelhop.io";

  it("exposes the bridge on the app origin", () => {
    expect(mayExposeBridge(APP, APP)).toBe(true);
  });

  it("withholds it from the API origin", () => {
    // A preload attaches to the webContents, so it runs again on every navigation
    // the allow-list permits — including to the API. Only the app renders our UI.
    expect(mayExposeBridge("https://treehouse-api.pixelhop.io", APP)).toBe(false);
  });

  it("withholds it from any other origin", () => {
    expect(mayExposeBridge("https://evil.example.com", APP)).toBe(false);
    expect(mayExposeBridge("http://treehouse.pixelhop.io", APP)).toBe(false);
  });

  it("returns false rather than throwing on unparseable input", () => {
    expect(mayExposeBridge("not-a-url", APP)).toBe(false);
    expect(mayExposeBridge(APP, "not-a-url")).toBe(false);
  });

  it("exposes the bridge on the bundled UI too", () => {
    // The workspace is the bundle; the web app's onboarding pages use it as well.
    expect(mayExposeBridge("treehouse-app://app", APP)).toBe(true);
  });

  it("never exposes it to an opaque origin or a bundle look-alike", () => {
    // A sandboxed frame's origin is the string "null", and so is Node's idea of
    // the bundle's: "null" must match nothing.
    expect(mayExposeBridge("null", APP)).toBe(false);
    expect(mayExposeBridge("null", "null")).toBe(false);
    expect(mayExposeBridge("treehouse-app://app.evil", APP)).toBe(false);
    expect(mayExposeBridge("treehouse-app://other", APP)).toBe(false);
    expect(mayExposeBridge("treehouse-app://app/", APP)).toBe(false);
  });
});

describe("appOriginFromArgv", () => {
  it("refuses an opaque origin", () => {
    expect(appOriginFromArgv([`${APP_ORIGIN_ARG}data:text/html,x`])).toBeNull();
    expect(appOriginFromArgv([`${APP_ORIGIN_ARG}treehouse-app://app`])).toBeNull();
  });
});

describe("BRIDGE_CHANNELS", () => {
  it("namespaces every channel, so nothing collides with another handler", () => {
    for (const channel of [
      ...Object.values(BRIDGE_CHANNELS),
      ...Object.values(ONBOARDING_CHANNELS),
    ]) {
      expect(channel.startsWith("treehouse:")).toBe(true);
    }
  });

  it("is at version 3, the one that signs out", () => {
    expect(BRIDGE_VERSION).toBe(3);
    expect(BRIDGE_CHANNELS.signOut).toBe("treehouse:sign-out");
  });
});

// Main decides what a sign-out request needs from where it came from: the app's
// own UI signs out at once, a web page in the window only behind a dialog, and
// anything else is refused.

describe("signOutRequester", () => {
  const APP = "https://treehouse.pixelhop.io";
  const bundle = {
    fromWorkspaceWindow: true,
    isTopFrame: true,
    frameUrl: "treehouse-app://app/w/abc/notes.md",
  };

  it("knows the app's own UI from a web page in the window", () => {
    expect(signOutRequester(bundle, APP)).toBe("app");
    // Remote content: with folders on more than one server, a page from one
    // must not be able to stop the others' without the person agreeing.
    expect(signOutRequester({ ...bundle, frameUrl: `${APP}/plans` }, APP)).toBe("web");
  });

  it("refuses another window or a subframe", () => {
    expect(signOutRequester({ ...bundle, fromWorkspaceWindow: false }, APP)).toBeNull();
    expect(signOutRequester({ ...bundle, isTopFrame: false }, APP)).toBeNull();
  });

  it("refuses a page the bridge is not given: the API, another site, an opaque frame", () => {
    for (const frameUrl of [
      "https://treehouse-api.pixelhop.io/api/health",
      "https://evil.example/",
      "treehouse-app://other/w/abc",
      "about:blank",
      "data:text/html,x",
      "",
    ]) {
      expect(signOutRequester({ ...bundle, frameUrl }, APP), frameUrl).toBeNull();
    }
  });

  it("refuses everything when the window's web origin is unknown", () => {
    expect(signOutRequester(bundle, null)).toBeNull();
  });
});

// A page can ask to sign out again while the first request is still waiting on
// its dialog, or on the sign-out itself. The second request joins the first.

describe("oneAtATime", () => {
  it("joins a run that is under way instead of starting another", async () => {
    const run = oneAtATime<boolean>();
    let finish!: (signedOut: boolean) => void;
    const start = vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve)));
    const answers = [run(start), run(start), run(start)];
    expect(start).toHaveBeenCalledTimes(1);
    finish(false);
    expect(await Promise.all(answers)).toEqual([false, false, false]);
  });

  it("starts afresh once the run has ended, whichever way it ended", async () => {
    const run = oneAtATime<boolean>();
    expect(await run(async () => true)).toBe(true);
    await expect(run(() => Promise.reject(new Error("no")))).rejects.toThrow("no");
    const start = vi.fn(async () => false);
    expect(await run(start)).toBe(false);
    expect(start).toHaveBeenCalledTimes(1);
  });
});

// The set-up screen answers the flow's questions, so its namespace is held to
// the bundled UI alone, and main checks where every request came from.

describe("mayExposeOnboarding", () => {
  it("exposes the set-up namespace on the bundled UI only", () => {
    expect(mayExposeOnboarding("treehouse-app://app")).toBe(true);
    expect(mayExposeOnboarding("https://treehouse.pixelhop.io")).toBe(false);
    expect(mayExposeOnboarding("https://treehouse-api.pixelhop.io")).toBe(false);
  });

  it("never exposes it to an opaque origin or a bundle look-alike", () => {
    expect(mayExposeOnboarding("null")).toBe(false);
    expect(mayExposeOnboarding("treehouse-app://app.evil")).toBe(false);
    expect(mayExposeOnboarding("treehouse-app://other")).toBe(false);
  });
});

describe("isOnboardingSender", () => {
  const ok = {
    fromWorkspaceWindow: true,
    isTopFrame: true,
    frameUrl: "treehouse-app://app/setup",
  };

  it("accepts the top frame of the workspace window on the bundled UI", () => {
    expect(isOnboardingSender(ok)).toBe(true);
  });

  it("refuses another window, a subframe or a page off the bundle", () => {
    expect(isOnboardingSender({ ...ok, fromWorkspaceWindow: false })).toBe(false);
    expect(isOnboardingSender({ ...ok, isTopFrame: false })).toBe(false);
    expect(isOnboardingSender({ ...ok, frameUrl: "https://treehouse.pixelhop.io/setup" })).toBe(
      false,
    );
    expect(isOnboardingSender({ ...ok, frameUrl: "treehouse-app://other/setup" })).toBe(false);
    expect(isOnboardingSender({ ...ok, frameUrl: "" })).toBe(false);
  });
});

describe("parseKeyLimits", () => {
  it("accepts the two kinds of access, with or without a folder", () => {
    expect(parseKeyLimits({ access: "write", folder: "" })).toEqual({
      access: "write",
      folder: "",
    });
    expect(parseKeyLimits({ access: "read", folder: "Docs/Plans" })).toEqual({
      access: "read",
      folder: "Docs/Plans",
    });
  });

  it("takes only the two fields, whatever else arrives", () => {
    expect(parseKeyLimits({ access: "read", folder: "", actorType: "agent" })).toEqual({
      access: "read",
      folder: "",
    });
  });

  it("refuses anything else", () => {
    expect(parseKeyLimits(null)).toBeNull();
    expect(parseKeyLimits("read")).toBeNull();
    expect(parseKeyLimits({ access: "admin", folder: "" })).toBeNull();
    expect(parseKeyLimits({ access: "read" })).toBeNull();
    expect(parseKeyLimits({ access: "read", folder: 1 })).toBeNull();
    expect(parseKeyLimits({ access: "read", folder: "a\nb" })).toBeNull();
    expect(parseKeyLimits({ access: "read", folder: "x".repeat(1025) })).toBeNull();
  });
});