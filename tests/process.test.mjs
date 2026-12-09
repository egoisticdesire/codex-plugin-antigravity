// Modified from openai/codex-plugin-cc for Google Antigravity.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  binaryAvailable,
  buildSpawnSpec,
  getProcessIdentity,
  resolveTrustedCommand,
  resolveWindowsSystemCommand,
  runCommand,
  terminateProcessTree
} from "../plugins/codex/scripts/lib/process.mjs";
import { makeTempDir } from "./helpers.mjs";

test("terminateProcessTree uses taskkill on Windows", () => {
  let captured = null;
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      captured = { command, args };
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "",
        stderr: "",
        error: null
      };
    },
    killImpl() {
      throw new Error("kill fallback should not run");
    }
  });

  assert.deepEqual(captured, {
    command: "taskkill",
    args: ["/PID", "1234", "/T", "/F"]
  });
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "taskkill");
});

test("terminateProcessTree treats missing Windows processes as already stopped", () => {
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      return {
        command,
        args,
        status: 128,
        signal: null,
        stdout: "ERROR: The process \"1234\" not found.",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.method, "taskkill");
  assert.equal(outcome.result.status, 128);
  assert.match(outcome.result.stdout, /not found/i);
});

test("terminateProcessTree treats localized Windows exit 128 as stopped and passes shell: false", () => {
  let seenOptions = null;
  const outcome = terminateProcessTree(4321, {
    platform: "win32",
    runCommandImpl(command, args, options) {
      seenOptions = options;
      return {
        command,
        args,
        status: 128,
        signal: null,
        stdout: "FEHLER: Prozess nicht gefunden.",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(seenOptions?.shell, false);
  assert.equal(outcome.attempted, true);
  assert.equal(outcome.delivered, false);
  assert.equal(outcome.method, "taskkill");
});

test("terminateProcessTree falls back to direct pid on POSIX when group signal returns ESRCH", () => {
  const calls = [];
  const outcome = terminateProcessTree(2468, {
    platform: "darwin",
    killImpl(targetPid, signal) {
      calls.push([targetPid, signal]);
      if (targetPid === -2468) {
        const error = new Error("No such process group");
        error.code = "ESRCH";
        throw error;
      }
    }
  });

  assert.deepEqual(calls, [
    [-2468, "SIGTERM"],
    [2468, "SIGTERM"]
  ]);
  assert.equal(outcome.attempted, true);
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "process");
});

test("resolveTrustedCommand resolves Windows executables from PATH while ignoring relative cwd entries", () => {
  const binDir = makeTempDir();
  const cmdFile = path.join(binDir, "codex.cmd");
  fs.writeFileSync(cmdFile, "@echo off\r\n", "utf8");

  const resolved = resolveTrustedCommand(
    "codex",
    {
      PATH: `;.;${binDir}`,
      PATHEXT: ".EXE;.CMD"
    },
    "C:\\untrusted-checkout",
    "win32"
  );

  assert.equal(resolved.toLowerCase(), cmdFile.toLowerCase());
});

test("resolveTrustedCommand rejects missing Windows commands and relative paths while buildSpawnSpec quotes .cmd and =", () => {
  const emptyDir = makeTempDir();
  const spacedDir = path.join(makeTempDir(), "My Tools");
  fs.mkdirSync(spacedDir, { recursive: true });
  const cmdFile = path.join(spacedDir, "codex.cmd");
  fs.writeFileSync(cmdFile, "@echo off\r\n", "utf8");

  assert.equal(
    resolveTrustedCommand("codex", { PATH: emptyDir, PATHEXT: ".CMD" }, "C:\\repo", "win32"),
    null
  );
  assert.equal(
    resolveTrustedCommand("./codex", { PATH: spacedDir, PATHEXT: ".CMD" }, "C:\\repo", "win32"),
    null
  );

  const spec = buildSpawnSpec("codex", ["--prompt=a=b", "hello world"], {
    platform: "win32",
    env: {
      PATH: spacedDir,
      PATHEXT: ".CMD",
      ComSpec: "C:\\Windows\\System32\\cmd.exe"
    }
  });
  assert.equal(spec.missing, false);
  assert.equal(spec.shell, false);
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.equal(spec.command, "C:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.match(spec.args[3], /codex\.cmd/i);
  assert.match(spec.args[3], /\^"--prompt=a=b\^"/);
  assert.match(spec.args[3], /\^"hello world\^"/);

  const missingSpec = buildSpawnSpec("nonexistent-codex", ["--version"], {
    platform: "win32",
    env: { PATH: emptyDir }
  });
  assert.equal(missingSpec.missing, true);

  assert.throws(
    () =>
      buildSpawnSpec("C:\\Tools\\bad\ncodex.cmd", ["--version"], {
        platform: "win32",
        env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" }
      }),
    /unsupported characters/i
  );
});

test("runCommand normalizes error status, binaryAvailable checks cwd, and resolveWindowsSystemCommand resolves System32", () => {
  const missingResult = runCommand("nonexistent-codex-binary-12345", ["--version"], { shell: false });
  assert.equal(missingResult.error?.code, "ENOENT");
  assert.equal(missingResult.status, 1);

  const missingCwd = path.join(makeTempDir(), "does-not-exist");
  const avail = binaryAvailable(process.execPath, ["--version"], { cwd: missingCwd });
  assert.equal(avail.available, false);
  assert.match(avail.detail, /Workspace directory does not exist/);

  assert.equal(
    resolveWindowsSystemCommand("taskkill.exe", { SystemRoot: "D:\\WinOS" }, "win32", () => true),
    "D:\\WinOS\\System32\\taskkill.exe"
  );
  assert.equal(
    resolveWindowsSystemCommand("cmd.exe", { comspec: "E:\\Windows\\System32\\cmd.exe" }, "win32", () => true),
    "E:\\Windows\\System32\\cmd.exe"
  );
  assert.equal(
    resolveWindowsSystemCommand("taskkill.exe", { windir: "F:\\Win" }, "win32", () => true),
    "F:\\Win\\System32\\taskkill.exe"
  );
  const caseDir = path.join(makeTempDir(), "Lowercase Env Tools");
  fs.mkdirSync(caseDir, { recursive: true });
  const lowerCmd = path.join(caseDir, "codex.cmd");
  fs.writeFileSync(lowerCmd, "@echo off\r\n", "utf8");
  assert.equal(
    resolveTrustedCommand("codex", { path: caseDir, pathext: ".cmd" }, "C:\\repo", "win32")?.toLowerCase(),
    lowerCmd.toLowerCase()
  );
});

test("runCommand treats signal termination as failure and Windows batch args reject double quotes and %", () => {
  const signalResult = runCommand(
    process.execPath,
    ["-e", "process.kill(process.pid, 'SIGTERM')"],
    { shell: false }
  );
  if (process.platform !== "win32") {
    assert.equal(signalResult.signal, "SIGTERM");
  }
  assert.equal(signalResult.status, 1);

  const spacedDir = path.join(makeTempDir(), "Batch Tools");
  fs.mkdirSync(spacedDir, { recursive: true });
  fs.writeFileSync(path.join(spacedDir, "codex.cmd"), "@echo off\r\n", "utf8");

  assert.throws(
    () =>
      buildSpawnSpec("codex", ['bad"quote'], {
        platform: "win32",
        env: { PATH: spacedDir, PATHEXT: ".CMD", ComSpec: "C:\\Windows\\System32\\cmd.exe" }
      }),
    /double-quote/i
  );
  assert.throws(
    () =>
      buildSpawnSpec("codex", ["%TEMP%"], {
        platform: "win32",
        env: { PATH: spacedDir, PATHEXT: ".CMD", ComSpec: "C:\\Windows\\System32\\cmd.exe" }
      }),
    /%/
  );
});

test("getProcessIdentity normalizes locale/timezone and distinguishes spawn errors from exited PIDs", () => {
  let capturedEnv = null;
  const identity = getProcessIdentity(4321, {
    platform: "darwin",
    env: { TZ: "Europe/Moscow", LC_ALL: "ru_RU.UTF-8", CUSTOM: "keep" },
    runCommandImpl(_cmd, _args, options) {
      capturedEnv = options.env;
      return { status: 0, stdout: "Wed Dec  9 09:00:00 2026\n", stderr: "", error: null };
    }
  });
  assert.equal(identity, "Wed Dec  9 09:00:00 2026");
  assert.equal(capturedEnv?.LC_ALL, "C");
  assert.equal(capturedEnv?.TZ, "UTC");
  assert.equal(capturedEnv?.CUSTOM, "keep");

  assert.equal(
    getProcessIdentity(4321, {
      platform: "linux",
      runCommandImpl() {
        return { status: 1, stdout: "", stderr: "", error: new Error("spawn ps ENOENT") };
      }
    }),
    undefined
  );
  assert.equal(
    getProcessIdentity(4321, {
      platform: "linux",
      runCommandImpl() {
        return { status: 1, stdout: "", stderr: "", error: null };
      }
    }),
    null
  );
});
