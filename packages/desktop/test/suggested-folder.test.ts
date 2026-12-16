import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { makeForPicker } from "../src/onboarding/suggested-folder";

const home = () => mkdtempSync(join(tmpdir(), "th-suggest-"));

describe("makeForPicker", () => {
  it("makes the suggested folder, and its parent, so the picker can open on it", () => {
    const h = home();
    makeForPicker(join(h, "Treehouse", "Acme"));
    expect(existsSync(join(h, "Treehouse", "Acme"))).toBe(true);
  });

  it("undoing removes exactly what it made, leaving nothing behind", () => {
    const h = home();
    const undo = makeForPicker(join(h, "Treehouse", "Acme"));
    writeFileSync(join(h, "Treehouse", "Acme", ".DS_Store"), "");
    undo();
    expect(existsSync(join(h, "Treehouse"))).toBe(false);
    expect(existsSync(h)).toBe(true);
  });

  it("leaves a ~/Treehouse that was already there", () => {
    const h = home();
    mkdirSync(join(h, "Treehouse"));
    makeForPicker(join(h, "Treehouse", "Acme"))();
    expect(existsSync(join(h, "Treehouse", "Acme"))).toBe(false);
    expect(existsSync(join(h, "Treehouse"))).toBe(true);
  });

  it("never touches a suggested folder that was already there", () => {
    const h = home();
    mkdirSync(join(h, "Treehouse", "Acme"), { recursive: true });
    makeForPicker(join(h, "Treehouse", "Acme"))();
    expect(existsSync(join(h, "Treehouse", "Acme"))).toBe(true);
  });

  it("keeps a folder the person put something in", () => {
    const h = home();
    const undo = makeForPicker(join(h, "Treehouse", "Acme"));
    mkdirSync(join(h, "Treehouse", "Acme", "Notes"));
    undo();
    expect(existsSync(join(h, "Treehouse", "Acme", "Notes"))).toBe(true);
  });

  it("keeps ~/Treehouse when the person made another folder in it", () => {
    const h = home();
    const undo = makeForPicker(join(h, "Treehouse", "Acme"));
    mkdirSync(join(h, "Treehouse", "Elsewhere"));
    undo();
    expect(existsSync(join(h, "Treehouse", "Acme"))).toBe(false);
    expect(existsSync(join(h, "Treehouse", "Elsewhere"))).toBe(true);
  });

  it("keeps the folder chosen, when that is a parent it made", () => {
    const h = home();
    makeForPicker(join(h, "Treehouse", "Acme"))(join(h, "Treehouse"));
    expect(existsSync(join(h, "Treehouse", "Acme"))).toBe(false);
    expect(existsSync(join(h, "Treehouse"))).toBe(true);
  });
});