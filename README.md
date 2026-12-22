# Codex plugin for Google Antigravity (`codex-plugin-antigravity`)

> Unofficial community adaptation of [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) for Google Antigravity (Apache-2.0).

Use OpenAI's local Codex CLI from inside Google Antigravity to run code reviews, adversarial challenge reviews, second-opinion consultations, or delegate debugging and coding tasks to the `codex-rescue` subagent.

## What You Get

- **MCP Runtime (`codex_companion`)**: zero-dependency local stdio MCP server wrapping `codex app-server` with concurrent status/cancel support and explicit `threadId` continuation.
- **Native Antigravity Subagent (`codex-rescue`)**: delegates coding, debugging, consultation, or audit tasks to Codex via `codex_task`.
- **Skills (`/<skill-name>`)**:
  - `/codex-setup` — verify Codex CLI & auth readiness, or toggle the stop-time review gate.
  - `/codex-review` — read-only native Codex code review on working-tree changes or `--base <ref>`.
  - `/codex-adversarial-review` — steerable challenge review questioning design tradeoffs, assumptions, and failure modes.
  - `/codex-rescue` — delegate investigation, consultation, or fixes to the `codex-rescue` subagent.
  - `/codex-status` — inspect active/recent Codex jobs for the workspace.
  - `/codex-result` — fetch the stored final output for a finished job, including the `codex resume <session-id>` command for resumable tasks.
  - `/codex-cancel` — cancel an active background Codex job.
- **Lifecycle Hooks (`hooks.json`)**: `SessionStart` stale broker cleanup and optional `Stop` review gate.

## Requirements

- **Google Antigravity 1.5.3 or later** is required for consistent sharing of `PLUGIN_DATA` between plugin MCP servers and hooks.
- **Node.js 20 or later**
- **Codex CLI (`@openai/codex`)** installed and authenticated (`codex login` with ChatGPT subscription or OpenAI API key, or a configured custom provider in `~/.codex/config.toml`).

## Install in Antigravity

Install directly from GitHub in one command:

```bash
agy plugin install https://github.com/egoisticdesire/codex-plugin-antigravity/tree/main/plugins/codex
```

Then run `/codex-setup` in Antigravity (or check readiness via `codex_setup`) to verify your local Codex CLI and auth status. No plugin reload command is required — Antigravity loads installed plugins automatically on the next turn.

### Update & Uninstall

Re-running the install command replaces an existing installation in place while preserving your enable/disable preference:

```bash
agy plugin install https://github.com/egoisticdesire/codex-plugin-antigravity/tree/main/plugins/codex
```

To remove the plugin completely, use the Antigravity CLI or **Customizations > Plugins** in the UI:

```bash
agy plugin uninstall codex
```

### Local Development Install

If you are developing against a local clone:

```bash
agy plugin validate --strict ./plugins/codex
agy plugin install ./plugins/codex
```

You can also symlink `./plugins/codex` into `~/.gemini/config/plugins/codex` and manage it in the Antigravity UI (**Customizations > Plugins**).

## Typical Flows

### Review Before Shipping

```text
/codex-review
/codex-review --base main
/codex-review --background
```

### Adversarial Design Review

```text
/codex-adversarial-review --base main challenge whether this retry and caching design is safe
```

### Delegate Work or Consult Codex

```text
/codex-rescue investigate why the unit tests fail
/codex-rescue --model gpt-5.4-mini --effort medium diagnose the flaky test
/codex-rescue --model spark fix the lint error quickly
/codex-rescue --resume apply the recommended fix
```

**Model defaults & notes:**

- By default, Codex uses the model and reasoning effort configured in `~/.codex/config.toml` or the project's `.codex/config.toml`. Use `--model` to override the configured model, for example `--model gpt-5.4`.
- `spark` maps to `gpt-5.3-codex-spark`.
- The bundled `gpt-5-4-prompting` skill is only the static upstream XML-prompting guide (kept under its original name for clean merges with `openai/codex-plugin-cc`) and does not pin or restrict the Codex model.

### Background Job Control

```text
/codex-status
/codex-result
/codex-cancel
```

### Task Thread Mode

Use `/codex-setup --thread-mode <mode>` to set the default for all workspaces, or `/codex-rescue --thread-mode <mode>` to override it for one run. The modes are `mark-read` (default), `unread`, `archive`, and `ephemeral`. Archived tasks can be resumed through the plugin. Ephemeral tasks cannot be resumed.

```text
/codex-setup --thread-mode mark-read
/codex-setup --thread-mode archive
/codex-rescue --thread-mode ephemeral check this stack trace
```

### Stop-Time Review Gate (Optional)

```text
/codex-setup --enable-review-gate
/codex-setup --disable-review-gate
```

When enabled, the `Stop` hook runs a fresh Codex stop-gate review on eligible turns (when `terminationReason` is `NO_TOOL_CALL` or absent) and returns `{"decision": "continue", ...}` if blocking issues are found (guarded against loops via `terminationReason` and `continuationActive`).

## Differences from `openai/codex-plugin-cc`

- Antigravity plugins expose MCP tools (`codex_companion`), `skills/`, `agents/`, and root `hooks.json` instead of upstream `commands/` and shell hook wrappers.
- `review --background` and `adversarial-review --background` enqueue real detached `review-worker` processes instead of relying on host shell backgrounding.
- `SessionEnd` hooks are not supported in Antigravity; the local `app-server-broker` shuts down gracefully on MCP exit or after an idle timeout (`CODEX_COMPANION_BROKER_IDLE_MS`, 15 minutes by default), and `SessionStart` cleans up stale sockets.
- Legacy external-session `transfer` is omitted because Antigravity runs native Codex subagent threads directly via MCP.

## License & Attribution

Licensed under the [Apache License, Version 2.0](./LICENSE). See [NOTICE](./NOTICE) for attribution to OpenAI's original `openai/codex-plugin-cc`.
