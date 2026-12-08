// Modified from openai/codex-plugin-cc for Google Antigravity.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import process from "node:process";

const TASKKILL_MISSING_PROCESS_EXIT_CODE = 128;
const DEFAULT_WINDOWS_PATHEXT = [".exe", ".cmd", ".bat", ".com"];

/** Checks whether a local OS process ID currently exists. */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** Resolves an executable from explicit PATH entries without falling back to the checkout cwd on Windows. */
export function resolveTrustedCommand(
  command,
  env = process.env,
  cwd = process.cwd(),
  platform = process.platform
) {
  if (!command || typeof command !== "string" || platform !== "win32" || path.isAbsolute(command)) {
    return command;
  }

  const hostIsWin32 = process.platform === "win32";
  const pathApi = hostIsWin32 ? path.win32 : path;
  const rawPath = env?.PATH ?? env?.Path ?? "";
  const pathEntries = rawPath.split(";");
  const rawPathext = env?.PATHEXT ?? env?.Pathext ?? "";
  const extensions = pathApi.extname(command)
    ? [""]
    : rawPathext
        .split(";")
        .map((ext) => ext.trim())
        .filter(Boolean);
  const effectiveExtensions = extensions.length > 0 ? extensions : DEFAULT_WINDOWS_PATHEXT;
  const candidateExts = [...new Set(effectiveExtensions.flatMap((ext) => [ext, ext.toLowerCase()]))];

  for (const rawEntry of pathEntries) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!entry || entry === ".") {
      continue;
    }
    const isAbsoluteEntry = hostIsWin32 ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(entry) : pathApi.isAbsolute(entry);
    if (!isAbsoluteEntry) {
      continue;
    }
    const normalizedEntry = pathApi.resolve(entry);
    for (const ext of candidateExts) {
      const candidate = pathApi.join(normalizedEntry, `${command}${ext}`);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Ignore missing or inaccessible candidates on PATH.
      }
    }
  }

  return command;
}

export function runCommand(command, args = [], options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    maxBuffer: options.maxBuffer,
    stdio: options.stdio ?? "pipe",
    shell: options.shell ?? (process.platform === "win32"),
    windowsHide: true
  });

  return {
    command,
    args,
    status: result.status ?? 0,
    signal: result.signal ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null
  };
}

export function runCommandChecked(command, args = [], options = {}) {
  const result = runCommand(command, args, options);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return result;
}

export function binaryAvailable(command, versionArgs = ["--version"], options = {}) {
  const result = runCommand(command, versionArgs, options);
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    return { available: false, detail: "not found" };
  }
  if (result.error) {
    return { available: false, detail: result.error.message };
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    return { available: false, detail };
  }
  return { available: true, detail: result.stdout.trim() || result.stderr.trim() || "ok" };
}

function looksLikeMissingProcessMessage(text) {
  return /not found|no running instance|cannot find|does not exist|no such process/i.test(text);
}

export function terminateProcessTree(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 1) {
    return { attempted: false, delivered: false, method: null };
  }

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const killImpl = options.killImpl ?? process.kill.bind(process);

  if (platform === "win32") {
    const result = runCommandImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
      cwd: options.cwd,
      env: options.env,
      shell: false
    });

    if (!result.error && result.status === 0) {
      return { attempted: true, delivered: true, method: "taskkill", result };
    }

    const combinedOutput = `${result.stderr}\n${result.stdout}`.trim();
    if (!result.error && (result.status === TASKKILL_MISSING_PROCESS_EXIT_CODE || looksLikeMissingProcessMessage(combinedOutput))) {
      return { attempted: true, delivered: false, method: "taskkill", result };
    }

    if (result.error?.code === "ENOENT") {
      try {
        killImpl(pid);
        return { attempted: true, delivered: true, method: "kill" };
      } catch (error) {
        if (error?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "kill" };
        }
        throw error;
      }
    }

    if (result.error) {
      throw result.error;
    }

    throw new Error(formatCommandFailure(result));
  }

  try {
    killImpl(-pid, "SIGTERM");
    return { attempted: true, delivered: true, method: "process-group" };
  } catch {
    // Non-group-leader children return ESRCH for -pid; fall back to direct pid signaling.
    try {
      killImpl(pid, "SIGTERM");
      return { attempted: true, delivered: true, method: "process" };
    } catch (innerError) {
      if (innerError?.code === "ESRCH") {
        return { attempted: true, delivered: false, method: "process" };
      }
      throw innerError;
    }
  }
}

export function formatCommandFailure(result) {
  const parts = [`${result.command} ${result.args.join(" ")}`.trim()];
  if (result.signal) {
    parts.push(`signal=${result.signal}`);
  } else {
    parts.push(`exit=${result.status}`);
  }
  const stderr = (result.stderr || "").trim();
  const stdout = (result.stdout || "").trim();
  if (stderr) {
    parts.push(stderr);
  } else if (stdout) {
    parts.push(stdout);
  }
  return parts.join(": ");
}
