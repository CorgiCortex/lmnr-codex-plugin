# codex-plugin

Laminar observability hook for the OpenAI Codex CLI. Parses Codex rollout JSONL files and exports completed turns as OTLP traces to Laminar. Lives in the lmnr monorepo for now; planned to split into its own repo later.

## Layout

- `src/hook.ts` — entrypoint. Reads the hook payload (stdin for the >=0.144 hooks system, last argv arg for legacy `notify`), resolves the session id + rollout path, and runs the emit pipeline. Always exits 0.
- `src/config.ts` — config resolution. The project API key + base URL come from `~/.config/lmnr/codex-plugin.json` (written by `lmnr-cli plugin add codex`); `LMNR_*` / `CODEX_LMNR_*` env vars OVERRIDE the file when set. Zero-config `user_id` from `lmnr-cli login`. State-dir paths, limits.
- `src/rollout.ts` — rollout JSONL reading: timestamp parsing, incremental byte-offset reads with partial-line buffering, truncation, rollout-path discovery by thread id.
- `src/codex-events.ts` — Codex raw-row decoder: line typing, content extraction, injected-user-text filtering, tool-call normalization, usage-key normalization, session metadata decoding.
- `src/turns.ts` — pure state machine grouping decoded Codex events into turns (user message → steps → task_complete/turn_aborted).
- `src/emit.ts` — turn → span-tree construction (root DEFAULT span + LLM spans per step + TOOL spans per call), Laminar association attributes, session-state orchestration under the state lock.
- `src/data-refs.ts` — replaces base64 data URLs in parsed rollout rows with `image_ref` / `data_ref` references (sha256, mime, bytes, `<rollout>#L<line>`): an object when the whole value is a data URL, a quote-free `[image_ref …]` marker inside longer text (which may be JSON).
- `src/tracer.ts` — OTel BasicTracerProvider with a collecting processor, per-span attribute byte cap, OTLP/HTTP JSON export (root-first ≤1 MiB batches, per-batch timeout, bounded retries) with Bearer auth.
- `src/state.ts` — per-session state (`offset`, `buffer`, `lineCount`, `turnCount`, `pendingTurnEvents`, `lastModel`, `meta`) in `<state dir>/sessions/<key>.json`, one proper-lockfile lock per session, atomic writes, 30-day pruning; a missing session file is seeded once from the same key in the pre-upgrade shared `lmnr_state.json`.
- `src/logger.ts` — file logger with 5 MB rotation.
- `src/types.ts`, `src/util.ts` — shared types and helpers.
- `tests/` — `node:test` suites run via tsx (`npm test`).
- `dist/hook.cjs` — committed esbuild bundle. This is the deployable artifact; rebuild (`npm run build`) and commit it with any `src/` change.
- `.codex-plugin/plugin.json` — native Codex plugin manifest (`name`/`version`/`description` + `"hooks": "./hooks.json"`). The `hooks` path resolves relative to the plugin **root**, not to `.codex-plugin/`.
- `hooks.json` — declares the `Stop` and `SubagentStop` command hooks. The command is `node "$PLUGIN_ROOT/dist/hook.cjs"` — see the packaging invariant below.
- `.agents/plugins/marketplace.json` — marketplace manifest (`source: "./"`) so `codex plugin marketplace add <repo|owner/repo|ssh-url>` + `codex plugin add lmnr@lmnr` install the plugin.

## Rollout format notes (verified against openai/codex rust-v0.144.0)

- Every line is `{"timestamp","type","payload"}`. Types: `session_meta`, `turn_context` (carries model), `response_item`, `event_msg`, `compacted`.
- `response_item` subtypes: `message`, `reasoning`, `function_call` (its `arguments` is a raw JSON **string** — double-parse), `function_call_output`, `local_shell_call`, `custom_tool_call`/`_output`, `web_search_call`.
- Multi-agent v2 (`features.multi_agent_v2`, verified on rust-v0.167.0): agents exchange `response_item` `agent_message` rows (`author`/`recipient` agent paths such as `/root` and `/root/<task>`), each preceded by an `inter_agent_communication_metadata` row whose `trigger_turn` says whether the message starts a turn. A subagent spawned with `fork_turns="none"` has no user message; its task is the `trigger_turn: true` message, so that message opens the turn. Messages with `trigger_turn: false` (progress, follow-ups, final answers) arrive while a turn runs and are skipped.
- A forked subagent (`fork_turns="all"`) rollout starts with its own `session_meta`, then a copy of the parent's history; `subagent_history_start_ordinal` on that first line is the index of its first own line. The copied lines are skipped so the parent's turns are not exported twice; if the copy is not fully written yet, the read is discarded and retried from the start.
- Subagent `session_meta` carries `parent_thread_id`, `agent_path` and the root's `session_id`; subagent turns use that `session_id` so the agent tree shares one Laminar session, and are named by agent path (subagents spawned together share a UUIDv7 prefix).
- Turn boundaries come from `event_msg` payloads: `task_started`, `task_complete` (carries `last_agent_message`), `turn_aborted`.
- `token_count` events carry `info.last_token_usage`; `input_tokens` already INCLUDES cached tokens (OpenAI convention), so `llm.usage.total_tokens = input + output` — do not add `cache_read` again.
- Forked sessions copy history, so a rollout can contain multiple `session_meta` lines: **first one wins** (`captureSessionMeta`).
- User messages beginning with `<environment_context>` / `<user_instructions>` (any case) or `# AGENTS.md instructions` are Codex-injected, not real prompts — filtered out (recorded as context with `CODEX_LMNR_CAPTURE_INSTRUCTIONS`).

## Hook invocation modes

- **Hooks system (>= 0.144):** JSON on stdin with `session_id`, `transcript_path`, `hook_event_name`. Only `Stop`/`SubagentStop` events trigger emission.
- **`SubagentStop`** (thread-spawned subagents; verified on rust-v0.163.0 / v0.167.1 / v0.172.0 `run_turn_stop_hooks`): fires INSTEAD of `Stop` for subagent turns. Its `session_id`/`transcript_path` are the PARENT's, whose turn is usually still running — reading them would export the parent turn early. Use `agent_id` + `agent_transcript_path` (the subagent's own rollout) as the session id and rollout.
- **Legacy `notify`:** JSON as the final argv argument, kebab-case keys (`thread-id`), no transcript path — the rollout is found by scanning `<CODEX_HOME>/sessions` (depth ≤ 3) for `rollout-*-<threadId>.jsonl`, newest mtime wins.

## Plugin packaging invariants — do not break these

- **The hook command MUST reference the bundle via `$PLUGIN_ROOT`, not a relative path.** Codex runs plugin `Stop` hooks with the working directory set to the **session cwd** (the dir the user launched Codex in), NOT the plugin dir — and provides no substitution token. A relative `node dist/hook.cjs` therefore only works when the user happens to run Codex from a dir containing `dist/hook.cjs`, and silently no-ops (fail-open) everywhere else. Codex sets `PLUGIN_ROOT` (and a `CLAUDE_PLUGIN_ROOT` alias) in the hook's environment to the installed plugin dir, and `type: "command"` hooks run through a shell that expands it — so `node "$PLUGIN_ROOT/dist/hook.cjs"` is the correct, cwd-independent form. Verified end-to-end (a `codex exec` run from an unrelated dir fires the hook and lands a trace).
- **Install snapshots the whole plugin dir** into `~/.codex/plugins/cache/lmnr/lmnr/<version>/`; `dist/hook.cjs` must be committed so it rides along. `codex plugin marketplace add owner/repo` clones over **HTTPS** (anonymous) — so a private repo needs an SSH URL until the repo is public.

## Behavior invariants — do not break these

- **Fail-open:** the hook must never break Codex. `main()` always resolves to exit code 0; top-level catch also exits 0. Errors go to `lmnr_hook.log` only.
- **At-least-once export, per turn:** a turn is counted only after all of its spans are exported. On the first failed turn, it and the later turns go back into `pendingTurnEvents` (with a `turn_context` carrying their model) and are replayed next run; exported turns are never re-sent. Duplicates of a partially exported turn are acceptable; silent data loss is not.
- **No inline binary:** base64 data URLs are replaced with references at read time (`parseRolloutLine`), and every span is capped at `SPAN_BYTE_LIMIT`, so one huge tool output can never block a session with HTTP 413.
- **Per-turn emit failures** (malformed rows) are logged and the turn is skipped — it would fail identically on retry, so it must not poison the offset.
- **Incomplete trailing turns** (no `task_complete` yet) trigger a short retry/poll window first (outside the session lock), because `Stop` can fire just before Codex appends `task_complete` and one-shot `codex exec` may not invoke the hook again. If the turn already has renderable model output after the retry window, emit it without `task_complete`; a later lone completion row cannot duplicate it. User-only trailing turns are held via `pendingTurnEvents` and replayed on the next invocation, unless `flushIncompleteTurns` is set.
- **Partial trailing lines:** the reader keeps an unterminated final line in `sessionState.buffer`, but `readNewJsonl` ALWAYS attempts to parse the buffered line on every read (a complete-but-unterminated row — often `task_complete` — is consumed; a genuinely partial line fails JSON.parse and stays buffered). This must be unconditional: the offset advances to EOF regardless, so once no more bytes are appended a gated flush would strand the row forever.
- **File shrink detection:** if the rollout is smaller than the stored offset, reset offset/buffer AND clear `pendingTurnEvents`/`lastModel`, then re-read from zero — the re-read includes the rows that fed the held state, so stale pending events would be prepended twice and mis-assemble turns. `turnCount`/`meta` are kept (duplicate turns with advancing numbers match at-least-once; meta is first-wins for the same session).
- **State locking:** each session's state is read-modified-written under its own proper-lockfile lock (`withSessionLock`). Concurrent hook invocations are real (several subagents finishing together), so locks must never be shared across sessions, and nothing slow (polling) may run while holding one. A lock timeout is logged at INFO.
- **Run budget:** Codex blocks on the hook; `RUN_BUDGET_MS` (30 s) stops starting new turns, leaving them pending. Export retries also stop at the deadline.
- **Turn model:** a turn's model is the `turn_context` before its user message (or a mid-turn one); a `turn_context` after `task_complete` belongs to the next turn.

## Laminar/OTLP ingestion gotchas

- `LMNR_USER_ID` wins for attribution; otherwise `src/config.ts` reads `lmnr-cli login` credentials from `~/.config/lmnr/credentials.json` (or XDG/APPDATA equivalent), preferring `userEmail` then `userId`. Never read the Codex/OpenAI account.
- `LMNR_SPAN_CONTEXT` may carry a serialized Laminar span context from a caller (`Laminar.serialize_span_context()` / SDK equivalent). When present and valid, Codex turn root spans use it as their remote parent, joining the caller's trace; when absent/invalid, standalone trace behavior is preserved.
- `lmnr.association.properties.*` (session_id, user_id, metadata.*) go on the ROOT span only — the app-server propagates them trace-wide. Metadata is reserved for trace-constant values (`source`, `os`, `codex_cli_version`, `cwd`, `git_branch`, turn labels, and `thread_id`/`parent_thread_id`/`agent_path` on subagent turns). Per-tool/per-generation detail must NOT use that prefix (it would leak onto every span); use plain attrs like `codex.tool.name` or `gen_ai.*` instead. No tags are emitted, matching the Claude Code plugin and SDK convention.
- `lmnr.span.type` values: `DEFAULT`, `LLM`, `TOOL`. Inputs/outputs go in `lmnr.span.input` / `lmnr.span.output` as JSON strings.
- `gen_ai.output.messages` uses the OTel GenAI semconv `{role, parts}` shape (`thinking`/`text`/`tool_call` parts) — NOT the OpenAI chat shape. Reasoning must render distinctly, and the frontend's `OpenAIAssistantMessageSchema` silently strips unknown keys, so a bare `reasoning` field on a chat-shaped message would be invisible. Input messages stay chat-shaped (`{role, content}`); the frontend parses input/output attrs independently.
- Spans are backdated to rollout timestamps via explicit `startTime`/`endTime`.
- The OTel JS OTLP/JSON serializer emits integer attribute values as JSON **numbers** (`{"intValue":10}`), not decimal strings; app-server accepts both. Keep the wire-format envelope test pinned.
- Export is OTLP/HTTP **JSON** to `{base}/v1/traces` with `Authorization: Bearer <key>`, one trace per export call, ≤1 MiB root-first batches, a hard 6s timeout per batch and two in-run retries.

## Testing

- `npm test`, `npm run typecheck`.
- CI runs `npm ci`, typecheck, tests, build, then `git diff --exit-code -- dist/` to catch committed bundle drift.
- `emitNewTurnsFromRollout` takes an injectable `exportFn` so tests exercise the full pipeline without a network; `CODEX_LMNR_STATE_DIR` redirects state for test/e2e isolation.
- For e2e against the local stack: craft a synthetic rollout under a fake `CODEX_HOME`, invoke `dist/hook.cjs` with a legacy-notify argv payload, then verify spans in ClickHouse (`spans`, and `traces_replacing` — ReplacingMergeTree, query with `FINAL`).
