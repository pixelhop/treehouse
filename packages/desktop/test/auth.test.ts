import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  GrantAbortedError,
  type MintDeps,
  mintFolderKey,
  NoWorkspaceAccessError,
  parseMintAnswer,
  SessionEndedError,
  WorkspaceMismatchError,
} from "../src/auth";

// The app mints a synced folder's key itself, with the session the person signed
// in with, once they have confirmed the folder on the set-up screen. These pin
// the request, how each answer is read, and that a key the folder will not use is
// revoked rather than left live.

const API = "https://api.example.com";

function resp(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

const MINTED = {
  id: "key_1",
  key: "th_secret",
  name: "Treehouse Desktop",
  actorType: "human",
  workspaceId: "ws_1",
  scope: null,
};

interface Recorded {
  requests: { url: string; init?: RequestInit }[];
  revoked: string[];
}

function harness(
  answer: () => Promise<Response> | Response,
  extra: Partial<MintDeps> = {},
): { deps: MintDeps; seen: Recorded } {
  const seen: Recorded = { requests: [], revoked: [] };
  const deps: MintDeps = {
    fetch: (async (url: string, init?: RequestInit) => {
      seen.requests.push({ url: String(url), init });
      return answer();
    }) as unknown as typeof fetch,
    revokeKey: async (id) => {
      seen.revoked.push(id);
    },
    onRevokeError: () => {},
    ...extra,
  };
  return { deps, seen };
}

function freshFolder(): string {
  return mkdtempSync(join(tmpdir(), "th-mint-"));
}

const opts = (root: string, limits?: { access: "read" | "write"; folder: string }) => ({
  apiBase: API,
  folderRoot: root,
  workspaceId: "ws_1",
  keyName: "Treehouse Desktop",
  limits,
});

/** The request body, which the mint always sends as a JSON string. */
function bodyOf(init: RequestInit | undefined): string {
  const body = init?.body;
  if (typeof body !== "string") throw new Error("expected a string body");
  return body;
}

describe("mintFolderKey", () => {
  it("asks for a human key for the workspace, named for the device", async () => {
    const { deps, seen } = harness(() => resp(200, MINTED));
    await mintFolderKey(opts(freshFolder()), { ...deps, writeConfig: () => {} });
    expect(seen.requests).toHaveLength(1);
    const [req] = seen.requests;
    expect(req?.url).toBe(`${API}/api/keys`);
    expect(req?.init?.method).toBe("POST");
    expect(JSON.parse(bodyOf(req?.init))).toEqual({
      name: "Treehouse Desktop",
      actorType: "human",
      workspaceId: "ws_1",
    });
  });

  it("sends the limits the person chose", async () => {
    const { deps, seen } = harness(() => resp(200, MINTED));
    await mintFolderKey(opts(freshFolder(), { access: "read", folder: "Docs" }), {
      ...deps,
      writeConfig: () => {},
    });
    expect(JSON.parse(bodyOf(seen.requests[0]?.init))).toMatchObject({
      access: "read",
      folder: "Docs",
    });
  });

  it("writes the key into the folder's config and returns only its id", async () => {
    const root = freshFolder();
    const { deps, seen } = harness(() => resp(200, MINTED));
    const out = await mintFolderKey(opts(root), deps);
    expect(out).toEqual({ keyId: "key_1", workspaceId: "ws_1" });
    expect(JSON.stringify(out)).not.toContain("th_secret");
    const path = join(root, ".treehouse", "config.json");
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      apiBase: API,
      apiKey: "th_secret",
      workspaceId: "ws_1",
      keyId: "key_1",
    });
    // The file holds a credential, so only its owner may read it.
    expect(statSync(path).mode & 0o077).toBe(0);
    expect(seen.revoked).toEqual([]);
  });

  it("reads a 401 as an ended session", async () => {
    const { deps } = harness(() => resp(401, {}));
    await expect(mintFolderKey(opts(freshFolder()), deps)).rejects.toBeInstanceOf(
      SessionEndedError,
    );
  });

  it.each([403, 404])("reads a %i as no access to the workspace", async (status) => {
    const { deps } = harness(() => resp(status, {}));
    const err = await mintFolderKey(opts(freshFolder()), deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoWorkspaceAccessError);
    expect((err as Error).message).toMatch(/doesn't have access to that workspace/);
  });

  it("explains a refused limit, a busy server and any other failure", async () => {
    for (const [status, text] of [
      [400, /limits/],
      [429, /busy/],
      [500, /HTTP 500/],
    ] as const) {
      const { deps } = harness(() => resp(status, {}));
      await expect(mintFolderKey(opts(freshFolder()), deps)).rejects.toThrow(text);
    }
  });

  it("explains an unreachable server", async () => {
    const { deps } = harness(() => Promise.reject(new TypeError("fetch failed")));
    await expect(mintFolderKey(opts(freshFolder()), deps)).rejects.toThrow(/couldn't reach/);
  });

  it("revokes a key minted for another workspace", async () => {
    const { deps, seen } = harness(() => resp(200, { ...MINTED, workspaceId: "ws_other" }));
    await expect(
      mintFolderKey(opts(freshFolder()), { ...deps, writeConfig: () => {} }),
    ).rejects.toBeInstanceOf(WorkspaceMismatchError);
    expect(seen.revoked).toEqual(["key_1"]);
  });

  it("revokes the key when the config cannot be written", async () => {
    const { deps, seen } = harness(() => resp(200, MINTED));
    await expect(
      mintFolderKey(opts(freshFolder()), {
        ...deps,
        writeConfig: () => {
          throw new Error("disk full");
        },
      }),
    ).rejects.toThrow("disk full");
    expect(seen.revoked).toEqual(["key_1"]);
  });

  it("revokes a key that arrives after the flow was superseded", async () => {
    const controller = new AbortController();
    const { deps, seen } = harness(() => {
      controller.abort();
      return resp(200, MINTED);
    });
    let wrote = false;
    await expect(
      mintFolderKey(opts(freshFolder()), {
        ...deps,
        signal: controller.signal,
        writeConfig: () => {
          wrote = true;
        },
      }),
    ).rejects.toBeInstanceOf(GrantAbortedError);
    expect(wrote).toBe(false);
    expect(seen.revoked).toEqual(["key_1"]);
  });

  it("sends nothing for a flow already superseded", async () => {
    const controller = new AbortController();
    controller.abort();
    const { deps, seen } = harness(() => resp(200, MINTED));
    await expect(
      mintFolderKey(opts(freshFolder()), { ...deps, signal: controller.signal }),
    ).rejects.toBeInstanceOf(GrantAbortedError);
    expect(seen.requests).toEqual([]);
  });

  it("keeps the real failure when the clean-up revoke fails too", async () => {
    let reported = "";
    const { deps } = harness(() => resp(200, { ...MINTED, workspaceId: "ws_other" }), {
      revokeKey: async () => {
        throw new Error("offline");
      },
      onRevokeError: (id) => {
        reported = id;
      },
    });
    await expect(
      mintFolderKey(opts(freshFolder()), { ...deps, writeConfig: () => {} }),
    ).rejects.toBeInstanceOf(WorkspaceMismatchError);
    expect(reported).toBe("key_1");
  });
});

describe("parseMintAnswer", () => {
  it("takes the id, the key and the workspace", () => {
    expect(parseMintAnswer(MINTED)).toEqual({ id: "key_1", key: "th_secret", workspaceId: "ws_1" });
  });

  it("refuses anything missing one of them", () => {
    expect(parseMintAnswer(null)).toBeNull();
    expect(parseMintAnswer("key")).toBeNull();
    expect(parseMintAnswer({ ...MINTED, id: "" })).toBeNull();
    expect(parseMintAnswer({ ...MINTED, key: 1 })).toBeNull();
    expect(parseMintAnswer({ ...MINTED, workspaceId: undefined })).toBeNull();
  });
});