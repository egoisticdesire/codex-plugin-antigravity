---
name: codex-review
description: Run a read-only native Codex code review against local uncommitted changes or a base branch.
---

# Codex Review

Run a native read-only Codex code review against local git state (`[--wait|--background] [--base <ref>] [--scope auto|working-tree|branch] [--model <model>]`).

## Core Constraints

- This skill is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make code changes.
- Return Codex's output verbatim to the user without summarizing or rewriting findings.
- `/codex-review` maps to the built-in Codex reviewer and does not support custom focus text or staged-only/unstaged-only scopes. If the user needs custom review focus, tell them to use `/codex-adversarial-review`.

## Execution Mode

1. If the user passed `--wait`, follow the polling flow below without asking for confirmation.
2. If the user passed `--background`, set `background: true` without asking.
3. Otherwise estimate the change size first via `run_command`:
   - For working-tree or auto review: inspect `git status --short --untracked-files=all`, `git diff --shortstat --cached`, and `git diff --shortstat`.
   - For base-branch review (`--base <ref>`): inspect `git diff --shortstat <base>...HEAD`.
   - Treat untracked files/directories as reviewable work. Only conclude there is nothing to review when the relevant diff/status is completely empty.
   - Recommend waiting only for tiny changes (roughly 1-2 files total); otherwise recommend background.
   - Ask once via `ask_question` with options putting the recommended choice first and suffixed with `(Recommended)`:
     - `Wait for results`
     - `Run in background`

## Invocation

Call `call_mcp_tool`:
- `ServerName`: `"codex_companion"`
- `ToolName`: `"codex_review"`
- `Arguments`: `{ cwd, base, scope, model, background, sessionId }` (omit unset optional fields).

Include `sessionId` in every call when known to keep concurrent conversations in the same workspace isolated. For `--wait` or **Wait for results**, start the review with `background: true` to stay within Antigravity's 3-minute MCP call limit. Call `codex_status` with `{ cwd, jobId, sessionId, wait: true, timeoutMs: 120000 }` up to 8 times, stopping when the status is `completed`, `failed`, or `cancelled`. Then call `codex_result` with `{ cwd, jobId, sessionId }` and return its output verbatim. If the job is still active after 8 polls, return the latest status and `jobId`. Tell the user they can check with `/codex-status <jobId>` or cancel with `/codex-cancel <jobId>`.

If the user chose `--background` or **Run in background**, return the launch output and tell the user they can check progress with `/codex-status`.
