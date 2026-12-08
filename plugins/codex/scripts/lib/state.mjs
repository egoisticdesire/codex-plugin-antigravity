// Modified from openai/codex-plugin-cc for Google Antigravity.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const PLUGIN_DATA_ENV_KEYS = ["PLUGIN_DATA", "CODEX_PLUGIN_DATA"];
const STATE_FILE_NAME = "state.json";
const JOBS_DIR_NAME = "jobs";
const LOCK_FILE_NAME = ".state.lock";
const MAX_JOBS = 50;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 10000;
const LOCK_BACKOFF_MS = 10;
const JOB_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const LOCK_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const activeStateLocks = new Map();

/** Resolves the per-user temporary fallback root directory when no plugin data env var is set. */
function resolveFallbackStateRoot() {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  return path.join(os.tmpdir(), uid == null ? "codex-companion" : `codex-companion-${uid}`);
}

/** Resolves the configured plugin data directory from supported environment variables. */
export function resolvePluginDataDir(env = process.env) {
  for (const key of PLUGIN_DATA_ENV_KEYS) {
    const value = env?.[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function nowIso() {
  return new Date().toISOString();
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: {
      stopReviewGate: false
    },
    jobs: []
  };
}

export function resolveStateDir(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  const pluginDataDir = resolvePluginDataDir();
  const stateRoot = pluginDataDir ? path.join(pluginDataDir, "state") : resolveFallbackStateRoot();
  return path.join(stateRoot, `${slug}-${hash}`);
}

/** Validates job identifiers so file paths cannot escape the jobs directory. */
function assertValidJobId(jobId) {
  if (typeof jobId !== "string" || jobId === "." || jobId === ".." || !JOB_ID_PATTERN.test(jobId)) {
    throw new Error(`Invalid Codex job ID: ${String(jobId)}`);
  }
  return jobId;
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

export function ensureStateDir(cwd) {
  fs.mkdirSync(resolveStateDir(cwd), { recursive: true, mode: PRIVATE_DIR_MODE });
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true, mode: PRIVATE_DIR_MODE });
}

export function loadState(cwd) {
  const stateFile = resolveStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return defaultState();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return {
      ...defaultState(),
      ...parsed,
      config: {
        ...defaultState().config,
        ...(parsed.config ?? {})
      },
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
    };
  } catch {
    return defaultState();
  }
}

function pruneJobs(jobs) {
  return [...jobs]
    .sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
    .slice(0, MAX_JOBS);
}

function removeFileIfExists(filePath) {
  if (!filePath) {
    return;
  }
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }
}

/** Checks whether a local process ID no longer exists. */
function isProcessMissing(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

/** Determines whether an existing lockfile belongs to a dead or timed-out holder. */
function isStaleLockFile(lockPath) {
  try {
    const stats = fs.statSync(lockPath);
    if (Date.now() - stats.mtimeMs > LOCK_STALE_MS) {
      return true;
    }
    const content = fs.readFileSync(lockPath, "utf8").trim();
    if (!content) {
      return false;
    }
    const ownerPid = Number.parseInt(content, 10);
    return Number.isInteger(ownerPid) && ownerPid > 1 && ownerPid !== process.pid && isProcessMissing(ownerPid);
  } catch (error) {
    return error?.code === "ENOENT";
  }
}

/** Runs a synchronous state mutation under a re-entrant cross-process lockfile. */
function withStateLock(cwd, fn) {
  ensureStateDir(cwd);
  const lockPath = path.join(resolveStateDir(cwd), LOCK_FILE_NAME);
  const depth = activeStateLocks.get(lockPath) ?? 0;
  if (depth > 0) {
    activeStateLocks.set(lockPath, depth + 1);
    try {
      return fn();
    } finally {
      activeStateLocks.set(lockPath, depth);
    }
  }

  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", PRIVATE_FILE_MODE);
      try {
        fs.writeFileSync(fd, `${process.pid}\n`, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
      if (isStaleLockFile(lockPath)) {
        removeFileIfExists(lockPath);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for state lock: ${lockPath}`);
      }
      Atomics.wait(LOCK_WAIT_BUFFER, 0, 0, LOCK_BACKOFF_MS);
    }
  }

  activeStateLocks.set(lockPath, 1);
  try {
    return fn();
  } finally {
    activeStateLocks.delete(lockPath);
    removeFileIfExists(lockPath);
  }
}

/** Atomically writes JSON via a temporary staging file and rename to prevent partial reads. */
export function writeJsonAtomic(filePath, value, mode = PRIVATE_FILE_MODE) {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    removeFileIfExists(tempPath);
    throw error;
  }
}

export function saveState(cwd, state) {
  return withStateLock(cwd, () => {
    const previousJobs = loadState(cwd).jobs;
    ensureStateDir(cwd);
    const nextJobs = pruneJobs(state.jobs ?? []);
    const nextState = {
      version: STATE_VERSION,
      config: {
        ...defaultState().config,
        ...(state.config ?? {})
      },
      jobs: nextJobs
    };

    writeJsonAtomic(resolveStateFile(cwd), nextState);

    const retainedIds = new Set(nextJobs.map((job) => job.id));
    for (const job of previousJobs) {
      if (retainedIds.has(job.id)) {
        continue;
      }
      removeJobFile(resolveJobFile(cwd, job.id));
      removeFileIfExists(job.logFile);
    }

    return nextState;
  });
}

export function updateState(cwd, mutate) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd);
    mutate(state);
    return saveState(cwd, state);
  });
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...jobPatch
      });
      return;
    }
    state.jobs[existingIndex] = {
      ...state.jobs[existingIndex],
      ...jobPatch,
      updatedAt: timestamp
    };
  });
}

export function listJobs(cwd) {
  return loadState(cwd).jobs;
}

export function setConfig(cwd, key, value) {
  return updateState(cwd, (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  });
}

export function getConfig(cwd) {
  return loadState(cwd).config;
}

export function writeJobFile(cwd, jobId, payload) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  writeJsonAtomic(jobFile, payload);
  return jobFile;
}

export function readJobFile(jobFile) {
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}

function removeJobFile(jobFile) {
  removeFileIfExists(jobFile);
}

export function resolveJobLogFile(cwd, jobId) {
  const safeJobId = assertValidJobId(jobId);
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${safeJobId}.log`);
}

export function resolveJobFile(cwd, jobId) {
  const safeJobId = assertValidJobId(jobId);
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${safeJobId}.json`);
}
