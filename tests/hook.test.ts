import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { agentMessageLines, assistantMessageLine, sessionMetaLine, taskCompleteLine, turnContextLine, userMessageLine } from "./helpers.js";

const PARENT_ID = "5973b6c0-94b8-487b-a530-2aeb6098ae0e";
const CHILD_ID = "6a1b2c3d-94b8-487b-a530-2aeb6098ae0e";

function writeRollout(dir: string, id: string, rows: any[]): string {
  const file = path.join(dir, `rollout-2026-07-09T10-00-00-${id}.jsonl`);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
  return file;
}

function runHook(payload: object, env: Record<string, string>): Promise<number | null> {
  const child = spawn(process.execPath, ["--import", "tsx", path.join(import.meta.dirname, "../src/hook.ts")], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "ignore", "inherit"],
  });
  child.stdin.end(JSON.stringify(payload));
  return new Promise((resolve) => child.on("exit", resolve));
}

describe("hook entrypoint", () => {
  it("exports a subagent's own rollout on SubagentStop and leaves the parent's running turn alone", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lmnr-codex-hook-"));
    // The parent's turn is still running: no task_complete yet.
    const parentPath = writeRollout(dir, PARENT_ID, [
      sessionMetaLine({ id: PARENT_ID, session_id: PARENT_ID }),
      turnContextLine(),
      userMessageLine("delegate"),
      assistantMessageLine("spawning a worker"),
    ]);
    const childPath = writeRollout(dir, CHILD_ID, [
      sessionMetaLine({ id: CHILD_ID, session_id: PARENT_ID, parent_thread_id: PARENT_ID, agent_path: "/root/worker" }),
      turnContextLine(),
      ...agentMessageLines("/root", "/root/worker", "do the task", true),
      assistantMessageLine("done"),
      taskCompleteLine("done"),
    ]);

    const roots: string[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const spans = JSON.parse(Buffer.concat(chunks).toString()).resourceSpans[0].scopeSpans[0].spans;
        roots.push(...spans.filter((s: any) => s.name.startsWith("Codex - Turn")).map((s: any) => s.name));
        res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const code = await runHook(
        {
          hook_event_name: "SubagentStop",
          session_id: PARENT_ID,
          transcript_path: parentPath,
          agent_id: CHILD_ID,
          agent_type: "default",
          agent_transcript_path: childPath,
        },
        {
          LMNR_PROJECT_API_KEY: "k",
          LMNR_BASE_URL: `http://127.0.0.1:${(server.address() as any).port}`,
          CODEX_LMNR_STATE_DIR: dir,
          XDG_CONFIG_HOME: dir,
        }
      );
      assert.equal(code, 0);
    } finally {
      server.close();
    }
    assert.deepEqual(roots, ["Codex - Turn 1 (/root/worker)"]);
    // Only the subagent's rollout has state; the parent's was never read.
    assert.equal(fs.readdirSync(path.join(dir, "sessions")).filter((f) => f.endsWith(".json")).length, 1);
  });

  it("exports subagents that finish at the same time", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lmnr-codex-hook-concurrent-"));
    const children = ["/root/a", "/root/b", "/root/c"].map((agentPath, i) => {
      const id = `6a1b2c3${i}-94b8-487b-a530-2aeb6098ae0e`;
      const rollout = writeRollout(dir, id, [
        sessionMetaLine({ id, session_id: PARENT_ID, parent_thread_id: PARENT_ID, agent_path: agentPath }),
        turnContextLine(),
        ...agentMessageLines("/root", agentPath, "task", true),
        assistantMessageLine("done"),
        taskCompleteLine("done"),
      ]);
      return { id, rollout };
    });

    const roots: string[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const spans = JSON.parse(Buffer.concat(chunks).toString()).resourceSpans[0].scopeSpans[0].spans;
        roots.push(...spans.filter((s: any) => s.name.startsWith("Codex - Turn")).map((s: any) => s.name));
        // A slow server keeps each run busy while the others start.
        setTimeout(() => res.writeHead(200, { "Content-Type": "application/json" }).end("{}"), 500);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const env = {
        LMNR_PROJECT_API_KEY: "k",
        LMNR_BASE_URL: `http://127.0.0.1:${(server.address() as any).port}`,
        CODEX_LMNR_STATE_DIR: dir,
        XDG_CONFIG_HOME: dir,
      };
      const codes = await Promise.all(
        children.map(({ id, rollout }) =>
          runHook({ hook_event_name: "SubagentStop", session_id: PARENT_ID, agent_id: id, agent_transcript_path: rollout }, env)
        )
      );
      assert.deepEqual(codes, [0, 0, 0]);
    } finally {
      server.close();
    }
    assert.deepEqual(roots.sort(), ["Codex - Turn 1 (/root/a)", "Codex - Turn 1 (/root/b)", "Codex - Turn 1 (/root/c)"]);
  });
});
