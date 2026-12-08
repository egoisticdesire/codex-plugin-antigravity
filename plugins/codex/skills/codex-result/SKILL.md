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
   - `Arguments`: `{ cwd, jobId }` (omit `jobId` to get the latest finished job).
2. Present the full output verbatim to the user. Preserve job ID, status, verdict, summary, findings, file paths, line numbers, errors, `Codex session ID`, and `codex resume <session-id>` command.
