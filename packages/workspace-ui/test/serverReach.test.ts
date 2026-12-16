import { describe, expect, it } from "vite-plus/test";
import {
  askSession,
  inAppPath,
  readSessionAnswer,
  SERVER_UNREACHABLE,
  unreachableDestination,
  unreachableQuery,
} from "../app/utils/serverReach";

// Only the server saying there is no session signs a person out. Everything
// else that keeps the answer from arriving is the server being out of reach,
// and sending someone to sign in then leaves them on a sign-in page they do not
// need once the server is back.
//
// The shapes below are what better-auth 1.7's client returns from
// `getSession()` for each answer, probed against `createAuthClient` with a
// stub fetch: an HTTP error resolves with `{ data: null, error: { status } }`,
// and a network failure rejects.

describe("readSessionAnswer", () => {
  it("is signed in when the server names a user", () => {
    expect(
      readSessionAnswer({ data: { session: { id: "s" }, user: { id: "u" } }, error: null }),
    ).toBe("signed-in");
  });

  it("is signed out when the server answers that there is no session", () => {
    // `/get-session` answers 200 with `null` when no cookie, or no valid one, came.
    expect(readSessionAnswer({ data: null, error: null })).toBe("signed-out");
    expect(readSessionAnswer({ data: { session: null, user: null }, error: null })).toBe(
      "signed-out",
    );
  });

  it("is signed out when the server answers 401", () => {
    expect(readSessionAnswer({ data: null, error: { status: 401 } })).toBe("signed-out");
  });

  it("is unreachable when a 200 carries JSON that is not the API's answer", () => {
    // A proxy's maintenance response: better-auth hands the body back unchanged.
    for (const data of [{}, [], { message: "Down for maintenance" }]) {
      expect(readSessionAnswer({ data, error: null }), JSON.stringify(data)).toBe("unreachable");
    }
  });

  it("is unreachable for a gateway's answer, the app's forwarder included", () => {
    // 502 is the desktop app's "Treehouse couldn't reach the server.", 503 its
    // "not connected to a server yet"; 504 a proxy that gave up.
    for (const status of [500, 502, 503, 504]) {
      expect(readSessionAnswer({ data: null, error: { status } }), String(status)).toBe(
        "unreachable",
      );
    }
  });

  it("is unreachable for any other refusal, which is not an answer about the session", () => {
    for (const status of [403, 404, 429]) {
      expect(readSessionAnswer({ data: null, error: { status } }), String(status)).toBe(
        "unreachable",
      );
    }
    expect(readSessionAnswer({ data: null, error: {} })).toBe("unreachable");
  });

  it("is unreachable for a body that is not the API's", () => {
    // A captive portal or a proxy's page answers 200 with HTML, which the
    // client hands back as a string.
    expect(readSessionAnswer({ data: "<html>Sign in to the Wi-Fi</html>", error: null })).toBe(
      "unreachable",
    );
  });
});

describe("askSession", () => {
  it("reads what the client resolved with", async () => {
    expect(await askSession(async () => ({ data: null, error: null }))).toBe("signed-out");
    expect(await askSession(async () => ({ data: null, error: { status: 502 } }))).toBe(
      "unreachable",
    );
  });

  it("is unreachable when the request itself fails", async () => {
    // In a browser, a refused connection rejects with "Failed to fetch".
    expect(
      await askSession(async () => {
        throw new TypeError("Failed to fetch");
      }),
    ).toBe("unreachable");
  });

  it("is unreachable when no answer comes in time", async () => {
    expect(await askSession(() => new Promise(() => {}), 5)).toBe("unreachable");
  });
});

describe("inAppPath", () => {
  it("keeps a path in this app, query and fragment intact", () => {
    expect(inAppPath("/w/abc/notes.md?x=1#top", "/workspace")).toBe("/w/abc/notes.md?x=1#top");
  });

  it("uses the fallback for anything else", () => {
    for (const hostile of [
      undefined,
      "",
      ["/w/abc"],
      "w/abc",
      "https://evil.example/w/abc",
      "//evil.example/w/abc",
      "/\\evil.example",
      "/\t/evil.example",
      "javascript:alert(1)",
      "treehouse-app://app/w/abc",
      "/x/..//evil.example/path",
      "/x/../\\evil.example",
    ]) {
      expect(inAppPath(hostile, "/workspace"), String(hostile)).toBe("/workspace");
    }
  });
});

describe("the unreachable screen's destination", () => {
  it("carries where the person was going", () => {
    expect(unreachableQuery("/w/abc/notes.md?x=1")).toEqual({ to: "/w/abc/notes.md?x=1" });
    expect(unreachableDestination("/w/abc/notes.md?x=1")).toBe("/w/abc/notes.md?x=1");
  });

  it("goes to the workspace when there is no usable destination", () => {
    expect(unreachableDestination(undefined)).toBe("/workspace");
    expect(unreachableDestination("https://evil.example/")).toBe("/workspace");
  });

  it("never sends the screen on to itself, in any spelling the router serves", () => {
    for (const self of [
      SERVER_UNREACHABLE,
      `${SERVER_UNREACHABLE}/`,
      `${SERVER_UNREACHABLE.toUpperCase()}?to=%2Fw%2Fabc`,
    ]) {
      expect(unreachableDestination(self), self).toBe("/workspace");
      expect(unreachableQuery(self), self).toEqual({});
    }
  });
});