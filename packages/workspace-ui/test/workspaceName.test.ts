import { describe, expect, it } from "vite-plus/test";
import { normalizeWorkspaceName } from "../app/utils/workspaceName";

describe("normalizeWorkspaceName", () => {
  it("trims and collapses whitespace", () => {
    expect(normalizeWorkspaceName("  Acme   Corp  ")).toBe("Acme Corp");
  });

  it("rejects a name that is only whitespace", () => {
    expect(normalizeWorkspaceName("   ")).toBeNull();
    expect(normalizeWorkspaceName("")).toBeNull();
  });

  it("caps at the server's own limit — not lower, or valid names get truncated", () => {
    expect(normalizeWorkspaceName("a".repeat(200))?.length).toBe(100);
    // A name the server would accept must survive untouched.
    expect(normalizeWorkspaceName("a".repeat(100))?.length).toBe(100);
  });

  it("keeps a name that is already fine untouched", () => {
    expect(normalizeWorkspaceName("Acme")).toBe("Acme");
  });
});