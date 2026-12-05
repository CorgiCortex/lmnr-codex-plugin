# Laminar Codex Plugin

Trace [OpenAI Codex CLI](https://github.com/openai/codex) sessions in [Laminar](https://laminar.sh). The hook reads Codex rollout JSONL files and exports one Laminar trace per Codex turn.

Each trace contains:

- a root span with the user prompt and final assistant answer
- one LLM span per model step, with model name, GenAI messages, and token usage
- one tool span per shell/MCP/web/custom tool call
- session grouping by Codex thread id; multi-agent v2 subagents join their root agent's session

The hook fails open: if Laminar is unreachable or anything goes wrong, Codex is not blocked.

## Installation

```bash
lmnr-cli plugin add codex
```

The CLI logs you in, lets you pick the Laminar project that should receive your
Codex traces, mints a project API key, writes it to
`~/.config/lmnr/codex-plugin.json`, and installs this plugin via Codex's native
plugin marketplace (`codex plugin marketplace add` + `codex plugin add`). Restart
Codex to activate it.

Manual install is equivalent:

```bash
codex plugin marketplace add lmnr-ai/lmnr-codex-plugin
codex plugin add lmnr@lmnr
```

This is a native Codex plugin: `.codex-plugin/plugin.json` declares `Stop` and
`SubagentStop` hooks (`hooks.json`) that run the committed `dist/hook.cjs`. Codex snapshots the
plugin into its versioned cache and exposes that directory as `$PLUGIN_ROOT` when
running the hook, so no launcher shims are needed.

## Configuration

The project API key and base URL are read from `~/.config/lmnr/codex-plugin.json`
(written by `lmnr-cli plugin add codex`):

```json
{ "projectApiKey": "...", "baseUrl": "https://api.lmnr.ai" }
```

| Source | Default | Description |
| --- | --- | --- |
| `~/.config/lmnr/codex-plugin.json` `projectApiKey` | — | Laminar project API key. If unset (and no env), the hook exits silently. |
| `~/.config/lmnr/codex-plugin.json` `baseUrl` | `https://api.lmnr.ai` | Laminar API base URL; for self-hosted use e.g. `http://localhost:8000`. |
| `LMNR_USER_ID` | `lmnr-cli login` identity, if present | Optional user id. Explicit env wins; otherwise the hook reads `~/.config/lmnr/credentials.json` and prefers `userEmail`, then `userId`. |
| `LMNR_SPAN_CONTEXT` | — | Optional serialized Laminar span context (from `Laminar.serialize_span_context()` / SDK equivalent). When set, the Codex turn root spans are emitted as children of that span so they join the caller's trace. |
| `CODEX_LMNR_METADATA` | — | Optional JSON object with string values, e.g. `{"project":"qortex"}`. Each key is added to every trace's metadata (`lmnr.association.properties.metadata.<key>`, alongside `source` / `cwd` / ...), for main-agent and subagent traces alike. The plugin's own keys win on collision. An invalid value is ignored and logged to `lmnr_hook.log`; traces are still exported. |
| `CODEX_LMNR_CAPTURE_INSTRUCTIONS` | off | `1`/`true` also records what the model was instructed with as LLM span input: base instructions, `developer` messages and the injected user-role context (AGENTS.md, `<environment_context>`), in rollout order and with their original role. Each message is recorded once, on the first LLM call that follows it (instructions on the first call of the first turn, mid-turn developer messages after the tool results they follow). Base instructions come from the rollout's base-instructions developer message when Codex records one, otherwise from `session_meta.base_instructions`. Off by default; when off, span inputs are unchanged. |

The env vars `LMNR_PROJECT_API_KEY` / `LMNR_BASE_URL` (or the `CODEX_LMNR_*`
variants) override the file when set (handy for CI). Advanced env-only knobs:
`CODEX_HOME` changes rollout discovery; `CODEX_LMNR_STATE_DIR` relocates
state/lock/log files; `CODEX_LMNR_MAX_CHARS` caps captured text fields (default
`20000`); `CODEX_LMNR_DEBUG=1` writes debug logs to `lmnr_hook.log`.

## How it works

- Codex writes rollouts under `~/.codex/sessions/YYYY/MM/DD/`.
- The hook incrementally reads appended bytes, decodes raw Codex rows into normalized events, assembles turns, and exports spans to `{LMNR_BASE_URL}/v1/traces` using OTLP/HTTP JSON.
- Span timestamps are backdated to rollout timestamps.
- `Stop` handles root-agent turns. Thread-spawned subagent turns fire only `SubagentStop` (Codex 0.163–0.172), whose `session_id` / `transcript_path` are the parent's; the hook reads the subagent's own `agent_transcript_path` (state keyed by `agent_id`) and never touches the parent's rollout, which may still be mid-turn.
- Base64 data URLs (screenshots and other images in tool outputs and messages, PDFs, ...) are never exported. Each is replaced by a reference to the decoded bytes' sha256 and size and the rollout line that holds them: a value that is exactly a data URL (e.g. an `input_image` item) becomes `{"type":"image_ref","sha256":"…","mime":"image/png","bytes":123,"source":"rollout-….jsonl#L42"}`; inside longer text (which may itself be JSON, such as tool-call arguments) it becomes `[image_ref sha256=… mime=image/png bytes=123 source=rollout-….jsonl#L42]`. Non-images use `data_ref`. This is always on.
- Each span's attributes are capped at 4 MiB of serialized JSON, below the self-hosted app-server's default 5 MiB HTTP body limit (`HTTP_PAYLOAD_LIMIT`). Over the cap, the longest strings inside the largest attributes are cut (JSON attributes such as message lists stay valid JSON) and end with `…[lmnr-codex-plugin: truncated, span exceeded … bytes; original … chars, sha256 …]`; the hook log records it.
- Each turn is one trace, exported on its own: its spans go root-first in requests of at most 1 MiB. Each request has its own timeout (`EXPORT_TIMEOUT_S` + 1 s) and is retried twice (after 0.5 s and 2 s) while the run's budget lasts.
- Progress is per turn: a turn counts once all of its spans are exported. On a failure that turn and the later ones are kept and replayed on the next hook run of the same session; turns already exported are not re-sent. A turn whose export failed part-way is re-sent whole (at-least-once, possibly a partial duplicate trace). Kept turns beyond 64 MiB of serialized events are dropped oldest-first (the newest turns, including the one that just finished, are kept; turn numbering skips the dropped ones) and logged.
- Codex waits for the hook, so a run stops starting new turns after 30 s (the turn in flight finishes); the rest are kept for the next run.
- State is per session (each subagent has its own): `sessions/<key>.json` plus a lock file under the state dir, so concurrent hooks of different threads never wait on each other. Waiting for a late `task_complete` happens without holding the lock. A run that cannot get its session's lock within 20 s logs it at INFO and exits. A session with no per-session file yet takes over its entry from the pre-upgrade shared `lmnr_state.json` once, so sessions running across the upgrade continue where they were instead of re-exporting.
- Known limitation: there is no background re-delivery. If export still fails after the in-run retries, the turn waits for the next `Stop` / `SubagentStop` of the same thread; a session whose last turn fails is not exported until that thread runs again.
- Trailing incomplete turns are retried briefly, then held or emitted if they already contain renderable model output.

## Development

```bash
npm install
npm test
npm run typecheck
npm run build
```

`dist/hook.cjs` is committed intentionally so Codex can run the hook with plain `node` and no install step. Rebuild and commit it whenever `src/` changes.

## License

Apache-2.0
