---
name: codex-cancel
description: Cancel an active background Codex job in this workspace.
---

# Codex Cancel

Cancel a queued or running Codex companion job (`[job-id]`).

## Steps

1. Call `call_mcp_tool`:
   - `ServerName`: `"codex_companion"`
   - `ToolName`: `"codex_cancel"`
   - `Arguments`: `{ cwd, jobId }` (omit `jobId` to cancel the sole active job in the workspace).
2. Present the cancellation report verbatim to the user.
