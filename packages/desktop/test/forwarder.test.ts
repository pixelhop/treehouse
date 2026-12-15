import { describe, expect, it } from "vite-plus/test";
import { BUNDLE_ORIGIN } from "../src/bundle-urls";
import { failedDownloadDetail, uniqueDownloadPath } from "../src/downloads";
import { FRAME_STAMP_HEADER } from "../src/forward-guard";
import {
  downstreamResponse,
  failureResponse,
  isFailedNavigation,
  forwardedRequestHeaders,
  forwardedResponseHeaders,
  loggablePath,
  textResponse,
  upstreamFailure,
  upstreamInit,
  upstreamUrl,
} from "../src/forwarder";

const API = "https://api.trytree.house";

describe("forwardedRequestHeaders", () => {
  it("keeps what the API needs to answer the request", () => {
    const out = forwardedRequestHeaders(
      new Headers({
        "content-type": "application/json",
        accept: "*/*",
        "if-match": '"7"',
        range: "bytes=0-99",
        "x-treehouse-path": "a.md",
      }),
    );
    expect(out.get("content-type")).toBe("application/json");
    expect(out.get("if-match")).toBe('"7"');
    expect(out.get("range")).toBe("bytes=0-99");
    expect(out.get("x-treehouse-path")).toBe("a.md");
  });

  it("drops the page's cookie, origin and referer, and the frame stamp", () => {
    const out = forwardedRequestHeaders(
      new Headers({
        cookie: "better-auth.session_token=forged",
        origin: BUNDLE_ORIGIN,
        referer: `${BUNDLE_ORIGIN}/w/abc`,
        host: "app",
        [FRAME_STAMP_HEADER]: "nonce;xhr;top",
        "sec-fetch-site": "same-origin",
        "sec-fetch-dest": "document",
      }),
    );
    expect([...out.keys()]).toEqual([]);
  });

  it("never asks the API for a redirect, which the forwarder cannot pass on", () => {
    const out = forwardedRequestHeaders(new Headers({ "x-treehouse-byte-redirect": "1" }));
    expect(out.has("x-treehouse-byte-redirect")).toBe(false);
  });
});

describe("forwardedResponseHeaders", () => {
  it("never passes a session cookie to the renderer", () => {
    const upstream = new Headers();
    upstream.append("set-cookie", "better-auth.session_token=secret; HttpOnly");
    upstream.append("set-cookie", "other=1");
    upstream.set("content-type", "application/json");
    const out = forwardedResponseHeaders(upstream);
    expect(out.has("set-cookie")).toBe(false);
    expect(out.getSetCookie()).toEqual([]);
    expect(out.get("content-type")).toBe("application/json");
  });

  it("never passes a session token the web app's scripts cannot read either", () => {
    const out = forwardedResponseHeaders(
      new Headers({ "set-auth-jwt": "eyJ.secret.sig", "set-auth-token": "secret", etag: '"v2"' }),
    );
    expect(out.has("set-auth-jwt")).toBe(false);
    expect(out.has("set-auth-token")).toBe(false);
    expect(out.get("etag")).toBe('"v2"');
  });

  it("drops CORS headers, which name an origin the bundle is not", () => {
    const out = forwardedResponseHeaders(
      new Headers({
        "access-control-allow-origin": "https://app.trytree.house",
        "access-control-allow-credentials": "true",
        vary: "Origin",
      }),
    );
    expect(out.has("access-control-allow-origin")).toBe(false);
    expect(out.has("access-control-allow-credentials")).toBe(false);
    expect(out.get("vary")).toBe("Origin");
  });

  it("drops encoding headers for a body that was already decoded", () => {
    const out = forwardedResponseHeaders(
      new Headers({ "content-encoding": "gzip", "content-length": "120", etag: '"3"' }),
    );
    expect(out.has("content-encoding")).toBe(false);
    expect(out.has("content-length")).toBe(false);
    expect(out.get("etag")).toBe('"3"');
  });

  it("keeps the length and range of an unencoded body", () => {
    const out = forwardedResponseHeaders(
      new Headers({ "content-length": "100", "content-range": "bytes 0-99/500" }),
    );
    expect(out.get("content-length")).toBe("100");
    expect(out.get("content-range")).toBe("bytes 0-99/500");
  });
});

describe("upstreamUrl", () => {
  it("keeps path and query and drops the fragment", () => {
    expect(upstreamUrl(`${BUNDLE_ORIGIN}/api/workspaces/x/list?prefix=a%20b#f`, API)).toBe(
      `${API}/api/workspaces/x/list?prefix=a%20b`,
    );
  });

  it("cannot be steered to another host", () => {
    expect(upstreamUrl(`${BUNDLE_ORIGIN}//evil.example/api/x`, API)).toMatch(/^https:\/\/api\./);
    expect(new URL(upstreamUrl(`${BUNDLE_ORIGIN}/api/../../x`, API)).origin).toBe(API);
  });
});

describe("loggablePath", () => {
  it("keeps file names and tokens out of the log", () => {
    expect(loggablePath("/api/workspaces/abc/files/Tax%20Return.md")).toBe(
      "/api/workspaces/abc/files/…",
    );
    expect(loggablePath("/api/share/tok123/files/a")).toBe("/api/share/…");
    expect(loggablePath("/api/invites/tok123/accept")).toBe("/api/invites/…");
  });

  it("keeps paths that carry neither", () => {
    expect(loggablePath("/api/auth/get-session")).toBe("/api/auth/get-session");
    expect(loggablePath("/api/workspaces/abc/files")).toBe("/api/workspaces/abc/files");
  });
});

describe("uniqueDownloadPath", () => {
  const taken =
    (...names: string[]) =>
    (p: string) =>
      names.some((n) => p === `/dl/${n}`);

  it("uses the suggested name when it is free", () => {
    expect(uniqueDownloadPath("/dl", "notes.md", taken())).toBe("/dl/notes.md");
  });

  it("numbers it like a browser when it is taken", () => {
    expect(uniqueDownloadPath("/dl", "notes.md", taken("notes.md"))).toBe("/dl/notes (1).md");
    expect(uniqueDownloadPath("/dl", "notes.md", taken("notes.md", "notes (1).md"))).toBe(
      "/dl/notes (2).md",
    );
    expect(uniqueDownloadPath("/dl", "README", taken("README"))).toBe("/dl/README (1)");
  });

  it("never leaves the downloads folder", () => {
    expect(uniqueDownloadPath("/dl", "../../etc/passwd", taken())).toBe("/dl/passwd");
    expect(uniqueDownloadPath("/dl", "..\\..\\x.txt", taken())).toBe("/dl/x.txt");
    expect(uniqueDownloadPath("/dl", "", taken())).toBe("/dl/download");
  });
});
describe("upstreamInit", () => {
  it("streams a body half-duplex, sends the partition's credentials and never follows a redirect", async () => {
    const req = new Request(`${BUNDLE_ORIGIN}/api/workspaces`, {
      method: "POST",
      body: '{"name":"x"}',
      headers: {
        "content-type": "application/json",
        cookie: "a=b",
        [FRAME_STAMP_HEADER]: "n;xhr;top",
      },
    });
    const init = upstreamInit(req) as RequestInit & { duplex?: string };
    expect(init.method).toBe("POST");
    expect(init.duplex).toBe("half");
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("include");
    expect(init.signal).toBe(req.signal);
    const headers = init.headers as Headers;
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.has("cookie")).toBe(false);
    expect(headers.has(FRAME_STAMP_HEADER)).toBe(false);
    expect(await new Response(init.body).text()).toBe('{"name":"x"}');
  });

  it("sends no body for GET or HEAD", () => {
    for (const method of ["GET", "HEAD"]) {
      const init = upstreamInit(
        new Request(`${BUNDLE_ORIGIN}/api/x`, { method }),
      ) as RequestInit & {
        duplex?: string;
      };
      expect(init.body, method).toBeUndefined();
      expect(init.duplex, method).toBeUndefined();
    }
  });
});

describe("downstreamResponse", () => {
  it("passes status, body and filtered headers through", async () => {
    const upstream = new Response("hello", {
      status: 201,
      statusText: "Created",
      headers: { "set-cookie": "s=1", "x-treehouse-version": "3" },
    });
    const res = downstreamResponse(upstream, "POST");
    expect(res.status).toBe(201);
    expect(res.statusText).toBe("Created");
    expect(res.headers.has("set-cookie")).toBe(false);
    expect(res.headers.get("x-treehouse-version")).toBe("3");
    expect(await res.text()).toBe("hello");
  });

  it("sends no body for HEAD or a null-body status", async () => {
    expect(await downstreamResponse(new Response("x"), "HEAD").text()).toBe("");
    const notModified = downstreamResponse(new Response(null, { status: 304 }), "GET");
    expect(notModified.status).toBe(304);
    expect(notModified.body).toBeNull();
  });

  it("turns an informational status into a 502", () => {
    // A Response cannot be constructed with a 1xx status, so stand one in.
    const informational = { status: 103, statusText: "", headers: new Headers(), body: null };
    expect(downstreamResponse(informational as unknown as Response, "GET").status).toBe(502);
  });
});

describe("textResponse", () => {
  it("is plain text with the given status", async () => {
    const res = textResponse(403, "Forbidden");
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toBe("Forbidden");
  });
});
describe("upstreamFailure", () => {
  it("recognises Electron's redirect refusals", () => {
    // The messages Electron 45's ses.fetch rejects with for "error" and "manual".
    const policy = new Error("Attempted to redirect, but redirect policy was 'error'");
    expect(upstreamFailure(policy, false)).toBe("redirect");
    expect(upstreamFailure(new Error("Redirect was cancelled"), false)).toBe("redirect");
  });

  it("calls anything else unreachable, and an abort cancelled", () => {
    expect(upstreamFailure(new Error("net::ERR_CONNECTION_REFUSED"), false)).toBe("unreachable");
    expect(upstreamFailure("boom", false)).toBe("unreachable");
    expect(upstreamFailure(new Error("Redirect was cancelled"), true)).toBe("cancelled");
  });
});

describe("isFailedNavigation", () => {
  const top = { resourceType: "mainFrame", topFrame: true };
  it("is a top-frame navigation that got an error", () => {
    for (const status of [400, 401, 403, 404, 500, 502, 503])
      expect(isFailedNavigation(top, status)).toBe(true);
  });
  it("lets a file, an empty answer or a cancelled request through", () => {
    for (const status of [200, 204, 206, 304, 499])
      expect(isFailedNavigation(top, status)).toBe(false);
  });
  it("never applies to the page's own requests or an unstamped one", () => {
    expect(isFailedNavigation({ resourceType: "xhr", topFrame: true }, 404)).toBe(false);
    expect(isFailedNavigation({ resourceType: "subFrame", topFrame: false }, 404)).toBe(false);
    expect(isFailedNavigation({ resourceType: "image", topFrame: false }, 500)).toBe(false);
    expect(isFailedNavigation(null, 404)).toBe(false);
  });
});

describe("failureResponse", () => {
  it("tells a refused redirect apart from an unreachable server", async () => {
    const redirect = failureResponse("redirect");
    const unreachable = failureResponse("unreachable");
    expect(redirect.status).toBe(502);
    expect(unreachable.status).toBe(502);
    expect(await redirect.text()).toMatch(/redirect/);
    expect(await unreachable.text()).toMatch(/couldn't reach/);
    expect(failureResponse("cancelled").status).toBe(499);
  });
});

describe("failedDownloadDetail", () => {
  it("says the file is gone, access is gone, or the server is unreachable", () => {
    expect(failedDownloadDetail(404)).toMatch(/isn't there any more/);
    expect(failedDownloadDetail(410)).toMatch(/isn't there any more/);
    expect(failedDownloadDetail(401)).toMatch(/signed out/);
    expect(failedDownloadDetail(403)).toMatch(/signed out/);
    for (const status of [0, 499, 500, 502, 503]) {
      expect(failedDownloadDetail(status), String(status)).toMatch(/couldn't reach the server/);
    }
  });
});