import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir } from "./helpers.mjs";
import {
  resolveJobFile,
  resolveJobLogFile,
  resolveJobsDir,
  resolveStateDir,
  resolveStateFile,
  saveState,
  writeJobFile
} from "../plugins/codex/scripts/lib/state.mjs";

test("resolveStateDir uses a temp-backed per-workspace directory", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);

  assert.equal(stateDir.startsWith(os.tmpdir()), true);
  assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
  assert.match(stateDir, new RegExp(`^${os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("resolveStateDir uses CODEX_PLUGIN_DATA when it is provided", () => {
  const workspace = makeTempDir();
  const pluginDataDir = makeTempDir();
  const previousPluginDataDir = process.env.CODEX_PLUGIN_DATA;
  process.env.CODEX_PLUGIN_DATA = pluginDataDir;

  try {
    const stateDir = resolveStateDir(workspace);

    assert.equal(stateDir.startsWith(path.join(pluginDataDir, "state")), true);
    assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
    assert.match(
      stateDir,
      new RegExp(`^${path.join(pluginDataDir, "state").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)
    );
  } finally {
    if (previousPluginDataDir == null) {
      delete process.env.CODEX_PLUGIN_DATA;
    } else {
      process.env.CODEX_PLUGIN_DATA = previousPluginDataDir;
    }
  }
});

test("resolveStateDir prefers PLUGIN_DATA over CODEX_PLUGIN_DATA", () => {
  const workspace = makeTempDir();
  const antigravityDataDir = makeTempDir();
  const codexDataDir = makeTempDir();
  const previousPluginData = process.env.PLUGIN_DATA;
  const previousCodexData = process.env.CODEX_PLUGIN_DATA;
  process.env.PLUGIN_DATA = antigravityDataDir;
  process.env.CODEX_PLUGIN_DATA = codexDataDir;

  try {
    const stateDir = resolveStateDir(workspace);
    assert.equal(stateDir.startsWith(path.join(antigravityDataDir, "state")), true);
  } finally {
    if (previousPluginData == null) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = previousPluginData;
    }
    if (previousCodexData == null) {
      delete process.env.CODEX_PLUGIN_DATA;
    } else {
      process.env.CODEX_PLUGIN_DATA = previousCodexData;
    }
  }
});

test("saveState prunes dropped job artifacts when indexed jobs exceed the cap", () => {
  const workspace = makeTempDir();
  const stateFile = resolveStateFile(workspace);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });

  const jobs = Array.from({ length: 51 }, (_, index) => {
    const jobId = `job-${index}`;
    const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString();
    const logFile = resolveJobLogFile(workspace, jobId);
    const jobFile = resolveJobFile(workspace, jobId);
    fs.writeFileSync(logFile, `log ${jobId}\n`, "utf8");
    fs.writeFileSync(jobFile, JSON.stringify({ id: jobId, status: "completed" }, null, 2), "utf8");
    return {
      id: jobId,
      status: "completed",
      logFile,
      updatedAt,
      createdAt: updatedAt
    };
  });

  fs.writeFileSync(
    stateFile,
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  saveState(workspace, {
    version: 1,
    config: { stopReviewGate: false },
    jobs
  });

  const prunedJobFile = resolveJobFile(workspace, "job-0");
  const prunedLogFile = resolveJobLogFile(workspace, "job-0");
  const retainedJobFile = resolveJobFile(workspace, "job-50");
  const retainedLogFile = resolveJobLogFile(workspace, "job-50");
  const jobsDir = path.dirname(prunedJobFile);

  assert.equal(fs.existsSync(retainedJobFile), true);
  assert.equal(fs.existsSync(retainedLogFile), true);

  const savedState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(savedState.jobs.length, 50);
  assert.deepEqual(
    savedState.jobs.map((job) => job.id),
    Array.from({ length: 50 }, (_, index) => `job-${50 - index}`)
  );
  assert.deepEqual(
    fs.readdirSync(jobsDir).sort(),
    Array.from({ length: 50 }, (_, index) => `job-${index + 1}`)
      .flatMap((jobId) => [`${jobId}.json`, `${jobId}.log`])
      .sort()
  );
});

test("saveState and writeJobFile persist valid JSON without leaving temp files", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = resolveJobsDir(workspace);
  const jobId = "job-atomic-test";

  saveState(workspace, {
    version: 1,
    config: { stopReviewGate: true },
    jobs: [{ id: jobId, status: "queued", updatedAt: "2026-12-08T10:00:00.000Z" }]
  });
  const jobFile = writeJobFile(workspace, jobId, { id: jobId, status: "queued" });

  const statePayload = JSON.parse(fs.readFileSync(resolveStateFile(workspace), "utf8"));
  const jobPayload = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  assert.equal(statePayload.config.stopReviewGate, true);
  assert.equal(statePayload.jobs[0].id, jobId);
  assert.equal(jobPayload.status, "queued");
  assert.equal(
    fs.readdirSync(stateDir).some((entry) => entry.endsWith(".tmp")),
    false
  );
  assert.equal(
    fs.readdirSync(jobsDir).some((entry) => entry.endsWith(".tmp")),
    false
  );
});
