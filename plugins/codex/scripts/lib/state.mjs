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
const GLOBAL_CONFIG_FILE_NAME = "config.json";
const JOBS_DIR_NAME = "jobs";
const LOCK_FILE_NAME = ".state.lock";
const GLOBAL_CONFIG_LOCK_NAME = ".config.lock";
const MAX_JOBS = 50;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 4000;
const EMPTY_LOCK_STALE_MS = 500;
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

/** Resolves the shared root folder holding per-workspace Codex state directories. */
export function resolveStateRoot(env = process.env) {
  const pluginDataDir = resolvePluginDataDir(env);
  return pluginDataDir ? path.join(pluginDataDir, "state") : resolveFallbackStateRoot();
}

function nowIso() {
  return new Date().toISOString();
}

function isActiveJob(job) {
  return job?.status === "queued" || job?.status === "running";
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

function defaultGlobalConfig() {
  return {
    version: STATE_VERSION,
    threadMode: "mark-read"
  };
}

/** Verifies that an existing directory is non-symlink, owned by the current UID, and private on Unix. */
export function assertSafeDirectory(dirPath) {
  const stats = fs.lstatSync(dirPath);
  if (stats.isSymbolicLink()) {
    throw new Error(`Refusing to use symlinked Codex directory: ${dirPath}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`Expected directory for Codex state: ${dirPath}`);
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
      throw new Error(`Refusing to use Codex directory owned by another user: ${dirPath}`);
    }
    if ((stats.mode & 0o077) !== 0) {
      fs.chmodSync(dirPath, PRIVATE_DIR_MODE);
    }
  }
  return stats;
}

/** Verifies directory safety when present, returning null if the directory does not exist. */
export function assertSafeExistingDir(dirPath) {
  try {
    return assertSafeDirectory(dirPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** Verifies that an existing file is a regular non-symlink file owned by the current UID. */
export function assertSafeExistingFile(filePath) {
  let stats;
  try {
    stats = fs.lstatSync(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`Refusing to use non-regular Codex state file: ${filePath}`);
  }
  if (process.platform !== "win32" && typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error(`Refusing to use Codex state file owned by another user: ${filePath}`);
  }
  return stats;
}

/** Creates a private non-symlink directory owned by the current user. */
export function ensurePrivateDir(dirPath) {
  const existing = assertSafeExistingDir(dirPath);
  if (existing) {
    return existing;
  }
  const parentDir = path.dirname(dirPath);
  if (parentDir && parentDir !== dirPath && !fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  }
  try {
    fs.mkdirSync(dirPath, { recursive: false, mode: PRIVATE_DIR_MODE });
  } catch (error) {
    if (error?.code !== "EEXIST") {
      throw error;
    }
  }
  return assertSafeDirectory(dirPath);
}

export function resolveStateDir(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(canonicalWorkspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  const stateRoot = resolveStateRoot();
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
  ensurePrivateDir(resolveStateRoot());
  ensurePrivateDir(resolveStateDir(cwd));
  ensurePrivateDir(resolveJobsDir(cwd));
}

export function loadState(cwd) {
  assertSafeExistingDir(resolveStateRoot());
  assertSafeExistingDir(resolveStateDir(cwd));
  const stateFile = resolveStateFile(cwd);
  const fileStats = assertSafeExistingFile(stateFile);
  if (!fileStats) {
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
  const sorted = [...jobs].sort((left, right) =>
    String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? ""))
  );
  const active = [];
  const terminal = [];
  for (const job of sorted) {
    if (isActiveJob(job)) {
      active.push(job);
    } else {
      terminal.push(job);
    }
  }
  return [...active, ...terminal.slice(0, MAX_JOBS)].sort((left, right) =>
    String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? ""))
  );
}

function canonicalizePath(targetPath) {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/** Checks that a path points to a non-symlink file (or socket when allowed) inside the given directory. */
export function isContainedPathInDir(baseDir, candidatePath, options = {}) {
  if (!candidatePath || typeof candidatePath !== "string") {
    return false;
  }
  let stats;
  try {
    stats = fs.lstatSync(candidatePath);
  } catch {
    return false;
  }
  const allowSocket = Boolean(options.allowSocket);
  if (stats.isSymbolicLink() || (!stats.isFile() && !(allowSocket && stats.isSocket()))) {
    return false;
  }
  if (process.platform !== "win32" && typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    return false;
  }
  const resolvedBase = canonicalizePath(baseDir);
  const resolvedParent = canonicalizePath(path.dirname(candidatePath));
  const resolvedCandidate = path.join(resolvedParent, path.basename(candidatePath));
  const rel = path.relative(resolvedBase, resolvedCandidate);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Checks that a file path points to a non-symlink regular file contained inside the given directory. */
export function isContainedRegularFile(baseDir, candidatePath) {
  return isContainedPathInDir(baseDir, candidatePath);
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

function createLockToken() {
  const hr = typeof process.hrtime?.bigint === "function" ? process.hrtime.bigint().toString(36) : String(Date.now());
  return `${process.pid}:${hr}:${Math.random().toString(36).slice(2, 10)}`;
}

const LIVE_LOCK_MAX_STALE_MS = 120_000;
const RECLAIM_LOCK_STALE_MS = 1000;
const WINDOWS_RENAME_MAX_ATTEMPTS = 5;
const WINDOWS_RENAME_RETRY_DELAY_MS = 15;
const WINDOWS_TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const SYNC_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

/** Returns true when a lockfile error reflects transient Windows file contention. */
function isWindowsTransientLockError(error, platform = process.platform) {
  const code = error && /** @type {NodeJS.ErrnoException} */ (error).code;
  return platform === "win32" && typeof code === "string" && WINDOWS_TRANSIENT_RENAME_CODES.has(code);
}

/** Sleeps synchronously for brief Windows file-lock retry windows without busy spinning. */
function sleepSync(delayMs) {
  try {
    Atomics.wait(SYNC_SLEEP_BUFFER, 0, 0, delayMs);
  } catch {
    // Fall back gracefully if Atomics.wait is unsupported on the current thread.
  }
}

/** Renames a temp file over the target with bounded Windows transient-lock retries. */
export function renameFileWithWindowsRetry(
  tempPath,
  filePath,
  platform = process.platform,
  renameImpl = fs.renameSync
) {
  for (let attempt = 1; attempt <= WINDOWS_RENAME_MAX_ATTEMPTS; attempt += 1) {
    try {
      renameImpl(tempPath, filePath);
      return;
    } catch (error) {
      const code = error && /** @type {NodeJS.ErrnoException} */ (error).code;
      const shouldRetry =
        platform === "win32" &&
        typeof code === "string" &&
        WINDOWS_TRANSIENT_RENAME_CODES.has(code) &&
        attempt < WINDOWS_RENAME_MAX_ATTEMPTS;
      if (!shouldRetry) {
        throw error;
      }
      sleepSync(WINDOWS_RENAME_RETRY_DELAY_MS);
    }
  }
}

/** Inspects an existing lockfile without treating ENOENT under contention as a stale lock to delete. */
function inspectLockFile(lockPath, staleMs = LOCK_STALE_MS) {
  let stats;
  try {
    stats = fs.lstatSync(lockPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { status: "gone" };
    }
    if (isWindowsTransientLockError(error)) {
      return { status: "held" };
    }
    throw error;
  }

  if (stats.isSymbolicLink() || !stats.isFile()) {
    return { status: "stale", dev: stats.dev, ino: stats.ino, content: null };
  }

  let rawContent;
  try {
    rawContent = fs.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { status: "gone" };
    }
    if (isWindowsTransientLockError(error)) {
      return { status: "held" };
    }
    throw error;
  }

  const content = rawContent.trim();
  const ageMs = Math.max(0, Date.now() - stats.mtimeMs);
  if (!content) {
    return ageMs > EMPTY_LOCK_STALE_MS
      ? { status: "stale", dev: stats.dev, ino: stats.ino, content: "" }
      : { status: "held" };
  }

  const ownerPid = Number.parseInt(content.split(":")[0], 10);
  if (Number.isInteger(ownerPid) && ownerPid > 1 && ownerPid !== process.pid) {
    if (isProcessMissing(ownerPid)) {
      return { status: "stale", dev: stats.dev, ino: stats.ino, content };
    }
    const liveCeilingMs = Math.max(staleMs, LIVE_LOCK_MAX_STALE_MS);
    return ageMs > liveCeilingMs
      ? { status: "stale", dev: stats.dev, ino: stats.ino, content }
      : { status: "held" };
  }

  if (ageMs > staleMs) {
    return { status: "stale", dev: stats.dev, ino: stats.ino, content };
  }

  return { status: "held" };
}

/** Reclaims a stale lock under a serialized .reclaim side-lock and returns true only when removed. */
function reclaimStaleLock(lockPath, snapshot) {
  const reclaimLockPath = `${lockPath}.reclaim`;
  let reclaimFd = null;
  try {
    reclaimFd = fs.openSync(reclaimLockPath, "wx", PRIVATE_FILE_MODE);
    try {
      fs.writeFileSync(reclaimFd, `${process.pid}:${Date.now()}\n`, "utf8");
    } finally {
      fs.closeSync(reclaimFd);
    }
  } catch (error) {
    if (error?.code === "EEXIST") {
      try {
        const reclaimStats = fs.lstatSync(reclaimLockPath);
        let reclaimOwnerDead = false;
        try {
          const rawReclaim = fs.readFileSync(reclaimLockPath, "utf8").trim();
          const reclaimOwnerPid = Number.parseInt(rawReclaim.split(":")[0], 10);
          reclaimOwnerDead =
            Number.isInteger(reclaimOwnerPid) &&
            reclaimOwnerPid > 1 &&
            reclaimOwnerPid !== process.pid &&
            isProcessMissing(reclaimOwnerPid);
        } catch {
          reclaimOwnerDead = false;
        }
        if (reclaimOwnerDead || Date.now() - reclaimStats.mtimeMs > RECLAIM_LOCK_STALE_MS) {
          removeFileIfExists(reclaimLockPath);
        }
      } catch {
        // Ignore transient errors while checking stale reclaim side-lock.
      }
      return false;
    }
    if (isWindowsTransientLockError(error)) {
      return false;
    }
    throw error;
  }

  try {
    let currentStats;
    try {
      currentStats = fs.lstatSync(lockPath);
    } catch (error) {
      if (error?.code === "ENOENT" || isWindowsTransientLockError(error)) {
        return false;
      }
      throw error;
    }

    if (currentStats.dev !== snapshot.dev || currentStats.ino !== snapshot.ino) {
      return false;
    }

    if (snapshot.content !== null) {
      let currentContent;
      try {
        currentContent = fs.readFileSync(lockPath, "utf8").trim();
      } catch (error) {
        if (error?.code === "ENOENT" || isWindowsTransientLockError(error)) {
          return false;
        }
        throw error;
      }
      if (currentContent !== snapshot.content) {
        return false;
      }
    }

    const tombstone = `${lockPath}.stale.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    try {
      fs.renameSync(lockPath, tombstone);
    } catch (error) {
      if (error?.code === "ENOENT" || isWindowsTransientLockError(error)) {
        return false;
      }
      throw error;
    }

    let reclaimed = true;
    try {
      if (snapshot.content !== null) {
        const movedContent = fs.readFileSync(tombstone, "utf8").trim();
        if (movedContent !== snapshot.content && !fs.existsSync(lockPath)) {
          try {
            fs.renameSync(tombstone, lockPath);
            reclaimed = false;
          } catch {
            // Discard tombstone if another lock holder already raced ahead.
          }
        }
      }
    } catch {
      // Ignore read failures before unlinking tombstone.
    } finally {
      if (reclaimed) {
        try {
          removeFileIfExists(tombstone);
        } catch {
          // Best-effort tombstone cleanup.
        }
      }
    }
    return reclaimed;
  } finally {
    try {
      removeFileIfExists(reclaimLockPath);
    } catch {
      // Best-effort side-lock cleanup.
    }
  }
}

/** Attempts one exclusive lock acquisition, atomically reclaiming a verified stale lock when found. */
export function tryAcquireLockOnce(lockPath, staleMs = LOCK_STALE_MS) {
  const token = createLockToken();
  try {
    const fd = fs.openSync(lockPath, "wx", PRIVATE_FILE_MODE);
    try {
      fs.writeFileSync(fd, `${token}\n`, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    return { acquired: true, token };
  } catch (error) {
    if (isWindowsTransientLockError(error)) {
      return { acquired: false, retryImmediately: false };
    }
    if (error?.code !== "EEXIST") {
      throw error;
    }
    const inspected = inspectLockFile(lockPath, staleMs);
    if (inspected.status === "stale") {
      const reclaimed = reclaimStaleLock(lockPath, inspected);
      return { acquired: false, retryImmediately: reclaimed };
    }
    if (inspected.status === "gone") {
      return { acquired: false, retryImmediately: true };
    }
    return { acquired: false, retryImmediately: false };
  }
}

/** Releases a lockfile only when its contents still match the caller's ownership token. */
export function releaseLockFile(lockPath, token) {
  if (!lockPath || !token) {
    return;
  }
  for (let attempt = 1; attempt <= WINDOWS_RENAME_MAX_ATTEMPTS; attempt += 1) {
    try {
      const stats = fs.lstatSync(lockPath);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        return;
      }
      const current = fs.readFileSync(lockPath, "utf8").trim();
      if (current !== token.trim()) {
        return;
      }
      removeFileIfExists(lockPath);
      return;
    } catch (error) {
      if (error?.code === "ENOENT") {
        return;
      }
      if (isWindowsTransientLockError(error)) {
        if (attempt < WINDOWS_RENAME_MAX_ATTEMPTS) {
          sleepSync(WINDOWS_RENAME_RETRY_DELAY_MS);
          continue;
        }
        return;
      }
      throw error;
    }
  }
}

/** Runs a synchronous mutation under a re-entrant cross-process lockfile. */
function withLockFile(lockPath, fn) {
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
  let lockToken = null;
  while (true) {
    const attempt = tryAcquireLockOnce(lockPath, LOCK_STALE_MS);
    if (attempt.acquired) {
      lockToken = attempt.token;
      break;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for state lock: ${lockPath}`);
    }
    if (!attempt.retryImmediately) {
      Atomics.wait(LOCK_WAIT_BUFFER, 0, 0, LOCK_BACKOFF_MS);
    }
  }

  activeStateLocks.set(lockPath, 1);
  try {
    return fn();
  } finally {
    activeStateLocks.delete(lockPath);
    releaseLockFile(lockPath, lockToken);
  }
}

/** Runs a synchronous workspace state operation under a re-entrant cross-process lockfile. */
export function withStateLock(cwd, fn) {
  ensureStateDir(cwd);
  return withLockFile(path.join(resolveStateDir(cwd), LOCK_FILE_NAME), fn);
}

/** Runs a synchronous global config mutation under a re-entrant cross-process lockfile. */
function withGlobalConfigLock(fn, env = process.env) {
  const stateRoot = resolveStateRoot(env);
  ensurePrivateDir(stateRoot);
  return withLockFile(path.join(stateRoot, GLOBAL_CONFIG_LOCK_NAME), fn);
}

/** Serializes JSON atomically to disk with private mode and Windows rename retries. */
export function writeJsonAtomic(filePath, value, mode = PRIVATE_FILE_MODE) {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode });
    renameFileWithWindowsRetry(tempPath, filePath);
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
    const jobsDir = resolveJobsDir(cwd);
    for (const job of previousJobs) {
      if (retainedIds.has(job.id)) {
        continue;
      }
      try {
        removeJobFile(resolveJobFile(cwd, job.id));
        if (isContainedRegularFile(jobsDir, job.logFile)) {
          removeFileIfExists(job.logFile);
        }
      } catch {
        // Keep pruning remaining dropped jobs if an older record fails validation.
      }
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

/** Resolves the shared global plugin config file path across all workspaces. */
export function resolveGlobalConfigFile(env = process.env) {
  return path.join(resolveStateRoot(env), GLOBAL_CONFIG_FILE_NAME);
}

/** Reads the shared global plugin config, falling back to defaults when missing or corrupt. */
export function getGlobalConfig(env = process.env) {
  assertSafeExistingDir(resolveStateRoot(env));
  const configFile = resolveGlobalConfigFile(env);
  const fileStats = assertSafeExistingFile(configFile);
  if (!fileStats) {
    return defaultGlobalConfig();
  }

  let raw;
  try {
    raw = fs.readFileSync(configFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return defaultGlobalConfig();
    }
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return defaultGlobalConfig();
    }
    throw error;
  }

  return {
    ...defaultGlobalConfig(),
    ...(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {})
  };
}

/** Atomically updates a single key in the shared global plugin config. */
export function setGlobalConfig(key, value, env = process.env) {
  return withGlobalConfigLock(() => {
    const current = getGlobalConfig(env);
    const nextConfig = {
      ...current,
      version: STATE_VERSION,
      [key]: value
    };
    writeJsonAtomic(resolveGlobalConfigFile(env), nextConfig);
    return nextConfig;
  }, env);
}

export function writeJobFile(cwd, jobId, payload) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  writeJsonAtomic(jobFile, payload);
  return jobFile;
}

export function readJobFile(jobFile) {
  assertSafeExistingFile(jobFile);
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
