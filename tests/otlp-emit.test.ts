import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

// Keep the plugin's log/state out of the real ~/.codex during tests.
const BASELINE_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lmnr-codex-testlog-"));
process.env.CODEX_LMNR_STATE_DIR = BASELINE_STATE_DIR;

import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";

import { decodeCodexRows } from "../src/codex-events.js";
import type { LaminarConfig } from "../src/config.js";
import { emitNewTurnsFromRollout, emitTurn, parseMcpToolName } from "../src/emit.js";
import { getSessionStateKey, loadSessionState, SessionState } from "../src/state.js";
import { capSpanAttributes, exportSpans, SPAN_BYTE_LIMIT, TraceEmitter } from "../src/tracer.js";
import { buildTurns } from "../src/turns.js";
import {
  assistantMessageLine,
  functionCallLine,
  functionCallOutputLine,
  reasoningLine,
  sessionMetaLine,
  spansByName,
  taskCompleteLine,
  tokenCountLine,
  turnContextLine,
  userMessageLine,
} from "./helpers.js";

function makeEmitter(userId: string | null = null): TraceEmitter {
  const config: LaminarConfig = { apiKey: "k", baseUrl: "http://localhost:1", userId, metadata: {} };
  return new TraceEmitter(config);
}

function attrs(span: ReadableSpan): Record<string, any> {
  return span.attributes;
}

const SESSION_ID = "5973b6c0-94b8-487b-a530-2aeb6098ae0e";

function emitSimpleTurn(emitter: TraceEmitter, rows: any[], state = new SessionState()): void {
  const { turns } = buildTurns(decodeCodexRows(rows));
  assert.equal(turns.length, 1);
  emitTurn(emitter, emitter.config, SESSION_ID, 1, turns[0]!, "/tmp/rollout-x.jsonl", state);
}

describe("emitTurn span structure", () => {
  it("puts a subagent turn in its root agent's session", () => {
    const emitter = makeEmitter();
    const state = new SessionState({
      meta: { threadId: SESSION_ID, sessionId: "root-session", parentThreadId: "parent-thread", agentPath: "/root/worker" },
    });
    emitSimpleTurn(emitter, [turnContextLine(), userMessageLine("task"), assistantMessageLine("ok"), taskCompleteLine()], state);
    const root = spansByName(emitter.spans)[`Codex - Turn 1 (/root/worker)`]!;
    assert.equal(attrs(root)["lmnr.association.properties.session_id"], "root-session");
    assert.equal(attrs(root)["lmnr.association.properties.metadata.thread_id"], SESSION_ID);
    assert.equal(attrs(root)["lmnr.association.properties.metadata.parent_thread_id"], "parent-thread");
    assert.equal(attrs(root)["lmnr.association.properties.metadata.agent_path"], "/root/worker");
  });

  it("writes CODEX_LMNR_METADATA into main and subagent trace metadata", () => {
    const config: LaminarConfig = { apiKey: "k", baseUrl: "http://localhost:1", userId: null, metadata: { project: "qortex" } };
    const emitter = new TraceEmitter(config);
    const subagent = new SessionState({ meta: { threadId: SESSION_ID, sessionId: "root-session", parentThreadId: "parent-thread", agentPath: "/root/worker" } });
    for (const [turnNum, state] of [[1, new SessionState()], [2, subagent]] as const) {
      const { turns } = buildTurns(decodeCodexRows([userMessageLine("task"), assistantMessageLine("ok"), taskCompleteLine()]));
      emitTurn(emitter, config, SESSION_ID, turnNum, turns[0]!, "/tmp/rollout-x.jsonl", state);
    }
    const spans = spansByName(emitter.spans);
    for (const name of ["Codex - Turn 1 (5973b6c0)", "Codex - Turn 2 (/root/worker)"]) {
      assert.equal(attrs(spans[name]!)["lmnr.association.properties.metadata.project"], "qortex");
      assert.equal(attrs(spans[name]!)["lmnr.association.properties.metadata.source"], "codex");
    }
  });

  it("root + LLM + tool spans with Laminar attributes", () => {
    const emitter = makeEmitter("user-1");
    const state = new SessionState({ meta: { threadId: SESSION_ID, cwd: "/home/dev/project", branch: "main", cliVersion: "0.144.0" } });
    emitSimpleTurn(
      emitter,
      [
        turnContextLine("gpt-5.2-codex"),
        userMessageLine("list files"),
        reasoningLine("thinking"),
        functionCallLine("shell", { command: ["ls"] }, "call_1"),
        functionCallOutputLine("call_1", "file1\nfile2"),
        assistantMessageLine("two files"),
        tokenCountLine({ input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 }),
        taskCompleteLine(),
      ],
      state
    );

    const byName = spansByName(emitter.spans);
    const root = byName[`Codex - Turn 1 (5973b6c0)`]!;
    assert.ok(root);
    assert.equal(attrs(root)["lmnr.span.type"], "DEFAULT");
    assert.equal(attrs(root)["lmnr.association.properties.session_id"], SESSION_ID);
    assert.equal(attrs(root)["lmnr.association.properties.tags"], undefined);
    assert.equal(attrs(root)["lmnr.association.properties.metadata.source"], "codex");
    assert.equal(attrs(root)["lmnr.association.properties.metadata.os"], process.platform);
    assert.equal(attrs(root)["lmnr.association.properties.metadata.cwd"], "/home/dev/project");
    assert.equal(attrs(root)["lmnr.association.properties.metadata.git_branch"], "main");
    assert.equal(attrs(root)["lmnr.association.properties.metadata.codex_cli_version"], "0.144.0");
    assert.equal(attrs(root)["lmnr.association.properties.user_id"], "user-1");
    assert.deepEqual(JSON.parse(attrs(root)["lmnr.span.input"]), { role: "user", content: "list files" });
    assert.deepEqual(JSON.parse(attrs(root)["lmnr.span.output"]), { role: "assistant", content: "two files" });

    const llm1 = byName["LLM Call 1"]!;
    assert.equal(attrs(llm1)["lmnr.span.type"], "LLM");
    assert.equal(attrs(llm1)["gen_ai.system"], "openai");
    assert.equal(attrs(llm1)["gen_ai.request.model"], "gpt-5.2-codex");
    const input1 = JSON.parse(attrs(llm1)["gen_ai.input.messages"]);
    assert.deepEqual(input1, [{ role: "user", content: "list files" }]);
    const output1 = JSON.parse(attrs(llm1)["gen_ai.output.messages"]);
    assert.equal(output1[0].role, "assistant");
    const thinkingPart = output1[0].parts.find((p: any) => p.type === "thinking");
    assert.equal(thinkingPart.content, "thinking");
    const toolCallPart = output1[0].parts.find((p: any) => p.type === "tool_call");
    assert.equal(toolCallPart.name, "shell");
    assert.equal(toolCallPart.id, "call_1");
    assert.deepEqual(toolCallPart.arguments, { command: ["ls"] });

    const llm2 = byName["LLM Call 2"]!;
    const input2 = JSON.parse(attrs(llm2)["gen_ai.input.messages"]);
    assert.equal(input2[0].role, "tool");
    assert.equal(input2[0].tool_call_id, "call_1");
    // Usage lands on the step that carried token_count (the last one).
    assert.equal(attrs(llm2)["gen_ai.usage.input_tokens"], 100);
    assert.equal(attrs(llm2)["gen_ai.usage.cache_read_input_tokens"], 40);
    assert.equal(attrs(llm2)["gen_ai.usage.output_tokens"], 20);
    assert.equal(attrs(llm2)["llm.usage.total_tokens"], 120);

    const tool = byName["shell"]!;
    assert.equal(attrs(tool)["lmnr.span.type"], "TOOL");
    assert.equal(attrs(tool)["codex.tool.name"], "shell");
    assert.equal(attrs(tool)["codex.tool.call_id"], "call_1");
    assert.deepEqual(JSON.parse(attrs(tool)["lmnr.span.input"]), { command: ["ls"] });
    assert.equal(attrs(tool)["lmnr.span.output"], "file1\nfile2");

    // Tool span is a child of the root span, LLM spans too.
    assert.equal(tool.parentSpanId, root.spanContext().spanId);
    assert.equal(llm1.parentSpanId, root.spanContext().spanId);
    // All spans share the root's trace.
    for (const s of emitter.spans) {
      assert.equal(s.spanContext().traceId, root.spanContext().traceId);
    }
  });

  it("MCP tool names get server/tool attributes", () => {
    const emitter = makeEmitter();
    emitSimpleTurn(emitter, [
      turnContextLine(),
      userMessageLine("remember this"),
      functionCallLine("mcp__memory__create_entities", { items: [] }, "call_m"),
      functionCallOutputLine("call_m", "ok"),
      assistantMessageLine("saved"),
      taskCompleteLine(),
    ]);
    const tool = spansByName(emitter.spans)["mcp__memory__create_entities"]!;
    assert.equal(attrs(tool)["codex.tool.mcp_server"], "memory");
    assert.equal(attrs(tool)["codex.tool.mcp_tool"], "create_entities");
  });

  it("uses LMNR_SPAN_CONTEXT as the parent for Codex turn roots", () => {
    const parentTraceId = "12345678-1234-5678-9abc-def012345678";
    const parentSpanId = "00000000-0000-0000-89ab-cdef01234567";
    process.env.LMNR_SPAN_CONTEXT = JSON.stringify({ traceId: parentTraceId, spanId: parentSpanId });
    try {
      const emitter = makeEmitter();
      emitSimpleTurn(emitter, [turnContextLine(), userMessageLine("hi"), assistantMessageLine("hello"), taskCompleteLine()]);

      const byName = spansByName(emitter.spans);
      const root = byName[`Codex - Turn 1 (5973b6c0)`]!;
      const llm = byName["LLM Call 1"]!;
      assert.equal(root.spanContext().traceId, parentTraceId.replace(/-/g, ""));
      assert.equal(root.parentSpanId, "89abcdef01234567");
      assert.equal(llm.spanContext().traceId, root.spanContext().traceId);
      assert.equal(llm.parentSpanId, root.spanContext().spanId);

      const bytes = JsonTraceSerializer.serializeRequest(emitter.spans);
      const payload = JSON.parse(Buffer.from(bytes!).toString("utf-8"));
      const wireSpans = payload.resourceSpans[0].scopeSpans[0].spans;
      const wireRoot = wireSpans.find((s: any) => s.name.startsWith("Codex - Turn 1"));
      assert.equal(wireRoot.traceId, parentTraceId.replace(/-/g, ""));
      assert.equal(wireRoot.parentSpanId, "89abcdef01234567");
    } finally {
      delete process.env.LMNR_SPAN_CONTEXT;
    }
  });

  it("wire format: valid hex ids and OTLP JSON envelope", () => {
    const emitter = makeEmitter();
    emitSimpleTurn(emitter, [turnContextLine(), userMessageLine("hi"), assistantMessageLine("hello"), tokenCountLine({ input_tokens: 10, output_tokens: 3 }), taskCompleteLine()]);

    const span = emitter.spans[0]!;
    assert.match(span.spanContext().traceId, /^[0-9a-f]{32}$/);
    assert.match(span.spanContext().spanId, /^[0-9a-f]{16}$/);

    const bytes = JsonTraceSerializer.serializeRequest(emitter.spans);
    const payload = JSON.parse(Buffer.from(bytes!).toString("utf-8"));
    const wireSpans = payload.resourceSpans[0].scopeSpans[0].spans;
    const root = wireSpans.find((s: any) => s.name.startsWith("Codex - Turn 1"));
    const llm = wireSpans.find((s: any) => s.name === "LLM Call 1");
    assert.ok(root);
    assert.ok(llm);
    assert.match(root.traceId, /^[0-9a-f]{32}$/);
    assert.match(root.spanId, /^[0-9a-f]{16}$/);
    assert.equal(typeof root.startTimeUnixNano, "string");
    const wireAttr = (span: any, key: string) => span.attributes.find((a: any) => a.key === key)?.value;
    assert.deepEqual(wireAttr(root, "lmnr.span.type"), { stringValue: "DEFAULT" });
    assert.equal(wireAttr(root, "lmnr.association.properties.tags"), undefined);
    // The OTel JS OTLP/JSON serializer emits intValue as a JSON number; app-server accepts it.
    assert.equal(Number(wireAttr(llm, "gen_ai.usage.input_tokens").intValue), 10);
  });

  it("spans are backdated to rollout timestamps", () => {
    const emitter = makeEmitter();
    const t0 = "2026-07-09T09:00:00.000Z";
    const t1 = "2026-07-09T09:00:05.000Z";
    const t2 = "2026-07-09T09:00:09.000Z";
    emitSimpleTurn(emitter, [
      turnContextLine("m", t0),
      userMessageLine("hi", t0),
      assistantMessageLine("hello", t1),
      taskCompleteLine(null, t2),
    ]);
    const root = spansByName(emitter.spans)[`Codex - Turn 1 (5973b6c0)`]!;
    const startMs = root.startTime[0] * 1000 + root.startTime[1] / 1e6;
    const endMs = root.endTime[0] * 1000 + root.endTime[1] / 1e6;
    assert.equal(startMs, Date.parse(t0));
    assert.equal(endMs, Date.parse(t2));
  });
});

describe("export size and batching", () => {
  it("caps a span below the server body limit, keeping JSON attributes valid", () => {
    const big = '"x'.repeat(3 * 1024 * 1024);
    const messages = JSON.stringify([{ role: "user", content: "short" }, { role: "tool", content: big, tool_call_id: "c1" }]);
    const capped = capSpanAttributes("LLM Call 2", { "gen_ai.input.messages": messages, "gen_ai.system": "openai" });
    assert.deepEqual(Object.keys(capped), ["gen_ai.input.messages"]);
    assert.ok(Buffer.byteLength(JSON.stringify(capped["gen_ai.input.messages"])) <= SPAN_BYTE_LIMIT);
    const parsed = JSON.parse(capped["gen_ai.input.messages"]!);
    assert.deepEqual(parsed[0], { role: "user", content: "short" });
    assert.equal(parsed[1].tool_call_id, "c1");
    assert.match(parsed[1].content, /\[lmnr-codex-plugin: truncated, span exceeded \d+ bytes; original 6291456 chars, sha256 [0-9a-f]{64}\]$/);
  });

  it("sends a trace root-first in requests of at most 1 MiB and retries a failed request", async () => {
    const calls = Array.from({ length: 80 }, (_, i) => [
      functionCallLine("shell", { i }, `call_${i}`),
      functionCallOutputLine(`call_${i}`, "y".repeat(19000)),
    ]).flat();
    const emitter = makeEmitter();
    emitSimpleTurn(emitter, [turnContextLine(), userMessageLine("go"), ...calls, assistantMessageLine("done"), taskCompleteLine()]);
    const spans = emitter.takeSpans();

    const bodies: any[] = [];
    let requests = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        requests += 1;
        const body = Buffer.concat(chunks);
        if (requests === 1) {
          res.writeHead(503).end();
          return;
        }
        assert.ok(body.length <= 1024 * 1024);
        bodies.push(JSON.parse(body.toString()));
        res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as any).port;
      const ok = await exportSpans({ apiKey: "k", baseUrl: `http://127.0.0.1:${port}`, userId: null, metadata: {} }, spans, Date.now() + 30_000);
      assert.equal(ok, true);
    } finally {
      server.close();
    }
    const sent = bodies.map((b) => b.resourceSpans[0].scopeSpans[0].spans);
    assert.ok(sent.length >= 2);
    assert.equal(sent[0][0].name, "Codex - Turn 1 (5973b6c0)");
    assert.equal(sent.flat().length, spans.length);
  });
});

describe("parseMcpToolName", () => {
  it("parses server and tool", () => {
    assert.deepEqual(parseMcpToolName("mcp__filesystem__write_file"), { server: "filesystem", tool: "write_file" });
    assert.equal(parseMcpToolName("shell"), null);
    assert.equal(parseMcpToolName("mcp__x"), null);
  });
});

describe("emitNewTurnsFromRollout state handling", () => {
  const writeRollout = (rows: any[]): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lmnr-codex-e2e-"));
    const file = path.join(dir, `rollout-2026-07-09T10-00-00-${SESSION_ID}.jsonl`);
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
    return file;
  };

  const config: LaminarConfig = { apiKey: "k", baseUrl: "http://localhost:1", userId: null, metadata: {} };

  it("advances state after successful export and retries on failure", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmnr-codex-state-"));
    process.env.CODEX_LMNR_STATE_DIR = stateDir;
    try {
      const file = writeRollout([
        sessionMetaLine(),
        turnContextLine(),
        userMessageLine("q1"),
        assistantMessageLine("a1"),
        taskCompleteLine(),
      ]);

      // Failed export: the turn is not counted and is kept for replay.
      let emitter = new TraceEmitter(config);
      let n = await emitNewTurnsFromRollout(emitter, config, SESSION_ID, file, { exportFn: async () => false });
      assert.equal(n, 0);
      let sessionState = loadSessionState(getSessionStateKey(SESSION_ID, file), file);
      assert.equal(sessionState.turnCount, 0);
      assert.ok(sessionState.pendingTurnEvents.length > 0);

      // Successful export: the replayed turn is exported and counted.
      emitter = new TraceEmitter(config);
      n = await emitNewTurnsFromRollout(emitter, config, SESSION_ID, file, { exportFn: async () => true });
      assert.equal(n, 1);
      sessionState = loadSessionState(getSessionStateKey(SESSION_ID, file), file);
      assert.equal(sessionState.turnCount, 1);
      assert.equal(sessionState.pendingTurnEvents.length, 0);
      assert.ok(sessionState.offset > 0);

      // Second run with no new rows emits nothing.
      emitter = new TraceEmitter(config);
      n = await emitNewTurnsFromRollout(emitter, config, SESSION_ID, file, { exportFn: async () => true });
      assert.equal(n, 0);
    } finally {
      process.env.CODEX_LMNR_STATE_DIR = BASELINE_STATE_DIR;
    }
  });

  it("waits briefly for a raced task_complete before holding a trailing turn", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmnr-codex-state-race-"));
    process.env.CODEX_LMNR_STATE_DIR = stateDir;
    try {
      const file = writeRollout([sessionMetaLine(), turnContextLine(), userMessageLine("q1"), assistantMessageLine("a1")]);
      setTimeout(() => {
        fs.appendFileSync(file, JSON.stringify(taskCompleteLine("a1")) + "\n");
      }, 5);

      const emitter = new TraceEmitter(config);
      const n = await emitNewTurnsFromRollout(emitter, config, SESSION_ID, file, {
        exportFn: async () => true,
        completionRetryDelaysMs: [10, 20, 30],
      });
      assert.equal(n, 1);
      const sessionState = loadSessionState(getSessionStateKey(SESSION_ID, file), file);
      assert.equal(sessionState.turnCount, 1);
      assert.equal(sessionState.pendingTurnEvents.length, 0);
    } finally {
      process.env.CODEX_LMNR_STATE_DIR = BASELINE_STATE_DIR;
    }
  });

  it("emits a renderable trailing turn after retries even without task_complete", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmnr-codex-state-renderable-"));
    process.env.CODEX_LMNR_STATE_DIR = stateDir;
    try {
      const file = writeRollout([sessionMetaLine(), turnContextLine(), userMessageLine("q1"), assistantMessageLine("a1")]);
      const emitter = new TraceEmitter(config);
      const n = await emitNewTurnsFromRollout(emitter, config, SESSION_ID, file, {
        exportFn: async () => true,
        completionRetryDelaysMs: [1],
      });
      assert.equal(n, 1);
      const sessionState = loadSessionState(getSessionStateKey(SESSION_ID, file), file);
      assert.equal(sessionState.turnCount, 1);
      assert.equal(sessionState.pendingTurnEvents.length, 0);
    } finally {
      process.env.CODEX_LMNR_STATE_DIR = BASELINE_STATE_DIR;
    }
  });

  it("records progress per turn: exported turns are not re-sent after a later turn fails", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmnr-codex-state-progress-"));
    process.env.CODEX_LMNR_STATE_DIR = stateDir;
    try {
      const file = writeRollout([
        sessionMetaLine(),
        turnContextLine(),
        userMessageLine("q1"),
        assistantMessageLine("a1"),
        taskCompleteLine(),
        userMessageLine("q2"),
        assistantMessageLine("a2"),
        taskCompleteLine(),
      ]);
      const roots = (spans: ReadableSpan[]) => spans.filter((s) => s.name.startsWith("Codex - Turn")).map((s) => s.name);
      const sent: string[] = [];
      let n = await emitNewTurnsFromRollout(new TraceEmitter(config), config, SESSION_ID, file, {
        exportFn: async (_config, spans) => {
          if (roots(spans).includes("Codex - Turn 2 (5973b6c0)")) {
            return false;
          }
          sent.push(...roots(spans));
          return true;
        },
      });
      assert.equal(n, 1);
      n = await emitNewTurnsFromRollout(new TraceEmitter(config), config, SESSION_ID, file, {
        exportFn: async (_config, spans) => {
          sent.push(...roots(spans));
          return true;
        },
      });
      assert.equal(n, 1);
      assert.deepEqual(sent, ["Codex - Turn 1 (5973b6c0)", "Codex - Turn 2 (5973b6c0)"]);
    } finally {
      process.env.CODEX_LMNR_STATE_DIR = BASELINE_STATE_DIR;
    }
  });

  it("keeps turns for the next run once the run's time budget is spent", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmnr-codex-state-budget-"));
    process.env.CODEX_LMNR_STATE_DIR = stateDir;
    try {
      const file = writeRollout([sessionMetaLine(), turnContextLine(), userMessageLine("q1"), assistantMessageLine("a1"), taskCompleteLine()]);
      let calls = 0;
      const exportFn = async () => {
        calls += 1;
        return true;
      };
      let n = await emitNewTurnsFromRollout(new TraceEmitter(config), config, SESSION_ID, file, { exportFn, deadline: Date.now() - 1 });
      assert.equal(n, 0);
      assert.equal(calls, 0);
      n = await emitNewTurnsFromRollout(new TraceEmitter(config), config, SESSION_ID, file, { exportFn });
      assert.equal(n, 1);
    } finally {
      process.env.CODEX_LMNR_STATE_DIR = BASELINE_STATE_DIR;
    }
  });

  it("continues a session from the pre-upgrade shared state file", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmnr-codex-state-migrate-"));
    process.env.CODEX_LMNR_STATE_DIR = stateDir;
    try {
      const turn1 = [sessionMetaLine(), turnContextLine(), userMessageLine("q1"), assistantMessageLine("a1"), taskCompleteLine()];
      const file = writeRollout(turn1);
      const offset = fs.statSync(file).size;
      fs.appendFileSync(file, [userMessageLine("q2"), assistantMessageLine("a2"), taskCompleteLine()].map((r) => JSON.stringify(r)).join("\n") + "\n");
      const key = getSessionStateKey(SESSION_ID, file);
      fs.writeFileSync(path.join(stateDir, "lmnr_state.json"), JSON.stringify({ [key]: { offset, buffer: "", turnCount: 1, pendingTurnEvents: [], lastModel: "m", meta: {} } }));

      const names: string[] = [];
      const n = await emitNewTurnsFromRollout(new TraceEmitter(config), config, SESSION_ID, file, {
        exportFn: async (_config, spans) => {
          names.push(...spans.filter((s) => s.name.startsWith("Codex - Turn")).map((s) => s.name));
          return true;
        },
      });
      assert.equal(n, 1);
      assert.deepEqual(names, ["Codex - Turn 2 (5973b6c0)"]);
      assert.equal(loadSessionState(key, file).lineCount, turn1.length + 3);
    } finally {
      process.env.CODEX_LMNR_STATE_DIR = BASELINE_STATE_DIR;
    }
  });

  it("turn numbering continues across runs", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lmnr-codex-state2-"));
    process.env.CODEX_LMNR_STATE_DIR = stateDir;
    try {
      const file = writeRollout([
        sessionMetaLine(),
        turnContextLine(),
        userMessageLine("q1"),
        assistantMessageLine("a1"),
        taskCompleteLine(),
      ]);
      let emitter = new TraceEmitter(config);
      await emitNewTurnsFromRollout(emitter, config, SESSION_ID, file, { exportFn: async () => true });

      fs.appendFileSync(
        file,
        [userMessageLine("q2"), assistantMessageLine("a2"), taskCompleteLine()].map((r) => JSON.stringify(r)).join("\n") + "\n"
      );
      emitter = new TraceEmitter(config);
      const names: string[] = [];
      const n = await emitNewTurnsFromRollout(emitter, config, SESSION_ID, file, {
        exportFn: async (_config, spans) => {
          names.push(...spans.map((s) => s.name));
          return true;
        },
      });
      assert.equal(n, 1);
      assert.ok(names.includes(`Codex - Turn 2 (5973b6c0)`));
    } finally {
      process.env.CODEX_LMNR_STATE_DIR = BASELINE_STATE_DIR;
    }
  });
});
