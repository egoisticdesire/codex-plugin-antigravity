// Modified from openai/codex-plugin-cc for Google Antigravity.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

import { createBrokerEndpoint, parseBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import { createBrokerSessionDir } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";

let cachedLocalSocketSupportPromise = null;

/** Probes once whether local Unix socket connections are permitted in the current environment. */
export async function canConnectLocalSockets() {
  if (!cachedLocalSocketSupportPromise) {
    cachedLocalSocketSupportPromise = probeLocalSocketConnectSupport();
  }
  return cachedLocalSocketSupportPromise;
}

async function probeLocalSocketConnectSupport() {
  const sessionDir = createBrokerSessionDir();
  const endpoint = createBrokerEndpoint(sessionDir);
  const target = parseBrokerEndpoint(endpoint);
  const server = net.createServer();

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(target.path, () => {
        server.off("error", reject);
        resolve(undefined);
      });
    });

    return await new Promise((resolve) => {
      const socket = net.createConnection({ path: target.path });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", (error) => {
        const code = error && "code" in error ? error.code : null;
        if (code === "EPERM" || code === "EACCES") {
          resolve(false);
          return;
        }
        resolve(true);
      });
    });
  } catch (error) {
    const code = error && "code" in error ? error.code : null;
    if (code === "EPERM" || code === "EACCES") {
      return false;
    }
    return true;
  } finally {
    await new Promise((resolve) => {
      if (!server.listening) {
        resolve(undefined);
        return;
      }
      server.close(() => resolve(undefined));
    });
    if (target.kind === "unix") {
      fs.rmSync(target.path, { force: true });
    }
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
}

export function makeTempDir(prefix = "codex-plugin-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeExecutable(filePath, source) {
  fs.writeFileSync(filePath, source, { encoding: "utf8", mode: 0o755 });
}

export function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    shell: options.shell ?? (process.platform === "win32" && !path.isAbsolute(command)),
    windowsHide: true
  });
}

export function initGitRepo(cwd) {
  run("git", ["init", "-b", "main"], { cwd });
  run("git", ["config", "user.name", "Codex Plugin Tests"], { cwd });
  run("git", ["config", "user.email", "tests@example.com"], { cwd });
  run("git", ["config", "commit.gpgsign", "false"], { cwd });
  run("git", ["config", "tag.gpgsign", "false"], { cwd });
}
