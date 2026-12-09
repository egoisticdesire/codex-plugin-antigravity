#!/usr/bin/env node
// Modified from openai/codex-plugin-cc for Google Antigravity.

import fs from "node:fs";
import process from "node:process";

import { BROKER_ENDPOINT_ENV } from "./lib/app-server.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";
import {
  clearBrokerSession,
  clearBrokerSessionIfMatching,
  LOG_FILE_ENV,
  loadBrokerSession,
  PID_FILE_ENV,
  probeBrokerEndpoint,
  sendBrokerShutdown,
  teardownBrokerSession,
  withBrokerLock
} from "./lib/broker-lifecycle.mjs";
import { isTrackedProcessStillSame, reconcileStaleJobs } from "./lib/companion-service.mjs";
import { terminateProcessTree } from "./lib/process.mjs";
import { listJobs, resolveStateFile, updateState } from "./lib/state.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";
const STALE_BROKER_PROBE_TIMEOUT_MS = 150;

/** Reads the JSON hook payload from stdin. */
function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

/** Collects deduplicated workspace paths from the hook payload. */
function collectHookWorkspaces(input = {}) {
  const paths = new Set();
  if (typeof input.cwd === "string" && input.cwd.trim()) {
    paths.add(input.cwd.trim());
  }
  if (Array.isArray(input.workspacePaths)) {
    for (const entry of input.workspacePaths) {
      if (typeof entry === "string" && entry.trim()) {
        paths.add(entry.trim());
      }
    }
  }
  if (paths.size === 0) {
    paths.add(process.cwd());
  }
  return [...paths];
}

/** Cleans up stale or unreachable Codex broker sockets without disturbing live brokers. */
async function cleanupStaleBrokerSession(cwd) {
  await withBrokerLock(cwd, async () => {
    const brokerSession = loadBrokerSession(cwd);
    if (!brokerSession) {
      clearBrokerSession(cwd);
      return;
    }

    const probeStatus = brokerSession.endpoint
      ? await probeBrokerEndpoint(brokerSession.endpoint, STALE_BROKER_PROBE_TIMEOUT_MS).catch(() => "unreachable")
      : "unreachable";
    if (probeStatus === "ready") {
      return;
    }
    if (probeStatus === "permission-denied" && brokerSession.endpoint) {
      const target = parseBrokerEndpoint(brokerSession.endpoint);
      if (target.kind === "pipe" || (target.kind === "unix" && fs.existsSync(target.path))) {
        return;
      }
    }

    teardownBrokerSession({
      endpoint: brokerSession.endpoint ?? null,
      pidFile: brokerSession.pidFile ?? null,
      logFile: brokerSession.logFile ?? null,
      sessionDir: brokerSession.sessionDir ?? null,
      pid: brokerSession.pid ?? null,
      pidStartTime: brokerSession.pidStartTime ?? null,
      killProcess: terminateProcessTree
    });
    clearBrokerSessionIfMatching(cwd, brokerSession.endpoint);
  });
}

/** Terminates active jobs and removes tracked state belonging to the ending session. */
function cleanupSessionJobs(cwd, sessionId) {
  if (!cwd || !sessionId) {
    return;
  }

  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const stateFile = resolveStateFile(workspaceRoot);
  if (!fs.existsSync(stateFile)) {
    return;
  }

  updateState(workspaceRoot, (state) => {
    const removedJobs = state.jobs.filter((job) => job.sessionId === sessionId);
    if (removedJobs.length === 0) {
      return;
    }

    for (const job of removedJobs) {
      const stillRunning = job.status === "queued" || job.status === "running";
      if (!stillRunning || job.executionMode === "in-process") {
        continue;
      }
      if (!isTrackedProcessStillSame(job.pid, job.pidStartTime)) {
        continue;
      }
      try {
        terminateProcessTree(job.pid);
      } catch {
        // Ignore teardown failures during session shutdown.
      }
    }

    state.jobs = state.jobs.filter((job) => job.sessionId !== sessionId);
  });
}

/** Handles SessionStart by cleaning up stale broker sockets. */
async function handleSessionStart(input) {
  for (const workspace of collectHookWorkspaces(input)) {
    await cleanupStaleBrokerSession(workspace);
  }
}

/** Handles SessionEnd by cleaning up session jobs and tearing down the broker. */
async function handleSessionEnd(input) {
  const sessionId = input.conversationId || input.session_id || process.env[SESSION_ID_ENV];
  for (const cwd of collectHookWorkspaces(input)) {
    await withBrokerLock(cwd, async () => {
      const brokerSession =
        loadBrokerSession(cwd) ??
        (process.env[BROKER_ENDPOINT_ENV]
          ? {
              endpoint: process.env[BROKER_ENDPOINT_ENV],
              pidFile: process.env[PID_FILE_ENV] ?? null,
              logFile: process.env[LOG_FILE_ENV] ?? null
            }
          : null);
      const brokerEndpoint = brokerSession?.endpoint ?? null;
      const pidFile = brokerSession?.pidFile ?? null;
      const logFile = brokerSession?.logFile ?? null;
      const sessionDir = brokerSession?.sessionDir ?? null;
      const pid = brokerSession?.pid ?? null;

      const workspaceRoot = resolveWorkspaceRoot(cwd);
      try {
        reconcileStaleJobs(workspaceRoot);
      } catch {
        // Ignore corrupt job state during session shutdown.
      }

      cleanupSessionJobs(cwd, sessionId);
      let hasOtherActiveJobs = false;
      try {
        hasOtherActiveJobs = listJobs(workspaceRoot).some(
          (job) => (job.status === "queued" || job.status === "running") && (!sessionId || job.sessionId !== sessionId)
        );
      } catch {
        hasOtherActiveJobs = false;
      }
      if (hasOtherActiveJobs) {
        return;
      }

      let permissionDenied = false;
      let forceKillWindows = false;
      if (brokerEndpoint) {
        const shutdownOutcome = await sendBrokerShutdown(brokerEndpoint).catch(() => ({
          sent: false,
          permissionDenied: false,
          connected: false
        }));
        permissionDenied = Boolean(shutdownOutcome?.permissionDenied);
        forceKillWindows =
          process.platform === "win32" && Boolean(shutdownOutcome?.connected && !shutdownOutcome?.sent);
      }
      if (permissionDenied) {
        return;
      }

      teardownBrokerSession({
        endpoint: brokerEndpoint,
        pidFile,
        logFile,
        sessionDir,
        pid,
        pidStartTime: brokerSession?.pidStartTime ?? null,
        killProcess: terminateProcessTree,
        forceKill: forceKillWindows
      });
      clearBrokerSessionIfMatching(cwd, brokerEndpoint);
    });
  }
}

/** Entrypoint for the session lifecycle hook. */
async function main() {
  const input = readHookInput();
  const eventName = process.argv[2] ?? input.hookEventName ?? input.hook_event_name ?? "";

  if (eventName === "SessionStart") {
    await handleSessionStart(input);
    process.stdout.write("{}\n");
    return;
  }

  if (eventName === "SessionEnd") {
    await handleSessionEnd(input);
    process.stdout.write("{}\n");
    return;
  }

  process.stdout.write("{}\n");
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
