import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vite-plus/test";

// Quitting, in a real Electron process: the bug lived in how Electron treats a
// second quit started from inside the first, which no fake reproduces. With a
// window open, Quit used to leave the app running until clicked again, and a
// SIGTERM didn't end it at all.
//
// macOS only: that is the platform the app ships on, and Electron there needs
// no display server.

const electronPath = createRequire(import.meta.url)("electron") as unknown as string;
const runnable = process.platform === "darwin" && existsSync(electronPath);

let appFile = "";

beforeAll(async () => {
  if (!runnable) return;
  const out = mkdtempSync(join(tmpdir(), "th-quit-build-"));
  appFile = join(out, "main.cjs");
  await build({
    entryPoints: [join(import.meta.dirname, "fixtures", "quit-app.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: appFile,
    external: ["electron"],
    logLevel: "silent",
  });
});

interface Run {
  /** The exit code: 0 for a clean quit, anything else for a crash, null when a
   * signal ended it, undefined when it never exited. */
  code: number | null | undefined;
  output: string;
}

/** Start the app, quit it `by` the menu or a signal, and wait up to `ms` for it to exit. */
async function quitApp(by: "menu" | "SIGTERM", env: Record<string, string>, ms = 8000) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env, QUIT_BY: by };
  // Set by Electron-based terminals; it makes Electron run as plain Node.
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const child: ChildProcess = spawn(electronPath, [appFile], { env: childEnv });
  const run: Run = { code: undefined, output: "" };
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  child.stdout?.on("data", (chunk: Buffer) => {
    run.output += chunk.toString();
    if (by === "SIGTERM" && run.output.includes("ready") && !child.killed) child.kill("SIGTERM");
  });
  const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms));
  run.code = await Promise.race([exited, timeout]);
  if (run.code === undefined) {
    child.kill("SIGKILL");
    await exited;
  }
  return run;
}

describe.runIf(runnable)("quitting with a window open (real Electron)", () => {
  it("quits at once when there is nothing to do first", async () => {
    const run = await quitApp("menu", { QUIT_PENDING: "0" });
    expect(run.output).toContain("ready");
    expect(run.code).toBe(0);
  }, 20_000);

  it("does the work, then quits, when the work settles at once", async () => {
    const run = await quitApp("menu", { QUIT_PENDING: "1", QUIT_RUN_MS: "0" });
    expect(run.output).toContain("ran");
    expect(run.code).toBe(0);
  }, 20_000);

  it("does the work, then quits, when the work takes a while", async () => {
    const run = await quitApp("menu", { QUIT_PENDING: "1", QUIT_RUN_MS: "300" });
    expect(run.output).toContain("ran");
    expect(run.code).toBe(0);
  }, 20_000);

  it("ends on SIGTERM", async () => {
    const run = await quitApp("SIGTERM", { QUIT_PENDING: "1", QUIT_RUN_MS: "0" });
    expect(run.output).toContain("ran");
    expect(run.code).toBe(0);
  }, 20_000);
});