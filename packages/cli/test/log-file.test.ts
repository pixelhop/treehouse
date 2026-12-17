import {
  closeSync,
  mkdirSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { rotatingLog } from "../src/log-file";

const dir = () => mkdtempSync(join(tmpdir(), "th-log-"));
const line = (n: number) => `${String(n).padStart(4, "0")} ${"x".repeat(44)}\n`; // 50 bytes

describe("rotatingLog", () => {
  it("starts afresh past the limit, keeping the newest part as .1", () => {
    const file = join(dir(), "daemon.log");
    const append = rotatingLog(file, 1000);
    for (let i = 0; i < 25; i++) append(line(i)); // 1250 bytes in all

    // Lines 0–20 (1050 bytes) filled the first file; it rotated before line 21.
    expect(readFileSync(file, "utf8")).toBe([21, 22, 23, 24].map(line).join(""));
    const old = readFileSync(`${file}.1`, "utf8");
    expect(old.length).toBeLessThanOrEqual(1000);
    expect(old.endsWith(line(20))).toBe(true);
    expect(old.startsWith(line(2))).toBe(true); // whole lines only

    // Again: the previous .1 is replaced, not appended to.
    for (let i = 25; i < 50; i++) append(line(i));
    expect(readFileSync(`${file}.1`, "utf8").endsWith(line(41))).toBe(true);
    expect(readFileSync(`${file}.1`, "utf8")).not.toContain(line(20));
  });

  // A daemon upgraded onto a log that grew without a limit (1 GB on a real
  // machine) cuts it down on its first write instead of keeping it as `.1`.
  it("cuts an oversized log from before the limit down to the newest part", () => {
    const file = join(dir(), "daemon.log");
    writeFileSync(file, Array.from({ length: 2000 }, (_, i) => line(i)).join("")); // 100 kB

    rotatingLog(file, 1000)(line(9999));

    expect(statSync(`${file}.1`).size).toBeLessThanOrEqual(1000);
    expect(readFileSync(`${file}.1`, "utf8").endsWith(line(1999))).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(line(9999));
  });

  it("keeps a descriptor opened for appending on the live log", () => {
    // launchd and `treehouse start` point the daemon's stdout/stderr at the log.
    const file = join(dir(), "daemon.log");
    const stdout = openSync(file, "a");
    try {
      const append = rotatingLog(file, 100);
      for (const n of [1, 2, 3]) append(line(n)); // 150 bytes
      append(line(4)); // rotates first
      writeSync(stdout, "from stdout\n");
      expect(readFileSync(file, "utf8")).toBe(`${line(4)}from stdout\n`);
    } finally {
      closeSync(stdout);
    }
  });

  it("creates the log when there is none", () => {
    const file = join(dir(), "daemon.log");
    rotatingLog(file, 1000)(line(0));
    expect(readFileSync(file, "utf8")).toBe(line(0));
    expect(existsSync(`${file}.1`)).toBe(false);
  });

  it("keeps logging, and bounded, when the old log can't be kept", () => {
    const d = dir();
    const file = join(d, "daemon.log");
    mkdirSync(`${file}.1`); // writing .1 now fails
    const append = rotatingLog(file, 100);
    for (let i = 0; i < 6; i++) append(line(i));
    expect(statSync(file).size).toBeLessThanOrEqual(150);
    expect(readFileSync(file, "utf8").endsWith(line(5))).toBe(true);
  });
});