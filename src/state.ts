import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import lockfile from "proper-lockfile";
import { sessionsDir, stateDir } from "./config.js";
import type { CodexEvent, SessionMetaInfo } from "./codex-events.js";
import { info } from "./logger.js";

/** Per-session state persisted between hook runs. */
export class SessionState {
  offset: number; // Last byte read from the rollout file.
  buffer: string; // Partial JSONL line kept between hook runs.
  lineCount: number; // Newline-terminated lines before offset (for data-ref line numbers).
  turnCount: number; // Turns already emitted for this session.
  // Decoded events replayed on the next run: an incomplete trailing turn, turns
  // whose export failed or did not fit the run's time budget, and context not
  // yet attached to a model request.
  pendingTurnEvents: CodexEvent[];
  // Model from the latest turn_context line; applied to turns whose own
  // turn_context landed in an earlier batch.
  lastModel: string | null;
  meta: SessionMetaInfo;

  constructor(init: Partial<SessionState> = {}) {
    this.offset = init.offset ?? 0;
    this.buffer = init.buffer ?? "";
    this.lineCount = init.lineCount ?? 0;
    this.turnCount = init.turnCount ?? 0;
    this.pendingTurnEvents = init.pendingTurnEvents ?? [];
    this.lastModel = init.lastModel ?? null;
    this.meta = init.meta ?? {};
  }
}

export function getSessionStateKey(sessionId: string, transcriptPath: string): string {
  // Stable key even if session_id collides.
  const raw = `${sessionId}::${transcriptPath}`;
  return crypto.createHash("sha256").update(raw, "utf-8").digest("hex");
}

function sessionFile(key: string): string {
  return path.join(sessionsDir(), `${key}.json`);
}

/** Newline bytes in the first `end` bytes of a file. */
function countLines(file: string, end: number): number {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(16 * 1024 * 1024);
    let lines = 0;
    for (let pos = 0; pos < end; ) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, end - pos), pos);
      if (n === 0) {
        break;
      }
      for (let i = buf.indexOf(0x0a); i !== -1 && i < n; i = buf.indexOf(0x0a, i + 1)) {
        lines += 1;
      }
      pos += n;
    }
    return lines;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * One-time state migration: before per-session files, all sessions shared
 * `<state dir>/lmnr_state.json` under the same key. A session that was running
 * at upgrade continues from its old offset instead of re-exporting everything.
 * (Subagents were never read before, so they correctly start from zero.)
 */
function legacySessionEntry(key: string, transcriptPath: string): Record<string, any> | null {
  let entry: unknown;
  try {
    entry = JSON.parse(fs.readFileSync(path.join(stateDir(), "lmnr_state.json"), "utf-8"))[key];
  } catch {
    return null;
  }
  if (typeof entry !== "object" || entry === null) {
    return null;
  }
  const s = entry as Record<string, any>;
  info(`Migrating session state ${key} from lmnr_state.json (offset ${s.offset})`);
  return { ...s, lineCount: countLines(transcriptPath, Number(s.offset ?? 0)) };
}

/**
 * Each session (each subagent included) has its own state file and lock, so
 * concurrent hooks of different threads never wait on each other.
 */
export function loadSessionState(key: string, transcriptPath: string): SessionState {
  let s: Record<string, any> | null;
  try {
    s = JSON.parse(fs.readFileSync(sessionFile(key), "utf-8"));
  } catch {
    s = legacySessionEntry(key, transcriptPath);
  }
  if (s === null) {
    return new SessionState();
  }
  return new SessionState({
    offset: Number(s.offset ?? 0),
    buffer: String(s.buffer ?? ""),
    lineCount: Number(s.lineCount ?? 0),
    turnCount: Number(s.turnCount ?? 0),
    pendingTurnEvents: Array.isArray(s.pendingTurnEvents) ? s.pendingTurnEvents : [],
    lastModel: typeof s.lastModel === "string" ? s.lastModel : null,
    meta: typeof s.meta === "object" && s.meta !== null ? s.meta : {},
  });
}

const STATE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Drop session files untouched for 30 days to keep the directory bounded. */
function pruneSessionFiles(): void {
  const cutoff = Date.now() - STATE_TTL_MS;
  for (const name of fs.readdirSync(sessionsDir())) {
    const file = path.join(sessionsDir(), name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) {
        fs.rmSync(file, { recursive: true, force: true });
      }
    } catch {
      // Raced with another hook removing it.
    }
  }
}

export function saveSessionState(key: string, sessionState: SessionState): void {
  try {
    fs.mkdirSync(sessionsDir(), { recursive: true });
    pruneSessionFiles();
    const file = sessionFile(key);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(sessionState), "utf-8");
    fs.renameSync(tmp, file);
  } catch (e) {
    // Fail-open: never throw. Exports can't be rolled back, so a failed state
    // write after a successful export means those turns will be re-emitted as
    // duplicate traces on the next hook run (at-least-once).
    info(
      `saveSessionState failed: ${e}; state not persisted — ` +
        "already-exported turns may be re-emitted as duplicates on the next hook run"
    );
  }
}

// Waiting for a concurrent run of the SAME session; it holds the lock only
// while reading and exporting, never while polling for task_complete.
const LOCK_WAIT_MS = 20_000;

/**
 * Advisory per-session lock so concurrent hook runs of one session don't
 * corrupt its state. Throws on lock timeout (logged at INFO; caller fails open).
 */
export async function withSessionLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  fs.mkdirSync(sessionsDir(), { recursive: true });
  const lock = path.join(sessionsDir(), `${key}.lock`);
  // proper-lockfile stats the target, so it must exist.
  fs.closeSync(fs.openSync(lock, "a"));
  let release: () => Promise<void>;
  try {
    release = await lockfile.lock(lock, {
      realpath: false,
      stale: 30_000,
      retries: { retries: LOCK_WAIT_MS / 100, minTimeout: 100, maxTimeout: 100 },
    });
  } catch (e) {
    info(`Could not lock session state ${key} within ${LOCK_WAIT_MS} ms: ${e}`);
    throw e;
  }
  try {
    return await fn();
  } finally {
    try {
      await release();
    } catch {
      // Ignore release failures.
    }
  }
}
