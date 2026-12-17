import { describe, expect, it } from "vite-plus/test";
import {
  isAppMode,
  parseLinkedFromHash,
  SENTINEL_PATH,
  sentinelUrl,
  WORKSPACE_STEP_PATH,
} from "../app/utils/connect";

// This contract is mirrored in packages/desktop/src/contract.ts. If these paths
// change on one side only, the desktop workspace step waits until it times out —
// so the round-trip shape is pinned on both sides deliberately.

describe("sentinelUrl", () => {
  it("carries the workspace id on the sentinel path", () => {
    const url = new URL(sentinelUrl("https://treehouse.pixelhop.io", "ws_1"));
    expect(url.pathname).toBe(SENTINEL_PATH);
    expect(url.searchParams.get("workspace")).toBe("ws_1");
  });

  it("stays on the origin it was given (self-host safe)", () => {
    expect(
      sentinelUrl("https://selfhost.example.com", "ws_1").startsWith(
        "https://selfhost.example.com/connect/chosen",
      ),
    ).toBe(true);
  });

  it("escapes an id with URL-significant characters", () => {
    const url = new URL(sentinelUrl("https://x.example.com", "a&b=c"));
    expect(url.searchParams.get("workspace")).toBe("a&b=c");
  });

  // Desktop builds released before the app had its own set-up screen watch for
  // these exact paths, and wait out a five-minute timeout if the web app ever
  // navigates elsewhere. They cannot be changed while those builds are supported.
  it("keeps the paths released desktop builds watch for", () => {
    expect(SENTINEL_PATH).toBe("/connect/chosen");
    expect(WORKSPACE_STEP_PATH).toBe("/connect/workspace");
  });
});

describe("isAppMode", () => {
  it("recognises the shell's marker", () => {
    expect(isAppMode({ app: "1" })).toBe(true);
    expect(isAppMode({ app: "true" })).toBe(true);
  });

  it("treats a plain browser visit as not app mode", () => {
    expect(isAppMode({})).toBe(false);
    expect(isAppMode({ app: "0" })).toBe(false);
    expect(isAppMode({ app: ["1"] })).toBe(false);
  });
});

// The fragment released desktop builds write; this covers reading it, including
// the shapes a hand-typed fragment can produce.

describe("parseLinkedFromHash", () => {
  it("reads a single linked workspace", () => {
    expect(parseLinkedFromHash("#linked=ws_1:Acme")).toEqual([
      { workspaceId: "ws_1", folderName: "Acme" },
    ]);
  });

  it("reads several", () => {
    expect(parseLinkedFromHash("#linked=ws_1:Acme,ws_2:Home")).toHaveLength(2);
  });

  it("decodes ids and names containing the separators", () => {
    const [first] = parseLinkedFromHash(
      `#linked=${encodeURIComponent("a:b,c")}:${encodeURIComponent("My, Folder: 2")}`,
    );
    expect(first).toEqual({ workspaceId: "a:b,c", folderName: "My, Folder: 2" });
  });

  it("returns nothing for an absent or empty fragment", () => {
    expect(parseLinkedFromHash("")).toEqual([]);
    expect(parseLinkedFromHash("#")).toEqual([]);
    expect(parseLinkedFromHash("#other=1")).toEqual([]);
  });

  it("skips malformed entries but keeps the good ones", () => {
    // A forged fragment can only ever disable rows, so degrading is right —
    // throwing would break the step over something cosmetic.
    expect(parseLinkedFromHash("#linked=broken,ws_2:Home,:noid")).toEqual([
      { workspaceId: "ws_2", folderName: "Home" },
    ]);
  });

  it("survives bad percent-encoding without throwing", () => {
    expect(() => parseLinkedFromHash("#linked=%E0%A4%A:x")).not.toThrow();
  });
});