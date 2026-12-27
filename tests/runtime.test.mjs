// Modified from openai/codex-plugin-cc for Google Antigravity.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { canConnectLocalSockets, initGitRepo, makeTempDir, run, withEnvPath } from "./helpers.mjs";
import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import {
  BROKER_PROTOCOL_VERSION,
  clearBrokerSession,
  createBrokerSessionDir,
  ensureBrokerSession,
  loadBrokerSession,
  saveBrokerSession,
  sendBrokerShutdown,
  spawnBrokerProcess,
  teardownBrokerSession,
  waitForBrokerEndpoint,
  withBrokerLock
} from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { findLatestTaskThread, interruptAppServerTurn } from "../plugins/codex/scripts/lib/codex.mjs";
import { cancelJob, getResult, isTrackedProcessStillSame, normalizeReasoningEffort, REASONING_EFFORT_LEVELS, reconcileStaleJobs, runTask, VALID_REASONING_EFFORTS } from "../plugins/codex/scripts/lib/companion-service.mjs";
import { readStoredJob, resolveCancelableJob, resolveResultJob } from "../plugins/codex/scripts/lib/job-control.mjs";
import { getProcessIdentity } from "../plugins/codex/scripts/lib/process.mjs";
import { listJobs, resolveStateDir, resolveStateFile, saveState, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { runTrackedJob } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "../plugins/codex/scripts/lib/workspace.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");

// Isolate global plugin state (including threadMode config) from the user's host environment.
delete process.env.PLUGIN_DATA;
delete process.env.CODEX_COMPANION_APP_SERVER_ENDPOINT;
process.env.CODEX_PLUGIN_DATA = makeTempDir();
const STOP_HOOK = path.join(PLUGIN_ROOT, "scripts", "stop-review-gate-hook.mjs");
const SESSION_HOOK = path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs");

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition.");
}

test("setup reports ready when fake codex is installed and authenticated", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: ROOT,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.match(payload.codex.detail, /advanced runtime available/);
  assert.equal(payload.sessionRuntime.mode, "direct");
});

test("setup is ready without npm when Codex is already installed and authenticated", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(binDir, "node.cmd"), `@echo off\r\n"${process.execPath}" %*\r\n`, "utf8");
  } else {
    fs.symlinkSync(process.execPath, path.join(binDir, "node"));
  }

  const result = run(process.execPath, [SCRIPT, "setup", "--json"], {
    cwd: ROOT,
    env: withEnvPath(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.npm.available, false);
  assert.equal(payload.codex.available, true);
  assert.equal(payload.auth.loggedIn, true);
});

test("setup trusts app-server API key auth even when login status alone would fail", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "api-key-account-only");

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: ROOT,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.auth.loggedIn, true);
  assert.equal(payload.auth.authMethod, "apiKey");
  assert.equal(payload.auth.source, "app-server");
  assert.match(payload.auth.detail, /API key configured \(unverified\)/);
});

test("setup is ready when the active provider does not require OpenAI login", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "provider-no-auth");

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: ROOT,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.auth.loggedIn, true);
  assert.equal(payload.auth.authMethod, null);
  assert.equal(payload.auth.source, "app-server");
  assert.match(payload.auth.detail, /configured and does not require OpenAI authentication/i);
});

test("setup treats custom providers with app-server-ready config as ready", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "env-key-provider");

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: ROOT,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.auth.loggedIn, true);
  assert.equal(payload.auth.authMethod, null);
  assert.equal(payload.auth.source, "app-server");
  assert.match(payload.auth.detail, /configured and does not require OpenAI authentication/i);
});

test("setup reports not ready when app-server config read fails", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "config-read-fails");

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: ROOT,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, false);
  assert.equal(payload.auth.loggedIn, false);
  assert.equal(payload.auth.source, "app-server");
  assert.match(payload.auth.detail, /config\/read failed for cwd/);
});

test("review renders a no-findings result from app-server review/start", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Reviewed uncommitted changes/);
  assert.match(result.stdout, /No material issues found/);
});

test("task runs when the active provider does not require OpenAI login", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "provider-no-auth");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "check auth preflight"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task/);
});

test("task runs without auth preflight so Codex can refresh an expired session", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "refreshable-auth");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "check refreshable auth"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task/);
});

test("task reports the actual Codex auth error when the run is rejected", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "auth-run-fails");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "check failed auth"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /authentication expired; run codex login/);
});

test("review accepts the quoted raw argument style for built-in base-branch review", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review", "--base main"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Reviewed changes against main/);
  assert.match(result.stdout, /No material issues found/);
});

test("adversarial review renders structured findings over app-server turn/start", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0];\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");

  const result = run("node", [SCRIPT, "adversarial-review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Missing empty-state guard/);
});

test("adversarial review accepts the same base-branch targeting as review", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0];\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");

  const result = run("node", [SCRIPT, "adversarial-review", "--base", "main"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Branch review against main|against main/i);
  assert.match(result.stdout, /Missing empty-state guard/);
});

test("adversarial review asks Codex to inspect larger diffs itself", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(repo, "src", name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "src/a.js", "src/b.js", "src/c.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "a.js"), 'export const value = "PROMPT_SELF_COLLECT_A";\n');
  fs.writeFileSync(path.join(repo, "src", "b.js"), 'export const value = "PROMPT_SELF_COLLECT_B";\n');
  fs.writeFileSync(path.join(repo, "src", "c.js"), 'export const value = "PROMPT_SELF_COLLECT_C";\n');

  const result = run("node", [SCRIPT, "adversarial-review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.match(state.lastTurnStart.prompt, /lightweight summary/i);
  assert.match(state.lastTurnStart.prompt, /read-only git commands/i);
  assert.doesNotMatch(state.lastTurnStart.prompt, /PROMPT_SELF_COLLECT_[ABC]/);
});

test("review includes reasoning output when the app server returns it", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-reasoning");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const result = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Reasoning:/);
  assert.match(result.stdout, /Reviewed the changed files and checked the likely regression paths first|Reviewed the changed files and checked the likely regression paths/i);
});

test("review logs reasoning summaries and review output to the job log", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-reasoning");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const result = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const stateDir = resolveStateDir(repo);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const log = fs.readFileSync(state.jobs[0].logFile, "utf8");
  assert.match(log, /Reasoning summary/);
  assert.match(log, /Reviewed the changed files and checked the likely regression paths/);
  assert.match(log, /Review output/);
  assert.match(log, /Reviewed uncommitted changes\./);
});

test("task --resume-last resumes the latest persisted task thread", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const firstRun = run("node", [SCRIPT, "task", "initial task"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(firstRun.status, 0, firstRun.stderr);

  const result = run("node", [SCRIPT, "task", "--resume-last", "follow up"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Resumed the prior run.\nFollow-up prompt accepted.\n");
});

test("task-resume-candidate returns the latest rescue thread from the current session", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-current",
            status: "completed",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-current",
            threadId: "thr_current",
            summary: "Investigate the flaky test",
            updatedAt: "2026-03-24T20:00:00.000Z"
          },
          {
            id: "task-other-session",
            status: "completed",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-other",
            threadId: "thr_other",
            summary: "Old rescue run",
            updatedAt: "2026-03-24T20:05:00.000Z"
          },
          {
            id: "review-current",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-current",
            threadId: "thr_review",
            summary: "Review main...HEAD",
            updatedAt: "2026-03-24T20:10:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "task-resume-candidate", "--json"], {
    cwd: workspace,
    env: {
      ...process.env,
      CODEX_COMPANION_SESSION_ID: "sess-current"
    }
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.available, true);
  assert.equal(payload.sessionId, "sess-current");
  assert.equal(payload.candidate.id, "task-current");
  assert.equal(payload.candidate.threadId, "thr_current");
});

test("task --resume-last does not resume a task from another session", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const otherEnv = {
    ...buildEnv(binDir),
    CODEX_COMPANION_SESSION_ID: "sess-other"
  };
  const currentEnv = {
    ...buildEnv(binDir),
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };

  const firstRun = run("node", [SCRIPT, "task", "initial task"], {
    cwd: repo,
    env: otherEnv
  });
  assert.equal(firstRun.status, 0, firstRun.stderr);

  const candidate = run("node", [SCRIPT, "task-resume-candidate", "--json"], {
    cwd: repo,
    env: currentEnv
  });
  assert.equal(candidate.status, 0, candidate.stderr);
  assert.equal(JSON.parse(candidate.stdout).available, false);

  const resume = run("node", [SCRIPT, "task", "--resume-last", "follow up"], {
    cwd: repo,
    env: currentEnv
  });
  assert.equal(resume.status, 1);
  assert.match(resume.stderr, /No previous Codex task thread was found for this repository\./);

  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.threadId, "thr_1");
  assert.equal(fakeState.lastTurnStart.prompt, "initial task");
});

test("task --resume-last ignores running tasks from other sessions", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const stateDir = resolveStateDir(repo);
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-other-running",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-other",
            threadId: "thr_other",
            summary: "Other session active task",
            updatedAt: "2026-03-24T20:05:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const env = {
    ...buildEnv(binDir),
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };
  const status = run("node", [SCRIPT, "status", "--json"], {
    cwd: repo,
    env
  });
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).running, []);

  const resume = run("node", [SCRIPT, "task", "--resume-last", "follow up"], {
    cwd: repo,
    env
  });
  assert.equal(resume.status, 1);
  assert.match(resume.stderr, /No previous Codex task thread was found for this repository\./);
});

test("write task output focuses on the Codex result without generic follow-up hints", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "--write", "fix the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Handled the requested task.\nTask prompt accepted.\n");
});

test("task --resume acts like --resume-last without leaking the flag into the prompt", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const firstRun = run("node", [SCRIPT, "task", "initial task"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(firstRun.status, 0, firstRun.stderr);

  const result = run("node", [SCRIPT, "task", "--resume", "follow up"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.threadId, "thr_1");
  assert.equal(fakeState.lastTurnStart.prompt, "follow up");
});

test("task --fresh is treated as routing control and does not leak into the prompt", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "--fresh", "diagnose the flaky test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.prompt, "diagnose the flaky test");
});

test("task forwards model selection and reasoning effort to app-server turn/start", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "--model", "spark", "--effort", "low", "diagnose the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.model, "gpt-5.3-codex-spark");
  assert.equal(fakeState.lastTurnStart.effort, "low");
});

test("reasoning effort levels accept max, ultra, and persistent and forward max to app-server", () => {
  assert.deepEqual(REASONING_EFFORT_LEVELS, [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent"
  ]);
  assert.equal(VALID_REASONING_EFFORTS instanceof Set, true);
  assert.deepEqual([...VALID_REASONING_EFFORTS], REASONING_EFFORT_LEVELS);
  assert.equal(normalizeReasoningEffort(null), null);
  assert.equal(normalizeReasoningEffort(undefined), null);
  assert.equal(normalizeReasoningEffort(""), null);
  assert.equal(normalizeReasoningEffort("   "), null);
  assert.equal(normalizeReasoningEffort(" MAX "), "max");
  assert.equal(normalizeReasoningEffort("ultra"), "ultra");
  assert.equal(normalizeReasoningEffort("persistent"), "persistent");
  assert.throws(
    () => normalizeReasoningEffort("turbo"),
    /Unsupported reasoning effort "turbo"\. Use one of: none, minimal, low, medium, high, xhigh, max, ultra, persistent\./
  );

  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const defaultResult = run("node", [SCRIPT, "task", "investigate default effort"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(defaultResult.status, 0, defaultResult.stderr);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).lastTurnStart.effort, null);

  const result = run("node", [SCRIPT, "task", "--fresh", "--effort", "max", "investigate deep regression"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.effort, "max");
});

test("task logs reasoning summaries and assistant messages to the job log", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-reasoning");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "investigate the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const stateDir = resolveStateDir(repo);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const log = fs.readFileSync(state.jobs[0].logFile, "utf8");
  assert.match(log, /Reasoning summary/);
  assert.match(log, /Inspected the prompt, gathered evidence, and checked the highest-risk paths first/);
  assert.match(log, /Assistant message/);
  assert.match(log, /Handled the requested task/);
});

test("task logs subagent reasoning and messages with a subagent prefix", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-subagent");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const stateDir = resolveStateDir(repo);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const log = fs.readFileSync(state.jobs[0].logFile, "utf8");
  assert.match(log, /Starting subagent design-challenger via collaboration tool: wait\./);
  assert.match(log, /Subagent design-challenger reasoning:/);
  assert.match(log, /Questioned the retry strategy and the cache invalidation boundaries\./);
  assert.match(log, /Subagent design-challenger:/);
  assert.match(
    log,
    /The design assumes retries are harmless, but they can duplicate side effects without stronger idempotency guarantees\./
  );
});

test("task waits for the main thread to complete before returning the final result", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-subagent");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Handled the requested task.\nTask prompt accepted.\n");
});

test("task ignores later subagent messages when choosing the final returned output", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-late-subagent-message");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Handled the requested task.\nTask prompt accepted.\n");
});

test("task can finish after subagent work even if the parent turn/completed event is missing", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-subagent-no-main-turn-completed");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Handled the requested task.\nTask prompt accepted.\n");
});

test("task using the shared broker still completes when Codex spawns subagents", async (t) => {
  if (!(await canConnectLocalSockets())) {
    t.skip("local Unix socket connect blocked by sandbox (EPERM)");
    return;
  }
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-subagent");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const env = buildEnv(binDir);
  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env
  });
  assert.equal(review.status, 0, review.stderr);

  assert.notEqual(loadBrokerSession(repo), null);

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Handled the requested task.\nTask prompt accepted.\n");
});

test("task --background enqueues a detached worker and exposes per-job status", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "slow-task");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "investigate the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  assert.equal(launchPayload.status, "queued");
  assert.match(launchPayload.jobId, /^task-/);

  const waitedStatus = run(
    "node",
    [SCRIPT, "status", launchPayload.jobId, "--wait", "--timeout-ms", "15000", "--json"],
    {
      cwd: repo,
      env: buildEnv(binDir)
    }
  );

  assert.equal(waitedStatus.status, 0, waitedStatus.stderr);
  const waitedPayload = JSON.parse(waitedStatus.stdout);
  assert.equal(waitedPayload.job.id, launchPayload.jobId);
  assert.equal(waitedPayload.job.status, "completed");

  const resultPayload = await waitFor(() => {
    const result = run("node", [SCRIPT, "result", launchPayload.jobId, "--json"], {
      cwd: repo,
      env: buildEnv(binDir)
    });
    if (result.status !== 0) {
      return null;
    }
    return JSON.parse(result.stdout);
  });

  assert.equal(resultPayload.job.id, launchPayload.jobId);
  assert.equal(resultPayload.job.status, "completed");
  assert.match(resultPayload.storedJob.rendered, /Handled the requested task/);
});

test("review rejects focus text because it is native-review only", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const result = run("node", [SCRIPT, "review", "--scope working-tree focus on auth"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status > 0, true);
  assert.match(result.stderr, /does not support custom focus text/i);
  assert.match(result.stderr, /\/codex-adversarial-review focus on auth/i);
});

test("review rejects staged-only scope because it is native-review only", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  run("git", ["add", "README.md"], { cwd: repo });

  const result = run("node", [SCRIPT, "review", "--scope", "staged"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status > 0, true);
  assert.match(result.stderr, /Unsupported review scope "staged"/i);
  assert.match(result.stderr, /Use one of: auto, working-tree, branch, or pass --base <ref>/i);
});

test("adversarial review rejects staged-only scope to match review target selection", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  run("git", ["add", "README.md"], { cwd: repo });

  const result = run("node", [SCRIPT, "adversarial-review", "--scope", "staged"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status > 0, true);
  assert.match(result.stderr, /Unsupported review scope "staged"/i);
  assert.match(result.stderr, /Use one of: auto, working-tree, branch, or pass --base <ref>/i);
});

test("review --background enqueues a detached review-worker and tracks completion", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const launched = run("node", [SCRIPT, "review", "--background", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  assert.equal(launchPayload.status, "queued");
  assert.match(launchPayload.jobId, /^review-/);

  const waitedStatus = run(
    "node",
    [SCRIPT, "status", launchPayload.jobId, "--wait", "--timeout-ms", "15000", "--json"],
    {
      cwd: repo,
      env: buildEnv(binDir)
    }
  );
  assert.equal(waitedStatus.status, 0, waitedStatus.stderr);
  assert.equal(JSON.parse(waitedStatus.stdout).job.status, "completed");

  const resultPayload = await waitFor(() => {
    const result = run("node", [SCRIPT, "result", launchPayload.jobId, "--json"], {
      cwd: repo,
      env: buildEnv(binDir)
    });
    return result.status === 0 ? JSON.parse(result.stdout) : null;
  });
  assert.equal(resultPayload.storedJob.result.review, "Review");
  assert.match(resultPayload.storedJob.result.codex.stdout, /No material issues found/);

  const status = run("node", [SCRIPT, "status"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /# Codex Status/);
  assert.match(status.stdout, /Codex Review/);
  assert.match(status.stdout, /completed/);
});

test("status shows phases, hints, and the latest finished job", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "review-live.log");
  fs.writeFileSync(
    logFile,
    [
      "[2026-03-18T15:30:00.000Z] Starting Codex Review.",
      "[2026-03-18T15:30:01.000Z] Thread ready (thr_1).",
      "[2026-03-18T15:30:02.000Z] Turn started (turn_1).",
      "[2026-03-18T15:30:03.000Z] Reviewer started: current changes"
    ].join("\n"),
    "utf8"
  );

  const finishedJobFile = path.join(jobsDir, "review-done.json");
  fs.writeFileSync(
    finishedJobFile,
    JSON.stringify(
      {
        id: "review-done",
        status: "completed",
        title: "Codex Review",
        rendered: "# Codex Review\n\nReviewed uncommitted changes.\nNo material issues found.\n"
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-live",
            kind: "review",
            kindLabel: "review",
            status: "running",
            title: "Codex Review",
            jobClass: "review",
            phase: "reviewing",
            threadId: "thr_1",
            summary: "Review working tree diff",
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:30:03.000Z"
          },
          {
            id: "review-done",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            threadId: "thr_done",
            summary: "Review main...HEAD",
            createdAt: "2026-03-18T15:10:00.000Z",
            startedAt: "2026-03-18T15:10:05.000Z",
            completedAt: "2026-03-18T15:11:10.000Z",
            updatedAt: "2026-03-18T15:11:10.000Z"
          },
          {
            id: "task-done",
            status: "completed",
            kindLabel: "task",
            title: "Codex Task",
            jobClass: "task",
            resumable: true,
            threadId: "thr_task_done",
            summary: "Fix auth validation",
            createdAt: "2026-03-18T15:05:00.000Z",
            startedAt: "2026-03-18T15:05:05.000Z",
            completedAt: "2026-03-18T15:06:10.000Z",
            updatedAt: "2026-03-18T15:06:10.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status"], {
    cwd: workspace
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Active jobs:/);
  assert.match(result.stdout, /\| Job \| Kind \| Status \| Phase \| Elapsed \| Codex Session ID \| Summary \| Actions \|/);
  assert.match(result.stdout, /\| review-live \| review \| running \| reviewing \| .* \| thr_1 \| Review working tree diff \|/);
  assert.match(result.stdout, /`\/codex-status review-live`<br>`\/codex-cancel review-live`/);
  assert.match(result.stdout, /Live details:/);
  assert.match(result.stdout, /Latest finished:/);
  assert.match(result.stdout, /Progress:/);
  assert.match(result.stdout, /Session runtime: direct startup/);
  assert.match(result.stdout, /Phase: reviewing/);
  assert.match(result.stdout, /Codex session ID: thr_1/);
  assert.doesNotMatch(result.stdout, /Resume in Codex: codex resume thr_1/);
  assert.match(result.stdout, /Thread ready \(thr_1\)\./);
  assert.match(result.stdout, /Reviewer started: current changes/);
  assert.match(result.stdout, /Duration: 1m 5s/);
  assert.match(result.stdout, /Codex session ID: thr_done/);
  assert.doesNotMatch(result.stdout, /Resume in Codex: codex resume thr_done/);
  assert.match(result.stdout, /Resume in Codex: codex resume thr_task_done/);
});

test("status without a job id only shows jobs from the current session", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const currentLog = path.join(jobsDir, "review-current.log");
  const otherLog = path.join(jobsDir, "review-other.log");
  fs.writeFileSync(currentLog, "[2026-03-18T15:30:00.000Z] Reviewer started: current changes\n", "utf8");
  fs.writeFileSync(otherLog, "[2026-03-18T15:31:00.000Z] Reviewer started: old changes\n", "utf8");

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-current",
            kind: "review",
            kindLabel: "review",
            status: "running",
            title: "Codex Review",
            jobClass: "review",
            phase: "reviewing",
            sessionId: "sess-current",
            threadId: "thr_current",
            summary: "Current session review",
            logFile: currentLog,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:30:00.000Z"
          },
          {
            id: "review-other",
            kind: "review",
            kindLabel: "review",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-other",
            threadId: "thr_other",
            summary: "Previous session review",
            createdAt: "2026-03-18T15:20:00.000Z",
            startedAt: "2026-03-18T15:20:05.000Z",
            completedAt: "2026-03-18T15:21:00.000Z",
            updatedAt: "2026-03-18T15:21:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status"], {
    cwd: workspace,
    env: {
      ...process.env,
      CODEX_COMPANION_SESSION_ID: "sess-current"
    }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    [...new Set(result.stdout.match(/review-(?:current|other)/g) ?? [])],
    ["review-current"]
  );
});

test("status preserves adversarial review kind labels", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "review-adv.log");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Reviewer started: adversarial review\n", "utf8");

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-adv-live",
            kind: "adversarial-review",
            status: "running",
            title: "Codex Adversarial Review",
            jobClass: "review",
            phase: "reviewing",
            threadId: "thr_adv_live",
            summary: "Adversarial review current changes",
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:30:00.000Z"
          },
          {
            id: "review-adv",
            kind: "adversarial-review",
            status: "completed",
            title: "Codex Adversarial Review",
            jobClass: "review",
            threadId: "thr_adv_done",
            summary: "Adversarial review working tree diff",
            createdAt: "2026-03-18T15:10:00.000Z",
            startedAt: "2026-03-18T15:10:05.000Z",
            completedAt: "2026-03-18T15:11:10.000Z",
            updatedAt: "2026-03-18T15:11:10.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status"], {
    cwd: workspace
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| review-adv-live \| adversarial-review \| running \| reviewing \|/);
  assert.match(result.stdout, /- review-adv \| completed \| adversarial-review \| Codex Adversarial Review/);
  assert.match(result.stdout, /Codex session ID: thr_adv_live/);
  assert.match(result.stdout, /Codex session ID: thr_adv_done/);
});

test("status --wait times out cleanly when a job is still active", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "task-live.log");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Starting Codex Task.\n", "utf8");
  fs.writeFileSync(
    path.join(jobsDir, "task-live.json"),
    JSON.stringify(
      {
        id: "task-live",
        status: "running",
        title: "Codex Task",
        logFile
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-live",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            summary: "Investigate flaky test",
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            startedAt: "2026-03-18T15:30:01.000Z",
            updatedAt: "2026-03-18T15:30:02.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status", "task-live", "--wait", "--timeout-ms", "25", "--json"], {
    cwd: workspace
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.job.id, "task-live");
  assert.equal(payload.job.status, "running");
  assert.equal(payload.waitTimedOut, true);
});

test("result returns the stored output for the latest finished job by default", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  fs.writeFileSync(
    path.join(jobsDir, "review-finished.json"),
    JSON.stringify(
      {
        id: "review-finished",
        status: "completed",
        title: "Codex Review",
        rendered: "# Codex Review\n\nReviewed uncommitted changes.\nNo material issues found.\n",
        result: {
          codex: {
            stdout: "Reviewed uncommitted changes.\nNo material issues found."
          }
        },
        threadId: "thr_review_finished"
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-finished",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            threadId: "thr_review_finished",
            summary: "Review working tree diff",
            createdAt: "2026-03-18T15:00:00.000Z",
            updatedAt: "2026-03-18T15:01:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "result"], {
    cwd: workspace
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Reviewed uncommitted changes.\nNo material issues found.\n\nCodex session ID: thr_review_finished\n"
  );
});

test("result without a job id prefers the latest finished job from the current session", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  fs.writeFileSync(
    path.join(jobsDir, "review-current.json"),
    JSON.stringify(
      {
        id: "review-current",
        status: "completed",
        title: "Codex Review",
        threadId: "thr_current",
        result: {
          codex: {
            stdout: "Current session output."
          }
        }
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(jobsDir, "review-other.json"),
    JSON.stringify(
      {
        id: "review-other",
        status: "completed",
        title: "Codex Review",
        threadId: "thr_other",
        result: {
          codex: {
            stdout: "Old session output."
          }
        }
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-current",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-current",
            threadId: "thr_current",
            summary: "Current session review",
            createdAt: "2026-03-18T15:10:00.000Z",
            updatedAt: "2026-03-18T15:11:00.000Z"
          },
          {
            id: "review-other",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-other",
            threadId: "thr_other",
            summary: "Old session review",
            createdAt: "2026-03-18T15:20:00.000Z",
            updatedAt: "2026-03-18T15:21:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "result"], {
    cwd: workspace,
    env: {
      ...process.env,
      CODEX_COMPANION_SESSION_ID: "sess-current"
    }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Current session output.\n\nCodex session ID: thr_current\n"
  );
});

test("result for a finished write-capable task returns the raw Codex final response", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const taskRun = run("node", [SCRIPT, "task", "--write", "fix the flaky integration test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(taskRun.status, 0, taskRun.stderr);

  const result = run("node", [SCRIPT, "result"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Handled the requested task\.\nTask prompt accepted\.\n/);
  assert.match(result.stdout, /Codex session ID: thr_[a-z0-9]+/i);
  assert.match(result.stdout, /Resume in Codex: codex resume thr_[a-z0-9]+/i);
});

test("cancel stops an active background job and marks it cancelled", async (t) => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: workspace,
    detached: true,
    stdio: "ignore"
  });
  sleeper.unref();

  t.after(() => {
    try {
      process.kill(-sleeper.pid, "SIGTERM");
    } catch {
      try {
        process.kill(sleeper.pid, "SIGTERM");
      } catch {
        // Ignore missing process.
      }
    }
  });

  const logFile = path.join(jobsDir, "task-live.log");
  const jobFile = path.join(jobsDir, "task-live.json");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Starting Codex Task.\n", "utf8");
  fs.writeFileSync(
    jobFile,
    JSON.stringify(
      {
        id: "task-live",
        status: "running",
        title: "Codex Task",
        logFile
      },
      null,
      2
    ),
    "utf8"
  );
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-live",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            summary: "Investigate flaky test",
            pid: sleeper.pid,
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            startedAt: "2026-03-18T15:30:01.000Z",
            updatedAt: "2026-03-18T15:30:02.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const cancelResult = run("node", [SCRIPT, "cancel", "task-live", "--json"], {
    cwd: workspace
  });

  assert.equal(cancelResult.status, 0, cancelResult.stderr);
  assert.equal(JSON.parse(cancelResult.stdout).status, "cancelled");

  await waitFor(() => {
    try {
      process.kill(sleeper.pid, 0);
      return false;
    } catch (error) {
      return error?.code === "ESRCH";
    }
  });

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const cancelled = state.jobs.find((job) => job.id === "task-live");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.pid, null);

  const stored = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  assert.equal(stored.status, "cancelled");
  assert.match(fs.readFileSync(logFile, "utf8"), /Cancelled by user/);
});

test("cancel without a job id ignores active jobs from other sessions", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "task-other.log");
  fs.writeFileSync(logFile, "", "utf8");
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-other",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-other",
            summary: "Other session run",
            updatedAt: "2026-03-24T20:05:00.000Z",
            logFile
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const env = {
    ...process.env,
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };
  const status = run("node", [SCRIPT, "status", "--json"], {
    cwd: workspace,
    env
  });
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).running, []);

  const cancel = run("node", [SCRIPT, "cancel", "--json"], {
    cwd: workspace,
    env
  });
  assert.equal(cancel.status, 1);
  assert.match(cancel.stderr, /No active Codex jobs to cancel for this session\./);

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.jobs[0].status, "running");
});

test("cancel with a job id can still target an active job from another session", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "task-other.log");
  fs.writeFileSync(logFile, "", "utf8");
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-other",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-other",
            summary: "Other session run",
            updatedAt: "2026-03-24T20:05:00.000Z",
            logFile
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const env = {
    ...process.env,
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };
  const cancel = run("node", [SCRIPT, "cancel", "task-other", "--json"], {
    cwd: workspace,
    env
  });
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.equal(JSON.parse(cancel.stdout).jobId, "task-other");

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.jobs[0].status, "cancelled");
});

test("cancel sends turn interrupt to the shared app-server before killing a brokered task", async (t) => {
  if (!(await canConnectLocalSockets())) {
    t.skip("local Unix socket connect blocked by sandbox (EPERM)");
    return;
  }
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir, "interruptible-slow-task");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const env = buildEnv(binDir);
  const launched = run("node", [SCRIPT, "task", "--background", "--json", "investigate the flaky worker timeout"], {
    cwd: repo,
    env
  });

  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  const jobId = launchPayload.jobId;
  assert.ok(jobId);

  const stateDir = resolveStateDir(repo);
  const runningJob = await waitFor(() => {
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
    const job = state.jobs.find((candidate) => candidate.id === jobId);
    if (job?.status === "running" && job.threadId && job.turnId) {
      return job;
    }
    return null;
  }, { timeoutMs: 15000 });

  const cancelResult = run("node", [SCRIPT, "cancel", jobId, "--json"], {
    cwd: repo,
    env
  });

  assert.equal(cancelResult.status, 0, cancelResult.stderr);
  const cancelPayload = JSON.parse(cancelResult.stdout);
  assert.equal(cancelPayload.status, "cancelled");
  assert.equal(cancelPayload.turnInterruptAttempted, true);
  assert.equal(cancelPayload.turnInterrupted, true);

  await waitFor(() => {
    const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
    return fakeState.lastInterrupt ?? null;
  });

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.deepEqual(fakeState.lastInterrupt, {
    threadId: runningJob.threadId,
    turnId: runningJob.turnId
  });

  const cleanup = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      cwd: repo
    })
  });
  assert.equal(cleanup.status, 0, cleanup.stderr);
});

test("session end fully cleans up jobs for the ending session", async (t) => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const stateDir = resolveStateDir(repo);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const completedLog = path.join(jobsDir, "completed.log");
  const runningLog = path.join(jobsDir, "running.log");
  const otherSessionLog = path.join(jobsDir, "other.log");
  const completedJobFile = path.join(jobsDir, "review-completed.json");
  const runningJobFile = path.join(jobsDir, "review-running.json");
  const otherJobFile = path.join(jobsDir, "review-other.json");
  fs.writeFileSync(completedLog, "completed\n", "utf8");
  fs.writeFileSync(runningLog, "running\n", "utf8");
  fs.writeFileSync(otherSessionLog, "other\n", "utf8");
  fs.writeFileSync(completedJobFile, JSON.stringify({ id: "review-completed" }, null, 2), "utf8");
  fs.writeFileSync(otherJobFile, JSON.stringify({ id: "review-other" }, null, 2), "utf8");

  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: repo,
    detached: true,
    stdio: "ignore"
  });
  sleeper.unref();
  fs.writeFileSync(runningJobFile, JSON.stringify({ id: "review-running" }, null, 2), "utf8");

  t.after(() => {
    try {
      process.kill(-sleeper.pid, "SIGTERM");
    } catch {
      try {
        process.kill(sleeper.pid, "SIGTERM");
      } catch {
        // Ignore missing process.
      }
    }
  });

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-completed",
            status: "completed",
            title: "Codex Review",
            sessionId: "sess-current",
            logFile: completedLog,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:31:00.000Z"
          },
          {
            id: "review-running",
            status: "running",
            title: "Codex Review",
            sessionId: "sess-current",
            pid: sleeper.pid,
            logFile: runningLog,
            createdAt: "2026-03-18T15:32:00.000Z",
            updatedAt: "2026-03-18T15:33:00.000Z"
          },
          {
            id: "review-other",
            status: "completed",
            title: "Codex Review",
            sessionId: "sess-other",
            logFile: otherSessionLog,
            createdAt: "2026-03-18T15:34:00.000Z",
            updatedAt: "2026-03-18T15:35:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env: {
      ...process.env,
      CODEX_COMPANION_SESSION_ID: "sess-current"
    },
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      session_id: "sess-current",
      cwd: repo
    })
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(otherSessionLog), true);
  assert.equal(fs.existsSync(otherJobFile), true);
  assert.deepEqual(
    fs.readdirSync(path.dirname(otherJobFile)).sort(),
    [path.basename(otherJobFile), path.basename(otherSessionLog)].sort()
  );

  await waitFor(() => {
    try {
      process.kill(sleeper.pid, 0);
      return false;
    } catch (error) {
      return error?.code === "ESRCH";
    }
  });

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.deepEqual(state.jobs.map((job) => job.id), ["review-other"]);
  const otherJob = state.jobs[0];
  assert.equal(otherJob.logFile, otherSessionLog);
});

test("stop hook runs a stop-time review task and blocks on findings when the review gate is enabled", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);
  const setupPayload = JSON.parse(setup.stdout);
  assert.equal(setupPayload.reviewGateEnabled, true);

  const taskResult = run("node", [SCRIPT, "task", "--write", "fix the issue"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(taskResult.status, 0, taskResult.stderr);

  const blocked = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({
      cwd: repo,
      session_id: "sess-stop-review",
      last_assistant_message: "I completed the refactor and updated the retry logic."
    })
  });
  assert.equal(blocked.status, 0, blocked.stderr);
  const blockedPayload = JSON.parse(blocked.stdout);
  assert.equal(blockedPayload.decision, "continue");
  assert.match(blockedPayload.reason, /Codex stop-time review found issues that still need fixes/i);
  assert.match(blockedPayload.reason, /Missing empty-state guard/i);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.match(fakeState.lastTurnStart.prompt, /<task>/i);
  assert.match(fakeState.lastTurnStart.prompt, /<compact_output_contract>/i);
  assert.match(fakeState.lastTurnStart.prompt, /Only review the work from the previous agent turn/i);
  assert.match(fakeState.lastTurnStart.prompt, /I completed the refactor and updated the retry logic\./);

  const status = run("node", [SCRIPT, "status"], {
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      CODEX_COMPANION_SESSION_ID: "sess-stop-review"
    }
  });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Codex Stop Gate Review/);
});

test("stop hook logs running tasks to stderr without blocking when the review gate is disabled", () => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const stateDir = resolveStateDir(repo);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const runningLog = path.join(jobsDir, "task-running.log");
  fs.writeFileSync(runningLog, "running\n", "utf8");

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: {
          stopReviewGate: false
        },
        jobs: [
          {
            id: "task-live",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-current",
            logFile: runningLog,
            createdAt: "2026-03-18T15:32:00.000Z",
            updatedAt: "2026-03-18T15:33:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const blocked = run("node", [STOP_HOOK], {
    cwd: repo,
    env: {
      ...process.env,
      CODEX_COMPANION_SESSION_ID: "sess-current"
    },
    input: JSON.stringify({ cwd: repo })
  });

  assert.equal(blocked.status, 0, blocked.stderr);
  assert.deepEqual(JSON.parse(blocked.stdout), {});
  assert.match(blocked.stderr, /Codex task task-live is still running/i);
  assert.match(blocked.stderr, /\/codex-status/i);
  assert.match(blocked.stderr, /\/codex-cancel task-live/i);
});

test("stop hook allows the stop when the review gate is enabled and the stop-time review task is clean", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "adversarial-clean");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);

  const allowed = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({ cwd: repo, session_id: "sess-stop-clean" })
  });

  assert.equal(allowed.status, 0, allowed.stderr);
  assert.deepEqual(JSON.parse(allowed.stdout), {});
});

test("stop hook does not block when Codex is unavailable even if the review gate is enabled", () => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run(process.execPath, [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo
  });
  assert.equal(setup.status, 0, setup.stderr);

  const allowed = run(process.execPath, [STOP_HOOK], {
    cwd: repo,
    env: withEnvPath(""),
    input: JSON.stringify({ cwd: repo })
  });

  assert.equal(allowed.status, 0, allowed.stderr);
  assert.deepEqual(JSON.parse(allowed.stdout), {});
  assert.match(allowed.stderr, /Codex is not set up for the review gate/i);
  assert.match(allowed.stderr, /Run \/codex-setup/i);
});

test("stop hook runs the actual task when auth status looks stale", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "refreshable-auth");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);

  const allowed = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({ cwd: repo })
  });

  assert.equal(allowed.status, 0, allowed.stderr);
  assert.doesNotMatch(allowed.stderr, /Codex is not set up for the review gate/i);
  const payload = JSON.parse(allowed.stdout);
  assert.equal(payload.decision, "continue");
  assert.match(payload.reason, /Missing empty-state guard/i);
});

test("task --thread-id resumes the requested Codex thread explicitly", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const first = run("node", [SCRIPT, "task", "--json", "first thread task"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(first.status, 0, first.stderr);
  const firstThreadId = JSON.parse(first.stdout).threadId;

  const second = run("node", [SCRIPT, "task", "--fresh", "--json", "second thread task"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(second.status, 0, second.stderr);
  const secondThreadId = JSON.parse(second.stdout).threadId;
  assert.notEqual(secondThreadId, firstThreadId);

  const resumed = run("node", [SCRIPT, "task", "--thread-id", firstThreadId, "follow up on first"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(resumed.status, 0, resumed.stderr);
  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.threadId, firstThreadId);
  assert.equal(fakeState.lastTurnStart.prompt, "follow up on first");
});

test("adversarial-review --background enqueues a detached review-worker and saves structured findings", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const v = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const v = 2;\n");

  const launched = run("node", [SCRIPT, "adversarial-review", "--background", "--json", "focus on empty state"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  assert.equal(launchPayload.status, "queued");

  const waited = run("node", [SCRIPT, "status", launchPayload.jobId, "--wait", "--timeout-ms", "15000", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(waited.status, 0, waited.stderr);
  assert.equal(JSON.parse(waited.stdout).job.status, "completed");

  const result = await waitFor(() => {
    const out = run("node", [SCRIPT, "result", launchPayload.jobId], {
      cwd: repo,
      env: buildEnv(binDir)
    });
    return out.status === 0 ? out.stdout : null;
  });
  assert.match(result, /Missing empty-state guard/);
});

test("stop hook supports Antigravity camelCase fields, transcriptPath, terminationReason, and continuation guard", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);

  const transcriptPath = path.join(makeTempDir(), "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    `${JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Transcript assistant edit summary."
    })}\n`,
    "utf8"
  );

  // User interruption should skip the stop gate without invoking Codex.
  const canceled = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({
      conversationId: "conv-1",
      workspacePaths: [repo],
      transcriptPath,
      terminationReason: "USER_CANCELED",
      continuationActive: false
    })
  });
  assert.equal(canceled.status, 0, canceled.stderr);
  assert.deepEqual(JSON.parse(canceled.stdout), {});
  assert.equal(fs.existsSync(fakeStatePath), true);
  assert.equal(JSON.parse(fs.readFileSync(fakeStatePath, "utf8")).lastTurnStart, undefined);

  // Hitting the continuation limit (or null executionNum during continuation) should prevent infinite loops.
  const loopGuarded = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({
      conversationId: "conv-1",
      workspacePaths: [repo],
      transcriptPath,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: true,
      executionNum: null
    })
  });
  assert.equal(loopGuarded.status, 0, loopGuarded.stderr);
  assert.deepEqual(JSON.parse(loopGuarded.stdout), {});

  // Normal turn completion with transcriptPath should forward the assistant reply to Codex and return decision: continue.
  const checked = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({
      conversationId: "conv-1",
      workspacePaths: [repo],
      transcriptPath,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
      executionNum: 0
    })
  });
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).decision, "continue");
  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.match(fakeState.lastTurnStart.prompt, /Transcript assistant edit summary\./);

  // Stop-gate tasks must not hijack task-resume-candidate for /codex-rescue --resume.
  const candidate = run("node", [SCRIPT, "task-resume-candidate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(candidate.status, 0, candidate.stderr);
  assert.equal(JSON.parse(candidate.stdout).available, false);
});

test("session start cleans up dead stale broker state without touching live brokers", async (t) => {
  const repo = makeTempDir();
  const liveRepo = makeTempDir();
  initGitRepo(repo);
  initGitRepo(liveRepo);

  const staleDir = createBrokerSessionDir();
  t.after(() => teardownBrokerSession({ sessionDir: staleDir, pidFile: null, logFile: null }));
  saveBrokerSession(repo, {
    endpoint: createBrokerEndpoint(staleDir),
    pidFile: path.join(staleDir, "missing.pid"),
    logFile: path.join(staleDir, "missing.log")
  });

  const liveDir = createBrokerSessionDir();
  const liveEndpoint = createBrokerEndpoint(liveDir);
  const liveSocketPath = liveEndpoint.replace(/^(unix|pipe):/, "");
  const server = net.createServer((socket) => {
    socket.on("data", () => {});
  });
  await new Promise((resolve) => server.listen(liveSocketPath, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    teardownBrokerSession({ endpoint: liveEndpoint, sessionDir: liveDir, pidFile: null, logFile: null });
  });
  saveBrokerSession(liveRepo, {
    endpoint: liveEndpoint,
    sessionDir: liveDir
  });

  assert.notEqual(loadBrokerSession(repo), null);
  assert.notEqual(loadBrokerSession(liveRepo), null);

  // Keep the event loop free to handle the hook's connection to the live broker.
  const stdout = await new Promise((resolve, reject) => {
    const hook = execFile(process.execPath, [SESSION_HOOK, "SessionStart"], { cwd: repo }, (error, output) => {
      if (error) reject(error);
      else resolve(output);
    });
    hook.stdin.end(JSON.stringify({
      hookEventName: "SessionStart",
      conversationId: "conv-stale",
      workspacePaths: [repo, liveRepo]
    }));
  });
  assert.deepEqual(JSON.parse(stdout), {});
  assert.equal(loadBrokerSession(repo), null);
  assert.equal(loadBrokerSession(liveRepo)?.endpoint, liveEndpoint);
});

test("app-server-broker shuts down automatically after idle timeout and clears broker.json", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);

  const socketDir = createBrokerSessionDir();
  const endpoint = createBrokerEndpoint(socketDir);
  const pidFile = path.join(socketDir, "broker.pid");
  const brokerScript = path.join(PLUGIN_ROOT, "scripts", "app-server-broker.mjs");
  t.after(() => teardownBrokerSession({ endpoint, sessionDir: socketDir, pidFile, logFile: null }));

  saveBrokerSession(repo, {
    endpoint,
    pidFile,
    sessionDir: socketDir
  });

  const broker = spawn(
    process.execPath,
    [brokerScript, "serve", "--endpoint", endpoint, "--cwd", repo, "--pid-file", pidFile],
    {
      cwd: repo,
      env: {
        ...buildEnv(binDir),
        CODEX_COMPANION_BROKER_IDLE_MS: "200"
      },
      stdio: ["ignore", "ignore", "pipe"]
    }
  );
  let stderr = "";
  broker.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const exited = await new Promise((resolve) => {
    const timeout = setTimeout(() => {
      broker.kill("SIGKILL");
      resolve(null);
    }, 5000);
    broker.on("exit", (code) => {
      clearTimeout(timeout);
      resolve(code);
    });
  });

  assert.equal(exited, 0, stderr);
  assert.equal(fs.existsSync(pidFile), false);
  assert.equal(loadBrokerSession(repo), null);
});

test("commands lazily start and reuse one shared app-server after first use", async (t) => {
  if (!(await canConnectLocalSockets())) {
    t.skip("local Unix socket connect blocked by sandbox (EPERM)");
    return;
  }
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");

  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const env = buildEnv(binDir);

  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env
  });
  assert.equal(review.status, 0, review.stderr);

  const brokerSession = loadBrokerSession(repo);
  assert.notEqual(brokerSession, null);

  const adversarial = run("node", [SCRIPT, "adversarial-review"], {
    cwd: repo,
    env
  });
  assert.equal(adversarial.status, 0, adversarial.stderr);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.equal(fakeState.appServerStarts, 1);

  const cleanup = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      cwd: repo
    })
  });
  assert.equal(cleanup.status, 0, cleanup.stderr);
});

test("setup reuses an existing shared app-server without starting another one", async (t) => {
  if (!(await canConnectLocalSockets())) {
    t.skip("local Unix socket connect blocked by sandbox (EPERM)");
    return;
  }
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");

  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const env = buildEnv(binDir);

  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env
  });
  assert.equal(review.status, 0, review.stderr);

  const brokerSession = loadBrokerSession(repo);
  assert.notEqual(brokerSession, null);

  const setup = run("node", [SCRIPT, "setup", "--json"], {
    cwd: repo,
    env
  });
  assert.equal(setup.status, 0, setup.stderr);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.equal(fakeState.appServerStarts, 1);

  const cleanup = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      cwd: repo
    })
  });
  assert.equal(cleanup.status, 0, cleanup.stderr);
});

test("status reports shared session runtime when a lazy broker is active", async (t) => {
  if (!(await canConnectLocalSockets())) {
    t.skip("local Unix socket connect blocked by sandbox (EPERM)");
    return;
  }
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(review.status, 0, review.stderr);

  assert.notEqual(loadBrokerSession(repo), null);

  const result = run("node", [SCRIPT, "status"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Session runtime: shared session/);
});

test("setup and status honor --cwd when reading shared session runtime", async (t) => {
  const targetWorkspace = makeTempDir();
  const invocationWorkspace = makeTempDir();
  const sockDir = createBrokerSessionDir();
  const endpoint = createBrokerEndpoint(sockDir);
  const socketPath = endpoint.replace(/^(unix|pipe):/, "");
  const server = net.createServer();
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    teardownBrokerSession({ endpoint, sessionDir: sockDir, pidFile: null, logFile: null });
  });

  saveBrokerSession(targetWorkspace, {
    protocolVersion: BROKER_PROTOCOL_VERSION,
    endpoint,
    sessionDir: sockDir
  });

  const emptyBinDir = makeTempDir();
  const isolatedEnv = withEnvPath(emptyBinDir);

  const status = run(process.execPath, [SCRIPT, "status", "--cwd", targetWorkspace], {
    cwd: invocationWorkspace,
    env: isolatedEnv
  });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Session runtime: shared session/);

  const setup = run(process.execPath, [SCRIPT, "setup", "--cwd", targetWorkspace, "--json"], {
    cwd: invocationWorkspace,
    env: isolatedEnv
  });
  assert.equal(setup.status, 0, setup.stderr);
  const payload = JSON.parse(setup.stdout);
  assert.equal(payload.sessionRuntime.mode, "shared");
  assert.equal(payload.sessionRuntime.endpoint, endpoint);
});

test("setup clears stale broker.json and falls back cleanly when broker socket disappeared", (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);

  const staleDir = createBrokerSessionDir();
  t.after(() => teardownBrokerSession({ sessionDir: staleDir, pidFile: null, logFile: null }));
  saveBrokerSession(repo, {
    endpoint: createBrokerEndpoint(staleDir),
    sessionDir: staleDir
  });

  const setup = run("node", [SCRIPT, "setup", "--cwd", repo, "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);
  const payload = JSON.parse(setup.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.sessionRuntime.mode, "direct");
  assert.equal(loadBrokerSession(repo), null);
});

test("resuming a prior write task with read-only mode enforces readOnly sandboxPolicy on turn/start", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);

  const first = run("node", [SCRIPT, "task", "--write", "make initial change"], {
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      CODEX_COMPANION_SESSION_ID: "sess-sandbox-resume"
    }
  });
  assert.equal(first.status, 0, first.stderr);

  const resumed = run("node", [SCRIPT, "task", "--resume-last", "inspect result read-only"], {
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      CODEX_COMPANION_SESSION_ID: "sess-sandbox-resume"
    }
  });
  assert.equal(resumed.status, 0, resumed.stderr);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.deepEqual(fakeState.lastTurnStart.sandboxPolicy, {
    type: "readOnly",
    networkAccess: false
  });
});

test("cancelled queued jobs are not resurrected when task-worker starts", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);

  const jobId = "task-cancelled-before-boot";
  writeJobFile(repo, jobId, {
    id: jobId,
    status: "cancelled",
    phase: "cancelled",
    workspaceRoot: repo,
    request: {
      cwd: repo,
      prompt: "should never run",
      write: true,
      jobId
    }
  });
  saveState(repo, {
    version: 1,
    config: { stopReviewGate: false },
    jobs: [
      {
        id: jobId,
        status: "cancelled",
        phase: "cancelled",
        updatedAt: new Date().toISOString()
      }
    ]
  });

  const worker = run("node", [SCRIPT, "task-worker", "--cwd", repo, "--job-id", jobId], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(worker.status, 0, worker.stderr);
  assert.equal(listJobs(repo).find((entry) => entry.id === jobId)?.status, "cancelled");
  assert.equal(fs.existsSync(path.join(binDir, "fake-codex-state.json")), false);
});

test("single-argument task prompt mentioning --write stays read-only", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);

  const result = run("node", [SCRIPT, "task", "explain why --write failed on Windows"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(result.status, 0, result.stderr);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.deepEqual(fakeState.lastTurnStart.sandboxPolicy, {
    type: "readOnly",
    networkAccess: false
  });
  assert.match(fakeState.lastTurnStart.prompt, /--write/);
});

test("stop hook preserves multi-line BLOCK reason details and status reconciles dead worker PIDs", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "multiline-block");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);

  const blocked = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({ cwd: repo })
  });
  assert.equal(blocked.status, 0, blocked.stderr);
  const hookPayload = JSON.parse(blocked.stdout);
  assert.equal(hookPayload.decision, "continue");
  assert.match(hookPayload.reason, /Second line concrete detail at src\/app\.js:9/);

  const deadJobId = "task-crashed-worker";
  writeJobFile(repo, deadJobId, {
    id: deadJobId,
    status: "running",
    phase: "running",
    executionMode: "worker",
    pid: 999999,
    workspaceRoot: repo
  });
  saveState(repo, {
    version: 1,
    config: { stopReviewGate: true },
    jobs: [
      {
        id: deadJobId,
        status: "running",
        phase: "running",
        executionMode: "worker",
        pid: 999999,
        updatedAt: new Date().toISOString()
      }
    ]
  });

  const statusRes = run("node", [SCRIPT, "status", deadJobId, "--cwd", repo, "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(statusRes.status, 0, statusRes.stderr);
  const reconciled = JSON.parse(statusRes.stdout).job;
  assert.equal(reconciled.status, "failed");
  assert.equal(reconciled.pid, null);
  assert.match(reconciled.errorMessage, /exited unexpectedly/);
});

test("withBrokerLock releases queue on error and ensureBrokerSession preserves EPERM brokers", async (t) => {
  const repo = makeTempDir();
  initGitRepo(repo);

  await assert.rejects(
    withBrokerLock(repo, async () => {
      throw new Error("boom inside lock");
    }),
    /boom inside lock/
  );
  const second = await withBrokerLock(repo, async () => "ok");
  assert.equal(second, "ok");

  if (!(await canConnectLocalSockets())) {
    const liveDir = createBrokerSessionDir();
    const endpoint = createBrokerEndpoint(liveDir);
    const socketPath = parseBrokerEndpoint(endpoint).path;
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    let killCalled = false;
    t.after(async () => {
      await new Promise((resolve) => server.close(resolve));
      teardownBrokerSession({ endpoint, sessionDir: liveDir, pidFile: null, logFile: null });
      clearBrokerSession(repo);
    });
    saveBrokerSession(repo, {
      endpoint,
      sessionDir: liveDir,
      pid: process.pid
    });

    const resolved = await ensureBrokerSession(repo, {
      killProcess: () => {
        killCalled = true;
      }
    });
    assert.equal(resolved, null);
    assert.equal(killCalled, false);
    assert.notEqual(loadBrokerSession(repo), null);
  }
});

test("reconcileStaleJobs marks dead launcher jobs failed and getResult reconciles crashed workers", async () => {
  const repo = makeTempDir();
  initGitRepo(repo);

  const deadLauncher = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const deadLauncherPid = deadLauncher.pid;
  await new Promise((resolve) => deadLauncher.once("exit", resolve));

  const deadWorker = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const deadWorkerPid = deadWorker.pid;
  await new Promise((resolve) => deadWorker.once("exit", resolve));

  const queuedJob = {
    id: "task-dead-launcher",
    kind: "task",
    title: "Queued Task",
    status: "queued",
    phase: "queued",
    workspaceRoot: repo,
    pid: null,
    launcherPid: deadLauncherPid,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
  const runningJob = {
    id: "task-dead-worker",
    kind: "task",
    title: "Crashed Task",
    status: "running",
    phase: "running",
    workspaceRoot: repo,
    pid: deadWorkerPid,
    createdAt: "2026-01-01T00:00:01.000Z",
    updatedAt: "2026-01-01T00:00:01.000Z"
  };

  writeJobFile(repo, queuedJob.id, queuedJob);
  writeJobFile(repo, runningJob.id, runningJob);
  saveState(repo, {
    version: 1,
    config: { stopReviewGate: false },
    jobs: [runningJob, queuedJob]
  });

  const reconciled = reconcileStaleJobs(repo);
  assert.deepEqual(reconciled.sort(), ["task-dead-launcher", "task-dead-worker"]);

  const afterLauncher = listJobs(repo).find((job) => job.id === "task-dead-launcher");
  assert.equal(afterLauncher.status, "failed");
  assert.equal(afterLauncher.launcherPid, null);
  assert.match(afterLauncher.errorMessage, /launcher exited before starting the worker/i);

  // Also verify getResult reconciles a dead worker without requiring an explicit status call first.
  const deadWorker2 = {
    ...runningJob,
    id: "task-direct-result-reconcile",
    pid: deadWorkerPid
  };
  writeJobFile(repo, deadWorker2.id, deadWorker2);
  saveState(repo, {
    version: 1,
    config: { stopReviewGate: false },
    jobs: [deadWorker2]
  });
  const result = getResult({ cwd: repo, jobId: deadWorker2.id });
  assert.equal(result.payload.job.status, "failed");
  assert.match(result.rendered, /^Codex task failed:/);
});

test("resolveResultJob and resolveCancelableJob report accurate status and missing errors", () => {
  const repo = makeTempDir();
  initGitRepo(repo);

  const activeJob = {
    id: "task-live-123",
    kind: "task",
    title: "Live Task",
    status: "running",
    phase: "running",
    workspaceRoot: repo,
    pid: process.pid,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
  writeJobFile(repo, activeJob.id, activeJob);
  saveState(repo, {
    version: 1,
    config: { stopReviewGate: false },
    jobs: [activeJob]
  });

  assert.throws(
    () => resolveResultJob(repo, "task-live-123"),
    /Job task-live-123 is still running\./
  );
  assert.throws(
    () => resolveCancelableJob(repo, "unknown-job"),
    /No active job found for "unknown-job"\./
  );
});

test("teardownBrokerSession skips POSIX signal on mismatched process and interruptAppServerTurn skips cold spawn", async () => {
  const repo = makeTempDir();
  initGitRepo(repo);

  let killed = false;
  teardownBrokerSession({
    endpoint: null,
    pidFile: null,
    logFile: null,
    sessionDir: null,
    pid: 99999,
    platform: "darwin",
    isProcessMatchingImpl: () => false,
    killProcess: () => {
      killed = true;
    }
  });
  assert.equal(killed, false);

  const interrupt = await interruptAppServerTurn(repo, { threadId: "thr_1", turnId: "turn_1" });
  assert.equal(interrupt.attempted, false);
  assert.equal(interrupt.interrupted, false);
});

test("runTask rejects resuming a thread with an active turn", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "resume-active-thread");
  initGitRepo(repo);
  fs.writeFileSync(
    path.join(binDir, "fake-codex-state.json"),
    JSON.stringify(
      {
        nextThreadId: 2,
        nextTurnId: 2,
        appServerStarts: 0,
        threads: [
          {
            id: "thr_active",
            cwd: repo,
            name: "Active Thread",
            preview: "",
            ephemeral: false,
            createdAt: 1,
            updatedAt: 1
          }
        ],
        capabilities: null,
        lastInterrupt: null
      },
      null,
      2
    ),
    "utf8"
  );

  const serviceUrl = pathToFileURL(path.join(PLUGIN_ROOT, "scripts", "lib", "companion-service.mjs")).href;
  const result = run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { runTask } from ${JSON.stringify(serviceUrl)}; await runTask({ cwd: ${JSON.stringify(repo)}, threadId: "thr_active", prompt: "follow up" });`
    ],
    {
      cwd: repo,
      env: buildEnv(binDir)
    }
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Codex thread thr_active has an active turn\./);
});

test("CodexAppServerClient.connect fails fast on pre-connect errors and initializeTimeoutMs", async (t) => {
  const repo = makeTempDir();
  initGitRepo(repo);

  // Disallowing direct fallback rejects when no broker endpoint exists.
  await assert.rejects(
    CodexAppServerClient.connect(repo, {
      reuseExistingBroker: true,
      allowDirectFallback: false
    }),
    /No active app-server broker session found/
  );

  // Malformed broker endpoint throws before socket creation and must not hang in close().
  await assert.rejects(
    CodexAppServerClient.connect(repo, {
      brokerEndpoint: "invalid://bad-endpoint",
      allowDirectFallback: false
    }),
    /Unsupported broker endpoint/
  );

  if (await canConnectLocalSockets()) {
    const sockDir = createBrokerSessionDir();
    const endpoint = createBrokerEndpoint(sockDir);
    const socketPath = parseBrokerEndpoint(endpoint).path;
    // Drain the request without replying so the server observes EOF after the client times out.
    const silentServer = net.createServer((socket) => socket.resume());
    await new Promise((resolve, reject) => {
      silentServer.once("error", reject);
      silentServer.listen(socketPath, resolve);
    });
    t.after(async () => {
      await new Promise((resolve) => silentServer.close(resolve));
      teardownBrokerSession({ endpoint, sessionDir: sockDir, pidFile: null, logFile: null });
    });

    await assert.rejects(
      CodexAppServerClient.connect(repo, {
        brokerEndpoint: endpoint,
        initializeTimeoutMs: 120,
        allowDirectFallback: false
      }),
      /timed out after 120ms/i
    );
  }
});

function createDirtyReviewRepo() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "app.js"), "console.log('v1');\n");
  const add = run("git", ["add", "app.js"], { cwd: repo });
  assert.equal(add.status, 0, add.stderr);
  const commit = run("git", ["commit", "-m", "init"], { cwd: repo });
  assert.equal(commit.status, 0, commit.stderr);
  fs.writeFileSync(path.join(repo, "app.js"), "console.log('v2');\n");
  return repo;
}

test("review reports the provider error when the turn fails", () => {
  const repo = createDirtyReviewRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "turn-error-failed");
  const env = buildEnv(binDir);
  const failedReview = run(process.execPath, [SCRIPT, "review", "--scope", "working-tree"], {
    cwd: repo,
    env
  });
  assert.notEqual(failedReview.status, 0);
  assert.match(failedReview.stdout + failedReview.stderr, /Provider rate limit exceeded/);

  const reviewJob = listJobs(repo).find((job) => job.jobClass === "review");
  assert.equal(reviewJob?.status, "failed");
  assert.match(reviewJob?.errorMessage ?? "", /Provider rate limit exceeded/);
});

test("adversarial review exits non-zero and shows the raw message for invalid JSON", () => {
  const repo = createDirtyReviewRepo();
  const badBinDir = makeTempDir();
  installFakeCodex(badBinDir, "invalid-json");
  const invalidAdv = run(process.execPath, [SCRIPT, "adversarial-review", "--scope", "working-tree"], {
    cwd: repo,
    env: buildEnv(badBinDir)
  });
  assert.notEqual(invalidAdv.status, 0);
  assert.match(invalidAdv.stdout + invalidAdv.stderr, /Raw final message:/);

  const advJob = listJobs(repo).find((job) => job.kind === "adversarial-review");
  assert.equal(advJob?.status, "failed");
});

test("cross-process cancelJob refuses unbrokered in-process jobs and SessionStart clears corrupt broker.json", async () => {
  const repo = makeTempDir();
  initGitRepo(repo);

  const inProcJob = {
    id: "task-inproc-live",
    kind: "task",
    title: "In-Process Task",
    jobClass: "task",
    executionMode: "in-process",
    ownerPid: process.pid,
    pid: null,
    status: "running",
    phase: "running",
    workspaceRoot: repo,
    threadId: "thr_inproc_1",
    turnId: "turn_inproc_1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
  writeJobFile(repo, inProcJob.id, inProcJob);
  saveState(repo, {
    version: 1,
    config: { stopReviewGate: false },
    jobs: [inProcJob]
  });

  await assert.rejects(
    cancelJob({ cwd: repo, jobId: inProcJob.id }),
    /Cannot cancel in-process job task-inproc-live from another process/
  );
  const unchanged = listJobs(repo).find((job) => job.id === inProcJob.id);
  assert.equal(unchanged?.status, "running");

  const brokerPath = path.join(resolveStateDir(repo), "broker.json");
  fs.writeFileSync(brokerPath, "{}\n", "utf8");
  assert.equal(loadBrokerSession(repo), null);

  const startHook = run(process.execPath, [SESSION_HOOK, "SessionStart"], {
    cwd: repo,
    input: JSON.stringify({ cwd: repo })
  });
  assert.equal(startHook.status, 0, startHook.stderr);
  assert.equal(fs.existsSync(brokerPath), false);
});

test("runTrackedJob honors pre-start cancelRequestedAt, updates stored summary, and teardownBrokerSession guards Windows PID kill", async () => {
  const repo = makeTempDir();
  initGitRepo(repo);

  const cancelledJob = {
    id: "task-pre-cancel",
    kind: "task",
    title: "Pre-cancelled Task",
    jobClass: "task",
    executionMode: "worker",
    status: "queued",
    phase: "queued",
    workspaceRoot: repo,
    cancelRequestedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
  writeJobFile(repo, cancelledJob.id, cancelledJob);
  saveState(repo, { version: 1, config: { stopReviewGate: false }, jobs: [cancelledJob] });

  let runnerInvoked = false;
  const cancelledExecution = await runTrackedJob(
    cancelledJob,
    async () => {
      runnerInvoked = true;
      return { exitStatus: 0, payload: {}, rendered: "", summary: "should not run" };
    }
  );
  assert.equal(runnerInvoked, false);
  assert.equal(cancelledExecution.cancelled, true);
  assert.equal(readStoredJob(repo, cancelledJob.id)?.status, "cancelled");

  const inProcJob = {
    id: "task-inproc-summary",
    kind: "task",
    title: "In-Process Summary",
    jobClass: "task",
    summary: "initial summary",
    workspaceRoot: repo,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
  await runTrackedJob(
    inProcJob,
    async () => ({
      exitStatus: 0,
      turnStatus: "completed",
      threadId: "thr_sum",
      turnId: "turn_sum",
      payload: { rawOutput: "done" },
      rendered: "done\n",
      summary: "final persisted summary"
    }),
    { executionOwner: "in-process" }
  );
  const storedInProc = readStoredJob(repo, inProcJob.id);
  assert.equal(storedInProc?.summary, "final persisted summary");
  if (process.platform !== "win32") {
    const ownIdentity = getProcessIdentity(process.pid);
    if (ownIdentity) {
      assert.equal(storedInProc?.ownerPidStartTime, ownIdentity);
      assert.equal(isTrackedProcessStillSame(process.pid, "Thu Jan  1 00:00:00 1970"), false);
    } else {
      assert.equal(storedInProc?.ownerPidStartTime ?? null, null);
      assert.equal(isTrackedProcessStillSame(process.pid, "Thu Jan  1 00:00:00 1970"), true);
    }
  }

  let winKilled = false;
  teardownBrokerSession({
    endpoint: null,
    pidFile: null,
    logFile: null,
    sessionDir: null,
    pid: 55555,
    platform: "win32",
    killProcess: () => {
      winKilled = true;
    }
  });
  assert.equal(winKilled, false);

  teardownBrokerSession({
    endpoint: null,
    pidFile: null,
    logFile: null,
    sessionDir: null,
    pid: 55555,
    platform: "win32",
    forceKill: true,
    killProcess: () => {
      winKilled = true;
    }
  });
  assert.equal(winKilled, true);
});

test("app-server-broker rejects non-object JSONL frames with JSON-RPC -32600", async (t) => {
  if (!(await canConnectLocalSockets())) {
    t.skip("local Unix socket connect blocked by sandbox (EPERM)");
    return;
  }

  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);

  const sessionDir = createBrokerSessionDir();
  const endpoint = createBrokerEndpoint(sessionDir);
  const pidFile = path.join(sessionDir, "broker.pid");
  const logFile = path.join(sessionDir, "broker.log");
  const brokerScript = path.join(PLUGIN_ROOT, "scripts", "app-server-broker.mjs");
  const brokerChild = spawnBrokerProcess({
    scriptPath: brokerScript,
    cwd: repo,
    endpoint,
    pidFile,
    logFile,
    env: buildEnv(binDir)
  });

  t.after(async () => {
    await sendBrokerShutdown(endpoint).catch(() => {});
    teardownBrokerSession({ endpoint, pidFile, logFile, sessionDir, pid: brokerChild.pid ?? null });
  });

  const ready = await waitForBrokerEndpoint(endpoint, 5000);
  assert.equal(ready, true);

  const target = parseBrokerEndpoint(endpoint);
  const responseLine = await new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: target.path });
    socket.setEncoding("utf8");
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("Timed out waiting for -32600 response from broker."));
    }, 3000);
    socket.on("connect", () => {
      socket.write("null\n");
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline !== -1) {
        clearTimeout(timer);
        socket.end();
        resolve(buffer.slice(0, newline));
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const parsed = JSON.parse(responseLine);
  assert.equal(parsed.id, null);
  assert.equal(parsed.error?.code, -32600);
});

test("session end without sessionId preserves broker when an unscoped active job exists", () => {
  const repo = makeTempDir();
  initGitRepo(repo);

  saveBrokerSession(repo, {
    endpoint: "unix:/tmp/codex-keep-unscoped.sock",
    sessionDir: makeTempDir()
  });

  const unscopedJob = {
    id: "task-unscoped-live",
    kind: "task",
    title: "Unscoped Live Task",
    jobClass: "task",
    executionMode: "worker",
    pid: process.pid,
    status: "running",
    phase: "running",
    workspaceRoot: repo,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
  writeJobFile(repo, unscopedJob.id, unscopedJob);
  saveState(repo, {
    version: 1,
    config: { stopReviewGate: false },
    jobs: [unscopedJob]
  });

  const hookResult = run(process.execPath, [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    input: JSON.stringify({ cwd: repo })
  });
  assert.equal(hookResult.status, 0, hookResult.stderr);
  assert.notEqual(loadBrokerSession(repo), null);
});

test("app-server-broker keeps stream active across async subagent turn/completed notifications", async (t) => {
  if (!(await canConnectLocalSockets())) {
    t.skip("local Unix socket connect blocked by sandbox (EPERM)");
    return;
  }

  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-async-subagent");
  initGitRepo(repo);

  const sessionDir = createBrokerSessionDir();
  const endpoint = createBrokerEndpoint(sessionDir);
  const pidFile = path.join(sessionDir, "broker.pid");
  const logFile = path.join(sessionDir, "broker.log");
  const brokerScript = path.join(PLUGIN_ROOT, "scripts", "app-server-broker.mjs");
  const brokerChild = spawnBrokerProcess({
    scriptPath: brokerScript,
    cwd: repo,
    endpoint,
    pidFile,
    logFile,
    env: buildEnv(binDir)
  });

  t.after(async () => {
    await sendBrokerShutdown(endpoint).catch(() => {});
    teardownBrokerSession({ endpoint, pidFile, logFile, sessionDir, pid: brokerChild.pid ?? null });
  });

  const ready = await waitForBrokerEndpoint(endpoint, 5000);
  assert.equal(ready, true);

  const client = await CodexAppServerClient.connect(repo, {
    brokerEndpoint: endpoint,
    allowDirectFallback: false
  });
  try {
    const notifications = [];
    let parentCompleted = false;
    client.setNotificationHandler((msg) => {
      notifications.push(msg);
      if (msg.method === "turn/completed" && msg.params?.threadId === "thr_1") {
        parentCompleted = true;
      }
    });
    const threadRes = await client.request("thread/start", { cwd: repo, sandbox: "read-only" });
    await client.request("turn/start", {
      threadId: threadRes.thread.id,
      input: [{ type: "text", text: "Check async subagent", text_elements: [] }]
    });
    await waitFor(() => parentCompleted, { timeoutMs: 4000, intervalMs: 25 });
    const subCompleted = notifications.find(
      (msg) => msg.method === "turn/completed" && msg.params?.threadId !== "thr_1"
    );
    const parentAnswer = notifications.find(
      (msg) => msg.method === "item/completed" && msg.params?.item?.type === "agentMessage"
    );
    assert.ok(subCompleted);
    assert.ok(parentAnswer);
  } finally {
    await client.close();
  }
});

test("threadMode defaults to mark-read, retries readState conflicts, and tolerates unsupported readState RPC", () => {
  function isolatedEnv(binDir, pluginDataDir) {
    const env = buildEnv(binDir);
    delete env.PLUGIN_DATA;
    env.CODEX_PLUGIN_DATA = pluginDataDir;
    return env;
  }

  for (const behavior of ["review-ok", "readstate-conflict-once", "readstate-unsupported"]) {
    const repo = makeTempDir();
    const binDir = makeTempDir();
    const pluginDataDir = makeTempDir();
    const statePath = path.join(binDir, "fake-codex-state.json");
    installFakeCodex(binDir, behavior);
    initGitRepo(repo);

    const result = run("node", [SCRIPT, "task", "check default mark-read"], {
      cwd: repo,
      env: isolatedEnv(binDir, pluginDataDir)
    });
    assert.equal(result.status, 0, result.stderr);
    const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(fakeState.capabilities?.experimentalApi, true);
    const thread = fakeState.threads.find((entry) => entry.id === fakeState.lastTurnStart.threadId);
    assert.ok(thread);
    if (behavior === "readstate-unsupported") {
      assert.equal(fakeState.readStateUpdates.length, 0);
    } else {
      assert.equal(thread.readState.firstUnread, null);
      assert.equal(fakeState.readStateUpdates.length, 1);
      assert.equal(fakeState.readStateUpdates[0].operation, "read");
    }
  }
});

test("threadMode supports global setup across workspaces, unread, archive with auto-unarchive/restore, and archive failure fallback", async () => {
  function isolatedEnv(binDir, pluginDataDir) {
    const env = buildEnv(binDir);
    delete env.PLUGIN_DATA;
    env.CODEX_PLUGIN_DATA = pluginDataDir;
    return env;
  }

  const repoA = makeTempDir();
  const repoB = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir, "review-ok");
  initGitRepo(repoA);
  initGitRepo(repoB);
  const env = isolatedEnv(binDir, pluginDataDir);

  // Set global default to unread in repoA and verify repoB inherits it.
  const setUnread = run("node", [SCRIPT, "setup", "--thread-mode", "unread"], { cwd: repoA, env });
  assert.equal(setUnread.status, 0, setUnread.stderr);
  assert.match(setUnread.stdout, /- default thread mode: unread/);

  const unreadTask = run("node", [SCRIPT, "task", "leave unread in repoB"], { cwd: repoB, env });
  assert.equal(unreadTask.status, 0, unreadTask.stderr);
  let fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const unreadThread = fakeState.threads.find((entry) => entry.id === fakeState.lastTurnStart.threadId);
  assert.notEqual(unreadThread.readState.firstUnread, null);
  assert.equal(fakeState.readStateUpdates.length, 0);

  // Switch global default to archive and run a task in repoA.
  const setArchive = run("node", [SCRIPT, "setup", "--thread-mode", "archive"], { cwd: repoA, env });
  assert.equal(setArchive.status, 0, setArchive.stderr);
  const archivedTask = run("node", [SCRIPT, "task", "archive me"], { cwd: repoA, env });
  assert.equal(archivedTask.status, 0, archivedTask.stderr);
  fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const archivedThreadId = fakeState.lastTurnStart.threadId;
  assert.equal(fakeState.threads.find((entry) => entry.id === archivedThreadId).archived, true);

  const archivedResult = run("node", [SCRIPT, "result"], { cwd: repoA, env });
  assert.equal(archivedResult.status, 0, archivedResult.stderr);
  assert.match(archivedResult.stdout, new RegExp(`Resume with the plugin: /codex-rescue --thread-id ${archivedThreadId}`));
  assert.match(archivedResult.stdout, new RegExp(`Unarchive in Codex before running: codex resume ${archivedThreadId}`));

  // Resume archived thread under global archive -> auto-unarchives, runs, and re-archives.
  const resumedArchive = run("node", [SCRIPT, "task", "--resume", "continue archived"], { cwd: repoA, env });
  assert.equal(resumedArchive.status, 0, resumedArchive.stderr);
  fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.unarchivedThreads.includes(archivedThreadId), true);
  assert.equal(fakeState.threads.find((entry) => entry.id === archivedThreadId).archived, true);

  // Resume archived thread with per-run mark-read override -> unarchives, runs, stays unarchived,
  // and preserves earlier unread turns from prior archive runs rather than marking them read.
  const resumedMarkRead = run("node", [SCRIPT, "task", "--thread-id", archivedThreadId, "--thread-mode", "mark-read", "bring back"], {
    cwd: repoA,
    env
  });
  assert.equal(resumedMarkRead.status, 0, resumedMarkRead.stderr);
  fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const unarchivedThread = fakeState.threads.find((entry) => entry.id === archivedThreadId);
  assert.equal(unarchivedThread.archived, false);
  assert.deepEqual(unarchivedThread.readState.firstUnread, { type: "turn", turnId: "turn_2" });

  // Archive failure preserves task completion and falls back to standard resume command.
  const failRepo = makeTempDir();
  const failBinDir = makeTempDir();
  installFakeCodex(failBinDir, "archive-fails");
  initGitRepo(failRepo);
  const failEnv = isolatedEnv(failBinDir, makeTempDir());
  const archiveFailTask = run("node", [SCRIPT, "task", "--thread-mode", "archive", "archive fails gracefully"], {
    cwd: failRepo,
    env: failEnv
  });
  assert.equal(archiveFailTask.status, 0, archiveFailTask.stderr);
  const archiveFailResult = run("node", [SCRIPT, "result"], { cwd: failRepo, env: failEnv });
  assert.equal(archiveFailResult.status, 0, archiveFailResult.stderr);
  assert.match(archiveFailResult.stdout, /Resume in Codex: codex resume thr_/);
  assert.doesNotMatch(archiveFailResult.stdout, /Unarchive in Codex before running:/);

  // Failed resume after auto-unarchive restores archive state best-effort and records threadArchived.
  const activeRepo = makeTempDir();
  const activeBinDir = makeTempDir();
  const activePluginData = makeTempDir();
  const activeStatePath = path.join(activeBinDir, "fake-codex-state.json");
  installFakeCodex(activeBinDir, "review-ok");
  initGitRepo(activeRepo);
  const activeEnv = isolatedEnv(activeBinDir, activePluginData);
  const seedArchive = run("node", [SCRIPT, "task", "--thread-mode", "archive", "seed archived"], {
    cwd: activeRepo,
    env: activeEnv
  });
  assert.equal(seedArchive.status, 0, seedArchive.stderr);
  const seededState = JSON.parse(fs.readFileSync(activeStatePath, "utf8"));
  const seededThreadId = seededState.lastTurnStart.threadId;
  const prevSeedPluginData = process.env.PLUGIN_DATA;
  const prevSeedCodexData = process.env.CODEX_PLUGIN_DATA;
  delete process.env.PLUGIN_DATA;
  process.env.CODEX_PLUGIN_DATA = activePluginData;
  let seededBroker = null;
  try {
    seededBroker = loadBrokerSession(activeRepo);
  } finally {
    if (prevSeedPluginData !== undefined) process.env.PLUGIN_DATA = prevSeedPluginData;
    if (prevSeedCodexData === undefined) delete process.env.CODEX_PLUGIN_DATA;
    else process.env.CODEX_PLUGIN_DATA = prevSeedCodexData;
  }
  if (seededBroker?.endpoint) {
    await sendBrokerShutdown(seededBroker.endpoint).catch(() => {});
    teardownBrokerSession(seededBroker);
  }
  installFakeCodex(activeBinDir, "resume-active-thread");
  const activeResumeFail = run("node", [SCRIPT, "task", "--thread-id", seededThreadId, "try resume active"], {
    cwd: activeRepo,
    env: activeEnv
  });
  assert.notEqual(activeResumeFail.status, 0);
  const afterFailState = JSON.parse(fs.readFileSync(activeStatePath, "utf8"));
  // Active threads must never be re-archived on resume rejection, because thread/archive shuts down loaded threads.
  assert.equal(afterFailState.threads.find((entry) => entry.id === seededThreadId).archived, false);
});

test("threadMode ephemeral skips persistence, falls back to mark-read on global resume, rejects explicit conflict, and snapshots queued mode", async () => {
  function isolatedEnv(binDir, pluginDataDir) {
    const env = buildEnv(binDir);
    delete env.PLUGIN_DATA;
    env.CODEX_PLUGIN_DATA = pluginDataDir;
    return env;
  }

  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir, "review-ok");
  initGitRepo(repo);
  const env = isolatedEnv(binDir, pluginDataDir);

  // Seed one saved thread first.
  const savedTask = run("node", [SCRIPT, "task", "initial saved task"], { cwd: repo, env });
  assert.equal(savedTask.status, 0, savedTask.stderr);
  let fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const savedThreadId = fakeState.lastTurnStart.threadId;

  // Switch global default to ephemeral.
  const setEphemeral = run("node", [SCRIPT, "setup", "--thread-mode", "ephemeral"], { cwd: repo, env });
  assert.equal(setEphemeral.status, 0, setEphemeral.stderr);

  const ephTask = run("node", [SCRIPT, "task", "--json", "ephemeral run"], { cwd: repo, env });
  assert.equal(ephTask.status, 0, ephTask.stderr);
  const ephTaskJson = JSON.parse(ephTask.stdout);
  assert.equal(ephTaskJson.threadId, null);
  assert.equal(ephTaskJson.threadMode, "ephemeral");
  fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const ephThread = fakeState.threads.find((entry) => entry.id === fakeState.lastTurnStart.threadId);
  assert.equal(ephThread.ephemeral, true);

  const ephStatusJson = run("node", [SCRIPT, "status", "--json"], { cwd: repo, env });
  assert.equal(ephStatusJson.status, 0, ephStatusJson.stderr);
  const parsedEphStatus = JSON.parse(ephStatusJson.stdout);
  assert.equal(parsedEphStatus.latestFinished?.threadId ?? null, null);

  const ephResultJson = run("node", [SCRIPT, "result", "--json"], { cwd: repo, env });
  assert.equal(ephResultJson.status, 0, ephResultJson.stderr);
  const parsedEphResult = JSON.parse(ephResultJson.stdout);
  assert.equal(parsedEphResult.job?.threadId ?? null, null);
  assert.equal(parsedEphResult.storedJob?.threadId ?? null, null);
  assert.equal(parsedEphResult.storedJob?.result?.threadId ?? null, null);

  const ephResult = run("node", [SCRIPT, "result"], { cwd: repo, env });
  assert.equal(ephResult.status, 0, ephResult.stderr);
  assert.doesNotMatch(ephResult.stdout, /Codex session ID:/);
  assert.doesNotMatch(ephResult.stdout, /Resume in Codex:/);

  // Explicit --resume under global ephemeral inherits mark-read and resumes the earlier saved thread.
  const resumeUnderGlobalEphemeral = run("node", [SCRIPT, "task", "--resume", "continue saved"], { cwd: repo, env });
  assert.equal(resumeUnderGlobalEphemeral.status, 0, resumeUnderGlobalEphemeral.stderr);
  fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.threadId, savedThreadId);
  assert.equal(fakeState.threads.find((entry) => entry.id === savedThreadId).readState.firstUnread, null);

  // Explicit --thread-mode ephemeral + --resume or --thread-id fails fast before creating a job.
  const previousData = process.env.CODEX_PLUGIN_DATA;
  const previousPluginData = process.env.PLUGIN_DATA;
  process.env.CODEX_PLUGIN_DATA = pluginDataDir;
  delete process.env.PLUGIN_DATA;
  let jobsBefore = 0;
  try {
    jobsBefore = listJobs(repo).length;
  } finally {
    if (previousData === undefined) delete process.env.CODEX_PLUGIN_DATA;
    else process.env.CODEX_PLUGIN_DATA = previousData;
    if (previousPluginData !== undefined) process.env.PLUGIN_DATA = previousPluginData;
  }
  const conflict = run("node", [SCRIPT, "task", "--resume", "--thread-mode", "ephemeral", "nope"], { cwd: repo, env });
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /Cannot combine --thread-mode ephemeral with --resume or --thread-id/);

  process.env.CODEX_PLUGIN_DATA = pluginDataDir;
  delete process.env.PLUGIN_DATA;
  try {
    assert.equal(listJobs(repo).length, jobsBefore);
  } finally {
    if (previousData === undefined) delete process.env.CODEX_PLUGIN_DATA;
    else process.env.CODEX_PLUGIN_DATA = previousData;
    if (previousPluginData !== undefined) process.env.PLUGIN_DATA = previousPluginData;
  }

  // Enqueued background job snapshots its threadMode before a subsequent setup change.
  const slowBinDir = makeTempDir();
  const slowStatePath = path.join(slowBinDir, "fake-codex-state.json");
  const slowPluginData = makeTempDir();
  const slowRepo = makeTempDir();
  installFakeCodex(slowBinDir, "slow-task");
  initGitRepo(slowRepo);
  const slowEnv = isolatedEnv(slowBinDir, slowPluginData);

  assert.equal(run("node", [SCRIPT, "setup", "--thread-mode", "archive"], { cwd: slowRepo, env: slowEnv }).status, 0);
  const bgLaunch = run("node", [SCRIPT, "task", "--background", "--json", "snapshot archive mode"], { cwd: slowRepo, env: slowEnv });
  assert.equal(bgLaunch.status, 0, bgLaunch.stderr);
  const bgJobId = JSON.parse(bgLaunch.stdout).jobId;
  assert.ok(bgJobId);

  // Immediately flip global mode to unread while the background job is still running.
  assert.equal(run("node", [SCRIPT, "setup", "--thread-mode", "unread"], { cwd: slowRepo, env: slowEnv }).status, 0);

  const waitRes = run("node", [SCRIPT, "status", bgJobId, "--wait", "--timeout-ms", "8000"], { cwd: slowRepo, env: slowEnv });
  assert.equal(waitRes.status, 0, waitRes.stderr);
  const slowState = JSON.parse(fs.readFileSync(slowStatePath, "utf8"));
  assert.equal(slowState.archivedThreads.includes(slowState.lastTurnStart.threadId), true);
});

test("threadMode hardening: adversarial review stays ephemeral, manual unread conflict is preserved, blank flags fail, archived fallback is discovered, and late cancel during finalization preserves result", async (t) => {
  function isolatedEnv(binDir, pluginDataDir) {
    const env = buildEnv(binDir);
    delete env.PLUGIN_DATA;
    env.CODEX_PLUGIN_DATA = pluginDataDir;
    return env;
  }

  // 1. Adversarial review creates an ephemeral thread even when persistThread is omitted.
  const revRepo = makeTempDir();
  const revBinDir = makeTempDir();
  const revStatePath = path.join(revBinDir, "fake-codex-state.json");
  installFakeCodex(revBinDir, "adversarial-clean");
  initGitRepo(revRepo);
  fs.writeFileSync(path.join(revRepo, "app.js"), "export const x = 1;\n");
  run("git", ["add", "app.js"], { cwd: revRepo });
  run("git", ["commit", "-m", "init"], { cwd: revRepo });
  fs.writeFileSync(path.join(revRepo, "app.js"), "export const x = 2;\n");

  const revRes = run("node", [SCRIPT, "adversarial-review", "--wait", "check x"], {
    cwd: revRepo,
    env: isolatedEnv(revBinDir, makeTempDir())
  });
  assert.equal(revRes.status, 0, revRes.stderr);
  const revState = JSON.parse(fs.readFileSync(revStatePath, "utf8"));
  const revThread = revState.threads.find((entry) => entry.id === revState.lastTurnStart.threadId);
  assert.equal(revThread.ephemeral, true);

  // 2. Manual unread conflict (firstUnread.type === "threadStart") is NOT overwritten by retry.
  const manualRepo = makeTempDir();
  const manualBinDir = makeTempDir();
  const manualStatePath = path.join(manualBinDir, "fake-codex-state.json");
  installFakeCodex(manualBinDir, "readstate-conflict-manual-unread");
  initGitRepo(manualRepo);
  const manualRes = run("node", [SCRIPT, "task", "respect manual unread"], {
    cwd: manualRepo,
    env: isolatedEnv(manualBinDir, makeTempDir())
  });
  assert.equal(manualRes.status, 0, manualRes.stderr);
  const manualState = JSON.parse(fs.readFileSync(manualStatePath, "utf8"));
  const manualThread = manualState.threads.find((entry) => entry.id === manualState.lastTurnStart.threadId);
  assert.deepEqual(manualThread.readState.firstUnread, { type: "threadStart" });
  assert.equal(manualState.readStateUpdates.length, 0);

  // 3. Explicit blank --thread-mode= and whitespace-only --thread-id are rejected.
  const blankMode = run("node", [SCRIPT, "setup", "--thread-mode="], {
    cwd: manualRepo,
    env: isolatedEnv(manualBinDir, makeTempDir())
  });
  assert.notEqual(blankMode.status, 0);
  assert.match(blankMode.stderr, /Invalid thread mode/);

  const blankThreadId = run("node", [SCRIPT, "task", "--thread-id", "   ", "--thread-mode", "ephemeral", "hi"], {
    cwd: manualRepo,
    env: isolatedEnv(manualBinDir, makeTempDir())
  });
  assert.notEqual(blankThreadId.status, 0);
  assert.match(blankThreadId.stderr, /threadId must be a non-empty string/);

  // 4. findLatestTaskThread discovers archived threads when local state.json is absent.
  const archRepo = makeTempDir();
  const archBinDir = makeTempDir();
  const archPluginData = makeTempDir();
  const archStatePath = path.join(archBinDir, "fake-codex-state.json");
  installFakeCodex(archBinDir, "review-ok");
  initGitRepo(archRepo);
  const archEnv = isolatedEnv(archBinDir, archPluginData);
  assert.equal(run("node", [SCRIPT, "task", "--thread-mode", "archive", "archived discovery"], { cwd: archRepo, env: archEnv }).status, 0);
  const archState = JSON.parse(fs.readFileSync(archStatePath, "utf8"));
  const archThreadId = archState.lastTurnStart.threadId;

  const prevArchPath = process.env.PATH;
  const prevArchPluginData = process.env.PLUGIN_DATA;
  const prevArchCodexData = process.env.CODEX_PLUGIN_DATA;
  const prevArchEndpoint = process.env.CODEX_COMPANION_APP_SERVER_ENDPOINT;
  const sep = process.platform === "win32" ? ";" : ":";
  delete process.env.PLUGIN_DATA;
  delete process.env.CODEX_COMPANION_APP_SERVER_ENDPOINT;
  process.env.CODEX_PLUGIN_DATA = archPluginData;
  process.env.PATH = `${archBinDir}${sep}${prevArchPath ?? ""}`;
  try {
    const discovered = await findLatestTaskThread(resolveWorkspaceRoot(archRepo));
    assert.equal(discovered?.id, archThreadId);
  } finally {
    if (prevArchPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevArchPath;
    if (prevArchPluginData !== undefined) process.env.PLUGIN_DATA = prevArchPluginData;
    if (prevArchCodexData === undefined) delete process.env.CODEX_PLUGIN_DATA;
    else process.env.CODEX_PLUGIN_DATA = prevArchCodexData;
    if (prevArchEndpoint !== undefined) process.env.CODEX_COMPANION_APP_SERVER_ENDPOINT = prevArchEndpoint;
  }

  // 5. Late cancelJob during post-turn slow-readstate finalization fails cleanly and preserves result.
  const lateRepo = makeTempDir();
  const lateBinDir = makeTempDir();
  const latePluginData = makeTempDir();
  installFakeCodex(lateBinDir, "slow-readstate");
  initGitRepo(lateRepo);
  const prevPluginData = process.env.PLUGIN_DATA;
  const prevCodexData = process.env.CODEX_PLUGIN_DATA;
  const prevPath2 = process.env.PATH;
  const prevEndpoint2 = process.env.CODEX_COMPANION_APP_SERVER_ENDPOINT;
  delete process.env.PLUGIN_DATA;
  delete process.env.CODEX_COMPANION_APP_SERVER_ENDPOINT;
  process.env.CODEX_PLUGIN_DATA = latePluginData;
  process.env.PATH = `${lateBinDir}${sep}${prevPath2 ?? ""}`;
  try {
    // Resolve the path once to avoid blocking the event loop with Git on every poll.
    const stateFile = resolveStateFile(lateRepo);
    const taskStartupTimeoutMs = 30_000;
    const finalizationPollMs = 20;
    const controller = new AbortController();
    let taskError;
    const taskPromise = runTask({
      cwd: lateRepo,
      prompt: "late cancel test",
      signal: controller.signal,
      inProcess: true
    }).catch((error) => {
      taskError = error;
    });
    try {
      const finalizingJob = await waitFor(() => {
        if (taskError) throw taskError;
        if (!fs.existsSync(stateFile)) return null;
        const [latest] = JSON.parse(fs.readFileSync(stateFile, "utf8")).jobs;
        return latest?.turnCompletedAt ? latest : null;
      }, { timeoutMs: taskStartupTimeoutMs, intervalMs: finalizationPollMs });
      assert.equal(finalizingJob.phase, "finalizing");
      await assert.rejects(
        () => cancelJob({ cwd: lateRepo, jobId: finalizingJob.id }),
        /already finished its turn and is finalizing/
      );
    } catch (error) {
      controller.abort();
      await taskPromise;
      throw error;
    }
    const completed = await taskPromise;
    if (taskError) throw taskError;
    assert.equal(completed.status, "completed");
    assert.equal(completed.exitStatus, 0);
    const stored = getResult({ cwd: lateRepo, jobId: completed.jobId });
    assert.equal(stored.payload.job.status, "completed");
    assert.match(stored.rendered, /Handled the requested task/);
  } finally {
    const lateBroker = loadBrokerSession(lateRepo);
    if (lateBroker?.endpoint) {
      await sendBrokerShutdown(lateBroker.endpoint).catch(() => {});
      teardownBrokerSession(lateBroker);
    }
    clearBrokerSession(lateRepo);
    if (prevPath2 === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath2;
    if (prevPluginData !== undefined) process.env.PLUGIN_DATA = prevPluginData;
    if (prevCodexData === undefined) delete process.env.CODEX_PLUGIN_DATA;
    else process.env.CODEX_PLUGIN_DATA = prevCodexData;
    if (prevEndpoint2 !== undefined) process.env.CODEX_COMPANION_APP_SERVER_ENDPOINT = prevEndpoint2;
  }

  // 6. Broker path preserves error.data so readStateConflict retries over shared broker.
  if (await canConnectLocalSockets()) {
    const brokerRepo = makeTempDir();
    const brokerBinDir = makeTempDir();
    const brokerPluginData = makeTempDir();
    const brokerStatePath = path.join(brokerBinDir, "fake-codex-state.json");
    installFakeCodex(brokerBinDir, "readstate-conflict-once");
    initGitRepo(brokerRepo);
    const sessionDir = createBrokerSessionDir();
    const endpoint = createBrokerEndpoint(sessionDir);
    const pidFile = path.join(sessionDir, "broker.pid");
    const logFile = path.join(sessionDir, "broker.log");
    const brokerScript = path.join(PLUGIN_ROOT, "scripts", "app-server-broker.mjs");
    const brokerEnv = isolatedEnv(brokerBinDir, brokerPluginData);
    const brokerChild = spawnBrokerProcess({
      scriptPath: brokerScript,
      cwd: brokerRepo,
      endpoint,
      pidFile,
      logFile,
      env: brokerEnv
    });
    t.after(async () => {
      await sendBrokerShutdown(endpoint).catch(() => {});
      teardownBrokerSession({ endpoint, pidFile, logFile, sessionDir, pid: brokerChild.pid ?? null });
    });
    assert.equal(await waitForBrokerEndpoint(endpoint, 5000), true);
    const brokerTaskRes = run("node", [SCRIPT, "task", "broker conflict retry"], {
      cwd: brokerRepo,
      env: { ...brokerEnv, CODEX_COMPANION_APP_SERVER_ENDPOINT: endpoint }
    });
    assert.equal(brokerTaskRes.status, 0, brokerTaskRes.stderr);
    const brokerState = JSON.parse(fs.readFileSync(brokerStatePath, "utf8"));
    const brokerThread = brokerState.threads.find((entry) => entry.id === brokerState.lastTurnStart.threadId);
    assert.equal(brokerThread.readState.firstUnread, null);
    assert.equal(brokerState.readStateUpdates.length, 1);
  }
});

test("broker protocol compatibility avoids reusing legacy brokers without experimentalApi while preserving allowDirectFallback: false", async (t) => {
  if (!(await canConnectLocalSockets())) {
    t.skip("local Unix socket connect blocked by sandbox (EPERM)");
    return;
  }

  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "review-ok");
  initGitRepo(repo);

  // 1. Legacy broker.json (missing protocolVersion) is not reused and not killed/deleted by ensureBrokerSession.
  const legacyDir = createBrokerSessionDir();
  const legacyEndpoint = createBrokerEndpoint(legacyDir);
  const legacySocketPath = parseBrokerEndpoint(legacyEndpoint).path;
  const legacyServer = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk;
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        idx = buf.indexOf("\n");
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          socket.write(`${JSON.stringify({ id: msg.id, result: { userAgent: "codex-companion-broker" } })}\n`);
        }
      }
    });
  });
  await new Promise((resolve, reject) => {
    legacyServer.once("error", reject);
    legacyServer.listen(legacySocketPath, resolve);
  });
  let killCalled = false;
  t.after(async () => {
    await new Promise((resolve) => legacyServer.close(resolve));
    teardownBrokerSession({ endpoint: legacyEndpoint, sessionDir: legacyDir, pidFile: null, logFile: null });
    clearBrokerSession(repo);
  });

  saveBrokerSession(repo, {
    endpoint: legacyEndpoint,
    sessionDir: legacyDir,
    pid: process.pid
  });

  const resolved = await ensureBrokerSession(repo, {
    killProcess: () => {
      killCalled = true;
    }
  });
  assert.equal(resolved, null);
  assert.equal(killCalled, false);
  assert.equal(loadBrokerSession(repo)?.endpoint, legacyEndpoint);

  // 2. Pinned legacy broker falls back cleanly to direct client when allowDirectFallback is enabled.
  const directFallbackClient = await CodexAppServerClient.connect(repo, {
    brokerEndpoint: legacyEndpoint,
    env: buildEnv(binDir)
  });
  try {
    assert.equal(directFallbackClient.transport, "direct");
  } finally {
    await directFallbackClient.close();
  }

  // 3. allowDirectFallback: false (used by turn/interrupt) still connects to the legacy broker.
  const interruptClient = await CodexAppServerClient.connect(repo, {
    brokerEndpoint: legacyEndpoint,
    allowDirectFallback: false,
    env: buildEnv(binDir)
  });
  try {
    assert.equal(interruptClient.transport, "broker");
  } finally {
    await interruptClient.close();
  }

  // 4. Freshly spawned broker records BROKER_PROTOCOL_VERSION.
  clearBrokerSession(repo);
  const freshBroker = await ensureBrokerSession(repo, { env: buildEnv(binDir) });
  t.after(async () => {
    if (freshBroker?.endpoint) {
      await sendBrokerShutdown(freshBroker.endpoint).catch(() => {});
      teardownBrokerSession(freshBroker);
    }
    clearBrokerSession(repo);
  });
  assert.equal(freshBroker?.protocolVersion, BROKER_PROTOCOL_VERSION);
});
