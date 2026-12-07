/**
 * This oracle owns where a review comment sits in a markdown file: the span
 * `resolveNewAnchor` records when a thread is created, and the span
 * `resolveAnchor` finds for that record in a version of the file. It owns
 * `server/utils/anchoring.ts#resolveNewAnchor` and `#resolveAnchor`.
 *
 * ```ts
 * resolveNewAnchor({ quote: "deadline is Friday", kind: "range" }, "the [deadline](a.md) is Friday")
 * // → matched, span [4, 30): the whole link and what follows it
 * resolveAnchor(recordOf(created), sameFile)            // → anchored at the recorded span
 * resolveAnchor(recordOf(created), intro + sameFile)    // → anchored, shifted by intro.length
 * resolveAnchor(recordOf(created), passageReplaced)     // → not anchored
 * resolveNewAnchor({ quote: "said twice", kind: "range" }, twice) // → ambiguous, occurrences 2
 * ```
 *
 * Why would a comment created a moment ago be "outdated" on the very file it
 * was written on? Because the reader selects rendered text, the record keeps
 * raw markdown, and a raw slice that starts inside `[design doc](design.md)`
 * holds `design doc](design.md)`: no longer a link, so it no longer reads as
 * the words the reader selected, and the next resolution cannot find them.
 *
 * Three parts decide every result. The rendered text is the markdown as a
 * reader sees it: syntax dropped, a link or image shown as its label, a
 * wikilink as its alias or target, whitespace runs collapsed. The record is
 * what a thread stores (comments.ts `createThread`): the quote and up to 64
 * characters of context either side as raw markdown, plus the source span; a
 * point stores only its caret and 96 characters each side. The link rule
 * (decision by the maintainer, GitHub pixelhop-glitch, 2026-12-07) keeps
 * every record whole: a range whose edge falls inside a link, image or
 * wikilink grows to cover the whole of it, and a caret whose next character
 * is inside a link's label is placed just after that link.
 *
 * The laws. A1 pinned round trip: for every file and every selection that
 * creation matches, the recorded span is the selection's source widened by
 * the link rule, and resolving the record against the same file returns it
 * anchored there (comments.ts: "against the pinned content the anchor is
 * anchored at its own recorded span, by construction"). A2 follows unrelated
 * edits: for every edit confined to whole blocks outside the span and its
 * context, the thread stays anchored, shifted by the edit's length change
 * ("A thread follows its quoted text into new versions of the file",
 * docs/sharing/comments.md). A3 never elsewhere: when the passage and its
 * context are replaced by unrelated text, the thread is not anchored
 * (CONCEPTS.md, Outdated thread). A4 ambiguity: a quote that the rendered
 * text holds more than once is "ambiguous" with that count, and `occurrence:
 * k` picks the k-th (mcp.ts `add_comment`). A5 determinism: resolving the
 * same record against the same file gives the same answer whatever was
 * resolved in between (anchoring.ts header). A6 no throw: for every string
 * input both calls return, and every span lies inside the file.
 *
 * How the oracle knows. Files are generated from blocks of inline
 * constructs, so the model renders each one itself and knows, for every
 * rendered character, its source offset and the link that holds it. The
 * model predicts the recorded span from the selection alone; the driver
 * calls the real functions with the record shaped exactly as `createThread`
 * stores it, and observes statuses and spans.
 *
 * Limits. Plain text in the generated files holds no markdown punctuation,
 * no front matter, no tables and no wikilink headings, whose rendering the
 * model does not compute. A passage duplicated together with its context is
 * outside A2 and A3: whether the recorded offset may pick a copy is not
 * decided, so those laws cover passages the file holds once. A caret right
 * after whitespace is outside A1: a point is placed between its contexts,
 * which ignore whitespace at the join. A2 and A3 for points use insertions
 * only. A4 covers range quotes without context; point ambiguity is not
 * covered.
 */
import fc from "fast-check";
import { describe } from "vite-plus/test";
import { differs, type Observation, oracleProperty, pass, violation } from "@tanstack/oracles";
import { type AnchorRecord, resolveAnchor, resolveNewAnchor } from "../server/utils/anchoring";

// ---------------------------------------------------------------------------
// History grammar: files built from blocks of inline constructs.
// ---------------------------------------------------------------------------

// Words hold no markdown punctuation (a limit above), and include accented,
// CJK and astral characters so offsets are tested past the BMP.
const WORDS = [
  "the",
  "deadline",
  "is",
  "Friday",
  "budget",
  "café",
  "naïve",
  "report",
  "agent",
  "review",
  "plan",
  "2026",
  "日本",
  "😀",
  "ship",
  "owner",
  "launch",
  "notes",
  "x",
  "we",
  "Zorvex",
  "Quillan",
] as const;
const URLS = [
  "a.md",
  "notes/plan.md",
  "https://x.io/p",
  "img.png",
  "https://en.wikipedia.org/wiki/Set_(mathematics)",
  "https://x.io/a\\(b",
  "<notes/a(b.md>",
] as const;
// Text that edits insert: Cyrillic only, so it shares no character with WORDS
// and can never hold, or join into, a quoted passage.
const OTHER = ["жук", "щит", "юла", "ёж", "эхо", "цапля"] as const;

const INLINE_KINDS = ["text", "strong", "em", "code", "link", "image", "wiki"] as const;
const BLOCK_KINDS = ["p", "h", "li", "ol", "quote", "fence"] as const;
type InlineKind = (typeof INLINE_KINDS)[number];
type BlockKind = (typeof BLOCK_KINDS)[number];
type LinkKind = "link" | "image" | "wiki";

interface Inline {
  k: InlineKind;
  /** Words of the text, label, alt or wikilink target. */
  w: number[];
  /** Wikilink alias words; none means no alias. */
  alias: number[];
  url: number;
  /**
   * Joined to the inline before it with no space: `([plan](u))`, `x[[y]]`.
   * Honoured only next to a link, image or wikilink, and never beside
   * emphasis (an underscore inside a word is a literal underscore).
   */
  tight: boolean;
}
interface Block {
  k: BlockKind;
  inl: Inline[];
}

const wordsArb = fc.array(fc.nat({ max: WORDS.length - 1 }), { minLength: 1, maxLength: 4 });
const inlineArb: fc.Arbitrary<Inline> = fc.record({
  k: fc.constantFrom(...INLINE_KINDS),
  w: wordsArb,
  alias: fc.array(fc.nat({ max: WORDS.length - 1 }), { maxLength: 2 }),
  url: fc.nat({ max: URLS.length - 1 }),
  tight: fc.boolean(),
});
const blockArb: fc.Arbitrary<Block> = fc.record({
  k: fc.constantFrom(...BLOCK_KINDS),
  inl: fc.array(inlineArb, { minLength: 1, maxLength: 10 }),
});
const docArb = fc.array(blockArb, { minLength: 1, maxLength: 10 });

/** A selection, in the rendered text's normalized coordinates. */
interface Selection {
  kind: "range" | "point";
  /** Where it starts (taken modulo the text's length). */
  start: number;
  /** How far a range runs past its start. */
  len: number;
  /** Quote the raw markdown of whole constructs (as an agent does) instead of rendered text. */
  raw: boolean;
  /** How much context a point is given each side. */
  ctx: number;
}
const selectionArb: fc.Arbitrary<Selection> = fc.record({
  kind: fc.constantFrom("range" as const, "point" as const),
  start: fc.nat({ max: 2000 }),
  len: fc.nat({ max: 2000 }),
  raw: fc.boolean(),
  ctx: fc.nat({ max: 2000 }),
});

/** An edit of whole blocks, placed by `resolve` outside the anchor's reach. */
interface EditSpec {
  op: "insert" | "delete";
  at: number;
  words: number[];
}
const editArb: fc.Arbitrary<EditSpec> = fc.record({
  op: fc.constantFrom("insert" as const, "delete" as const),
  at: fc.nat({ max: 2000 }),
  words: fc.array(fc.nat({ max: OTHER.length - 1 }), { minLength: 1, maxLength: 6 }),
});

// ---------------------------------------------------------------------------
// The model's renderer: the rendered text of a generated file, computed
// without production. Every rendered UTF-16 unit carries its source offset,
// the link (with its kind) whose label holds it, and the source span of the
// construct it belongs to (a word, a space, or a whole link/emphasis/code
// span), which is what an agent's raw quote takes whole.
// ---------------------------------------------------------------------------

interface LinkSpan {
  s: number;
  e: number;
  kind: LinkKind;
}
interface Rendered {
  src: string;
  text: string;
  at: number[];
  link: (LinkSpan | null)[];
  token: [number, number][];
  /** Source span of each block (without the blank line between blocks). */
  blocks: [number, number][];
}

const LINKY: readonly InlineKind[] = ["link", "image", "wiki"];
/** Whether `x` follows `prev` with no space between (see Inline.tight). */
const joined = (prev: Inline, x: Inline) =>
  x.tight && (LINKY.includes(x.k) || LINKY.includes(prev.k)) && x.k !== "em" && prev.k !== "em";

function render(blocks: readonly Block[]): Rendered {
  let src = "";
  const text: string[] = [];
  const at: number[] = [];
  const link: (LinkSpan | null)[] = [];
  const token: [number, number][] = [];
  const spans: [number, number][] = [];
  const hidden = (s: string) => {
    src += s;
  };
  const shown = (s: string, l: LinkSpan | null, tok: [number, number] | null) => {
    for (let i = 0; i < s.length; i++) {
      text.push(s[i]!);
      at.push(src.length + i);
      link.push(l);
      token.push(tok ?? [src.length, src.length + s.length]);
    }
    src += s;
  };
  const words = (ws: readonly number[]) => ws.map((i) => WORDS[i]!).join(" ");
  const shownWords = (ws: readonly number[]) =>
    ws.forEach((w, i) => {
      if (i > 0) shown(" ", null, null);
      shown(WORDS[w]!, null, null);
    });
  // A delimited construct: the delimiters are hidden, the inside is shown,
  // and the whole construct is one token.
  const wrapped = (open: string, inside: string, close: string, kind: LinkKind | null) => {
    const s = src.length;
    const span: [number, number] = [s, s + open.length + inside.length + close.length];
    const l = kind ? { s: span[0], e: span[1], kind } : null;
    hidden(open);
    shown(inside, l, span);
    hidden(close);
  };
  const inline = (x: Inline) => {
    const label = words(x.w);
    switch (x.k) {
      case "text":
        return shownWords(x.w);
      case "strong":
        return wrapped("**", label, "**", null);
      case "em":
        return wrapped("_", label, "_", null);
      case "code":
        return wrapped("`", label, "`", null);
      case "link":
        return wrapped("[", label, `](${URLS[x.url]})`, "link");
      case "image":
        return wrapped("![", label, `](${URLS[x.url]})`, "image");
      case "wiki":
        // A wikilink shows its alias when it has one, else its target.
        return x.alias.length > 0
          ? wrapped(`[[${label}|`, words(x.alias), "]]", "wiki")
          : wrapped("[[", label, "]]", "wiki");
    }
  };
  blocks.forEach((b, bi) => {
    const last = bi === blocks.length - 1;
    const start = src.length;
    if (b.k === "fence") {
      // A fence line vanishes with its newline; the code between is shown as written.
      hidden("```\n");
      const from = text.length;
      b.inl.forEach((x, i) => {
        if (i > 0) shown(" ", null, null);
        shownWords(x.w);
      });
      shown("\n", null, null);
      hidden("```");
      // An agent quoting a code block's raw markdown quotes the whole block.
      for (let i = from; i < text.length; i++) token[i] = [start, src.length];
      spans.push([start, src.length]);
      if (!last) {
        hidden("\n");
        shown("\n", null, null);
      }
      return;
    }
    hidden({ p: "", h: "# ", li: "- ", ol: "1. ", quote: "> " }[b.k]);
    b.inl.forEach((x, i) => {
      if (i > 0 && !joined(b.inl[i - 1]!, x)) shown(" ", null, null);
      inline(x);
    });
    spans.push([start, src.length]);
    if (!last) shown("\n\n", null, null);
  });
  // Each shown separator character is its own token.
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i]!)) token[i] = [at[i]!, at[i]! + 1];
  }
  return { src, text: text.join(""), at, link, token, blocks: spans };
}

/** The rendered text with whitespace runs collapsed, and where each unit came from. */
interface Norm {
  text: string;
  /** Rendered index of each normalized unit (a collapsed run maps to its first unit). */
  first: number[];
}
function normalize(rendered: string): Norm {
  const out: string[] = [];
  const first: number[] = [];
  for (let i = 0; i < rendered.length;) {
    if (/\s/.test(rendered[i]!)) {
      let j = i + 1;
      while (j < rendered.length && /\s/.test(rendered[j]!)) j++;
      out.push(" ");
      first.push(i);
      i = j;
    } else {
      out.push(rendered[i]!);
      first.push(i);
      i++;
    }
  }
  return { text: out.join(""), first };
}

const isLow = (s: string, i: number) => {
  const c = s.charCodeAt(i);
  return c >= 0xdc00 && c <= 0xdfff;
};

/** Every start of `needle` in `hay`, overlapping ones included. */
function occurrences(hay: string, needle: string): number[] {
  const out: number[] = [];
  if (!needle) return out;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) out.push(i);
  return out;
}

// ---------------------------------------------------------------------------
// The model's rules. Each is one sentence of a law.
// ---------------------------------------------------------------------------

/**
 * The recorded source span of normalized selection [ns, ne): from the source
 * of its first character to just past its last, widened by the link rule to
 * the whole of any link, image or wikilink an edge falls inside.
 */
function rangeSpan(r: Rendered, n: Norm, ns: number, ne: number): [number, number] {
  const a = n.first[ns]!;
  const b = n.first[ne - 1]!;
  let s = r.at[a]!;
  let e = r.at[b]! + 1;
  const la = r.link[a];
  const lb = r.link[b];
  if (la) s = Math.min(s, la.s);
  if (lb) e = Math.max(e, lb.e);
  return [s, e];
}

/**
 * The recorded source offset of a caret before normalized index c: the
 * source of the next character, or the end of the file. When that character
 * is in a link's label: just before the link if it is the label's first,
 * else where the caret after the link's last character goes.
 */
function caretSource(r: Rendered, n: Norm, c: number): number {
  if (c >= n.text.length) return r.src.length;
  const u = n.first[c]!;
  const l = r.link[u];
  if (!l) return r.at[u]!;
  if (!(u > 0 && r.link[u - 1] === l)) return l.s;
  let next = c + 1;
  while (next < n.text.length && r.link[n.first[next]!] === l) next++;
  return caretSource(r, n, next);
}

/** Carets a point's two contexts identify: the before-text ends there and the after-text follows, a space apart at most. */
function caretsFor(n: Norm, before: string, after: string): number[] {
  const cb = before.trim();
  const ca = after.trim();
  const out: number[] = [];
  for (let x = 0; x <= n.text.length; x++) {
    if (cb) {
      if (x < cb.length || n.text.slice(x - cb.length, x) !== cb) continue;
      const follows =
        n.text.startsWith(ca, x) || (n.text[x] === " " && n.text.startsWith(ca, x + 1));
      if (ca && !follows) continue;
    } else if (!n.text.startsWith(ca, x)) continue;
    out.push(x);
  }
  return out;
}

// ---------------------------------------------------------------------------
// From a history to a plan: legal selections and edits (resolve).
// ---------------------------------------------------------------------------

interface Created {
  input: {
    quote: string;
    contextBefore?: string;
    contextAfter?: string;
    occurrence?: number;
    kind: "range" | "point";
  };
  /** The normalized selection: [ns, ne) for a range, the caret at ns for a point. */
  ns: number;
  ne: number;
}

/**
 * Below this many normalized characters a quote carries no evidence on its
 * own: with no context it is never anchored (anchoring.ts, MIN_QUOTE_LEN:
 * "either their context carries them or they go outdated").
 */
const MIN_QUOTE = 8;

/** Whether index i is a space or the second half of an emoji: no selection starts there. */
const blank = (n: Norm, i: number) => n.text[i] === " " || isLow(n.text, i);

/** The first index at or after i where a selection may start (the end if none). */
function startAt(n: Norm, i: number): number {
  let j = i;
  while (j < n.text.length && blank(n, j)) j++;
  return j;
}

/** End index `to` moved past the second half of an emoji, so no character is split. */
function wholeChar(n: Norm, to: number): number {
  let e = to;
  while (e < n.text.length && isLow(n.text, e)) e++;
  return e;
}

/** [from, to) with its trailing spaces dropped, keeping at least one character. */
function trimEnd(n: Norm, from: number, to: number): number {
  let e = to;
  while (e > from + 1 && n.text[e - 1] === " ") e--;
  return e;
}

/** A quote and the normalized span [qs, qe) it covers. */
interface Quoted {
  quote: string;
  qs: number;
  qe: number;
}

/** An agent quotes raw markdown of whole constructs: [ns, ne) widened to whole tokens. */
function rawQuote(r: Rendered, n: Norm, ns: number, ne: number): Quoted {
  const ts = r.token[n.first[ns]!]![0];
  const te = r.token[n.first[ne - 1]!]![1];
  const qs = n.first.findIndex((u) => r.at[u]! >= ts);
  const end = n.first.findIndex((u) => r.at[u]! >= te);
  return { quote: r.src.slice(ts, te), qs, qe: trimEnd(n, qs, end === -1 ? n.text.length : end) };
}

/** The quote a selection [ns, ne) gives: its rendered text, or raw markdown when `raw`. */
function quoteOf(r: Rendered, n: Norm, sel: Selection, ns: number, ne: number): Quoted {
  return sel.raw ? rawQuote(r, n, ns, ne) : { quote: n.text.slice(ns, ne), qs: ns, qe: ne };
}

/** A quote at least MIN_QUOTE long that the rendered text holds exactly once. */
const qualifies = (n: Norm, q: Quoted) =>
  q.qe - q.qs >= MIN_QUOTE && occurrences(n.text, n.text.slice(q.qs, q.qe)).length === 1;

/**
 * One growth step of a selection [ns, hi): the end moves right; once it is at
 * the end of the text, the start moves left to the previous character. Null
 * when the selection is already the whole text.
 */
function grow(n: Norm, ns: number, hi: number): [number, number] | null {
  if (hi < n.text.length) return [ns, hi + 1];
  if (ns === 0) return null;
  let s = ns - 1;
  while (s > 0 && blank(n, s)) s--;
  return [s, hi];
}

/**
 * A range the file holds once: start at a character, not a space or half an
 * emoji; run `len`; widen a raw quote to whole constructs; then grow until
 * the rendered text holds it exactly once and it is at least MIN_QUOTE long
 * (the whole text always qualifies).
 */
function pickRange(r: Rendered, n: Norm, sel: Selection): Created {
  const L = n.text.length;
  let ns = startAt(n, sel.start % L);
  if (ns >= L) ns = 0;
  // `hi` only grows; the selection is it trimmed of trailing spaces, so growth always progresses.
  let hi = Math.min(L, ns + 1 + (sel.len % 60));
  for (;;) {
    hi = wholeChar(n, hi);
    const q = quoteOf(r, n, sel, ns, trimEnd(n, ns, hi));
    const next = qualifies(n, q) ? null : grow(n, ns, hi);
    if (!next) return { input: { quote: q.quote, kind: "range" }, ns: q.qs, ne: q.qe };
    [ns, hi] = next;
  }
}

/** The rendered characters whose source lies in [from, to), normalized. */
function visible(r: Rendered, from: number, to: number): string {
  let out = "";
  for (let i = 0; i < r.text.length; i++) if (r.at[i]! >= from && r.at[i]! < to) out += r.text[i];
  return normalize(out).text;
}

/** Characters of source a point stores each side (comments.ts, POINT_CONTEXT_CHARS). */
const POINT_STORED = 96;

/**
 * A stored context's source window: [from, to) with each edge grown out of
 * any link it cuts, so half a link is never stored (the link rule).
 */
function wholeWindow(r: Rendered, from: number, to: number): [number, number] {
  let a = from;
  let b = to;
  for (const l of r.link) {
    if (!l) continue;
    if (l.s < a && a < l.e) a = l.s;
    if (l.s < b && b < l.e) b = l.e;
  }
  return [a, b];
}

/** The visible text a point at source s stores before and after it. */
function storedSides(r: Rendered, s: number): [string, string] {
  return [
    visible(r, wholeWindow(r, s - POINT_STORED, s)[0], s),
    visible(r, s, wholeWindow(r, s, s + POINT_STORED)[1]),
  ];
}

/**
 * A caret not right after whitespace whose stored surroundings (96 source
 * characters each side) occur once, given contexts of `ctx` characters each
 * side grown until they identify it. Periodic text where no caret's stored
 * surroundings are unique (the duplicated-passage limit) gets a range.
 */
function pickPoint(r: Rendered, n: Norm, sel: Selection): Created {
  const L = n.text.length;
  for (let k = 0; k <= L; k++) {
    let c = (sel.start + k) % (L + 1);
    if (c < L && isLow(n.text, c)) c--;
    if (c > 0 && n.text[c - 1] === " ") c--;
    const created = pointAt(n, c, sel.ctx);
    const s = caretSource(r, n, c);
    // The normalized caret the stored record names: where source s begins.
    let at = n.first.findIndex((u) => r.at[u]! >= s);
    if (at === -1) at = L;
    const found = caretsFor(n, ...storedSides(r, s));
    if (found.length === 1 && found[0] === at) return created;
  }
  return pickRange(r, n, { ...sel, kind: "range" });
}

function pointAt(n: Norm, c: number, ctx: number): Created {
  const L = n.text.length;
  for (let k = 6 + (ctx % 30); ; k++) {
    let b = Math.max(0, c - k);
    if (isLow(n.text, b)) b++;
    let e = Math.min(L, c + k);
    if (e < L && isLow(n.text, e)) e++;
    const before = n.text.slice(b, c);
    const after = n.text.slice(c, e);
    if ((before.trim() || after.trim()) && caretsFor(n, before, after).length === 1) {
      return {
        input: { quote: "", contextBefore: before, contextAfter: after, kind: "point" },
        ns: c,
        ne: c,
      };
    }
    if (b === 0 && e === L) {
      return {
        input: { quote: "", contextBefore: before, contextAfter: after, kind: "point" },
        ns: c,
        ne: c,
      };
    }
  }
}

function pick(r: Rendered, n: Norm, sel: Selection): Created {
  return sel.kind === "range" ? pickRange(r, n, sel) : pickPoint(r, n, sel);
}

/**
 * A range whose recorded quote is shorter than MIN_QUOTE. Ranges grow to
 * MIN_QUOTE unless they are the whole text, so a short one has nothing on
 * either side: its stored context is empty and it is owed "outdated".
 */
function shortQuote(r: Rendered, n: Norm, c: Created): boolean {
  if (c.input.kind === "point") return false;
  const [s, e] = rangeSpan(r, n, c.ns, c.ne);
  const inside = n.first.filter((u) => r.at[u]! >= s && r.at[u]! < e).length;
  return inside < MIN_QUOTE;
}

/** The recorded span the model predicts for a selection. */
function expectedSpan(r: Rendered, n: Norm, c: Created): [number, number] {
  if (c.input.kind === "point") {
    const s = caretSource(r, n, c.ns);
    return [s, s];
  }
  return rangeSpan(r, n, c.ns, c.ne);
}

// ---------------------------------------------------------------------------
// The driver's shared steps: create as the API does, store the record as
// createThread does (comments.ts, the `fields` built from a matched
// CreateMatch), then resolve it.
// ---------------------------------------------------------------------------

interface Outcome {
  status: string;
  start: number | null;
  end: number | null;
}

function create(
  c: Created,
  src: string,
): { outcome: Outcome & { occurrences: number | null }; record: AnchorRecord | null } {
  const m = resolveNewAnchor(c.input, src);
  const outcome = {
    status: m.status,
    start: m.start ?? null,
    end: m.end ?? null,
    occurrences: m.occurrences ?? null,
  };
  if (m.status !== "matched") return { outcome, record: null };
  return {
    outcome,
    record: {
      kind: c.input.kind,
      quote: m.quote ?? "",
      contextBefore: m.contextBefore ?? "",
      contextAfter: m.contextAfter ?? "",
      sourceStart: m.start!,
      sourceEnd: m.end!,
    },
  };
}

function resolved(record: AnchorRecord, src: string): Outcome {
  const r = resolveAnchor(record, src, "h");
  return { status: r.status, start: r.start ?? null, end: r.end ?? null };
}

/** A driver step that records a production error as an observation, never as a test crash. */
function guarded(observe: (checkpoint: string, value: unknown) => void, run: () => void) {
  try {
    run();
  } catch (error) {
    observe("error", String(error));
  }
}

const noError = (trace: ReadonlyArray<Observation>, law: string) => {
  const e = trace.find((o) => o.checkpoint === "error");
  return e
    ? violation("error", `production threw: ${String(e.value)}`, law, {
        actual: e.value,
        expected: "no error",
      })
    : undefined;
};

const value = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((o) => o.checkpoint === checkpoint)?.value;

/** Replace one checkpoint's value in a trace: the calibrations' wrong answers. */
const corrupt =
  (checkpoint: string, change: (v: Outcome) => Outcome) => (trace: ReadonlyArray<Observation>) =>
    trace.map((o) =>
      o.checkpoint === checkpoint ? { ...o, value: change(o.value as Outcome) } : o,
    );

// Selections the constructed histories use, found by their text.
function selectText(blocks: Block[], from: string, to: string): Selection {
  const n = normalize(render(blocks).text);
  const s = n.text.indexOf(from);
  const e = n.text.indexOf(to, s) + to.length;
  return { kind: "range", start: s, len: e - s - 1, raw: false, ctx: 0 };
}
function caretText(blocks: Block[], before: string): Selection {
  const n = normalize(render(blocks).text);
  return {
    kind: "point",
    start: n.text.indexOf(before) + before.length,
    len: 0,
    raw: false,
    ctx: 10,
  };
}

const W = (...ws: (typeof WORDS)[number][]) => ws.map((w) => WORDS.indexOf(w));
const t = (...ws: (typeof WORDS)[number][]): Inline => ({
  k: "text",
  w: W(...ws),
  alias: [],
  url: 0,
  tight: false,
});
const lk = (k: "link" | "image", url: number, ...ws: (typeof WORDS)[number][]): Inline => ({
  k,
  w: W(...ws),
  alias: [],
  url,
  tight: false,
});
const wk = (target: (typeof WORDS)[number][], alias: (typeof WORDS)[number][]): Inline => ({
  k: "wiki",
  w: W(...target),
  alias: W(...alias),
  url: 0,
  tight: false,
});
/** The same inline, joined to the one before it with no space. */
const tight = (x: Inline): Inline => ({ ...x, tight: true });
// A block kind from the generated base, so constructed files vary; a fence
// would turn its links into code, so it becomes a paragraph.
const kindFrom = (base: { blocks: Block[] }): BlockKind => {
  const k = base.blocks[0]!.k;
  return k === "fence" ? "p" : k;
};

/** One paragraph holding a markdown link, an image, a wikilink and plain text, every word once. */
const linkBlock = (base: { blocks: Block[] }): Block[] => [
  {
    k: kindFrom(base),
    inl: [
      t("we", "ship"),
      lk("link", base.blocks[0]!.inl[0]!.url, "the", "deadline"),
      t("is", "Friday"),
      lk("image", 3, "budget", "café"),
      t("naïve"),
      wk(["review"], ["owner", "notes"]),
      t("launch", "2026"),
      lk("link", 0, "Zorvex", "plan"),
      lk("link", 1, "Quillan", "日本"),
      t("😀", "agent"),
    ],
  },
];

// ---------------------------------------------------------------------------
// A1 pinned round trip.
// ---------------------------------------------------------------------------

interface A1History {
  blocks: Block[];
  sel: Selection;
}
interface A1Plan {
  /** The history's blocks, less any code block the plan would cut (below). */
  blocks: Block[];
  r: Rendered;
  n: Norm;
  c: Created;
}

/** Characters of source a range stores each side (anchoring.ts, RANGE_CONTEXT_CHARS). */
const RANGE_STORED = 64;

/**
 * The code blocks a plan cuts: its quote or a stored context takes in the
 * closing fence line without the opening one. Read on its own, that line
 * opens a fence, so what follows it would project as code (the limit).
 */
function cutFences(blocks: readonly Block[], r: Rendered, n: Norm, c: Created): number[] {
  const [s, e] = expectedSpan(r, n, c);
  const chars = c.input.kind === "point" ? POINT_STORED : RANGE_STORED;
  const windows: [number, number][] = [
    [wholeWindow(r, s - chars, s)[0], s],
    [s, e],
    [e, wholeWindow(r, e, e + chars)[1]],
  ];
  const out: number[] = [];
  blocks.forEach((b, i) => {
    if (b.k !== "fence") return;
    const [bs, be] = r.blocks[i]!;
    const cut = windows.some(([a, z]) => a < be && be - 3 < z && !(a <= bs && bs + 4 <= z));
    if (cut) out.push(i);
  });
  return out;
}

const resolveA1 = (h: A1History): A1Plan => {
  let blocks = h.blocks;
  for (;;) {
    const r = render(blocks);
    const n = normalize(r.text);
    const c = pick(r, n, h.sel);
    const cut = cutFences(blocks, r, n, c);
    if (cut.length === 0) return { blocks, r, n, c };
    blocks = blocks.map((b, i) => (cut.includes(i) ? { ...b, k: "p" } : b));
  }
};

/** Which link edge cases a plan's selection meets: reach is a predicate over the plan. */
function edgeStates(p: A1Plan): string[] {
  const own = p.c.input.kind === "point" ? pointStates(p) : rangeStates(p);
  return [...own, ...contextStates(p)];
}

/** A caret's states: whether its next character is in a link's label, and where it goes. */
function pointStates({ r, n, c }: A1Plan): string[] {
  const u = c.ns < n.text.length ? n.first[c.ns]! : -1;
  const l = u >= 0 ? (r.link[u] ?? null) : null;
  if (l && !(u > 0 && r.link[u - 1] === l)) return ["point at a link's start"];
  return [l ? `point inside ${l.kind}` : "point", ...caretMoves(r, n, c.ns, l)];
}

/**
 * Inside a label, the caret goes where the next character after the link is:
 * past any markup hidden right after the link, right at the link's end when
 * text is joined to it, or to the end of the file.
 */
function caretMoves(r: Rendered, n: Norm, c: number, l: LinkSpan | null): string[] {
  const at = caretSource(r, n, c);
  const out: string[] = [];
  if (l && at > l.e) out.push("caret moves past hidden markup");
  if (at === r.src.length) out.push("caret at the end of the file");
  if (l && at === l.e && r.at.includes(at)) out.push("text joined after a link");
  return out;
}

/** A range's states: which links its edges fall inside, a raw quote, an edge touching a link. */
function rangeStates({ r, n, c }: A1Plan): string[] {
  const out = linkEdges(r.link[n.first[c.ns]!] ?? null, r.link[n.first[c.ne - 1]!] ?? null);
  if (c.input.quote !== n.text.slice(c.ns, c.ne)) out.push("raw quote");
  if (out.length === 0) out.push("no link edge");
  if (touchesLink(r, n, c)) out.push("edge touches a link");
  return out;
}

/** The links a range's first and last characters sit inside. */
function linkEdges(la: LinkSpan | null, lb: LinkSpan | null): string[] {
  const out: string[] = [];
  if (la) out.push(`start inside ${la.kind}`);
  if (lb) out.push(`end inside ${lb.kind}`);
  if (la && lb && la !== lb) out.push("across two links");
  return out;
}

/** Whether a range starts right at a link's end or ends right at a link's start. */
function touchesLink(r: Rendered, n: Norm, c: Created): boolean {
  const [s, e] = rangeSpan(r, n, c.ns, c.ne);
  return r.link.some((l) => l !== null && (l.e === s || l.s === e));
}

/** Whether a stored context's raw window would end inside a link (the link rule grows it). */
function contextStates({ r, n, c }: A1Plan): string[] {
  const [s, e] = expectedSpan(r, n, c);
  const chars = c.input.kind === "point" ? POINT_STORED : RANGE_STORED;
  const cuts =
    wholeWindow(r, s - chars, s)[0] !== s - chars || wholeWindow(r, e, e + chars)[1] !== e + chars;
  return cuts ? ["context cuts a link"] : [];
}

const A1_STATES = [
  "start inside link",
  "end inside link",
  "start inside image",
  "end inside wiki",
  "across two links",
  "raw quote",
  "point inside link",
  "point inside wiki",
  "point",
  "context cuts a link",
  "edge touches a link",
  "point at a link's start",
  "caret moves past hidden markup",
  "caret at the end of the file",
  "text joined after a link",
];

describe("anchoring oracle", () => {
  oracleProperty({
    id: "anchoring/A1-pinned-round-trip",
    law: {
      statement:
        "For every markdown file and every selection that creation matches, the recorded span is the selection's source widened by the link rule (a range edge inside a link, image or wikilink takes the whole of it; a caret before a label's first character sits just before the link, one further into the label where a caret after the link's last character does; a stored context never ends inside a link), its stored context is the 64 source characters each side of a range (96 for a point) grown out of any link they cut, and resolving that record against the same file returns it anchored at exactly that span — except a quote under 8 characters with no text either side, which resolves outdated.",
      authority:
        "comments.ts createThread: 'against the pinned content the anchor is anchored at its own recorded span, by construction'; anchoring.ts MIN_QUOTE_LEN: short quotes 'either their context carries them or they go outdated'; the link rule: decision by the maintainer (GitHub pixelhop-glitch), 2026-12-07.",
      limits:
        "Generated plain text holds no markdown punctuation; no front matter, tables or wikilink headings. Carets right after whitespace, and carets whose stored 96-character surroundings occur twice (periodic text: the duplicated-passage question, F5), are not covered. A quote or stored context that takes in a code block's closing fence line without its opening one is not covered: that block is made a paragraph (a known defect: the line reads as an opening fence when the fragment is projected alone).",
    },
    owns: ["server/utils/anchoring.ts#resolveNewAnchor", "server/utils/anchoring.ts#resolveAnchor"],
    histories: {
      arbitrary: fc.record({ blocks: docArb, sel: selectionArb }),
      runs: 100,
      fixedSeeds: [1],
      states: A1_STATES,
      measured: ["no link edge", "start inside wiki", "end inside image", "point inside image"],
      constructed: [
        {
          name: "selection ends inside a link label",
          enters: ["end inside link"],
          build: (base): A1History => {
            const blocks = linkBlock(base);
            return { blocks, sel: selectText(blocks, "ship", "dead") };
          },
        },
        {
          name: "selection starts inside a link label",
          enters: ["start inside link"],
          build: (base): A1History => {
            const blocks = linkBlock(base);
            return { blocks, sel: selectText(blocks, "deadline", "Friday") };
          },
        },
        {
          name: "selection starts inside an image alt",
          enters: ["start inside image"],
          build: (base): A1History => {
            const blocks = linkBlock(base);
            return { blocks, sel: selectText(blocks, "café", "naïve") };
          },
        },
        {
          name: "selection ends inside a wikilink alias",
          enters: ["end inside wiki"],
          build: (base): A1History => {
            const blocks = linkBlock(base);
            return { blocks, sel: selectText(blocks, "naïve", "owner") };
          },
        },
        {
          name: "selection runs from one link label into the next",
          enters: ["across two links"],
          build: (base): A1History => {
            const blocks = linkBlock(base);
            return { blocks, sel: selectText(blocks, "plan", "Quillan") };
          },
        },
        {
          name: "agent quotes whole constructs as raw markdown",
          enters: ["raw quote"],
          build: (base): A1History => {
            const blocks = linkBlock(base);
            return { blocks, sel: { ...selectText(blocks, "deadline", "café"), raw: true } };
          },
        },
        {
          name: "caret inside a link label",
          enters: ["point inside link"],
          build: (base): A1History => {
            const blocks = linkBlock(base);
            return { blocks, sel: caretText(blocks, "the dead") };
          },
        },
        {
          name: "caret inside a wikilink alias",
          enters: ["point inside wiki"],
          build: (base): A1History => {
            const blocks = linkBlock(base);
            return { blocks, sel: caretText(blocks, "owner no") };
          },
        },
        {
          // `([plan](u))`-style text: the selection starts right after one
          // link and ends right before an image, with no space either side,
          // so neither may be taken in.
          name: "selection touches a link on both sides",
          enters: ["edge touches a link"],
          build: (base): A1History => {
            const blocks: Block[] = [
              {
                k: kindFrom(base),
                inl: [
                  t("we", "ship"),
                  tight(lk("link", 0, "Zorvex", "plan")),
                  tight(t("Quillan", "launch", "owner", "notes")),
                  tight(lk("image", 3, "budget", "café")),
                  t("agent"),
                ],
              },
            ];
            return { blocks, sel: selectText(blocks, "Quillan", "notes") };
          },
        },
        {
          // A caret right before a link's label, the link joined to the word
          // before it: the caret is at the link's edge already.
          name: "caret right before a link",
          enters: ["point at a link's start"],
          build: (base): A1History => {
            const blocks: Block[] = [
              {
                k: kindFrom(base),
                inl: [
                  t("we", "ship"),
                  tight(lk("link", 0, "Zorvex", "plan")),
                  tight(wk(["review"], ["owner"])),
                  t("agent"),
                ],
              },
            ];
            return { blocks, sel: caretText(blocks, "we ship") };
          },
        },
        {
          // Two links side by side: a caret inside the first goes after it,
          // which is also right before the second.
          name: "caret inside the first of two joined links",
          enters: ["point inside link"],
          build: (base): A1History => {
            const blocks: Block[] = [
              {
                k: kindFrom(base),
                inl: [
                  t("we", "ship"),
                  lk("link", 0, "Zorvex", "plan"),
                  tight(wk(["review"], ["owner"])),
                  t("agent"),
                ],
              },
            ];
            return { blocks, sel: caretText(blocks, "Zorvex pl") };
          },
        },
        {
          // A link followed straight by bold text: the caret leaves the label
          // for where the next visible character is, after the hidden `**`.
          name: "caret inside a link followed by bold text",
          enters: ["point inside link", "caret moves past hidden markup"],
          build: (base): A1History => {
            const bold: Inline = { k: "strong", w: W("Quillan"), alias: [], url: 0, tight: true };
            const blocks: Block[] = [
              {
                k: kindFrom(base),
                inl: [t("we", "ship"), lk("link", 0, "Zorvex", "plan"), bold, t("agent")],
              },
            ];
            return { blocks, sel: caretText(blocks, "Zorvex pl") };
          },
        },
        {
          // `[Zorvex plan](a.md)Quillan`: the first character after the link
          // is right at its end, so a caret from the label goes exactly there.
          name: "caret inside a link followed straight by text",
          enters: ["point inside link", "text joined after a link"],
          build: (base): A1History => {
            const blocks: Block[] = [
              {
                k: kindFrom(base),
                inl: [
                  t("we", "ship"),
                  lk("link", 0, "Zorvex", "plan"),
                  tight(t("Quillan", "agent")),
                ],
              },
            ];
            return { blocks, sel: caretText(blocks, "Zorvex pl") };
          },
        },
        {
          // The file ends with a link: a caret from its label goes to the end.
          name: "caret inside a link that ends the file",
          enters: ["point inside link", "caret at the end of the file"],
          build: (base): A1History => {
            const blocks: Block[] = [
              {
                k: kindFrom(base),
                inl: [t("we", "ship", "the", "deadline"), lk("link", 0, "Zorvex", "plan")],
              },
            ];
            return { blocks, sel: caretText(blocks, "Zorvex pl") };
          },
        },
        {
          // A caret at the start of a file: its context after is all it
          // stores, and 96 characters on, that window ends inside a link.
          name: "a stored context ends inside a link",
          enters: ["point", "context cuts a link"],
          build: (base): A1History => {
            const k = kindFrom(base);
            const words = ["review", "owner", "launch", "notes", "2026", "日本", "x"] as const;
            const inl: Inline[] = [
              t("we", "ship", "the", "deadline"),
              t("is", "Friday", "budget", "café"),
              t("naïve", "report", "agent"),
            ];
            for (const w of words) {
              if (render([{ k, inl: [...inl, t(w)] }]).src.length > 90) break;
              inl.push(t(w));
            }
            const blocks: Block[] = [{ k, inl: [...inl, lk("link", 2, "Zorvex", "plan")] }];
            return { blocks, sel: { kind: "point", start: 0, len: 0, raw: false, ctx: 10 } };
          },
        },
      ],
    },
    resolve: resolveA1,
    reached: (plan) => edgeStates(plan),
    // The selection's recorded span, and the same span anchored on the same file.
    model: (p) => {
      const [start, end] = expectedSpan(p.r, p.n, p.c);
      const chars = p.c.input.kind === "point" ? POINT_STORED : RANGE_STORED;
      const [from] = wholeWindow(p.r, Math.max(0, start - chars), start);
      const [, to] = wholeWindow(p.r, end, Math.min(p.r.src.length, end + chars));
      const stored = {
        contextBefore: p.r.src.slice(from, start),
        contextAfter: p.r.src.slice(end, to),
      };
      const resolved = shortQuote(p.r, p.n, p.c)
        ? { status: "outdated", start: null, end: null }
        : { status: "anchored", start, end };
      return { created: { status: "matched", start, end, ...stored }, resolved };
    },
    driver: (p, observe) => {
      guarded(observe, () => {
        const { outcome, record } = create(p.c, p.r.src);
        observe("created", {
          status: outcome.status,
          start: outcome.start,
          end: outcome.end,
          contextBefore: record?.contextBefore ?? null,
          contextAfter: record?.contextAfter ?? null,
        });
        if (record) observe("resolved", resolved(record, p.r.src));
      });
    },
    check: (_p, trace, expected) =>
      noError(trace, "A1 pinned round trip") ??
      differs("created", "A1 pinned round trip", value(trace, "created"), expected.created) ??
      differs("resolved", "A1 pinned round trip", value(trace, "resolved"), expected.resolved) ??
      pass,
    calibrations: [
      {
        name: "re-resolution drops the first letter",
        law: "A1 pinned round trip",
        history: { constructed: "selection starts inside a link label" },
        corrupt: corrupt("resolved", (v) => ({ ...v, start: (v.start ?? 0) + 1 })),
      },
      {
        name: "recorded span stops inside the link",
        law: "A1 pinned round trip",
        history: { constructed: "selection ends inside a link label" },
        corrupt: corrupt("created", (v) => ({ ...v, end: (v.end ?? 0) - 9 })),
      },
      {
        name: "the pinned file reads as outdated",
        law: "A1 pinned round trip",
        history: { constructed: "caret inside a link label" },
        corrupt: corrupt("resolved", () => ({ status: "outdated", start: null, end: null })),
      },
    ],
  });

  // -------------------------------------------------------------------------
  // A2 follows unrelated edits, and A3 never elsewhere: the same file and
  // selection, then an edit placed by resolve.
  // -------------------------------------------------------------------------

  // How far an edit must stay from the recorded span: the stored context
  // (64 characters for a range, 96 for a point) plus room for a link the
  // context's far edge may take whole.
  const reachOf = (c: Created) => (c.input.kind === "point" ? 96 : 64) + 60;

  interface EditHistory {
    blocks: Block[];
    sel: Selection;
    edit: EditSpec;
  }
  interface EditPlan extends A1Plan {
    span: [number, number];
    edited: string;
    /** Source offset where the edit starts, and how much it changes the length. */
    editAt: number;
    delta: number;
    op: "insert" | "delete" | "replace";
  }

  const otherBlock = (words: number[]) => words.map((i) => OTHER[i]!).join(" ");

  interface EditOption {
    op: "insert" | "delete";
    from: number;
    to: number;
    piece: string;
  }

  /**
   * The legal A2 edits of a history, in source order: blocks deleted (ranges
   * only) or inserted wholly outside the span's reach, keeping the passage
   * the only one of its kind. Inserting at the start or end of the file is
   * always legal, so there is always an option.
   */
  function editOptions(h: EditHistory, base: A1Plan, span: [number, number]): EditOption[] {
    const { r, n, c } = base;
    const M = reachOf(c);
    const far = (from: number, to: number) => to <= span[0] - M || from >= span[1] + M;
    if (h.edit.op === "delete" && c.input.kind === "range" && base.blocks.length > 1) {
      const deletes: EditOption[] = [];
      r.blocks.forEach(([bs, be], i) => {
        const from = i < r.blocks.length - 1 ? bs : r.blocks[i - 1]![1];
        const to = i < r.blocks.length - 1 ? r.blocks[i + 1]![0] : be;
        if (!far(from, to)) return;
        const rest = normalize(render(base.blocks.filter((_, j) => j !== i)).text).text;
        if (occurrences(rest, n.text.slice(c.ns, c.ne)).length !== 1) return;
        deletes.push({ op: "delete", from, to, piece: "" });
      });
      if (deletes.length > 0) return deletes;
    }
    const ins = otherBlock(h.edit.words);
    return [...r.blocks.map(([bs]) => bs), r.src.length]
      .filter((p) => p === 0 || p === r.src.length || far(p, p))
      .map((p) => ({
        op: "insert",
        from: p,
        to: p,
        piece: p === r.src.length ? `\n\n${ins}` : `${ins}\n\n`,
      }));
  }

  function resolveA2(h: EditHistory): EditPlan {
    const base = resolveA1(h);
    const span = expectedSpan(base.r, base.n, base.c);
    const options = editOptions(h, base, span);
    const o = options[h.edit.at % options.length]!;
    return {
      ...base,
      span,
      edited: base.r.src.slice(0, o.from) + o.piece + base.r.src.slice(o.to),
      editAt: o.from,
      delta: o.piece.length - (o.to - o.from),
      op: o.op,
    };
  }

  /**
   * Whether an edit lands before the recorded span: a block inserted at the
   * span's own start goes before it, text appended at the end of the file
   * after it.
   */
  const editBefore = (p: EditPlan) =>
    p.editAt < p.span[0] || (p.editAt === p.span[0] && p.editAt < p.r.src.length);

  const shiftStates = (p: EditPlan): string[] => [
    `${p.op} ${editBefore(p) ? "before" : "after"}${p.c.input.kind === "point" ? " point" : ""}`,
  ];

  // A file long enough that whole blocks sit outside the passage's reach on
  // both sides: four filler paragraphs, the link paragraph, four more.
  const filler = (w: (typeof WORDS)[number][]): Block => ({
    k: "p",
    inl: [t(...w), t(...w), t(...w), t(...w)],
  });
  const longFile = (base: { blocks: Block[] }): Block[] => [
    ...[0, 1, 2, 3].map(() => filler(["review", "plan", "x"])),
    ...linkBlock(base),
    ...[0, 1, 2, 3].map(() => filler(["agent", "report", "is"])),
  ];

  const A2_CONSTRUCTED = (op: "insert" | "delete", where: "before" | "after", point: boolean) => ({
    name: `${op} a block ${where} the ${point ? "caret" : "passage"}`,
    enters: [`${op} ${where}${point ? " point" : ""}`],
    build: (base: EditHistory): EditHistory => {
      const blocks = longFile(base);
      const sel = point ? caretText(blocks, "the dead") : selectText(blocks, "deadline", "Friday");
      const h: EditHistory = { blocks, sel, edit: { op, at: 0, words: base.edit.words } };
      // The first legal edit comes before the passage, the last after it.
      const plan = resolveA1(h);
      const count = editOptions(h, plan, expectedSpan(plan.r, plan.n, plan.c)).length;
      return { ...h, edit: { ...h.edit, at: where === "before" ? 0 : count - 1 } };
    },
  });

  oracleProperty({
    id: "anchoring/A2-follows-unrelated-edits",
    law: {
      statement:
        "For every created comment on a passage the file holds once and every edit of whole blocks outside its span and stored context, resolving the record against the edited file returns it anchored at the recorded span shifted by the edit's length change when the edit comes before it, unmoved otherwise (a quote under 8 characters with no text either side stays outdated).",
      authority:
        "docs/sharing/comments.md: 'A thread follows its quoted text into new versions of the file, so you can keep editing without losing your comments.' CONCEPTS.md, Comment thread: re-attaches 'by matching that text'.",
      limits:
        "Edits are inserted or deleted blocks; points get insertions only. Passages duplicated together with their context are not covered. Generated plain text holds no markdown punctuation. A quote or stored context that cuts a code block's fences is not covered (as A1).",
    },
    owns: ["server/utils/anchoring.ts#resolveNewAnchor", "server/utils/anchoring.ts#resolveAnchor"],
    histories: {
      arbitrary: fc.record({ blocks: docArb, sel: selectionArb, edit: editArb }),
      runs: 100,
      fixedSeeds: [1],
      states: [
        "insert before",
        "insert after",
        "delete before",
        "delete after",
        "insert before point",
        "insert after point",
      ],
      constructed: [
        A2_CONSTRUCTED("insert", "before", false),
        A2_CONSTRUCTED("insert", "after", false),
        A2_CONSTRUCTED("delete", "before", false),
        A2_CONSTRUCTED("delete", "after", false),
        A2_CONSTRUCTED("insert", "before", true),
        A2_CONSTRUCTED("insert", "after", true),
      ],
    },
    resolve: resolveA2,
    reached: (p) => shiftStates(p),
    // The recorded span moves by the edit's length change when the edit is before it.
    model: (p) => {
      if (shortQuote(p.r, p.n, p.c)) return { status: "outdated", start: null, end: null };
      const shift = editBefore(p) ? p.delta : 0;
      return { status: "anchored", start: p.span[0] + shift, end: p.span[1] + shift };
    },
    driver: (p, observe) => {
      guarded(observe, () => {
        const { record } = create(p.c, p.r.src);
        if (record) observe("resolved", resolved(record, p.edited));
        else observe("resolved", { status: "not created", start: null, end: null });
      });
    },
    check: (_p, trace, expected) =>
      noError(trace, "A2 follows unrelated edits") ??
      differs("resolved", "A2 follows unrelated edits", value(trace, "resolved"), expected) ??
      pass,
    calibrations: [
      {
        name: "the thread does not move with the inserted block",
        law: "A2 follows unrelated edits",
        history: { constructed: "insert a block before the passage" },
        corrupt: corrupt("resolved", (v) => ({ ...v, start: v.start! - 1 })),
      },
      {
        name: "an unrelated deletion outdates the thread",
        law: "A2 follows unrelated edits",
        history: { constructed: "delete a block after the passage" },
        corrupt: corrupt("resolved", () => ({ status: "outdated", start: null, end: null })),
      },
    ],
  });

  /** Every three-character run of a string. */
  const trigrams = (s: string) =>
    new Set(Array.from({ length: Math.max(0, s.length - 2) }, (_, i) => s.slice(i, i + 3)));

  /**
   * A3's edit: every block within the span's reach replaced by one unrelated
   * block. A block outside the reach stays only when it shares no
   * three-character run with what the resolver searches for (a range's
   * quote, a point's surroundings); any other block is a possible near-copy
   * and goes too (the law's limit).
   */
  function resolveA3(h: EditHistory): EditPlan {
    const base = resolveA1(h);
    const { r, n, c } = base;
    const span = expectedSpan(r, n, c);
    const M = reachOf(c);
    const evidence =
      c.input.kind === "point" ? storedSides(r, span[0]).join(" ") : visible(r, span[0], span[1]);
    const seen = trigrams(evidence);
    const keep = r.blocks.map(([bs, be]) => {
      if (be >= span[0] - M && bs <= span[1] + M) return false;
      const own = visible(r, bs, be);
      return ![...trigrams(own)].some((g) => seen.has(g));
    });
    const ins = otherBlock(h.edit.words);
    const parts: string[] = [];
    keep.forEach((k, i) => {
      if (k) parts.push(r.src.slice(...r.blocks[i]!));
      else if (i === 0 || keep[i - 1]) parts.push(ins);
    });
    const edited = parts.join("\n\n");
    const firstGone = keep.indexOf(false);
    return {
      ...base,
      span,
      edited,
      editAt: r.blocks[firstGone]![0],
      delta: edited.length - r.src.length,
      op: "replace",
    };
  }

  oracleProperty({
    id: "anchoring/A3-never-elsewhere",
    law: {
      statement:
        "For every created comment on a passage the file holds once, when the passage and its stored context are replaced by unrelated text, resolving the record does not return 'anchored'.",
      authority:
        "CONCEPTS.md, Outdated thread: a thread whose anchor text 'no longer confidently matches' is outdated or ambiguous, 'never guessed into one'; anchoring.test.ts test 13.",
      limits:
        "The replacement shares no character with the generated words. A near-copy of the passage left elsewhere is out of the law, so a block outside the reach is kept only when it shares no three-character run with the quote (a point's surroundings): the fuzzy stage cannot tell a near-copy from the passage edited in place (the duplicated-passage question, F5, a limit).",
    },
    owns: ["server/utils/anchoring.ts#resolveNewAnchor", "server/utils/anchoring.ts#resolveAnchor"],
    histories: {
      arbitrary: fc.record({ blocks: docArb, sel: selectionArb, edit: editArb }),
      runs: 100,
      fixedSeeds: [1],
      states: ["replaced range", "replaced point", "other text remains"],
      constructed: [
        {
          name: "a linked passage replaced",
          enters: ["replaced range", "other text remains"],
          build: (base): EditHistory => {
            const blocks = longFile(base);
            return { blocks, sel: selectText(blocks, "deadline", "Friday"), edit: base.edit };
          },
        },
        {
          name: "a caret's surroundings replaced",
          enters: ["replaced point"],
          build: (base): EditHistory => {
            const blocks = linkBlock(base);
            return { blocks, sel: caretText(blocks, "the dead"), edit: base.edit };
          },
        },
      ],
    },
    resolve: resolveA3,
    reached: (p) => [
      p.c.input.kind === "point" ? "replaced point" : "replaced range",
      ...(p.edited.replace(/[\u0400-\u04ff\s]/g, "") ? ["other text remains"] : []),
    ],
    // Nothing of the passage or its context is left, so no position is owed.
    model: () => ({ anchored: false }),
    driver: (p, observe) => {
      guarded(observe, () => {
        const { record } = create(p.c, p.r.src);
        if (record) observe("resolved", resolved(record, p.edited));
      });
    },
    check: (_p, trace) => {
      const e = noError(trace, "A3 never elsewhere");
      if (e) return e;
      const r = value(trace, "resolved") as Outcome | undefined;
      if (!r) return violation("resolved", "the comment was not created", "A3 never elsewhere");
      return r.status === "anchored"
        ? violation(
            "resolved",
            `anchored at [${r.start}, ${r.end}) after its passage was replaced`,
            "A3 never elsewhere",
            {
              actual: r,
              expected: "outdated or ambiguous",
            },
          )
        : pass;
    },
    calibrations: [
      {
        name: "a replaced passage still anchors",
        law: "A3 never elsewhere",
        history: { constructed: "a caret's surroundings replaced" },
        corrupt: corrupt("resolved", () => ({ status: "anchored", start: 0, end: 0 })),
      },
    ],
  });

  // -------------------------------------------------------------------------
  // A4 create-time ambiguity: a block duplicated, a quote from inside it.
  // -------------------------------------------------------------------------

  interface A4History {
    blocks: Block[];
    dup: number;
    dupAt: number;
    start: number;
    len: number;
    occurrence: number;
  }
  interface A4Plan {
    r: Rendered;
    n: Norm;
    quote: string;
    occurrence: number | undefined;
    count: number;
  }

  function resolveA4(h: A4History): A4Plan {
    const d = h.dup % h.blocks.length;
    const blocks = [...h.blocks];
    blocks.splice(h.dupAt % (blocks.length + 1), 0, h.blocks[d]!);
    const r = render(blocks);
    const n = normalize(r.text);
    // The duplicated block's normalized range, in its first copy.
    const own = render([h.blocks[d]!]);
    const ownText = normalize(own.text).text.trim();
    const at = n.text.indexOf(ownText);
    let s = at + (h.start % ownText.length);
    while (s < at + ownText.length - 1 && (n.text[s] === " " || isLow(n.text, s))) s++;
    let e = Math.min(at + ownText.length, s + 1 + (h.len % ownText.length));
    while (e < at + ownText.length && isLow(n.text, e)) e++;
    while (e > s + 1 && n.text[e - 1] === " ") e--;
    const quote = n.text.slice(s, e);
    const count = occurrences(n.text, quote).length;
    const k = h.occurrence % (count + 2);
    return { r, n, quote, occurrence: k === 0 ? undefined : k, count };
  }

  oracleProperty({
    id: "anchoring/A4-create-time-ambiguity",
    law: {
      statement:
        "For every quote the rendered text holds k > 1 times, creating a range comment without context returns 'ambiguous' with occurrences k; with occurrence j in 1..k it is matched at the j-th place (its span widened by the link rule); with any other occurrence it stays ambiguous.",
      authority:
        "mcp.ts add_comment: occurrence is the '1-based pick when the quote appears more than once', and an ambiguous quote 'appears N times … nothing was created'; anchoring.ts: several equally good matches are 'ambiguous' — never a guess.",
      limits:
        "Quotes come from one block duplicated whole; contexts are not given. Point ambiguity is not covered.",
    },
    owns: ["server/utils/anchoring.ts#resolveNewAnchor"],
    histories: {
      arbitrary: fc.record({
        blocks: docArb,
        dup: fc.nat({ max: 10 }),
        dupAt: fc.nat({ max: 10 }),
        start: fc.nat({ max: 2000 }),
        len: fc.nat({ max: 2000 }),
        occurrence: fc.nat({ max: 20 }),
      }),
      runs: 100,
      fixedSeeds: [1],
      states: [
        "no occurrence",
        "occurrence picks",
        "occurrence out of range",
        "picked inside a link",
      ],
      constructed: [
        {
          name: "a duplicated block quoted without occurrence",
          enters: ["no occurrence"],
          build: (base): A4History => ({ ...base, occurrence: 0 }),
        },
        {
          name: "the second copy picked",
          enters: ["occurrence picks"],
          build: (base): A4History => ({
            ...base,
            blocks: [{ k: "p", inl: [t("we", "ship")] }],
            dup: 0,
            dupAt: 1,
            start: 0,
            len: 6,
            occurrence: 2,
          }),
        },
        {
          name: "an occurrence past the last copy",
          enters: ["occurrence out of range"],
          build: (base): A4History => ({
            ...base,
            blocks: [{ k: "p", inl: [t("we", "ship")] }],
            dup: 0,
            dupAt: 1,
            start: 0,
            len: 6,
            occurrence: 3,
          }),
        },
        {
          name: "a pick whose quote starts inside a link label",
          enters: ["picked inside a link", "occurrence picks"],
          build: (base): A4History => {
            const blocks = linkBlock(base);
            const own = normalize(render(blocks).text).text;
            return {
              ...base,
              blocks,
              dup: 0,
              dupAt: 1,
              start: own.indexOf("deadline"),
              len: 12,
              occurrence: 1,
            };
          },
        },
      ],
    },
    resolve: resolveA4,
    reached: (p) => {
      if (p.occurrence === undefined) return ["no occurrence"];
      if (p.occurrence > p.count) return ["occurrence out of range"];
      const at = occurrences(p.n.text, p.quote)[p.occurrence - 1]!;
      return ["occurrence picks", ...(p.r.link[p.n.first[at]!] ? ["picked inside a link"] : [])];
    },
    // Ambiguous with the count, or the chosen place's widened span.
    model: (p) => {
      if (p.occurrence === undefined || p.occurrence > p.count) {
        return { status: "ambiguous", start: null, end: null, occurrences: p.count };
      }
      const at = occurrences(p.n.text, p.quote)[p.occurrence - 1]!;
      const [start, end] = rangeSpan(p.r, p.n, at, at + p.quote.length);
      return { status: "matched", start, end, occurrences: null };
    },
    driver: (p, observe) => {
      guarded(observe, () => {
        const c: Created = {
          input: { quote: p.quote, occurrence: p.occurrence, kind: "range" },
          ns: 0,
          ne: 0,
        };
        observe("created", create(c, p.r.src).outcome);
      });
    },
    check: (_p, trace, expected) =>
      noError(trace, "A4 create-time ambiguity") ??
      differs("created", "A4 create-time ambiguity", value(trace, "created"), expected) ??
      pass,
    calibrations: [
      {
        name: "a duplicated quote matched the first copy",
        law: "A4 create-time ambiguity",
        history: { constructed: "a duplicated block quoted without occurrence" },
        corrupt: corrupt(
          "created",
          () => ({ status: "matched", start: 0, end: 1, occurrences: null }) as Outcome,
        ),
      },
      {
        name: "occurrence 2 picked the first copy",
        law: "A4 create-time ambiguity",
        history: { constructed: "the second copy picked" },
        corrupt: corrupt("created", (v) => ({ ...v, start: 0, end: 6 })),
      },
    ],
  });

  // -------------------------------------------------------------------------
  // A5 determinism: resolve the same record twice with another resolution
  // in between.
  // -------------------------------------------------------------------------

  oracleProperty({
    id: "anchoring/A5-deterministic",
    law: {
      statement:
        "For every record and file, resolving it again gives the same status, span and confidence, whatever other record or file was resolved in between.",
      authority:
        "anchoring.ts header: resolution is 'deterministic from the anchor's ORIGINAL recorded fields plus the content alone — previously resolved ranges never feed back'; anchoring.test.ts test 12.",
      limits: "The interleaved resolution is of a record from the same history's file.",
    },
    owns: ["server/utils/anchoring.ts#resolveAnchor"],
    histories: {
      arbitrary: fc.record({ blocks: docArb, sel: selectionArb, edit: editArb }),
      runs: 100,
      fixedSeeds: [1],
      states: ["interleaved"],
      constructed: [
        {
          name: "a linked passage resolved twice around another",
          enters: ["interleaved"],
          build: (base): EditHistory => {
            const blocks = linkBlock(base);
            return { blocks, sel: selectText(blocks, "deadline", "Friday"), edit: base.edit };
          },
        },
      ],
    },
    resolve: resolveA2,
    reached: () => ["interleaved"],
    // No prediction of its own: the law is a relation between two runs.
    model: () => null,
    driver: (p, observe) => {
      guarded(observe, () => {
        const { record } = create(p.c, p.r.src);
        if (!record) return;
        const other = create(
          pick(p.r, p.n, { kind: "range", start: 0, len: 5, raw: false, ctx: 0 }),
          p.r.src,
        ).record;
        const run = () => resolveAnchor(record, p.edited, "h");
        observe("first", run());
        if (other) resolveAnchor(other, p.edited, "h2");
        resolveAnchor(record, p.r.src, "h3");
        observe("again", run());
      });
    },
    check: (_p, trace) =>
      noError(trace, "A5 deterministic") ??
      differs("again", "A5 deterministic", value(trace, "again"), value(trace, "first")) ??
      pass,
    calibrations: [
      {
        name: "the second resolution drifts",
        law: "A5 deterministic",
        history: { constructed: "a linked passage resolved twice around another" },
        corrupt: (trace) =>
          trace.map((o) =>
            o.checkpoint === "again"
              ? { ...o, value: { ...(o.value as object), confidence: 0.123 } }
              : o,
          ),
      },
    ],
  });

  // -------------------------------------------------------------------------
  // A6 no throw: any strings, any offsets.
  // -------------------------------------------------------------------------

  const CHARS = [
    "a",
    "b",
    " ",
    "\n",
    "[",
    "]",
    "(",
    ")",
    "!",
    "*",
    "_",
    "`",
    "#",
    ">",
    "-",
    "|",
    "\\",
    "~",
    "1",
    ".",
    "é",
    "é",
    "😀",
    "\uD800",
    "\uDC00",
    "---\n",
    "```\n",
    "[[",
    "]]",
  ];
  const count = (s: string, c: string) => s.split(c).length - 1;
  const anyText = fc.string({ unit: fc.constantFrom(...CHARS), maxLength: 60 });

  interface A6History {
    md: string;
    quote: string;
    before: string;
    after: string;
    occurrence: number;
    kind: "range" | "point";
    start: number;
    end: number;
  }

  oracleProperty({
    id: "anchoring/A6-no-throw",
    law: {
      statement:
        "For every markdown string and every quote, context, occurrence and recorded offsets, resolveNewAnchor and resolveAnchor return without throwing, and every span they return satisfies 0 ≤ start ≤ end ≤ the file's length.",
      authority:
        "anchoring.ts fuzzyIndexOf: 'a resolver must never throw'; anchoring.test.ts test 14.",
      limits:
        "Strings are drawn from markdown punctuation, letters, combining marks, astral and lone-surrogate units, up to 60 units.",
    },
    owns: ["server/utils/anchoring.ts#resolveNewAnchor", "server/utils/anchoring.ts#resolveAnchor"],
    histories: {
      arbitrary: fc.record({
        md: anyText,
        quote: anyText,
        before: anyText,
        after: anyText,
        occurrence: fc.integer({ min: -2, max: 5 }),
        kind: fc.constantFrom("range" as const, "point" as const),
        start: fc.integer({ min: -5, max: 80 }),
        end: fc.integer({ min: -5, max: 80 }),
      }),
      runs: 300,
      fixedSeeds: [1],
      states: ["unbalanced link syntax"],
      measured: ["anchored", "matched"],
      constructed: [
        {
          name: "a quote cut through link and fence syntax",
          enters: ["unbalanced link syntax"],
          build: (base): A6History => ({
            ...base,
            md: "```\n[a](b) [[a|b]] ![a](",
            quote: "a](b) [[a",
            before: "```\n[",
            after: "|b]]",
          }),
        },
      ],
    },
    reached: (h, trace) => [
      ...(count(h.md, "[") !== count(h.md, "]") || count(h.md, "(") !== count(h.md, ")")
        ? ["unbalanced link syntax"]
        : []),
      ...trace.flatMap((o) => {
        const s = (o.value as { status?: string } | undefined)?.status;
        return s === "anchored" || s === "matched" ? [s] : [];
      }),
    ],
    model: (h) => ({ length: h.md.length }),
    driver: (h, observe) => {
      const span = (r: { status: string; start?: number; end?: number }) => ({
        status: r.status,
        start: r.start ?? null,
        end: r.end ?? null,
      });
      guarded(observe, () =>
        observe(
          "created",
          span(
            resolveNewAnchor(
              {
                quote: h.quote,
                contextBefore: h.before,
                contextAfter: h.after,
                occurrence: h.occurrence,
                kind: h.kind,
              },
              h.md,
            ),
          ),
        ),
      );
      guarded(observe, () =>
        observe(
          "resolved",
          span(
            resolveAnchor(
              {
                kind: h.kind,
                quote: h.quote,
                contextBefore: h.before,
                contextAfter: h.after,
                sourceStart: h.start,
                sourceEnd: h.end,
              },
              h.md,
              "h",
            ),
          ),
        ),
      );
    },
    check: (_h, trace, expected) => {
      const e = noError(trace, "A6 no throw");
      if (e) return e;
      for (const o of trace) {
        const v = o.value as Outcome;
        if (v.start === null && v.end === null) continue;
        if (
          !(
            v.start !== null &&
            v.end !== null &&
            0 <= v.start &&
            v.start <= v.end &&
            v.end <= expected.length
          )
        ) {
          return violation(
            o.checkpoint,
            `span [${v.start}, ${v.end}) is outside a file of length ${expected.length}`,
            "A6 no throw",
            {
              actual: v,
              expected: `0 ≤ start ≤ end ≤ ${expected.length}`,
            },
          );
        }
      }
      return pass;
    },
    calibrations: [
      {
        name: "a resolver throws",
        law: "A6 no throw",
        history: { constructed: "a quote cut through link and fence syntax" },
        corrupt: (trace) => [...trace, { checkpoint: "error", value: "RangeError: boom" }],
      },
      {
        name: "a span runs past the end",
        law: "A6 no throw",
        history: { constructed: "a quote cut through link and fence syntax" },
        corrupt: (trace, h) => [
          ...trace,
          { checkpoint: "resolved", value: { status: "anchored", start: 0, end: h.md.length + 1 } },
        ],
      },
    ],
  });
});