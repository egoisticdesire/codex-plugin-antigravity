# Codex Plugin for Google Antigravity

Unofficial Antigravity adaptation of [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) (Apache-2.0).

## Install & Update

Re-running `agy plugin install` replaces an existing installation in place while preserving your enable/disable preference:

```bash
agy plugin install https://github.com/egoisticdesire/codex-plugin-antigravity/tree/main/plugins/codex
```

To uninstall, run `agy plugin uninstall codex` or remove it via **Customizations > Plugins** in the UI.

## Components

- **MCP server (`companion`, exposed as `codex_companion`)** — `scripts/mcp-server.mjs` provides `codex_setup`, `codex_review`, `codex_adversarial_review`, `codex_task`, `codex_resume_candidate`, `codex_status`, `codex_result`, and `codex_cancel`.
- **Subagent (`codex-rescue`)**: `agents/codex-rescue.md` forwards tasks to `codex_companion` / `codex_task`.
- **Skills**: `/codex-setup`, `/codex-review`, `/codex-adversarial-review`, `/codex-rescue`, `/codex-status`, `/codex-result`, `/codex-cancel`, plus internal `codex-cli-runtime`, `codex-result-handling`, and `gpt-5-4-prompting`.
- **Hooks**: `hooks.json` configures `SessionStart` stale broker cleanup and the optional `Stop` review gate.

See the repository [README](https://github.com/egoisticdesire/codex-plugin-antigravity/blob/main/README.md), [LICENSE](./LICENSE), and [NOTICE](./NOTICE) for usage and attribution details.
