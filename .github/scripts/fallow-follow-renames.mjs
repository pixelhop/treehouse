// Makes saved Fallow baselines follow the files a change renamed.
//
// The audit's baselines name findings by path. Moving a file without changing
// it would otherwise turn every finding it already had into an "introduced"
// one, and fail the gate on code nobody touched. Rewriting the base's paths to
// the head's keeps those findings inherited; anything new in the moved file
// still fails.
//
// Usage: node .github/scripts/fallow-follow-renames.mjs <base-sha> <baseline.json>...
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Old path → new path, from `git diff --name-status -M` output. */
export function renamesFromNameStatus(text) {
  const renames = new Map();
  for (const line of text.split("\n")) {
    const [status, from, to] = line.split("\t");
    if (status?.startsWith("R") && from && to) renames.set(from, to);
  }
  return renames;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Rewrite every renamed path in a baseline, in keys and values alike. A path
 * only matches whole, between the start or end of a string and the `:` or `|`
 * Fallow's keys use as separators, so `a/b.ts` never rewrites `a/b.tsx`.
 */
export function followRenames(baseline, renames) {
  if (renames.size === 0) return baseline;
  const pattern = new RegExp(
    `(^|[:|])(${[...renames.keys()].map(escape).join("|")})(?=$|[:|])`,
    "g",
  );
  const rewrite = (s) => s.replace(pattern, (_, lead, path) => lead + renames.get(path));
  const walk = (value) => {
    if (typeof value === "string") return rewrite(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [rewrite(k), walk(v)]));
    }
    return value;
  };
  return walk(baseline);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [base, ...files] = process.argv.slice(2);
  const renames = renamesFromNameStatus(
    execFileSync("git", ["diff", "--name-status", "-M", "--diff-filter=R", base, "HEAD"], {
      encoding: "utf8",
    }),
  );
  for (const file of files) {
    writeFileSync(
      file,
      JSON.stringify(followRenames(JSON.parse(readFileSync(file, "utf8")), renames)),
    );
  }
  console.log(`Baselines follow ${renames.size} renamed files.`);
}