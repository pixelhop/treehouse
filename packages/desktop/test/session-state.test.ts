import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  isSessionCookieName,
  sessionVerdict,
  type SessionVerdict,
  waitUntilSignedIn,
} from "../src/session-state";

// Sign-in is noticed when the session cookie changes and settled by asking the
// API who is signed in, so a stale or revoked cookie never counts.

describe("isSessionCookieName", () => {
  it("recognises better-auth's session cookie, with or without a prefix", () => {
    expect(isSessionCookieName("better-auth.session_token")).toBe(true);
    expect(isSessionCookieName("__Secure-better-auth.session_token")).toBe(true);
    expect(isSessionCookieName("treehouse.session_token")).toBe(true);
    expect(isSessionCookieName("session_token")).toBe(true);
  });

  it("ignores every other cookie", () => {
    expect(isSessionCookieName("better-auth.session_data")).toBe(false);
    expect(isSessionCookieName("better-auth.dont_remember")).toBe(false);
    expect(isSessionCookieName("my_session_token")).toBe(false);
    expect(isSessionCookieName("")).toBe(false);
  });
});

describe("sessionVerdict", () => {
  it("is signed in only when the API names a user", () => {
    expect(sessionVerdict(200, { session: {}, user: { id: "u_1" } })).toBe("signed-in");
    expect(sessionVerdict(200, null)).toBe("signed-out");
    expect(sessionVerdict(200, { session: {} })).toBe("signed-out");
    expect(sessionVerdict(200, { user: { id: "" } })).toBe("signed-out");
    expect(sessionVerdict(200, { user: { id: 1 } })).toBe("signed-out");
  });

  it("reads a 401 as signed out", () => {
    expect(sessionVerdict(401, {})).toBe("signed-out");
  });

  it("cannot tell from a server error, so it throws rather than signing anyone out", () => {
    expect(() => sessionVerdict(500, null)).toThrow(/HTTP 500/);
    expect(() => sessionVerdict(503, null)).toThrow();
  });
});
describe("waitUntilSignedIn", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A wait whose lookups answer from `answers` in turn, and whose cue the test fires. */
  function harness(answers: Array<SessionVerdict | Error>) {
    const cues = new Set<() => void>();
    let asked = 0;
    let settled: "resolved" | Error | null = null;
    const controller = new AbortController();
    let rejectFromOutside: (err: Error) => void = () => {};
    const done = waitUntilSignedIn({
      check: async () => {
        const answer = answers[Math.min(asked, answers.length - 1)];
        asked += 1;
        if (answer instanceof Error) throw answer;
        return answer as SessionVerdict;
      },
      onCue: (listener) => {
        cues.add(listener);
        return () => cues.delete(listener);
      },
      signal: controller.signal,
      stop: (reject) => {
        rejectFromOutside = reject;
        return () => {};
      },
      recheckMs: 1000,
    }).then(
      () => {
        settled = "resolved";
      },
      (err: Error) => {
        settled = err;
      },
    );
    return {
      done,
      cue: () => cues.forEach((l) => l()),
      cueCount: () => cues.size,
      asked: () => asked,
      settled: () => settled,
      abort: () => controller.abort(),
      stop: (err: Error) => rejectFromOutside(err),
    };
  }

  it("resolves at once when someone is already signed in", async () => {
    const h = harness(["signed-in"]);
    await h.done;
    expect(h.settled()).toBe("resolved");
    expect(h.cueCount()).toBe(0);
  });

  it("waits for a cue, then resolves on the API's answer", async () => {
    vi.useFakeTimers();
    const h = harness(["signed-out", "signed-in"]);
    await vi.advanceTimersByTimeAsync(10_000);
    // Signed out is an answer, not a failure: nothing asks again until a cue.
    expect(h.asked()).toBe(1);
    expect(h.settled()).toBeNull();
    h.cue();
    await h.done;
    expect(h.settled()).toBe("resolved");
  });

  it("asks again after a lookup that failed, with no further cue", async () => {
    vi.useFakeTimers();
    // Signed out, then the sign-in's cue, whose one lookup fails. The cookie is
    // already set, so no other cue will ever come.
    const h = harness(["signed-out", new Error("offline"), "signed-in"]);
    await vi.advanceTimersByTimeAsync(0);
    h.cue();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.asked()).toBe(2);
    expect(h.settled()).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    await h.done;
    expect(h.asked()).toBe(3);
    expect(h.settled()).toBe("resolved");
  });

  it("stops asking once the wait is over", async () => {
    vi.useFakeTimers();
    const h = harness([new Error("offline")]);
    await vi.advanceTimersByTimeAsync(0);
    h.abort();
    await h.done;
    expect(h.settled()).toBe("resolved");
    const asked = h.asked();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.asked()).toBe(asked);
    expect(h.cueCount()).toBe(0);
  });

  it("rejects when stopped from outside", async () => {
    const h = harness(["signed-out"]);
    h.stop(new Error("The window was closed."));
    await h.done;
    expect(h.settled()).toBeInstanceOf(Error);
  });
});