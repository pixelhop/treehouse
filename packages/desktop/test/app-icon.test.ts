import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
// @ts-expect-error — make-icon.mjs is a plain ESM script with no type declarations;
// we import its export so this test checks the REAL icon name, not a copy.
import { CATALOG_ICON_NAME } from "../scripts/make-icon.mjs";

// macOS 26 shows an app whose icon is only an .icns as a small picture on a grey
// tile. The fix has three parts that live in different files and fail silently
// when one goes missing: the compiled catalog, its place in the bundle, and the
// Info.plist key that names the icon inside it. Whether the Dock then looks right
// can only be seen on a Mac (docs/desktop/qa-checklist.md §12).

const at = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const config = readFileSync(at("electron-builder.yml"), "utf8");

describe("the macOS 26 app icon", () => {
  it("ships the compiled catalog where macOS looks for it", () => {
    expect(statSync(at("build/Assets.car")).size).toBeGreaterThan(0);
    expect(config).toMatch(/^ {2}- from: build\/Assets\.car\n {4}to: Assets\.car$/m);
  });

  it("names the icon in Info.plist as the catalog was compiled", () => {
    const name = CATALOG_ICON_NAME as string;
    expect(config).toMatch(new RegExp(`^ {2}extendInfo:\\n {4}CFBundleIconName: ${name}$`, "m"));
  });

  it("keeps the .icns for macOS 15 and earlier", () => {
    expect(config).toMatch(/^ {2}icon: build\/icon\.icns$/m);
    expect(statSync(at("build/icon.icns")).size).toBeGreaterThan(0);
  });
});