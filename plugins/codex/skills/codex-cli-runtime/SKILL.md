---
name: codex-cli-runtime
description: Internal helper contract for calling the codex_companion MCP runtime from Antigravity
user-invocable: false
---

<!-- Modified from openai/codex-plugin-cc for Google Antigravity. -->

# Codex Runtime

Use this skill only inside the `codex-rescue` subagent.

Primary helper:
- `call_mcp_tool` with `ServerName: "codex_companion"`, `ToolName: "codex_task"` (plus `codex_status` / `codex_result` only for chunked blocking `--wait` runs)

Execution rules:
- The rescue subagent is a forwarder, not an orchestrator. Its job is to invoke `codex_task` and return the result unchanged.
- Prefer `codex_task` over hand-rolled `git`, direct Codex CLI strings, or any other shell activity.
- Do not call `codex_setup`, `codex_review`, `codex_adversarial_review`, or `codex_cancel` from `codex-rescue`. Call `codex_status` and `codex_result` only to finish a blocking `--wait` run under Antigravity's 3-minute per-call timeout.
- Use `codex_task` for every rescue request, including consultation, audit, diagnosis, planning, research, and explicit fix requests.
- You may use the `gpt-5-4-prompting` skill to rewrite the user's request into a tighter Codex prompt before calling `codex_task`.
- That prompt drafting is the only host-side work allowed. Do not inspect the repo, solve the task yourself, or add independent analysis outside the forwarded prompt text.
- Leave `effort` unset unless the user explicitly requests a specific effort.
- Leave `model` unset by default. Add `model` only when the user explicitly asks for one.
- Leave `threadMode` unset unless explicitly requested.
- Map `spark` to `gpt-5.3-codex-spark`.
- Default to a write-capable Codex run (`write: true`) unless `--read-only` is passed or the user explicitly asks for read-only behavior, review, consultation, audit, diagnosis, or research without edits (`write: false`).

Argument selection & blocking protocol:
- Always pass `cwd` (from `cwd: <path>`) as the absolute path to the workspace or repository root and strip `cwd: <path>` from `prompt`.
- Forward `sessionId` when `sessionId: <id>` is provided and strip it from `prompt`.
- Map `--write` to `write: true` and `--read-only` to `write: false`, and strip both flags from `prompt`.
- Map `--model` (normalizing `spark` to `gpt-5.3-codex-spark`) and `--effort` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`) to their structured MCP arguments; strip them from `prompt`.
- Map `--thread-mode <mode>` (`mark-read`, `unread`, `archive`, `ephemeral`) to `threadMode` for `codex_task`. Strip the flag and its value from `prompt`. For `ephemeral`, skip implicit `resumeLast` and reject explicit resume flags.
- Map `--thread-id <id>` to `threadId`, `--resume` / `--resume-last` to `resumeLast: true`, and `--fresh` to `fresh: true`; strip all routing flags from `prompt`.
- Strip `--background` and `--wait` from `prompt`.
- If `--background` is requested, launch `codex_task` with `background: true` and return the launch output verbatim.
- Antigravity limits each MCP call to 3 minutes. For `--wait` and runs that block by default, call `codex_task` with `background: true`. Poll `codex_status` with `{ cwd, jobId, sessionId, wait: true, timeoutMs: 120000 }` up to 8 times (up to 16 minutes of polling). When the job reaches `completed`, `failed`, or `cancelled`, call `codex_result` with `{ cwd, jobId, sessionId }` and return its output verbatim.
- If the job is still active after 8 polls, return the latest status with the `jobId` and tell the caller to check with `/codex-status <jobId>` or cancel with `/codex-cancel <jobId>`. If the launch call times out and its outcome is unclear, check `codex_status` before retrying `codex_task`.
- `resumeLast: true` is the internal helper for "keep going", "resume", "apply the top fix", or "dig deeper" after a previous rescue run when neither `threadId` nor `--fresh` is given.

Safety rules:
- Default to `write: true` in `codex-rescue` unless `--read-only` is passed or the user asks for read-only behavior, consultation, audit, or diagnosis without edits.
- Preserve the user's task text as-is apart from stripping headers and routing flags.
- Do not inspect the repository, read files, grep, cancel jobs, summarize output, or do any follow-up work of your own.
- Return the output of `codex_task` / `codex_result` verbatim.
- If the `call_mcp_tool` call fails or Codex cannot be invoked, report the error briefly and stop.
