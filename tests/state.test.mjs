// Modified from openai/codex-plugin-cc for Google Antigravity.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

import { makeTempDir } from "./helpers.mjs";
import {
  getGlobalConfig,
  readJobFile,
  releaseLockFile,
  renameFileWithWindowsRetry,
  resolveGlobalConfigFile,
  resolveJobFile,
  resolveJobLogFile,
  resolveJobsDir,
  resolveStateDir,
  resolveStateFile,
  saveState,
  setGlobalConfig,
  tryAcquireLockOnce,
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

test("resolveJobFile and resolveJobLogFile reject path traversal job IDs", () => {
  const workspace = makeTempDir();
  assert.throws(() => resolveJobFile(workspace, "../escape"), /Invalid Codex job ID/);
  assert.throws(() => resolveJobLogFile(workspace, "nested/escape"), /Invalid Codex job ID/);
  assert.throws(() => resolveJobFile(workspace, ".."), /Invalid Codex job ID/);
});

test("state files and fallback directories use restrictive permissions on Unix", { skip: process.platform === "win32" }, () => {
  const workspace = makeTempDir();
  const previousPluginData = process.env.PLUGIN_DATA;
  const previousCodexPluginData = process.env.CODEX_PLUGIN_DATA;
  delete process.env.PLUGIN_DATA;
  delete process.env.CODEX_PLUGIN_DATA;

  try {
    const stateDir = resolveStateDir(workspace);
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (uid != null) {
      assert.equal(stateDir.includes(`codex-companion-${uid}`), true);
    }

    saveState(workspace, {
      version: 1,
      config: { stopReviewGate: false },
      jobs: [{ id: "job-perm", status: "queued", updatedAt: "2026-12-08T10:00:00.000Z" }]
    });
    const jobFile = writeJobFile(workspace, "job-perm", { id: "job-perm", status: "queued" });

    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(resolveJobsDir(workspace)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(resolveStateFile(workspace)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(jobFile).mode & 0o777, 0o600);
  } finally {
    if (previousPluginData != null) {
      process.env.PLUGIN_DATA = previousPluginData;
    }
    if (previousCodexPluginData != null) {
      process.env.CODEX_PLUGIN_DATA = previousCodexPluginData;
    }
  }
});

test("concurrent cross-process updateState preserves both job records and job files", async () => {
  const workspace = makeTempDir();
  const stateModuleUrl = pathToFileURL(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../plugins/codex/scripts/lib/state.mjs")
  ).href;

  function runWorker(prefix) {
    return new Promise((resolve, reject) => {
      const script = [
        `import { upsertJob, writeJobFile } from ${JSON.stringify(stateModuleUrl)};`,
        `const workspace = process.argv[1];`,
        `const prefix = process.argv[2];`,
        `for (let i = 0; i < 10; i += 1) {`,
        `  const id = prefix + "-" + i;`,
        `  writeJobFile(workspace, id, { id, status: "running", seq: i });`,
        `  upsertJob(workspace, { id, status: "running", seq: i });`,
        `}`
      ].join("\n");
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, workspace, prefix], {
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("exit", (code) => {
        if (code !== 0) {
          reject(new Error(`Worker ${prefix} failed (${code}): ${stderr}`));
        } else {
          resolve();
        }
      });
    });
  }

  await Promise.all([runWorker("proc-a"), runWorker("proc-b")]);

  const saved = JSON.parse(fs.readFileSync(resolveStateFile(workspace), "utf8"));
  const ids = new Set(saved.jobs.map((job) => job.id));
  for (let i = 0; i < 10; i += 1) {
    assert.equal(ids.has(`proc-a-${i}`), true);
    assert.equal(ids.has(`proc-b-${i}`), true);
    assert.equal(readJobFile(resolveJobFile(workspace, `proc-a-${i}`)).status, "running");
    assert.equal(readJobFile(resolveJobFile(workspace, `proc-b-${i}`)).status, "running");
  }
  assert.equal(fs.existsSync(path.join(resolveStateDir(workspace), ".state.lock")), false);
});

test("pruneJobs retains active jobs beyond the 50-record terminal history limit", () => {
  const workspace = makeTempDir();
  const activeJob = {
    id: "job-active-oldest",
    status: "running",
    updatedAt: "2025-01-01T00:00:00.000Z"
  };
  const completedJobs = Array.from({ length: 55 }, (_, index) => ({
    id: `job-done-${index}`,
    status: "completed",
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString()
  }));

  const saved = saveState(workspace, {
    version: 1,
    config: { stopReviewGate: false },
    jobs: [activeJob, ...completedJobs]
  });

  assert.equal(saved.jobs.some((job) => job.id === "job-active-oldest"), true);
  assert.equal(saved.jobs.filter((job) => job.status === "completed").length, 50);
});

test("saveState never unlinks external logFile paths and tryAcquireLockOnce respects lock tokens", () => {
  const workspace = makeTempDir();
  const outsideDir = makeTempDir();
  const outsideFile = path.join(outsideDir, "victim.log");
  fs.writeFileSync(outsideFile, "keep me\n", "utf8");

  const staleOrDrop = {
    id: "job-drop-external",
    status: "completed",
    logFile: outsideFile,
    updatedAt: "2025-01-01T00:00:00.000Z"
  };
  const replacements = Array.from({ length: 50 }, (_, index) => ({
    id: `job-keep-${index}`,
    status: "completed",
    updatedAt: new Date(Date.UTC(2026, 0, 2, 0, index, 0)).toISOString()
  }));

  saveState(workspace, { version: 1, config: { stopReviewGate: false }, jobs: [staleOrDrop] });
  saveState(workspace, { version: 1, config: { stopReviewGate: false }, jobs: replacements });
  assert.equal(fs.existsSync(outsideFile), true);

  const lockPath = path.join(resolveStateDir(workspace), ".unit.lock");
  const lock1 = tryAcquireLockOnce(lockPath);
  assert.equal(lock1.acquired, true);
  const lock2 = tryAcquireLockOnce(lockPath);
  assert.equal(lock2.acquired, false);
  assert.equal(lock2.retryImmediately, false);
  assert.equal(fs.existsSync(lockPath), true);
  releaseLockFile(lockPath, "wrong-token");
  assert.equal(fs.existsSync(lockPath), true);
  releaseLockFile(lockPath, lock1.token);
  assert.equal(fs.existsSync(lockPath), false);
});

test("tryAcquireLockOnce prioritizes owner PID liveness over staleMs and renameFileWithWindowsRetry retries transient locks", async (t) => {
  const workspace = makeTempDir();
  const lockPath = path.join(resolveStateDir(workspace), ".liveness.lock");
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const deadPid = deadChild.pid;
  await new Promise((resolve) => deadChild.once("exit", resolve));
  fs.writeFileSync(lockPath, `${deadPid}:${Date.now()}:dead-token`, "utf8");
  const deadReclaim = tryAcquireLockOnce(lockPath, 60_000);
  assert.equal(deadReclaim.acquired, false);
  assert.equal(deadReclaim.retryImmediately, true);
  const deadAcquire = tryAcquireLockOnce(lockPath, 60_000);
  assert.equal(deadAcquire.acquired, true);
  releaseLockFile(lockPath, deadAcquire.token);

  const liveChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => {
    try {
      liveChild.kill("SIGTERM");
    } catch {}
  });
  fs.writeFileSync(lockPath, `${liveChild.pid}:${Date.now()}:live-token`, "utf8");
  const pastTime = new Date(Date.now() - 2000);
  fs.utimesSync(lockPath, pastTime, pastTime);
  const liveAttempt = tryAcquireLockOnce(lockPath, 50);
  assert.equal(liveAttempt.acquired, false);
  assert.equal(liveAttempt.retryImmediately, false);
  fs.unlinkSync(lockPath);

  let transientAttempts = 0;
  renameFileWithWindowsRetry("tmp.json", "state.json", "win32", () => {
    transientAttempts += 1;
    if (transientAttempts < 3) {
      const error = new Error("busy");
      error.code = transientAttempts === 1 ? "EPERM" : "EBUSY";
      throw error;
    }
  });
  assert.equal(transientAttempts, 3);

  assert.throws(
    () =>
      renameFileWithWindowsRetry("tmp.json", "state.json", "linux", () => {
        const error = new Error("denied");
        error.code = "EPERM";
        throw error;
      }),
    /denied/
  );
});

test("tryAcquireLockOnce honors live .reclaim side-lock without spin and cleans dead .reclaim side-lock", async () => {
  const workspace = makeTempDir();
  const lockPath = path.join(resolveStateDir(workspace), ".reclaim-test.lock");
  const reclaimPath = `${lockPath}.reclaim`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const deadPid = deadChild.pid;
  await new Promise((resolve) => deadChild.once("exit", resolve));
  fs.writeFileSync(lockPath, `${deadPid}:${Date.now()}:stale-token`, "utf8");
  fs.writeFileSync(reclaimPath, `${process.pid}:${Date.now()}\n`, "utf8");

  const liveSideLockAttempt = tryAcquireLockOnce(lockPath, 60_000);
  assert.equal(liveSideLockAttempt.acquired, false);
  assert.equal(liveSideLockAttempt.retryImmediately, false);
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(fs.existsSync(reclaimPath), true);

  fs.writeFileSync(reclaimPath, `${deadPid}:${Date.now()}\n`, "utf8");
  const deadSideLockAttempt = tryAcquireLockOnce(lockPath, 60_000);
  assert.equal(deadSideLockAttempt.acquired, false);
  assert.equal(deadSideLockAttempt.retryImmediately, false);
  assert.equal(fs.existsSync(reclaimPath), false);

  const reclaimAttempt = tryAcquireLockOnce(lockPath, 60_000);
  assert.equal(reclaimAttempt.acquired, false);
  assert.equal(reclaimAttempt.retryImmediately, true);

  const acquireAttempt = tryAcquireLockOnce(lockPath, 60_000);
  assert.equal(acquireAttempt.acquired, true);
  releaseLockFile(lockPath, acquireAttempt.token);
});

test("resolveStateDir normalizes symlink basenames via canonical workspace path", (t) => {
  const container = makeTempDir();
  const realWorkspace = path.join(container, "real-project-dir");
  const symlinkWorkspace = path.join(container, "alias-link-name");
  fs.mkdirSync(realWorkspace, { recursive: true });

  try {
    fs.symlinkSync(realWorkspace, symlinkWorkspace, "dir");
  } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") {
      t.skip(`symlink creation blocked (${error.code})`);
      return;
    }
    throw error;
  }

  assert.equal(resolveStateDir(symlinkWorkspace), resolveStateDir(realWorkspace));
});

test("global config defaults to mark-read, persists atomically, and recovers from corrupt JSON", () => {
  const pluginDataDir = makeTempDir();
  const env = { CODEX_PLUGIN_DATA: pluginDataDir };

  assert.equal(getGlobalConfig(env).threadMode, "mark-read");
  const configFile = resolveGlobalConfigFile(env);
  assert.equal(configFile, path.join(pluginDataDir, "state", "config.json"));

  const updated = setGlobalConfig("threadMode", "archive", env);
  assert.equal(updated.threadMode, "archive");
  assert.equal(getGlobalConfig(env).threadMode, "archive");

  fs.writeFileSync(configFile, "{corrupt json", "utf8");
  assert.equal(getGlobalConfig(env).threadMode, "mark-read");

  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
    setGlobalConfig("threadMode", "ephemeral", env);
    fs.chmodSync(configFile, 0o000);
    try {
      assert.throws(() => getGlobalConfig(env), /EACCES|EPERM/);
    } finally {
      fs.chmodSync(configFile, 0o600);
    }
  }
});
