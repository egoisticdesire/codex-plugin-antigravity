// Modified from openai/codex-plugin-cc for Google Antigravity.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import process from "node:process";

const TASKKILL_MISSING_PROCESS_EXIT_CODE = 128;
const DEFAULT_WINDOWS_PATHEXT = [".exe", ".cmd", ".bat", ".com"];
const DEFAULT_WINDOWS_SYSTEM_ROOT = "C:\\Windows";
const CMD_SIMPLE_ARG_PATTERN = /^[A-Za-z0-9_./:+-]+$/;

/** Checks whether a path uses Windows drive or UNC root syntax. */
function isWindowsAbsolutePath(candidate) {
  return typeof candidate === "string" && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(candidate);
}

/** Checks whether a path resolves to an existing regular file. */
function defaultStatFileExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Builds a synthetic ENOENT Error matching Node's child_process spawn failure shape. */
function createMissingCommandError(command) {
  const error = /** @type {NodeJS.ErrnoException} */ (new Error(`spawn ${command} ENOENT`));
  error.code = "ENOENT";
  error.errno = -2;
  error.syscall = `spawn ${command}`;
  error.path = command;
  return error;
}

/** Quotes and escapes an argument for safe forwarding through Windows cmd.exe /d /s /c. */
export function quoteWindowsCmdArg(value) {
  const text = String(value);
  if (/[\0\r\n"%]/.test(text)) {
    throw new Error("Command arguments cannot contain NUL, newline, double-quote, or % characters on Windows.");
  }
  if (CMD_SIMPLE_ARG_PATTERN.test(text)) {
    return text;
  }
  const crtQuoted = `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return crtQuoted.replace(/[()%!^"<>&|]/g, "^$&");
}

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

/** Looks up an environment variable case-insensitively on plain or native env objects. */
function getEnvValueCaseInsensitive(env, name) {
  if (!env || typeof env !== "object") {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(env, name)) {
    return env[name];
  }
  const lowerTarget = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lowerTarget) {
      return value;
    }
  }
  return undefined;
}

/** Resolves an executable from explicit PATH entries without falling back to checkout cwd on Windows. */
export function resolveTrustedCommand(
  command,
  env = process.env,
  _cwd = process.cwd(),
  platform = process.platform
) {
  if (!command || typeof command !== "string") {
    return null;
  }
  if (platform !== "win32") {
    return command;
  }
  if (isWindowsAbsolutePath(command) || path.isAbsolute(command)) {
    return command;
  }
  if (command.includes("/") || command.includes("\\")) {
    return null;
  }

  const hostIsWin32 = process.platform === "win32";
  const pathApi = hostIsWin32 ? path.win32 : path;
  const rawPath = getEnvValueCaseInsensitive(env, "PATH") ?? "";
  const pathEntries = rawPath.split(";");
  const rawPathext = getEnvValueCaseInsensitive(env, "PATHEXT") ?? "";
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
    const isAbsoluteEntry = hostIsWin32 ? isWindowsAbsolutePath(entry) : pathApi.isAbsolute(entry);
    if (!isAbsoluteEntry) {
      continue;
    }
    const normalizedEntry = pathApi.resolve(entry);
    for (const ext of candidateExts) {
      const candidate = pathApi.join(normalizedEntry, `${command}${ext}`);
      if (defaultStatFileExists(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

/** Resolves a trusted Windows system utility under System32 or trusted PATH without probing cwd. */
export function resolveWindowsSystemCommand(
  executableName,
  env = process.env,
  platform = process.platform,
  fileExists = defaultStatFileExists
) {
  if (platform !== "win32") {
    return executableName;
  }

  const hostIsWin32 = process.platform === "win32";
  const comSpec = getEnvValueCaseInsensitive(env, "ComSpec");
  if (executableName.toLowerCase() === "cmd.exe" && isWindowsAbsolutePath(comSpec)) {
    if (!hostIsWin32 || fileExists(comSpec)) {
      return comSpec;
    }
  }

  const systemRoot =
    getEnvValueCaseInsensitive(env, "SystemRoot") ||
    getEnvValueCaseInsensitive(env, "windir") ||
    DEFAULT_WINDOWS_SYSTEM_ROOT;
  if (isWindowsAbsolutePath(systemRoot)) {
    const candidate = path.win32.join(systemRoot, "System32", executableName);
    if (!hostIsWin32 || fileExists(candidate)) {
      return candidate;
    }
  }

  return resolveTrustedCommand(executableName, env, undefined, platform);
}

/** Builds a cross-platform child_process spawn specification that avoids Windows CWD hijacking and unquoted .cmd paths. */
export function buildSpawnSpec(command, args = [], options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const normalizedArgs = Array.isArray(args) ? args.map((arg) => String(arg)) : [];
  const resolvedCommand = resolveTrustedCommand(command, env, cwd, platform);

  if (platform !== "win32") {
    return {
      command: resolvedCommand ?? command,
      args: normalizedArgs,
      shell: options.shell ?? false,
      windowsVerbatimArguments: false,
      missing: false
    };
  }

  if (!resolvedCommand) {
    return {
      command,
      args: normalizedArgs,
      shell: false,
      windowsVerbatimArguments: false,
      missing: true
    };
  }

  const ext = path.win32.extname(resolvedCommand).toLowerCase();
  const needsBatchShell = ext === ".cmd" || ext === ".bat" || options.shell === true;
  if (!needsBatchShell) {
    return {
      command: resolvedCommand,
      args: normalizedArgs,
      shell: false,
      windowsVerbatimArguments: false,
      missing: false
    };
  }

  const cmdExe = resolveWindowsSystemCommand("cmd.exe", env, platform);
  if (!cmdExe) {
    return {
      command: resolvedCommand,
      args: normalizedArgs,
      shell: false,
      windowsVerbatimArguments: false,
      missing: true
    };
  }

  if (/[\0\r\n"%]/.test(resolvedCommand)) {
    throw new Error("Executable path contains unsupported characters on Windows.");
  }
  const commandLine = [`"${resolvedCommand}"`, ...normalizedArgs.map((arg) => quoteWindowsCmdArg(arg))].join(" ");
  return {
    command: cmdExe,
    args: ["/d", "/s", "/c", `"${commandLine}"`],
    shell: false,
    windowsVerbatimArguments: true,
    missing: false
  };
}

/** Executes a command synchronously using trusted path resolution and normalized exit status. */
export function runCommand(command, args = [], options = {}) {
  const spec = buildSpawnSpec(command, args, options);
  if (spec.missing) {
    return {
      command,
      args,
      status: 1,
      signal: null,
      stdout: "",
      stderr: "",
      error: createMissingCommandError(command)
    };
  }

  const result = spawnSync(spec.command, spec.args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    maxBuffer: options.maxBuffer,
    stdio: options.stdio ?? "pipe",
    shell: spec.shell,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    windowsHide: true
  });

  return {
    command,
    args,
    status: result.error || result.signal ? (result.status ?? 1) : (result.status ?? 0),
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

/** Probes whether an executable runs successfully in an existing working directory. */
export function binaryAvailable(command, versionArgs = ["--version"], options = {}) {
  if (options.cwd) {
    try {
      if (!fs.statSync(options.cwd).isDirectory()) {
        return { available: false, detail: `Workspace directory does not exist: ${options.cwd}` };
      }
    } catch {
      return { available: false, detail: `Workspace directory does not exist: ${options.cwd}` };
    }
  }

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

/** Verifies whether a live POSIX process command line matches a given regular expression. */
export function isProcessMatchingPattern(pid, pattern, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === "win32" || !Number.isInteger(pid) || pid <= 1) {
    return null;
  }
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const result = runCommandImpl("ps", ["-p", String(pid), "-o", "command="], {
    shell: false
  });
  if (result.error) {
    return null;
  }
  if (result.status !== 0) {
    return false;
  }
  const commandLine = String(result.stdout ?? "").trim();
  if (!commandLine) {
    return false;
  }
  return pattern.test(commandLine);
}

/** Captures a POSIX process start-time token for PID-reuse detection, null if exited, or undefined on probe failure. */
export function getProcessIdentity(pid, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === "win32" || !Number.isInteger(pid) || pid <= 1) {
    return null;
  }
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const result = runCommandImpl("ps", ["-p", String(pid), "-o", "lstart="], {
    shell: false,
    env: {
      ...(options.env ?? process.env),
      LC_ALL: "C",
      TZ: "UTC"
    }
  });
  if (result.error) {
    return undefined;
  }
  if (result.status !== 0) {
    return null;
  }
  const startTime = String(result.stdout ?? "").trim();
  return startTime || null;
}

function looksLikeMissingProcessMessage(text) {
  return /not found|no running instance|cannot find|does not exist|no such process/i.test(text);
}

/** Terminates a background job or process tree safely across Windows and POSIX platforms. */
export function terminateProcessTree(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 1) {
    return { attempted: false, delivered: false, method: null };
  }

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const killImpl = options.killImpl ?? process.kill.bind(process);

  if (platform === "win32") {
    const taskkillCommand = options.runCommandImpl
      ? "taskkill"
      : resolveWindowsSystemCommand("taskkill.exe", options.env, platform);

    const result = taskkillCommand
      ? runCommandImpl(taskkillCommand, ["/PID", String(pid), "/T", "/F"], {
          cwd: options.cwd,
          env: options.env,
          shell: false
        })
      : {
          command: "taskkill.exe",
          args: ["/PID", String(pid), "/T", "/F"],
          status: 1,
          signal: null,
          stdout: "",
          stderr: "",
          error: createMissingCommandError("taskkill.exe")
        };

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
