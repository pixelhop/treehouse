import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveLinks } from "cli/src/links-store";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

// Stop Syncing revokes the folder's key first, and stops if that fails. After
// signing out the key is already gone, and asking again (signed out, so refused)
// made the folder impossible to disconnect.

const requests = vi.hoisted(() => [] as string[]);

vi.mock("electron", () => ({
  session: {
    fromPartition: () => ({
      fetch: async (url: string) => (requests.push(url), new Response(null, { status: 401 })),
    }),
  },
}));
vi.mock("../src/windows", () => ({ clearWorkspaceSession: async () => {} }));
vi.mock("../src/bundle-server", () => ({ bundleTarget: () => null }));

const { revokeFolderKey } = await import("../src/signout");

function appFolder(keyRevoked?: boolean): string {
  const root = mkdtempSync(join(tmpdir(), "th-revoke-"));
  mkdirSync(join(root, ".treehouse"));
  writeFileSync(
    join(root, ".treehouse", "config.json"),
    JSON.stringify({ apiBase: "https://api.test", apiKey: "s", workspaceId: "ws", keyId: "K" }),
  );
  saveLinks([{ root, workspaceId: "ws", origin: "app", keyId: "K", paused: true, keyRevoked }]);
  return root;
}

beforeEach(() => {
  process.env.TREEHOUSE_HOME = mkdtempSync(join(tmpdir(), "th-revoke-home-"));
  requests.length = 0;
});

describe("revoking a folder's key to stop syncing it", () => {
  it("doesn't ask again for a key signing out already revoked", async () => {
    await expect(revokeFolderKey(appFolder(true))).resolves.toBeUndefined();
    expect(requests).toEqual([]);
  });

  it("still asks, and fails closed, for a key that may be live", async () => {
    await expect(revokeFolderKey(appFolder())).rejects.toThrow("HTTP 401");
    expect(requests).toEqual(["https://api.test/api/keys/K"]);
  });
});