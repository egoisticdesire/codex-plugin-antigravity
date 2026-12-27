// Modified from openai/codex-plugin-cc for Google Antigravity.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "../plugins/codex/scripts/lib/args.mjs";
import { run, withEnvPath } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");

/** Reads a plugin file relative to plugins/codex with normalized LF line endings. */
function read(relativePath) {
  return fs.readFileSync(path.join(PLUGIN_ROOT, relativePath), "utf8").replace(/\r\n/g, "\n");
}

test("Antigravity plugin manifest, mcp_config, and hooks are present without Claude-only folders", () => {
  assert.equal(fs.existsSync(path.join(ROOT, ".claude-plugin")), false);
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, ".claude-plugin")), false);
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, "commands")), false);
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, "hooks")), false);

  const manifest = JSON.parse(read("plugin.json"));
  assert.equal(manifest.name, "codex");
  assert.equal(manifest.displayName, "Codex");
  assert.equal(manifest.logo, "assets/logo.svg");
  assert.equal(manifest.homepage, "https://github.com/egoisticdesire/codex-plugin-antigravity");
  assert.equal(manifest.repository, "https://github.com/egoisticdesire/codex-plugin-antigravity");
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, "assets", "logo.svg")), true);
  assert.equal(typeof manifest.version, "string");
  assert.equal(Array.isArray(manifest.suggestedPrompts), true);

  const mcpConfig = JSON.parse(read("mcp_config.json"));
  assert.equal(mcpConfig.mcpServers.companion.command, "node");
  assert.deepEqual(mcpConfig.mcpServers.companion.args, ["${PLUGIN_ROOT}/scripts/mcp-server.mjs"]);
  assert.equal(mcpConfig.mcpServers.companion.timeoutSeconds, undefined);

  const hooks = JSON.parse(read("hooks.json"));
  assert.equal(Array.isArray(hooks["codex-session-lifecycle"].SessionStart), true);
  assert.equal(Array.isArray(hooks["codex-stop-review-gate"].Stop), true);
  assert.match(hooks["codex-session-lifecycle"].SessionStart[0].command, /session-lifecycle-hook\.mjs/);
  assert.match(hooks["codex-stop-review-gate"].Stop[0].command, /stop-review-gate-hook\.mjs/);
});

test("all expected Antigravity skills are present with valid frontmatter", () => {
  const skillDirs = fs.readdirSync(path.join(PLUGIN_ROOT, "skills")).sort();
  assert.deepEqual(skillDirs, [
    "codex-adversarial-review",
    "codex-cancel",
    "codex-cli-runtime",
    "codex-prompting",
    "codex-rescue",
    "codex-result",
    "codex-result-handling",
    "codex-review",
    "codex-setup",
    "codex-status"
  ]);

  for (const skill of skillDirs) {
    const content = read(path.join("skills", skill, "SKILL.md"));
    assert.match(content, new RegExp(`^---\\nname: ${skill}\\ndescription: .+`, "m"));
  }
});

test("review and adversarial-review skills stay read-only and call codex_companion MCP", () => {
  const review = read("skills/codex-review/SKILL.md");
  assert.match(review, /ask_question/);
  assert.match(review, /review-only/i);
  assert.match(review, /ServerName.*codex_companion/);
  assert.match(review, /ToolName.*codex_review/);
  assert.match(review, /codex-adversarial-review/);

  const adversarial = read("skills/codex-adversarial-review/SKILL.md");
  assert.match(adversarial, /ask_question/);
  assert.match(adversarial, /review-only/i);
  assert.match(adversarial, /ServerName.*codex_companion/);
  assert.match(adversarial, /ToolName.*codex_adversarial_review/);
});

test("codex-rescue subagent and skill route through codex_companion codex_task", () => {
  const skill = read("skills/codex-rescue/SKILL.md");
  const agent = read("agents/codex-rescue.md");
  const runtimeSkill = read("skills/codex-cli-runtime/SKILL.md");
  const resultHandling = read("skills/codex-result-handling/SKILL.md");
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");

  assert.match(skill, /codex_resume_candidate/);
  assert.match(skill, /ask_question/);
  assert.match(skill, /invoke_subagent/);
  assert.match(skill, /TypeName.*codex-rescue/);

  assert.match(agent, /^subagent: true$/m);
  assert.match(agent, /^mainAgent: false$/m);
  assert.match(agent, /^inheritMcp: true$/m);
  assert.doesNotMatch(agent, /- call_mcp_tool/);
  assert.match(agent, /codex_companion/);
  assert.match(agent, /codex_task/);
  assert.match(agent, /codex_status/);
  assert.match(agent, /codex_result/);
  assert.match(agent, /--write/);
  assert.match(agent, /--read-only/);
  assert.match(agent, /gpt-5\.3-codex-spark/);
  assert.match(agent, /`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`/);
  assert.match(agent, /--thread-mode <mode>.*`mark-read`, `unread`, `archive`, `ephemeral`/);
  assert.match(skill, /--effort <none\|minimal\|low\|medium\|high\|xhigh\|max\|ultra\|persistent>/);
  assert.match(skill, /--thread-mode <mark-read\|unread\|archive\|ephemeral>/);

  assert.match(runtimeSkill, /codex_task/);
  assert.match(runtimeSkill, /codex_status/);
  assert.match(runtimeSkill, /`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`/);
  assert.match(runtimeSkill, /--thread-mode <mode>.*`mark-read`, `unread`, `archive`, `ephemeral`/);

  const setupSkill = read("skills/codex-setup/SKILL.md");
  assert.match(setupSkill, /--thread-mode <mark-read\|unread\|archive\|ephemeral>/);
  assert.match(setupSkill, /threadMode/);
  assert.match(readme, /\/codex-setup --thread-mode <mode>/);
  assert.match(readme, /\/codex-rescue --thread-mode <mode>/);

  const helpResult = run("node", [path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs"), "--help"], {
    cwd: ROOT
  });
  assert.equal(helpResult.status, 0, helpResult.stderr);
  assert.match(helpResult.stdout, /setup.*--thread-mode <mark-read\|unread\|archive\|ephemeral>/);
  assert.match(helpResult.stdout, /--effort <none\|minimal\|low\|medium\|high\|xhigh\|max\|ultra\|persistent>/);
  assert.match(helpResult.stdout, /task.*--thread-mode <mark-read\|unread\|archive\|ephemeral>/);
  assert.match(resultHandling, /\/codex-setup/);
  for (const skillName of [
    "codex-review",
    "codex-adversarial-review",
    "codex-status",
    "codex-result",
    "codex-cancel"
  ]) {
    assert.match(read(path.join("skills", skillName, "SKILL.md")), /sessionId/);
  }
  assert.match(readme, /codex-plugin-antigravity/);
  assert.match(readme, /\/codex-rescue/);
  assert.match(readme, /\/codex-review/);
  assert.match(readme, /\/codex-adversarial-review/);
  assert.match(readme, /\/codex-setup/);
  assert.match(readme, /\/codex-status/);
  assert.match(readme, /\/codex-result/);
  assert.match(readme, /\/codex-cancel/);
});

test("parseArgs preserves embedded equals signs in --flag=value options", () => {
  const parsed = parseArgs(["--prompt=a=b=c", "--model=gpt-6.2-sol=preview", "positional-arg"], {
    valueOptions: ["prompt", "model"]
  });
  assert.equal(parsed.options.prompt, "a=b=c");
  assert.equal(parsed.options.model, "gpt-6.2-sol=preview");
  assert.deepEqual(parsed.positionals, ["positional-arg"]);
});

test("splitRawArgumentString preserves Windows backslashes and normalizeArgv keeps dashed prose intact", () => {
  assert.deepEqual(splitRawArgumentString('--cwd "C:\\Work Folder\\repo" C:\\Users\\me'), [
    "--cwd",
    "C:\\Work Folder\\repo",
    "C:\\Users\\me"
  ]);
  assert.deepEqual(splitRawArgumentString("--prompt 'a\\b\\c'"), ["--prompt", "a\\b\\c"]);

  const companionScript = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");
  const dryRun = run(process.execPath, [companionScript, "unknown-subcmd"], { cwd: ROOT });
  assert.notEqual(dryRun.status, 0);

  // A single-argument prompt starting with "- " must not be split into --write flags.
  const reviewSubcmd = run(
    process.execPath,
    [companionScript, "task", "- explain why --write failed and inspect readme"],
    { cwd: ROOT, env: withEnvPath("") }
  );
  assert.notEqual(reviewSubcmd.status, 0);
  assert.doesNotMatch(reviewSubcmd.stderr, /Provide a prompt/i);
});
