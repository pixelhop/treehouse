import { PassThrough } from "node:stream";
import type { H3Event } from "h3";
import { describe, expect, it } from "vite-plus/test";
import { serveBlob } from "../server/utils/serve-blob";

/** An event whose client has already gone: the response is destroyed. */
function goneClient(): H3Event {
  const res = Object.assign(new PassThrough(), {
    headersSent: false,
    statusCode: 200,
    setHeader() {},
    getHeader() {
      return undefined;
    },
  });
  res.destroy();
  return { node: { req: { headers: {} }, res } } as unknown as H3Event;
}

describe("serveBlob", () => {
  it("closes the storage body even when streaming never starts", async () => {
    let closed = 0;
    let started = false;
    const blob = {
      size: 3,
      contentType: "x",
      range: null,
      body: (async function* () {
        started = true;
        yield new Uint8Array([1, 2, 3]);
      })(),
      close: () => void closed++,
    };
    await serveBlob(goneClient(), blob).catch(() => {});
    expect(started).toBe(false);
    expect(closed).toBe(1);
  });

  it("treats a client that left before the first byte as routine, not an error", async () => {
    // Production logged a burst of these as unhandled 500s: a client fetched a
    // folder's files and cancelled them before any bytes went out.
    const blob = {
      size: 3,
      contentType: "x",
      range: null,
      body: (async function* () {
        yield new Uint8Array([1, 2, 3]);
      })(),
    };
    await expect(serveBlob(goneClient(), blob)).resolves.toBe(0);
  });

  it("treats a client that hangs up while storage is still answering as routine", async () => {
    const res = Object.assign(new PassThrough(), {
      headersSent: false,
      statusCode: 200,
      setHeader() {},
    });
    const event = { node: { req: { headers: {} }, res } } as unknown as H3Event;
    const blob = {
      size: 3,
      contentType: "x",
      range: null,
      body: (async function* () {
        // The client cancels while the first chunk is still on its way.
        res.destroy();
        await new Promise((r) => setTimeout(r, 5));
        yield new Uint8Array([1, 2, 3]);
      })(),
    };
    await expect(serveBlob(event, blob)).resolves.toBe(0);
  });

  it("still fails a read whose source breaks before anything is sent", async () => {
    // A decrypt failure on the first chunk must reach the route's error
    // handling, which can still answer, rather than being taken for a hang-up.
    const res = Object.assign(new PassThrough(), {
      headersSent: false,
      statusCode: 200,
      setHeader() {},
    });
    res.resume();
    const event = { node: { req: { headers: {} }, res } } as unknown as H3Event;
    const blob = {
      size: 3,
      contentType: "x",
      range: null,
      body: {
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.reject(new Error("chunk failed authentication")),
        }),
      } as AsyncIterable<Uint8Array>,
    };
    await expect(serveBlob(event, blob)).rejects.toThrow("chunk failed authentication");
  });

  it("still fails a read whose storage stream closes early before anything is sent", async () => {
    // Storage closing early raises the same code as a client hanging up.
    const res = Object.assign(new PassThrough(), {
      headersSent: false,
      statusCode: 200,
      setHeader() {},
    });
    res.resume();
    const event = { node: { req: { headers: {} }, res } } as unknown as H3Event;
    const closed = Object.assign(new Error("Premature close"), {
      code: "ERR_STREAM_PREMATURE_CLOSE",
    });
    const blob = {
      size: 3,
      contentType: "x",
      range: null,
      body: {
        [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(closed) }),
      } as AsyncIterable<Uint8Array>,
    };
    await expect(serveBlob(event, blob)).rejects.toBe(closed);
  });

  it("closes the storage body after a 416", async () => {
    let closed = 0;
    const res = Object.assign(new PassThrough(), {
      headersSent: false,
      statusCode: 200,
      setHeader() {},
    });
    const event = { node: { req: { headers: {} }, res } } as unknown as H3Event;
    await serveBlob(event, {
      size: 3,
      contentType: "x",
      range: "unsatisfiable",
      body: (async function* () {})(),
      close: () => void closed++,
    });
    expect(closed).toBe(1);
  });
});