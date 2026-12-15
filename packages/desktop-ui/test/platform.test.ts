import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { bundledDesktopPlatform, type TreehouseBridge } from "../app/platform/bundled";
import { parseRendererConfig } from "../app/platform/config";
import { RENDERER_CONFIG_ID } from "shared/desktopRenderer";
import { injectRendererConfig } from "../../desktop/src/bundle-files";

// The bundled UI learns where it is from the configuration the main process
// writes into each page, and answers the layer's questions from it. A wrong
// answer here puts `treehouse-app://` into a link someone shares, or sends
// sign-in to a page the bundle does not have.

const config = { webOrigin: "https://app.trytree.house", serverUrl: "https://api.trytree.house" };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("parseRendererConfig", () => {
  it("reads what the main process writes", () => {
    const html = injectRendererConfig("<html><head></head></html>", config);
    const open = `id="${RENDERER_CONFIG_ID}">`;
    const json = html.slice(html.indexOf(open) + open.length, html.indexOf("</script>"));
    expect(parseRendererConfig(json)).toEqual(config);
  });

  it("normalises the web origin and the server address", () => {
    expect(
      parseRendererConfig(
        JSON.stringify({
          webOrigin: "https://app.trytree.house/",
          serverUrl: "http://127.0.0.1:3110/",
        }),
      ),
    ).toEqual({ webOrigin: "https://app.trytree.house", serverUrl: "http://127.0.0.1:3110" });
  });

  it("refuses anything that is not an http(s) address", () => {
    for (const bad of [
      { webOrigin: "treehouse-app://app", serverUrl: config.serverUrl },
      { webOrigin: config.webOrigin, serverUrl: "treehouse-app://app" },
      { webOrigin: "javascript:alert(1)", serverUrl: config.serverUrl },
      { webOrigin: config.webOrigin },
      { serverUrl: config.serverUrl },
      { webOrigin: 1, serverUrl: 2 },
    ]) {
      expect(parseRendererConfig(JSON.stringify(bad))).toBeNull();
    }
  });

  it("refuses a missing or malformed block", () => {
    expect(parseRendererConfig(undefined)).toBeNull();
    expect(parseRendererConfig("")).toBeNull();
    expect(parseRendererConfig("{")).toBeNull();
    expect(parseRendererConfig("null")).toBeNull();
    expect(parseRendererConfig('"https://app.trytree.house"')).toBeNull();
  });
});

describe("bundledDesktopPlatform", () => {
  const connectFolder = vi.fn(async () => {});
  const bridge: TreehouseBridge = {
    version: 1,
    listFolders: async () => [],
    connectFolder,
    changeFolder: async () => {},
    revealFolder: async () => {},
  };

  it("points shared links and web-only pages at the web app", () => {
    const p = bundledDesktopPlatform(config, bridge);
    expect(p.webAppOrigin).toBe("https://app.trytree.house");
    expect(p.serverAddress).toBe("https://api.trytree.house");
  });

  it("answers as the desktop app for what the window decides", () => {
    const p = bundledDesktopPlatform(config, bridge);
    expect(p.offersDesktopApp).toBe(false);
    expect(p.opensBrowserTabs).toBe(false);
    expect(p.receivesAppTabKeys).toBe(true);
    expect(p.usesServiceWorker).toBe(false);
    expect(p.localFolders).toBe(bridge);
  });

  it("sets up a folder through the bridge, and not at all without one", () => {
    const p = bundledDesktopPlatform(config, bridge);
    p.startFolderSetup?.("ws_1");
    expect(connectFolder).toHaveBeenCalledWith("ws_1");
    const bare = bundledDesktopPlatform(config, null);
    expect(bare.localFolders).toBeNull();
    expect(bare.startFolderSetup).toBeNull();
  });

  it("signs out through the app, then reads the session again", async () => {
    const calls: string[] = [];
    const signOut = vi.fn(async () => {
      calls.push("app");
      return true;
    });
    const steps = {
      end: async () => {
        calls.push("end");
      },
      reload: async () => {
        calls.push("reload");
      },
    };
    const signedOut = await bundledDesktopPlatform(config, {
      ...bridge,
      version: 3,
      signOut,
    }).signOut(steps);
    expect(signedOut).toBe(true);
    expect(calls).toEqual(["app", "reload"]);
    calls.length = 0;
    // Without the bridge there is nothing to stop syncing; the session still ends.
    expect(await bundledDesktopPlatform(config, null).signOut(steps)).toBe(true);
    expect(calls).toEqual(["end"]);
  });

  it("says the person is still signed in when the app could not sign out", async () => {
    const reload = vi.fn(async () => {});
    const end = vi.fn(async () => {});
    const signOut = vi.fn(async () => false);
    const signedOut = await bundledDesktopPlatform(config, {
      ...bridge,
      version: 3,
      signOut,
    }).signOut({ end, reload });
    expect(signedOut).toBe(false);
    // The page neither ends the session behind the app's back nor assumes it ended.
    expect(end).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalled();
  });

  it("opens billing in the system browser and stays put", () => {
    const open = vi.fn();
    vi.stubGlobal("window", { open });
    const p = bundledDesktopPlatform(config, null);
    expect(p.openBillingUrl("https://checkout.stripe.com/x")).toBe("external");
    expect(open).toHaveBeenCalledWith("https://checkout.stripe.com/x", "_blank", "noopener");
  });
});