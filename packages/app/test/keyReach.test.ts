import { describe, expect, it } from "vite-plus/test";
import { actorLabel, describeKeyReach, newKeyReach } from "../app/utils/keyReach";

const names = new Map([
  ["ws-1", "Acme"],
  ["ws-2", "Side project"],
]);

describe("describeKeyReach", () => {
  it("says a key with no workspace reaches all of them", () => {
    expect(describeKeyReach(null, names, "ws-1")).toBe("All your workspaces");
    expect(describeKeyReach({ actorType: "agent" }, names, "ws-1")).toBe("All your workspaces");
  });

  it("names the workspace a key is tied to", () => {
    expect(describeKeyReach({ workspaceId: "ws-2" }, names, "ws-1")).toBe("Side project");
  });

  it("falls back when the workspace isn't one of yours any more", () => {
    expect(describeKeyReach({ workspaceId: "gone" }, names, "ws-1")).toBe("One workspace");
  });

  it("gives a folder in the open workspace on its own", () => {
    const meta = {
      workspaceId: "ws-1",
      scope: { access: "read" as const, folder: "Clients/Acme" },
    };
    expect(describeKeyReach(meta, names, "ws-1")).toBe("Clients/Acme");
  });

  it("prefixes a folder in another workspace with that workspace", () => {
    const meta = { workspaceId: "ws-2", scope: { access: "write" as const, folder: "Notes" } };
    expect(describeKeyReach(meta, names, "ws-1")).toBe("Side project / Notes");
  });
});
describe("actorLabel", () => {
  it("names both actor types and nothing else", () => {
    expect(actorLabel("agent")).toBe("Agent");
    expect(actorLabel("human")).toBe("Human");
    expect(actorLabel(undefined)).toBeNull();
  });
});

describe("newKeyReach", () => {
  it("words each reach a new key can have", () => {
    expect(newKeyReach(null)).toBe("All your workspaces");
    expect(newKeyReach("")).toBe("This workspace");
    expect(newKeyReach("Marketing")).toBe("Marketing");
  });
});