// @vitest-environment happy-dom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { OPEN_ANALYTICS_ORIGIN, openAnalyticsScriptUrl } from "../app/utils/open-analytics";

type Plugin = () => unknown;

let siteId: string;
let plugin: Plugin;

beforeAll(async () => {
  vi.stubGlobal("defineNuxtPlugin", (candidate: Plugin) => candidate);
  vi.stubGlobal("useRuntimeConfig", () => ({ public: { openAnalytics: { siteId } } }));
  plugin = (await import("../app/plugins/open-analytics.client")).default as Plugin;
});

beforeEach(() => {
  document.head.querySelectorAll("script").forEach((s) => s.remove());
});

describe("marketing OpenAnalytics plugin", () => {
  it("loads the tracker straight from its own origin, not a proxy", () => {
    siteId = "site-123";
    plugin();

    const scripts = [...document.head.querySelectorAll("script")];
    expect(scripts.map((s) => s.getAttribute("src"))).toEqual([
      `${OPEN_ANALYTICS_ORIGIN}/script.js?siteId=site-123`,
    ]);
    expect(scripts[0]?.defer).toBe(true);
  });

  it("loads nothing without a site id", () => {
    siteId = "";
    plugin();
    expect(document.head.querySelectorAll("script")).toHaveLength(0);
  });
});

describe("openAnalyticsScriptUrl", () => {
  it("keeps the site id inside the query string", () => {
    expect(openAnalyticsScriptUrl("a&b=c")).toBe(
      "https://oa.apps.pixelhop.io/script.js?siteId=a%26b%3Dc",
    );
  });
});