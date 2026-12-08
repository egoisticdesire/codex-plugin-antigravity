---
name: codex-setup
description: Check whether the local Codex CLI and authentication are ready and optionally toggle the stop-time review gate.
---

# Codex Setup

Check local Codex CLI readiness and authentication, or toggle the stop-time review gate for the current workspace.

## Steps

1. Resolve the active workspace path `cwd` (or use the user's home directory if no workspace is open) and check if the user passed `--enable-review-gate` or `--disable-review-gate`.
2. Call `call_mcp_tool`:
   - `ServerName`: `"codex_companion"`
   - `ToolName`: `"codex_setup"`
   - `Arguments`: `{ cwd, enableReviewGate, disableReviewGate }` (omit false flags).
3. If the report indicates Codex is missing (`not found`) and `npm` is available:
   - Use `ask_question` once with:
     - `Install Codex (Recommended)`
     - `Skip for now`
   - If the user confirms installation, run `npm install -g @openai/codex` via `run_command` and call `codex_setup` again.
4. Present the final setup report to the user. If Codex is installed but unauthenticated, instruct the user to run `codex login` in their terminal.
