import { describe, expect, it } from "vite-plus/test";
import {
  BUNDLE_ORIGIN,
  bundleOrigin,
  bundleUrl,
  bundleUrlForWebRoute,
  bundleWorkspaceUrl,
  isBundleApiPage,
  isBundlePage,
  isWorkspaceRoute,
} from "../src/bundle-urls";
import { normalizeOrigin, sameServer } from "../src/origins";

const WEB = "https://app.trytree.house";

describe("the bundle origin in the main process", () => {
  it("is what Node cannot compute itself", () => {
    // The reason bundleOrigin exists: Node calls every custom scheme opaque.
    expect(new URL(BUNDLE_ORIGIN).origin).toBe("null");
    expect(bundleOrigin(`${BUNDLE_ORIGIN}/w/abc?x=1#y`)).toBe(BUNDLE_ORIGIN);
    expect(bundleOrigin(BUNDLE_ORIGIN)).toBe(BUNDLE_ORIGIN);
  });

  it("matches the exact host only", () => {
    expect(bundleOrigin("treehouse-app://app.evil/")).toBeNull();
    expect(bundleOrigin("treehouse-app://other/")).toBeNull();
    expect(bundleOrigin("treehouse-app://app:8080/")).toBeNull();
    expect(bundleOrigin("treehouse-app://user@app/")).toBeNull();
    expect(bundleOrigin("treehouse-app:app")).toBeNull();
  });

  it("is never another scheme or an opaque URL", () => {
    for (const url of [
      "https://app/",
      "treehouse://app/",
      "data:text/html,hi",
      "about:srcdoc",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "not a url",
      "",
    ]) {
      expect(bundleOrigin(url)).toBeNull();
    }
  });
});

describe("normalizeOrigin", () => {
  it("spells the bundle origin out", () => {
    expect(normalizeOrigin(`${BUNDLE_ORIGIN}/w/abc`)).toBe(BUNDLE_ORIGIN);
  });

  it("returns null for every opaque origin, so none can match another", () => {
    for (const url of [
      "data:text/html,hi",
      "about:srcdoc",
      "about:blank",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "treehouse-app://other/",
      "blob:null/abc",
    ]) {
      expect(normalizeOrigin(url)).toBeNull();
    }
  });

  it("still returns ordinary origins", () => {
    expect(normalizeOrigin("https://app.trytree.house/w/x")).toBe("https://app.trytree.house");
    expect(normalizeOrigin("http://127.0.0.1:3100/")).toBe("http://127.0.0.1:3100");
    expect(normalizeOrigin("garbage")).toBeNull();
  });
});

describe("sameServer", () => {
  const hosted = { app: "https://app.trytree.house", api: "https://api.trytree.house" };

  it("matches the same web app and API origins, however they are spelled", () => {
    expect(sameServer(hosted, hosted)).toBe(true);
    expect(
      sameServer(hosted, { app: "https://app.trytree.house/", api: "https://api.trytree.house/" }),
    ).toBe(true);
  });

  it("tells two servers apart by either origin", () => {
    expect(sameServer(hosted, { ...hosted, api: "https://api.example.com" })).toBe(false);
    expect(sameServer(hosted, { ...hosted, app: "https://files.example.com" })).toBe(false);
    expect(sameServer(hosted, { app: "http://127.0.0.1:3100", api: "http://127.0.0.1:3110" })).toBe(
      false,
    );
  });

  it("never matches origins that do not parse, not even each other", () => {
    const broken = { app: "garbage", api: "also garbage" };
    expect(sameServer(broken, broken)).toBe(false);
    expect(sameServer(hosted, broken)).toBe(false);
  });
});

describe("bundle URLs", () => {
  it("builds paths on the bundle", () => {
    expect(bundleUrl("/w/abc")).toBe(`${BUNDLE_ORIGIN}/w/abc`);
    expect(bundleUrl("dashboard")).toBe(`${BUNDLE_ORIGIN}/dashboard`);
  });

  it("opens a named workspace, or the last one", () => {
    expect(bundleWorkspaceUrl("ws_1")).toBe(`${BUNDLE_ORIGIN}/w/ws_1`);
    expect(bundleWorkspaceUrl("a/b")).toBe(`${BUNDLE_ORIGIN}/w/a%2Fb`);
    expect(bundleWorkspaceUrl()).toBe(`${BUNDLE_ORIGIN}/workspace`);
  });
});

describe("isBundlePage", () => {
  it("is that page of the bundle, and nothing on the web", () => {
    expect(isBundlePage("treehouse-app://app/setup?x=1", "/setup")).toBe(true);
    expect(isBundlePage("treehouse-app://app/w/abc", "/setup")).toBe(false);
    expect(isBundlePage("https://app.trytree.house/setup", "/setup")).toBe(false);
    expect(isBundlePage("", "/setup")).toBe(false);
  });
});

describe("isWorkspaceRoute", () => {
  it("covers the workspace UI's own pages", () => {
    for (const p of ["/w/abc", "/w/abc/notes/a.md", "/w/abc/trash", "/workspace", "/dashboard"]) {
      expect(isWorkspaceRoute(p)).toBe(true);
    }
  });

  it("leaves every web-only page on the web", () => {
    for (const p of [
      "/",
      "/sign-in",
      "/sign-up",
      "/connect",
      "/connect/workspace",
      "/connect/chosen",
      "/link",
      "/plans",
      "/invite/tok",
      "/s/tok",
      "/oauth/consent",
      "/workspaces",
      "/dashboards",
      "/wx",
    ]) {
      expect(isWorkspaceRoute(p)).toBe(false);
    }
  });
});

describe("bundleUrlForWebRoute", () => {
  it("moves a web workspace route onto the bundle, keeping query and fragment", () => {
    expect(bundleUrlForWebRoute(`${WEB}/w/abc/a.md?v=2#h`, WEB)).toBe(
      `${BUNDLE_ORIGIN}/w/abc/a.md?v=2#h`,
    );
    expect(bundleUrlForWebRoute(`${WEB}/workspace`, WEB)).toBe(`${BUNDLE_ORIGIN}/workspace`);
    expect(bundleUrlForWebRoute(`${WEB}/dashboard`, WEB)).toBe(`${BUNDLE_ORIGIN}/dashboard`);
  });

  it("leaves web-only pages alone", () => {
    expect(bundleUrlForWebRoute(`${WEB}/sign-in?redirect=/w/abc`, WEB)).toBeNull();
    expect(bundleUrlForWebRoute(`${WEB}/connect?workspace=abc`, WEB)).toBeNull();
    expect(bundleUrlForWebRoute(`${WEB}/link?code=X&app=1`, WEB)).toBeNull();
  });

  it("only acts on the web app's own origin", () => {
    expect(bundleUrlForWebRoute("https://api.trytree.house/w/abc", WEB)).toBeNull();
    expect(bundleUrlForWebRoute("https://evil.example/w/abc", WEB)).toBeNull();
    expect(bundleUrlForWebRoute("http://app.trytree.house/w/abc", WEB)).toBeNull();
    expect(bundleUrlForWebRoute(`${BUNDLE_ORIGIN}/w/abc`, WEB)).toBeNull();
    expect(bundleUrlForWebRoute("data:text/html,/w/abc", "data:text/html,x")).toBeNull();
    expect(bundleUrlForWebRoute("garbage", WEB)).toBeNull();
  });
});
describe("isBundleApiPage", () => {
  it("is the forwarder's pages on the bundle", () => {
    expect(isBundleApiPage(`${BUNDLE_ORIGIN}/api`)).toBe(true);
    expect(isBundleApiPage(`${BUNDLE_ORIGIN}/api/workspaces/w/files/a.png?download=1`)).toBe(true);
  });

  it("is not the UI, a look-alike path, or the API on another origin", () => {
    expect(isBundleApiPage(`${BUNDLE_ORIGIN}/w/abc`)).toBe(false);
    expect(isBundleApiPage(`${BUNDLE_ORIGIN}/w/abc/api/x`)).toBe(false);
    expect(isBundleApiPage(`${BUNDLE_ORIGIN}/apix`)).toBe(false);
    expect(isBundleApiPage("https://api.trytree.house/api/workspaces")).toBe(false);
    expect(isBundleApiPage("treehouse-app://other/api/x")).toBe(false);
    expect(isBundleApiPage("not a url")).toBe(false);
  });
});