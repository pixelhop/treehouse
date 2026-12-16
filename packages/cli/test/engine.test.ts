import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FSWatcher } from "chokidar";
import { describe, expect, it } from "vite-plus/test";
import { once } from "../src/streams";
import { AuthError, type ApiClient, type RemoteChange, UnavailableError } from "../src/api-client";
import type { SyncNotice } from "../src/sync-core";
import type { Config } from "../src/config";
import { loadCursor, saveCursor } from "../src/cursor-store";
import {
  coalesceHint,
  createEngine,
  type EngineState,
  type Hint,
  createBackoff,
  retryDelay,
  shouldSkipChange,
} from "../src/engine";
import { loadIndex } from "../src/index-store";
import { runSync } from "../src/sync";

// A fake chokidar watcher that reports "ready" immediately and fires no file
// events — so engine.start() can be driven deterministically without real I/O.
class IdleWatcher extends EventEmitter {
  close() {
    return Promise.resolve();
  }
}
const idleWatchFactory = (): FSWatcher => {
  const w = new IdleWatcher();
  setImmediate(() => w.emit("ready"));
  return w as unknown as FSWatcher;
};

const cfg: Config = { apiBase: "https://x", apiKey: "k", workspaceId: "w" };
// A live synced root always carries `.treehouse/config.json` (written at login);
// seed it so the root-liveness guard treats these roots as present. Removing the
// marker simulates a Finder move/trash of the folder.
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "th-engine-"));
  mkdirSync(join(d, ".treehouse"), { recursive: true });
  writeFileSync(join(d, ".treehouse", "config.json"), JSON.stringify(cfg));
  return d;
};
const text = (s: string) => new Uint8Array(Buffer.from(s));

// In-memory server: file store + a seq-stamped change feed, mirroring the real
// endpoints the engine drives (list/get/put/delete/changes) and the server's CAS.
class FakeServer {
  files = new Map<string, { bytes: Uint8Array; version: number }>();
  feed: RemoteChange[] = [];
  seq = 0;
  #record(path: string, op: RemoteChange["op"], version: number | null) {
    this.seq += 1;
    this.feed.push({ path, op, version, seq: this.seq });
  }
  /** Pre-existing remote file (records a write event, like a prior sync would). */
  seed(path: string, content: string, version = 1) {
    this.files.set(path, { bytes: text(content), version });
    this.#record(path, "write", version);
  }
  /** Brought back from the trash: a fresh v1 with a `restore` event. */
  restoreFromTrash(path: string, content: string) {
    this.files.set(path, { bytes: text(content), version: 1 });
    this.#record(path, "restore", 1);
  }
  /** Owner made `path` private: it vanishes from this caller's view (list omits
   * it) and an access_revoked marker lands on the feed. */
  revoke(path: string) {
    this.files.delete(path);
    this.#record(path, "access_revoked", null);
  }
  /** Owner made a FOLDER private: every descendant file leaves this caller's view
   * and ONE access_revoked marker lands at the folder root (real server shape). */
  revokeFolder(folderPath: string) {
    const prefix = `${folderPath}/`;
    for (const p of this.files.keys()) {
      if (p === folderPath || p.startsWith(prefix)) this.files.delete(p);
    }
    this.#record(folderPath, "access_revoked", null);
  }
  puts: string[] = [];
  /** Set to refuse every change the way a view-only caller is: `refused` with this reason. */
  readOnly?: string;
  /** Every request the read-only refusal answered: what a retry loop would inflate. */
  refusals = 0;
  /** How often the whole workspace was listed: one per full pass. */
  listCalls = 0;
  list() {
    this.listCalls += 1;
    return Promise.resolve(
      [...this.files].map(([path, f]) => ({
        path,
        version: f.version,
        size: f.bytes.length,
        contentType: "text/plain",
      })),
    );
  }
  failGet = new Set<string>();
  failGetOnce(path: string) {
    this.failGet.add(path);
  }
  // Inject a failure on the TRANSFER endpoints (get/put/delete) rather than the
  // feed — the path a revoked key hits mid-drain, after `changes()` has already
  // succeeded for the window.
  failTransfersWith?: Error;
  /** Paths whose download fails every time, and how often each was tried. */
  failGetAlways = new Set<string>();
  getAttempts = new Map<string, number>();
  get(path: string) {
    this.getAttempts.set(path, (this.getAttempts.get(path) ?? 0) + 1);
    if (this.failTransfersWith) return Promise.reject(this.failTransfersWith);
    if (this.failGetAlways.has(path)) {
      return Promise.reject(new Error(`get ${path} failed: 500`));
    }
    if (this.failGet.has(path)) {
      this.failGet.delete(path);
      return Promise.reject(new Error(`injected get failure for ${path}`));
    }
    const f = this.files.get(path);
    return Promise.resolve(f ? { body: once(f.bytes), version: f.version } : null);
  }
  /** Paths whose upload the server answers with a 500 every time. */
  failPutAlways = new Set<string>();
  failPutAlwaysWith?: Error;
  put(path: string, bytes: Uint8Array, opts: { create: true } | { baseVersion: number }) {
    if (this.failTransfersWith) return Promise.reject(this.failTransfersWith);
    if (this.failPutAlways.has(path))
      return Promise.reject(this.failPutAlwaysWith ?? new Error(`put ${path} failed: 500`));
    if (this.readOnly) {
      this.refusals += 1;
      return Promise.resolve({ ok: false as const, refused: this.readOnly });
    }
    this.puts.push(path);
    const existing = this.files.get(path);
    const conflict = () => ({
      ok: false as const,
      conflict: true as const,
      currentVersion: existing?.version ?? null,
      conflictCopyPath: `conflicted copy - ${path}`,
    });
    if ("create" in opts) {
      if (existing) return Promise.resolve(conflict());
      this.files.set(path, { bytes, version: 1 });
      this.#record(path, "write", 1);
      return Promise.resolve({ ok: true as const, version: 1 });
    }
    if (!existing) {
      this.files.set(path, { bytes, version: 1 });
      this.#record(path, "write", 1);
      return Promise.resolve({ ok: true as const, version: 1 });
    }
    if (existing.version === opts.baseVersion) {
      const version = existing.version + 1;
      this.files.set(path, { bytes, version });
      this.#record(path, "write", version);
      return Promise.resolve({ ok: true as const, version });
    }
    return Promise.resolve(conflict());
  }
  delete(path: string, baseVersion: number) {
    if (this.failTransfersWith) return Promise.reject(this.failTransfersWith);
    if (this.readOnly) {
      this.refusals += 1;
      return Promise.resolve({ ok: false as const, refused: this.readOnly });
    }
    const existing = this.files.get(path);
    if (!existing) return Promise.resolve("not_found" as const);
    if (existing.version === baseVersion) {
      this.files.delete(path);
      this.#record(path, "delete", baseVersion);
      return Promise.resolve("ok" as const);
    }
    return Promise.resolve("conflict" as const);
  }
  // Paths withheld from THIS caller's feed (ACL-filtered) but still scanned
  // server-side — so `nextSeq` covers them even though `changes` omits them.
  hidden = new Set<string>();
  hide(path: string) {
    this.hidden.add(path);
  }
  // Inject a changes()-feed failure (network drop or an AuthError) to drive the
  // engine's transient-error / auth-lost state reporting.
  failChangesWith?: Error;
  /** How many times the feed has been polled — lets a test assert that a stopped
   * engine really is idle, not merely quiet this instant. */
  pollCount = 0;
  changes(sinceSeq: number, limit?: number) {
    this.pollCount += 1;
    if (this.failChangesWith) return Promise.reject(this.failChangesWith);
    const all = this.feed.filter((e) => e.seq > sinceSeq);
    // The page the server *scans* (bounded by the limit), before ACL filtering.
    const scanned = limit === undefined ? all : all.slice(0, limit);
    const changes = scanned.filter((e) => !this.hidden.has(e.path));
    // nextSeq = last scanned seq (ACL-blind), or the request cursor when empty.
    const nextSeq = scanned.length ? scanned[scanned.length - 1].seq : sinceSeq;
    return Promise.resolve({ changes, head: this.seq, nextSeq });
  }
  asApi(): ApiClient {
    return this as unknown as ApiClient;
  }
}

describe("engine pure helpers", () => {
  it("coalesceHint: poller hint always wins; watcher never clobbers a poller hint", () => {
    const local: Hint = { local: true };
    const remote: Hint = { remote: { version: 3 } };
    expect(coalesceHint(undefined, local)).toEqual(local);
    expect(coalesceHint(undefined, remote)).toEqual(remote);
    expect(coalesceHint(remote, local)).toEqual(remote); // local doesn't override remote
    expect(coalesceHint(local, remote)).toEqual(remote); // remote overrides local
    expect(coalesceHint(remote, { remote: { version: 9 } })).toEqual({ remote: { version: 9 } });
  });

  it("coalesceHint: losing access supersedes any pending hint and is sticky", () => {
    const lost: Hint = { accessLost: true };
    expect(coalesceHint({ local: true }, lost)).toEqual(lost);
    expect(coalesceHint({ remote: { version: 3 } }, lost)).toEqual(lost);
    expect(coalesceHint(lost, { local: true })).toEqual(lost); // a later edit can't undo it
    expect(coalesceHint(lost, { remote: { version: 9 } })).toEqual(lost);
  });

  it("shouldSkipChange: skips already-applied non-deletes, never deletes", () => {
    const index = { "a.md": { version: 5, hash: "h" } };
    expect(shouldSkipChange(index, { path: "a.md", op: "write", version: 5, seq: 1 })).toBe(true);
    expect(shouldSkipChange(index, { path: "a.md", op: "write", version: 6, seq: 2 })).toBe(false);
    expect(shouldSkipChange(index, { path: "a.md", op: "delete", version: 5, seq: 3 })).toBe(false);
    expect(shouldSkipChange(index, { path: "new.md", op: "write", version: 1, seq: 4 })).toBe(
      false,
    );
  });

  it("shouldSkipChange: never skips a path an earlier event in the page queued", () => {
    const index = { "a.md": { version: 1, hash: "h" } };
    const restore = { path: "a.md", op: "restore", version: 1, seq: 9 } as const;
    expect(shouldSkipChange(index, restore)).toBe(true);
    expect(shouldSkipChange(index, restore, new Set(["a.md"]))).toBe(false);
  });
});

describe("engine integration (in-memory server)", () => {
  it("bootstrap populates an empty dir and sets the cursor to the pre-list head", async () => {
    const server = new FakeServer();
    server.seed("a.md", "AAA");
    server.seed("b.md", "BBB");
    const root = tmp();
    const engine = createEngine(root, cfg, { api: server.asApi() });

    await engine.bootstrap();

    expect(readFileSync(join(root, "a.md"), "utf8")).toBe("AAA");
    expect(readFileSync(join(root, "b.md"), "utf8")).toBe("BBB");
    expect(loadCursor(root)).toBe(2); // head was 2 before the list
  });

  it("pollOnce applies a new remote create incrementally", async () => {
    const server = new FakeServer();
    server.seed("a.md", "AAA");
    const root = tmp();
    const engine = createEngine(root, cfg, { api: server.asApi() });
    await engine.bootstrap();
    expect(loadCursor(root)).toBe(1);

    server.seed("c.md", "CCC"); // a new remote file → feed seq 2

    const r = await engine.pollOnce();
    expect(r.applied).toBe(1);
    expect(readFileSync(join(root, "c.md"), "utf8")).toBe("CCC");
    expect(loadCursor(root)).toBe(2);

    // Caught up: a second poll applies nothing and leaves the cursor put.
    const r2 = await engine.pollOnce();
    expect(r2.applied).toBe(0);
    expect(loadCursor(root)).toBe(2);
  });

  it("keeps a file deleted and brought back from the trash within one poll", async () => {
    const server = new FakeServer();
    server.seed("a.md", "AAA"); // v1, never edited
    const root = tmp();
    const engine = createEngine(root, cfg, { api: server.asApi() });
    await engine.bootstrap();

    await server.delete("a.md", 1);
    server.restoreFromTrash("a.md", "AAA"); // back as v1 — the version the index holds

    await engine.pollOnce();
    expect(readFileSync(join(root, "a.md"), "utf8")).toBe("AAA");
  });

  it("advances the cursor past a fully ACL-filtered page instead of livelocking (U1)", async () => {
    const server = new FakeServer();
    server.seed("visible.md", "V"); // seq 1, visible to us
    const root = tmp();
    const engine = createEngine(root, cfg, { api: server.asApi() });
    await engine.bootstrap();
    expect(loadCursor(root)).toBe(1);

    // A burst of events all private to another member: scanned server-side but
    // withheld from our feed, so `changes` comes back empty with nextSeq beyond.
    server.hide("priv/a.md");
    server.seed("priv/a.md", "a"); // seq 2 (hidden)
    server.hide("priv/b.md");
    server.seed("priv/b.md", "b"); // seq 3 (hidden)

    const r = await engine.pollOnce();
    expect(r.applied).toBe(0); // nothing visible applied
    expect(server.puts).toHaveLength(0); // and nothing pushed
    // The cursor jumped past the filtered window in one cycle (no re-fetch).
    expect(loadCursor(root)).toBe(3);

    // A follow-up poll is caught up — it does not re-scan the filtered window.
    const r2 = await engine.pollOnce();
    expect(r2.applied).toBe(0);
    expect(loadCursor(root)).toBe(3);

    // A visible event beyond the filtered window still lands.
    server.seed("after.md", "AFTER"); // seq 4, visible
    const r3 = await engine.pollOnce();
    expect(r3.applied).toBe(1);
    expect(readFileSync(join(root, "after.md"), "utf8")).toBe("AFTER");
    expect(loadCursor(root)).toBe(4);
  });

  describe("read-only access: revert and notify", () => {
    // Everything a view-only folder must never produce, checked after every pass.
    const expectNothingLeaked = (server: FakeServer, root: string) => {
      expect(server.puts).toEqual([]);
      expect([...server.files.keys()].filter((p) => p.includes("conflict"))).toEqual([]);
      expect(readdirSync(root).filter((p) => p.includes("conflict"))).toEqual([]);
    };

    async function viewerFolder() {
      const server = new FakeServer();
      server.seed("notes/a.md", "SERVER");
      const root = tmp();
      const notices: SyncNotice[] = [];
      const lines: string[] = [];
      const engine = createEngine(root, cfg, {
        api: server.asApi(),
        onNotice: (ns) => notices.push(...ns),
        log: (m) => lines.push(m),
      });
      await engine.bootstrap();
      server.readOnly = "role";
      return { server, root, engine, notices, lines };
    }

    it("restores the server version, saves the edit, says so, and stops", async () => {
      const { server, root, engine, notices, lines } = await viewerFolder();
      writeFileSync(join(root, "notes/a.md"), "MY EDIT");

      await engine.bootstrap();

      expect(readFileSync(join(root, "notes/a.md"), "utf8")).toBe("SERVER");
      expect(notices).toEqual([
        {
          path: "notes/a.md",
          outcome: "reverted",
          reason: "role",
          savedTo: expect.stringMatching(/^\.treehouse\/reverted\/notes\/a\.[0-9a-f]{12}\.md$/),
        },
      ]);
      const savedTo = notices[0]!.savedTo as string;
      expect(readFileSync(join(root, savedTo), "utf8")).toBe("MY EDIT");
      expect(lines.join("\n")).toContain("view-only access to this workspace");
      expect(lines.join("\n")).toContain(savedTo);
      expectNothingLeaked(server, root);

      // The loop test: more passes, including full ones, ask the server nothing.
      expect(server.refusals).toBe(1);
      await engine.bootstrap();
      await engine.pollOnce();
      await engine.bootstrap();
      expect(server.refusals).toBe(1);
      expect(notices).toHaveLength(1);
    });

    it("the saved edit never syncs", async () => {
      const { server, root, engine } = await viewerFolder();
      writeFileSync(join(root, "notes/a.md"), "MY EDIT");
      await engine.bootstrap();
      server.readOnly = undefined; // even once the caller could write
      await engine.bootstrap();
      expect([...server.files.keys()]).toEqual(["notes/a.md"]);
      expect(server.puts).toEqual([]);
    });

    it("each further edit is its own refusal, and neither saved edit replaces the other", async () => {
      const { server, root, engine, notices } = await viewerFolder();
      writeFileSync(join(root, "notes/a.md"), "FIRST");
      await engine.bootstrap();
      // A different length from "SERVER": written in the same mtime tick as the
      // restore, an equal size would look unchanged to the scan's fast path.
      writeFileSync(join(root, "notes/a.md"), "SECOND EDIT");
      await engine.bootstrap();
      expect(server.refusals).toBe(2);
      const saved = notices.map((n) => readFileSync(join(root, n.savedTo as string), "utf8"));
      expect(saved).toEqual(["FIRST", "SECOND EDIT"]);
      expectNothingLeaked(server, root);
    });

    it("the same edit refused twice is one saved file", async () => {
      const { root, engine, notices } = await viewerFolder();
      for (let i = 0; i < 2; i += 1) {
        writeFileSync(join(root, "notes/a.md"), "SAME EDIT");
        await engine.bootstrap();
      }
      expect(notices.map((n) => n.savedTo)).toHaveLength(2);
      expect(new Set(notices.map((n) => n.savedTo)).size).toBe(1);
    });

    it("saves an extensionless file under a name that still sorts with it", async () => {
      const { server, root, engine, notices } = await viewerFolder();
      server.readOnly = undefined;
      server.seed("LICENSE", "SERVER");
      await engine.bootstrap();
      server.readOnly = "role";
      writeFileSync(join(root, "LICENSE"), "MINE");
      await engine.bootstrap();
      expect(notices[0]?.savedTo).toMatch(/^\.treehouse\/reverted\/LICENSE\.[0-9a-f]{12}$/);
    });

    it("a folder linked with files of its own still gets remote updates", async () => {
      // Exists on both sides with no baseline: reconcile says `create`, but this
      // isn't a new file, and refusing it must not strand it unsynced for good.
      const server = new FakeServer();
      server.seed("notes/a.md", "SERVER V1");
      const root = tmp();
      mkdirSync(join(root, "notes"), { recursive: true });
      writeFileSync(join(root, "notes/a.md"), "ALREADY HERE");
      const notices: SyncNotice[] = [];
      server.readOnly = "role";
      const engine = createEngine(root, cfg, {
        api: server.asApi(),
        onNotice: (ns) => notices.push(...ns),
      });

      await engine.bootstrap();

      expect(readFileSync(join(root, "notes/a.md"), "utf8")).toBe("SERVER V1");
      expect(notices).toMatchObject([{ path: "notes/a.md", outcome: "reverted" }]);
      expect(readFileSync(join(root, notices[0]!.savedTo as string), "utf8")).toBe("ALREADY HERE");
      expect(loadIndex(root, cfg.workspaceId)["notes/a.md"]?.version).toBe(1);

      server.readOnly = undefined;
      server.seed("notes/a.md", "SERVER V2", 2);
      server.readOnly = "role";
      await engine.pollOnce();
      expect(readFileSync(join(root, "notes/a.md"), "utf8")).toBe("SERVER V2");
    });

    it("linking a folder that already matches the server says nothing and saves nothing", async () => {
      const server = new FakeServer();
      server.seed("a.md", "SAME");
      const root = tmp();
      writeFileSync(join(root, "a.md"), "SAME");
      const notices: SyncNotice[] = [];
      server.readOnly = "role";
      const engine = createEngine(root, cfg, {
        api: server.asApi(),
        onNotice: (ns) => notices.push(...ns),
      });
      await engine.bootstrap();
      expect(notices).toEqual([]);
      expect(readdirSync(join(root, ".treehouse/reverted"))).toEqual([]);
      expect(loadIndex(root, cfg.workspaceId)["a.md"]?.version).toBe(1);
    });

    it("a refused new file gives way once someone creates that path on the server", async () => {
      const { server, root, engine, notices } = await viewerFolder();
      writeFileSync(join(root, "plan.md"), "MY DRAFT");
      await engine.bootstrap();
      expect(notices).toMatchObject([{ path: "plan.md", outcome: "kept" }]);

      server.readOnly = undefined;
      server.seed("plan.md", "THEIR PLAN");
      server.readOnly = "role";
      await engine.bootstrap();

      expect(readFileSync(join(root, "plan.md"), "utf8")).toBe("THEIR PLAN");
      const reverted = notices.find((n) => n.outcome === "reverted");
      expect(readFileSync(join(root, reverted?.savedTo as string), "utf8")).toBe("MY DRAFT");
    });

    it("doesn't replace a file recreated while a refused delete was in flight", async () => {
      const { server, root, engine, notices } = await viewerFolder();
      rmSync(join(root, "notes/a.md"));
      const realGet = server.get.bind(server);
      server.get = (path: string) => {
        writeFileSync(join(root, "notes/a.md"), "RECREATED");
        return realGet(path);
      };

      await engine.bootstrap();

      expect(readFileSync(join(root, "notes/a.md"), "utf8")).toBe("RECREATED");
      expect(notices).toEqual([]);
    });

    it("downloads a deleted file again", async () => {
      const { server, root, engine, notices } = await viewerFolder();
      server.seed("notes/b.md", "B");
      server.readOnly = undefined;
      await engine.bootstrap();
      server.readOnly = "role";
      rmSync(join(root, "notes/b.md"));

      await engine.bootstrap();

      expect(readFileSync(join(root, "notes/b.md"), "utf8")).toBe("B");
      expect(notices).toEqual([{ path: "notes/b.md", outcome: "restored", reason: "role" }]);
      expect(server.files.has("notes/b.md")).toBe(true);
      await engine.bootstrap();
      expect(notices).toHaveLength(1);
    });

    it("leaves a new local file alone, and offers it once", async () => {
      const { server, root, engine, notices } = await viewerFolder();
      writeFileSync(join(root, "mine.md"), "NEW WORK");

      await engine.bootstrap();
      await engine.bootstrap();
      await engine.bootstrap();

      // Deleting someone's work over a permission would be the wrong way round.
      expect(readFileSync(join(root, "mine.md"), "utf8")).toBe("NEW WORK");
      expect(server.refusals).toBe(1);
      expect(notices).toEqual([{ path: "mine.md", outcome: "kept", reason: "role" }]);
      expectNothingLeaked(server, root);
    });

    it("offers a new file again once it changes", async () => {
      const { server, root, engine } = await viewerFolder();
      writeFileSync(join(root, "mine.md"), "NEW WORK");
      await engine.bootstrap();
      writeFileSync(join(root, "mine.md"), "MORE WORK");
      await engine.bootstrap();
      expect(server.refusals).toBe(2);
    });

    it("a daemon restart offers new files once more, so a promotion uploads them", async () => {
      const { server, root, engine } = await viewerFolder();
      writeFileSync(join(root, "mine.md"), "NEW WORK");
      await engine.bootstrap();

      server.readOnly = undefined; // promoted to member
      const restarted = createEngine(root, cfg, { api: server.asApi() });
      await restarted.bootstrap();

      expect(server.files.has("mine.md")).toBe(true);
    });

    it("doesn't overwrite an edit made while the rejection was in flight", async () => {
      const { server, root, engine, notices } = await viewerFolder();
      writeFileSync(join(root, "notes/a.md"), "IN FLIGHT");
      const realPut = server.put.bind(server);
      server.put = (...args: Parameters<typeof realPut>) => {
        writeFileSync(join(root, "notes/a.md"), "NEWER STILL");
        return realPut(...args);
      };

      await engine.bootstrap();

      expect(readFileSync(join(root, "notes/a.md"), "utf8")).toBe("NEWER STILL");
      expect(notices).toEqual([]);
    });
  });

  it("access_revoked removes the local copy and index, and never re-pushes (AE4)", async () => {
    const server = new FakeServer();
    server.seed("secret.md", "PRIVATE");
    const root = tmp();
    const engine = createEngine(root, cfg, { api: server.asApi() });
    await engine.bootstrap();
    expect(readFileSync(join(root, "secret.md"), "utf8")).toBe("PRIVATE");

    // The owner makes it private: it leaves our view and a marker hits the feed.
    server.revoke("secret.md");
    const r = await engine.pollOnce();
    expect(r.applied).toBe(1);

    // Local copy and baseline are gone; we never tried to re-upload it.
    expect(existsSync(join(root, "secret.md"))).toBe(false);
    expect(loadIndex(root, cfg.workspaceId)["secret.md"]).toBeUndefined();
    expect(server.puts).not.toContain("secret.md");
  });

  it("access_revoked wins over an unpushed local edit — the edit is dropped, not resurrected", async () => {
    const server = new FakeServer();
    server.seed("secret.md", "PRIVATE");
    const root = tmp();
    const engine = createEngine(root, cfg, { api: server.asApi() });
    await engine.bootstrap();

    // An unpushed local edit, then the owner privatizes the file before it syncs.
    writeFileSync(join(root, "secret.md"), "MY UNPUSHED EDIT");
    server.revoke("secret.md");

    await engine.pollOnce();

    // The local edit is discarded (access lost); nothing is pushed to the server.
    expect(existsSync(join(root, "secret.md"))).toBe(false);
    expect(server.puts).not.toContain("secret.md");
    expect(server.files.has("secret.md")).toBe(false);
  });

  it("privatizing a FOLDER removes its whole subtree from one access_revoked event", async () => {
    const server = new FakeServer();
    server.seed("priv/a.md", "A");
    server.seed("priv/b.md", "B");
    server.seed("priv/sub/c.md", "C");
    server.seed("top.md", "TOP");
    const root = tmp();
    const engine = createEngine(root, cfg, { api: server.asApi() });
    await engine.bootstrap();
    expect(existsSync(join(root, "priv/sub/c.md"))).toBe(true);

    // The owner privatizes the folder: descendants vanish, ONE marker at "priv".
    server.revokeFolder("priv");
    const r = await engine.pollOnce();
    expect(r.applied).toBe(1);

    // The whole subtree is gone from disk and index; the sibling is untouched.
    expect(existsSync(join(root, "priv"))).toBe(false);
    expect(existsSync(join(root, "top.md"))).toBe(true);
    const idx = loadIndex(root, cfg.workspaceId);
    expect(Object.keys(idx).some((k) => k.startsWith("priv/"))).toBe(false);
    expect(idx["top.md"]).toBeDefined();
    expect(server.puts).not.toContain("priv/a.md");
  });

  it("bulk privatization removes many files without re-pushing any (AE6)", async () => {
    const server = new FakeServer();
    for (let i = 0; i < 30; i++) server.seed(`priv/f${i}.md`, `v${i}`);
    const root = tmp();
    const engine = createEngine(root, cfg, { api: server.asApi() });
    await engine.bootstrap();
    for (let i = 0; i < 30; i++) {
      expect(existsSync(join(root, `priv/f${i}.md`))).toBe(true);
    }

    for (let i = 0; i < 30; i++) server.revoke(`priv/f${i}.md`);
    server.puts = [];
    const r = await engine.pollOnce();
    expect(r.applied).toBe(30);

    for (let i = 0; i < 30; i++) {
      expect(existsSync(join(root, `priv/f${i}.md`))).toBe(false);
    }
    expect(server.puts).toHaveLength(0); // no re-push, no mass-delete refusal
  });

  it("does not advance the cursor past a failed reconcile (retries next poll)", async () => {
    const server = new FakeServer();
    server.seed("a.md", "AAA");
    const root = tmp();
    const engine = createEngine(root, cfg, { api: server.asApi() });
    await engine.bootstrap();
    expect(loadCursor(root)).toBe(1);

    server.seed("b.md", "BBB"); // feed seq 2
    server.failGetOnce("b.md"); // its pull will throw this once

    // The window failed → cursor stays at 1, b.md not written.
    await engine.pollOnce();
    expect(loadCursor(root)).toBe(1);
    expect(existsSync(join(root, "b.md"))).toBe(false);

    // Next poll re-fetches the same window and succeeds.
    await engine.pollOnce();
    expect(readFileSync(join(root, "b.md"), "utf8")).toBe("BBB");
    expect(loadCursor(root)).toBe(2);
  });

  it("applies a batch larger than the concurrency limit in one poll", async () => {
    const server = new FakeServer();
    const root = tmp();
    const engine = createEngine(root, cfg, { api: server.asApi() });
    await engine.bootstrap();

    for (let i = 0; i < 20; i++) server.seed(`f${i}.md`, `v${i}`); // > CONCURRENCY (8)

    const r = await engine.pollOnce();
    expect(r.applied).toBe(20);
    for (let i = 0; i < 20; i++) {
      expect(readFileSync(join(root, `f${i}.md`), "utf8")).toBe(`v${i}`);
    }
    expect(loadCursor(root)).toBe(20);
  });

  it("watcher unlink flood after a folder move issues zero pushDeletes and flips to error (R12)", async () => {
    const server = new FakeServer();
    server.seed("a.md", "A");
    server.seed("b.md", "B");
    const root = tmp();

    // A controllable watcher so the test can fire the per-file `unlink` flood
    // chokidar emits when a synced folder is dragged away in Finder.
    let watcher: EventEmitter | undefined;
    const watchFactory = ((): FSWatcher => {
      const w = new (class extends EventEmitter {
        close() {
          return Promise.resolve();
        }
      })();
      watcher = w;
      setImmediate(() => w.emit("ready"));
      return w as unknown as FSWatcher;
    }) as never;

    const states: EngineState[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory,
      reconcileIntervalMs: 1_000_000,
      onState: (s) => states.push(s),
    });
    await engine.start(); // bootstrap pulls a.md + b.md to disk
    expect(existsSync(join(root, "a.md"))).toBe(true);

    // Finder move: the folder (marker + files) is gone from this path.
    rmSync(root, { recursive: true, force: true });
    watcher?.emit("unlink", join(root, "a.md"));
    watcher?.emit("unlink", join(root, "b.md"));
    await engine.stop(); // awaits the in-flight watcher drain

    // Not one delete reached the server — the team's files are intact.
    expect(server.files.has("a.md")).toBe(true);
    expect(server.files.has("b.md")).toBe(true);
    expect(server.puts).toHaveLength(0);
    // The folder flipped to an error state carrying a reason.
    const err = states.find((s) => s.state === "error");
    expect(err && err.state === "error" && err.reason).toMatch(/moved|deleted/);
  });

  it("never recreates the root or .treehouse while lost (no pull into a dead root)", async () => {
    const server = new FakeServer();
    const root = tmp();
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: idleWatchFactory,
      reconcileIntervalMs: 1_000_000,
    });
    await engine.start();

    rmSync(root, { recursive: true, force: true }); // folder trashed
    server.seed("c.md", "C"); // a remote create waits — must NOT be pulled into a dead path
    await engine.pollOnce();
    await engine.stop();

    expect(existsSync(root)).toBe(false); // the engine created nothing under the lost path
  });

  it("doesn't save the cursor into a folder that went away during the poll", async () => {
    const server = new FakeServer();
    const root = tmp();
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: idleWatchFactory,
      reconcileIntervalMs: 1_000_000,
    });
    await engine.bootstrap();
    server.seed("c.md", "C");
    // The folder is moved away while the feed request is in flight.
    const changes = server.changes.bind(server);
    server.changes = (since, limit) => {
      rmSync(root, { recursive: true, force: true });
      return changes(since, limit);
    };
    await engine.pollOnce();
    await engine.stop();

    expect(existsSync(root)).toBe(false);
  });

  it("re-attaches when the marker reappears and resumes without re-uploading unchanged files", async () => {
    const server = new FakeServer();
    const root = tmp();
    writeFileSync(join(root, "a.md"), "A");
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: idleWatchFactory,
      reconcileIntervalMs: 1_000_000,
    });
    await engine.start(); // bootstrap pushes a.md
    expect(server.files.has("a.md")).toBe(true);
    server.puts = [];

    // Move away: the marker is gone (the files follow it in a real move).
    rmSync(join(root, ".treehouse", "config.json"), { force: true });
    await engine.pollOnce(); // detects lost — does nothing
    expect(server.puts).toHaveLength(0);

    // An empty directory reappears at the path but WITHOUT the marker — this must
    // NOT count as a re-attach.
    await engine.pollOnce();
    expect(server.puts).toHaveLength(0);

    // Marker restored (folder moved back): the on-disk index came with it, so the
    // unchanged a.md reconciles to a no-op — no re-upload.
    writeFileSync(join(root, ".treehouse", "config.json"), JSON.stringify(cfg));
    await engine.pollOnce(); // recovery reconcile
    await engine.stop();
    expect(server.puts).toHaveLength(0);
  });

  it("reports `unreadable` (permission denied) distinctly from a missing root", async () => {
    const server = new FakeServer();
    const root = tmp();
    const states: EngineState[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: idleWatchFactory,
      reconcileIntervalMs: 1_000_000,
      onState: (s) => states.push(s),
    });
    await engine.start();

    const treehouse = join(root, ".treehouse");
    try {
      chmodSync(treehouse, 0o000); // deny access to the marker → EACCES on stat
      await engine.pollOnce();
    } finally {
      chmodSync(treehouse, 0o755);
    }
    await engine.stop();

    const err = states.find((s) => s.state === "error");
    expect(err && err.state === "error" && err.reason).toMatch(/unreadable|permission/);
  });

  it("on restart (cursor present) reconciles immediately, uploading pre-existing local files", async () => {
    const server = new FakeServer();
    const root = tmp();
    // A file already on disk before the daemon starts, plus a saved cursor so
    // start() skips bootstrap (the restart path) and the idle watcher never
    // fires for it. Without the immediate reconcile this would wait for the
    // (here, effectively disabled) periodic timer.
    writeFileSync(join(root, "pre-existing.md"), "LOCAL");
    saveCursor(root, 0);

    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: idleWatchFactory,
      reconcileIntervalMs: 1_000_000, // the upload must come from the on-start reconcile
    });

    await engine.start();
    // The reconcile is fire-and-forget; wait generously so the assertion isn't
    // flaky under parallel test load (the in-memory reconcile itself is fast).
    for (let i = 0; i < 500 && !server.files.has("pre-existing.md"); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await engine.stop();

    expect(server.files.has("pre-existing.md")).toBe(true);
  });
});
describe("oversized-file reporting in watch mode (U2)", () => {
  // A tiny cap so a small test file counts as "oversized".
  const prev = process.env.TREEHOUSE_MAX_FILE_BYTES;
  const withSmallCap = (fn: () => Promise<void>) => async () => {
    process.env.TREEHOUSE_MAX_FILE_BYTES = "8";
    try {
      await fn();
    } finally {
      if (prev === undefined) delete process.env.TREEHOUSE_MAX_FILE_BYTES;
      else process.env.TREEHOUSE_MAX_FILE_BYTES = prev;
    }
  };

  it(
    "reports a file skipped by a full pass, once per process, not silently",
    withSmallCap(async () => {
      const server = new FakeServer();
      const root = tmp();
      writeFileSync(join(root, "big.md"), "0123456789"); // 10 bytes > 8
      const logs: string[] = [];
      const engine = createEngine(root, cfg, { api: server.asApi(), log: (m) => logs.push(m) });

      await engine.bootstrap();

      expect(server.files.has("big.md")).toBe(false); // never pushed
      expect(logs.filter((l) => l.includes("big.md"))).toHaveLength(1);
      expect(logs.find((l) => l.includes("big.md"))).toContain("skipped");

      // A later full pass (periodic reconcile / access regain) shares the
      // engine's warned-set, so the same file isn't re-reported every 5 minutes.
      logs.length = 0;
      await engine.bootstrap();
      expect(logs.filter((l) => l.includes("big.md"))).toEqual([]);
    }),
  );
});

describe("engine live status reporting (U2)", () => {
  it("reports auth-lost (terminal) on a 401/403, not endless syncing", async () => {
    const server = new FakeServer();
    server.seed("a.md", "A");
    const root = tmp();
    const states: EngineState[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      onState: (s) => states.push(s),
    });
    await engine.bootstrap();

    server.failChangesWith = new AuthError("changes failed", 403);
    await expect(engine.pollOnce()).rejects.toBeInstanceOf(AuthError);

    const auth = states.find((s) => s.state === "auth-lost");
    expect(auth).toBeDefined();
    expect(auth && auth.state === "auth-lost" && auth.reason).toMatch(/sign-in|revoked|expired/);
  });

  it("reports auth-lost when the key is revoked mid-TRANSFER, not just on the feed", async () => {
    const server = new FakeServer();
    const root = tmp();
    const states: EngineState[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      onState: (s) => states.push(s),
    });
    await engine.bootstrap();
    await engine.pollOnce(); // synced

    // The key is revoked after `changes()` has already returned this window, so
    // the 403 lands on the pull itself. Reported as a per-path failure only, the
    // drain would close with `synced` and the daemon would look healthy while
    // every transfer 403s.
    server.seed("c.md", "C");
    server.failTransfersWith = new AuthError("get c.md failed", 403);
    await expect(engine.pollOnce()).rejects.toBeInstanceOf(AuthError);

    expect(states.at(-1)).toEqual({
      state: "auth-lost",
      reason: "sign-in required — the workspace key was revoked or expired",
    });
    // Crucially it did NOT settle back to `synced` after the failed drain.
    expect(states.at(-1)?.state).not.toBe("synced");
  });

  it("shows a transient error on a network drop and returns to synced on recovery (AE4)", async () => {
    const server = new FakeServer();
    server.seed("a.md", "A");
    const root = tmp();
    const states: EngineState[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      onState: (s) => states.push(s),
    });
    await engine.bootstrap();
    await engine.pollOnce(); // caught up → synced
    expect(states.at(-1)).toEqual({ state: "synced" });

    // Network drops: the poll fails, folder leaves `synced` for a transient error.
    server.failChangesWith = new Error("network down");
    await expect(engine.pollOnce()).rejects.toThrow(/network/);
    expect(states.some((s) => s.state === "error")).toBe(true);
    // The error is NOT auth-lost — a transient failure must not read as terminal.
    expect(states.some((s) => s.state === "auth-lost")).toBe(false);

    // Connectivity returns with no user action → back to synced.
    server.failChangesWith = undefined;
    await engine.pollOnce();
    expect(states.at(-1)).toEqual({ state: "synced" });
  });

  it("reports transferring during an active pull, then settles to synced", async () => {
    const server = new FakeServer();
    const root = tmp();
    const states: EngineState[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      onState: (s) => states.push(s),
    });
    await engine.bootstrap();
    await engine.pollOnce(); // synced (nothing to do)

    server.seed("c.md", "C"); // a remote create the next poll must transfer
    await engine.pollOnce();

    const seq = states.map((s) => s.state);
    expect(seq).toContain("transferring");
    expect(seq.at(-1)).toBe("synced");
    expect(readFileSync(join(root, "c.md"), "utf8")).toBe("C");
  });
});
// The supervisor claims a root before `engine.start()` resolves (see startDir in
// daemon.ts), because start() is a long bootstrap and a `reload` landing inside
// it used to bring up a second engine on the same folder. This is the engine's
// half of that contract: a stop() arriving mid-bootstrap must leave nothing
// running, or the "replaced" engine keeps watching the folder alongside its
// replacement — two writers answering one filesystem event.
describe("stop() during a slow start()", () => {
  it("brings nothing up after the bootstrap it interrupted", async () => {
    const root = tmp();
    const server = new FakeServer();
    writeFileSync(join(root, "a.md"), "local");

    let releaseBootstrap: () => void = () => {};
    const blocked = new Promise<void>((r) => {
      releaseBootstrap = r;
    });
    const slow = Object.create(server) as FakeServer & { list: () => Promise<unknown> };
    slow.list = async () => {
      await blocked;
      return server.list();
    };

    const watchers: IdleWatcher[] = [];
    const engine = createEngine(root, cfg, {
      api: slow as unknown as ApiClient,
      pollIntervalMs: 5,
      watchFactory: () => {
        const w = new IdleWatcher();
        watchers.push(w);
        setImmediate(() => w.emit("ready"));
        return w as unknown as FSWatcher;
      },
    });

    const starting = engine.start();
    // The supervisor tearing this folder down mid-bootstrap. stop() waits for
    // the bootstrap's in-flight request, so release it while stop() waits.
    const stopping = engine.stop();
    releaseBootstrap();
    await stopping;
    await starting;

    // No watcher was ever wired up, so no filesystem event can reach this
    // engine — it is not a second writer on the folder.
    expect(watchers).toHaveLength(0);
    // And no poll loop is running: give it several intervals and the feed is
    // still untouched by this engine.
    const before = server.pollCount;
    await new Promise((r) => setTimeout(r, 40));
    expect(server.pollCount).toBe(before);
  });
});
// A synced folder renamed in Finder and renamed back. The filesystem watcher is
// bound to the directory it started on and goes quiet once it moves, so unless
// the engine replaces it, new local files wait for the 5-minute reconcile while
// the folder reads as up to date. These use real chokidar and real renames.
async function until(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return cond();
}

describe("a folder moved away and back", () => {
  const realEngine = (root: string, server: FakeServer) =>
    createEngine(root, cfg, {
      api: server.asApi(),
      // Only the explicit pollOnce() calls below poll; uploads must come from the watcher.
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
    });
  const synced = () => {
    const base = mkdtempSync(join(tmpdir(), "th-move-"));
    const root = join(base, "Synced");
    mkdirSync(join(root, ".treehouse"), { recursive: true });
    writeFileSync(join(root, ".treehouse", "config.json"), JSON.stringify(cfg));
    return { base, root };
  };

  it("uploads new local files promptly after each return", { timeout: 30_000 }, async () => {
    const server = new FakeServer();
    server.seed("a.md", "A");
    const { base, root } = synced();
    const engine = realEngine(root, server);
    await engine.start();
    try {
      for (const round of [1, 2]) {
        renameSync(root, join(base, "Moved"));
        await new Promise((r) => setTimeout(r, 300)); // let the unlink burst arrive
        await engine.pollOnce(); // sees the folder gone
        renameSync(join(base, "Moved"), root);
        await engine.pollOnce(); // sees it back

        writeFileSync(join(root, `after-${round}.md`), "new");
        expect(await until(() => server.files.has(`after-${round}.md`), 8_000)).toBe(true);
      }
      // Nothing was deleted on the way, and the unchanged file was never re-sent.
      expect(server.files.has("a.md")).toBe(true);
      expect(server.puts.filter((p) => p === "a.md")).toEqual([]);
    } finally {
      await engine.stop();
    }
  });

  // Renamed away and back within one poll interval: the engine never sees the
  // folder missing, but the watcher has gone quiet all the same.
  it("recovers from a rename too quick for the poll to notice", { timeout: 30_000 }, async () => {
    const server = new FakeServer();
    server.seed("a.md", "A");
    const { base, root } = synced();
    const engine = realEngine(root, server);
    await engine.start();
    try {
      renameSync(root, join(base, "Moved"));
      await new Promise((r) => setTimeout(r, 30));
      renameSync(join(base, "Moved"), root);
      await new Promise((r) => setTimeout(r, 500)); // the watcher's late unlinks
      await engine.pollOnce();

      writeFileSync(join(root, "quick.md"), "new");
      expect(await until(() => server.files.has("quick.md"), 8_000)).toBe(true);
      expect(server.files.has("a.md")).toBe(true); // the late unlinks deleted nothing
    } finally {
      await engine.stop();
    }
  });

  it("watches a different folder put in its place", { timeout: 30_000 }, async () => {
    const server = new FakeServer();
    server.seed("a.md", "A");
    const { base, root } = synced();
    const engine = realEngine(root, server);
    await engine.start();
    try {
      renameSync(root, join(base, "Old"));
      mkdirSync(join(root, ".treehouse"), { recursive: true });
      writeFileSync(join(root, ".treehouse", "config.json"), JSON.stringify(cfg));
      writeFileSync(join(root, "theirs.md"), "T");
      await new Promise((r) => setTimeout(r, 300));
      await engine.pollOnce();

      writeFileSync(join(root, "later.md"), "L");
      expect(await until(() => server.files.has("later.md"), 8_000)).toBe(true);
      expect(server.files.has("theirs.md")).toBe(true);
      // The replacement had no a.md: it is fetched, never deleted from the workspace.
      expect(server.files.has("a.md")).toBe(true);
      expect(readFileSync(join(root, "a.md"), "utf8")).toBe("A");
    } finally {
      await engine.stop();
    }
  });
});

// The same recovery with a scripted watcher, to pin the order and the races.
describe("replacing the watcher after the folder returns", () => {
  class Scripted extends EventEmitter {
    closed = false;
    close() {
      this.closed = true;
      return Promise.resolve();
    }
  }
  const lose = (root: string) => rmSync(join(root, ".treehouse", "config.json"));
  const restore = (root: string) =>
    writeFileSync(join(root, ".treehouse", "config.json"), JSON.stringify(cfg));

  it("leaves no gap between the catch-up and the new watcher", async () => {
    const server = new FakeServer();
    const root = tmp();
    const watchers: Scripted[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
      watchFactory: () => {
        const w = new Scripted();
        watchers.push(w);
        // A file saved while the new watcher is still starting: it reports
        // nothing for files that exist when it becomes ready.
        if (watchers.length === 2) writeFileSync(join(root, "gap.md"), "G");
        setImmediate(() => w.emit("ready"));
        return w as unknown as FSWatcher;
      },
    });
    await engine.start();
    lose(root);
    await engine.pollOnce();
    restore(root);
    await engine.pollOnce();
    await engine.stop();

    expect(watchers).toHaveLength(2);
    expect(watchers[0]?.closed).toBe(true);
    expect(server.files.has("gap.md")).toBe(true);
  });

  it("retries a failed catch-up without starting yet another watcher", async () => {
    const server = new FakeServer();
    const root = tmp();
    const watchers: Scripted[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
      watchFactory: () => {
        const w = new Scripted();
        watchers.push(w);
        setImmediate(() => w.emit("ready"));
        return w as unknown as FSWatcher;
      },
    });
    await engine.start();
    lose(root);
    await engine.pollOnce();
    writeFileSync(join(root, "while-away.md"), "W");
    restore(root);
    server.failChangesWith = new Error("network down");
    await expect(engine.pollOnce()).rejects.toThrow(/network/);
    server.failChangesWith = undefined;
    await engine.pollOnce();
    await engine.stop();

    expect(watchers).toHaveLength(2);
    expect(server.files.has("while-away.md")).toBe(true);
  });

  it("stops cleanly while the new watcher is still starting", async () => {
    const server = new FakeServer();
    const root = tmp();
    const watchers: Scripted[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
      watchFactory: () => {
        const w = new Scripted();
        watchers.push(w);
        // The replacement never becomes ready by itself.
        if (watchers.length === 1) setImmediate(() => w.emit("ready"));
        return w as unknown as FSWatcher;
      },
    });
    await engine.start();
    lose(root);
    await engine.pollOnce();
    restore(root);
    const polling = engine.pollOnce();
    await until(() => watchers.length === 2, 2_000);
    await engine.stop(); // must not wait for a ready that never comes
    await polling;

    expect(watchers).toHaveLength(2);
    expect(watchers.every((w) => w.closed)).toBe(true);
  });

  it("a reconcile that sees the folder return replaces the watcher too", async () => {
    const server = new FakeServer();
    const root = tmp();
    saveCursor(root, 0); // restart path: start() runs a reconcile, not a bootstrap
    const watchers: Scripted[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 50,
      watchFactory: () => {
        const w = new Scripted();
        watchers.push(w);
        setImmediate(() => w.emit("ready"));
        return w as unknown as FSWatcher;
      },
    });
    await engine.start();
    lose(root);
    await engine.pollOnce();
    restore(root);
    // No poll from here on: only the periodic reconcile can notice the return.
    const replaced = await until(() => watchers.length === 2, 2_000);
    await engine.stop();
    expect(replaced).toBe(true);
  });
});
// A folder that keeps failing used to be retried every poll interval (2 s) for
// ever, logging every attempt: with a revoked key the daemon called the API with
// it every 2 s, and 40 files whose download kept failing grew daemon.log to a
// gigabyte in two and a half days.
describe("retrying failures", () => {
  it("doubles the wait from the poll interval up to a cap per cause", () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => retryDelay(n, 2000, "network"))).toEqual([
      2000, 4000, 8000, 16_000, 30_000, 30_000,
    ]);
    expect(retryDelay(3, 2000, "paths")).toBe(8000);
    expect(retryDelay(4, 2000, "paths")).toBe(10_000);
    expect(retryDelay(8, 2000, "auth")).toBe(256_000);
    expect(retryDelay(9, 2000, "auth")).toBe(300_000);
    expect(retryDelay(100, 2000, "auth")).toBe(300_000);
  });

  // #11: one streak for every cause, so eight network failures then a 401
  // waited five minutes straight away.
  it("starts over when the cause of the failures changes", () => {
    const b = createBackoff(2000);
    for (let i = 0; i < 8; i++) b.after("network");
    expect(b.after("auth")).toBe(2000);
    expect(b.after("auth")).toBe(4000);
    expect(b.after("network")).toBe(2000);
    b.reset();
    expect(b.after("network")).toBe(2000);
  });

  it("backs off a failing feed, logs it once, and recovers when woken", async () => {
    const server = new FakeServer();
    const root = tmp();
    const logs: string[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: idleWatchFactory,
      pollIntervalMs: 5,
      reconcileIntervalMs: 1_000_000,
      log: (m) => logs.push(m),
    });
    await engine.bootstrap();
    server.failChangesWith = new AuthError("changes failed: 401", 401);
    await engine.start();
    const before = server.pollCount;
    await new Promise((r) => setTimeout(r, 500));
    const polls = server.pollCount - before;

    // At a steady 5 ms this would be ~100 polls; doubling makes it a handful.
    expect(polls).toBeLessThan(12);
    expect(logs.filter((l) => l.startsWith("poll error"))).toHaveLength(1);

    // Signed in again (or any reload): the wait ends at once.
    server.failChangesWith = undefined;
    engine.wake();
    expect(await until(() => logs.includes("poll working again"), 1_000)).toBe(true);
    await engine.stop();
  });

  it("files that keep failing back off without holding up the rest", async () => {
    const server = new FakeServer();
    const root = tmp();
    const logs: string[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: idleWatchFactory,
      pollIntervalMs: 5,
      reconcileIntervalMs: 1_000_000,
      log: (m) => logs.push(m),
    });
    await engine.start();
    // A remote file the poll can't download: its window is refetched until it applies.
    server.failGetAlways.add("bad.md");
    server.seed("bad.md", "B");
    await new Promise((r) => setTimeout(r, 500));

    expect(server.getAttempts.get("bad.md") ?? 0).toBeLessThan(12);
    expect(logs.filter((l) => l.includes("bad.md"))).toHaveLength(1);

    // Other remote changes still arrive while it fails.
    server.seed("good.md", "G");
    expect(await until(() => existsSync(join(root, "good.md")), 2_000)).toBe(true);

    // And when it stops failing, that is said once.
    server.failGetAlways.clear();
    engine.wake();
    expect(await until(() => existsSync(join(root, "bad.md")), 2_000)).toBe(true);
    await engine.stop();
    expect(logs.filter((l) => l.includes("bad.md"))).toEqual([
      "⚠ bad.md — get bad.md failed: 500 (will retry)",
      "bad.md — synced again",
    ]);
  });
});
// Review findings on PR #29: each reproduced on the code before its fix.
describe("is this still my folder", () => {
  class Scripted extends EventEmitter {
    closed = false;
    close() {
      this.closed = true;
      return Promise.resolve();
    }
  }
  const scripted = () => {
    const watchers: Scripted[] = [];
    const factory = (): FSWatcher => {
      const w = new Scripted();
      watchers.push(w);
      setImmediate(() => w.emit("ready"));
      return w as unknown as FSWatcher;
    };
    return { watchers, factory };
  };
  const gate = () => {
    let open: () => void = () => {};
    const opened = new Promise<void>((r) => {
      open = r;
    });
    return { opened, open };
  };

  // #1: the drain checked the folder once, before its first batch. Renamed
  // while that batch uploaded, the next batch saw its files as deleted.
  it("stops a drain when the folder moves mid-way, deleting nothing", async () => {
    const server = new FakeServer();
    const { base, root } = (() => {
      const b = mkdtempSync(join(tmpdir(), "th-drain-"));
      const r = join(b, "Synced");
      mkdirSync(join(r, ".treehouse"), { recursive: true });
      writeFileSync(join(r, ".treehouse", "config.json"), JSON.stringify(cfg));
      return { base: b, root: r };
    })();
    const names = Array.from({ length: 12 }, (_, i) => `f${i}.md`);
    for (const n of names) server.seed(n, "v1");
    const { watchers, factory } = scripted();
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: factory as never,
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
    });
    await engine.start();
    const g = gate();
    const put = server.put.bind(server);
    let inFlight = 0;
    server.put = (async (...args: Parameters<FakeServer["put"]>) => {
      inFlight += 1;
      await g.opened;
      return put(...args);
    }) as never;
    for (const n of names) writeFileSync(join(root, n), "edited");
    for (const n of names) watchers[0]?.emit("change", join(root, n));
    await until(() => inFlight === 8, 2_000);
    renameSync(root, join(base, "Moved"));
    g.open();
    await engine.stop();

    expect(names.filter((n) => !server.files.has(n))).toEqual([]);
    expect(existsSync(root)).toBe(false);
  });

  it("stops a full pass when the folder moves mid-way, writing nothing at the old path", async () => {
    const server = new FakeServer();
    for (const n of ["a.md", "b.md", "c.md"]) server.seed(n, n);
    const b = mkdtempSync(join(tmpdir(), "th-pass-"));
    const root = join(b, "Synced");
    mkdirSync(join(root, ".treehouse"), { recursive: true });
    writeFileSync(join(root, ".treehouse", "config.json"), JSON.stringify(cfg));
    const g = gate();
    const get = server.get.bind(server);
    let gets = 0;
    server.get = async (p: string) => {
      gets += 1;
      await g.opened;
      return get(p);
    };
    const pass = runSync(root, cfg, server.asApi());
    await until(() => gets === 1, 2_000);
    renameSync(root, join(b, "Moved"));
    g.open();
    await pass.catch(() => {});

    expect(existsSync(root)).toBe(false);
    expect(server.files.size).toBe(3);
  });

  // #2: a folder linked to ANOTHER workspace put in this one's place.
  it("touches nothing when a folder from another workspace is put in its place", async () => {
    const server = new FakeServer();
    server.seed("a.md", "A");
    const b = mkdtempSync(join(tmpdir(), "th-foreign-"));
    const root = join(b, "Synced");
    mkdirSync(join(root, ".treehouse"), { recursive: true });
    writeFileSync(join(root, ".treehouse", "config.json"), JSON.stringify(cfg));
    const states: EngineState[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: idleWatchFactory,
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
      onState: (s) => states.push(s),
    });
    await engine.start();
    renameSync(root, join(b, "Mine"));
    mkdirSync(join(root, ".treehouse"), { recursive: true });
    writeFileSync(
      join(root, ".treehouse", "config.json"),
      JSON.stringify({ ...cfg, workspaceId: "other", apiKey: "k2" }),
    );
    writeFileSync(join(root, "theirs.md"), "T");
    await engine.pollOnce();
    await engine.pollOnce();

    expect(server.files.has("theirs.md")).toBe(false);
    expect(existsSync(join(root, "a.md"))).toBe(false);
    const last = states.at(-1);
    expect(last?.state).toBe("error");
    expect(last && last.state === "error" && last.reason).toMatch(/different workspace/);

    // The right folder back: sync resumes.
    renameSync(root, join(b, "Theirs"));
    renameSync(join(b, "Mine"), root);
    writeFileSync(join(root, "mine.md"), "M");
    await engine.pollOnce();
    await engine.stop();
    expect(server.files.has("mine.md")).toBe(true);
    expect(server.files.has("theirs.md")).toBe(false);
  });

  // A changed key alone is the same folder (re-authentication).
  it("keeps syncing when only the key in the folder's config changes", async () => {
    const server = new FakeServer();
    const root = tmp();
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: idleWatchFactory,
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
    });
    await engine.start();
    writeFileSync(
      join(root, ".treehouse", "config.json"),
      JSON.stringify({ ...cfg, apiKey: "new" }),
    );
    server.seed("b.md", "B");
    await engine.pollOnce();
    await engine.stop();
    expect(readFileSync(join(root, "b.md"), "utf8")).toBe("B");
  });

  // #3: local events from the new watcher were applied against the OLD index
  // before the catch-up for the replacement folder had succeeded.
  it("applies no local event to a replacement folder before its catch-up succeeds", async () => {
    const server = new FakeServer();
    server.seed("a.md", "A");
    const b = mkdtempSync(join(tmpdir(), "th-replace-"));
    const root = join(b, "Synced");
    mkdirSync(join(root, ".treehouse"), { recursive: true });
    writeFileSync(join(root, ".treehouse", "config.json"), JSON.stringify(cfg));
    const { watchers, factory } = scripted();
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: factory as never,
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
    });
    await engine.start();
    renameSync(root, join(b, "Old"));
    mkdirSync(join(root, ".treehouse"), { recursive: true });
    writeFileSync(join(root, ".treehouse", "config.json"), JSON.stringify(cfg));
    watchers[0]?.emit("unlinkDir", root);
    server.failChangesWith = new Error("network down");
    await expect(engine.pollOnce()).rejects.toThrow(/network/);
    server.failChangesWith = undefined;
    const w = watchers.at(-1);
    writeFileSync(join(root, "a.md"), "mine");
    w?.emit("add", join(root, "a.md"));
    rmSync(join(root, "a.md"));
    w?.emit("unlink", join(root, "a.md"));
    await new Promise((r) => setTimeout(r, 50));
    await engine.stop();
    expect(server.files.has("a.md")).toBe(true);
  });

  // #4: a download replaced an edit made while it was in flight.
  it("keeps an edit made while a newer version downloads", async () => {
    const server = new FakeServer();
    server.seed("a.md", "v1");
    const root = tmp();
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: idleWatchFactory,
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
    });
    await engine.start();
    server.files.set("a.md", { bytes: text("v2"), version: 2 });
    server.feed.push({ path: "a.md", op: "write", version: 2, seq: ++server.seq });
    const g = gate();
    const get = server.get.bind(server);
    let gets = 0;
    server.get = async (p: string) => {
      gets += 1;
      if (gets === 1) await g.opened;
      return get(p);
    };
    const polling = engine.pollOnce();
    await until(() => gets === 1, 2_000);
    writeFileSync(join(root, "a.md"), "EDIT made during the download, longer");
    g.open();
    await polling;
    await engine.stop();
    const kept = readdirSync(root).filter(
      (f) => f.endsWith(".md") && readFileSync(join(root, f), "utf8").startsWith("EDIT"),
    );
    expect(kept.length).toBeGreaterThan(0);
  });

  // #5: stop() returned while the first sync was still downloading and saving.
  it("stop() during the first sync waits for it, and it ends soon", async () => {
    const server = new FakeServer();
    for (const n of ["a.md", "b.md", "c.md", "d.md"]) server.seed(n, n);
    const root = tmp();
    const g = gate();
    const get = server.get.bind(server);
    let gets = 0;
    server.get = async (p: string) => {
      gets += 1;
      await g.opened;
      return get(p);
    };
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: idleWatchFactory,
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
    });
    const starting = engine.start();
    await until(() => gets === 1, 2_000);
    let stopped = false;
    const stopping = engine.stop().then(() => {
      stopped = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    const beforeRelease = stopped;
    g.open();
    await stopping;
    await starting;
    const after = readdirSync(root).sort();
    await new Promise((r) => setTimeout(r, 50));

    expect(beforeRelease).toBe(false); // still waiting on the in-flight download
    expect(readdirSync(root).sort()).toEqual(after); // nothing written after stop()
    expect(gets).toBeLessThanOrEqual(2); // and the rest of the sync was abandoned
  });

  // #6: a second removal while the replacement watcher started was forgotten.
  it("a removal reported while the new watcher starts still leads to another", async () => {
    const server = new FakeServer();
    const root = tmp();
    const watchers: Scripted[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
      watchFactory: () => {
        const w = new Scripted();
        watchers.push(w);
        setImmediate(() => {
          // The second watcher reports its root removed before it is ready.
          if (watchers.length === 2) w.emit("unlinkDir", root);
          w.emit("ready");
        });
        return w as unknown as FSWatcher;
      },
    });
    await engine.start();
    watchers[0]?.emit("unlinkDir", root);
    await engine.pollOnce(); // replaces the watcher; the replacement goes stale
    await engine.pollOnce(); // so this replaces it again
    await engine.stop();
    expect(watchers).toHaveLength(3);
  });

  // #7: an empty page that only moves the cursor skipped the folder check.
  it("doesn't save the cursor into a vacated folder after an empty page", async () => {
    const server = new FakeServer();
    const root = tmp();
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: idleWatchFactory,
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
    });
    await engine.bootstrap();
    server.seed("hidden.md", "H");
    server.hide("hidden.md"); // the page comes back empty, nextSeq moved on
    const changes = server.changes.bind(server);
    server.changes = (since, limit) => {
      rmSync(root, { recursive: true, force: true });
      return changes(since, limit);
    };
    await engine.pollOnce();
    await engine.stop();
    expect(existsSync(root)).toBe(false);
  });

  // #12: on a first sync, a file saved after the first scan but before the
  // watcher was ready waited for the 5-minute pass.
  it("uploads a file saved between the first sync and the watcher starting", async () => {
    const server = new FakeServer();
    const root = tmp();
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
      watchFactory: () => {
        const w = new Scripted();
        writeFileSync(join(root, "late.md"), "L");
        setImmediate(() => w.emit("ready"));
        return w as unknown as FSWatcher;
      },
    });
    await engine.start();
    const uploaded = await until(() => server.files.has("late.md"), 2_000);
    await engine.stop();
    expect(uploaded).toBe(true);
  });

  it("catches up after a move undone before the drain it interrupted ended", async () => {
    const root = tmp();
    const away = `${root}-away`;
    let move = true;
    class Moving extends FakeServer {
      override async get(path: string) {
        // The folder goes while a.md downloads, and is back before b.md is done.
        if (move && path === "a.md") {
          await new Promise((r) => setTimeout(r, 5)); // b.md has started too
          renameSync(root, away);
        }
        if (move && path === "b.md") {
          await new Promise((r) => setTimeout(r, 40));
          renameSync(away, root);
          move = false;
        }
        return super.get(path);
      }
    }
    const server = new Moving();
    const engine = createEngine(root, cfg, { api: server.asApi() });
    await engine.bootstrap();
    server.seed("a.md", "A");
    server.seed("b.md", "B");
    await engine.pollOnce();
    expect(existsSync(join(root, "a.md"))).toBe(false); // the move interrupted it
    await engine.pollOnce();
    expect(existsSync(join(root, "a.md"))).toBe(true);
    expect(existsSync(join(root, "b.md"))).toBe(true);
    await engine.stop();
  });

  it("a file that never downloads doesn't hold back later changes past its page", async () => {
    const server = new FakeServer();
    const root = tmp();
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: idleWatchFactory,
      pollIntervalMs: 5,
      reconcileIntervalMs: 100,
    });
    await engine.start();
    server.failGetAlways.add("bad.md");
    server.seed("bad.md", "B");
    for (let v = 1; v <= 600; v++) server.seed("busy.md", `v${v}`, v); // more than one page
    // The next full pass fetches what it can and moves on from that page.
    expect(await until(() => (loadCursor(root) ?? 0) >= 601, 2_000)).toBe(true);
    await engine.stop();
  });
});
// Second review of PR #29: each reproduced on the head before its fix.
describe("second review: drains", () => {
  class Scripted extends EventEmitter {
    close() {
      return Promise.resolve();
    }
  }
  const setup = async (seed: Record<string, string>) => {
    const server = new FakeServer();
    for (const [n, c] of Object.entries(seed)) server.seed(n, c);
    const base = mkdtempSync(join(tmpdir(), "th-r2-"));
    const root = join(base, "Synced");
    mkdirSync(join(root, ".treehouse"), { recursive: true });
    writeFileSync(join(root, ".treehouse", "config.json"), JSON.stringify(cfg));
    const watchers: Scripted[] = [];
    const states: EngineState[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: (() => {
        const w = new Scripted();
        watchers.push(w);
        setImmediate(() => w.emit("ready"));
        return w as unknown as FSWatcher;
      }) as never,
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
      onState: (s) => states.push(s),
    });
    await engine.start();
    await engine.pollOnce();
    return { server, base, root, watchers, states, engine };
  };
  // Holds every download until `open()`, calling `during` once the first one starts.
  const holdGets = (server: FakeServer, during: () => void) => {
    let open: () => void = () => {};
    const opened = new Promise<void>((r) => {
      open = r;
    });
    const get = server.get.bind(server);
    let started = false;
    server.get = async (p: string) => {
      if (!started) {
        started = true;
        during();
      }
      await opened;
      return get(p);
    };
    return () => open();
  };

  it("stops a drain when the folder's config is replaced by another workspace's", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `f${i}.md`);
    const { server, root, watchers, engine } = await setup(
      Object.fromEntries(names.map((n) => [n, "v1"])),
    );
    let open: () => void = () => {};
    const opened = new Promise<void>((r) => {
      open = r;
    });
    const put = server.put.bind(server);
    let inFlight = 0;
    server.put = (async (...args: Parameters<FakeServer["put"]>) => {
      inFlight += 1;
      await opened;
      return put(...args);
    }) as never;
    for (const n of names) writeFileSync(join(root, n), "edited");
    for (const n of names) watchers[0]?.emit("change", join(root, n));
    await until(() => inFlight === 8, 2_000);
    writeFileSync(
      join(root, ".treehouse", "config.json"),
      JSON.stringify({ ...cfg, workspaceId: "someone-else" }),
    );
    open();
    // Let the drain run to its end before stopping, which would end it too.
    await until(() => inFlight > 8, 500);
    await engine.stop();

    expect(server.puts.length).toBe(8);
  });

  it("doesn't report synced after a drain the folder's move cut short", async () => {
    const { server, base, root, states, engine } = await setup({ "f.md": "v1" });
    server.seed("f.md", "v2", 2);
    const release = holdGets(server, () =>
      setImmediate(() => {
        renameSync(root, join(base, "Moved"));
        release();
      }),
    );
    await engine.pollOnce().catch(() => {});
    await engine.stop();

    expect(states.at(-1)?.state).toBe("error");
  });

  it("counts a file removed while it downloads as not applied", async () => {
    const { server, root, engine } = await setup({ "f.md": "v1" });
    const before = loadCursor(root);
    server.seed("f.md", "v2", 2);
    const release = holdGets(server, () => {
      rmSync(join(root, "f.md"));
      release();
    });
    const r = await engine.pollOnce();
    await engine.stop();

    expect(r.failed).toBe(1);
    expect(loadCursor(root)).toBe(before);
  });
});

// Changes made while the server couldn't be reached went up only at the next
// periodic pass: the drain's hints failed and were dropped, and it said synced.
describe("changes made while the server can't be reached", () => {
  class Scripted extends EventEmitter {
    close() {
      return Promise.resolve();
    }
  }
  const engineOn = (server: FakeServer, root: string, states: EngineState[] = []) => {
    const watchers: Scripted[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: (() => {
        const w = new Scripted();
        watchers.push(w);
        setImmediate(() => w.emit("ready"));
        return w as unknown as FSWatcher;
      }) as never,
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
      onState: (s) => states.push(s),
    });
    return { engine, watchers };
  };
  const setup = async (seed: Record<string, string>) => {
    const server = new FakeServer();
    for (const [n, c] of Object.entries(seed)) server.seed(n, c);
    const root = tmp();
    const states: EngineState[] = [];
    const { engine, watchers } = engineOn(server, root, states);
    await engine.start();
    await engine.pollOnce();
    const local = (event: string, name: string) => watchers[0]?.emit(event, join(root, name));
    return { server, root, states, engine, local };
  };
  // What fetch throws when nothing answers.
  const noAnswer = () =>
    Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3000"), {
        code: "ECONNREFUSED",
      }),
    });
  const onServer = (server: FakeServer, path: string) =>
    server.files.has(path) ? Buffer.from(server.files.get(path)!.bytes).toString() : undefined;
  const settle = () => new Promise((r) => setTimeout(r, 30));

  it("sends an edit, a new file and a removal made in an outage on the first poll after it", async () => {
    const { server, root, states, engine, local } = await setup({ "a.md": "v1", "b.md": "v1" });
    server.failChangesWith = server.failTransfersWith = noAnswer();
    writeFileSync(join(root, "a.md"), "edited");
    writeFileSync(join(root, "c.md"), "new");
    rmSync(join(root, "b.md"));
    local("change", "a.md");
    local("add", "c.md");
    local("unlink", "b.md");
    await expect(engine.pollOnce()).rejects.toThrow(/fetch failed/);
    server.failChangesWith = server.failTransfersWith = undefined;
    await engine.pollOnce();
    await engine.stop();

    expect([onServer(server, "a.md"), onServer(server, "c.md"), onServer(server, "b.md")]).toEqual([
      "edited",
      "new",
      undefined,
    ]);
    expect(states.at(-1)?.state).toBe("synced");
  });

  it("sends an edit that failed between two good polls, not saying synced meanwhile", async () => {
    const { server, root, states, engine, local } = await setup({ "a.md": "v1" });
    server.failTransfersWith = noAnswer();
    writeFileSync(join(root, "a.md"), "edited");
    local("change", "a.md");
    await settle();
    const meanwhile = states.at(-1)?.state;
    server.failTransfersWith = undefined;
    await engine.pollOnce();
    await engine.stop();

    expect(meanwhile).not.toBe("synced");
    expect(onServer(server, "a.md")).toBe("edited");
    expect(states.at(-1)?.state).toBe("synced");
  });

  it("sends what changed while the daemon was stopped and started in an outage", async () => {
    const { server, root, engine } = await setup({ "a.md": "v1" });
    await engine.stop();
    writeFileSync(join(root, "a.md"), "edited");
    server.failChangesWith = noAnswer();
    const again = engineOn(server, root).engine;
    await again.start();
    await again.pollOnce().catch(() => {}); // after start's own attempts
    server.failChangesWith = undefined;
    await again.pollOnce();
    await again.stop();

    expect(onServer(server, "a.md")).toBe("edited");
  });

  it("sends 5,000 files changed in an outage with one pass, not one try each meanwhile", async () => {
    const { server, root, engine, local } = await setup({});
    server.failChangesWith = server.failTransfersWith = noAnswer();
    const put = server.put.bind(server);
    let tries = 0;
    server.put = ((...args: Parameters<FakeServer["put"]>) => {
      tries += 1;
      return put(...args);
    }) as never;
    const names = Array.from({ length: 5000 }, (_, i) => `f${i}.md`);
    for (const n of names) writeFileSync(join(root, n), n);
    for (const n of names) local("add", n);
    await engine.pollOnce().catch(() => {});
    const offlineTries = tries;
    const lists = server.listCalls;
    server.failChangesWith = server.failTransfersWith = undefined;
    await engine.pollOnce();
    await engine.stop();

    expect(offlineTries).toBeLessThanOrEqual(16);
    expect(server.listCalls - lists).toBe(1);
    expect(names.filter((n) => onServer(server, n) !== n)).toEqual([]);
  });

  it("doesn't let one file the server fails bring a full pass each poll or hold the cursor", async () => {
    const { server, root, engine, local } = await setup({ "bad.md": "v1" });
    server.failPutAlways.add("bad.md");
    writeFileSync(join(root, "bad.md"), "edited");
    local("change", "bad.md");
    await settle();
    const lists = server.listCalls;
    for (let i = 0; i < 10; i++) {
      server.seed(`r${i}.md`, "theirs");
      await engine.pollOnce();
    }
    const caughtUp = loadCursor(root) === server.seq;
    writeFileSync(join(root, "good.md"), "mine");
    local("add", "good.md");
    await settle();
    await engine.stop();

    expect(server.listCalls).toBe(lists);
    expect(caughtUp).toBe(true);
    expect(existsSync(join(root, "r9.md"))).toBe(true);
    expect(onServer(server, "good.md")).toBe("mine");
  });

  it("doesn't take one file that always times out for an outage", async () => {
    const { server, root, states, engine, local } = await setup({ "bad.md": "v1" });
    server.failPutAlways.add("bad.md");
    server.failPutAlwaysWith = new UnavailableError("put bad.md failed: 504");
    writeFileSync(join(root, "bad.md"), "edited");
    local("change", "bad.md");
    await settle();
    const lists = server.listCalls;
    for (let i = 0; i < 10; i++) await engine.pollOnce();
    writeFileSync(join(root, "good.md"), "mine");
    local("add", "good.md");
    await settle();
    await engine.stop();

    expect(server.listCalls - lists).toBe(1); // the first failure could be an outage
    expect(states.at(-1)?.state).toBe("synced");
    expect(onServer(server, "good.md")).toBe("mine");
  });

  it("sends what is left when the server goes away again during the catch-up", async () => {
    const { server, root, engine, local } = await setup({ "a.md": "v1" });
    server.failChangesWith = server.failTransfersWith = noAnswer();
    writeFileSync(join(root, "a.md"), "edited");
    writeFileSync(join(root, "b.md"), "new");
    local("change", "a.md");
    local("add", "b.md");
    await engine.pollOnce().catch(() => {});
    server.failChangesWith = undefined; // back for the list, gone for the transfers
    await engine.pollOnce();
    server.failChangesWith = noAnswer();
    await engine.pollOnce().catch(() => {});
    server.failChangesWith = server.failTransfersWith = undefined;
    await engine.pollOnce();
    await engine.stop();

    expect(onServer(server, "a.md")).toBe("edited");
    expect(onServer(server, "b.md")).toBe("new");
  });
});

// Second review of PR #29, A: names a case-insensitive folder can't tell apart.
// On the real temporary volume, so only where that volume is case-insensitive
// (macOS by default); on a case-sensitive one there is nothing to protect.
const caseInsensitiveTmp = (() => {
  const d = mkdtempSync(join(tmpdir(), "th-case-"));
  writeFileSync(join(d, "probe"), "");
  return existsSync(join(d, "PROBE"));
})();
describe.runIf(caseInsensitiveTmp)("names that differ only in capital letters", () => {
  class Scripted extends EventEmitter {
    close() {
      return Promise.resolve();
    }
  }
  const setup = async (seed: Record<string, string>, local: Record<string, string> = {}) => {
    const server = new FakeServer();
    for (const [n, c] of Object.entries(seed)) server.seed(n, c);
    const root = tmp();
    for (const [n, c] of Object.entries(local)) {
      mkdirSync(join(root, n, ".."), { recursive: true });
      writeFileSync(join(root, n), c);
    }
    const watchers: Scripted[] = [];
    const logs: string[] = [];
    const engine = createEngine(root, cfg, {
      api: server.asApi(),
      watchFactory: (() => {
        const w = new Scripted();
        watchers.push(w);
        setImmediate(() => w.emit("ready"));
        return w as unknown as FSWatcher;
      }) as never,
      pollIntervalMs: 1_000_000,
      reconcileIntervalMs: 1_000_000,
      log: (m) => logs.push(m),
    });
    await engine.start();
    await engine.pollOnce();
    const settle = async () => {
      for (let i = 0; i < 3; i++) await engine.pollOnce();
    };
    return { server, root, watchers, logs, engine, settle };
  };
  const remoteText = (server: FakeServer, p: string) =>
    server.files.has(p) ? Buffer.from(server.files.get(p)?.bytes ?? []).toString() : undefined;
  const clashLines = (logs: string[]) => logs.filter((l) => /capital letters/.test(l));

  it("leaves both alone on a first sync, and says so once each", async () => {
    const { server, root, logs, engine, settle } = await setup({
      "a.md": "lower",
      "A.md": "UPPER",
    });
    await settle();
    const r = await engine.pollOnce();
    await engine.stop();

    expect(remoteText(server, "a.md")).toBe("lower");
    expect(remoteText(server, "A.md")).toBe("UPPER");
    expect(server.puts).toEqual([]);
    expect(readdirSync(root).filter((n) => n !== ".treehouse")).toEqual([]);
    expect(clashLines(logs)).toHaveLength(2);
    expect(r.failed).toBe(0);
  });

  it("touches neither when the other arrives later, nor after a local edit", async () => {
    const { server, root, watchers, engine, settle } = await setup({ "a.md": "lower" });
    server.seed("A.md", "UPPER");
    await settle();
    writeFileSync(join(root, "a.md"), "edited here");
    watchers.at(-1)?.emit("change", join(root, "a.md"));
    await settle();
    const cursor = loadCursor(root);
    await engine.stop();

    expect(remoteText(server, "a.md")).toBe("lower");
    expect(remoteText(server, "A.md")).toBe("UPPER");
    expect(server.puts).toEqual([]);
    expect(readFileSync(join(root, "a.md"), "utf8")).toBe("edited here");
    expect(cursor).toBe(server.seq);
  });

  it("refuses a clash in a folder's name too, but not two files in one folder", async () => {
    const { server, root, engine, settle } = await setup({
      "Docs/x.md": "1",
      "docs/x.md": "2",
      "Notes/a.md": "a",
      "notes/b.md": "b",
    });
    await settle();
    await engine.stop();

    expect(remoteText(server, "Docs/x.md")).toBe("1");
    expect(remoteText(server, "docs/x.md")).toBe("2");
    expect(existsSync(join(root, "docs", "x.md"))).toBe(false);
    expect(readFileSync(join(root, "notes", "a.md"), "utf8")).toBe("a");
    expect(readFileSync(join(root, "notes", "b.md"), "utf8")).toBe("b");
  });

  it("follows a rename on the server that only changes capitals", async () => {
    const { server, root, engine, settle } = await setup({ "a.md": "same" });
    await server.delete("a.md", 1);
    server.seed("A.md", "same");
    await settle();
    await engine.stop();

    expect(readdirSync(root).filter((n) => n !== ".treehouse")).toEqual(["A.md"]);
    expect(readFileSync(join(root, "A.md"), "utf8")).toBe("same");
    expect([...server.files.keys()]).toEqual(["A.md"]);
  });

  it("sends a rename here that only changes capitals", async () => {
    const { server, root, watchers, engine, settle } = await setup({ "a.md": "same" });
    renameSync(join(root, "a.md"), join(root, "A.md"));
    watchers.at(-1)?.emit("unlink", join(root, "a.md"));
    watchers.at(-1)?.emit("add", join(root, "A.md"));
    await settle();
    await engine.stop();

    expect([...server.files.keys()]).toEqual(["A.md"]);
    expect(remoteText(server, "A.md")).toBe("same");
    expect(readdirSync(root).filter((n) => n !== ".treehouse")).toEqual(["A.md"]);
  });

  it("keeps an edit made with a rename here when the server's copy changed too", async () => {
    const { server, root, watchers, engine, settle } = await setup({ "a.md": "base" });
    renameSync(join(root, "a.md"), join(root, "A.md"));
    writeFileSync(join(root, "A.md"), "edited here");
    const del = server.delete.bind(server);
    server.delete = (path, base) => {
      server.delete = del;
      server.seed("a.md", "edited there", 2); // lands just before the delete does
      return del(path, base);
    };
    watchers.at(-1)?.emit("add", join(root, "A.md")); // a full pass judges both names
    await settle();
    await engine.stop();

    const everywhere = [...server.files.keys()].map((p) => remoteText(server, p));
    expect(readFileSync(join(root, "A.md"), "utf8")).toBe("edited here");
    expect(everywhere).toContain("edited there");
  });

  it("survives a folder's rename made while it was off, however many files it holds", async () => {
    const names = Array.from({ length: 30 }, (_, i) => `${i}.md`);
    const { server, root, engine } = await setup(
      Object.fromEntries(names.map((n) => [`Docs/${n}`, n])),
    );
    await engine.stop();
    for (const n of names) {
      await server.delete(`Docs/${n}`, 1);
      server.seed(`docs/${n}`, n);
    }
    const passes = [];
    for (let i = 0; i < 3; i++) passes.push(await runSync(root, cfg, server.asApi()));

    // The folder on disk keeps its capitals, so its name wins; every file is
    // there once, under one name, and it stays that way.
    const held = [...server.files.keys()].sort();
    expect(held).toEqual(names.map((n) => `Docs/${n}`).sort());
    expect(held.map((p) => remoteText(server, p))).toEqual(held.map((p) => p.slice(5)));
    expect(passes.at(-1)).toMatchObject({ failed: [], pushed: [], pulled: [], deleted: [] });
    expect(readdirSync(join(root, "docs")).sort()).toEqual([...names].sort());
  });

  it("doesn't run a full pass for every change to a file it leaves alone", async () => {
    const { server, root, engine, settle } = await setup({ "a.md": "lower", "A.md": "UPPER" });
    await settle();
    const lists = server.listCalls;
    server.failGetAlways.add("bad.md"); // holds the feed, so it is replayed
    server.seed("bad.md", "x");
    for (let i = 0; i < 8; i++) {
      server.seed("a.md", `lower ${i}`);
      await engine.pollOnce();
    }
    const during = server.listCalls - lists;
    server.failGetAlways.clear();
    await server.delete("A.md", 1); // no longer a clash
    await settle();
    await engine.stop();

    expect(during).toBe(0);
    expect(readFileSync(join(root, "a.md"), "utf8")).toBe("lower 7");
  });

  it("runs one full pass for a rename that is replayed, not one each time", async () => {
    const { server, root, engine } = await setup({ "a.md": "same" });
    server.failGetAlways.add("bad.md");
    server.seed("bad.md", "x");
    await server.delete("a.md", 1);
    server.seed("A.md", "same");
    const lists = server.listCalls;
    for (let i = 0; i < 8; i++) await engine.pollOnce();
    await engine.stop();

    expect(server.listCalls - lists).toBe(1);
    expect(readdirSync(root).filter((n) => n !== ".treehouse")).toEqual(["A.md"]);
  });
});