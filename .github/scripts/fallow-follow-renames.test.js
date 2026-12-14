import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { followRenames, renamesFromNameStatus } from "./fallow-follow-renames.mjs";

const renames = renamesFromNameStatus(
  [
    "R100\tpackages/app/app/utils/a.ts\tpackages/ui/app/utils/a.ts",
    "R097\tpackages/app/app/pages/w/[id].vue\tpackages/ui/app/pages/w/[id].vue",
    "M\tpackages/app/nuxt.config.ts",
    "",
  ].join("\n"),
);

test("reads only renames from name-status output", () => {
  assert.deepEqual(
    [...renames.keys()],
    ["packages/app/app/utils/a.ts", "packages/app/app/pages/w/[id].vue"],
  );
});

test("rewrites renamed paths in each baseline's key formats", () => {
  const baseline = {
    unused_exports: ["unused-export:packages/app/app/utils/a.ts:thing"],
    finding_counts: { "packages/app/app/pages/w/[id].vue": { crap_high: { count: 1 } } },
    clone_groups: ["packages/app/app/utils/a.ts:1-9|packages/api/b.ts:3-11"],
  };
  assert.deepEqual(followRenames(baseline, renames), {
    unused_exports: ["unused-export:packages/ui/app/utils/a.ts:thing"],
    finding_counts: { "packages/ui/app/pages/w/[id].vue": { crap_high: { count: 1 } } },
    clone_groups: ["packages/ui/app/utils/a.ts:1-9|packages/api/b.ts:3-11"],
  });
});

test("matches a path only whole", () => {
  const baseline = ["packages/app/app/utils/a.tsx", "x/packages/app/app/utils/a.ts", 3, null];
  assert.deepEqual(followRenames(baseline, renames), baseline);
});