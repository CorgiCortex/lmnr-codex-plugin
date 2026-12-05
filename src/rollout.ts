import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { codexHome, MAX_CHARS } from "./config.js";
import { parseRolloutLine } from "./data-refs.js";
import { debug } from "./logger.js";
import type { SessionState } from "./state.js";
import type { Json, Row } from "./types.js";

// ----------------- Rollout line helpers -----------------
/** Parse the envelope timestamp (RFC3339 UTC). */
export function parseTimestamp(value: Json): Date | null {
  if (typeof value === "object" && value !== null) {
    value = value.timestamp;
  }
  if (typeof value !== "string" || !value) {
    return null;
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export interface TruncMeta {
  truncated: boolean;
  orig_len: number;
  kept_len?: number;
  sha256?: string;
}

export function truncateText(s: string | null | undefined, maxChars: number = MAX_CHARS): [string, TruncMeta] {
  if (s === null || s === undefined) {
    return ["", { truncated: false, orig_len: 0 }];
  }
  const origLen = s.length;
  if (origLen <= maxChars) {
    return [s, { truncated: false, orig_len: origLen }];
  }
  const head = s.slice(0, maxChars);
  return [
    head,
    {
      truncated: true,
      orig_len: origLen,
      kept_len: head.length,
      sha256: crypto.createHash("sha256").update(s, "utf-8").digest("hex"),
    },
  ];
}

// ----------------- Legacy notify: thread-id -> rollout path -----------------
/**
 * Find the rollout file for a thread id by scanning
 * <codex home>/sessions/YYYY/MM/DD/rollout-*-<threadId>.jsonl (newest first).
 * Used only for the legacy `notify` payload, which carries no transcript path.
 */
export function findRolloutPathForThread(threadId: string): string | null {
  const sessionsDir = path.join(codexHome(), "sessions");
  const suffix = `-${threadId}.jsonl`;
  let newest: { path: string; mtime: number } | null = null;
  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // sessions/YYYY/MM/DD is 3 levels deep; don't recurse unboundedly.
        if (depth < 3) {
          walk(full, depth + 1);
        }
      } else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(suffix)) {
        try {
          const mtime = fs.statSync(full).mtimeMs;
          if (newest === null || mtime > newest.mtime) {
            newest = { path: full, mtime };
          }
        } catch {
          // Skip unreadable files.
        }
      }
    }
  };
  walk(sessionsDir, 0);
  return newest === null ? null : (newest as { path: string }).path;
}

// ----------------- Incremental rollout reading -----------------
/**
 * If the buffered partial line is actually a complete JSON row (rollout ended
 * without a trailing newline), parse and return it. A genuinely partial line
 * always fails JSON.parse and stays buffered.
 */
function flushBufferedRow(transcriptPath: string, sessionState: SessionState): Row[] {
  const line = sessionState.buffer.trim();
  if (!line) {
    sessionState.buffer = "";
    return [];
  }
  try {
    // Its newline, when it lands, arrives as an empty first line of the next
    // read; lineCount is advanced then.
    const row = parseRolloutLine(line, path.basename(transcriptPath), sessionState.lineCount + 1);
    sessionState.buffer = "";
    debug("flushed complete unterminated final rollout line");
    return [row];
  } catch {
    return [];
  }
}

/**
 * Reads only new bytes since sessionState.offset. Keeps sessionState.buffer for
 * the partial last line. Returns parsed JSON rows and the mutated state.
 * A buffered final line that parses as complete JSON is always returned rather
 * than held: Codex may not newline-terminate the last row (often task_complete)
 * before the hook fires, and once the offset reaches EOF a later run reads zero
 * new bytes and would never revisit the buffer.
 */
export function readNewJsonl(transcriptPath: string, sessionState: SessionState): [Row[], SessionState] {
  const [msgs, state] = readNewJsonlIncremental(transcriptPath, sessionState);
  msgs.push(...flushBufferedRow(transcriptPath, state));
  return [msgs, state];
}

const READ_CHUNK_BYTES = 16 * 1024 * 1024;

function readNewJsonlIncremental(transcriptPath: string, sessionState: SessionState): [Row[], SessionState] {
  if (!fs.existsSync(transcriptPath)) {
    return [[], sessionState];
  }

  try {
    const fileSize = fs.statSync(transcriptPath).size;
    if (fileSize < sessionState.offset) {
      // Rollout was rotated or truncated — restart from the beginning. Drop
      // state derived from bytes we are about to re-read (held pending rows
      // would be prepended to the same rows again and mis-assemble turns).
      // turnCount is kept: duplicates with advancing numbers match the
      // at-least-once model.
      debug(`rollout shrank (${fileSize} < ${sessionState.offset}); restarting`);
      sessionState.offset = 0;
      sessionState.buffer = "";
      sessionState.lineCount = 0;
      sessionState.pendingTurnEvents = [];
      sessionState.lastModel = null;
    }
    const fd = fs.openSync(transcriptPath, "r");
    try {
      // Read in bounded chunks and parse line by line (base64 data URLs are
      // replaced as each line is parsed), so a large window never sits in
      // memory whole. State is committed only after the whole read succeeds.
      const fileName = path.basename(transcriptPath);
      const msgs: Row[] = [];
      let lineCount = sessionState.lineCount;
      let carry = Buffer.from(sessionState.buffer, "utf-8");
      let pos = sessionState.offset;
      while (pos < fileSize) {
        const buf = Buffer.alloc(Math.min(READ_CHUNK_BYTES, fileSize - pos));
        const n = fs.readSync(fd, buf, 0, buf.length, pos);
        if (n === 0) {
          break;
        }
        pos += n;
        const chunk = buf.subarray(0, n);
        const data = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
        let start = 0;
        for (let nl = data.indexOf(0x0a, start); nl !== -1; nl = data.indexOf(0x0a, start)) {
          const line = data.toString("utf-8", start, nl).trim();
          start = nl + 1;
          lineCount += 1;
          if (!line) {
            continue;
          }
          try {
            msgs.push(parseRolloutLine(line, fileName, lineCount));
          } catch {
            // Skip malformed lines.
          }
        }
        // The rest may be an incomplete line.
        carry = Buffer.from(data.subarray(start));
      }
      sessionState.buffer = carry.toString("utf-8");
      sessionState.lineCount = lineCount;
      sessionState.offset = pos;
      return [msgs, sessionState];
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    debug(`readNewJsonl failed: ${e}`);
    return [[], sessionState];
  }
}
