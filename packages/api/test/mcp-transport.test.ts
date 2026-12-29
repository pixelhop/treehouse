import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  createApp,
  defineEventHandler,
  getQuery,
  sendWebResponse,
  toNodeListener,
  toWebRequest,
} from "h3";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { serveStatelessMcp } from "../server/utils/mcp-transport";

// The per-request MCP server must be closed when its HTTP response closes. A
// client's GET event stream otherwise outlives the client (h3 never cancels it,
// and the SDK's keep-alive timer holds it), and every disconnected agent left a
// whole server in memory until the API ran out of heap.

const servers: { closed: Promise<void>; served: Promise<Response> }[] = [];
let http: Server;
let url: string;

beforeAll(async () => {
  const app = createApp();
  app.use(
    "/api/mcp",
    defineEventHandler(async (event) => {
      const server = new McpServer({ name: "test", version: "0" });
      let served!: (response: Response) => void;
      const record = {
        closed: new Promise<void>((resolve) => (server.server.onclose = resolve)),
        served: new Promise<Response>((resolve) => (served = resolve)),
      };
      servers.push(record);
      // Stands in for authentication, which the client can hang up during.
      const delay = Number(getQuery(event).delay ?? 0);
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      const response = await serveStatelessMcp(event, server, toWebRequest(event));
      served(response);
      return sendWebResponse(event, response);
    }),
  );
  http = createServer(toNodeListener(app));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/mcp`;
});

afterAll(() => {
  http.closeAllConnections();
  return new Promise<void>((resolve) => http.close(() => resolve()));
});

const within = (ms: number, p: Promise<void>) =>
  Promise.race([
    p.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);

describe("serveStatelessMcp", () => {
  it("closes the server when a client drops its event stream", async () => {
    const before = servers.length;
    const ac = new AbortController();
    // The stream's headers only go out with its first keep-alive write, 15 s in,
    // so this does not wait for the response before hanging up.
    const pending = fetch(url, {
      headers: { accept: "text/event-stream", "mcp-protocol-version": "2025-06-18" },
      signal: ac.signal,
    }).catch(() => undefined);
    await expect.poll(() => servers.length).toBe(before + 1);
    const record = servers[before];
    await record.served;
    ac.abort();
    await pending;
    expect(await within(2000, record.closed)).toBe(true);
  });

  it("opens no stream for a client that left before it was served", async () => {
    const before = servers.length;
    const ac = new AbortController();
    const pending = fetch(`${url}?delay=300`, {
      headers: { accept: "text/event-stream", "mcp-protocol-version": "2025-06-18" },
      signal: ac.signal,
    }).catch(() => undefined);
    await expect.poll(() => servers.length).toBe(before + 1);
    ac.abort();
    await pending;
    expect((await servers[before].served).status).toBe(499);
  });

  it("still answers a request, then closes its server", async () => {
    const before = servers.length;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "0" },
        },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result?: { serverInfo?: { name?: string } } };
    expect(body.result?.serverInfo?.name).toBe("test");
    expect(await within(2000, servers[before].closed)).toBe(true);
  });
});