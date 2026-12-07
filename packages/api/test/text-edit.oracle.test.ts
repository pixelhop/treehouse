/*
 * This oracle owns what an `edit_file` call does to a file's text: the bytes
 * `applyTextEdits(body, edits, maxBytes)` returns, or the reason and edit index
 * it refuses with, plus `findInvalidEdit`, which MCP runs before the file
 * service, and `isEditableText`, the gate in front of both. It owns
 * `server/utils/textEdit.ts`.
 *
 * ```ts
 * applyTextEdits(enc("draft v1"), [{ oldString: "draft", newString: "final" }]) // → ok "final v1", 1 replacement
 * applyTextEdits(enc("aaa"), [{ oldString: "aa", newString: "b" }]) // → ambiguous, index 0: "aa" sits at two places
 * applyTextEdits(enc("aaa"), [{ oldString: "aa", newString: "b", replaceAll: true }]) // → ok "ba", 1 replacement
 * applyTextEdits(enc("x y"), [{ oldString: "x", newString: "z" }, { oldString: "q", newString: "w" }]) // → not_found, index 1, nothing applied
 * applyTextEdits(enc("price: �"), [{ oldString: "\uD800", newString: "42" }]) // → invalid_text, index 0
 * ```
 *
 * The edits run on UTF-8 bytes, not on the strings the agent sent. A string
 * holding half of a surrogate pair is not text: encoding it yields the bytes of
 * U+FFFD, so before the edit was checked for well-formed text, `"\uD800"`
 * matched every "�" the file really held, and `"\uD800"` → `"\uDC00"` passed
 * the "nothing to change" check while writing identical bytes.
 *
 * Three parts make the behaviour necessary. The *malformed check* looks at the
 * whole edit list before any text is searched, so a bad edit anywhere refuses
 * the call even when an earlier edit would not have matched. The *step* applies
 * one edit to the result of the step before: a single edit needs its oldString
 * at exactly one place, overlapping places counted, while replaceAll replaces
 * the non-overlapping places from left to right. The *size bound* is checked on
 * every step's result before it is built.
 *
 * The laws:
 * - E1, single match: for every well-formed text and edit without replaceAll,
 *   the edit applies when oldString occurs at exactly one place, overlaps
 *   counted; otherwise the call fails `not_found` (no place) or `ambiguous`
 *   with `matches` = the non-overlapping count, at least 2.
 * - E2, replaceAll: for every replaceAll edit with a match, the result replaces
 *   the non-overlapping matches from left to right; with none it is `not_found`.
 * - E3, in order, all or nothing: for every edit list, each edit applies to the
 *   result of the one before, the first that cannot apply fails the call with
 *   its 0-based index, and no partial result is returned or written back.
 * - E4, count: for every successful call, `replacements` is the sum of the
 *   places each edit replaced.
 * - E5, size: for every `maxBytes`, the call fails `too_large` at the first
 *   edit whose UTF-8 result would exceed it, and a result of exactly
 *   `maxBytes` bytes is allowed.
 * - E6, malformed edits: for every edit list, the first edit with an empty
 *   oldString (`empty_old_string`), an oldString or newString that is not
 *   well-formed UTF-16 (`invalid_text`), or an oldString whose UTF-8 bytes
 *   equal newString's (`no_change`), in that order within an edit, refuses
 *   the call before any matching, and `findInvalidEdit` names the same edit.
 * - E7, editable text: for every byte array, `isEditableText` is true exactly
 *   when the bytes are valid UTF-8 with no NUL.
 * - E8, no throw: for every editable text and edit list, `applyTextEdits`
 *   returns.
 *
 * How the oracle knows: the model decodes the text and applies each edit as a
 * plain string search, with its own surrogate scan and the platform's
 * TextEncoder for byte lengths; production searches bytes with Buffer. The
 * histories draw texts and edits from a small alphabet that forces repeats and
 * overlaps (a, aa, é, 😀, CRLF, U+FFFD, a BOM), take oldStrings from slices of
 * the text so they often match, and add NUL and lone surrogates to edit
 * strings, including the two halves of 😀 that join into a valid pair. The
 * driver calls `applyTextEdits` on every prefix of the edit list, so each step
 * is observed on its own, then on the whole list, and records the input bytes
 * afterwards. Each law compares the steps its rule decides; E7 has byte
 * histories of its own (overlong forms, encoded surrogates, split sequences).
 *
 * Limits: an edit list that cancels itself out (draft → final, final → draft)
 * succeeds; whether `edit_file` may write a NUL that makes the file binary;
 * whether a shrinking edit may land on a file already over the limit; and
 * whether `matches` should count overlapping places are not decided, so the
 * oracle checks today's documented answers for the first three by the laws
 * above and no more. The file service's versioning, rebasing, and replay are
 * outside this oracle.
 */
import fc from "fast-check";
import {
  differs,
  oracleProperty,
  pass,
  violation,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import { applyTextEdits, findInvalidEdit, isEditableText } from "../server/utils/textEdit";

const DECIDED =
  "Decision by the maintainer (GitHub pixelhop-glitch), 2026-12-07: an oldString or newString holding a lone surrogate is a malformed edit (invalid_text), refused before matching, and 'no change' means identical UTF-8 bytes.";
const MCP_DOCS = "packages/marketing/content/docs/agents/reference/mcp-server.md, edit_file";

// ---------------------------------------------------------------------------
// Histories. Text and edit strings are lists of tokens, joined in `resolve`, so
// every history goes back through the arbitrary unchanged.
// ---------------------------------------------------------------------------

/** Well-formed tokens a file's text is made of (no NUL: such a file is not editable). */
const TEXT_TOKENS = ["a", "aa", "b", "é", "😀", "\r\n", "\n", " ", "�", "﻿"] as const;
/** Edit strings may also hold NUL and lone surrogates; "\uD83D" + "\uDE00" join into 😀. */
const ODD_TOKENS = ["\0", "\uD800", "\uDBFF", "\uDC00", "\uDFFF", "\uD83D", "\uDE00"] as const;
// Mostly text, so most edits reach the search; the odd tokens stay common enough
// that every campaign draws malformed edits too.
const editToken = fc.oneof(
  { arbitrary: fc.constantFrom(...TEXT_TOKENS), weight: 6 },
  { arbitrary: fc.constantFrom(...ODD_TOKENS), weight: 1 },
);

type OldPart =
  | { from: "slice"; start: number; length: number }
  | { from: "tokens"; tokens: string[] };
interface EditHistory {
  old: OldPart;
  replacement: string[];
  replaceAll: boolean;
}
interface History {
  text: string[];
  edits: EditHistory[];
  limit: number | null;
}

const tokens = fc.array(editToken, { maxLength: 3 });
// Slices of the text make matches, repeats and overlaps common; a zero-length
// slice is the empty oldString.
const oldPart: fc.Arbitrary<OldPart> = fc.oneof(
  {
    arbitrary: fc.record({
      from: fc.constant("slice" as const),
      start: fc.nat({ max: 11 }),
      length: fc.oneof(
        { arbitrary: fc.integer({ min: 1, max: 4 }), weight: 9 },
        { arbitrary: fc.constant(0), weight: 1 },
      ),
    }),
    weight: 3,
  },
  { arbitrary: fc.record({ from: fc.constant("tokens" as const), tokens }), weight: 1 },
);
const historyArb: fc.Arbitrary<History> = fc.record({
  text: fc.array(fc.constantFrom(...TEXT_TOKENS), { maxLength: 12 }),
  edits: fc.array(fc.record({ old: oldPart, replacement: tokens, replaceAll: fc.boolean() }), {
    maxLength: 4,
  }),
  limit: fc.option(fc.integer({ min: 0, max: 120 }), { nil: null }),
});

/** The concrete call: the file's text, the edits as an agent sends them, and the bound. */
interface Plan {
  text: string;
  edits: { oldString: string; newString: string; replaceAll: boolean }[];
  maxBytes: number | undefined;
}

// An oldString taken from a slice of the text matches often, repeats included.
function resolve(h: History): Plan {
  // A slice's start wraps around the text, so a short text still yields a match.
  const oldOf = (p: OldPart) => {
    if (p.from === "tokens") return p.tokens.join("");
    const start = h.text.length === 0 ? 0 : p.start % h.text.length;
    return h.text.slice(start, start + p.length).join("");
  };
  return {
    text: h.text.join(""),
    edits: h.edits.map((e) => ({
      oldString: oldOf(e.old),
      newString: e.replacement.join(""),
      replaceAll: e.replaceAll,
    })),
    maxBytes: h.limit ?? undefined,
  };
}

const t = (...xs: string[]) => ({ from: "tokens" as const, tokens: xs });
const edit = (old: string[], replacement: string[], replaceAll = false): EditHistory => ({
  old: t(...old),
  replacement,
  replaceAll,
});
const one = (text: string[], e: EditHistory, limit: number | null = null): History => ({
  text,
  edits: [e],
  limit,
});

// Each declared state, entered by a constant history the arbitrary can draw.
const CONSTRUCTED: Record<string, History> = {
  "applied single": one(["a", " ", "b"], edit(["b"], ["é"])),
  "not found": one(["a"], edit(["b"], ["é"])),
  "ambiguous overlap": one(["a", "a", "a"], edit(["aa"], ["b"])),
  "ambiguous repeat": one(["a", " ", "a"], edit(["a"], ["b"])),
  "applied all": one(["a", " ", "a"], edit(["a"], ["b"], true)),
  "replace-all overlap": one(["aa", "a"], edit(["aa"], ["b"], true)),
  "later failure": {
    text: ["a", " ", "b"],
    edits: [edit(["a"], ["b"]), edit(["a"], ["é"])],
    limit: null,
  },
  "replacements summed": {
    text: ["a", "b"],
    edits: [edit(["a"], ["é"]), edit(["b"], ["😀"])],
    limit: null,
  },
  "too large": one(["a"], edit(["a"], ["aa", "aa", "aa"]), 3),
  "exact limit": one(["a", "b"], edit(["b"], ["aa"]), 3),
  "empty old": one(["a"], edit([], ["b"])),
  "no change": one(["a", "b"], edit(["b"], ["b"])),
  "invalid old high": one(["�"], edit(["\uD800"], ["a"])),
  "invalid old low": one(["�"], edit(["\uDFFF"], ["a"])),
  "invalid new": one(["a"], edit(["a"], ["\uD83D"])),
  "lone vs fffd": one(["b", "�"], edit(["\uD800"], ["a"])),
  "two lone surrogates": one(["a", "�", "b"], edit(["\uD800"], ["\uDC00"])),
  "fffd vs lone": one(["a", "�"], edit(["�"], ["\uDFFF"])),
};
const ALL_STATES = [
  ...Object.keys(CONSTRUCTED),
  "pair from halves",
  "no edits",
  "nul written",
  "bom",
] as const;

// ---------------------------------------------------------------------------
// Model: plain string search over the decoded text. It shares no code with
// production, which searches bytes with Buffer.
// ---------------------------------------------------------------------------

type Outcome =
  | { ok: true; bytes: string; text: string; replacements: number }
  | { ok: false; reason: string; index: number; matches?: number; limit?: number };

const encoder = new TextEncoder();
const hex = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("hex");
const utf8Length = (s: string) => encoder.encode(s).length;

/** Whether every surrogate in `s` is half of a pair: its own scan, not the platform's. */
function wellFormed(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xdc00 && c <= 0xdfff) return false;
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    }
  }
  return true;
}

/** E6: the first malformed edit, judged on the whole list before any search. */
function malformed(edits: Plan["edits"]): { reason: string; index: number } | null {
  for (const [index, e] of edits.entries()) {
    if (e.oldString === "") return { reason: "empty_old_string", index };
    if (!wellFormed(e.oldString) || !wellFormed(e.newString))
      return { reason: "invalid_text", index };
    if (hex(encoder.encode(e.oldString)) === hex(encoder.encode(e.newString)))
      return { reason: "no_change", index };
  }
  return null;
}

/** Every index where `needle` starts, overlaps included. */
function places(hay: string, needle: string): number[] {
  const out: number[] = [];
  for (let k = 0; k + needle.length <= hay.length; k++) if (hay.startsWith(needle, k)) out.push(k);
  return out;
}

/** The places a left-to-right replaceAll takes: each search resumes after the last match. */
function disjoint(at: number[], width: number): number[] {
  const out: number[] = [];
  for (const k of at) if (out.length === 0 || k >= out[out.length - 1]! + width) out.push(k);
  return out;
}

function splice(hay: string, at: number[], width: number, by: string): string {
  let out = "";
  let read = 0;
  for (const k of at) {
    out += hay.slice(read, k) + by;
    read = k + width;
  }
  return out + hay.slice(read);
}

interface StepFacts {
  /** Overlapping places of this step's oldString in the text it ran on. */
  places: number;
  /** Non-overlapping places. */
  disjoint: number;
  /** The UTF-8 size of the step's result, had it been built. */
  size: number;
}

/** The outcome of `applyTextEdits(text, edits, maxBytes)`, with the facts of each step it ran. */
function outcomeOf(
  text: string,
  edits: Plan["edits"],
  maxBytes: number | undefined,
): { outcome: Outcome; facts: StepFacts[] } {
  const bad = malformed(edits);
  if (bad) return { outcome: { ok: false, ...bad }, facts: [] };
  const facts: StepFacts[] = [];
  let current = text;
  let replacements = 0;
  for (const [index, e] of edits.entries()) {
    const at = places(current, e.oldString);
    const taken = disjoint(at, e.oldString.length);
    const replaced = e.replaceAll ? taken : at.slice(0, 1);
    const size =
      utf8Length(current) + replaced.length * (utf8Length(e.newString) - utf8Length(e.oldString));
    facts.push({ places: at.length, disjoint: taken.length, size });
    if (at.length === 0) return { outcome: { ok: false, reason: "not_found", index }, facts };
    if (!e.replaceAll && at.length > 1)
      return {
        outcome: { ok: false, reason: "ambiguous", index, matches: Math.max(taken.length, 2) },
        facts,
      };
    if (maxBytes !== undefined && size > maxBytes)
      return { outcome: { ok: false, reason: "too_large", index, limit: maxBytes }, facts };
    current = splice(current, replaced, e.oldString.length, e.newString);
    replacements += replaced.length;
  }
  return {
    outcome: { ok: true, bytes: hex(encoder.encode(current)), text: current, replacements },
    facts,
  };
}

interface Expected {
  /** Step k: the outcome of the first k + 1 edits. */
  steps: Outcome[];
  /** The facts of step k's own edit, when it reached the search. */
  facts: (StepFacts | undefined)[];
  call: Outcome;
  invalid: { reason: string; index: number } | null;
  input: string;
}

function model(plan: Plan): Expected {
  const steps: Outcome[] = [];
  const facts: (StepFacts | undefined)[] = [];
  for (let k = 0; k < plan.edits.length; k++) {
    const run = outcomeOf(plan.text, plan.edits.slice(0, k + 1), plan.maxBytes);
    steps.push(run.outcome);
    facts.push(run.facts[k]);
  }
  return {
    steps,
    facts,
    call: outcomeOf(plan.text, plan.edits, plan.maxBytes).outcome,
    invalid: malformed(plan.edits),
    input: hex(encoder.encode(plan.text)),
  };
}

// ---------------------------------------------------------------------------
// Driver: the real functions, every prefix of the list, then the whole list.
// ---------------------------------------------------------------------------

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

function observed(run: () => ReturnType<typeof applyTextEdits>): unknown {
  try {
    // Whatever the outcome claims, a body is recorded as its bytes and text,
    // so an outcome that carries one under the wrong `ok` is still data.
    const { body, ...rest } = run() as { body?: unknown } & Record<string, unknown>;
    return body instanceof Uint8Array
      ? { ...rest, bytes: hex(body), text: decoder.decode(body) }
      : { ...rest, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
  } catch (error) {
    return { threw: String(error) };
  }
}

function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void) {
  const body = encoder.encode(plan.text);
  for (let k = 0; k < plan.edits.length; k++)
    observe(
      `step ${k}`,
      observed(() => applyTextEdits(body, plan.edits.slice(0, k + 1), plan.maxBytes)),
    );
  observe(
    "call",
    observed(() => applyTextEdits(body, plan.edits, plan.maxBytes)),
  );
  try {
    const invalid = findInvalidEdit(plan.edits);
    observe("invalid", invalid ? { ...invalid } : null);
  } catch (error) {
    observe("invalid", { threw: String(error) });
  }
  observe("input", hex(body));
}

// ---------------------------------------------------------------------------
// Check: each law compares the steps its rule decides.
// ---------------------------------------------------------------------------

const at = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((o) => o.checkpoint === checkpoint)?.value;

type Law = "E1" | "E2" | "E5" | "E6";

/** The rule that decides step k, or null when an earlier edit already decided the call. */
function stepRule(plan: Plan, expected: Expected, k: number): Law | null {
  const step = expected.steps[k]!;
  if (!step.ok && step.index < k) return null;
  if (!step.ok && ["empty_old_string", "invalid_text", "no_change"].includes(step.reason))
    return "E6";
  if (!step.ok && step.reason === "too_large") return "E5";
  return plan.edits[k]!.replaceAll ? "E2" : "E1";
}

function checkSteps(law: Law) {
  return (plan: Plan, trace: ReadonlyArray<Observation>, expected: Expected): Verdict => {
    for (let k = 0; k < plan.edits.length; k++) {
      const rule = stepRule(plan, expected, k);
      // The size bound also judges every step that fits a finite bound: it must land.
      const judged =
        rule === law ||
        (law === "E5" && rule !== null && rule !== "E6" && plan.maxBytes !== undefined);
      if (!judged) continue;
      const verdict = differs(`step ${k}`, law, at(trace, `step ${k}`), expected.steps[k]);
      if (verdict) return verdict;
    }
    if (law === "E6")
      return differs("invalid", "E6", at(trace, "invalid"), expected.invalid) ?? pass;
    return pass;
  };
}

// What states a history entered, read from the plan and the model's step facts,
// never from the trace. Each table names a state and the predicate that enters it, at one of three
// scopes: one search step, one edit as the agent sent it, or the whole call.

interface StepView {
  rule: Law | null;
  step: Outcome;
  facts: StepFacts | undefined;
  edit: Plan["edits"][number];
  maxBytes: number | undefined;
}
type StateTable<T> = ReadonlyArray<readonly [string, (view: T) => boolean]>;

const searched = (v: StepView) => v.rule === "E1" || v.rule === "E2";
const ambiguousStep = (v: StepView) =>
  v.rule === "E1" && !v.step.ok && v.step.reason === "ambiguous";

/** States one search step enters, by the rule that decided it. */
const STEP_STATES: StateTable<StepView> = [
  ["applied single", (v) => v.rule === "E1" && v.step.ok],
  ["applied all", (v) => v.rule === "E2" && v.step.ok],
  [
    "replace-all overlap",
    (v) => v.rule === "E2" && v.step.ok && !!v.facts && v.facts.places > v.facts.disjoint,
  ],
  ["not found", (v) => searched(v) && !v.step.ok && v.step.reason === "not_found"],
  // "aa" in "aaa": one disjoint match, two places.
  ["ambiguous overlap", (v) => ambiguousStep(v) && v.facts?.disjoint === 1],
  ["ambiguous repeat", (v) => ambiguousStep(v) && v.facts?.disjoint !== 1],
  ["too large", (v) => v.rule === "E5"],
  ["exact limit", (v) => searched(v) && v.step.ok && v.facts?.size === v.maxBytes],
  [
    "pair from halves",
    (v) =>
      v.edit.oldString !== "" &&
      wellFormed(v.edit.oldString) &&
      v.edit.oldString.includes("\uD83D\uDE00"),
  ],
];

const lone = (s: string) => !wellFormed(s);
const LONE_HIGH = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
/** Two different strings that encode to the same UTF-8 bytes (both become U+FFFD). */
const sameBytes = (a: string, b: string) =>
  a !== b && hex(encoder.encode(a)) === hex(encoder.encode(b));

/** States one edit enters as the agent sent it, before any search. */
const EDIT_STATES: StateTable<{ edit: Plan["edits"][number]; text: string }> = [
  ["empty old", ({ edit }) => edit.oldString === ""],
  [
    "invalid old high",
    ({ edit }) => edit.oldString !== "" && lone(edit.oldString) && LONE_HIGH.test(edit.oldString),
  ],
  [
    "invalid old low",
    ({ edit }) => edit.oldString !== "" && lone(edit.oldString) && !LONE_HIGH.test(edit.oldString),
  ],
  [
    "invalid new",
    ({ edit }) => edit.oldString !== "" && !lone(edit.oldString) && lone(edit.newString),
  ],
  ["no change", ({ edit }) => edit.oldString === edit.newString && edit.oldString !== ""],
  ["lone vs fffd", ({ edit, text }) => lone(edit.oldString) && text.includes("\uFFFD")],
  [
    "two lone surrogates",
    ({ edit }) =>
      lone(edit.oldString) && lone(edit.newString) && sameBytes(edit.oldString, edit.newString),
  ],
  [
    "fffd vs lone",
    ({ edit }) =>
      !lone(edit.oldString) && lone(edit.newString) && sameBytes(edit.oldString, edit.newString),
  ],
  ["nul written", ({ edit }) => edit.newString.includes("\0")],
];

/** States the whole call enters. */
const CALL_STATES: StateTable<{ plan: Plan; call: Outcome }> = [
  ["no edits", ({ plan }) => plan.edits.length === 0],
  ["later failure", ({ plan, call }) => !call.ok && call.index >= 1 && !malformed(plan.edits)],
  [
    "replacements summed",
    ({ plan, call }) => call.ok && plan.edits.length >= 2 && call.replacements >= 2,
  ],
  ["bom", ({ plan }) => plan.text.includes("\uFEFF")],
];

function enteredBy<T>(table: StateTable<T>, view: T, into: Set<string>) {
  for (const [state, enters] of table) if (enters(view)) into.add(state);
}

/** What states a history entered, read from the plan and the model's step facts. */
function reachOf(plan: Plan, expected: Expected): string[] {
  const out = new Set<string>();
  plan.edits.forEach((edit, k) =>
    enteredBy(
      STEP_STATES,
      {
        rule: stepRule(plan, expected, k),
        step: expected.steps[k]!,
        facts: expected.facts[k],
        edit,
        maxBytes: plan.maxBytes,
      },
      out,
    ),
  );
  for (const edit of plan.edits) enteredBy(EDIT_STATES, { edit, text: plan.text }, out);
  enteredBy(CALL_STATES, { plan, call: expected.call }, out);
  return [...out];
}

/** The histories one law depends on: its declared states, each with its constructed history. */
function histories(states: readonly string[]) {
  return {
    arbitrary: historyArb,
    runs: 100,
    fixedSeeds: [1],
    states,
    measured: ALL_STATES.filter((s) => !states.includes(s)),
    constructed: states.map((name) => ({
      name,
      enters: [name],
      build: (): History => CONSTRUCTED[name]!,
    })),
  };
}

/** A corrupted copy of one checkpoint's value. */
function corrupt(checkpoint: string, change: (value: Record<string, unknown>) => unknown) {
  return (trace: ReadonlyArray<Observation>) =>
    trace.map((o) =>
      o.checkpoint === checkpoint
        ? { ...o, value: change({ ...(o.value as Record<string, unknown>) }) }
        : o,
    );
}

const common = {
  resolve,
  model,
  driver,
  reached: (plan: Plan, _trace: ReadonlyArray<Observation>, expected: Expected) =>
    reachOf(plan, expected),
};

oracleProperty({
  ...common,
  id: "edit-file/E1-single-match",
  owns: ["server/utils/textEdit.ts#applyTextEdits", "server/utils/textEdit.ts#findInvalidEdit"],
  law: {
    statement:
      "For every well-formed text and edit without replaceAll, the edit applies when oldString occurs at exactly one place, overlapping places counted; otherwise the call fails not_found (no place) or ambiguous, with matches the non-overlapping count and at least 2.",
    authority: `${MCP_DOCS} ("Without it, oldString must appear exactly once"); api/server/utils/mcp.ts EDIT_FILE_DESCRIPTION ("must match the file exactly … and exactly once"); api/test/text-edit.test.ts pins overlaps as ambiguous and matches as the non-overlapping count.`,
    limits:
      "Whether matches should count overlapping places is not decided; it is checked as the tests pin it.",
  },
  histories: histories(["applied single", "not found", "ambiguous overlap", "ambiguous repeat"]),
  check: checkSteps("E1"),
  calibrations: [
    {
      name: "single edit result off by a character",
      law: "E1",
      history: { constructed: "applied single" },
      corrupt: corrupt("step 0", (v) => ({ ...v, text: `${String(v.text)}x` })),
    },
    {
      name: "overlap taken as one match",
      law: "E1",
      history: { constructed: "ambiguous overlap" },
      corrupt: corrupt("step 0", () => ({ ok: true, replacements: 1, text: "ba", bytes: "6261" })),
    },
  ],
});

oracleProperty({
  ...common,
  id: "edit-file/E2-replace-all",
  owns: ["server/utils/textEdit.ts#applyTextEdits", "server/utils/textEdit.ts#findInvalidEdit"],
  law: {
    statement:
      "For every replaceAll edit with a match, the result replaces the non-overlapping matches from left to right; with no match the call fails not_found.",
    authority: `${MCP_DOCS} (replaceAll: "Replace every occurrence"); api/test/text-edit.test.ts replaceAll cases.`,
    limits: "None beyond the shared alphabet.",
  },
  histories: histories(["applied all", "replace-all overlap"]),
  check: checkSteps("E2"),
  calibrations: [
    {
      name: "overlapping matches replaced twice",
      law: "E2",
      history: { constructed: "replace-all overlap" },
      corrupt: corrupt("step 0", (v) => ({ ...v, replacements: 2 })),
    },
  ],
});

oracleProperty({
  ...common,
  id: "edit-file/E3-in-order-all-or-nothing",
  owns: ["server/utils/textEdit.ts#applyTextEdits", "server/utils/textEdit.ts#findInvalidEdit"],
  law: {
    statement:
      "For every edit list, each edit applies to the result of the one before, the first that cannot apply fails the whole call with its 0-based index, and no partial result is returned or written into the input.",
    authority: `${MCP_DOCS} ("Edits in a list apply in order, each to the result of the one before, and either all of them land or none do"; "editIndex counts from 0").`,
    limits:
      "An edit list that cancels itself out (draft → final, final → draft) succeeds; whether it should is not decided.",
  },
  histories: histories(["later failure"]),
  check: (_plan, trace, expected) =>
    differs("call", "E3", at(trace, "call"), expected.call) ??
    differs("input", "E3", at(trace, "input"), expected.input) ??
    pass,
  calibrations: [
    {
      name: "partial result returned",
      law: "E3",
      history: { constructed: "later failure" },
      corrupt: corrupt("call", () => ({ ok: true, replacements: 1, text: "b b", bytes: "622062" })),
    },
  ],
});

oracleProperty({
  ...common,
  id: "edit-file/E4-replacement-count",
  owns: ["server/utils/textEdit.ts#applyTextEdits", "server/utils/textEdit.ts#findInvalidEdit"],
  law: {
    statement:
      "For every successful call, replacements is the sum of the places each edit replaced.",
    authority: `${MCP_DOCS} (Edited → { ok: true, version, replacements }); api/test/text-edit.test.ts replacement counts.`,
    limits: "None.",
  },
  histories: histories(["replacements summed"]),
  check: (_plan, trace, expected) => {
    const call = at(trace, "call") as Record<string, unknown> | undefined;
    const owed = expected.call;
    return (
      differs(
        "call",
        "E4",
        { ok: call?.ok, replacements: call?.replacements },
        { ok: owed.ok, replacements: owed.ok ? owed.replacements : undefined },
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "one edit's replacements dropped",
      law: "E4",
      history: { constructed: "replacements summed" },
      corrupt: corrupt("call", (v) => ({ ...v, replacements: 1 })),
    },
  ],
});

oracleProperty({
  ...common,
  id: "edit-file/E5-size-bound",
  owns: ["server/utils/textEdit.ts#applyTextEdits", "server/utils/textEdit.ts#findInvalidEdit"],
  law: {
    statement:
      "For every maxBytes, the call fails too_large, naming the limit, at the first edit whose UTF-8 result would exceed maxBytes, and every step whose result fits, exactly maxBytes included, lands.",
    authority:
      'api/server/utils/textEdit.ts applyTextEdits doc comment ("maxBytes bounds every intermediate result, checked BEFORE it is allocated"); api/test/text-edit.test.ts ("Exactly at the limit is fine").',
    limits:
      "The public docs say an edit is refused when it 'would make the file larger than the limit', and this law refuses a batch whose intermediate step is over it; which one is right is not decided. Whether an edit that shrinks a file already over the limit should land is not decided either.",
  },
  histories: histories(["too large", "exact limit"]),
  check: checkSteps("E5"),
  calibrations: [
    {
      name: "oversized result accepted",
      law: "E5",
      history: { constructed: "too large" },
      corrupt: corrupt("step 0", () => ({
        ok: true,
        replacements: 1,
        text: "aaaaaa",
        bytes: "616161616161",
      })),
    },
    {
      name: "exact limit refused",
      law: "E5",
      history: { constructed: "exact limit" },
      corrupt: corrupt("step 0", () => ({ ok: false, reason: "too_large", index: 0, limit: 3 })),
    },
  ],
});

oracleProperty({
  ...common,
  id: "edit-file/E6-malformed-edits",
  owns: ["server/utils/textEdit.ts#applyTextEdits", "server/utils/textEdit.ts#findInvalidEdit"],
  law: {
    statement:
      "For every edit list, the first edit with an empty oldString (empty_old_string), an oldString or newString that is not well-formed UTF-16 (invalid_text), or an oldString whose UTF-8 bytes equal newString's (no_change), in that order within an edit, refuses the call before any text is searched, and findInvalidEdit names the same edit.",
    authority: `${MCP_DOCS} ("An empty oldString, and an oldString identical to its newString are hard errors"); ${DECIDED}`,
    limits:
      "A NUL byte in newString is allowed; whether edit_file should refuse it is not decided.",
  },
  histories: histories([
    "empty old",
    "no change",
    "invalid old high",
    "invalid old low",
    "invalid new",
    "lone vs fffd",
    "two lone surrogates",
    "fffd vs lone",
  ]),
  check: checkSteps("E6"),
  calibrations: [
    {
      name: "lone surrogate matched as U+FFFD",
      law: "E6",
      history: { constructed: "lone vs fffd" },
      corrupt: corrupt("step 0", () => ({ ok: true, replacements: 1, text: "ba", bytes: "6261" })),
    },
    {
      name: "findInvalidEdit misses the malformed edit",
      law: "E6",
      history: { constructed: "two lone surrogates" },
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "invalid" ? { ...o, value: null } : o)),
    },
  ],
});

oracleProperty({
  ...common,
  id: "edit-file/E8-no-throw",
  owns: ["server/utils/textEdit.ts#applyTextEdits", "server/utils/textEdit.ts#findInvalidEdit"],
  law: {
    statement: "For every editable text and edit list, applyTextEdits returns rather than throws.",
    authority: `${MCP_DOCS}: every edit_file outcome is a result or a documented error, never a crash.`,
    limits: "Whether the returned value is right is judged by the other laws.",
  },
  histories: histories(["applied single"]),
  check: (_plan, trace) => {
    const thrown = trace.find(
      (o) => typeof o.value === "object" && o.value !== null && "threw" in o.value,
    );
    return thrown
      ? violation(thrown.checkpoint, "applyTextEdits threw", "E8", {
          actual: thrown.value,
          expected: "a returned outcome",
        })
      : pass;
  },
  calibrations: [
    {
      name: "a throw",
      law: "E8",
      history: { constructed: "applied single" },
      corrupt: corrupt("call", () => ({ threw: "Error: boom" })),
    },
  ],
});

// ---------------------------------------------------------------------------
// E7 has byte histories of its own: chunks that are or are not UTF-8.
// ---------------------------------------------------------------------------

const CHUNKS: Record<string, number[]> = {
  ascii: [0x61],
  nul: [0x00],
  "e-acute": [0xc3, 0xa9],
  emoji: [0xf0, 0x9f, 0x98, 0x80],
  bom: [0xef, 0xbb, 0xbf],
  "max code point": [0xf4, 0x8f, 0xbf, 0xbf],
  ff: [0xff],
  fe: [0xfe],
  continuation: [0x80],
  "lead of 2": [0xc3],
  "lead of 3": [0xe2, 0x82],
  "encoded surrogate": [0xed, 0xa0, 0x80],
  "overlong 2": [0xc0, 0xaf],
  "overlong 3": [0xe0, 0x80, 0xaf],
  "past U+10FFFF": [0xf4, 0x90, 0x80, 0x80],
};
const VALID_CHUNKS = [
  "ascii",
  "e-acute",
  "emoji",
  "bom",
  "max code point",
  "lead of 2",
  "continuation",
];
const OTHER_CHUNKS = Object.keys(CHUNKS).filter((c) => !VALID_CHUNKS.includes(c));
// Mostly chunks that can form valid UTF-8 (a lead byte and a continuation join
// into one character), so valid texts are common and invalid ones still occur.
const chunkName = fc.oneof(
  { arbitrary: fc.constantFrom(...VALID_CHUNKS), weight: 6 },
  { arbitrary: fc.constantFrom(...OTHER_CHUNKS), weight: 1 },
);
interface Bytes {
  chunks: string[];
}
const bytesOf = (h: Bytes) => h.chunks.flatMap((c) => CHUNKS[c]!);
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Valid UTF-8 by the WHATWG decoder (not production's isUtf8), and no NUL. */
function editable(bytes: number[]): boolean {
  if (bytes.includes(0)) return false;
  try {
    strict.decode(new Uint8Array(bytes));
    return true;
  } catch {
    return false;
  }
}

const BYTE_CONSTRUCTED: Record<string, Bytes> = {
  "valid text": { chunks: ["e-acute", "bom", "emoji", "max code point"] },
  nul: { chunks: ["ascii", "nul"] },
  "invalid utf8": { chunks: ["encoded surrogate"] },
  "split sequence joined": { chunks: ["lead of 2", "continuation"] },
};

oracleProperty({
  id: "edit-file/E7-editable-text",
  owns: ["server/utils/textEdit.ts#isEditableText"],
  law: {
    statement:
      "For every byte array, isEditableText is true exactly when the bytes are valid UTF-8 and hold no NUL byte.",
    authority: `${MCP_DOCS} ("A binary file (anything that isn't valid UTF-8, or contains a null byte) is a hard error"); api/test/text-edit.test.ts isEditableText cases.`,
    limits: "Byte arrays are drawn from the chunks above, at most eight per history.",
  },
  histories: {
    arbitrary: fc.record({
      chunks: fc.array(chunkName, { maxLength: 8 }),
    }),
    runs: 100,
    fixedSeeds: [1],
    states: Object.keys(BYTE_CONSTRUCTED),
    constructed: Object.keys(BYTE_CONSTRUCTED).map((name) => ({
      name,
      enters: [name],
      build: (): Bytes => BYTE_CONSTRUCTED[name]!,
    })),
  },
  model: (h: Bytes) => editable(bytesOf(h)),
  reached: (h: Bytes, _trace, owed: boolean) => {
    const out: string[] = [];
    const bytes = bytesOf(h);
    if (owed && bytes.length > 0) out.push("valid text");
    if (bytes.includes(0)) out.push("nul");
    if (!owed && !bytes.includes(0)) out.push("invalid utf8");
    for (let i = 0; i + 1 < h.chunks.length; i++)
      if (h.chunks[i] === "lead of 2" && h.chunks[i + 1] === "continuation" && owed)
        out.push("split sequence joined");
    return [...new Set(out)];
  },
  driver: (h: Bytes, observe) => {
    try {
      observe("editable", isEditableText(new Uint8Array(bytesOf(h))));
    } catch (error) {
      observe("editable", { threw: String(error) });
    }
  },
  check: (_h, trace, owed) => differs("editable", "E7", at(trace, "editable"), owed) ?? pass,
  calibrations: [
    {
      name: "NUL accepted",
      law: "E7",
      history: { constructed: "nul" },
      corrupt: (trace) => trace.map((o) => ({ ...o, value: true })),
    },
  ],
});