import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { H3Event } from "h3";

/**
 * Answer one MCP request with `server` over a stateless streamable-HTTP
 * transport, and close both when the HTTP response closes.
 *
 * The close is what keeps a long-running API from filling its heap. A client's
 * `GET` opens an event stream, and the SDK arms a keep-alive timer on it that
 * stops only when the stream is cancelled. h3 pipes the stream into the Node
 * response without ever cancelling it when the client goes away, so without
 * this the timer, the transport and the whole server (every tool) stayed in
 * memory until the process died. In production that was a restart every two
 * days or so, once the heap was full and the health check timed out.
 */
export async function serveStatelessMcp(
  event: H3Event,
  server: McpServer,
  request: Request,
): Promise<Response> {
  const res = event.node.res;
  if (res.destroyed) {
    // The client left while the request was being authenticated, so `close`
    // has already fired and would never clean up what is opened below.
    await server.close();
    return new Response(null, { status: 499 });
  }
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless — fits horizontally-scaled hosting
    enableJsonResponse: true,
  });
  res.once("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}