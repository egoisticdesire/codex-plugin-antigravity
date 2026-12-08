#!/usr/bin/env node
// Modified from openai/codex-plugin-cc for Google Antigravity.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { getCodexAvailability } from "./lib/codex.mjs";
import { sortJobsNewestFirst } from "./lib/job-control.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./lib/prompts.mjs";
import { getConfig, listJobs } from "./lib/state.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const STOP_REVIEW_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_STOP_REVIEW_CONTINUATIONS = 2;
const TRANSCRIPT_TAIL_LIMIT_BYTES = 64 * 1024;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");

/** Считывает входной JSON-контекст события Stop из stdin. */
function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

/** Печатает JSON-ответ в stdout в формате контракта Antigravity Stop hook. */
function emitOutput(payload = {}) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/** Записывает диагностическую заметку в stderr без влияния на stdout-контракт. */
function logNote(message) {
  if (!message) {
    return;
  }
  process.stderr.write(`${message}\n`);
}

/** Определяет рабочий каталог из camelCase/legacy полей входного контекста. */
function resolveHookCwd(input = {}) {
  if (typeof input.cwd === "string" && input.cwd.trim()) {
    return input.cwd.trim();
  }
  if (Array.isArray(input.workspacePaths)) {
    const first = input.workspacePaths.find((entry) => typeof entry === "string" && entry.trim());
    if (first) {
      return first.trim();
    }
  }
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

/** Извлекает идентификатор текущей беседы или сессии. */
function resolveHookSessionId(input = {}) {
  return input.conversationId || input.session_id || process.env[SESSION_ID_ENV] || null;
}

/** Отбирает задания, относящиеся к текущей сессии, если она известна. */
function filterJobsForCurrentSession(jobs, input = {}) {
  const sessionId = resolveHookSessionId(input);
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

/** Извлекает текст последнего ответа ассистента из JSON-записи транскрипта Antigravity. */
function extractAssistantTextFromEntry(entry) {
  if (!entry || typeof entry !== "object") {
    return "";
  }

  const directCandidates = [
    entry?.plannerResponse?.response,
    entry?.plannerResponse?.message,
    entry?.assistantMessage?.text,
    entry?.response?.text
  ];
  for (const candidate of directCandidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  const role = entry?.role || entry?.type || entry?.message?.role;
  if (role === "assistant" || role === "model") {
    const content = entry?.message?.content ?? entry?.content ?? entry?.text;
    if (typeof content === "string" && content.trim()) {
      return content.trim();
    }
    if (Array.isArray(content)) {
      const joined = content
        .map((part) => (typeof part === "string" ? part : part?.text ?? ""))
        .filter(Boolean)
        .join("\n")
        .trim();
      if (joined) {
        return joined;
      }
    }
  }

  return "";
}

/** Безопасно считывает последний ответ ассистента из input или файла транскрипта. */
function extractLastAssistantMessage(input = {}) {
  const direct = input.lastAssistantMessage ?? input.last_assistant_message;
  if (typeof direct === "string" && direct.trim()) {
    return direct.trim();
  }

  const transcriptPath = input.transcriptPath || input.transcript_path;
  if (typeof transcriptPath !== "string" || !transcriptPath.trim() || !fs.existsSync(transcriptPath)) {
    return "";
  }

  try {
    const stats = fs.statSync(transcriptPath);
    const startOffset = Math.max(0, stats.size - TRANSCRIPT_TAIL_LIMIT_BYTES);
    const fd = fs.openSync(transcriptPath, "r");
    let rawTail = "";
    try {
      const length = stats.size - startOffset;
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, startOffset);
      rawTail = buffer.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }

    const lines = rawTail.split(/\r?\n/).filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        const parsed = JSON.parse(lines[index]);
        const text = extractAssistantTextFromEntry(parsed);
        if (text) {
          return text;
        }
      } catch {
        // Пропускаем неполную первую строку при чтении хвоста файла или повреждённые строки.
      }
    }
  } catch {
    return "";
  }

  return "";
}

/** Формирует промпт для stop-gate ревью на основе шаблона и последнего ответа агента. */
function buildStopReviewPrompt(input = {}) {
  const lastAssistantMessage = extractLastAssistantMessage(input);
  const template = loadPromptTemplate(ROOT_DIR, "stop-review-gate");
  const agentResponseBlock = lastAssistantMessage
    ? ["Previous agent response:", lastAssistantMessage].join("\n")
    : "";
  return interpolateTemplate(template, {
    AGENT_RESPONSE_BLOCK: agentResponseBlock
  });
}

/** Проверяет доступность Codex CLI и формирует диагностику, если он не настроен. */
function buildSetupNote(cwd) {
  const availability = getCodexAvailability(cwd);
  if (availability.available) {
    return null;
  }

  const detail = availability.detail ? ` ${availability.detail}.` : "";
  return `Codex is not set up for the review gate.${detail} Run /codex-setup.`;
}

/** Разбирает строгий формат ответа ALLOW:/BLOCK: от Codex stop-gate. */
function parseStopReviewOutput(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned no final output. Run /codex-review --wait manually or bypass the gate."
    };
  }

  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("ALLOW:")) {
    return { ok: true, reason: null };
  }
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return {
      ok: false,
      reason: `Codex stop-time review found issues that still need fixes before ending the session: ${reason}`
    };
  }

  return {
    ok: false,
    reason:
      "The stop-time Codex review task returned an unexpected answer. Run /codex-review --wait manually or bypass the gate."
  };
}

/** Запускает синхронную проверку Codex перед завершением хода агента. */
function runStopReview(cwd, input = {}) {
  const scriptPath = path.join(SCRIPT_DIR, "codex-companion.mjs");
  const prompt = buildStopReviewPrompt(input);
  const sessionId = resolveHookSessionId(input);
  const childEnv = {
    ...process.env,
    ...(sessionId ? { [SESSION_ID_ENV]: sessionId } : {})
  };
  const result = spawnSync(process.execPath, [scriptPath, "task", "--json", prompt], {
    cwd,
    env: childEnv,
    encoding: "utf8",
    timeout: STOP_REVIEW_TIMEOUT_MS
  });

  if (result.error?.code === "ETIMEDOUT") {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task timed out after 15 minutes. Run /codex-review --wait manually or bypass the gate."
    };
  }

  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "").trim();
    return {
      ok: false,
      reason: detail
        ? `The stop-time Codex review task failed: ${detail}`
        : "The stop-time Codex review task failed. Run /codex-review --wait manually or bypass the gate."
    };
  }

  try {
    const payload = JSON.parse(result.stdout);
    return parseStopReviewOutput(payload?.rawOutput);
  } catch {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned invalid JSON. Run /codex-review --wait manually or bypass the gate."
    };
  }
}

/** Проверяет, следует ли пропустить stop-review-gate из-за причины завершения или защиты от зацикливания. */
function shouldSkipStopReview(input = {}) {
  if (typeof input.terminationReason === "string" && input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") {
    return true;
  }

  if (input.continuationActive) {
    const executionNum = input.executionNum === undefined ? MAX_STOP_REVIEW_CONTINUATIONS : Number(input.executionNum);
    if (!Number.isFinite(executionNum) || executionNum >= MAX_STOP_REVIEW_CONTINUATIONS) {
      return true;
    }
  }

  return false;
}

/** Основная точка входа Stop-хука Antigravity. */
function main() {
  const input = readHookInput();
  const cwd = resolveHookCwd(input);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);

  const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(listJobs(workspaceRoot), input));
  const runningJob = jobs.find((job) => job.status === "queued" || job.status === "running");
  const runningTaskNote = runningJob
    ? `Codex task ${runningJob.id} is still running. Check /codex-status and use /codex-cancel ${runningJob.id} if you want to stop it before ending the session.`
    : null;

  if (!config.stopReviewGate) {
    logNote(runningTaskNote);
    emitOutput({});
    return;
  }

  if (shouldSkipStopReview(input)) {
    logNote(runningTaskNote);
    emitOutput({});
    return;
  }

  const setupNote = buildSetupNote(cwd);
  if (setupNote) {
    logNote(setupNote);
    logNote(runningTaskNote);
    emitOutput({});
    return;
  }

  const review = runStopReview(cwd, input);
  if (!review.ok) {
    emitOutput({
      decision: "continue",
      reason: runningTaskNote ? `${runningTaskNote} ${review.reason}` : review.reason
    });
    return;
  }

  logNote(runningTaskNote);
  emitOutput({});
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
