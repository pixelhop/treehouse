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

const jsonByData = new WeakMap<object, string>();

function dataJson(data: unknown): string {
  if (typeof data !== "object" || data === null) return JSON.stringify(data);
  let json = jsonByData.get(data);
  if (json === undefined) {
    json = JSON.stringify(data);
    jsonByData.set(data, json);
  }
  return json;
}

/** `json` (an object's JSON) with `key: valueJson` appended as its last member. */
function withMember(json: string, key: string, valueJson: string): string {
  const member = `${JSON.stringify(key)}:${valueJson}`;
  return json === "{}" ? `{${member}}` : `${json.slice(0, -1)},${member}}`;
}

type DehydratedQuery = PersistedClient["clientState"]["queries"][number];

function queryJson(query: DehydratedQuery): string {
  const { state, ...head } = query;
  const { data, ...rest } = state;
  // JSON.stringify drops an undefined member, so leave it out here too.
  const stateJson =
    data === undefined
      ? JSON.stringify(rest)
      : withMember(JSON.stringify(rest), "data", dataJson(data));
  return withMember(JSON.stringify(head), "state", stateJson);
}

export function serializePersistedClient(client: PersistedClient): string {
  const { clientState, ...top } = client;
  const { queries, ...stateRest } = clientState;
  const clientStateJson = withMember(
    JSON.stringify(stateRest),
    "queries",
    `[${queries.map(queryJson).join(",")}]`,
  );
  return withMember(JSON.stringify(top), "clientState", clientStateJson);
}