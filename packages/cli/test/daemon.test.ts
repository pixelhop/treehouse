import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { type DirStatus, startRetryMs } from "../src/daemon";
import { sendIpc } from "../src/ipc";
import { relocateLink, removeLink, saveLinks, setPaused } from "../src/links-store";

// A real daemon process, in a TREEHOUSE_HOME of its own: its links.json, socket,
// pid file and log all live there, and it installs no service. Paused folders
// need no server, so nothing here touches the network (the update check is
// pointed at a closed port).

const BIN = join(import.meta.dirname, "..", "bin", "treehouse.mjs");

let home: string;
let daemon: ChildProcess | undefined;
let savedHome: string | undefined;

beforeEach(() => {
  savedHome = process.env.TREEHOUSE_HOME;
  // Short: the socket lives here and a Unix socket path is limited to ~104 bytes.
  home = mkdtempSync(join(tmpdir(), "thd-"));
  process.env.TREEHOUSE_HOME = home;
});

afterEach(async () => {
  if (daemon && daemon.exitCode === null) {
    const exited = new Promise((r) => daemon?.once("exit", r));
    daemon.kill("SIGTERM");
    await exited;
  }
  daemon = undefined;
  if (savedHome === undefined) delete process.env.TREEHOUSE_HOME;
  else process.env.TREEHOUSE_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

async function startDaemon(): Promise<void> {
  daemon = spawn(process.execPath, [BIN, "daemon"], {
    env: { ...process.env, TREEHOUSE_HOME: home, TREEHOUSE_DL_BASE: "http://127.0.0.1:9" },
    stdio: "ignore",
  });
  for (let i = 0; i < 200; i++) {
    if ((await sendIpc({ cmd: "status" }, 500)) !== null) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("daemon did not start");
}

async function roots(): Promise<string[]> {
  const res = (await sendIpc({ cmd: "status" })) as { dirs: DirStatus[] };
  return res.dirs.map((d) => d.root).sort();
}

function folder(name: string): string {
  const root = join(home, name);
  mkdirSync(join(root, ".treehouse"), { recursive: true });
  return root;
}

describe("daemon reload", () => {
  // The app moves a paused folder with relocateLink + reload. Only folders with
  // a running engine used to be dropped from the status list, so every move of a
  // paused folder left its old path behind as a row in the app's menu.
  it("forgets a paused folder's old path when it moves", { timeout: 20_000 }, async () => {
    const first = folder("first");
    saveLinks([{ root: first, workspaceId: "ws", paused: true }]);
    await startDaemon();
    expect(await roots()).toEqual([first]);

    const second = folder("second");
    expect(relocateLink(first, second)).toBe(true);
    await sendIpc({ cmd: "reload" });
    expect(await roots()).toEqual([second]);

    const third = folder("third");
    expect(relocateLink(second, third)).toBe(true);
    await sendIpc({ cmd: "reload" });
    expect(await roots()).toEqual([third]);
  });

  it("forgets a folder that was paused and then unlinked", { timeout: 20_000 }, async () => {
    const kept = folder("kept");
    const gone = folder("gone");
    saveLinks([
      { root: kept, workspaceId: "ws1", paused: true },
      { root: gone, workspaceId: "ws2" },
    ]);
    setPaused(gone, true);
    await startDaemon();
    expect(await roots()).toEqual([gone, kept].sort());

    removeLink(gone);
    await sendIpc({ cmd: "reload" });
    expect(await roots()).toEqual([kept]);
  });

  // What the app shows for a folder macOS hasn't let the daemon into.
  it("reports a folder it may not read as not allowed", { timeout: 20_000 }, async () => {
    const root = folder("private");
    saveLinks([{ root, workspaceId: "ws" }]);
    chmodSync(join(root, ".treehouse"), 0o000);
    try {
      await startDaemon();
      const res = (await sendIpc({ cmd: "status" })) as { dirs: DirStatus[] };
      expect(res.dirs).toHaveLength(1);
      expect(res.dirs[0]?.state).toBe("error");
      expect(res.dirs[0]?.error).toMatch(/^Treehouse isn't allowed to read this folder\./);
    } finally {
      chmodSync(join(root, ".treehouse"), 0o755);
    }
  });

  // #2: restarted with a folder from another workspace at a linked path.
  it("won't sync a folder whose config names another workspace", { timeout: 20_000 }, async () => {
    const root = folder("swapped");
    writeFileSync(
      join(root, ".treehouse", "config.json"),
      JSON.stringify({ apiBase: "http://127.0.0.1:9", apiKey: "k", workspaceId: "other" }),
    );
    saveLinks([{ root, workspaceId: "ws" }]);
    await startDaemon();
    const res = (await sendIpc({ cmd: "status" })) as { dirs: DirStatus[] };
    expect(res.dirs[0]?.state).toBe("error");
    expect(res.dirs[0]?.error).toMatch(/different workspace/);
  });
});

// #11: a refused key at start-up was first retried after the full 5 minutes.
describe("start-up retries", () => {
  it("start at 30 s and back off to 5 minutes for a refused key", () => {
    expect([0, 1, 2, 3, 4, 5].map((n) => startRetryMs(true, n))).toEqual([
      30_000, 60_000, 120_000, 240_000, 300_000, 300_000,
    ]);
    expect(startRetryMs(false, 5)).toBe(30_000);
  });
});