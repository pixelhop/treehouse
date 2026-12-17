import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DirStatus } from "cli/src/daemon";
import { saveLinks } from "cli/src/links-store";
import type { MenuItemConstructorOptions } from "electron";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

// The menu bar menu as tray.ts hands it to Electron, built from a daemon status
// the test chooses. Electron, the daemon and the updater are stood in for.

const built = vi.hoisted(() => ({ template: [] as MenuItemConstructorOptions[] }));
const snapshot = vi.hoisted(() => ({ running: true, dirs: [] as DirStatus[] }));
const asked = vi.hoisted(() => ({ reauth: [] as string[], paused: [] as [string, boolean][] }));

vi.mock("electron", () => ({
  app: { isPackaged: false, quit: () => {}, focus: () => {} },
  Menu: {
    buildFromTemplate: (template: MenuItemConstructorOptions[]) => {
      built.template = template;
      return {};
    },
  },
  nativeImage: { createEmpty: () => ({}) },
  shell: { openPath: async () => "" },
  dialog: { showMessageBox: async () => ({ response: 1 }) },
  Tray: class {
    isDestroyed = () => false;
    setTitle() {}
    setToolTip() {}
    setContextMenu() {}
  },
}));
vi.mock("../src/daemon", () => ({
  pollDaemonStatus: async () => snapshot,
  startDaemon: async () => {},
}));
vi.mock("../src/updater", () => ({
  checkForUpdates: () => {},
  updateMenuEnabled: () => false,
  updateMenuLabel: () => "",
  updateState: () => ({}),
}));
vi.mock("../src/signout", () => ({ revokeFolderKey: async () => {}, signOut: async () => ({}) }));
vi.mock("cli/src/commands", () => ({
  applyPause: async (root: string, paused: boolean) => void asked.paused.push([root, paused]),
  cmdUnlink: async () => {},
}));

const { createTray, refresh } = await import("../src/tray");

const dir = (root: string, state: DirStatus["state"], over: Partial<DirStatus> = {}) =>
  ({ root, workspaceId: `ws_${root}`, state, degraded: false, since: "", ...over }) as DirStatus;

/** The menu Electron was given, after the tray redrew it for `dirs`. */
async function menuFor(dirs: DirStatus[], running = true): Promise<MenuItemConstructorOptions[]> {
  snapshot.dirs = dirs;
  snapshot.running = running;
  await refresh();
  return built.template;
}

const labels = (items: MenuItemConstructorOptions[]): string[] =>
  items.flatMap((i) => [
    ...(i.label === undefined ? [] : [i.label]),
    ...(Array.isArray(i.submenu) ? labels(i.submenu) : []),
  ]);

const item = (items: MenuItemConstructorOptions[], label: string) =>
  items.find((i) => i.label === label);

/** Choose the item labelled `label`, as a click would. */
function choose(items: MenuItemConstructorOptions[], label: string): void {
  const click = item(items, label)?.click;
  if (typeof click !== "function") throw new Error(`no item "${label}" to choose`);
  (click as () => void)();
}

beforeEach(() => {
  process.env.TREEHOUSE_HOME = mkdtempSync(join(tmpdir(), "th-tray-"));
  saveLinks([]);
  asked.reauth.length = 0;
  asked.paused.length = 0;
  createTray({
    openWorkspace: () => {},
    reAuthenticate: (d) => void asked.reauth.push(d.root),
    addFolder: () => {},
    signedOut: () => {},
  });
});

describe("menu labels with an ampersand", () => {
  it("are doubled, so macOS draws the ampersand instead of dropping it", async () => {
    const menu = await menuFor([
      dir("/h/R&D", "error", {
        error: "Allow it in System Settings > Privacy & Security > Files & Folders.",
      }),
    ]);
    const all = labels(menu);
    expect(all).toContain("R&&D — Error");
    expect(all).toContain("/h/R&&D");
    expect(all.some((l) => l.includes("Privacy && Security > Files && Folders."))).toBe(true);
    // Never a lone "&", which would be dropped.
    for (const l of all) expect(l.replaceAll("&&", "")).not.toContain("&");
  });
});

describe("the top-level sync items", () => {
  it("offers Start Sync without Pause Syncing when the sync service isn't running", async () => {
    const menu = await menuFor([dir("/h/A", "synced")], false);
    expect(item(menu, "Start Sync")).toBeDefined();
    expect(item(menu, "Pause Syncing")).toBeUndefined();
  });

  it("resumes a signed-out folder by connecting it again, and the others directly", async () => {
    saveLinks([
      { root: "/h/Gone", workspaceId: "ws_g", paused: true, keyRevoked: true },
      { root: "/h/Paused", workspaceId: "ws_p", paused: true },
    ]);
    const menu = await menuFor([dir("/h/Gone", "paused"), dir("/h/Paused", "paused")]);

    const gone = item(menu, "Gone — Paused")?.submenu as MenuItemConstructorOptions[];
    expect(labels(gone)).toContain("Resume Syncing…");
    expect(labels(gone)).not.toContain("Resume Syncing");
    choose(gone, "Resume Syncing…");
    expect(asked.reauth).toEqual(["/h/Gone"]);
    expect(asked.paused).toEqual([]);

    asked.reauth.length = 0;
    choose(menu, "Resume Syncing…");
    await vi.waitFor(() => expect(asked.paused).toEqual([["/h/Paused", false]]));
    expect(asked.reauth).toEqual(["/h/Gone"]);
  });
});