// Modified from openai/codex-plugin-cc for Google Antigravity.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  buildPersistentTaskThreadName,
  DEFAULT_CONTINUE_PROMPT,
  findLatestTaskThread,
  getCodexAuthStatus,
  getCodexAvailability,
  getSessionRuntimeStatus,
  importExternalAgentSession,
  interruptAppServerTurn,
  parseStructuredOutput,
  readOutputSchema,
  runAppServerReview,
  runAppServerTurn
} from "./codex.mjs";
import { resolveClaudeSessionPath } from "./claude-session-transfer.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./git.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./job-control.mjs";
import { binaryAvailable, terminateProcessTree } from "./process.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./prompts.mjs";
import {
  renderCancelReport,
  renderJobStatusReport,
  renderNativeReviewResult,
  renderReviewResult,
  renderSetupReport,
  renderStatusReport,
  renderStoredJobResult,
  renderTaskResult
} from "./render.mjs";
import {
  generateJobId,
  getConfig,
  listJobs,
  setConfig,
  upsertJob,
  writeJobFile
} from "./state.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob,
  SESSION_ID_ENV
} from "./tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const SCRIPTS_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const PLUGIN_ROOT_DIR = path.resolve(SCRIPTS_DIR, "..");
const COMPANION_SCRIPT_PATH = path.join(SCRIPTS_DIR, "codex-companion.mjs");
const REVIEW_SCHEMA_PATH = path.join(PLUGIN_ROOT_DIR, "schemas", "review-output.schema.json");

const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const SUMMARY_TEXT_LIMIT = 96;

export const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
export const MODEL_ALIASES = new Map([["spark", "gpt-5.3-codex-spark"]]);
export const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous agent turn.";

/** Приводит имя запрошенной модели с учётом поддерживаемых алиасов. */
export function normalizeRequestedModel(model) {
  if (model == null) {
    return null;
  }
  const normalized = String(model).trim();
  if (!normalized) {
    return null;
  }
  return MODEL_ALIASES.get(normalized.toLowerCase()) ?? normalized;
}

/** Проверяет и нормализует уровень рассуждений Codex. */
export function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use one of: none, minimal, low, medium, high, xhigh.`
    );
  }
  return normalized;
}

/** Приводит рабочий каталог к абсолютному пути относительно процесса. */
export function resolveCommandCwd(cwd) {
  return cwd ? path.resolve(process.cwd(), cwd) : process.cwd();
}

/** Определяет корень рабочего пространства или Git-репозитория. */
export function resolveCommandWorkspace(cwd) {
  return resolveWorkspaceRoot(resolveCommandCwd(cwd));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = SUMMARY_TEXT_LIMIT) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

function resolveSessionId(sessionId = null) {
  return sessionId ?? process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForSession(jobs, sessionId = null) {
  const effectiveSessionId = resolveSessionId(sessionId);
  if (!effectiveSessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === effectiveSessionId);
}

function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.threadId &&
        job.status !== "queued" &&
        job.status !== "running"
    ) ?? null
  );
}

function composeProgress(trackedProgress, externalOnProgress) {
  if (!externalOnProgress) {
    return trackedProgress;
  }
  return (event) => {
    trackedProgress?.(event);
    externalOnProgress(event);
  };
}

/** Проверяет доступность локального Codex CLI и при необходимости прерывает выполнение с подсказкой. */
function ensureCodexAvailable(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error(
      "Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex-setup`."
    );
  }
}

function buildAdversarialReviewPrompt(context, focusText) {
  const template = loadPromptTemplate(PLUGIN_ROOT_DIR, "adversarial-review");
  return interpolateTemplate(template, {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function buildNativeReviewTarget(target) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }

  if (target.mode === "branch") {
    return { type: "baseBranch", branch: target.baseRef };
  }

  return null;
}

function validateNativeReviewRequest(target, focusText) {
  if (focusText.trim()) {
    throw new Error(
      `\`/codex-review\` now maps directly to the built-in reviewer and does not support custom focus text. Retry with \`/codex-adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }

  const nativeTarget = buildNativeReviewTarget(target);
  if (!nativeTarget) {
    throw new Error(
      "This `/codex-review` target is not supported by the built-in reviewer. Retry with `/codex-adversarial-review` for custom targeting."
    );
  }

  return nativeTarget;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  return jobClass === "review" ? "review" : "rescue";
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Codex Review" : `Codex ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false }) {
  if (!resumeLast && String(prompt ?? "").includes(STOP_REVIEW_TASK_MARKER)) {
    return {
      title: "Codex Stop Gate Review",
      summary: "Stop-gate review of previous agent turn"
    };
  }

  const title = resumeLast ? "Codex Resume" : "Codex Task";
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(prompt || fallbackSummary)
  };
}

function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false, sessionId = null }) {
  return createJobRecord(
    {
      id: generateJobId(prefix),
      kind,
      kindLabel: getJobKindLabel(kind, jobClass),
      title,
      workspaceRoot,
      jobClass,
      summary,
      write
    },
    { sessionId }
  );
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

function renderQueuedJobLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}. Check /codex-status ${payload.jobId} for progress.\n`;
}

function spawnDetachedWorker(cwd, workerSubcommand, jobId) {
  const child = spawn(
    process.execPath,
    [COMPANION_SCRIPT_PATH, workerSubcommand, "--cwd", cwd, "--job-id", jobId],
    {
      cwd,
      env: process.env,
      detached: true,
      stdio: "ignore",
      windowsHide: true
    }
  );
  child.unref();
  return child;
}

function enqueueBackgroundJob(cwd, job, workerSubcommand, request) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const child = spawnDetachedWorker(cwd, workerSubcommand, job.id);
  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: child.pid ?? null,
    logFile,
    request
  };
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, queuedRecord);

  const payload = {
    jobId: job.id,
    status: "queued",
    title: job.title,
    summary: job.summary,
    logFile
  };

  return {
    jobId: job.id,
    status: "queued",
    payload,
    rendered: renderQueuedJobLaunch(payload)
  };
}

async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = resolveSessionId(options.sessionId);
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForSession(jobs, sessionId);
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && isActiveJobStatus(job.status));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Use /codex-status before continuing it.`);
  }

  const trackedTask = findLatestResumableTaskJob(visibleJobs);
  if (trackedTask) {
    return { id: trackedTask.threadId };
  }

  if (sessionId) {
    return null;
  }

  return findLatestTaskThread(workspaceRoot);
}

async function executeReviewRun(request) {
  ensureCodexAvailable(request.cwd);
  ensureGitRepository(request.cwd);

  const target = resolveReviewTarget(request.cwd, {
    base: request.base,
    scope: request.scope
  });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  if (reviewName === "Review") {
    const reviewTarget = validateNativeReviewRequest(target, focusText);
    const result = await runAppServerReview(request.cwd, {
      target: reviewTarget,
      model: request.model,
      onProgress: request.onProgress
    });
    const payload = {
      review: reviewName,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      codex: {
        status: result.status,
        stderr: result.stderr,
        stdout: result.reviewText,
        reasoning: result.reasoningSummary
      }
    };
    const rendered = renderNativeReviewResult(
      {
        status: result.status,
        stdout: result.reviewText,
        stderr: result.stderr
      },
      { reviewLabel: reviewName, targetLabel: target.label, reasoningSummary: result.reasoningSummary }
    );

    return {
      exitStatus: result.status,
      threadId: result.threadId,
      turnId: result.turnId,
      payload,
      rendered,
      summary: firstMeaningfulLine(result.reviewText, `${reviewName} completed.`),
      jobTitle: `Codex ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label
    };
  }

  const context = collectReviewContext(request.cwd, target);
  const prompt = buildAdversarialReviewPrompt(context, focusText);
  const result = await runAppServerTurn(context.repoRoot, {
    prompt,
    model: request.model,
    sandbox: "read-only",
    outputSchema: readOutputSchema(REVIEW_SCHEMA_PATH),
    onProgress: request.onProgress
  });
  const parsed = parseStructuredOutput(result.finalMessage, {
    status: result.status,
    failureMessage: result.error?.message ?? result.stderr
  });
  const payload = {
    review: reviewName,
    target,
    threadId: result.threadId,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary
    },
    codex: {
      status: result.status,
      stderr: result.stderr,
      stdout: result.finalMessage,
      reasoning: result.reasoningSummary
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      reasoningSummary: result.reasoningSummary
    }),
    summary:
      parsed.parsed?.summary ??
      parsed.parseError ??
      firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`),
    jobTitle: `Codex ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}

async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  ensureCodexAvailable(request.cwd);

  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: Boolean(request.resumeLast || request.threadId)
  });

  let resumeThreadId = request.threadId ? String(request.threadId).trim() : null;
  if (!resumeThreadId && request.resumeLast) {
    const latestThread = await resolveLatestTrackedTaskThread(workspaceRoot, {
      excludeJobId: request.jobId,
      sessionId: request.sessionId
    });
    if (!latestThread) {
      throw new Error("No previous Codex task thread was found for this repository.");
    }
    resumeThreadId = latestThread.id;
  }

  if (!request.prompt && !resumeThreadId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  const result = await runAppServerTurn(workspaceRoot, {
    resumeThreadId,
    prompt: request.prompt,
    defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "",
    model: request.model,
    effort: request.effort,
    sandbox: request.write ? "workspace-write" : "read-only",
    onProgress: request.onProgress,
    persistThread: true,
    threadName: resumeThreadId
      ? null
      : buildPersistentTaskThreadName(request.prompt || DEFAULT_CONTINUE_PROMPT)
  });

  const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
  const failureMessage = result.error?.message ?? result.stderr ?? "";
  const rendered = renderTaskResult(
    {
      rawOutput,
      failureMessage,
      reasoningSummary: result.reasoningSummary
    },
    {
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write: Boolean(request.write)
    }
  );
  const payload = {
    status: result.status,
    threadId: result.threadId,
    rawOutput,
    touchedFiles: result.touchedFiles,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered,
    summary: firstMeaningfulLine(
      rawOutput,
      firstMeaningfulLine(failureMessage, `${taskMetadata.title} finished.`)
    ),
    jobTitle: taskMetadata.title,
    jobClass: "task",
    write: Boolean(request.write)
  };
}

async function buildSetupReport(cwd, actionsTaken = []) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd });
  const codexStatus = getCodexAvailability(cwd);
  const authStatus = await getCodexAuthStatus(cwd);
  const config = getConfig(workspaceRoot);

  const nextSteps = [];
  if (!codexStatus.available) {
    nextSteps.push("Install Codex with `npm install -g @openai/codex`.");
  }
  if (codexStatus.available && !authStatus.loggedIn && authStatus.requiresOpenaiAuth) {
    nextSteps.push("Run `codex login`.");
    nextSteps.push(
      "If browser login is blocked, retry with `codex login --device-auth` or `codex login --with-api-key`."
    );
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/codex-setup --enable-review-gate` to require a fresh review before stop.");
  }

  return {
    ready: nodeStatus.available && codexStatus.available && authStatus.loggedIn,
    node: nodeStatus,
    npm: npmStatus,
    codex: codexStatus,
    auth: authStatus,
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

function renderTransferResult(payload) {
  const lines = [
    "Transferred the Claude session into a Codex thread with visible turn history.",
    `Codex session ID: ${payload.threadId}`,
    `Resume in Codex: ${payload.resumeCommand}`
  ];
  return `${lines.join("\n")}\n`;
}

/** Проверяет готовность Codex CLI/авторизации и управляет флагом stop-review-gate. */
export async function runSetup({
  cwd: rawCwd = null,
  enableReviewGate = false,
  disableReviewGate = false
} = {}) {
  if (enableReviewGate && disableReviewGate) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const cwd = resolveCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const actionsTaken = [];

  if (enableReviewGate) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (disableReviewGate) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  const payload = await buildSetupReport(cwd, actionsTaken);
  return {
    payload,
    rendered: renderSetupReport(payload)
  };
}

/** Запускает обычное или adversarial-ревью Codex в основном или фоновом режиме. */
export async function runReview({
  cwd: rawCwd = null,
  base = null,
  scope = null,
  model = null,
  focusText = "",
  reviewName = "Review",
  background = false,
  wait = false,
  sessionId = null,
  onProgress = null,
  logProgressToStderr = false
} = {}) {
  if (background && wait) {
    throw new Error("Choose either --wait or --background.");
  }

  const cwd = resolveCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const normalizedFocus = String(focusText ?? "").trim();
  const normalizedModel = normalizeRequestedModel(model);
  const target = resolveReviewTarget(cwd, { base, scope });

  if (reviewName === "Review") {
    validateNativeReviewRequest(target, normalizedFocus);
  }

  const metadata = buildReviewJobMetadata(reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary,
    sessionId: resolveSessionId(sessionId)
  });

  if (background) {
    ensureCodexAvailable(cwd);
    ensureGitRepository(cwd);
    return enqueueBackgroundJob(cwd, job, "review-worker", {
      cwd,
      base: base ?? null,
      scope: scope ?? null,
      model: normalizedModel,
      focusText: normalizedFocus,
      reviewName,
      jobId: job.id
    });
  }

  const { logFile, progress } = createTrackedProgress(job, { stderr: logProgressToStderr });
  const execution = await runTrackedJob(
    job,
    () =>
      executeReviewRun({
        cwd,
        base,
        scope,
        model: normalizedModel,
        focusText: normalizedFocus,
        reviewName,
        onProgress: composeProgress(progress, onProgress)
      }),
    { logFile }
  );

  return {
    jobId: job.id,
    status: execution.exitStatus === 0 ? "completed" : "failed",
    exitStatus: execution.exitStatus,
    threadId: execution.threadId,
    turnId: execution.turnId,
    payload: execution.payload,
    rendered: execution.rendered
  };
}

/** Выполняет задачу или консультацию Codex в read-only или write-режиме (синхронно или в фоне). */
export async function runTask({
  cwd: rawCwd = null,
  prompt = "",
  write = false,
  model = null,
  effort = null,
  threadId = null,
  resumeLast = false,
  fresh = false,
  background = false,
  wait = false,
  sessionId = null,
  onProgress = null,
  logProgressToStderr = false
} = {}) {
  if (background && wait) {
    throw new Error("Choose either --wait or --background.");
  }

  const normalizedThreadId = threadId ? String(threadId).trim() : null;
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  if (normalizedThreadId && (resumeLast || fresh)) {
    throw new Error("Cannot combine threadId with resumeLast or fresh.");
  }

  const cwd = resolveCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const normalizedModel = normalizeRequestedModel(model);
  const normalizedEffort = normalizeReasoningEffort(effort);
  const effectiveSessionId = resolveSessionId(sessionId);
  const trimmedPrompt = typeof prompt === "string" ? prompt : String(prompt ?? "");
  const isWrite = Boolean(write);

  if (!trimmedPrompt.trim() && !resumeLast && !normalizedThreadId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  const taskMetadata = buildTaskRunMetadata({
    prompt: trimmedPrompt,
    resumeLast: Boolean(resumeLast || normalizedThreadId)
  });
  const job = createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write: isWrite,
    sessionId: effectiveSessionId
  });

  if (background) {
    ensureCodexAvailable(cwd);
    return enqueueBackgroundJob(cwd, job, "task-worker", {
      cwd,
      model: normalizedModel,
      effort: normalizedEffort,
      prompt: trimmedPrompt,
      write: isWrite,
      threadId: normalizedThreadId,
      resumeLast: Boolean(resumeLast),
      sessionId: effectiveSessionId,
      jobId: job.id
    });
  }

  const { logFile, progress } = createTrackedProgress(job, { stderr: logProgressToStderr });
  const execution = await runTrackedJob(
    job,
    () =>
      executeTaskRun({
        cwd,
        model: normalizedModel,
        effort: normalizedEffort,
        prompt: trimmedPrompt,
        write: isWrite,
        threadId: normalizedThreadId,
        resumeLast: Boolean(resumeLast),
        sessionId: effectiveSessionId,
        jobId: job.id,
        onProgress: composeProgress(progress, onProgress)
      }),
    { logFile }
  );

  return {
    jobId: job.id,
    status: execution.exitStatus === 0 ? "completed" : "failed",
    exitStatus: execution.exitStatus,
    threadId: execution.threadId,
    turnId: execution.turnId,
    touchedFiles: execution.payload.touchedFiles ?? [],
    payload: execution.payload,
    rendered: execution.rendered
  };
}

/** Ищет последнюю доступную для продолжения задачу Codex в текущей сессии или репозитории. */
export function getResumeCandidate({ cwd: rawCwd = null, sessionId = null } = {}) {
  const cwd = resolveCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const effectiveSessionId = resolveSessionId(sessionId);
  const jobs = filterJobsForSession(sortJobsNewestFirst(listJobs(workspaceRoot)), effectiveSessionId);
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId: effectiveSessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";

  return { payload, rendered };
}

/** Возвращает сводку состояния заданий Codex или статус конкретного задания с ожиданием. */
export async function getStatus({
  cwd: rawCwd = null,
  jobId = "",
  all = false,
  wait = false,
  timeoutMs = null,
  pollIntervalMs = null,
  sessionId = null
} = {}) {
  const cwd = resolveCommandCwd(rawCwd);
  const reference = String(jobId ?? "").trim();
  if (reference) {
    const payload = wait
      ? await waitForSingleJobSnapshot(cwd, reference, { timeoutMs, pollIntervalMs })
      : buildSingleJobSnapshot(cwd, reference);
    return {
      payload,
      rendered: renderJobStatusReport(payload.job)
    };
  }

  if (wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  const payload = buildStatusSnapshot(cwd, {
    all: Boolean(all),
    sessionId: resolveSessionId(sessionId)
  });
  return {
    payload,
    rendered: renderStatusReport(payload)
  };
}

/** Возвращает сохранённый итоговый вывод завершённого задания Codex. */
export function getResult({ cwd: rawCwd = null, jobId = "", sessionId = null } = {}) {
  const cwd = resolveCommandCwd(rawCwd);
  const reference = String(jobId ?? "").trim();
  const { workspaceRoot, job } = resolveResultJob(cwd, reference, {
    sessionId: resolveSessionId(sessionId)
  });
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = {
    job,
    storedJob
  };
  return {
    payload,
    rendered: renderStoredJobResult(job, storedJob)
  };
}

/** Прерывает активное фоновое задание Codex и помечает его отменённым. */
export async function cancelJob({ cwd: rawCwd = null, jobId = "", sessionId = null } = {}) {
  const cwd = resolveCommandCwd(rawCwd);
  const reference = String(jobId ?? "").trim();
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, {
    env: process.env,
    sessionId: resolveSessionId(sessionId)
  });
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const threadId = existing.threadId ?? job.threadId ?? null;
  const turnId = existing.turnId ?? job.turnId ?? null;

  const interrupt = await interruptAppServerTurn(cwd, { threadId, turnId });
  if (interrupt.attempted) {
    appendLogLine(
      job.logFile,
      interrupt.interrupted
        ? `Requested Codex turn interrupt for ${turnId} on ${threadId}.`
        : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
    );
  }

  terminateProcessTree(job.pid ?? Number.NaN);
  appendLogLine(job.logFile, "Cancelled by user.");

  const completedAt = nowIso();
  const nextJob = {
    ...job,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    completedAt,
    errorMessage: "Cancelled by user."
  };

  writeJobFile(workspaceRoot, job.id, {
    ...existing,
    ...nextJob,
    cancelledAt: completedAt
  });
  upsertJob(workspaceRoot, {
    id: job.id,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    errorMessage: "Cancelled by user.",
    completedAt
  });

  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: job.title,
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted
  };

  return {
    payload,
    rendered: renderCancelReport(nextJob)
  };
}

/** Импортирует сохранённую JSONL-сессию Claude Code в тред Codex. */
export async function runTransfer({ cwd: rawCwd = null, source = null } = {}) {
  const cwd = resolveCommandCwd(rawCwd);
  const sourcePath = resolveClaudeSessionPath(cwd, { source });
  const result = await importExternalAgentSession(cwd, { sourcePath });
  const payload = {
    threadId: result.threadId,
    resumeCommand: `codex resume ${result.threadId}`,
    sourcePath,
    sessionId: path.basename(sourcePath, ".jsonl")
  };

  return {
    payload,
    rendered: renderTransferResult(payload)
  };
}

async function runStoredWorker(rawCwd, jobId, executor) {
  if (!jobId) {
    throw new Error("Missing required --job-id for background worker.");
  }

  const cwd = resolveCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const storedJob = readStoredJob(workspaceRoot, jobId);
  if (!storedJob) {
    throw new Error(`No stored job found for ${jobId}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${jobId} is missing its request payload.`);
  }

  const { logFile, progress } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    {
      logFile: storedJob.logFile ?? null
    }
  );

  await runTrackedJob(
    {
      ...storedJob,
      workspaceRoot,
      logFile
    },
    () =>
      executor({
        ...request,
        onProgress: progress
      }),
    { logFile }
  );
}

/** Запускает отложенную фоновую задачу Codex внутри отдельного worker-процесса. */
export async function runTaskWorker({ cwd = null, jobId } = {}) {
  await runStoredWorker(cwd, jobId, executeTaskRun);
}

/** Запускает отложенное фоновое ревью Codex внутри отдельного worker-процесса. */
export async function runReviewWorker({ cwd = null, jobId } = {}) {
  await runStoredWorker(cwd, jobId, executeReviewRun);
}
