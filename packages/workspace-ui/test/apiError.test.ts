import { describe, expect, it } from "vite-plus/test";
import {
  apiErrorMessage,
  CANT_REACH_SERVER,
  errorForPeople,
  retryUnlessRefused,
  workspaceLoadFailure,
} from "../app/utils/apiError";

/**
 * A failed `$fetch` as ofetch 1.x builds it (probed): the message names the
 * method, the address and the status; `data` is the parsed body, which is the
 * raw text when the request asked for `responseType: "text"`.
 */
function fetchError(status: number | undefined, data: unknown, url = "treehouse-app://app/api/x") {
  return Object.assign(new Error(`[GET] "${url}": ${status ?? "<no response>"}`), {
    name: "FetchError",
    status,
    statusCode: status,
    data,
  });
}

describe("apiErrorMessage", () => {
  it("uses the API's own message", () => {
    const error = { data: { statusMessage: "Name must be at most 80 characters" } };
    expect(apiErrorMessage(error, "fallback")).toBe("Name must be at most 80 characters");
  });

  it("falls back when there is no usable message", () => {
    expect(apiErrorMessage(new TypeError("Failed to fetch"), "fallback")).toBe("fallback");
    expect(apiErrorMessage({ data: { statusMessage: "" } }, "fallback")).toBe("fallback");
    expect(apiErrorMessage(null, "fallback")).toBe("fallback");
  });
});
describe("errorForPeople", () => {
  const FALLBACK = "This file couldn’t be opened.";

  it("keeps a message the API wrote for people, whether or not the body was parsed", () => {
    const body = { error: true, statusCode: 403, statusMessage: "You can only view this folder" };
    expect(errorForPeople(fetchError(403, body), FALLBACK)).toBe("You can only view this folder");
    expect(errorForPeople(fetchError(409, JSON.stringify(body)), FALLBACK)).toBe(
      "You can only view this folder",
    );
  });

  it("keeps the API's own message on a gateway status too", () => {
    // The API answers 502 itself when a version's bytes are missing.
    const body = { error: true, statusCode: 502, statusMessage: "Blob missing for version" };
    expect(errorForPeople(fetchError(502, body), FALLBACK)).toBe("Blob missing for version");
    expect(errorForPeople(fetchError(502, JSON.stringify(body)), FALLBACK)).toBe(
      "Blob missing for version",
    );
  });

  it("says the server couldn't be reached when nothing answered", () => {
    expect(errorForPeople(fetchError(undefined, undefined), FALLBACK)).toBe(CANT_REACH_SERVER);
    expect(errorForPeople(new TypeError("Failed to fetch"), FALLBACK)).toBe(CANT_REACH_SERVER);
  });

  it("says so for a gateway's answer too, the desktop app's forwarder included", () => {
    for (const status of [502, 503, 504]) {
      expect(
        errorForPeople(fetchError(status, "Treehouse couldn't reach the server."), FALLBACK),
      ).toBe(CANT_REACH_SERVER);
    }
  });

  it("falls back for an answer with no message of its own", () => {
    expect(errorForPeople(fetchError(500, "<html>oops</html>"), FALLBACK)).toBe(FALLBACK);
    expect(errorForPeople(fetchError(404, { statusCode: 404 }), FALLBACK)).toBe(FALLBACK);
  });

  it("never shows an address, a method or a status line", () => {
    const url = "treehouse-app://app/api/workspaces/w/files/AGENTS.md";
    for (const err of [
      fetchError(502, "Treehouse couldn't reach the server.", url),
      fetchError(undefined, undefined, url),
      fetchError(500, "", url),
      fetchError(404, "{not json", url),
    ]) {
      const shown = errorForPeople(err, FALLBACK);
      expect(shown).not.toMatch(/treehouse-app:|\[GET\]|\b\d{3}\b|Bad Gateway/);
    }
  });
});

describe("workspaceLoadFailure", () => {
  it("says the person isn't a member, even over files already cached", () => {
    expect(workspaceLoadFailure({ status: 403 }, false)).toBe("no-access");
    expect(workspaceLoadFailure({ statusCode: 403 }, true)).toBe("no-access");
  });

  it("says the workspace doesn't exist", () => {
    expect(workspaceLoadFailure({ status: 404 }, false)).toBe("not-found");
  });

  it("calls anything else unreachable, but only when there is nothing to show", () => {
    expect(workspaceLoadFailure(new TypeError("Failed to fetch"), false)).toBe("unavailable");
    expect(workspaceLoadFailure({ status: 502 }, false)).toBe("unavailable");
    expect(workspaceLoadFailure({ status: 502 }, true)).toBeNull();
  });
});

describe("retryUnlessRefused", () => {
  it("never retries a refusal: asking again won't change the answer", () => {
    expect(retryUnlessRefused(0, { status: 403 })).toBe(false);
    expect(retryUnlessRefused(0, { status: 404 })).toBe(false);
  });

  it("retries anything else once", () => {
    expect(retryUnlessRefused(0, { status: 500 })).toBe(true);
    expect(retryUnlessRefused(0, new TypeError("Failed to fetch"))).toBe(true);
    expect(retryUnlessRefused(1, { status: 500 })).toBe(false);
  });
});