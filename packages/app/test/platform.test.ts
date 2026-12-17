import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { resolvePlatform } from "../app/platform";
import type { TreehouseBridge } from "../app/platform/desktopShell";

// The one place the web app decides what its surface can do. If the desktop
// app's window were taken for a browser it would offer "Download the Mac app"
// inside the Mac app and grow a second, cached update path; if a browser were
// taken for the app it would lose its billing redirect and its service worker.

const SHELL =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Electron/33.4.11 TreehouseDesktop/1.0.0 Safari/537.36";
const BARE_ELECTRON =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Electron/33.4.11 Safari/537.36";
const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

const connectFolder = vi.fn(async () => {});
const bridge: TreehouseBridge = {
  version: 1,
  listFolders: async () => [],
  connectFolder,
  changeFolder: async () => {},
  revealFolder: async () => {},
};

afterEach(() => {
  vi.unstubAllGlobals();
  connectFolder.mockClear();
});

function stubWindow() {
  const win = {
    location: { origin: "https://app.example.com", href: "" },
    open: vi.fn(),
  };
  vi.stubGlobal("window", win);
  return win;
}

describe("resolvePlatform", () => {
  it("answers as a browser for a browser user agent", () => {
    const p = resolvePlatform({ userAgent: CHROME, bridge: null });
    expect(p).toMatchObject({
      localFolders: null,
      startFolderSetup: null,
      offersDesktopApp: true,
      opensBrowserTabs: true,
      newTabClickLabel: "⌘/Ctrl-click",
      receivesAppTabKeys: false,
      usesServiceWorker: true,
    });
  });

  it("answers as the shell for its own token and for a bare Electron UA", () => {
    for (const userAgent of [SHELL, BARE_ELECTRON]) {
      const p = resolvePlatform({ userAgent, bridge: null });
      expect(p).toMatchObject({
        offersDesktopApp: false,
        opensBrowserTabs: false,
        newTabClickLabel: "⌘-click",
        receivesAppTabKeys: true,
        usesServiceWorker: false,
      });
    }
  });

  it("a missing user agent is a browser", () => {
    expect(resolvePlatform({ userAgent: null, bridge: null }).offersDesktopApp).toBe(true);
    expect(resolvePlatform({ userAgent: undefined, bridge: null }).usesServiceWorker).toBe(true);
  });

  it("offers local folders only where the shell exposed its bridge", () => {
    expect(resolvePlatform({ userAgent: SHELL, bridge }).localFolders).toBe(bridge);
    expect(resolvePlatform({ userAgent: SHELL, bridge: null }).localFolders).toBeNull();
    expect(resolvePlatform({ userAgent: SHELL, bridge: undefined }).localFolders).toBeNull();
  });

  it("a bridge does not make a browser the shell", () => {
    const p = resolvePlatform({ userAgent: CHROME, bridge });
    expect(p.localFolders).toBeNull();
    expect(p.startFolderSetup).toBeNull();
  });
});

describe("platform actions", () => {
  it("the app's folder set-up is the bridge's request, and absent without a bridge", () => {
    const win = stubWindow();
    resolvePlatform({ userAgent: SHELL, bridge }).startFolderSetup?.("ws_1");
    expect(connectFolder).toHaveBeenCalledWith("ws_1");
    expect(win.location.href).toBe("");
    expect(resolvePlatform({ userAgent: SHELL, bridge: null }).startFolderSetup).toBeNull();
  });

  it("billing leaves by redirect in a browser", () => {
    const win = stubWindow();
    const how = resolvePlatform({ userAgent: CHROME, bridge: null }).openBillingUrl(
      "https://checkout.stripe.com/x",
    );
    expect(how).toBe("redirected");
    expect(win.location.href).toBe("https://checkout.stripe.com/x");
    expect(win.open).not.toHaveBeenCalled();
  });

  it("billing opens the system browser from the shell and the page stays put", () => {
    const win = stubWindow();
    const how = resolvePlatform({ userAgent: SHELL, bridge }).openBillingUrl(
      "https://checkout.stripe.com/x",
    );
    expect(how).toBe("external");
    expect(win.open).toHaveBeenCalledWith("https://checkout.stripe.com/x", "_blank", "noopener");
    expect(win.location.href).toBe("");
  });
});

describe("signing out", () => {
  function session() {
    const calls: string[] = [];
    return {
      calls,
      steps: {
        end: vi.fn(async () => {
          calls.push("end");
        }),
        reload: vi.fn(async () => {
          calls.push("reload");
        }),
      },
    };
  }

  it("a browser ends the session and nothing else", async () => {
    const { calls, steps } = session();
    expect(await resolvePlatform({ userAgent: CHROME, bridge }).signOut(steps)).toBe(true);
    expect(calls).toEqual(["end"]);
  });

  it("the shell asks the app to sign out, then reads the session again", async () => {
    const { calls, steps } = session();
    const signOut = vi.fn(async () => {
      calls.push("app");
      return true;
    });
    const shell = resolvePlatform({ userAgent: SHELL, bridge: { ...bridge, version: 3, signOut } });
    expect(await shell.signOut(steps)).toBe(true);
    // The app ends the server session itself, after revoking the folders' keys
    // with it, so the page must not end it first.
    expect(calls).toEqual(["app", "reload"]);
  });

  it("the shell says the person is still signed in when the app could not sign out", async () => {
    const { calls, steps } = session();
    const signOut = vi.fn(async () => false);
    const shell = resolvePlatform({ userAgent: SHELL, bridge: { ...bridge, version: 3, signOut } });
    expect(await shell.signOut(steps)).toBe(false);
    expect(calls).toEqual(["reload"]);
  });

  it("an older shell, or one with no bridge on this page, ends the session as a browser does", async () => {
    for (const b of [bridge, null]) {
      const { calls, steps } = session();
      expect(await resolvePlatform({ userAgent: SHELL, bridge: b }).signOut(steps)).toBe(true);
      expect(calls).toEqual(["end"]);
    }
  });
});