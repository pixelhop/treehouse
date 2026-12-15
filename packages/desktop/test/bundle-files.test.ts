import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { hasBundle, injectRendererConfig, mimeType, resolveBundleFile } from "../src/bundle-files";
import { RENDERER_CONFIG_ID } from "shared/desktopRenderer";

let root: string;
let outside: string;

beforeAll(() => {
  const base = mkdtempSync(join(tmpdir(), "bundle-files-"));
  root = join(base, "public");
  outside = join(base, "secret.txt");
  mkdirSync(join(root, "_nuxt"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "index.html"), "<html>index</html>");
  writeFileSync(join(root, "200.html"), "<html>shell</html>");
  writeFileSync(join(root, "_nuxt", "entry.js"), "console.log(1)");
  writeFileSync(join(root, "docs", "index.html"), "<html>docs</html>");
  writeFileSync(join(root, "logo.svg"), "<svg/>");
  writeFileSync(outside, "do not serve");
});

afterAll(() => rmSync(join(root, ".."), { recursive: true, force: true }));

const served = (p: string) => {
  const r = resolveBundleFile(root, p);
  return r.kind === "file" ? r.path.slice(root.length) : r.kind;
};

describe("resolveBundleFile", () => {
  it("serves files as themselves and directories as their index", () => {
    expect(served("/_nuxt/entry.js")).toBe("/_nuxt/entry.js");
    expect(served("/logo.svg")).toBe("/logo.svg");
    expect(served("/")).toBe("/index.html");
    expect(served("/docs")).toBe("/docs/index.html");
    expect(served("/docs/")).toBe("/docs/index.html");
  });

  it("gives every client-side route the SPA shell", () => {
    expect(served("/w/abc/notes")).toBe("/200.html");
    // A file's page ends in the file's extension; it is still a route.
    expect(served("/w/abc/notes/a.md")).toBe("/200.html");
    expect(served("/w/abc/report.html")).toBe("/200.html");
    expect(served("/workspace")).toBe("/200.html");
    expect(served("/w/abc%20def/trash")).toBe("/200.html");
  });

  it("does not answer a missing asset with HTML", () => {
    expect(served("/_nuxt/missing.js")).toBe("not-found");
    expect(served("/_nuxt/chunk")).toBe("not-found");
  });

  it("refuses every spelling of a path outside the bundle", () => {
    for (const p of [
      "/../secret.txt",
      "/..%2Fsecret.txt",
      "/%2e%2e/secret.txt",
      "/%2e%2e%2fsecret.txt",
      "/docs/../../secret.txt",
      "/_nuxt/..%2F..%2Fsecret.txt",
      "/..\\secret.txt",
      "/%5c..%5csecret.txt",
      "/index.html%00.js",
      "/%E0%A4%A",
    ]) {
      expect(served(p)).toBe("bad-request");
    }
  });

  it("falls back to index.html when there is no 200.html", () => {
    const only = mkdtempSync(join(tmpdir(), "bundle-index-"));
    writeFileSync(join(only, "index.html"), "x");
    const r = resolveBundleFile(only, "/w/abc");
    expect(r.kind === "file" && r.path.endsWith("index.html")).toBe(true);
    rmSync(only, { recursive: true, force: true });
  });

  it("knows whether a bundle was generated at all", () => {
    expect(hasBundle(root)).toBe(true);
    expect(hasBundle(join(root, "nowhere"))).toBe(false);
  });
});

describe("mimeType", () => {
  it("types what the bundle ships", () => {
    expect(mimeType("a.html")).toMatch(/^text\/html/);
    expect(mimeType("a.js")).toMatch(/^text\/javascript/);
    expect(mimeType("a.CSS")).toMatch(/^text\/css/);
    expect(mimeType("a.woff2")).toBe("font/woff2");
    expect(mimeType("a.unknown")).toBe("application/octet-stream");
  });
});

describe("injectRendererConfig", () => {
  const config = { webOrigin: "https://app.trytree.house", serverUrl: "https://api.trytree.house" };

  it("writes a JSON data block at the end of <head>", () => {
    const html = injectRendererConfig(
      "<html><head><title>T</title></head><body></body></html>",
      config,
    );
    const block = `<script type="application/json" id="${RENDERER_CONFIG_ID}">`;
    expect(html.indexOf(block)).toBeGreaterThan(html.indexOf("<title>"));
    expect(html.indexOf(block)).toBeLessThan(html.indexOf("</head>"));
    const json = html.slice(html.indexOf(block) + block.length, html.indexOf("</script>"));
    expect(JSON.parse(json)).toEqual(config);
  });

  it("cannot be broken out of by a value", () => {
    const hostile = { webOrigin: "</script><script>alert(1)</script>", serverUrl: "<!--" };
    const html = injectRendererConfig("<head></head>", hostile);
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    expect(html).not.toContain("<!--");
    const open = `id="${RENDERER_CONFIG_ID}">`;
    const json = html.slice(html.indexOf(open) + open.length, html.indexOf("</script>"));
    expect(JSON.parse(json)).toEqual(hostile);
  });

  it("still writes the block when the page has no </head>", () => {
    expect(injectRendererConfig("<p>x</p>", config)).toMatch(/^<script type="application\/json"/);
  });
});