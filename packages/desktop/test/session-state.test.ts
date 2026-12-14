import { describe, expect, it } from "vite-plus/test";
import { isSessionCookieName, sessionVerdict } from "../src/session-state";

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