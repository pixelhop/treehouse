import {
  appendFileSync,
  closeSync,
  openSync,
  readSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";

// The daemon's log, kept to a bounded size. It runs for months; with no limit a
// folder stuck failing once grew it to a gigabyte in days.

/** Past this the log starts afresh, its newest part kept as `<file>.1`. */
const LOG_MAX_BYTES = 10 * 1024 * 1024;

/**
 * An appender for `file` that, once the file passes `maxBytes`, moves its newest
 * `maxBytes` (from a line start) to `<file>.1`, replacing the one there, and
 * empties `file`. Copying and truncating rather than renaming keeps any other
 * descriptor open on `file` pointing at the live log: launchd and `treehouse
 * start` hand the daemon's stdout and stderr to it. Keeping only the newest part
 * also means a log that grew huge before this existed is cut down the first time
 * the new daemon writes, rather than kept as `.1`. The size is counted as lines
 * are written, so a write costs no extra system call.
 */
export function rotatingLog(file: string, maxBytes = LOG_MAX_BYTES): (line: string) => void {
  let size: number | undefined;
  return (line) => {
    try {
      size ??= sizeOf(file);
      if (size > maxBytes) {
        size = 0; // whatever happens below, try again only after another maxBytes
        rotate(file, maxBytes);
      }
    } catch {
      // Couldn't keep the old part (a full disk, an unwritable `.1`): drop it
      // rather than stop logging or let the file grow without bound.
      try {
        truncateSync(file, 0);
      } catch {
        // nothing more to try; the append below still runs
      }
    }
    try {
      appendFileSync(file, line);
      size = (size ?? 0) + Buffer.byteLength(line);
    } catch {
      // logging is best-effort
    }
  };
}

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

function rotate(file: string, maxBytes: number): void {
  const size = sizeOf(file);
  const keep = Math.min(size, maxBytes);
  const buf = Buffer.alloc(keep);
  const fd = openSync(file, "r");
  try {
    readSync(fd, buf, 0, keep, size - keep);
  } finally {
    closeSync(fd);
  }
  // Cut mid-file: start at the next whole line.
  const start = keep < size ? buf.indexOf(10) + 1 : 0;
  writeFileSync(`${file}.1`, buf.subarray(start));
  truncateSync(file, 0);
}