import { defineEventHandler } from "h3";
import { MIN_CLIENT_COMPAT_LEVEL, SERVER_COMPAT_LEVEL } from "shared/compat";

// Liveness, and the server's half of the desktop app's version handshake: which
// level this server is at, and the oldest app level it still works with. The
// rules for raising them are in shared/compat.ts.
export default defineEventHandler(() => {
  return {
    status: "ok",
    timestamp: new Date().toISOString(),
    compat: { level: SERVER_COMPAT_LEVEL, minClient: MIN_CLIENT_COMPAT_LEVEL },
  };
});