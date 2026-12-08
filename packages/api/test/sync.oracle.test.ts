/*
This oracle owns the promise that a synced folder never loses a write: two
laptops running the CLI's full sync (`runSync`) against the file service
converge on the server's files, and no push or delete lands on bytes the
laptop never saw. It owns the version the file service gives a path that newly
gets a file (`createFileAt`). It drives the CLI's `reconcile` but does not own
it: that lives in packages/cli, outside the package this oracle's gap check
mutates.

```ts
// laptop holds plan.md "one" (v1); a teammate deletes it and creates plan.md "two"
await runSync(laptop) // → the laptop pulls "two"
// the laptop edits its stale "one" and syncs
await runSync(laptop) // → the server keeps "two"; the edit is a conflicted copy
// two laptops, nothing else happening, each syncs twice
// → both folders equal the server, byte for byte
await runSync(laptop) // → a further sync with nothing new writes nothing
```

Why does a laptop that holds version 1 of `plan.md` overwrite a file it has
never seen? Because a laptop recognises a remote file only by its version
number. If a path that was deleted comes back as version 1 again, the new file
looks exactly like the one the laptop already has: the laptop skips pulling it,
an edit based on version 1 wins its compare-and-swap, and a delete based on
version 1 removes it. Three parts make that matter. The baseline: what each
laptop last synced at each path, which decides what it pushes and deletes. The
version: the number the server hands out and checks a write against. The
retirement: content leaves the workspace legitimately only when someone who had
seen it overwrites or deletes it.

The laws, each owed by the full sync. A push or delete succeeds only when the
server holds exactly what that laptop last synced; otherwise its bytes become a
conflicted copy, or nothing is deleted ("Write with a stale base … Your bytes
are saved as a conflicted copy", "Delete with a stale base: Nothing is
deleted", `docs/agents/handbook/versions-and-conflicts.md`). Every content
anyone wrote is still live at the end, or was retired by someone who had seen
it ("Treehouse never loses a write", same page). Once activity stops and each
laptop has synced twice, both folders equal the server ("A change made in any
of them shows up in the others", README). A local edit to a file deleted
remotely is recreated, and a remote edit to a file deleted locally comes back
("an edit always beats a stale delete", `packages/cli/src/reconcile.ts`).
A delete of a file the other side never touched reaches it (same comment). A
sync with nothing new to do writes nothing. The server never hands out a
version number a path has had before: decision by the maintainer (GitHub
pixelhop-glitch), 2026-12-07.

How the oracle knows: the histories interleave local edits and deletes on two
laptops, web writes, deletes and re-creations, and syncs, over three paths;
constructed histories put a laptop's baseline under a deleted-and-recreated
path, an edit against a remote delete, and the other edge cases. The driver
runs the real `runSync` against an in-process client that calls the real file
service the way the REST routes do, and records every call the laptop makes,
with what the server held just before it, plus each folder and the server
around every sync. A refusal or error from production is recorded, never
thrown, and every check rejects a history that has one. The check walks the
trace in order, keeping each laptop's baseline from what the server actually
gave it or took from it. Which states a history reaches is read from the plan
alone, by an ideal run in which every sync does what the laws say, so a
mutant of production can only fail a law, never miss a state.

Limits: no HTTP, keys, or access rules (the client acts as trusted, with the
routes' status mapping); only the full sync, not the watching engine's change
feed; a file named `keep.md` is never deleted and at most three other paths
exist, so the mass-delete guard (which keeps local files when the server comes
back empty, or when 25 or more would go at once) never fires; that guard is
undecided and unjudged; every write has distinct content; no moves, restores,
or concurrent requests; files are small enough to upload from memory. The
watching engine applies the change feed one page at a time and coalesces the
changes on a page per path; that path is not driven here, and is the next spot
for this oracle.
*/
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import fc from "fast-check";
import {
  differs,
  type Observation,
  oracleProperty,
  pass,
  violation,
  type Verdict,
} from "@tanstack/oracles";
import "./env";
import { useTempBlobDir } from "./blob-env";
import type {
  ApiClient,
  PutConflict,
  PutForbidden,
  PutOk,
  PutRefused,
  RemoteEntry,
} from "../../cli/src/api-client";
import { collect, once, type ByteStream } from "../../cli/src/streams";
import { runSync } from "../../cli/src/sync";

useTempBlobDir("treehouse-sync-oracle-");

// Prisma's runtime keeps state on `globalThis` (`DEBUG`, its wasm panic
// registry), set once when Node first loads it, and reads it whenever a client
// is made or a query runs. The gap check restores the globals between copies
// of this file that run in one context, which removes that state while the
// runtime stays loaded, so every later copy would fail inside Prisma. The
// first copy keeps the globals its imports added on `process`, which outlives
// the reset, and each later copy puts back any that are gone.
const keptGlobals = Symbol.for("treehouse.sync-oracle.import-globals");
const keeper = process as unknown as Record<symbol, Map<string, PropertyDescriptor> | undefined>;
const globalsBefore = new Set(Object.getOwnPropertyNames(globalThis));
for (const [name, descriptor] of keeper[keptGlobals] ?? []) {
  if (!Object.hasOwn(globalThis, name)) Object.defineProperty(globalThis, name, descriptor);
}

const { usePrismaClient } = await import("db");
const { useFileService } = await import("../server/utils/files");

keeper[keptGlobals] ??= new Map(
  Object.getOwnPropertyNames(globalThis)
    .filter((name) => !globalsBefore.has(name))
    .map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)!]),
);

const db = usePrismaClient();
const svc = useFileService();

// ---------------------------------------------------------------------------
// Histories. Three paths that the actions share, so the same path is reused
// by different actors (the delete-and-recreate the version law is about), and
// two laptops, so one can hold a baseline while the other moves on. Content
// is assigned in `resolve` from the action's position, so every write is
// distinct and the check can follow each content to the end.
// ---------------------------------------------------------------------------

type FilePath = "a.md" | "b.md" | "s.md";
type Laptop = 0 | 1;
type Action =
  | { k: "write"; who: Laptop; path: FilePath }
  | { k: "rm"; who: Laptop; path: FilePath }
  | { k: "sync"; who: Laptop }
  | { k: "webWrite"; path: FilePath }
  | { k: "webDelete"; path: FilePath };
type History = { actions: Action[] };

const filePath = fc.constantFrom<FilePath>("a.md", "b.md", "s.md");
const laptop = fc.constantFrom<Laptop>(0, 1);
const action: fc.Arbitrary<Action> = fc.oneof(
  fc.record({ k: fc.constant("write" as const), who: laptop, path: filePath }),
  fc.record({ k: fc.constant("rm" as const), who: laptop, path: filePath }),
  fc.record({ k: fc.constant("sync" as const), who: laptop }),
  fc.record({ k: fc.constant("webWrite" as const), path: filePath }),
  fc.record({ k: fc.constant("webDelete" as const), path: filePath }),
);
// Up to 16 actions, so every constructed history (a short prefix of a
// generated one plus a scenario) can be taken back by the arbitrary.
const histories = fc.record({ actions: fc.array(action, { maxLength: 16 }) });

// The constructed scenarios run on `s.md`, after both laptops have settled, so
// whatever the generated prefix did, the premise holds when the scenario
// reaches its last step.
const settle: Action[] = [
  { k: "sync", who: 0 },
  { k: "sync", who: 1 },
  { k: "sync", who: 0 },
  { k: "sync", who: 1 },
];
const S = "s.md" as const;
const scenario =
  (steps: Action[]) =>
  (base: History): History => ({
    actions: [...base.actions.slice(0, 3), ...settle, ...steps],
  });
const recreateThenEdit = scenario([
  { k: "webWrite", path: S },
  { k: "sync", who: 0 },
  { k: "sync", who: 1 },
  { k: "webDelete", path: S },
  { k: "webWrite", path: S },
  { k: "write", who: 0, path: S },
  { k: "sync", who: 0 },
]);
const recreateThenDelete = scenario([
  { k: "webWrite", path: S },
  { k: "sync", who: 0 },
  { k: "webDelete", path: S },
  { k: "webWrite", path: S },
  { k: "rm", who: 0, path: S },
  { k: "sync", who: 0 },
]);
const recreateWhileIdle = scenario([
  { k: "webWrite", path: S },
  { k: "sync", who: 1 },
  { k: "webDelete", path: S },
  { k: "webWrite", path: S },
]);
// The recreated file is edited again before the idle laptop syncs, so a
// version count that came back round would land on the number it holds.
const recreateEditWhileIdle = scenario([
  { k: "webWrite", path: S },
  { k: "sync", who: 1 },
  { k: "webDelete", path: S },
  { k: "webWrite", path: S },
  { k: "webWrite", path: S },
]);
const editThenPush = scenario([
  { k: "webWrite", path: S },
  { k: "sync", who: 0 },
  { k: "write", who: 0, path: S },
  { k: "sync", who: 0 },
]);
const editMeetsRemoteDelete = scenario([
  { k: "webWrite", path: S },
  { k: "sync", who: 0 },
  { k: "webDelete", path: S },
  { k: "write", who: 0, path: S },
  { k: "sync", who: 0 },
]);
const deleteMeetsRemoteEdit = scenario([
  { k: "webWrite", path: S },
  { k: "sync", who: 0 },
  { k: "webWrite", path: S },
  { k: "rm", who: 0, path: S },
  { k: "sync", who: 0 },
]);
const untouchedLocalDelete = scenario([
  { k: "webWrite", path: S },
  { k: "sync", who: 0 },
  { k: "rm", who: 0, path: S },
  { k: "sync", who: 0 },
]);
const untouchedRemoteDelete = scenario([
  { k: "webWrite", path: S },
  { k: "sync", who: 0 },
  { k: "webDelete", path: S },
  { k: "sync", who: 0 },
]);
const bothEdit = scenario([
  { k: "webWrite", path: S },
  { k: "sync", who: 0 },
  { k: "sync", who: 1 },
  { k: "write", who: 0, path: S },
  { k: "write", who: 1, path: S },
  { k: "sync", who: 0 },
  { k: "sync", who: 1 },
]);

// ---------------------------------------------------------------------------
// The plan: the history's actions with their content, then the quiet phase
// (each laptop syncs twice, nothing else happens) and one more sync each,
// which the idempotence law judges.
// ---------------------------------------------------------------------------

type Phase = "history" | "quiet" | "again";
type Step =
  | { k: "write"; who: Laptop; path: FilePath; text: string }
  | { k: "rm"; who: Laptop; path: FilePath }
  | { k: "sync"; who: Laptop; phase: Phase }
  | { k: "webWrite"; path: FilePath; text: string }
  | { k: "webDelete"; path: FilePath };
type Plan = { steps: Step[] };

function resolve(history: History): Plan {
  const steps: Step[] = history.actions.map((a, i): Step => {
    if (a.k === "write") return { ...a, text: `laptop${a.who} wrote #${i}` };
    if (a.k === "webWrite") return { ...a, text: `web wrote #${i}` };
    if (a.k === "sync") return { ...a, phase: "history" };
    return a;
  });
  const sync = (who: Laptop, phase: Phase): Step => ({ k: "sync", who, phase });
  steps.push(sync(0, "quiet"), sync(1, "quiet"), sync(0, "quiet"), sync(1, "quiet"));
  steps.push(sync(0, "again"), sync(1, "again"));
  return { steps };
}

// ---------------------------------------------------------------------------
// The model: the content universe. Every content the plan writes, by a laptop
// in its folder or by the web on the server, is owed to the end of the
// history unless someone who had seen it retired it. The model reads only the
// plan; what was retired, and by whom, is read off the trace by the check,
// because it depends on what each laptop was actually given.
// ---------------------------------------------------------------------------

type Expected = { written: string[] };
const model = (plan: Plan): Expected => ({
  written: plan.steps.flatMap((s) => ("text" in s ? [s.text] : [])),
});

// ---------------------------------------------------------------------------
// The driver: a fresh workspace per history, the anchor file the web creates
// first, two laptop folders, and an in-process client per laptop. The client
// mirrors the REST routes the real ApiClient calls
// (`routes/api/workspaces/[workspaceId]/list.get.ts`, and `files/[...path]`
// `.get.ts`, `.put.ts`, `.delete.ts`): If-None-Match: * is a create,
// If-Match is a compare-and-swap, a stale write is 412 with the conflicted
// copy's path, and a delete answers ok, 404, or 412.
// ---------------------------------------------------------------------------

type Tree = Record<string, string>;
type Call =
  | { laptop: Laptop; op: "get"; path: string; got: string | null }
  | {
      laptop: Laptop;
      op: "put";
      path: string;
      mode: "create" | "cas";
      before: string | null;
      sent: string;
      result: "ok" | "conflict";
      copy: string | null;
    }
  | {
      laptop: Laptop;
      op: "delete";
      path: string;
      before: string | null;
      result: "ok" | "not_found" | "conflict";
    };
type SyncStart = { laptop: Laptop; phase: Phase; local: Tree; server: Tree };
type SyncEnd = {
  laptop: Laptop;
  phase: Phase;
  local: Tree;
  server: Tree;
  writes: number;
  failed: string[];
  error: string | null;
};
type LocalStep = { laptop: Laptop; path: string; before: string | null; after: string | null };
type WebStep = {
  path: string;
  before: string | null;
  after: string | null;
  error: string | null;
};
type Final = { server: Tree; laptops: [Tree, Tree] };

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
// The server's clock for each history. Conflicted copies are named by the
// time they were made, so a wall clock would make two runs of one history
// name them differently; each history starts this clock again.
let serverClock = 0;
const NOW = () => new Date(Date.UTC(2026, 0, 1) + ++serverClock * 1000).toISOString();
const TRUSTED = { principal: "human" as const, access: "trusted" as const };
// A clock for local writes: every write gets an mtime no file had before, so
// the CLI's mtime+size fast path never mistakes an edit for the last sync.
let localClock = 1_700_000_000;

async function serverText(workspaceId: string, path: string): Promise<string | null> {
  const r = await svc.read(workspaceId, path, "trusted");
  return r.status === "ok" ? dec(r.body) : null;
}

async function serverTree(workspaceId: string): Promise<Tree> {
  const out: Tree = {};
  for (const e of await svc.list(workspaceId, "", "trusted")) {
    out[e.path] = (await serverText(workspaceId, e.path)) ?? "<missing blob>";
  }
  return out;
}

function localTree(root: string): Tree {
  const out: Tree = {};
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== ".treehouse") walk(abs);
      } else out[relative(root, abs)] = readFileSync(abs, "utf8");
    }
  };
  walk(root);
  return out;
}

function client(workspaceId: string, who: Laptop, record: (c: Call) => void): ApiClient {
  const actor = { ...TRUSTED, actorLabel: `laptop${who}` };
  const api = {
    async list(): Promise<RemoteEntry[]> {
      return (await svc.list(workspaceId, "", "trusted")).map((e) => ({ ...e }));
    },
    async get(path: string): Promise<{ body: ByteStream; version: number } | null> {
      const r = await svc.read(workspaceId, path, "trusted");
      record({ laptop: who, op: "get", path, got: r.status === "ok" ? dec(r.body) : null });
      if (r.status !== "ok") return null;
      return { body: once(r.body), version: r.version };
    },
    async put(
      path: string,
      content: Uint8Array | ByteStream,
      opts: { create: true } | { baseVersion: number },
      contentType: string,
    ): Promise<PutOk | PutConflict | PutForbidden | PutRefused> {
      const bytes = content instanceof Uint8Array ? content : await collect(content);
      const before = await serverText(workspaceId, path);
      const mode = "create" in opts ? "create" : "cas";
      const r = await svc.write({
        workspaceId,
        path,
        body: bytes,
        contentType,
        baseVersion: "create" in opts ? undefined : opts.baseVersion,
        actor,
        nowIso: NOW(),
      });
      if (r.forbidden) return { ok: false, forbidden: true };
      if (r.denied) return { ok: false, refused: JSON.stringify(r.denied) };
      if (!r.ok && !r.conflict)
        throw new Error(`put ${path}: unexpected refusal ${JSON.stringify(r)}`);
      const sent = dec(bytes);
      if (r.ok) {
        if (r.version === undefined) throw new Error(`put ${path}: ok without a version`);
        record({ laptop: who, op: "put", path, mode, before, sent, result: "ok", copy: null });
        return { ok: true, version: r.version };
      }
      const copy = r.conflict!.conflictCopyPath;
      record({ laptop: who, op: "put", path, mode, before, sent, result: "conflict", copy });
      return {
        ok: false,
        conflict: true,
        currentVersion: r.conflict!.currentVersion,
        conflictCopyPath: copy,
      };
    },
    async delete(path: string, baseVersion: number) {
      const before = await serverText(workspaceId, path);
      const r = await svc.remove({ workspaceId, path, baseVersion, actor });
      if (r.status === "denied") return { ok: false as const, refused: JSON.stringify(r.denial) };
      record({ laptop: who, op: "delete", path, before, result: r.status });
      return r.status;
    },
  };
  return api as unknown as ApiClient;
}

// Each history gets its own organization and workspace, and the driver deletes
// the organization (which cascades to the workspace and every file, change
// event and version row in it) when the history ends.
async function freshWorkspace() {
  const org = await db.organization.create({
    data: { id: `org_sync_oracle_${crypto.randomUUID()}`, name: "Org" },
  });
  return db.workspace.create({
    data: { id: crypto.randomUUID(), organizationId: org.id, name: "Default" },
  });
}

// The gap check makes `crypto.randomUUID` repeat per test name, and runs
// copies of this file for different mutants at the same time against one
// database. Every row this driver creates draws its id from that function
// (Prisma's `@default(uuid())` included), so two copies running one history
// would insert the same ids and fail each other. While a history runs, ids
// come from `node:crypto` instead, which the gap check leaves alone. No id
// reaches an observation, so a history's trace is the same in every run.
async function withOwnIds<T>(work: () => Promise<T>): Promise<T> {
  const c = globalThis.crypto;
  // The gap check's generator is an own property; without it, the prototype's.
  const seeded = Object.getOwnPropertyDescriptor(c, "randomUUID");
  Object.defineProperty(c, "randomUUID", { value: randomUUID, configurable: true, writable: true });
  try {
    return await work();
  } finally {
    if (seeded) Object.defineProperty(c, "randomUUID", seeded);
    else Reflect.deleteProperty(c, "randomUUID");
  }
}

// A history's running parts: the workspace, each laptop's folder and client,
// and the count of write calls the current sync has made.
type Rig = {
  workspaceId: string;
  roots: [string, string];
  cfg: { apiBase: string; apiKey: string; workspaceId: string };
  apis: ApiClient[];
  writes: number;
  observe: (checkpoint: string, value: unknown) => void;
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// The anchor keeps the server non-empty, out of the mass-delete guard. Each
// laptop folder gets the config `runSync` reads.
async function rig(
  workspaceId: string,
  roots: [string, string],
  observe: Rig["observe"],
): Promise<Rig> {
  const anchor = await svc.write({
    workspaceId,
    path: "keep.md",
    body: enc("anchor"),
    actor: TRUSTED,
    nowIso: NOW(),
  });
  if (!anchor.ok) observe("driverError", `the anchor write was refused: ${JSON.stringify(anchor)}`);
  const cfg = { apiBase: "http://oracle.invalid", apiKey: "oracle", workspaceId };
  for (const root of roots) {
    mkdirSync(join(root, ".treehouse"), { recursive: true });
    writeFileSync(join(root, ".treehouse", "config.json"), JSON.stringify(cfg));
  }
  const r: Rig = { workspaceId, roots, cfg, apis: [], writes: 0, observe };
  r.apis = ([0, 1] as const).map((who) =>
    client(workspaceId, who, (c) => {
      if (c.op !== "get") r.writes++;
      observe("call", c);
    }),
  );
  return r;
}

function readLocal(abs: string): string | null {
  try {
    return readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

// A local edit gets an mtime no file had before (see `localClock`).
function localStep(r: Rig, step: Extract<Step, { k: "write" | "rm" }>) {
  const abs = join(r.roots[step.who], step.path);
  const before = readLocal(abs);
  if (step.k === "write") {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, step.text);
    localClock += 10;
    utimesSync(abs, localClock, localClock);
  } else rmSync(abs, { force: true });
  const after = step.k === "write" ? step.text : null;
  r.observe("local", { laptop: step.who, path: step.path, before, after } satisfies LocalStep);
}

// The web acts on the version it is shown: always the current one. A refusal
// is recorded, not thrown, so the check judges it like any other outcome.
async function webChange(
  workspaceId: string,
  step: Extract<Step, { k: "webWrite" | "webDelete" }>,
  version: number | undefined,
): Promise<string | null> {
  if (step.k === "webWrite") {
    const r = await svc.write({
      workspaceId,
      path: step.path,
      body: enc(step.text),
      baseVersion: version,
      actor: TRUSTED,
      nowIso: NOW(),
    });
    return r.ok ? null : `the web's write of ${step.path} was refused: ${JSON.stringify(r)}`;
  }
  if (version === undefined) return null;
  const r = await svc.remove({
    workspaceId,
    path: step.path,
    baseVersion: version,
    actor: TRUSTED,
  });
  return r.status === "ok" ? null : `the web's delete of ${step.path} was refused: ${r.status}`;
}

async function webStep(r: Rig, step: Extract<Step, { k: "webWrite" | "webDelete" }>) {
  const head = await svc.stat(r.workspaceId, step.path, "trusted");
  const before = await serverText(r.workspaceId, step.path);
  const error = await webChange(r.workspaceId, step, head?.version);
  const after = await serverText(r.workspaceId, step.path);
  r.observe("web", { path: step.path, before, after, error } satisfies WebStep);
}

// A sync that throws is an outcome too: its message goes in the trace.
async function syncStep(r: Rig, step: Extract<Step, { k: "sync" }>) {
  const root = r.roots[step.who];
  const around = async () => ({ local: localTree(root), server: await serverTree(r.workspaceId) });
  r.observe("syncStart", {
    laptop: step.who,
    phase: step.phase,
    ...(await around()),
  } satisfies SyncStart);
  r.writes = 0;
  let failed: string[] = [];
  let error: string | null = null;
  try {
    const summary = await runSync(root, r.cfg, r.apis[step.who]!);
    failed = summary.failed.map((f) => `${f.path}: ${f.reason}`);
  } catch (e) {
    error = message(e);
  }
  const end = { laptop: step.who, phase: step.phase, ...(await around()) };
  r.observe("syncEnd", { ...end, writes: r.writes, failed, error } satisfies SyncEnd);
}

async function runStep(r: Rig, step: Step) {
  if (step.k === "sync") return syncStep(r, step);
  if (step.k === "webWrite" || step.k === "webDelete") return webStep(r, step);
  localStep(r, step);
}

// Any other error from production (the file service throwing, say) stops the
// history and is recorded; every check rejects a history that has one.
function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void) {
  return withOwnIds(() => runHistory(plan, observe));
}

async function runHistory(plan: Plan, observe: (checkpoint: string, value: unknown) => void) {
  serverClock = 0;
  const ws = await freshWorkspace();
  const mk = () => mkdtempSync(join(tmpdir(), "treehouse-sync-oracle-laptop-"));
  const roots: [string, string] = [mk(), mk()];
  try {
    try {
      const r = await rig(ws.id, roots, observe);
      for (const step of plan.steps) await runStep(r, step);
    } catch (e) {
      observe("driverError", message(e));
    }
    observe("final", {
      server: await serverTree(ws.id),
      laptops: [localTree(roots[0]), localTree(roots[1])],
    } satisfies Final);
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
    await db.organization.delete({ where: { id: ws.organizationId } });
  }
}

// ---------------------------------------------------------------------------
// Reading the trace. Each laptop's baseline is what the server last gave it
// (a pull), took from it (a push, or a conflicted copy made of its bytes), or
// removed with it (a delete); a path gone from both its folder and the server
// after a sync is forgotten, as the CLI forgets it. This is evidence the check
// derives from the trace, never production's index file.
// ---------------------------------------------------------------------------

type Baselines = [Map<string, string>, Map<string, string>];
type Walk = {
  /** Each laptop write call, with the baseline the laptop held when it made it. */
  writesWithBaseline: Array<{
    call: Extract<Call, { op: "put" | "delete" }>;
    baseline: string | null;
  }>;
  /** Each sync, with the baselines at its start. */
  syncs: Array<{ start: SyncStart; end: SyncEnd; baseline: Map<string, string> }>;
  retired: Set<string>;
  final: Final | null;
  /** What stopped the driver, or what the web was refused. */
  driverErrors: string[];
};
type Reading = {
  base: Baselines;
  out: Walk;
  start: { start: SyncStart; baseline: Map<string, string> } | null;
};

// Content someone who had seen it overwrote or deleted is retired.
const retire = (out: Walk, content: string | null, sawIt: boolean) => {
  if (sawIt && content !== null) out.retired.add(content);
};

function readPut(
  out: Walk,
  held: Map<string, string>,
  c: Extract<Call, { op: "put" }>,
  sawIt: boolean,
) {
  if (c.result === "ok") {
    retire(out, c.before, sawIt);
    held.set(c.path, c.sent);
  } else if (c.copy) held.set(c.copy, c.sent);
}

function readDelete(
  out: Walk,
  held: Map<string, string>,
  c: Extract<Call, { op: "delete" }>,
  sawIt: boolean,
) {
  if (c.result === "conflict") return;
  retire(out, c.before, c.result === "ok" && sawIt);
  held.delete(c.path);
}

function readCall(r: Reading, c: Call) {
  const held = r.base[c.laptop];
  if (c.op === "get") {
    if (c.got === null) held.delete(c.path);
    else held.set(c.path, c.got);
    return;
  }
  r.out.writesWithBaseline.push({ call: c, baseline: held.get(c.path) ?? null });
  const sawIt = c.before !== null && c.before === held.get(c.path);
  if (c.op === "put") readPut(r.out, held, c, sawIt);
  else readDelete(r.out, held, c, sawIt);
}

function readSyncEnd(r: Reading, e: SyncEnd) {
  const held = r.base[e.laptop];
  for (const path of held.keys()) {
    if (!(path in e.local) && !(path in e.server)) held.delete(path);
  }
  if (r.start) r.out.syncs.push({ ...r.start, end: e });
  r.start = null;
}

const readers: Record<string, (r: Reading, value: unknown) => void> = {
  call: (r, v) => readCall(r, v as Call),
  local: (r, v) => {
    const l = v as LocalStep;
    retire(r.out, l.before, l.before !== l.after);
  },
  web: (r, v) => {
    const w = v as WebStep;
    retire(r.out, w.before, w.before !== w.after);
    if (w.error !== null) r.out.driverErrors.push(w.error);
  },
  syncStart: (r, v) => {
    const s = v as SyncStart;
    r.start = { start: s, baseline: new Map(r.base[s.laptop]) };
  },
  syncEnd: (r, v) => readSyncEnd(r, v as SyncEnd),
  final: (r, v) => {
    r.out.final = v as Final;
  },
  driverError: (r, v) => {
    r.out.driverErrors.push(String(v));
  },
};

function walk(trace: ReadonlyArray<Observation>): Walk {
  const r: Reading = {
    base: [new Map(), new Map()],
    out: { writesWithBaseline: [], syncs: [], retired: new Set(), final: null, driverErrors: [] },
    start: null,
  };
  for (const o of trace) readers[o.checkpoint]?.(r, o.value);
  return r.out;
}

/**
 * A history the driver could not run, or a sync that threw or gave up on a
 * path, judges nothing else: it is a violation of the law at hand.
 */
function failure(w: Walk, law: string): Verdict | undefined {
  const stopped = w.driverErrors[0];
  if (stopped !== undefined) return violation("driverError", stopped, law);
  const bad = w.syncs.find((s) => s.end.error !== null || s.end.failed.length > 0);
  if (!bad) return undefined;
  return violation(
    "syncEnd",
    `laptop${bad.end.laptop}'s sync failed: ${bad.end.error ?? bad.end.failed.join("; ")}`,
    law,
  );
}

// The premises of the edge laws, read at the start of a sync from what the
// laptop holds, what it last synced, and what the server holds.
type Edge =
  | "edit meets remote delete"
  | "delete meets remote edit"
  | "untouched local delete"
  | "untouched remote delete";
function edges(
  baseline: ReadonlyMap<string, string>,
  local: Tree,
  server: Tree,
): Array<{ edge: Edge; path: string }> {
  const out: Array<{ edge: Edge; path: string }> = [];
  for (const [path, synced] of baseline) {
    const l = local[path];
    const s = server[path];
    if (l !== undefined && l !== synced && s === undefined)
      out.push({ edge: "edit meets remote delete", path });
    if (l === undefined && s !== undefined && s !== synced)
      out.push({ edge: "delete meets remote edit", path });
    if (l === undefined && s === synced) out.push({ edge: "untouched local delete", path });
    if (l === synced && s === undefined) out.push({ edge: "untouched remote delete", path });
  }
  return out;
}
const syncEdges = (s: Walk["syncs"][number]) => edges(s.baseline, s.start.local, s.start.server);

/** The first verdict `judge` gives at an edge premise of any sync. */
function atEdges(
  w: Walk,
  judge: (s: Walk["syncs"][number], edge: Edge, path: string) => Verdict | undefined,
): Verdict | undefined {
  for (const s of w.syncs) {
    for (const { edge, path } of syncEdges(s)) {
      const v = judge(s, edge, path);
      if (v) return v;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Reach, from the plan alone. Whether a history enters a state a law needs is
// a fact about the history, not about what production made of it: a mutant of
// production must fail a law, never make its history "not reach". So each
// state is read off an ideal run of the plan, in which every sync does what
// the laws say: a side that alone changed a file wins, an edit beats a delete,
// and when both sides edited, the server keeps its bytes and the laptop's
// become a conflicted copy. Copy names depend on the server's clock, so the
// ideal run numbers them instead; no state is about a copy's path.
// ---------------------------------------------------------------------------

type Side = Map<string, string>;
type Ideal = {
  server: Side;
  local: [Side, Side];
  base: [Side, Side];
  copies: number;
  states: Set<string>;
};

const put = (side: Side, path: string, content: string | undefined) => {
  if (content === undefined) side.delete(path);
  else side.set(path, content);
};

/** What a path settles to when one laptop syncs it, and any conflicted copy. */
function settled(
  synced: string | undefined,
  local: string | undefined,
  server: string | undefined,
): { to: string | undefined; copy?: string } {
  if (local === server || local === synced) return { to: server };
  if (server === synced || server === undefined) return { to: local };
  if (local === undefined) return { to: server };
  return { to: server, copy: local };
}

// A push or delete of a file the laptop had synced is clean when the server
// still holds what it synced, and stale otherwise.
function noteWrite(states: Set<string>, synced?: string, local?: string, server?: string) {
  if (synced === undefined || local === synced) return;
  states.add(server === synced ? "clean write" : "stale write");
}

function idealSyncPath(run: Ideal, who: Laptop, path: string) {
  const synced = run.base[who].get(path);
  const local = run.local[who].get(path);
  const server = run.server.get(path);
  noteWrite(run.states, synced, local, server);
  const { to, copy } = settled(synced, local, server);
  for (const side of [run.server, run.local[who], run.base[who]]) put(side, path, to);
  if (copy === undefined) return;
  run.states.add("conflict before resync");
  const at = `copy ${++run.copies}`;
  for (const side of [run.server, run.local[who], run.base[who]]) side.set(at, copy);
}

function idealSync(run: Ideal, who: Laptop) {
  const tree = (side: Side): Tree => Object.fromEntries(side);
  for (const { edge } of edges(run.base[who], tree(run.local[who]), tree(run.server))) {
    run.states.add(edge);
  }
  const paths = new Set(run.server.keys());
  for (const p of run.local[who].keys()) paths.add(p);
  for (const p of run.base[who].keys()) paths.add(p);
  for (const path of paths) idealSyncPath(run, who, path);
}

function idealWebWrite(run: Ideal, path: string, text: string) {
  if (!run.server.has(path) && run.base.some((b) => b.has(path))) {
    run.states.add("recreated while held");
  }
  run.server.set(path, text);
}

function idealStep(run: Ideal, step: Step) {
  if (step.k === "write") run.local[step.who].set(step.path, step.text);
  else if (step.k === "rm") run.local[step.who].delete(step.path);
  else if (step.k === "webWrite") idealWebWrite(run, step.path, step.text);
  else if (step.k === "webDelete") run.server.delete(step.path);
  else idealSync(run, step.who);
}

function plannedStates(plan: Plan): Set<string> {
  const run: Ideal = {
    server: new Map([["keep.md", "anchor"]]),
    local: [new Map(), new Map()],
    base: [new Map(), new Map()],
    copies: 0,
    states: new Set(),
  };
  for (const step of plan.steps) idealStep(run, step);
  return run.states;
}
const reachedOf = (names: string[]) => (plan: Plan) =>
  [...plannedStates(plan)].filter((s) => names.includes(s));

// ---------------------------------------------------------------------------
// Shared campaign settings. The driver does database and disk I/O, so the run
// budget is small and each constructed history runs on two bases.
// ---------------------------------------------------------------------------

const AUTH_DOC = "docs/agents/handbook/versions-and-conflicts.md (packages/marketing/content/docs)";
const DECISION =
  "Decision by the maintainer (GitHub pixelhop-glitch), 2026-12-07: the server never hands out a version number a path has had before.";
const LIMITS =
  "In-process client with trusted access mirroring the REST routes, not HTTP; full sync only, not the watching engine's change feed (its per-page coalescing is the next spot); the CLI's reconcile is driven but not owned (it is outside packages/api); keep.md is never deleted and at most three other paths exist, so the mass-delete guard never fires; distinct content per write; no moves, restores, or concurrent requests; small files only.";
const common = {
  resolve,
  model,
  driver,
  timeout: 600_000,
} as const;
const campaign = (
  states: string[],
  constructed: Array<{ name: string; enters: string[]; build: (g: History) => History }>,
) => ({
  arbitrary: histories,
  runs: 6,
  fixedSeeds: [1],
  bases: 2,
  states,
  constructed,
});

// ---------------------------------------------------------------------------
// S1 no blind write: every compare-and-swap push or delete that succeeds was
// based on exactly the content the server held.
// ---------------------------------------------------------------------------

const S1 = "S1 no blind write";
oracleProperty({
  id: "sync-no-blind-write",
  law: {
    statement:
      "For every history, a push or delete that a laptop's sync makes against a version succeeds only when the server holds exactly the content that laptop last synced at that path; a create succeeds only when the path is empty or already holds the same bytes.",
    authority: `${AUTH_DOC}, The rules: "Write with a stale base, different content: The file is untouched", "Delete with a stale base: Nothing is deleted". ${DECISION}`,
    limits: LIMITS,
  },
  owns: ["server/utils/files.ts#createFileAt"],
  histories: campaign(
    ["stale write", "clean write"],
    [
      {
        name: "recreated under a laptop's baseline, then edited there",
        enters: ["stale write"],
        build: recreateThenEdit,
      },
      { name: "edited on a laptop and pushed", enters: ["clean write"], build: editThenPush },
    ],
  ),
  reached: reachedOf(["stale write", "clean write"]),
  ...common,
  // Compares the server's content just before each successful write call
  // with what the laptop last synced there.
  check: (_plan, trace) => {
    const w = walk(trace);
    for (const { call, baseline } of w.writesWithBaseline) {
      if (call.op === "put" && call.mode === "create") {
        if (call.result === "ok" && call.before !== null && call.before !== call.sent) {
          return violation("call", `a create at ${call.path} replaced content it never saw`, S1, {
            actual: call.before,
            expected: null,
          });
        }
        continue;
      }
      if (call.result !== "ok") continue;
      const v = differs(
        "call",
        S1,
        call.before,
        baseline,
        `laptop${call.laptop}'s ${call.op} of ${call.path} landed on content it never synced`,
      );
      if (v) return v;
    }
    return failure(w, S1) ?? pass;
  },
  calibrations: [
    {
      name: "a successful push over content the laptop never saw",
      law: S1,
      history: { constructed: "edited on a laptop and pushed" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "call" &&
          (o.value as Call).op === "put" &&
          (o.value as { mode?: string }).mode === "cas"
            ? { ...o, value: { ...(o.value as object), before: "someone else's bytes" } }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// S2 nothing lost: every content written is live at the end, on the server
// or in a folder, or was retired by someone who had seen it.
// ---------------------------------------------------------------------------

const S2 = "S2 nothing lost";
oracleProperty({
  id: "sync-nothing-lost",
  law: {
    statement:
      "For every history, every content that a laptop or the web wrote is, once each laptop has synced twice, live on the server or in a laptop's folder, unless an actor that had seen it overwrote or deleted it.",
    authority: `${AUTH_DOC}: "Treehouse never loses a write." README: "Nothing is lost." ${DECISION}`,
    limits: LIMITS,
  },
  owns: ["server/utils/files.ts#createFileAt"],
  histories: campaign(
    ["recreated while held"],
    [
      {
        name: "recreated under a laptop's baseline, then deleted there",
        enters: ["recreated while held"],
        build: recreateThenDelete,
      },
      {
        name: "recreated under a laptop's baseline, then edited there",
        enters: ["recreated while held"],
        build: recreateThenEdit,
      },
    ],
  ),
  reached: reachedOf(["recreated while held"]),
  ...common,
  // The plan's content universe against the final server and folders, less
  // what the trace shows was retired by someone who had seen it.
  check: (_plan, trace, expected) => {
    const w = walk(trace);
    const final = w.final;
    if (!final) return violation("final", "the history never reached its end", S2);
    const live = new Set([
      ...Object.values(final.server),
      ...final.laptops.flatMap((t) => Object.values(t)),
    ]);
    const lost = expected.written.filter((t) => !live.has(t) && !w.retired.has(t));
    return (
      failure(w, S2) ??
      differs(
        "final",
        S2,
        lost,
        [],
        "written content is gone, and nobody who had seen it removed it",
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "the last write vanishes from the server and both folders",
      law: S2,
      history: { constructed: "recreated under a laptop's baseline, then edited there" },
      corrupt: (trace, plan) => {
        const last = [...plan.steps].reverse().find((s) => s.k === "write");
        if (!last || last.k !== "write") return undefined;
        const drop = (t: Tree): Tree =>
          Object.fromEntries(Object.entries(t).filter(([, v]) => v !== last.text));
        return trace.map((o) => {
          if (o.checkpoint !== "final") return o;
          const f = o.value as Final;
          return {
            ...o,
            value: { server: drop(f.server), laptops: [drop(f.laptops[0]), drop(f.laptops[1])] },
          };
        });
      },
    },
  ],
});

// ---------------------------------------------------------------------------
// S3 convergence: after the quiet phase, both folders equal the server.
// ---------------------------------------------------------------------------

const S3 = "S3 convergence";
oracleProperty({
  id: "sync-convergence",
  law: {
    statement:
      "For every history, once nothing else happens and each laptop has synced twice, each laptop's folder holds exactly the server's files, byte for byte.",
    authority: `README: "A change made in any of them shows up in the others within seconds." ${DECISION}`,
    limits: LIMITS,
  },
  owns: ["server/utils/files.ts#createFileAt"],
  histories: campaign(
    ["recreated while held"],
    [
      {
        name: "recreated while a laptop holds it and does nothing",
        enters: ["recreated while held"],
        build: recreateWhileIdle,
      },
      {
        name: "recreated and edited again while a laptop holds it and does nothing",
        enters: ["recreated while held"],
        build: recreateEditWhileIdle,
      },
    ],
  ),
  reached: reachedOf(["recreated while held"]),
  ...common,
  // Each folder against the server, at the end of the history.
  check: (_plan, trace) => {
    const w = walk(trace);
    const final = w.final;
    if (!final) return violation("final", "the history never reached its end", S3);
    return (
      failure(w, S3) ??
      differs(
        "final",
        S3,
        final.laptops[0],
        final.server,
        "laptop0's folder differs from the server",
      ) ??
      differs(
        "final",
        S3,
        final.laptops[1],
        final.server,
        "laptop1's folder differs from the server",
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a stray file left in one folder",
      law: S3,
      history: { constructed: "recreated while a laptop holds it and does nothing" },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "final") return o;
          const f = o.value as Final;
          return {
            ...o,
            value: { ...f, laptops: [f.laptops[0], { ...f.laptops[1], "stray.md": "stale" }] },
          };
        }),
    },
  ],
});

// ---------------------------------------------------------------------------
// S4 an edit beats a stale delete, both ways.
// ---------------------------------------------------------------------------

const S4 = "S4 edit beats stale delete";

// A local edit of a remotely deleted file is on the server when the sync ends;
// a remote edit of a locally deleted file is in the folder, and still on the
// server.
function editBeatsStaleDelete(s: Walk["syncs"][number], edge: Edge, path: string) {
  if (edge === "edit meets remote delete") {
    return differs(
      "syncEnd",
      S4,
      s.end.server[path] ?? null,
      s.start.local[path],
      `laptop${s.end.laptop}'s edit of ${path} was not recreated`,
    );
  }
  if (edge !== "delete meets remote edit") return undefined;
  const theirs = s.start.server[path];
  return (
    differs(
      "syncEnd",
      S4,
      s.end.local[path] ?? null,
      theirs,
      `the remote edit of ${path} did not come back to laptop${s.end.laptop}`,
    ) ??
    differs(
      "syncEnd",
      S4,
      s.end.server[path] ?? null,
      theirs,
      `the remote edit of ${path} was deleted`,
    )
  );
}
oracleProperty({
  id: "sync-edit-beats-stale-delete",
  law: {
    statement:
      "For every sync where a laptop edited a file the server has since deleted, the server holds the laptop's content at that path afterwards; and where the laptop deleted a file the server has since changed, the laptop holds the server's content afterwards and the server still does.",
    authority: `packages/cli/src/reconcile.ts header: "an edit always beats a stale delete (resurrection over loss)". ${AUTH_DOC}: "Write to a file deleted since you read it: The edit wins".`,
    limits: LIMITS,
  },
  owns: ["server/utils/files.ts#createFileAt"],
  histories: campaign(
    ["edit meets remote delete", "delete meets remote edit"],
    [
      {
        name: "a local edit meets a remote delete",
        enters: ["edit meets remote delete"],
        build: editMeetsRemoteDelete,
      },
      {
        name: "a local delete meets a remote edit",
        enters: ["delete meets remote edit"],
        build: deleteMeetsRemoteEdit,
      },
    ],
  ),
  reached: reachedOf(["edit meets remote delete", "delete meets remote edit"]),
  ...common,
  // At each sync whose start shows one of the two premises, the path's
  // content on both sides when the sync ends.
  check: (_plan, trace) => {
    const w = walk(trace);
    return atEdges(w, editBeatsStaleDelete) ?? failure(w, S4) ?? pass;
  },
  calibrations: [
    {
      name: "the remotely deleted file stays deleted over a local edit",
      law: S4,
      history: { constructed: "a local edit meets a remote delete" },
      corrupt: (trace) => {
        let seen = 0;
        const n = trace.filter(
          (o) => o.checkpoint === "syncEnd" && (o.value as SyncEnd).phase === "history",
        ).length;
        return trace.map((o) => {
          if (o.checkpoint !== "syncEnd" || (o.value as SyncEnd).phase !== "history") return o;
          if (++seen !== n) return o;
          const e = o.value as SyncEnd;
          const server = Object.fromEntries(Object.entries(e.server).filter(([p]) => p !== S));
          return { ...o, value: { ...e, server } };
        });
      },
    },
  ],
});

// ---------------------------------------------------------------------------
// S5 a delete of an untouched file reaches the other side.
// ---------------------------------------------------------------------------

const S5 = "S5 untouched deletes propagate";

// An untouched file deleted on one side is gone from the other when the sync ends.
function untouchedDeletePropagates(s: Walk["syncs"][number], edge: Edge, path: string) {
  if (edge === "untouched local delete") {
    return differs(
      "syncEnd",
      S5,
      s.end.server[path] ?? null,
      null,
      `laptop${s.end.laptop}'s delete of ${path} did not reach the server`,
    );
  }
  if (edge !== "untouched remote delete") return undefined;
  return differs(
    "syncEnd",
    S5,
    s.end.local[path] ?? null,
    null,
    `the server's delete of ${path} did not reach laptop${s.end.laptop}`,
  );
}
oracleProperty({
  id: "sync-untouched-deletes-propagate",
  law: {
    statement:
      "For every sync where a laptop deleted a file the server still holds as the laptop last synced it, the server no longer holds it afterwards; and where the server deleted a file the laptop still holds as it last synced it, the laptop no longer holds it afterwards.",
    authority: `packages/cli/src/reconcile.ts header: "deletes propagate only when the other side didn't touch the file". ${AUTH_DOC}: "Delete with the current version as the base: Deleted".`,
    limits: `${LIMITS} The mass-delete guard in packages/cli/src/sync.ts keeps local files when the server lists nothing, or when 25 or more would be deleted at once; neither happens here.`,
  },
  owns: ["server/utils/files.ts#createFileAt"],
  histories: campaign(
    ["untouched local delete", "untouched remote delete"],
    [
      {
        name: "a local delete of an untouched file",
        enters: ["untouched local delete"],
        build: untouchedLocalDelete,
      },
      {
        name: "a remote delete of an untouched file",
        enters: ["untouched remote delete"],
        build: untouchedRemoteDelete,
      },
    ],
  ),
  reached: reachedOf(["untouched local delete", "untouched remote delete"]),
  ...common,
  // At each sync whose start shows an untouched delete, the path on the other
  // side when the sync ends.
  check: (_plan, trace) => {
    const w = walk(trace);
    return atEdges(w, untouchedDeletePropagates) ?? failure(w, S5) ?? pass;
  },
  calibrations: [
    {
      name: "a local delete that never reaches the server",
      law: S5,
      history: { constructed: "a local delete of an untouched file" },
      corrupt: (trace) => {
        let seen = 0;
        const n = trace.filter(
          (o) => o.checkpoint === "syncEnd" && (o.value as SyncEnd).phase === "history",
        ).length;
        return trace.map((o) => {
          if (o.checkpoint !== "syncEnd" || (o.value as SyncEnd).phase !== "history") return o;
          if (++seen !== n) return o;
          const e = o.value as SyncEnd;
          return { ...o, value: { ...e, server: { ...e.server, [S]: "still here" } } };
        });
      },
    },
  ],
});

// ---------------------------------------------------------------------------
// S6 a sync with nothing new writes nothing.
// ---------------------------------------------------------------------------

const S6 = "S6 quiet sync is a no-op";
oracleProperty({
  id: "sync-quiet-noop",
  law: {
    statement:
      "For every history, a sync that follows the quiet phase, with nothing else happening, makes no push or delete and changes neither the laptop's folder nor the server.",
    authority: `packages/cli/src/sync.ts and README: a synced folder with nothing new has nothing to send. ${DECISION}`,
    limits: LIMITS,
  },
  owns: ["server/utils/files.ts#createFileAt"],
  histories: campaign(
    ["conflict before resync"],
    [
      {
        name: "both laptops edit the same file",
        enters: ["conflict before resync"],
        build: bothEdit,
      },
    ],
  ),
  reached: reachedOf(["conflict before resync"]),
  ...common,
  // The last sync of each laptop: its write calls, and both trees around it.
  check: (_plan, trace) => {
    const w = walk(trace);
    for (const s of w.syncs.filter((x) => x.start.phase === "again")) {
      const v =
        differs(
          "syncEnd",
          S6,
          s.end.writes,
          0,
          `laptop${s.end.laptop} pushed or deleted with nothing new`,
        ) ??
        differs(
          "syncEnd",
          S6,
          s.end.local,
          s.start.local,
          `laptop${s.end.laptop}'s folder changed with nothing new`,
        ) ??
        differs("syncEnd", S6, s.end.server, s.start.server, "the server changed with nothing new");
      if (v) return v;
    }
    return failure(w, S6) ?? pass;
  },
  calibrations: [
    {
      name: "a needless push on the last sync",
      law: S6,
      history: { constructed: "both laptops edit the same file" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "syncEnd" && (o.value as SyncEnd).phase === "again"
            ? { ...o, value: { ...(o.value as SyncEnd), writes: 1 } }
            : o,
        ),
    },
  ],
});