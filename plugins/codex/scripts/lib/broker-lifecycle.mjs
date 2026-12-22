// Modified from openai/codex-plugin-cc for Google Antigravity.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBrokerEndpoint, parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { getProcessIdentity, isProcessMatchingPattern, terminateProcessTree } from "./process.mjs";
import {
  assertSafeExistingDir,
  assertSafeExistingFile,
  ensurePrivateDir,
  isContainedPathInDir,
  releaseLockFile,
  resolveStateDir,
  resolveStateRoot,
  tryAcquireLockOnce,
  writeJsonAtomic
} from "./state.mjs";

export const PID_FILE_ENV = "CODEX_COMPANION_APP_SERVER_PID_FILE";
export const LOG_FILE_ENV = "CODEX_COMPANION_APP_SERVER_LOG_FILE";
export const BROKER_PROTOCOL_VERSION = 2;
const BROKER_STATE_FILE = "broker.json";
const BROKER_LOCK_FILE = ".broker.lock";
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const UNIX_SOCKET_PATH_SAFE_MAX_BYTES = 96;
const BROKER_LOCK_TIMEOUT_MS = 10000;
const BROKER_LOCK_STALE_MS = 3000;
const BROKER_LOCK_BACKOFF_MS = 25;
const WINDOWS_BUSY_UNLINK_CODES = new Set(["EBUSY", "EPERM"]);
const BROKER_SCRIPT_PATTERN = /app-server-broker\.mjs/;
const inProcessBrokerQueues = new Map();

/** Unlinks a broker runtime file if present, tolerating Windows open-handle locks. */
export function unlinkIfExists(filePath, platform = process.platform) {
  if (!filePath) {
    return;
  }
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    const code = error && "code" in error ? error.code : null;
    if (code === "ENOENT") {
      return;
    }
    if (platform === "win32" && typeof code === "string" && WINDOWS_BUSY_UNLINK_CODES.has(code)) {
      return;
    }
    throw error;
  }
}

/** Creates an isolated directory for broker IPC files, falling back to /tmp when os.tmpdir() risks sun_path overflow. */
export function createBrokerSessionDir(prefix = "cxc-") {
  let baseDir = os.tmpdir();
  if (process.platform !== "win32") {
    const sampleSocketLength = Buffer.byteLength(path.join(baseDir, `${prefix}XXXXXX`, "broker.sock"), "utf8");
    if (sampleSocketLength > UNIX_SOCKET_PATH_SAFE_MAX_BYTES) {
      try {
        fs.accessSync("/tmp", fs.constants.W_OK);
        baseDir = "/tmp";
      } catch {
        baseDir = os.tmpdir();
      }
    }
  }
  const sessionDir = fs.mkdtempSync(path.join(baseDir, prefix));
  if (process.platform !== "win32") {
    fs.chmodSync(sessionDir, PRIVATE_DIR_MODE);
  }
  return sessionDir;
}

function connectToEndpoint(endpoint) {
  const target = parseBrokerEndpoint(endpoint);
  return net.createConnection({ path: target.path });
}

/**
 * Probes a broker endpoint until it accepts a connection, hits permission denial, or times out.
 *
 * @param {string} endpoint
 * @param {number} [timeoutMs=2000]
 * @returns {Promise<"ready" | "permission-denied" | "unreachable">}
 */
export async function probeBrokerEndpoint(endpoint, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const remainingMs = Math.max(10, timeoutMs - (Date.now() - start));
    /** @type {"ready" | "permission-denied" | "retry"} */
    const status = await new Promise((resolve) => {
      const socket = connectToEndpoint(endpoint);
      let settled = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;
      const finish = (outcome) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(outcome);
      };
      timer = setTimeout(() => {
        socket.destroy();
        finish("retry");
      }, remainingMs);
      timer.unref?.();
      socket.on("connect", () => {
        socket.end();
        finish("ready");
      });
      socket.on("error", (error) => {
        const code = error && "code" in error ? error.code : null;
        if (code === "EPERM" || code === "EACCES") {
          finish("permission-denied");
          return;
        }
        finish("retry");
      });
    });
    if (status === "ready" || status === "permission-denied") {
      return status;
    }
    const pauseMs = Math.min(50, Math.max(0, timeoutMs - (Date.now() - start)));
    if (pauseMs <= 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  return "unreachable";
}

export async function waitForBrokerEndpoint(endpoint, timeoutMs = 2000) {
  return (await probeBrokerEndpoint(endpoint, timeoutMs)) === "ready";
}

/**
 * Sends broker/shutdown to a running broker endpoint and reports delivery, connection, or permission denial.
 *
 * @param {string} endpoint
 * @param {number} [timeoutMs=1500]
 * @returns {Promise<{ sent: boolean, permissionDenied: boolean, connected: boolean }>}
 */
export async function sendBrokerShutdown(endpoint, timeoutMs = 1500) {
  return await new Promise((resolve) => {
    const socket = connectToEndpoint(endpoint);
    let settled = false;
    let connected = false;
    let wroteShutdown = false;
    let timer = null;
    const finish = (outcome) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(outcome);
    };
    timer = setTimeout(() => {
      socket.destroy();
      finish({ sent: false, permissionDenied: false, connected });
    }, timeoutMs);
    timer.unref?.();
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify({ id: 1, method: "broker/shutdown", params: {} })}\n`);
      wroteShutdown = true;
    });
    socket.on("data", () => {
      socket.end();
      finish({ sent: true, permissionDenied: false, connected });
    });
    socket.on("error", (error) => {
      const code = error && "code" in error ? error.code : null;
      if (code === "EPERM" || code === "EACCES") {
        finish({ sent: false, permissionDenied: true, connected });
        return;
      }
      finish({ sent: wroteShutdown, permissionDenied: false, connected });
    });
    socket.on("close", () => {
      finish({ sent: wroteShutdown, permissionDenied: false, connected });
    });
  });
}

export function spawnBrokerProcess({ scriptPath, cwd, endpoint, pidFile, logFile, env = process.env }) {
  const logFd = fs.openSync(logFile, "a", PRIVATE_FILE_MODE);
  try {
    const args = [scriptPath, "serve", "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile];
    if (logFile) {
      args.push("--log-file", logFile);
    }
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true
    });
    child.on("error", () => {});
    child.unref();
    return child;
  } finally {
    fs.closeSync(logFd);
  }
}

function resolveBrokerStateFile(cwd) {
  return path.join(resolveStateDir(cwd), BROKER_STATE_FILE);
}

export function loadBrokerSession(cwd) {
  assertSafeExistingDir(resolveStateRoot());
  assertSafeExistingDir(resolveStateDir(cwd));
  const stateFile = resolveBrokerStateFile(cwd);
  if (!assertSafeExistingFile(stateFile)) {
    return null;
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    if (typeof parsed.endpoint !== "string" || !parsed.endpoint.trim()) {
      return null;
    }
    parseBrokerEndpoint(parsed.endpoint);
    return parsed;
  } catch {
    return null;
  }
}

export function saveBrokerSession(cwd, session) {
  ensurePrivateDir(resolveStateRoot());
  ensurePrivateDir(resolveStateDir(cwd));
  writeJsonAtomic(resolveBrokerStateFile(cwd), session);
}

export function clearBrokerSession(cwd) {
  unlinkIfExists(resolveBrokerStateFile(cwd));
}

/** Clears the saved broker metadata only when it still points to the given endpoint. */
export function clearBrokerSessionIfMatching(cwd, endpoint) {
  if (!endpoint) {
    return;
  }
  const current = loadBrokerSession(cwd);
  if (current?.endpoint === endpoint) {
    clearBrokerSession(cwd);
  }
}

/** Acquires the broker lock before clearing matching broker metadata so concurrent registration is preserved. */
export async function clearBrokerSessionIfMatchingLocked(cwd, endpoint) {
  if (!endpoint) {
    return;
  }
  await withBrokerLock(cwd, async () => {
    clearBrokerSessionIfMatching(cwd, endpoint);
  });
}

/** Runs an asynchronous broker lifecycle operation under an in-process and cross-process lock. */
export async function withBrokerLock(cwd, fn) {
  const stateRoot = resolveStateRoot();
  const stateDir = resolveStateDir(cwd);
  const previousQueue = inProcessBrokerQueues.get(stateDir) ?? Promise.resolve();
  let releaseQueue = () => {};
  const currentQueue = new Promise((resolve) => {
    releaseQueue = () => {
      resolve(undefined);
    };
  });
  inProcessBrokerQueues.set(stateDir, currentQueue);
  await previousQueue;

  let lockPath = null;
  let lockToken = null;
  try {
    ensurePrivateDir(stateRoot);
    ensurePrivateDir(stateDir);
    lockPath = path.join(stateDir, BROKER_LOCK_FILE);
    const deadline = Date.now() + BROKER_LOCK_TIMEOUT_MS;

    while (true) {
      const attempt = tryAcquireLockOnce(lockPath, BROKER_LOCK_STALE_MS);
      if (attempt.acquired) {
        lockToken = attempt.token;
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for broker startup lock: ${lockPath}`);
      }
      if (!attempt.retryImmediately) {
        await new Promise((resolve) => setTimeout(resolve, BROKER_LOCK_BACKOFF_MS));
      }
    }

    return await fn();
  } finally {
    try {
      if (lockPath && lockToken) {
        releaseLockFile(lockPath, lockToken);
      }
    } finally {
      if (inProcessBrokerQueues.get(stateDir) === currentQueue) {
        inProcessBrokerQueues.delete(stateDir);
      }
      releaseQueue();
    }
  }
}

function pidMatchesActiveBrokerFile(pidFile, pid) {
  if (!pidFile) {
    return true;
  }
  try {
    const filePid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    return filePid === pid;
  } catch {
    return false;
  }
}

export async function ensureBrokerSession(cwd, options = {}) {
  return withBrokerLock(cwd, async () => {
    const killProcess = options.killProcess ?? terminateProcessTree;
    const existing = loadBrokerSession(cwd);
    if (!existing && fs.existsSync(resolveBrokerStateFile(cwd))) {
      clearBrokerSession(cwd);
    }
    if (existing) {
      const probeStatus = existing.endpoint
        ? await probeBrokerEndpoint(existing.endpoint, 150).catch(() => "unreachable")
        : "unreachable";
      if (probeStatus === "ready") {
        if (existing.protocolVersion === BROKER_PROTOCOL_VERSION) {
          return existing;
        }
        return null;
      }
      if (probeStatus === "permission-denied") {
        return null;
      }

      teardownBrokerSession({
        endpoint: existing.endpoint ?? null,
        pidFile: existing.pidFile ?? null,
        logFile: existing.logFile ?? null,
        sessionDir: existing.sessionDir ?? null,
        pid: existing.pid ?? null,
        pidStartTime: existing.pidStartTime ?? null,
        killProcess
      });
      clearBrokerSessionIfMatching(cwd, existing.endpoint);
    }

    const sessionDir = createBrokerSessionDir();
    const endpointFactory = options.createBrokerEndpoint ?? createBrokerEndpoint;
    const endpoint = endpointFactory(sessionDir, options.platform);
    const pidFile = path.join(sessionDir, "broker.pid");
    const logFile = path.join(sessionDir, "broker.log");
    const scriptPath =
      options.scriptPath ??
      fileURLToPath(new URL("../app-server-broker.mjs", import.meta.url));

    const child = spawnBrokerProcess({
      scriptPath,
      cwd,
      endpoint,
      pidFile,
      logFile,
      env: options.env ?? process.env
    });

    const ready = await waitForBrokerEndpoint(endpoint, options.timeoutMs ?? 2000);
    if (!ready) {
      teardownBrokerSession({
        endpoint,
        pidFile,
        logFile,
        sessionDir,
        pid: child.pid ?? null,
        killProcess,
        forceKill: true
      });
      return null;
    }

    const pidStartTime = child.pid ? getProcessIdentity(child.pid, { platform: options.platform }) : null;
    const session = {
      protocolVersion: BROKER_PROTOCOL_VERSION,
      endpoint,
      pidFile,
      logFile,
      sessionDir,
      pid: child.pid ?? null,
      ...(pidStartTime ? { pidStartTime } : {})
    };
    saveBrokerSession(cwd, session);
    return session;
  });
}

function resolveVerifiedSessionDir(sessionDir, pidFile, logFile, unixSocketPath) {
  const candidate =
    sessionDir ??
    (pidFile ? path.dirname(pidFile) : null) ??
    (logFile ? path.dirname(logFile) : null) ??
    (unixSocketPath ? path.dirname(unixSocketPath) : null);
  if (!candidate || typeof candidate !== "string") {
    return null;
  }
  try {
    return assertSafeExistingDir(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/** Tears down a broker process (verifying process identity unless forceKill is set) and cleans its session files. */
export function teardownBrokerSession({
  endpoint = null,
  pidFile,
  logFile,
  sessionDir = null,
  pid = null,
  pidStartTime = null,
  killProcess = null,
  forceKill = false,
  platform = process.platform,
  isProcessMatchingImpl = isProcessMatchingPattern,
  getProcessIdentityImpl = getProcessIdentity
}) {
  let unixTargetPath = null;
  if (endpoint) {
    try {
      const target = parseBrokerEndpoint(endpoint);
      if (target.kind === "unix") {
        unixTargetPath = target.path;
      }
    } catch {
      // Ignore malformed endpoints during teardown.
    }
  }

  const verifiedDir = resolveVerifiedSessionDir(sessionDir, pidFile, logFile, unixTargetPath);
  const safePidFile = verifiedDir && pidFile && isContainedPathInDir(verifiedDir, pidFile) ? pidFile : null;
  const safeLogFile = verifiedDir && logFile && isContainedPathInDir(verifiedDir, logFile) ? logFile : null;
  const safeSocketPath =
    verifiedDir && unixTargetPath && isContainedPathInDir(verifiedDir, unixTargetPath, { allowSocket: true })
      ? unixTargetPath
      : null;

  const pidFileMatches = safePidFile ? pidMatchesActiveBrokerFile(safePidFile, pid) : !pidFile;
  let allowKill = Boolean(forceKill);
  if (!allowKill && Number.isInteger(pid) && pid > 1 && killProcess) {
    if (platform === "win32") {
      allowKill = false;
    } else {
      const matched = isProcessMatchingImpl(pid, BROKER_SCRIPT_PATTERN, { platform });
      const identityMatches =
        !pidStartTime || getProcessIdentityImpl(pid, { platform }) === pidStartTime;
      if (matched === false || !identityMatches) {
        allowKill = false;
      } else if (matched === true) {
        allowKill = pidFileMatches;
      } else {
        allowKill = safePidFile ? pidFileMatches : false;
      }
    }
  }

  if (Number.isInteger(pid) && pid > 1 && killProcess && allowKill) {
    try {
      killProcess(pid);
    } catch {
      // Ignore missing or already-exited broker processes.
    }
  }

  unlinkIfExists(safePidFile, platform);
  unlinkIfExists(safeLogFile, platform);
  unlinkIfExists(safeSocketPath, platform);

  if (verifiedDir) {
    try {
      fs.rmdirSync(verifiedDir);
    } catch {
      // Ignore non-empty or missing directories.
    }
  }
}
