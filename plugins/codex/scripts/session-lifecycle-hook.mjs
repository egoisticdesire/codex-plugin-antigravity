#!/usr/bin/env node
// Modified from openai/codex-plugin-cc for Google Antigravity.

import fs from "node:fs";
import process from "node:process";

import { BROKER_ENDPOINT_ENV } from "./lib/app-server.mjs";
import {
  clearBrokerSession,
  LOG_FILE_ENV,
  loadBrokerSession,
  PID_FILE_ENV,
  sendBrokerShutdown,
  teardownBrokerSession,
  waitForBrokerEndpoint
} from "./lib/broker-lifecycle.mjs";
import { TRANSCRIPT_PATH_ENV } from "./lib/claude-session-transfer.mjs";
import { terminateProcessTree } from "./lib/process.mjs";
import { loadState, resolvePluginDataDir, resolveStateFile, saveState } from "./lib/state.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";
const STALE_BROKER_PROBE_TIMEOUT_MS = 150;

/** Считывает входной JSON-контекст хука из stdin. */
function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

/** Экранирует значение переменной окружения для shell-файла экспорта. */
function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
}

/** Добавляет экспорт переменной в CLAUDE_ENV_FILE при его наличии (совместимость). */
function appendEnvVar(name, value) {
  if (!process.env.CLAUDE_ENV_FILE || value == null || value === "") {
    return;
  }
  fs.appendFileSync(process.env.CLAUDE_ENV_FILE, `export ${name}=${shellEscape(value)}\n`, "utf8");
}

/** Возвращает уникальный список рабочих каталогов из входных данных хука. */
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

/** Удаляет устаревший или недоступный сокет брокера Codex, не затрагивая живые брокеры. */
async function cleanupStaleBrokerSession(cwd) {
  const brokerSession = loadBrokerSession(cwd);
  if (!brokerSession) {
    return;
  }

  const ready = brokerSession.endpoint
    ? await waitForBrokerEndpoint(brokerSession.endpoint, STALE_BROKER_PROBE_TIMEOUT_MS).catch(() => false)
    : false;
  if (ready) {
    return;
  }

  teardownBrokerSession({
    endpoint: brokerSession.endpoint ?? null,
    pidFile: brokerSession.pidFile ?? null,
    logFile: brokerSession.logFile ?? null,
    sessionDir: brokerSession.sessionDir ?? null,
    pid: brokerSession.pid ?? null,
    killProcess: terminateProcessTree
  });
  clearBrokerSession(cwd);
}

/** Останавливает и удаляет задания указанной завершающейся сессии. */
function cleanupSessionJobs(cwd, sessionId) {
  if (!cwd || !sessionId) {
    return;
  }

  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const stateFile = resolveStateFile(workspaceRoot);
  if (!fs.existsSync(stateFile)) {
    return;
  }

  const state = loadState(workspaceRoot);
  const removedJobs = state.jobs.filter((job) => job.sessionId === sessionId);
  if (removedJobs.length === 0) {
    return;
  }

  for (const job of removedJobs) {
    const stillRunning = job.status === "queued" || job.status === "running";
    if (!stillRunning) {
      continue;
    }
    try {
      terminateProcessTree(job.pid ?? Number.NaN);
    } catch {
      // Ignore teardown failures during session shutdown.
    }
  }

  saveState(workspaceRoot, {
    ...state,
    jobs: state.jobs.filter((job) => job.sessionId !== sessionId)
  });
}

/** Обрабатывает событие SessionStart для Antigravity и legacy-окружения. */
async function handleSessionStart(input) {
  const sessionId = input.conversationId || input.session_id || null;
  const transcriptPath = input.transcriptPath || input.transcript_path || null;
  const pluginDataDir = resolvePluginDataDir();

  appendEnvVar(SESSION_ID_ENV, sessionId);
  appendEnvVar(TRANSCRIPT_PATH_ENV, transcriptPath);
  if (process.env.CLAUDE_PLUGIN_DATA) {
    appendEnvVar("CLAUDE_PLUGIN_DATA", process.env.CLAUDE_PLUGIN_DATA);
  } else if (pluginDataDir) {
    appendEnvVar("PLUGIN_DATA", pluginDataDir);
  }

  for (const workspace of collectHookWorkspaces(input)) {
    await cleanupStaleBrokerSession(workspace);
  }
}

/** Обрабатывает событие SessionEnd для очистки фоновых процессов и заданий. */
async function handleSessionEnd(input) {
  const cwd = collectHookWorkspaces(input)[0];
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

  if (brokerEndpoint) {
    await sendBrokerShutdown(brokerEndpoint);
  }

  const sessionId = input.conversationId || input.session_id || process.env[SESSION_ID_ENV];
  cleanupSessionJobs(cwd, sessionId);
  teardownBrokerSession({
    endpoint: brokerEndpoint,
    pidFile,
    logFile,
    sessionDir,
    pid,
    killProcess: terminateProcessTree
  });
  clearBrokerSession(cwd);
}

/** Точка входа lifecycle-хука плагина. */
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
