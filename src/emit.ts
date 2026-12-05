import { decodeCodexRows, type CodexEvent, type ContextMessage, type ToolCall } from "./codex-events.js";
import type { LaminarConfig } from "./config.js";
import { debug, info } from "./logger.js";
import { parseTimestamp, readNewJsonl, truncateText } from "./rollout.js";
import { getSessionStateKey, loadSessionState, saveSessionState, withSessionLock, type SessionState } from "./state.js";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { ASSOC_PREFIX, SPAN_OUTPUT_ATTR, exportSpans, startSpan, TraceEmitter, type SpanHandle } from "./tracer.js";
import { buildTurns, type Step, type Turn } from "./turns.js";
import type { Json, Row } from "./types.js";
import { getLatestTimestamp, jsonDumps } from "./util.js";

// ----------------- Trace naming -----------------
/** Return a compact session label for trace names. */
export function shortSessionLabel(sessionId: string, maxLen = 12): string {
  const sid = sessionId.trim();
  if (!sid) {
    return "unknown";
  }
  const parts = sid.split("-");
  if (parts.length === 5 && parts[0]!.length === 8) {
    return parts[0]!;
  }
  return sid.length <= maxLen ? sid : sid.slice(0, maxLen).replace(/-+$/, "");
}

function traceDisplayName(sessionId: string, turnNum: number, agentPath?: string): string {
  // Subagents spawned together share a UUIDv7 prefix, so name them by agent path.
  return `Codex - Turn ${turnNum} (${agentPath ?? shortSessionLabel(sessionId)})`;
}

// ----------------- MCP tool name parsing -----------------
/**
 * Codex exposes MCP tools to the model as mcp__<server>__<tool>. Segments may
 * carry hash suffixes / truncation, so this is best-effort display metadata.
 */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith("mcp__")) {
    return null;
  }
  const rest = name.slice(5);
  const sep = rest.indexOf("__");
  if (sep <= 0) {
    return null;
  }
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) };
}

// ----------------- Generation payloads -----------------
function toolOutputString(output: Json): string {
  if (typeof output === "string") {
    return output;
  }
  return jsonDumps(output ?? null);
}

function contextInputMessages(messages: ContextMessage[]): Row[] {
  return messages.map((m) => ({ role: m.role, content: truncateText(m.text)[0] }));
}

function buildGenerationInputMessages(stepIndex: number, step: Step, turn: Turn, userText: string, previousStep: Step | null): Row[] {
  const stepContext = contextInputMessages(step.contextMessages);
  if (stepIndex === 0 || previousStep === null) {
    return [...contextInputMessages(turn.contextMessages), { role: "user", content: userText }, ...stepContext];
  }
  const withOutput = previousStep.toolCalls.filter((c) => c.output !== undefined);
  if (withOutput.length > 0) {
    // tool_call_id / name are the OpenAI-style wire field names (kept verbatim).
    const toolMessages = withOutput.map((call) => ({
      role: "tool",
      content: truncateText(toolOutputString(call.output))[0],
      tool_call_id: call.callId,
      name: call.name,
    }));
    return [...toolMessages, ...stepContext];
  }
  return [{ role: "user", content: userText }, ...stepContext];
}

function buildGenerationOutputMessage(step: Step): Row {
  // OTel GenAI semconv `{role, parts}` shape — the only output format Laminar's
  // frontend renders reasoning distinctly (an extra key on the OpenAI chat
  // shape would be silently stripped by its schema).
  const parts: Row[] = [];
  const [reasoningText] = truncateText(step.reasoningText);
  if (reasoningText) {
    parts.push({ type: "thinking", content: reasoningText });
  }
  const [assistantText] = truncateText(step.assistantText);
  parts.push({ type: "text", content: assistantText });
  for (const call of step.toolCalls) {
    parts.push({
      type: "tool_call",
      id: call.callId,
      name: call.name,
      arguments: typeof call.input === "object" && call.input !== null && !Array.isArray(call.input) ? call.input : {},
    });
  }
  return { role: "assistant", parts };
}

function buildGenerationAttributes(
  stepIndex: number,
  step: Step,
  turn: Turn,
  userText: string,
  previousStep: Step | null
): Record<string, Json> {
  const model = turn.model;
  const attrs: Record<string, Json> = {
    "gen_ai.system": "openai",
    "gen_ai.request.model": model ?? "codex",
    "gen_ai.response.model": model ?? "codex",
  };

  attrs["gen_ai.input.messages"] = jsonDumps(buildGenerationInputMessages(stepIndex, step, turn, userText, previousStep));
  attrs["gen_ai.output.messages"] = jsonDumps([buildGenerationOutputMessage(step)]);

  if (step.usage !== null) {
    let total = 0;
    for (const [key, value] of Object.entries(step.usage)) {
      attrs[`gen_ai.usage.${key}`] = value;
      // Codex's input_tokens already includes cached tokens, so total is
      // input + output (+ reasoning, which is part of output for OpenAI).
      if (key === "input_tokens" || key === "output_tokens") {
        total += value;
      }
    }
    if (total > 0) {
      attrs["llm.usage.total_tokens"] = total;
    }
  }

  return attrs;
}

// ----------------- Tool spans -----------------
function buildToolAttributes(call: ToolCall): Record<string, Json> {
  // Plain span attributes, NOT lmnr.association.properties.metadata.* —
  // association metadata propagates to the whole trace.
  const attrs: Record<string, Json> = {
    "codex.tool.name": call.name,
    "codex.tool.call_id": call.callId,
  };
  const mcp = parseMcpToolName(call.name);
  if (mcp !== null) {
    attrs["codex.tool.mcp_server"] = mcp.server;
    attrs["codex.tool.mcp_tool"] = mcp.tool;
  }
  return attrs;
}

function getToolInputForObservation(call: ToolCall): Json {
  const raw = call.input;
  if (typeof raw === "string") {
    return truncateText(raw)[0];
  }
  if (typeof raw === "object" || typeof raw === "number" || typeof raw === "boolean") {
    return raw ?? {};
  }
  return {};
}

function emitToolSpan(emitter: TraceEmitter, parentSpan: SpanHandle, call: ToolCall, fallbackStart: Date | null): Date | null {
  const startTs = parseTimestamp(call.timestamp) ?? fallbackStart;
  const endTs = parseTimestamp(call.outputTimestamp) ?? startTs;

  const toolSpan = startSpan(emitter, {
    name: call.name,
    parent: parentSpan,
    startTime: startTs,
    spanType: "TOOL",
    inputValue: getToolInputForObservation(call),
    attributes: buildToolAttributes(call),
  });
  if (call.output !== undefined && call.output !== null) {
    toolSpan.setAttributes({ [SPAN_OUTPUT_ATTR]: truncateText(toolOutputString(call.output))[0] });
  }
  toolSpan.end(endTs);
  return endTs;
}

// ----------------- Turn spans -----------------
function buildTraceRootAttributes(
  config: LaminarConfig,
  sessionId: string,
  turnNum: number,
  sessionState: SessionState,
  transcriptPath: string,
  turn: Turn
): Record<string, Json> {
  const attrs: Record<string, Json> = {};
  // Custom metadata first so the plugin's own keys below win on collision.
  for (const [key, value] of Object.entries(config.metadata)) {
    attrs[`${ASSOC_PREFIX}.metadata.${key}`] = value;
  }
  Object.assign(attrs, {
    // Subagents join their root agent's session so a multi-agent run reads as one.
    [`${ASSOC_PREFIX}.session_id`]:
      sessionState.meta.parentThreadId && sessionState.meta.sessionId ? sessionState.meta.sessionId : sessionId,
    [`${ASSOC_PREFIX}.metadata.source`]: "codex",
    [`${ASSOC_PREFIX}.metadata.os`]: process.platform,
    [`${ASSOC_PREFIX}.metadata.turn_number`]: String(turnNum),
    [`${ASSOC_PREFIX}.metadata.transcript`]: transcriptPath.split(/[/\\]/).pop() ?? "",
  });
  if (config.userId) {
    attrs[`${ASSOC_PREFIX}.user_id`] = config.userId;
  }
  if (turn.aborted) {
    attrs[`${ASSOC_PREFIX}.metadata.aborted`] = "true";
  }
  const meta = sessionState.meta;
  if (meta.cwd) {
    attrs[`${ASSOC_PREFIX}.metadata.cwd`] = meta.cwd;
  }
  if (meta.branch) {
    attrs[`${ASSOC_PREFIX}.metadata.git_branch`] = meta.branch;
  }
  if (meta.cliVersion) {
    attrs[`${ASSOC_PREFIX}.metadata.codex_cli_version`] = meta.cliVersion;
  }
  if (meta.parentThreadId) {
    attrs[`${ASSOC_PREFIX}.metadata.thread_id`] = sessionId;
    attrs[`${ASSOC_PREFIX}.metadata.parent_thread_id`] = meta.parentThreadId;
  }
  if (meta.agentPath) {
    attrs[`${ASSOC_PREFIX}.metadata.agent_path`] = meta.agentPath;
  }
  return attrs;
}

export function emitTurn(
  emitter: TraceEmitter,
  config: LaminarConfig,
  sessionId: string,
  turnNum: number,
  turn: Turn,
  transcriptPath: string,
  sessionState: SessionState
): void {
  const [userText] = truncateText(turn.userText);
  const [finalAssistantText] = truncateText(turn.lastAssistantText);

  const userTs = parseTimestamp(turn.userTimestamp);
  const turnEndTs = parseTimestamp(turn.endTimestamp);

  const rootSpan = startSpan(emitter, {
    name: traceDisplayName(sessionId, turnNum, sessionState.meta.agentPath),
    parent: null,
    startTime: userTs,
    spanType: "DEFAULT",
    inputValue: { role: "user", content: userText },
    attributes: buildTraceRootAttributes(config, sessionId, turnNum, sessionState, transcriptPath, turn),
  });

  let latestEnd: Date | null = userTs;
  let previousStep: Step | null = null;
  let previousStepEnd: Date | null = userTs;

  turn.steps.forEach((step, stepIndex) => {
    const stepModelTs = parseTimestamp(step.lastModelTimestamp) ?? parseTimestamp(step.timestamp);
    const genStart = previousStepEnd ?? parseTimestamp(step.timestamp);
    const genSpan = startSpan(emitter, {
      name: `LLM Call ${stepIndex + 1}`,
      parent: rootSpan,
      startTime: genStart,
      spanType: "LLM",
      attributes: buildGenerationAttributes(stepIndex, step, turn, userText, previousStep),
    });
    const genEnd = stepModelTs ?? genStart;
    genSpan.end(genEnd);
    latestEnd = getLatestTimestamp(latestEnd, genEnd);

    let latestToolEnd: Date | null = null;
    for (const call of step.toolCalls) {
      const toolEnd = emitToolSpan(emitter, rootSpan, call, genEnd);
      latestToolEnd = getLatestTimestamp(latestToolEnd, toolEnd);
    }
    latestEnd = getLatestTimestamp(latestEnd, latestToolEnd);

    previousStep = step;
    previousStepEnd = latestToolEnd ?? genEnd;
  });

  rootSpan.setAttributes({ [SPAN_OUTPUT_ATTR]: jsonDumps({ role: "assistant", content: finalAssistantText }) });
  rootSpan.end(getLatestTimestamp(turnEndTs, latestEnd, userTs));
}

// ----------------- New turn emission orchestration -----------------
/** Events that rebuild a turn on replay, including the model it ran with. */
function replayEvents(turn: Turn): CodexEvent[] {
  return turn.model ? [{ kind: "turn_context", model: turn.model, timestamp: turn.userTimestamp }, ...turn.events] : turn.events;
}

/** Capture session metadata from the FIRST session_meta event (fork-copied history may carry more). */
function captureSessionMeta(events: CodexEvent[], sessionState: SessionState): void {
  if (sessionState.meta.threadId) {
    return;
  }
  const event = events.find((e) => e.kind === "session_meta");
  if (event !== undefined) {
    sessionState.meta = event.meta;
  }
}

export function getNewTurnsFromRollout(
  transcriptPath: string,
  sessionState: SessionState,
  flushIncompleteTurns = false
): [Turn[], SessionState] {
  let rows: Row[];
  [rows, sessionState] = readNewJsonl(transcriptPath, sessionState);
  // A forked subagent's rollout starts with its own session_meta, then a copy of
  // the parent's history; its own events begin at subagent_history_start_ordinal.
  // Skip the copy so the parent's turns are not exported again.
  const first = rows[0];
  const ordinal = first?.type === "session_meta" ? first.payload?.subagent_history_start_ordinal : undefined;
  if (typeof ordinal === "number" && ordinal > 1) {
    if (rows.length < ordinal) {
      // The copy is not fully written yet; re-read from the start next time.
      sessionState.offset = 0;
      sessionState.buffer = "";
      sessionState.lineCount = 0;
      return [[], sessionState];
    }
    rows = [first, ...rows.slice(ordinal)];
  }
  let events = decodeCodexRows(rows);
  // Replay an incomplete trailing turn held from a prior run (chronologically
  // oldest), then let it flow through the normal pipeline.
  if (sessionState.pendingTurnEvents.length > 0) {
    events = [...sessionState.pendingTurnEvents, ...events];
    sessionState.pendingTurnEvents = [];
  }
  captureSessionMeta(events, sessionState);

  const { turns, lastModel, pendingContext } = buildTurns(events, sessionState.lastModel, !flushIncompleteTurns);
  sessionState.lastModel = lastModel;

  // Hold back trailing turns that have not seen task_complete / turn_aborted
  // yet — the Stop hook can fire while output rows are still being appended.
  // A held turn's decoded events are replayed on the next run, followed by
  // context not yet attached to a model request.
  let firstIncomplete = turns.length;
  if (!flushIncompleteTurns) {
    while (firstIncomplete > 0 && !turns[firstIncomplete - 1]!.completed) {
      firstIncomplete -= 1;
    }
  }
  sessionState.pendingTurnEvents = [...turns.slice(firstIncomplete).flatMap((t) => t.events), ...pendingContext];
  return [turns.slice(0, firstIncomplete), sessionState];
}

export interface EmitNewTurnsOptions {
  flushIncompleteTurns?: boolean;
  exportFn?: (config: LaminarConfig, spans: ReadableSpan[], deadline: number) => Promise<boolean>;
  completionRetryDelaysMs?: number[];
  /** Epoch ms after which no new turn starts exporting (default: now + RUN_BUDGET_MS). */
  deadline?: number;
}

const DEFAULT_COMPLETION_RETRY_DELAYS_MS = [100, 250, 500, 1000, 2000];
// Codex waits for the hook, so one run is bounded; turns left over are kept
// for the next run. The turn in flight at the deadline still finishes.
export const RUN_BUDGET_MS = 30_000;
// Turns kept for replay beyond this many serialized bytes are dropped (logged),
// so a long outage cannot grow one session's state file without bound.
const PENDING_TURNS_LIMIT_BYTES = 64 * 1024 * 1024;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A held turn always starts with its user message; held context alone is not a turn. */
function hasPendingTurn(events: CodexEvent[]): boolean {
  return events.some((event) => event.kind === "user_message");
}

function hasRenderablePendingTurn(events: CodexEvent[]): boolean {
  return events.some(
    (event) =>
      event.kind === "assistant_message" ||
      event.kind === "reasoning" ||
      event.kind === "tool_call" ||
      event.kind === "tool_output" ||
      event.kind === "token_usage"
  );
}

/**
 * Stop can fire before Codex appends task_complete; one-shot `codex exec` may
 * not fire another hook. While the only new turn is still incomplete, briefly
 * poll the rollout on a throwaway copy of the state (no lock held, nothing saved).
 */
async function waitForTurnCompletion(transcriptPath: string, key: string, delaysMs: number[]): Promise<void> {
  let [turns, state] = getNewTurnsFromRollout(transcriptPath, loadSessionState(key, transcriptPath));
  for (const delayMs of delaysMs) {
    if (turns.length > 0 || !hasPendingTurn(state.pendingTurnEvents)) {
      return;
    }
    await sleep(delayMs);
    [turns, state] = getNewTurnsFromRollout(transcriptPath, state);
  }
}

/**
 * Replay events of turns kept for the next run, up to PENDING_TURNS_LIMIT_BYTES.
 * Over the limit the OLDEST turns are dropped, so the most recent work (the
 * turn this Stop just finished) survives.
 */
function keptTurnEvents(turns: Turn[], sessionState: SessionState): CodexEvent[] {
  const kept: CodexEvent[][] = [];
  let bytes = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const events = replayEvents(turns[i]!);
    bytes += Buffer.byteLength(JSON.stringify(events), "utf-8");
    if (bytes > PENDING_TURNS_LIMIT_BYTES) {
      info(`Pending turns exceed ${PENDING_TURNS_LIMIT_BYTES} bytes; dropping the oldest ${i + 1} of ${turns.length} kept turn(s)`);
      sessionState.turnCount += i + 1;
      break;
    }
    kept.unshift(events);
  }
  return kept.flat();
}

export async function emitNewTurnsFromRollout(
  emitter: TraceEmitter,
  config: LaminarConfig,
  sessionId: string,
  transcriptPath: string,
  opts: EmitNewTurnsOptions = {}
): Promise<number> {
  const flushIncompleteTurns = opts.flushIncompleteTurns ?? false;
  const exportFn = opts.exportFn ?? exportSpans;
  const deadline = opts.deadline ?? Date.now() + RUN_BUDGET_MS;
  const key = getSessionStateKey(sessionId, transcriptPath);

  const exported = await exportLocked(true);
  if (exported !== null) {
    return exported;
  }
  // Only an incomplete turn so far: poll for its completion without holding
  // the lock, then process whatever is there.
  await waitForTurnCompletion(transcriptPath, key, opts.completionRetryDelaysMs ?? DEFAULT_COMPLETION_RETRY_DELAYS_MS);
  return (await exportLocked(false))!;

  /** Null (nothing saved) when `mayWait` and the only new turn is still incomplete. */
  function exportLocked(mayWait: boolean): Promise<number | null> {
    return withSessionLock(key, async () => {
      let sessionState = loadSessionState(key, transcriptPath);
      let turns: Turn[];
      [turns, sessionState] = getNewTurnsFromRollout(transcriptPath, sessionState, flushIncompleteTurns);
      if (mayWait && !flushIncompleteTurns && turns.length === 0 && hasPendingTurn(sessionState.pendingTurnEvents)) {
        return null;
      }
      // In one-shot `codex exec`, the only Stop hook can still beat the final
      // task_complete append by several seconds. If the held turn already has
      // renderable model output, emit it rather than stranding it forever; a
      // later lone task_complete row cannot form a duplicate turn without the
      // already-checkpointed user/model events.
      if (!flushIncompleteTurns && turns.length === 0 && hasRenderablePendingTurn(sessionState.pendingTurnEvents)) {
        [turns, sessionState] = getNewTurnsFromRollout(transcriptPath, sessionState, true);
      }
      // Skip turns with no model output at all (e.g. aborted before any response).
      turns = turns.filter((t) => t.steps.length > 0 || t.lastAssistantText);

      // Progress is per turn: a turn counts once all of its spans are exported.
      // A failed turn, and turns left when the run's budget is spent, are kept
      // as pending events and replayed next run; exported turns are never re-sent.
      let exported = 0;
      for (const [i, turn] of turns.entries()) {
        const turnNum = sessionState.turnCount + 1;
        if (Date.now() >= deadline) {
          info(`Hook run budget spent; ${turns.length - i} turn(s) kept for the next hook run`);
          sessionState.pendingTurnEvents = [...keptTurnEvents(turns.slice(i), sessionState), ...sessionState.pendingTurnEvents];
          break;
        }
        try {
          emitTurn(emitter, config, sessionId, turnNum, turn, transcriptPath, sessionState);
        } catch (e) {
          // Malformed rows fail identically on retry: log (INFO, visible without
          // CODEX_LMNR_DEBUG) and skip the turn without counting it.
          emitter.takeSpans();
          info(`emitTurn failed: ${e}`);
          continue;
        }
        if (!(await exportFn(config, emitter.takeSpans(), deadline))) {
          info(`OTLP export failed for turn ${turnNum}; ${turns.length - i} turn(s) kept for the next hook run`);
          sessionState.pendingTurnEvents = [...keptTurnEvents(turns.slice(i), sessionState), ...sessionState.pendingTurnEvents];
          break;
        }
        sessionState.turnCount += 1;
        exported += 1;
      }
      saveSessionState(key, sessionState);
      return exported;
    });
  }
}
