// Reads the runtime configuration the main process writes into every page it
// serves (the contract is in shared/desktopRenderer.ts). One build of
// this UI works against whichever server the desktop app is pointed at, so what
// differs between servers arrives here rather than being baked at build time.

import { RENDERER_CONFIG_ID, type RendererConfig } from "shared/desktopRenderer";

function httpUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

/** Parse the configuration block, or null when it is missing or malformed. */
export function parseRendererConfig(text: string | null | undefined): RendererConfig | null {
  if (!text) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const { webOrigin, serverUrl } = raw as Record<string, unknown>;
  const web = httpUrl(webOrigin);
  const server = httpUrl(serverUrl);
  if (!web || !server) return null;
  return { webOrigin: web.origin, serverUrl: (serverUrl as string).replace(/\/+$/, "") };
}

/**
 * Read the configuration from the page. Throws when there is none: without the
 * web app's origin there is nowhere to sign in and no address to put in a
 * shareable link, and guessing one would be worse than a visible failure.
 */
export function readRendererConfig(doc: Document): RendererConfig {
  const config = parseRendererConfig(doc.getElementById(RENDERER_CONFIG_ID)?.textContent);
  if (!config) {
    throw new Error(
      "Treehouse: this page was served without its runtime configuration. It only runs inside the desktop app.",
    );
  }
  return config;
}