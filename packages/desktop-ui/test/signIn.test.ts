import { describe, expect, it } from "vite-plus/test";
import {
  AFTER_SIGN_IN,
  passwordResetPage,
  signInDestination,
  verificationLanding,
} from "../app/utils/signIn";

// The desktop app's sign-in pages run in the window that holds the session, so
// a `redirect` someone put in the URL must never take it to another origin.

describe("signInDestination", () => {
  it("follows a path in this app, query and fragment intact", () => {
    expect(signInDestination("/w/abc/notes.md?x=1#top")).toBe("/w/abc/notes.md?x=1#top");
    expect(signInDestination("/dashboard")).toBe("/dashboard");
  });

  it("lands on the workspace when there is no redirect", () => {
    expect(signInDestination(undefined)).toBe(AFTER_SIGN_IN);
    expect(signInDestination("")).toBe(AFTER_SIGN_IN);
    expect(signInDestination(["/w/abc"])).toBe(AFTER_SIGN_IN);
  });

  it("refuses another origin in any spelling", () => {
    for (const hostile of [
      "https://evil.example/w/abc",
      "//evil.example/w/abc",
      "/\\evil.example",
      "/\t/evil.example",
      "javascript:alert(1)",
      "treehouse-app://app/w/abc",
      "w/abc",
    ]) {
      expect(signInDestination(hostile), hostile).toBe(AFTER_SIGN_IN);
    }
  });

  it("refuses a path that only becomes another origin once it is resolved", () => {
    for (const hostile of [
      "/x/..//evil.example/path",
      "/.//evil.example/path",
      "/x/..\\/evil.example",
      "/x/../\\evil.example",
    ]) {
      expect(signInDestination(hostile), hostile).toBe(AFTER_SIGN_IN);
    }
  });

  it("never returns a destination a browser would read as another origin", () => {
    for (const redirect of ["/a/../b", "/a//b", "/w/x/..//y", "/%2F%2Fevil.example"]) {
      const destination = signInDestination(redirect);
      expect(destination.startsWith("//"), redirect).toBe(false);
      expect(destination.startsWith("/"), redirect).toBe(true);
    }
  });
});

describe("web app addresses for email links", () => {
  it("puts the verification landing on the web app", () => {
    expect(verificationLanding("https://app.example.com", "/workspace")).toBe(
      "https://app.example.com/email-verified?next=%2Fworkspace",
    );
  });

  it("puts the reset page on the web app", () => {
    expect(passwordResetPage("https://app.example.com")).toBe(
      "https://app.example.com/reset-password",
    );
  });
});