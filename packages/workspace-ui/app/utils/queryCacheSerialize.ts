// Serialising the persisted query cache without re-serialising what hasn't
// changed.
//
// The cache is saved after every change to it (throttled to once a second): a
// file opened, the activity poll, a comment. Each save used to JSON.stringify
// the whole cache, and the file listing alone is megabytes for a large
// workspace, so every save cost the main thread ~10 ms for data that had not
// changed. A query's data is replaced, never mutated, when it refetches, so its
// JSON can be remembered per data object and spliced into each save as is.
// The output parses to the same value JSON.stringify(client) gives (only member
// order differs), so the default JSON.parse restore reads it unchanged.
import type { PersistedClient } from "@tanstack/query-persist-client-core";

const memberByData = new WeakMap<object, string>();

/**
 * The `"data":…` member JSON.stringify would write for `data`, or "" where it
 * would leave the member out (undefined, a function or symbol, a `toJSON` that
 * returns undefined). Stringified as a property, so `toJSON` sees its key.
 */
function dataMember(data: unknown): string {
  const memo = typeof data === "object" && data !== null;
  let member = memo ? memberByData.get(data) : undefined;
  if (member === undefined) {
    member = JSON.stringify({ data }).slice(1, -1);
    if (memo) memberByData.set(data, member);
  }
  return member;
}

/** `json` (an object's JSON) with `member` (`"key":value`) appended last. */
function withMember(json: string, member: string): string {
  if (!member) return json;
  return json === "{}" ? `{${member}}` : `${json.slice(0, -1)},${member}}`;
}

const member = (key: string, valueJson: string) => `${JSON.stringify(key)}:${valueJson}`;

type DehydratedQuery = PersistedClient["clientState"]["queries"][number];

function queryJson(query: DehydratedQuery): string {
  const { state, ...head } = query;
  const { data, ...rest } = state;
  const stateJson = withMember(JSON.stringify(rest), dataMember(data));
  return withMember(JSON.stringify(head), member("state", stateJson));
}

export function serializePersistedClient(client: PersistedClient): string {
  const { clientState, ...top } = client;
  const { queries, ...stateRest } = clientState;
  const clientStateJson = withMember(
    JSON.stringify(stateRest),
    member("queries", `[${queries.map(queryJson).join(",")}]`),
  );
  return withMember(JSON.stringify(top), member("clientState", clientStateJson));
}