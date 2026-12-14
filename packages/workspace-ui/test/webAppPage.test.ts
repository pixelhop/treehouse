import { describe, expect, it } from "vite-plus/test";
import { isWebAppPage } from "../app/utils/webAppPage";

const page = { meta: {} };
const catchAll = { meta: { webAppPage: true } };
const WEB = "https://app.example.com";

describe("isWebAppPage", () => {
  it("never leaves the web app, which has every page itself", () => {
    expect(isWebAppPage(null, [])).toBe(false);
    expect(isWebAppPage(null, [catchAll])).toBe(false);
  });

  it("keeps a page the app has", () => {
    expect(isWebAppPage(WEB, [page])).toBe(false);
  });

  it("leaves for a path only the forwarding catch-all matched", () => {
    expect(isWebAppPage(WEB, [catchAll])).toBe(true);
  });

  it("leaves for a path nothing matched", () => {
    expect(isWebAppPage(WEB, [])).toBe(true);
  });

  it("keeps a page nested under a route that forwards", () => {
    expect(isWebAppPage(WEB, [catchAll, page])).toBe(false);
  });

  it("counts only a literal true as the mark", () => {
    expect(isWebAppPage(WEB, [{ meta: { webAppPage: "yes" } }])).toBe(false);
  });
});