import { describe, expect, it, vi } from "vite-plus/test";
import { authTransport } from "../app/utils/authTransport";

describe("authTransport", () => {
  it("uses an http(s) API address exactly as configured", () => {
    expect(authTransport("https://api.trytree.house")).toEqual({
      baseURL: "https://api.trytree.house",
    });
    expect(authTransport("http://127.0.0.1:3010")).toEqual({ baseURL: "http://127.0.0.1:3010" });
  });

  it("gives better-auth an http placeholder for any other base", () => {
    const t = authTransport("treehouse-app://app");
    expect(t.baseURL).toMatch(/^http:\/\/[^/]+\.invalid$/);
    expect(t.customFetchImpl).toBeTypeOf("function");
  });

  it("rewrites every request shape back onto the configured base", async () => {
    const seen: string[] = [];
    const fake = vi.fn(async (input: RequestInfo | URL) => {
      seen.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return new Response("{}");
    });
    const t = authTransport("treehouse-app://app/", fake as unknown as typeof fetch);
    const f = t.customFetchImpl!;
    await f(`${t.baseURL}/api/auth/get-session`);
    await f(new URL(`${t.baseURL}/api/auth/sign-out`));
    await f(new Request(`${t.baseURL}/api/auth/sign-in/email?x=1`, { method: "POST", body: "{}" }));
    expect(seen).toEqual([
      "treehouse-app://app/api/auth/get-session",
      "treehouse-app://app/api/auth/sign-out",
      "treehouse-app://app/api/auth/sign-in/email?x=1",
    ]);
  });

  it("passes the request options through untouched", async () => {
    const fake = vi.fn(async () => new Response("{}"));
    const t = authTransport("treehouse-app://app", fake as unknown as typeof fetch);
    const init = { method: "POST", credentials: "include" as const, body: "{}" };
    await t.customFetchImpl!(`${t.baseURL}/api/auth/sign-out`, init);
    expect(fake).toHaveBeenCalledWith("treehouse-app://app/api/auth/sign-out", init);
  });

  it("leaves a URL that is not on the placeholder alone", async () => {
    const fake = vi.fn(async () => new Response("{}"));
    const t = authTransport("treehouse-app://app", fake as unknown as typeof fetch);
    await t.customFetchImpl!("https://elsewhere.example/x");
    expect(fake).toHaveBeenCalledWith("https://elsewhere.example/x", undefined);
  });

  it("does not mistake a host that only starts like the placeholder for it", async () => {
    const fake = vi.fn(async () => new Response("{}"));
    const t = authTransport("treehouse-app://app", fake as unknown as typeof fetch);
    await t.customFetchImpl!(`${t.baseURL}.elsewhere.example/x`);
    expect(fake).toHaveBeenCalledWith(`${t.baseURL}.elsewhere.example/x`, undefined);
  });
});