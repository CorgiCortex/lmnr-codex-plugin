import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import {
  assistantMessageLine,
  developerMessageLine,
  functionCallLine,
  functionCallOutputLine,
  sessionMetaLine,
  spansByName,
  taskCompleteLine,
  turnContextLine,
  userMessageLine,
} from "./helpers.js";

// The flag is read at module load, so set it before importing the plugin.
process.env.CODEX_LMNR_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lmnr-codex-capture-"));
process.env.CODEX_LMNR_CAPTURE_INSTRUCTIONS = "1";
const { decodeCodexRows } = await import("../src/codex-events.js");
const { emitTurn, getNewTurnsFromRollout } = await import("../src/emit.js");
const { SessionState } = await import("../src/state.js");
const { TraceEmitter } = await import("../src/tracer.js");
const { buildTurns } = await import("../src/turns.js");

const SESSION_ID = "5973b6c0-94b8-487b-a530-2aeb6098ae0e";
const AGENTS_MD = "# AGENTS.md instructions for /home/dev/project\n\n<INSTRUCTIONS>\nbe terse\n</INSTRUCTIONS>";
const ENV_CONTEXT = "<environment_context>\n  <cwd>/home/dev/project</cwd>\n</environment_context>";

function llmInputs(rows: any[]): Record<string, any[]> {
  const turns = buildTurns(decodeCodexRows(rows)).turns.filter((t) => t.steps.length > 0);
  assert.equal(turns.length, 1);
  const emitter = new TraceEmitter({ apiKey: "k", baseUrl: "http://localhost:1", userId: null, metadata: {} });
  emitTurn(emitter, emitter.config, SESSION_ID, 1, turns[0]!, "/tmp/rollout-x.jsonl", new SessionState());
  const spans = spansByName(emitter.spans);
  const out: Record<string, any[]> = {};
  for (const name of ["LLM Call 1", "LLM Call 2"]) {
    if (spans[name]) {
      out[name] = JSON.parse(spans[name]!.attributes["gen_ai.input.messages"] as string);
    }
  }
  return out;
}

describe("CODEX_LMNR_CAPTURE_INSTRUCTIONS", () => {
  it("records base instructions, developer messages and injected context in order", () => {
    const inputs = llmInputs([
      sessionMetaLine({ base_instructions: { text: "You are Codex." } }),
      developerMessageLine("<permissions instructions>sandboxed</permissions instructions>"),
      userMessageLine(AGENTS_MD),
      userMessageLine(ENV_CONTEXT),
      turnContextLine(),
      userMessageLine("list files"),
      functionCallLine("shell", { command: ["ls"] }, "call_1"),
      functionCallOutputLine("call_1", "a.txt"),
      developerMessageLine("<command_sessions>none</command_sessions>"),
      assistantMessageLine("one file"),
      taskCompleteLine(),
    ]);
    assert.deepEqual(inputs["LLM Call 1"], [
      { role: "developer", content: "You are Codex." },
      { role: "developer", content: "<permissions instructions>sandboxed</permissions instructions>" },
      { role: "user", content: AGENTS_MD },
      { role: "user", content: ENV_CONTEXT },
      { role: "user", content: "list files" },
    ]);
    assert.deepEqual(inputs["LLM Call 2"], [
      { role: "tool", content: "a.txt", tool_call_id: "call_1", name: "shell" },
      { role: "developer", content: "<command_sessions>none</command_sessions>" },
    ]);
  });

  it("uses the recorded base instructions message instead of session_meta's copy", () => {
    const inputs = llmInputs([
      sessionMetaLine({ base_instructions: { text: "stale base" } }),
      developerMessageLine("You are Codex.", ["model.base_instructions"]),
      userMessageLine("hi"),
      assistantMessageLine("hello"),
      taskCompleteLine(),
    ]);
    assert.deepEqual(inputs["LLM Call 1"], [
      { role: "developer", content: "You are Codex." },
      { role: "user", content: "hi" },
    ]);
  });

  it("records base instructions once when a goal message precedes the recorded copy", () => {
    // Goal mode: a user-role goal message opens a turn without model output
    // before Codex records its base-instructions message.
    const inputs = llmInputs([
      sessionMetaLine({ base_instructions: { text: "session_meta base" } }),
      userMessageLine('<codex_internal_context source="user_goal">ship it</codex_internal_context>'),
      developerMessageLine("You are Codex.", ["model.base_instructions"]),
      userMessageLine(AGENTS_MD),
      userMessageLine('<codex_internal_context source="goal">Continue</codex_internal_context>'),
      assistantMessageLine("working"),
      taskCompleteLine(),
    ]);
    assert.deepEqual(inputs["LLM Call 1"], [
      { role: "developer", content: "You are Codex." },
      { role: "user", content: AGENTS_MD },
      { role: "user", content: '<codex_internal_context source="goal">Continue</codex_internal_context>' },
    ]);
  });

  it("keeps context of a held turn when it is replayed on the next run", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lmnr-codex-capture-held-"));
    const file = path.join(dir, `rollout-2026-07-09T10-00-00-${SESSION_ID}.jsonl`);
    const append = (rows: any[]) => fs.appendFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    append([sessionMetaLine({ base_instructions: { text: "You are Codex." } }), userMessageLine(AGENTS_MD), userMessageLine("hi")]);
    let [turns, state] = getNewTurnsFromRollout(file, new SessionState());
    assert.equal(turns.length, 0);

    append([assistantMessageLine("hello"), taskCompleteLine()]);
    [turns, state] = getNewTurnsFromRollout(file, state);
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0]!.contextMessages.map((m) => m.text), ["You are Codex.", AGENTS_MD]);
    assert.equal(state.pendingTurnEvents.length, 0);
  });
});
