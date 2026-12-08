// Modified from openai/codex-plugin-cc for Google Antigravity.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { resolveTrustedCommand, terminateProcessTree } from "../plugins/codex/scripts/lib/process.mjs";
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
