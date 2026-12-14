import { describe, expect, it } from "vite-plus/test";
import {
  askServerCompat,
  compatNotice,
  compatRedirect,
  UPDATE_REQUIRED,
  verdictAfter,
} from "../app/utils/compat";

const route = (fullPath: string) => {
  const url = new URL(fullPath, "https://bundle.invalid");
  return { path: url.pathname, fullPath, query: Object.fromEntries(url.searchParams) };
};

const respond = (body: string, status = 200) =>
  (() => Promise.resolve(new Response(body, { status }))) as unknown as typeof fetch;

describe("askServerCompat", () => {
  it("asks the health route on the API base it is given", async () => {
    const asked: string[] = [];
    const fetchFn = ((url: string) => {
      asked.push(url);
      return Promise.resolve(new Response(JSON.stringify({ status: "ok" })));
    }) as unknown as typeof fetch;
    await askServerCompat(fetchFn, "treehouse-app://app");
    expect(asked).toEqual(["treehouse-app://app/api/health"]);
  });

  it("judges an answer the server gave", async () => {
    const answer = (minClient: number) =>
      JSON.stringify({ status: "ok", compat: { level: 1, minClient } });
    expect(await askServerCompat(respond(answer(1)), "x")).toBe("ok");
    expect(await askServerCompat(respond(answer(999)), "x")).toBe("update-app");
  });

  it("reads a server from before the handshake as fine", async () => {
    expect(await askServerCompat(respond(JSON.stringify({ status: "ok" })), "x")).toBe("ok");
  });

  it("has no verdict for a request that failed", async () => {
    const tooOld = JSON.stringify({ compat: { level: 1, minClient: 999 } });
    // A 5xx, even one whose body would say the app is too old.
    expect(await askServerCompat(respond(tooOld, 503), "x")).toBeNull();
    expect(await askServerCompat(respond("Not found", 404), "x")).toBeNull();
    // A body that is not JSON (a proxy's error page).
    expect(await askServerCompat(respond("<html>Bad gateway</html>"), "x")).toBeNull();
    // Offline, refused or timed out.
    const offline = (() =>
      Promise.reject(new TypeError("Failed to fetch"))) as unknown as typeof fetch;
    expect(await askServerCompat(offline, "x")).toBeNull();
    const timedOut = (() =>
      Promise.reject(new DOMException("timed out", "TimeoutError"))) as unknown as typeof fetch;
    expect(await askServerCompat(timedOut, "x")).toBeNull();
  });
});

describe("verdictAfter", () => {
  it("takes the server's answer", () => {
    expect(verdictAfter(null, "ok")).toBe("ok");
    expect(verdictAfter("update-app", "ok")).toBe("ok");
    expect(verdictAfter("ok", "update-server")).toBe("update-server");
  });

  it("keeps what it had when the server gave no answer", () => {
    // Nothing known yet: still nothing, so no notice.
    expect(verdictAfter(null, null)).toBeNull();
    // "Try again" pressed while offline: the notice stays.
    expect(verdictAfter("update-app", null)).toBe("update-app");
    expect(verdictAfter("ok", null)).toBe("ok");
  });
});

describe("compatRedirect", () => {
  const routes = [
    "/workspace",
    "/w/abc/notes/a.md?tab=2",
    "/setup",
    "/sign-in?redirect=%2Fw%2Fabc",
  ];

  it("sends every route to the notice while something needs updating, keeping where it was going", () => {
    for (const verdict of ["update-app", "update-server"] as const) {
      for (const path of routes) {
        const target = compatRedirect(verdict, route(path));
        expect(target).toBe(`${UPDATE_REQUIRED}?to=${encodeURIComponent(path)}`);
        expect(route(target!).query.to).toBe(path);
      }
    }
  });

  it("leaves the notice alone while something needs updating", () => {
    expect(compatRedirect("update-app", route(`${UPDATE_REQUIRED}?to=%2Fsetup`))).toBeNull();
    expect(compatRedirect("update-server", route(UPDATE_REQUIRED))).toBeNull();
  });

  it("knows the notice by the other addresses the router serves it at", () => {
    for (const path of [`${UPDATE_REQUIRED}/`, "/Update-Required"]) {
      expect(compatRedirect("update-app", route(path)), path).toBeNull();
      expect(compatRedirect("ok", route(`${path}?to=%2Fsetup`)), path).toBe("/setup");
    }
  });

  it("lets every other route through when nothing needs updating, or before an answer", () => {
    for (const verdict of ["ok", null] as const) {
      for (const path of routes) expect(compatRedirect(verdict, route(path))).toBeNull();
    }
  });

  it("sends the notice on to where the person was going once nothing needs updating", () => {
    for (const path of routes) {
      const notice = route(`${UPDATE_REQUIRED}?to=${encodeURIComponent(path)}`);
      expect(compatRedirect("ok", notice)).toBe(path);
      expect(compatRedirect(null, notice)).toBe(path);
    }
  });

  it("sends the notice to the workspace when it was given nowhere usable to go", () => {
    expect(compatRedirect("ok", route(UPDATE_REQUIRED))).toBe("/workspace");
    for (const to of [
      "https://evil.example/",
      "//evil.example",
      "/x/..//evil.example",
      UPDATE_REQUIRED,
      `${UPDATE_REQUIRED}?to=%2Fsetup`,
      `${UPDATE_REQUIRED}/`,
      "/Update-Required",
    ]) {
      const notice = route(`${UPDATE_REQUIRED}?to=${encodeURIComponent(to)}`);
      expect(compatRedirect("ok", notice), to).toBe("/workspace");
    }
  });
});

describe("compatNotice", () => {
  it("says nothing when nothing needs updating", () => {
    expect(compatNotice("ok", "https://treehouse.example.com")).toBeNull();
    expect(compatNotice(null, "https://treehouse.example.com")).toBeNull();
  });

  it("asks for the app to be updated from the menu bar, naming the server", () => {
    const notice = compatNotice("update-app", "https://th.example.com:8443/base");
    expect(notice?.title).toBe("Update Treehouse to carry on");
    expect(notice?.body.join(" ")).toContain("too old for the server at th.example.com:8443.");
    // The menu's update item changes its label with the updater's state, so
    // the notice must not quote one of them.
    expect(notice?.body.join(" ")).toContain("the update item in its menu");
    expect(notice?.body.join(" ")).not.toContain("Check for Updates");
  });

  it("asks for the server to be updated by whoever runs it, naming it", () => {
    const notice = compatNotice("update-server", "http://127.0.0.1:3110");
    expect(notice?.title).toBe("This server needs updating");
    expect(notice?.body.join(" ")).toContain("The server at 127.0.0.1:3110 runs an older version");
    expect(notice?.body.join(" ")).toContain("whoever runs it");
  });

  it("names an address that is not a URL as it is", () => {
    expect(compatNotice("update-server", "my-server")?.body[0]).toContain("at my-server ");
  });

  it("uses no em dashes", () => {
    for (const verdict of ["update-app", "update-server"] as const) {
      const notice = compatNotice(verdict, "https://a.example")!;
      expect([notice.title, ...notice.body].join(" ")).not.toContain("—");
    }
  });
});