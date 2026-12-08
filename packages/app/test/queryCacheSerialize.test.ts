import type { PersistedClient } from "@tanstack/query-persist-client-core";
import { describe, expect, it } from "vite-plus/test";
import { serializePersistedClient } from "../app/utils/queryCacheSerialize";

type Query = PersistedClient["clientState"]["queries"][number];

function query(key: unknown[], state: Partial<Query["state"]> & Record<string, unknown>): Query {
  return { queryKey: key, queryHash: JSON.stringify(key), state } as unknown as Query;
}

function client(queries: Query[]): PersistedClient {
  return {
    timestamp: 1_700_000_000_000,
    buster: "v2",
    clientState: { mutations: [], queries },
  };
}

const roundTrip = (c: PersistedClient) => JSON.parse(serializePersistedClient(c));
const reference = (c: PersistedClient) => JSON.parse(JSON.stringify(c));

describe("serializePersistedClient", () => {
  it("parses to the same value JSON.stringify gives", () => {
    const c = client([
      query(["entries", "w1"], {
        data: { entries: [{ path: "a.md", version: 3 }], orders: { "": ["a.md"] } },
        dataUpdatedAt: 5,
        status: "success",
        error: null,
      }),
      query(["file", "w1", "a.md", 3], { data: '# hello "quoted"\n', status: "success" }),
      query(["count"], { data: 0, status: "success" }),
      query(["missing"], { data: null, status: "success" }),
      query(["pending"], { data: undefined, status: "pending", fetchStatus: "idle" }),
      query(["only-data"], { data: [1, 2] }),
      query(["nothing"], {}),
    ]);
    expect(roundTrip(c)).toEqual(reference(c));
  });

  it("leaves out data JSON.stringify would leave out", () => {
    const c = client([
      query(["symbol"], { data: Symbol("x"), status: "success" }),
      query(["fn"], { data: () => 1, status: "success" }),
      query(["to-json-undefined"], { data: { toJSON: () => undefined }, status: "success" }),
      query(["to-json-key"], { data: { toJSON: (key: string) => key }, status: "success" }),
    ]);
    expect(() => JSON.parse(serializePersistedClient(c))).not.toThrow();
    expect(roundTrip(c)).toEqual(reference(c));
  });

  it("handles an empty cache", () => {
    const c = client([]);
    expect(roundTrip(c)).toEqual(reference(c));
  });

  it("reuses an unchanged data object's JSON and re-serialises replaced data", () => {
    const data = { entries: [{ path: "a.md" }] };
    const first = client([query(["entries"], { data, status: "success" })]);
    const once = serializePersistedClient(first);
    const again = serializePersistedClient(
      client([query(["entries"], { data, status: "success" })]),
    );
    expect(again).toBe(once);

    const replaced = { entries: [{ path: "b.md" }] };
    const next = client([query(["entries"], { data: replaced, status: "success" })]);
    expect(roundTrip(next)).toEqual(reference(next));
  });
});