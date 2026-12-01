import { describe, expect, it } from "vite-plus/test";
import { apiErrorMessage, retryUnlessRefused, workspaceLoadFailure } from "../app/utils/apiError";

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