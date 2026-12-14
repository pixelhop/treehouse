import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp, createRouter, toNodeListener } from "h3";
import {
  CLIENT_COMPAT_LEVEL,
  judgeCompat,
  MIN_CLIENT_COMPAT_LEVEL,
  SERVER_COMPAT_LEVEL,
} from "shared/compat";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const health = (await import("../server/routes/api/health.get")).default;

let server: Server;
let base: string;

beforeAll(async () => {
  const app = createApp();
  app.use(createRouter().get("/api/health", health));
  server = createServer(toNodeListener(app));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("GET /api/health", () => {
  it("reports liveness and the server's compatibility levels", async () => {
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(typeof body.timestamp).toBe("string");
    expect(body.compat).toEqual({ level: SERVER_COMPAT_LEVEL, minClient: MIN_CLIENT_COMPAT_LEVEL });
  });

  it("is an answer the app built from the same commit accepts", async () => {
    const body: unknown = await (await fetch(`${base}/api/health`)).json();
    expect(judgeCompat(body)).toBe("ok");
    expect(MIN_CLIENT_COMPAT_LEVEL).toBeLessThanOrEqual(CLIENT_COMPAT_LEVEL);
  });
});