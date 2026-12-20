# Changelog

## 1.2.0

- Added `max`, `ultra`, and `persistent` as opt-in Codex reasoning effort levels. Availability varies by model.
- Unified the reasoning effort list used by runtime validation, the `codex_task` MCP schema, CLI help, and the `codex-rescue` agent and skill instructions.

## 1.1.0 - Antigravity Release

- Adapted `openai/codex-plugin-cc` (Apache-2.0) into a native Google Antigravity plugin (`codex-plugin-antigravity`).
- Added a zero-dependency local stdio MCP server (`scripts/mcp-server.mjs`) and `mcp_config.json` exposing `codex_setup`, `codex_review`, `codex_adversarial_review`, `codex_task` (with explicit `threadId` support), `codex_resume_candidate`, `codex_status`, `codex_result`, and `codex_cancel`.
- Extracted shared runtime operations into `scripts/lib/companion-service.mjs` and added genuine detached `review-worker` support for background reviews.
- Added idle auto-shutdown to `scripts/app-server-broker.mjs` and graceful broker teardown on MCP server shutdown.
- Migrated slash commands to Antigravity skills (`/codex-setup`, `/codex-review`, `/codex-adversarial-review`, `/codex-rescue`, `/codex-status`, `/codex-result`, `/codex-cancel`) and converted `agents/codex-rescue.md` and `hooks.json` to Antigravity's native schemas.
- Hardened broker lifecycle, git filter isolation, state locks, job cancellation and timeouts, error rendering, and cross-platform Windows/macOS/Linux CI.

## 1.0.0

- Initial version of the Codex plugin for Claude Code
