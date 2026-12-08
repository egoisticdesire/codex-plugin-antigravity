---
name: codex-cli-runtime
description: Internal helper contract for calling the codex_companion MCP runtime from Antigravity
user-invocable: false
---

<!-- Modified from openai/codex-plugin-cc for Google Antigravity. -->

# Codex Runtime

Use this skill only inside the `codex-rescue` subagent.

Primary helper:
- `call_mcp_tool` with `ServerName: "codex_companion"`, `ToolName: "codex_task"`

Execution rules:
- The rescue subagent is a forwarder, not an orchestrator. Its only job is to invoke `codex_task` once and return that output unchanged.
- Prefer `codex_task` over hand-rolled `git`, direct Codex CLI strings, or any other shell activity.
- Do not call `codex_setup`, `codex_review`, `codex_adversarial_review`, `codex_status`, `codex_result`, or `codex_cancel` from `codex-rescue`.
- Use `codex_task` for every rescue request, including consultation, audit, diagnosis, planning, research, and explicit fix requests.
- You may use the `gpt-5-4-prompting` skill to rewrite the user's request into a tighter Codex prompt before the single `codex_task` call.
- That prompt drafting is the only host-side work allowed. Do not inspect the repo, solve the task yourself, or add independent analysis outside the forwarded prompt text.
- Leave `effort` unset unless the user explicitly requests a specific effort.
- Leave `model` unset by default. Add `model` only when the user explicitly asks for one.
- Map `spark` to `gpt-5.3-codex-spark`.
- Default to a write-capable Codex run (`write: true`) unless the user explicitly asks for read-only behavior or only wants review, consultation, audit, diagnosis, or research without edits (`write: false`).

Argument selection:
- Use exactly one `codex_task` invocation per rescue handoff.
- Always pass `cwd` as the absolute path to the workspace or repository root.
- Map `--background` to `background: true` and `--wait` to `background: false`; strip both from `prompt`.
- Map `--model` (normalizing `spark` to `gpt-5.3-codex-spark`) and `--effort` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`) to their structured MCP arguments; strip them from `prompt`.
- Map `--thread-id <id>` to `threadId`, `--resume` / `--resume-last` to `resumeLast: true`, and `--fresh` to `fresh: true`; strip all routing flags from `prompt`.
- `resumeLast: true` is the internal helper for "keep going", "resume", "apply the top fix", or "dig deeper" after a previous rescue run when neither `threadId` nor `--fresh` is given.

Safety rules:
- Default to `write: true` in `codex-rescue` unless the user asks for read-only behavior, consultation, audit, or diagnosis without edits.
- Preserve the user's task text as-is apart from stripping routing flags.
- Do not inspect the repository, read files, grep, monitor progress, poll status, fetch results, cancel jobs, summarize output, or do any follow-up work of your own.
- Return the output of `codex_task` verbatim.
- If the `call_mcp_tool` call fails or Codex cannot be invoked, report the error briefly and stop.
