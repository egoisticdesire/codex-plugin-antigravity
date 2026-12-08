---
name: codex-adversarial-review
description: Run a steerable read-only adversarial Codex review that challenges design choices, tradeoffs, assumptions, and failure modes.
---

# Codex Adversarial Review

Run a steerable read-only adversarial review (`[--wait|--background] [--base <ref>] [--scope auto|working-tree|branch] [--model <model>] [focus ...]`) that challenges implementation approach, assumptions, tradeoffs, and edge cases.

## Core Constraints

- This skill is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make code changes.
- Preserve the user's focus text without weakening the adversarial framing.
- Return Codex's output verbatim to the user.

## Execution Mode

1. If the user passed `--wait`, set `background: false` without asking.
2. If the user passed `--background`, set `background: true` without asking.
3. Otherwise estimate change size via `run_command`:
   - Inspect `git status --short --untracked-files=all`, `git diff --shortstat --cached`, and `git diff --shortstat` (or `git diff --shortstat <base>...HEAD` when `--base` is set).
   - Recommend waiting only for tiny changes (1-2 files total); otherwise recommend background.
   - Ask once via `ask_question` with the recommended option first and suffixed with `(Recommended)`:
     - `Wait for results`
     - `Run in background`

## Invocation

Call `call_mcp_tool`:
- `ServerName`: `"codex_companion"`
- `ToolName`: `"codex_adversarial_review"`
- `Arguments`: `{ cwd, base, scope, focus, model, background }` (pass any trailing focus text in `focus`; omit unset optional fields).

If `background: false`, return the tool output verbatim. If `background: true`, return the launch output and tell the user they can check progress with `/codex-status`.
