---
name: codex-status
description: Show active and recent Codex jobs for this workspace, including stop-review-gate status and per-job progress.
---

# Codex Status

Inspect running and recent Codex companion jobs (`[job-id] [--wait] [--timeout-ms <ms>] [--all]`).

## Steps

1. Parse optional `jobId`, `all` (`--all`), `wait` (`--wait`), and `timeoutMs` (`--timeout-ms <ms>`) from the request.
2. Call `call_mcp_tool`:
   - `ServerName`: `"codex_companion"`
   - `ToolName`: `"codex_status"`
   - `Arguments`: `{ cwd, jobId, all, wait, timeoutMs, sessionId }` (omit unset optional fields). When no job ID is specified, pass `sessionId` if known to scope job selection to the current conversation.
3. Output rules:
   - If no `jobId` was passed, present the returned status report cleanly (keeping the Markdown job table and summary fields intact).
   - If a `jobId` was passed, present the full command output without summarizing or condensing it.
