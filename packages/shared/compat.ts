// The version handshake between the desktop app and the server it is connected
// to. The desktop app ships its own UI, so an installed app and a server can be
// different releases: a self-hosted server can lag behind the app, and an app
// that has not updated can lag behind the server. Two integers on each side let
// the app tell which of the two is out of date, instead of failing at random.
//
// Each build bakes in its own copy of these constants. The server reads only
// SERVER_COMPAT_LEVEL and MIN_CLIENT_COMPAT_LEVEL and reports them from
// `GET /api/health`. The app reads only CLIENT_COMPAT_LEVEL and
// MIN_SERVER_COMPAT_LEVEL and judges the server's report with `judgeCompat`.
// Changing a constant therefore changes nothing for builds already released;
// it takes effect in the server or app built from the change.
//
// Levels are whole numbers that only ever go up. Raise one in the same change
// that makes it true, and never for a change that older builds survive.

/**
 * Read by the server. Raise it when the server gains something (a route, a
 * field, a behaviour) that a newer app depends on, and raise
 * MIN_SERVER_COMPAT_LEVEL to the same value in the app change that starts
 * depending on it.
 */
export const SERVER_COMPAT_LEVEL = 1;

/**
 * Read by the server: the oldest app level it still works with. Raise it when
 * the server changes or removes something that older apps call. First raise
 * CLIENT_COMPAT_LEVEL to the new value in an app release that no longer needs
 * the old behaviour, so that an up-to-date app is never refused.
 */
export const MIN_CLIENT_COMPAT_LEVEL = 1;

/**
 * Read by the app: its own level. Raise it in the app release that stops
 * depending on something the server is about to change or remove, which in
 * practice is whenever MIN_CLIENT_COMPAT_LEVEL is about to be raised past it.
 */
export const CLIENT_COMPAT_LEVEL = 1;

/**
 * Read by the app: the oldest server level it works with. Level 0 is a server
 * from before this handshake, which reports no level at all. Those servers work
 * with this app, so nothing is refused at 0. Raise it when the app starts to
 * depend on something only a server at that level has.
 */
export const MIN_SERVER_COMPAT_LEVEL = 0;

/** What the server reports under `compat` in `GET /api/health`. */
interface ServerCompat {
  level: number;
  minClient: number;
}

/** What the app knows about itself. */
interface ClientCompat {
  level: number;
  minServer: number;
}

/** Whether the app and the server work together, and if not, which to update. */
export type CompatVerdict = "ok" | "update-app" | "update-server";

/** A server from before the handshake: level 0, and no minimum app level. */
const UNVERSIONED: ServerCompat = { level: 0, minClient: 0 };

function isLevel(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The server's levels from a health answer. An answer without a usable `compat`
 * block (a server from before the handshake, or anything malformed) reads as a
 * server at level 0 that asks nothing of the app. A block is usable only when
 * both levels are whole numbers of zero or more.
 */
function readServerCompat(answer: unknown): ServerCompat {
  if (typeof answer !== "object" || answer === null) return UNVERSIONED;
  const compat: unknown = (answer as { compat?: unknown }).compat;
  if (typeof compat !== "object" || compat === null) return UNVERSIONED;
  const { level, minClient } = compat as { level?: unknown; minClient?: unknown };
  if (!isLevel(level) || !isLevel(minClient)) return UNVERSIONED;
  return { level, minClient };
}

/**
 * Judge a server's health answer from the app's side. "update-app" when the
 * server needs a newer app than this one, "update-server" when this app needs a
 * newer server. When both are true the app wins, because the app is what the
 * person in front of it can update.
 */
export function judgeCompat(
  answer: unknown,
  client: ClientCompat = { level: CLIENT_COMPAT_LEVEL, minServer: MIN_SERVER_COMPAT_LEVEL },
): CompatVerdict {
  const server = readServerCompat(answer);
  if (server.minClient > client.level) return "update-app";
  if (server.level < client.minServer) return "update-server";
  return "ok";
}