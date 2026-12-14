// How the bundled UI's static files are served: which file a path maps to, what
// type it is, and the runtime configuration written into each HTML page. Pure
// apart from reading the bundle directory, so it is unit-tested against a
// temporary one (test/bundle-files.test.ts).

import { existsSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { RENDERER_CONFIG_ID, type RendererConfig } from "shared/desktopRenderer";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

export function mimeType(file: string): string {
  return MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
}

/** The page Nuxt generates for client-side routes it did not prerender. */
const SPA_FALLBACK = "200.html";

export type BundleFile =
  | { kind: "file"; path: string }
  | { kind: "not-found" }
  | { kind: "bad-request" };

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The file in `root` that serves a request for `pathname`.
 *
 * - A path that decodes to anything outside `root` (`..`, an encoded slash or
 *   backslash, a NUL) is a bad request, never a file. The check is on the
 *   resolved path, so no spelling of a traversal gets past it.
 * - An existing file is served as itself; a directory as its `index.html`.
 * - A missing build asset (under `/_nuxt/`) is not found: answering a missing
 *   script with the HTML shell would surface as a baffling syntax error rather
 *   than a 404.
 * - Every other path is a client-side route and gets the SPA shell. That
 *   includes paths with an extension: `/w/<id>/notes.md` is a file's page.
 */
export function resolveBundleFile(root: string, pathname: string): BundleFile {
  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return { kind: "bad-request" };
  }
  if (rel.includes("\0") || rel.includes("\\")) return { kind: "bad-request" };
  const base = resolve(root);
  const file = resolve(base, `.${rel.startsWith("/") ? rel : `/${rel}`}`);
  if (file !== base && !file.startsWith(base + sep)) return { kind: "bad-request" };

  if (isFile(file)) return { kind: "file", path: file };
  const index = join(file, "index.html");
  if (isFile(index)) return { kind: "file", path: index };
  if (rel.startsWith("/_nuxt/")) return { kind: "not-found" };
  const shell = join(base, SPA_FALLBACK);
  if (isFile(shell)) return { kind: "file", path: shell };
  const rootIndex = join(base, "index.html");
  return isFile(rootIndex) ? { kind: "file", path: rootIndex } : { kind: "not-found" };
}

/** Whether `root` holds a generated bundle at all. */
export function hasBundle(root: string): boolean {
  return existsSync(join(root, SPA_FALLBACK)) || existsSync(join(root, "index.html"));
}

/**
 * Write the runtime configuration into an HTML page, as a JSON data block at
 * the end of `<head>`. A data block, not a script: it never executes, so a
 * future Content-Security-Policy needs no exception for it. `<` is escaped so
 * no value can close the element early.
 */
export function injectRendererConfig(html: string, config: RendererConfig): string {
  const json = JSON.stringify(config).replace(/</g, "\\u003c");
  const block = `<script type="application/json" id="${RENDERER_CONFIG_ID}">${json}</script>`;
  const at = html.indexOf("</head>");
  return at === -1 ? `${block}${html}` : `${html.slice(0, at)}${block}${html.slice(at)}`;
}