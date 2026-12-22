---
name: codex-rescue
description: Delegate investigation, root-cause debugging, consultation, or an explicit fix task to the codex-rescue subagent.
---

# Codex Rescue

Delegate a debugging, investigation, consultation, or implementation task to the `codex-rescue` subagent (`[--background|--wait] [--resume|--fresh] [--thread-id <id>] [--write|--read-only] [--model <model|spark>] [--effort <none|minimal|low|medium|high|xhigh|max|ultra|persistent>] [--thread-mode <mark-read|unread|archive|ephemeral>] [task ...]`).

## Pre-Flight & Thread Selection

1. If the user did not supply a task and did not pass `--resume` or `--thread-id`, ask what Codex should investigate or work on.
2. If `--thread-mode ephemeral` is specified:
   - Reject combining it with `--resume` or `--thread-id` (`Cannot combine --thread-mode ephemeral with --resume or --thread-id. Choose mark-read, unread, or archive to resume a thread.`).
   - Otherwise skip `codex_resume_candidate` and the resume prompt.
3. Otherwise, if `--resume`, `--fresh`, or `--thread-id` is NOT specified:
   - Check for a resumable thread by calling `call_mcp_tool`:
     - `ServerName`: `"codex_companion"`
     - `ToolName`: `"codex_resume_candidate"`
     - `Arguments`: `{ cwd, sessionId }` (omit `sessionId` if unknown).
   - If no `--thread-mode` was supplied, the response reports `"defaultThreadMode": "ephemeral"`, and the user did not explicitly ask to continue or resume, skip the resume prompt and run fresh.
   - Otherwise, if the response reports `"available": true`, use `ask_question` once with two choices:
     - `Continue current Codex thread`
     - `Start a new Codex thread`
     Put `Continue current Codex thread (Recommended)` first if the user's message clearly continues previous work ("continue", "keep going", "resume", "apply the top fix", "dig deeper"); otherwise put `Start a new Codex thread (Recommended)` first.
   - Append `--resume` or `--fresh` to the forwarded subagent prompt according to the answer.

## Subagent Delegation

Invoke `invoke_subagent`:
- `TypeName`: `"codex-rescue"`
- `Role`: `"Codex Rescue Delegate"`
- `Prompt`: Include `cwd: <absolute workspace path>`, `sessionId: <conversation id>` when known (to isolate concurrent conversations in the same workspace), the user's request, and any runtime/routing flags (`--background`, `--wait`, `--resume`, `--fresh`, `--thread-id <id>`, `--write` or `--read-only`, `--model <name>`, `--effort <level>`, `--thread-mode <mode>`). Leave `--model`, `--effort`, and `--thread-mode` unset unless explicitly requested. Forward `--thread-mode <mode>` for this run. If the user requests a mode for a series, forward it on every run in that series. For `ephemeral`, skip resume selection and reject explicit resume flags.

## Output Rules

- Return the output from `codex-rescue` verbatim (preserving `Codex session ID` when present).
- Do not implement a substitute answer yourself if Codex fails or is not configured; report the error and direct the user to `/codex-setup` if setup/auth is missing.
