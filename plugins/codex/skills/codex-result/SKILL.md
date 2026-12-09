---
name: codex-result
description: Show the stored final output and Codex session ID for a finished Codex job in this workspace.
---

# Codex Result

Retrieve the final stored output for a finished Codex job (`[job-id]`).

## Steps

1. Call `call_mcp_tool`:
   - `ServerName`: `"codex_companion"`
   - `ToolName`: `"codex_result"`
   - `Arguments`: `{ cwd, jobId, sessionId }` (omit `jobId` to get the latest finished job). When no job ID is specified, pass `sessionId` if known to scope job selection to the current conversation.
2. Present the full output verbatim to the user. Preserve job ID, status, verdict, summary, findings, file paths, line numbers, errors, and `Codex session ID`. Preserve the `codex resume <session-id>` command when present.
