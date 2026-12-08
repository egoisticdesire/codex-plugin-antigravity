import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBrokerEndpoint, parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { terminateProcessTree } from "./process.mjs";
import { resolveStateDir, writeJsonAtomic } from "./state.mjs";

export const PID_FILE_ENV = "CODEX_COMPANION_APP_SERVER_PID_FILE";
export const LOG_FILE_ENV = "CODEX_COMPANION_APP_SERVER_LOG_FILE";
const BROKER_STATE_FILE = "broker.json";
const BROKER_LOCK_FILE = ".broker.lock";
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const UNIX_SOCKET_PATH_SAFE_MAX_BYTES = 96;
const BROKER_LOCK_TIMEOUT_MS = 4000;
const BROKER_LOCK_STALE_MS = 10000;
const BROKER_LOCK_BACKOFF_MS = 25;
const inProcessBrokerQueues = new Map();

function unlinkIfExists(filePath) {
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

function isProcessMissing(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

function isStaleBrokerLock(lockPath) {
  try {
    const stats = fs.statSync(lockPath);
    if (Date.now() - stats.mtimeMs > BROKER_LOCK_STALE_MS) {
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

/** Creates an isolated directory for broker IPC files, falling back to /tmp when os.tmpdir() risks sun_path overflow. */
export function createBrokerSessionDir(prefix = "cxc-") {
  let baseDir = os.tmpdir();
  if (process.platform !== "win32") {
    const sampleSocketLength = path.join(baseDir, `${prefix}XXXXXX`, "broker.sock").length;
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
    /** @type {"ready" | "permission-denied" | "retry"} */
    const status = await new Promise((resolve) => {
      const socket = connectToEndpoint(endpoint);
      socket.on("connect", () => {
        socket.end();
        resolve("ready");
      });
      socket.on("error", (error) => {
        const code = error && "code" in error ? error.code : null;
        if (code === "EPERM" || code === "EACCES") {
          resolve("permission-denied");
          return;
        }
        resolve("retry");
      });
    });
    if (status === "ready" || status === "permission-denied") {
      return status;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return "unreachable";
}

export async function waitForBrokerEndpoint(endpoint, timeoutMs = 2000) {
  return (await probeBrokerEndpoint(endpoint, timeoutMs)) === "ready";
}

export async function sendBrokerShutdown(endpoint, timeoutMs = 1500) {
  await new Promise((resolve) => {
    const socket = connectToEndpoint(endpoint);
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve();
    };
    timer = setTimeout(() => {
      socket.destroy();
      finish();
    }, timeoutMs);
    timer.unref?.();
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id: 1, method: "broker/shutdown", params: {} })}\n`);
    });
    socket.on("data", () => {
      socket.end();
      finish();
    });
    socket.on("error", finish);
    socket.on("close", finish);
  });
}

export function spawnBrokerProcess({ scriptPath, cwd, endpoint, pidFile, logFile, env = process.env }) {
  const logFd = fs.openSync(logFile, "a", PRIVATE_FILE_MODE);
  const args = [scriptPath, "serve", "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile];
  if (logFile) {
    args.push("--log-file", logFile);
  }
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", logFd, logFd]
  });
  child.unref();
  fs.closeSync(logFd);
  return child;
}

function resolveBrokerStateFile(cwd) {
  return path.join(resolveStateDir(cwd), BROKER_STATE_FILE);
}

export function loadBrokerSession(cwd) {
  const stateFile = resolveBrokerStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }
}

export function saveBrokerSession(cwd, session) {
  const stateDir = resolveStateDir(cwd);
  fs.mkdirSync(stateDir, { recursive: true, mode: PRIVATE_DIR_MODE });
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

async function withBrokerStartLock(cwd, fn) {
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

  fs.mkdirSync(stateDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const lockPath = path.join(stateDir, BROKER_LOCK_FILE);
  const deadline = Date.now() + BROKER_LOCK_TIMEOUT_MS;

  try {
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
        if (isStaleBrokerLock(lockPath)) {
          unlinkIfExists(lockPath);
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for broker startup lock: ${lockPath}`);
        }
        await new Promise((resolve) => setTimeout(resolve, BROKER_LOCK_BACKOFF_MS));
      }
    }

    try {
      return await fn();
    } finally {
      unlinkIfExists(lockPath);
    }
  } finally {
    if (inProcessBrokerQueues.get(stateDir) === currentQueue) {
      inProcessBrokerQueues.delete(stateDir);
    }
    releaseQueue();
  }
}

async function isBrokerEndpointReady(endpoint) {
  if (!endpoint) {
    return false;
  }
  try {
    return await waitForBrokerEndpoint(endpoint, 150);
  } catch {
    return false;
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
  return withBrokerStartLock(cwd, async () => {
    const killProcess = options.killProcess ?? terminateProcessTree;
    const existing = loadBrokerSession(cwd);
    if (existing && (await isBrokerEndpointReady(existing.endpoint))) {
      return existing;
    }

    if (existing) {
      teardownBrokerSession({
        endpoint: existing.endpoint ?? null,
        pidFile: existing.pidFile ?? null,
        logFile: existing.logFile ?? null,
        sessionDir: existing.sessionDir ?? null,
        pid: existing.pid ?? null,
        killProcess
      });
      clearBrokerSession(cwd);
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

    const session = {
      endpoint,
      pidFile,
      logFile,
      sessionDir,
      pid: child.pid ?? null
    };
    saveBrokerSession(cwd, session);
    return session;
  });
}

export function teardownBrokerSession({
  endpoint = null,
  pidFile,
  logFile,
  sessionDir = null,
  pid = null,
  killProcess = null,
  forceKill = false
}) {
  if (Number.isInteger(pid) && pid > 1 && killProcess && (forceKill || pidMatchesActiveBrokerFile(pidFile, pid))) {
    try {
      killProcess(pid);
    } catch {
      // Ignore missing or already-exited broker processes.
    }
  }

  unlinkIfExists(pidFile);
  unlinkIfExists(logFile);

  if (endpoint) {
    try {
      const target = parseBrokerEndpoint(endpoint);
      if (target.kind === "unix") {
        unlinkIfExists(target.path);
      }
    } catch {
      // Ignore malformed or already-removed broker endpoints during teardown.
    }
  }

  const resolvedSessionDir = sessionDir ?? (pidFile ? path.dirname(pidFile) : logFile ? path.dirname(logFile) : null);
  if (resolvedSessionDir && fs.existsSync(resolvedSessionDir)) {
    try {
      fs.rmdirSync(resolvedSessionDir);
    } catch {
      // Ignore non-empty or missing directories.
    }
  }
}
