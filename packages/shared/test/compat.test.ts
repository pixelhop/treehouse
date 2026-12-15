import { describe, expect, it } from "vite-plus/test";
import {
  CLIENT_COMPAT_LEVEL,
  judgeCompat,
  MIN_CLIENT_COMPAT_LEVEL,
  MIN_SERVER_COMPAT_LEVEL,
  SERVER_COMPAT_LEVEL,
} from "../compat";

const answer = (level: unknown, minClient: unknown) => ({
  status: "ok",
  compat: { level, minClient },
});

// An app at level 2 that needs a server at level 2 or above.
const app = { level: 2, minServer: 2 };

describe("judgeCompat", () => {
  it("accepts a server that meets the app and that the app meets", () => {
    expect(judgeCompat(answer(2, 2), app)).toBe("ok");
    expect(judgeCompat(answer(5, 1), app)).toBe("ok");
    expect(judgeCompat(answer(2, 0), app)).toBe("ok");
  });

  it("asks for the app to be updated when the server needs a newer one", () => {
    expect(judgeCompat(answer(3, 3), app)).toBe("update-app");
  });

  it("asks for the server to be updated when the app needs a newer one", () => {
    expect(judgeCompat(answer(1, 1), app)).toBe("update-server");
  });

  it("asks for the app first when both are out of date", () => {
    expect(judgeCompat(answer(1, 3), app)).toBe("update-app");
  });

  it("reads an answer without a compat block as a server at level 0 that asks nothing", () => {
    expect(judgeCompat({ status: "ok", timestamp: "2026-12-14T00:00:00Z" }, app)).toBe(
      "update-server",
    );
    expect(judgeCompat({ status: "ok" }, { level: 1, minServer: 0 })).toBe("ok");
    expect(judgeCompat({ status: "ok" }, { level: 0, minServer: 0 })).toBe("ok");
  });

  it("reads junk as a server from before the handshake", () => {
    const accepting = { level: 1, minServer: 0 };
    const needsLevel1 = { level: 1, minServer: 1 };
    const junk: unknown[] = [
      null,
      undefined,
      "ok",
      42,
      true,
      [],
      [1, 1],
      { compat: null },
      { compat: "1" },
      { compat: [] },
      { compat: {} },
      answer("9", "9"),
      answer(9, "9"),
      answer("9", 9),
      answer(-1, 0),
      answer(9, -1),
      answer(Number.NaN, 9),
      answer(9, Number.NaN),
      answer(Number.POSITIVE_INFINITY, 9),
      answer(9, Number.POSITIVE_INFINITY),
      answer(1.5, 9),
      answer(9, 1.5),
      answer(2 ** 60, 9),
      answer(null, 9),
      answer(9, undefined),
    ];
    for (const value of junk) {
      // Level 0 with no minimum: fine for an app that accepts level 0, never
      // "update-app" (junk cannot claim the app is too old), and "update-server"
      // for an app that needs a versioned server.
      expect(judgeCompat(value, accepting), JSON.stringify(value)).toBe("ok");
      expect(judgeCompat(value, needsLevel1), JSON.stringify(value)).toBe("update-server");
    }
  });

  it("ignores fields beside the compat block", () => {
    expect(judgeCompat({ ...answer(2, 2), level: 0, minClient: 9 }, app)).toBe("ok");
  });

  it("uses this build's own levels by default", () => {
    expect(judgeCompat(answer(MIN_SERVER_COMPAT_LEVEL, CLIENT_COMPAT_LEVEL))).toBe("ok");
    expect(judgeCompat(answer(MIN_SERVER_COMPAT_LEVEL, CLIENT_COMPAT_LEVEL + 1))).toBe(
      "update-app",
    );
    expect(judgeCompat({ status: "ok" })).toBe(
      MIN_SERVER_COMPAT_LEVEL > 0 ? "update-server" : "ok",
    );
  });

  it("finds a server and an app built from the same commit compatible", () => {
    expect(SERVER_COMPAT_LEVEL).toBeGreaterThanOrEqual(MIN_SERVER_COMPAT_LEVEL);
    expect(CLIENT_COMPAT_LEVEL).toBeGreaterThanOrEqual(MIN_CLIENT_COMPAT_LEVEL);
    expect(judgeCompat(answer(SERVER_COMPAT_LEVEL, MIN_CLIENT_COMPAT_LEVEL))).toBe("ok");
  });
});