---
name: codex-setup
description: Check whether the local Codex CLI and authentication are ready, configure the default task thread mode, or toggle the stop-time review gate.
---

# Codex Setup

Check local Codex CLI readiness and authentication, set the global default task thread mode (`--thread-mode <mark-read|unread|archive|ephemeral>`), or toggle the stop-time review gate for the current workspace.

## Steps

1. Resolve the active workspace path `cwd` (or use the user's home directory if no workspace is open) and check if the user passed `--enable-review-gate`, `--disable-review-gate`, or `--thread-mode <mode>`.
2. Call `call_mcp_tool`:
   - `ServerName`: `"codex_companion"`
   - `ToolName`: `"codex_setup"`
   - `Arguments`: `{ cwd, enableReviewGate, disableReviewGate, threadMode }` (omit false or unset flags). Pass `--thread-mode <mode>` as `threadMode` to set the default for all workspaces. Omit it to keep the current setting.
3. If the report indicates Codex is missing (`not found`) and `npm` is available:
   - Use `ask_question` once with:
     - `Install Codex (Recommended)`
     - `Skip for now`
   - If the user confirms installation, run `npm install -g @openai/codex` via `run_command` and call `codex_setup` again.
4. Present the final setup report to the user. If Codex is installed but unauthenticated, instruct the user to run `codex login` in their terminal.
