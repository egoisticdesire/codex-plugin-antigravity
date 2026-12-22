// Modified from openai/codex-plugin-cc for Google Antigravity.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { BROKER_ENDPOINT_ENV } from "./app-server.mjs";
import { loadBrokerSession } from "./broker-lifecycle.mjs";
import {
  buildPersistentTaskThreadName,
  DEFAULT_CONTINUE_PROMPT,
  findLatestTaskThread,
  getCodexAuthStatus,
  getCodexAvailability,
  getSessionRuntimeStatus,
  interruptAppServerTurn,
  parseStructuredOutput,
  readOutputSchema,
  runAppServerReview,
  runAppServerTurn
} from "./codex.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./git.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./job-control.mjs";
import { binaryAvailable, getProcessIdentity, isProcessAlive, terminateProcessTree } from "./process.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./prompts.mjs";
import {
  renderCancelReport,
  renderJobStatusReport,
  renderNativeReviewResult,
  renderReviewResult,
  renderSetupReport,
  renderStatusReport,
  renderStoredJobResult,
  renderTaskResult,
  validateReviewResultShape
} from "./render.mjs";
import {
  generateJobId,
  getConfig,
  getGlobalConfig,
  listJobs,
  readJobFile,
  resolveJobFile,
  setConfig,
  setGlobalConfig,
  updateState,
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
  SESSION_ID_ENV,
  stripIndexRequestPayload
} from "./tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const SCRIPTS_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const PLUGIN_ROOT_DIR = path.resolve(SCRIPTS_DIR, "..");
const COMPANION_SCRIPT_PATH = path.join(SCRIPTS_DIR, "codex-companion.mjs");
const REVIEW_SCHEMA_PATH = path.join(PLUGIN_ROOT_DIR, "schemas", "review-output.schema.json");

const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 120000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const SUMMARY_TEXT_LIMIT = 96;
const CRASHED_WORKER_MESSAGE = "Background worker exited unexpectedly before recording a final result.";
const DEAD_LAUNCHER_MESSAGE = "Background job launcher exited before starting the worker.";
const activeInProcessAborts = new Map();
const activeInProcessJobs = new Set();

/** Checks whether a recorded process PID is alive and matches its captured POSIX start time. */
export function isTrackedProcessStillSame(pid, expectedStartTime) {
  if (!Number.isInteger(pid) || pid <= 1 || !isProcessAlive(pid)) {
    return false;
  }
  if (!expectedStartTime || process.platform === "win32") {
    return true;
  }
  const currentStartTime = getProcessIdentity(pid);
  if (currentStartTime === undefined) {
    return true;
  }
  return currentStartTime === expectedStartTime;
}

/** Determines whether an active job's backing launcher, worker, or owner process has died. */
function getStaleJobFailureMessage(job) {
  if (job.status !== "queued" && job.status !== "running") {
    return null;
  }
  if (job.executionMode === "in-process") {
    return Number.isInteger(job.ownerPid) &&
      job.ownerPid > 1 &&
      !isTrackedProcessStillSame(job.ownerPid, job.ownerPidStartTime)
      ? CRASHED_WORKER_MESSAGE
      : null;
  }
  if (Number.isInteger(job.pid) && job.pid > 1) {
    return isTrackedProcessStillSame(job.pid, job.pidStartTime) ? null : CRASHED_WORKER_MESSAGE;
  }
  if (job.status === "queued" && Number.isInteger(job.launcherPid) && job.launcherPid > 1) {
    return isTrackedProcessStillSame(job.launcherPid, job.launcherPidStartTime) ? null : DEAD_LAUNCHER_MESSAGE;
  }
  return null;
}

function createLinkedAbortController(callerSignal = null) {
  const controller = new AbortController();
  if (!callerSignal) {
    return { controller, cleanup: () => {} };
  }
  if (callerSignal.aborted) {
    controller.abort();
    return { controller, cleanup: () => {} };
  }
  const onAbort = () => controller.abort();
  callerSignal.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    cleanup: () => callerSignal.removeEventListener("abort", onAbort)
  };
}

/** Reconciles queued or running jobs whose backing process died, whose stored file is already terminal, or whose in-process finalizer exited. */
export function reconcileStaleJobs(workspaceRoot) {
  const jobs = listJobs(workspaceRoot);
  const hasActiveCandidate = jobs.some((job) => job.status === "queued" || job.status === "running");
  if (!hasActiveCandidate) {
    return [];
  }

  const reconciledIds = [];
  const completedAt = nowIso();
  updateState(workspaceRoot, (state) => {
    for (let index = 0; index < state.jobs.length; index += 1) {
      const entry = state.jobs[index];
      if (entry.status !== "queued" && entry.status !== "running") {
        continue;
      }

      let stored = null;
      try {
        const jobFile = resolveJobFile(workspaceRoot, entry.id);
        if (fs.existsSync(jobFile)) {
          stored = readJobFile(jobFile);
        }
      } catch {
        // Ignore corrupt or missing per-job file during reconciliation.
      }

      const isStoredTerminal =
        stored && (stored.status === "completed" || stored.status === "failed" || stored.status === "cancelled");
      const staleErrorMessage = getStaleJobFailureMessage(entry);
      const isAbandonedInProcessFinalizer =
        entry.executionMode === "in-process" &&
        entry.ownerPid === process.pid &&
        !activeInProcessJobs.has(entry.id) &&
        Boolean(entry.turnCompletedAt || stored?.turnCompletedAt);

      if (!staleErrorMessage && !isStoredTerminal && !isAbandonedInProcessFinalizer) {
        continue;
      }

      const effectiveStaleError = staleErrorMessage ?? CRASHED_WORKER_MESSAGE;
      reconciledIds.push(entry.id);

      const hasFinalizingSnapshot =
        !isStoredTerminal &&
        Boolean(entry.turnCompletedAt || stored?.turnCompletedAt) &&
        stored &&
        (typeof stored.finalizingExitStatus === "number" || typeof stored.rendered === "string" || stored.result);
      const reconciledStatus = isStoredTerminal
        ? stored.status
        : hasFinalizingSnapshot
          ? stored.finalizingExitStatus === 0
            ? "completed"
            : "failed"
          : "failed";
      const reconciledPhase = isStoredTerminal
        ? (stored.phase ?? (stored.status === "completed" ? "done" : stored.status))
        : reconciledStatus === "completed"
          ? "done"
          : "failed";
      const reconciledCompletedAt = isStoredTerminal
        ? (stored.completedAt ?? stored.cancelledAt ?? completedAt)
        : hasFinalizingSnapshot
          ? (entry.turnCompletedAt ?? stored.turnCompletedAt ?? completedAt)
          : completedAt;
      const reconciledErrorMessage = isStoredTerminal
        ? stored.errorMessage
        : hasFinalizingSnapshot
          ? (reconciledStatus === "failed" ? (stored.errorMessage ?? effectiveStaleError) : undefined)
          : effectiveStaleError;

      const reconciledThreadArchived = isStoredTerminal
        ? stored.threadArchived
        : hasFinalizingSnapshot
          ? stored.threadArchived !== undefined
            ? stored.threadArchived
            : (stored.threadMode ?? entry.threadMode) === "archive"
              ? "unknown"
              : entry.threadArchived
          : (stored?.threadArchived ?? entry.threadArchived);
      const reconciledArchiveObservedAt = isStoredTerminal
        ? stored.threadArchiveObservedAt
        : (stored?.threadArchiveObservedAt ?? entry.threadArchiveObservedAt);

      const baseEntry =
        isStoredTerminal && !Object.prototype.hasOwnProperty.call(stored, "threadArchived")
          ? (() => {
              const { threadArchived: _a, threadArchiveObservedAt: _t, ...rest } = entry;
              return rest;
            })()
          : entry;

      state.jobs[index] = {
        ...baseEntry,
        status: reconciledStatus,
        phase: reconciledPhase,
        ...((isStoredTerminal || hasFinalizingSnapshot) && stored.summary ? { summary: stored.summary } : {}),
        ...(isStoredTerminal && stored.threadId !== undefined ? { threadId: stored.threadId } : {}),
        ...(isStoredTerminal && stored.turnId !== undefined ? { turnId: stored.turnId } : {}),
        ...(isStoredTerminal && stored.threadMode ? { threadMode: stored.threadMode } : {}),
        ...(isStoredTerminal && stored.resumable === false ? { resumable: false } : {}),
        ...(reconciledThreadArchived !== undefined ? { threadArchived: reconciledThreadArchived } : {}),
        ...(reconciledArchiveObservedAt ? { threadArchiveObservedAt: reconciledArchiveObservedAt } : {}),
        ...((isStoredTerminal || hasFinalizingSnapshot) && stored.threadMode === "ephemeral" ? { threadId: null } : {}),
        pid: null,
        pidStartTime: null,
        launcherPid: null,
        launcherPidStartTime: null,
        completedAt: reconciledCompletedAt,
        ...(reconciledErrorMessage ? { errorMessage: reconciledErrorMessage } : {})
      };

      if (stored && (stored.status === "queued" || stored.status === "running")) {
        try {
          writeJobFile(workspaceRoot, entry.id, {
            ...stored,
            status: reconciledStatus,
            phase: reconciledPhase,
            ...(reconciledThreadArchived !== undefined ? { threadArchived: reconciledThreadArchived } : {}),
            ...(reconciledArchiveObservedAt ? { threadArchiveObservedAt: reconciledArchiveObservedAt } : {}),
            ...(reconciledThreadArchived !== undefined && stored.result && typeof stored.result === "object"
              ? { result: { ...stored.result, threadArchived: reconciledThreadArchived } }
              : {}),
            ...(hasFinalizingSnapshot && stored.threadMode === "ephemeral" ? { threadId: null } : {}),
            pid: null,
            pidStartTime: null,
            launcherPid: null,
            launcherPidStartTime: null,
            completedAt: reconciledCompletedAt,
            ...(reconciledErrorMessage ? { errorMessage: reconciledErrorMessage } : {})
          });
        } catch {
          // Ignore write failures during reconciliation.
        }
      }
    }
  });

  return reconciledIds;
}

export const REASONING_EFFORT_LEVELS = Object.freeze([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent"
]);
export const VALID_REASONING_EFFORTS = new Set(REASONING_EFFORT_LEVELS);
export const DEFAULT_THREAD_MODE = "mark-read";
export const THREAD_MODES = Object.freeze(["mark-read", "unread", "archive", "ephemeral"]);
export const VALID_THREAD_MODES = new Set(THREAD_MODES);
export const MODEL_ALIASES = new Map([["spark", "gpt-5.3-codex-spark"]]);
export const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous agent turn.";

/** Resolves a requested model name, expanding supported aliases. */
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

/** Validates and normalizes the requested Codex reasoning effort level. */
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
      `Unsupported reasoning effort "${effort}". Use one of: ${REASONING_EFFORT_LEVELS.join(", ")}.`
    );
  }
  return normalized;
}

/** Validates and normalizes the requested Codex task thread mode. */
export function normalizeThreadMode(mode, { rejectBlank = false } = {}) {
  if (mode == null) {
    return null;
  }
  const normalized = String(mode).trim().toLowerCase();
  if (!normalized) {
    if (rejectBlank) {
      throw new Error(
        `Invalid thread mode "${mode}". Choose mark-read, unread, archive, or ephemeral.`
      );
    }
    return null;
  }
  if (!VALID_THREAD_MODES.has(normalized)) {
    throw new Error(
      `Invalid thread mode "${mode}". Choose mark-read, unread, archive, or ephemeral.`
    );
  }
  return normalized;
}

/** Reads the global default thread mode, falling back to mark-read when unset or invalid. */
export function getDefaultThreadMode(env = process.env) {
  const stored = getGlobalConfig(env)?.threadMode;
  return typeof stored === "string" && VALID_THREAD_MODES.has(stored) ? stored : DEFAULT_THREAD_MODE;
}

/** Resolves a command working directory path relative to the current process. */
export function resolveCommandCwd(cwd) {
  return cwd ? path.resolve(process.cwd(), cwd) : process.cwd();
}

/** Verifies that a resolved workspace directory exists and is a directory. */
export function assertExistingWorkspaceCwd(cwd) {
  if (!cwd || typeof cwd !== "string") {
    throw new Error("Workspace directory path must be a non-empty string.");
  }
  let stats;
  try {
    stats = fs.statSync(cwd);
  } catch (error) {
    const code = error && "code" in error ? error.code : null;
    if (code && code !== "ENOENT" && code !== "ENOTDIR") {
      throw error;
    }
    throw new Error(`Workspace directory does not exist: ${cwd}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`Workspace directory does not exist: ${cwd}`);
  }
  return cwd;
}

/** Resolves and validates that the working directory exists before returning it. */
function resolveExistingCommandCwd(rawCwd) {
  return assertExistingWorkspaceCwd(resolveCommandCwd(rawCwd));
}

/** Resolves the workspace or repository root directory. */
export function resolveCommandWorkspace(cwd) {
  return resolveWorkspaceRoot(resolveCommandCwd(cwd));
}

function sleep(ms, signal = null) {
  if (signal?.aborted) {
    return Promise.reject(new Error("Operation aborted."));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Operation aborted."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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
        job.resumable !== false &&
        job.threadMode !== "ephemeral" &&
        job.title !== "Codex Stop Gate Review" &&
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

/** Ensures the local Codex CLI is available or throws an actionable setup error. */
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

function createCompanionJob({
  prefix,
  kind,
  title,
  workspaceRoot,
  jobClass,
  summary,
  write = false,
  sessionId = null,
  resumable = true,
  threadMode = null
}) {
  return createJobRecord(
    {
      id: generateJobId(prefix),
      kind,
      kindLabel: getJobKindLabel(kind, jobClass),
      title,
      workspaceRoot,
      jobClass,
      summary,
      write,
      ...(resumable === false ? { resumable: false } : {}),
      ...(threadMode ? { threadMode } : {})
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
  return spawn(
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
}

function awaitDetachedWorkerSpawn(child) {
  return new Promise((resolve, reject) => {
    const onSpawn = () => {
      child.off("error", onError);
      child.unref();
      resolve(child);
    };
    const onError = (error) => {
      child.off("spawn", onSpawn);
      reject(error);
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

async function enqueueBackgroundJob(cwd, job, workerSubcommand, request) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const rawLauncherIdentity = getProcessIdentity(process.pid);
  const launcherPidStartTime = typeof rawLauncherIdentity === "string" && rawLauncherIdentity ? rawLauncherIdentity : null;
  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: null,
    launcherPid: process.pid,
    ...(launcherPidStartTime ? { launcherPidStartTime } : {}),
    executionMode: "worker",
    logFile,
    request
  };
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, stripIndexRequestPayload(queuedRecord));

  const child = spawnDetachedWorker(cwd, workerSubcommand, job.id);
  try {
    await awaitDetachedWorkerSpawn(child);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const completedAt = nowIso();
    appendLogLine(logFile, `Failed to spawn background worker: ${errorMessage}`);
    writeJobFile(job.workspaceRoot, job.id, {
      ...queuedRecord,
      status: "failed",
      phase: "failed",
      pid: null,
      pidStartTime: null,
      launcherPid: null,
      launcherPidStartTime: null,
      errorMessage,
      completedAt
    });
    upsertJob(job.workspaceRoot, {
      id: job.id,
      status: "failed",
      phase: "failed",
      pid: null,
      pidStartTime: null,
      launcherPid: null,
      launcherPidStartTime: null,
      errorMessage,
      completedAt
    });
    throw error;
  }

  if (child.pid != null) {
    const rawChildIdentity = getProcessIdentity(child.pid);
    const pidStartTime = typeof rawChildIdentity === "string" && rawChildIdentity ? rawChildIdentity : null;
    let cancelledBeforeStart = false;
    updateState(job.workspaceRoot, (state) => {
      const targetJob = state.jobs.find((entry) => entry.id === job.id);
      const jobFile = resolveJobFile(job.workspaceRoot, job.id);
      const storedJob = fs.existsSync(jobFile) ? readJobFile(jobFile) : null;
      if (
        targetJob?.status === "cancelled" ||
        storedJob?.status === "cancelled" ||
        targetJob?.cancelRequestedAt ||
        storedJob?.cancelRequestedAt
      ) {
        cancelledBeforeStart = true;
        return;
      }
      if (targetJob && targetJob.status === "queued" && targetJob.pid == null) {
        targetJob.pid = child.pid;
        targetJob.pidStartTime = pidStartTime;
        targetJob.launcherPid = null;
        targetJob.launcherPidStartTime = null;
      }
      if (storedJob && storedJob.status === "queued" && storedJob.pid == null) {
        writeJobFile(job.workspaceRoot, job.id, {
          ...storedJob,
          pid: child.pid,
          pidStartTime,
          launcherPid: null,
          launcherPidStartTime: null
        });
      }
    });
    if (cancelledBeforeStart) {
      try {
        terminateProcessTree(child.pid);
      } catch {
        // Best-effort cleanup if cancelled worker already exited.
      }
    }
  }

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
  reconcileStaleJobs(workspaceRoot);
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

  const target =
    request.target ??
    resolveReviewTarget(request.cwd, {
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
      signal: request.signal ?? null,
      onProgress: request.onProgress
    });
    const failureMessage = result.error?.message || result.stderr || "";
    const payload = {
      review: reviewName,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      ...(failureMessage ? { failureMessage, errorMessage: failureMessage } : {}),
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
        stderr: result.stderr,
        failureMessage
      },
      { reviewLabel: reviewName, targetLabel: target.label, reasoningSummary: result.reasoningSummary }
    );

    return {
      exitStatus: result.status,
      turnStatus: result.turnStatus ?? null,
      threadId: result.threadId,
      turnId: result.turnId,
      payload,
      rendered,
      summary: firstMeaningfulLine(
        result.status !== 0 ? failureMessage || result.reviewText : result.reviewText,
        result.status !== 0 ? `${reviewName} failed.` : `${reviewName} completed.`
      ),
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
    persistThread: false,
    outputSchema: readOutputSchema(REVIEW_SCHEMA_PATH),
    signal: request.signal ?? null,
    onProgress: request.onProgress
  });
  const failureMessage = result.error?.message || result.stderr || "";
  const parsed = parseStructuredOutput(result.finalMessage, {
    status: result.status,
    failureMessage
  });
  const shapeError = parsed.parsed ? validateReviewResultShape(parsed.parsed) : null;
  const effectiveExitStatus = result.status !== 0 || !parsed.parsed || Boolean(shapeError) ? 1 : 0;
  const effectiveFailureMessage =
    effectiveExitStatus !== 0 ? failureMessage || parsed.parseError || shapeError || "" : "";
  const payload = {
    review: reviewName,
    target,
    threadId: result.threadId,
    ...(effectiveFailureMessage ? { failureMessage: effectiveFailureMessage, errorMessage: effectiveFailureMessage } : {}),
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
    exitStatus: effectiveExitStatus,
    turnStatus: result.turnStatus ?? null,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      reasoningSummary: result.reasoningSummary
    }),
    summary:
      parsed.parsed && !shapeError
        ? parsed.parsed.summary
        : effectiveFailureMessage || firstMeaningfulLine(result.finalMessage, `${reviewName} failed.`),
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

  const explicitRequestMode = normalizeThreadMode(request.threadMode);
  const effectiveThreadMode =
    explicitRequestMode ??
    (request.resumable === false
      ? null
      : resumeThreadId
        ? (getDefaultThreadMode() === "ephemeral" ? DEFAULT_THREAD_MODE : getDefaultThreadMode())
        : getDefaultThreadMode());
  const isResumable = request.resumable !== false && effectiveThreadMode !== "ephemeral";
  const isEphemeral = effectiveThreadMode === "ephemeral";
  const buildExecutionFromTurnResult = (turnResult) => {
    const rawOutput = typeof turnResult.finalMessage === "string" ? turnResult.finalMessage : "";
    const rawFailureMessage = turnResult.error?.message ?? turnResult.stderr ?? "";
    const failureMessage = isEphemeral
      ? sanitizeTextForThreadId(rawFailureMessage, turnResult.threadId)
      : rawFailureMessage;
    const rendered = renderTaskResult(
      {
        status: turnResult.status,
        rawOutput,
        failureMessage,
        reasoningSummary: turnResult.reasoningSummary
      },
      {
        status: turnResult.status,
        title: taskMetadata.title,
        jobId: request.jobId ?? null,
        write: Boolean(request.write)
      }
    );
    const threadArchived =
      turnResult.threadArchived === true ||
      turnResult.threadArchived === false ||
      turnResult.threadArchived === "unknown"
        ? turnResult.threadArchived
        : undefined;
    const threadArchiveObservedAt = turnResult.threadArchiveObservedAt ?? null;
    const publicThreadId = isEphemeral ? null : turnResult.threadId;
    const payload = {
      status: turnResult.status,
      threadId: publicThreadId,
      ...(effectiveThreadMode ? { threadMode: effectiveThreadMode } : {}),
      ...(threadArchived === true || threadArchived === "unknown" ? { threadArchived } : {}),
      rawOutput,
      ...(failureMessage ? { failureMessage, errorMessage: failureMessage } : {}),
      touchedFiles: turnResult.touchedFiles,
      reasoningSummary: turnResult.reasoningSummary
    };

    return {
      exitStatus: turnResult.status,
      turnStatus: turnResult.turnStatus ?? null,
      threadId: publicThreadId,
      turnId: turnResult.turnId,
      threadMode: effectiveThreadMode,
      ...(threadArchived !== undefined ? { threadArchived } : {}),
      ...(threadArchiveObservedAt ? { threadArchiveObservedAt } : {}),
      resumable: isResumable,
      payload,
      rendered,
      summary: firstMeaningfulLine(
        turnResult.status !== 0 ? failureMessage || rawOutput : rawOutput || failureMessage,
        `${taskMetadata.title} finished.`
      ),
      jobTitle: taskMetadata.title,
      jobClass: "task",
      write: Boolean(request.write)
    };
  };

  const result = await runAppServerTurn(workspaceRoot, {
    resumeThreadId,
    prompt: request.prompt,
    defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "",
    model: request.model,
    effort: request.effort,
    sandbox: request.write ? "workspace-write" : "read-only",
    signal: request.signal ?? null,
    onProgress: request.onProgress,
    onTurnCompleted: request.onTurnCompleted
      ? (turnResult) =>
          request.onTurnCompleted({
            ...turnResult,
            snapshot: buildExecutionFromTurnResult(turnResult)
          })
      : null,
    persistThread: isResumable,
    threadMode: isResumable ? effectiveThreadMode : "ephemeral",
    threadName:
      resumeThreadId || !isResumable
        ? null
        : buildPersistentTaskThreadName(request.prompt || DEFAULT_CONTINUE_PROMPT)
  });

  return buildExecutionFromTurnResult(result);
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
    defaultThreadMode: getDefaultThreadMode(),
    actionsTaken,
    nextSteps
  };
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const parsedTimeout =
    options.timeoutMs === undefined || options.timeoutMs === null || options.timeoutMs === ""
      ? DEFAULT_STATUS_WAIT_TIMEOUT_MS
      : Number(options.timeoutMs);
  const timeoutMs = Number.isFinite(parsedTimeout) ? Math.max(0, parsedTimeout) : DEFAULT_STATUS_WAIT_TIMEOUT_MS;
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  if (options.signal?.aborted) {
    throw new Error("Operation aborted.");
  }
  reconcileStaleJobs(workspaceRoot);
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())), options.signal ?? null);
    reconcileStaleJobs(workspaceRoot);
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

/** Checks local Codex CLI/auth readiness and updates setup configuration. */
export async function runSetup({
  cwd: rawCwd = null,
  enableReviewGate = false,
  disableReviewGate = false,
  threadMode = null
} = {}) {
  if (enableReviewGate && disableReviewGate) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const normalizedThreadMode = normalizeThreadMode(threadMode, {
    rejectBlank: threadMode !== null && threadMode !== undefined
  });
  const cwd = resolveExistingCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const actionsTaken = [];

  if (normalizedThreadMode) {
    setGlobalConfig("threadMode", normalizedThreadMode);
    actionsTaken.push(`Set the default thread mode to ${normalizedThreadMode} for all workspaces.`);
  }

  try {
    if (enableReviewGate) {
      setConfig(workspaceRoot, "stopReviewGate", true);
      actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
    } else if (disableReviewGate) {
      setConfig(workspaceRoot, "stopReviewGate", false);
      actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
    }
  } catch (error) {
    if (actionsTaken.length > 0) {
      throw new Error(
        `Failed to update workspace review gate after applying prior changes (${actionsTaken.join(" ")}): ${error?.message ?? error}`
      );
    }
    throw error;
  }

  const payload = await buildSetupReport(cwd, actionsTaken);
  return {
    payload,
    rendered: renderSetupReport(payload)
  };
}

/** Runs a standard or adversarial Codex review synchronously or in the background. */
export async function runReview({
  cwd: rawCwd = null,
  base = null,
  scope = null,
  model = null,
  focusText = "",
  reviewName = "Review",
  background = false,
  wait = false,
  inProcess = false,
  signal = null,
  sessionId = null,
  onProgress = null,
  logProgressToStderr = false
} = {}) {
  if (background && wait) {
    throw new Error("Choose either --wait or --background.");
  }

  const cwd = resolveExistingCommandCwd(rawCwd);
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
    return await enqueueBackgroundJob(cwd, job, "review-worker", {
      cwd,
      base: base ?? null,
      scope: scope ?? null,
      target,
      model: normalizedModel,
      focusText: normalizedFocus,
      reviewName,
      jobId: job.id
    });
  }

  const { logFile, progress } = createTrackedProgress(job, { stderr: logProgressToStderr });
  const { controller, cleanup } = createLinkedAbortController(signal);
  if (inProcess) {
    activeInProcessJobs.add(job.id);
    activeInProcessAborts.set(job.id, () => controller.abort());
  }
  let execution;
  try {
    execution = await runTrackedJob(
      job,
      () =>
        executeReviewRun({
          cwd,
          base,
          scope,
          model: normalizedModel,
          focusText: normalizedFocus,
          reviewName,
          signal: controller.signal,
          onProgress: composeProgress(progress, onProgress)
        }),
      { logFile, executionOwner: inProcess ? "in-process" : "worker", signal: controller.signal }
    );
  } finally {
    if (inProcess) {
      activeInProcessJobs.delete(job.id);
      activeInProcessAborts.delete(job.id);
    }
    cleanup();
  }

  return {
    jobId: job.id,
    status: execution.cancelled ? "cancelled" : execution.exitStatus === 0 ? "completed" : "failed",
    exitStatus: execution.exitStatus,
    threadId: execution.threadId,
    turnId: execution.turnId,
    payload: execution.payload,
    rendered: execution.rendered
  };
}

/** Executes a read-only or write-capable Codex task synchronously or in the background. */
export async function runTask({
  cwd: rawCwd = null,
  prompt = "",
  write = false,
  model = null,
  effort = null,
  threadMode = null,
  threadId = null,
  resumeLast = false,
  fresh = false,
  background = false,
  wait = false,
  resumable = true,
  inProcess = false,
  signal = null,
  sessionId = null,
  errorSurface = "cli",
  onProgress = null,
  logProgressToStderr = false
} = {}) {
  if (background && wait) {
    throw new Error("Choose either --wait or --background.");
  }

  if (threadId !== null && threadId !== undefined && String(threadId).trim() === "") {
    throw new Error("threadId must be a non-empty string.");
  }
  const normalizedThreadId = threadId ? String(threadId).trim() : null;
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  if (normalizedThreadId && (resumeLast || fresh)) {
    throw new Error("Cannot combine threadId with resumeLast or fresh.");
  }

  const explicitThreadMode = normalizeThreadMode(threadMode, {
    rejectBlank: threadMode !== null && threadMode !== undefined
  });
  const isResumeRequest = Boolean(resumeLast || normalizedThreadId);
  if (explicitThreadMode === "ephemeral" && isResumeRequest) {
    throw new Error(
      errorSurface === "mcp"
        ? 'Cannot use threadMode "ephemeral" with resumeLast or threadId. Choose mark-read, unread, or archive to resume a thread.'
        : "Cannot combine --thread-mode ephemeral with --resume or --thread-id. Choose mark-read, unread, or archive to resume a thread."
    );
  }

  const cwd = resolveExistingCommandCwd(rawCwd);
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
    resumeLast: isResumeRequest
  });
  const isStopGate = String(trimmedPrompt).includes(STOP_REVIEW_TASK_MARKER);
  const isExplicitNonResumable = resumable === false || isStopGate;
  let effectiveThreadMode = null;
  if (isExplicitNonResumable) {
    effectiveThreadMode = explicitThreadMode === "ephemeral" ? "ephemeral" : null;
  } else if (explicitThreadMode) {
    effectiveThreadMode = explicitThreadMode;
  } else if (isResumeRequest) {
    const globalMode = getDefaultThreadMode();
    effectiveThreadMode = globalMode === "ephemeral" ? DEFAULT_THREAD_MODE : globalMode;
  } else {
    effectiveThreadMode = getDefaultThreadMode();
  }
  const isResumable = !isExplicitNonResumable && effectiveThreadMode !== "ephemeral";
  const job = createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write: isWrite,
    sessionId: effectiveSessionId,
    resumable: isResumable,
    threadMode: effectiveThreadMode
  });

  if (background) {
    ensureCodexAvailable(cwd);
    return await enqueueBackgroundJob(cwd, job, "task-worker", {
      cwd,
      model: normalizedModel,
      effort: normalizedEffort,
      threadMode: effectiveThreadMode,
      prompt: trimmedPrompt,
      write: isWrite,
      threadId: normalizedThreadId,
      resumeLast: Boolean(resumeLast),
      resumable: isResumable,
      sessionId: effectiveSessionId,
      jobId: job.id
    });
  }

  const { logFile, progress } = createTrackedProgress(job, { stderr: logProgressToStderr });
  const { controller, cleanup } = createLinkedAbortController(signal);
  if (inProcess) {
    activeInProcessJobs.add(job.id);
    activeInProcessAborts.set(job.id, () => controller.abort());
  }
  let execution;
  try {
    execution = await runTrackedJob(
      job,
      (controls) =>
        executeTaskRun({
          cwd,
          model: normalizedModel,
          effort: normalizedEffort,
          threadMode: effectiveThreadMode,
          prompt: trimmedPrompt,
          write: isWrite,
          threadId: normalizedThreadId,
          resumeLast: Boolean(resumeLast),
          resumable: isResumable,
          sessionId: effectiveSessionId,
          jobId: job.id,
          signal: controller.signal,
          onProgress: composeProgress(progress, onProgress),
          onTurnCompleted: controls?.markTurnCompleted ?? null
        }),
      {
        logFile,
        executionOwner: inProcess ? "in-process" : "worker",
        signal: controller.signal,
        onTurnCompleted: () => {
          if (inProcess) {
            activeInProcessAborts.delete(job.id);
          }
        }
      }
    );
  } finally {
    if (inProcess) {
      activeInProcessJobs.delete(job.id);
      activeInProcessAborts.delete(job.id);
    }
    cleanup();
  }

  return {
    jobId: job.id,
    status: execution.cancelled ? "cancelled" : execution.exitStatus === 0 ? "completed" : "failed",
    exitStatus: execution.exitStatus,
    threadId: execution.threadId,
    turnId: execution.turnId,
    threadMode: execution.threadMode ?? effectiveThreadMode ?? null,
    threadArchived: execution.threadArchived === "unknown" ? "unknown" : Boolean(execution.threadArchived),
    resumable: isResumable,
    touchedFiles: execution.payload.touchedFiles ?? [],
    payload: execution.payload,
    rendered: execution.rendered
  };
}

/** Looks up the latest resumable Codex task thread for the current session or repository. */
export function getResumeCandidate({ cwd: rawCwd = null, sessionId = null } = {}) {
  const cwd = resolveExistingCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  reconcileStaleJobs(workspaceRoot);
  const effectiveSessionId = resolveSessionId(sessionId);
  const jobs = filterJobsForSession(sortJobsNewestFirst(listJobs(workspaceRoot)), effectiveSessionId);
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId: effectiveSessionId,
    defaultThreadMode: getDefaultThreadMode(),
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

/** Replaces an ephemeral thread ID in diagnostic text with a redacted placeholder. */
function sanitizeTextForThreadId(text, threadId) {
  if (typeof text !== "string" || !text || !threadId) {
    return text;
  }
  return text.split(threadId).join("[ephemeral]");
}

/** Builds a workspace-wide map from threadId to the latest observed archive state. */
function buildLatestThreadArchivedMap(workspaceRoot) {
  const archiveByThreadId = new Map();
  const observedJobs = [...listJobs(workspaceRoot)].sort((left, right) =>
    String(right.threadArchiveObservedAt ?? right.completedAt ?? right.updatedAt ?? "").localeCompare(
      String(left.threadArchiveObservedAt ?? left.completedAt ?? left.updatedAt ?? "")
    )
  );
  for (const entry of observedJobs) {
    if (!entry?.threadId || archiveByThreadId.has(entry.threadId)) {
      continue;
    }
    if (entry.threadArchived === true || entry.threadArchived === false || entry.threadArchived === "unknown") {
      archiveByThreadId.set(entry.threadId, entry.threadArchived);
    }
  }
  return archiveByThreadId;
}

/** Applies the workspace-wide latest archive state for a job's thread ID when known. */
function applyLatestThreadArchived(job, archiveByThreadId) {
  if (!job || typeof job !== "object") {
    return job;
  }
  const threadId = job.threadId ?? job.result?.threadId ?? null;
  if (!threadId || !archiveByThreadId.has(threadId)) {
    return job;
  }
  const latestThreadArchived = archiveByThreadId.get(threadId);
  if (job.threadArchived === latestThreadArchived && (!job.result || job.result.threadArchived === latestThreadArchived)) {
    return job;
  }
  return {
    ...job,
    threadArchived: latestThreadArchived,
    ...(job.result && typeof job.result === "object"
      ? { result: { ...job.result, threadArchived: latestThreadArchived } }
      : {})
  };
}

/** Redacts ephemeral thread IDs from public status and result job records. */
function redactPublicJob(job) {
  if (!job || typeof job !== "object") {
    return job;
  }
  const isEphemeral = job.threadMode === "ephemeral" || job.result?.threadMode === "ephemeral";
  if (!isEphemeral) {
    return job;
  }
  const rawThreadId = job.threadId || job.result?.threadId || null;
  const sanitizedProgressPreview =
    rawThreadId && Array.isArray(job.progressPreview)
      ? job.progressPreview.map((line) => sanitizeTextForThreadId(String(line), rawThreadId))
      : job.progressPreview;
  const sanitizedSummary = rawThreadId ? sanitizeTextForThreadId(job.summary, rawThreadId) : job.summary;
  const sanitizedErrorMessage = rawThreadId ? sanitizeTextForThreadId(job.errorMessage, rawThreadId) : job.errorMessage;
  return {
    ...job,
    threadId: null,
    ...(sanitizedSummary !== undefined ? { summary: sanitizedSummary } : {}),
    ...(sanitizedErrorMessage !== undefined ? { errorMessage: sanitizedErrorMessage } : {}),
    ...(sanitizedProgressPreview !== undefined ? { progressPreview: sanitizedProgressPreview } : {}),
    ...(job.result && typeof job.result === "object"
      ? {
          result: {
            ...job.result,
            threadId: null,
            ...(rawThreadId && typeof job.result.failureMessage === "string"
              ? { failureMessage: sanitizeTextForThreadId(job.result.failureMessage, rawThreadId) }
              : {}),
            ...(rawThreadId && typeof job.result.errorMessage === "string"
              ? { errorMessage: sanitizeTextForThreadId(job.result.errorMessage, rawThreadId) }
              : {})
          }
        }
      : {})
  };
}

/** Returns a job summary or polls a single Codex job until completion or timeout. */
export async function getStatus({
  cwd: rawCwd = null,
  jobId = "",
  all = false,
  wait = false,
  timeoutMs = null,
  pollIntervalMs = null,
  signal = null,
  sessionId = null
} = {}) {
  const cwd = resolveExistingCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  reconcileStaleJobs(workspaceRoot);
  const reference = String(jobId ?? "").trim();
  if (reference) {
    const rawPayload = wait
      ? await waitForSingleJobSnapshot(cwd, reference, { timeoutMs, pollIntervalMs, signal })
      : buildSingleJobSnapshot(cwd, reference);
    const archiveByThreadId = buildLatestThreadArchivedMap(workspaceRoot);
    const syncedJob = applyLatestThreadArchived(redactPublicJob(rawPayload.job), archiveByThreadId);
    const payload = {
      ...rawPayload,
      job: syncedJob
    };
    return {
      payload,
      rendered: renderJobStatusReport(payload.job)
    };
  }

  if (wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  const rawPayload = buildStatusSnapshot(cwd, {
    all: Boolean(all),
    sessionId: resolveSessionId(sessionId)
  });
  const archiveByThreadId = buildLatestThreadArchivedMap(workspaceRoot);
  const syncPublicJob = (entry) => applyLatestThreadArchived(redactPublicJob(entry), archiveByThreadId);
  const payload = {
    ...rawPayload,
    running: rawPayload.running.map(syncPublicJob),
    recent: rawPayload.recent.map(syncPublicJob),
    latestFinished: syncPublicJob(rawPayload.latestFinished)
  };
  return {
    payload,
    rendered: renderStatusReport(payload)
  };
}

/** Returns the stored output for a finished Codex job. */
export function getResult({ cwd: rawCwd = null, jobId = "", sessionId = null } = {}) {
  const cwd = resolveExistingCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  reconcileStaleJobs(workspaceRoot);
  const reference = String(jobId ?? "").trim();
  const { job } = resolveResultJob(cwd, reference, {
    sessionId: resolveSessionId(sessionId)
  });
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const archiveByThreadId = buildLatestThreadArchivedMap(workspaceRoot);
  const syncedJob = applyLatestThreadArchived(redactPublicJob(job), archiveByThreadId);
  const syncedStoredJob = applyLatestThreadArchived(redactPublicJob(storedJob), archiveByThreadId);
  const payload = {
    job: syncedJob,
    storedJob: syncedStoredJob
  };
  return {
    payload,
    rendered: renderStoredJobResult(syncedJob, syncedStoredJob)
  };
}

/** Reads a persisted per-job JSON file safely during concurrent cancellation checks. */
function readStoredJobSafely(workspaceRoot, jobId) {
  try {
    const jobFile = resolveJobFile(workspaceRoot, jobId);
    return fs.existsSync(jobFile) ? readJobFile(jobFile) : null;
  } catch {
    return null;
  }
}

/** Returns whichever index or stored job record already holds a terminal state. */
function findTerminalJobCandidate(indexEntry, storedEntry) {
  if (storedEntry?.status === "completed" || storedEntry?.status === "failed" || storedEntry?.status === "cancelled") {
    return storedEntry;
  }
  if (indexEntry?.status === "completed" || indexEntry?.status === "failed" || indexEntry?.status === "cancelled") {
    return indexEntry;
  }
  return null;
}

/** Cancels an active background Codex job atomically without clobbering finished jobs. */
export async function cancelJob({ cwd: rawCwd = null, jobId = "", sessionId = null } = {}) {
  const cwd = resolveExistingCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  reconcileStaleJobs(workspaceRoot);
  const reference = String(jobId ?? "").trim();
  const { job } = resolveCancelableJob(cwd, reference, {
    env: process.env,
    sessionId: resolveSessionId(sessionId)
  });
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  if (existing.turnCompletedAt || job.turnCompletedAt) {
    throw new Error(`Job ${job.id} already finished its turn and is finalizing.`);
  }
  const threadId = existing.threadId ?? job.threadId ?? null;
  const turnId = existing.turnId ?? job.turnId ?? null;
  const initialMode = existing.executionMode ?? job.executionMode ?? "worker";
  const abortInProcess = activeInProcessAborts.get(job.id);
  const crossProcessInProcess = initialMode === "in-process" && !abortInProcess;

  if (crossProcessInProcess) {
    const hasActiveBrokerTurn =
      Boolean(threadId && turnId) &&
      Boolean(process.env[BROKER_ENDPOINT_ENV] || loadBrokerSession(cwd)?.endpoint);
    if (!hasActiveBrokerTurn) {
      throw new Error(
        `Cannot cancel in-process job ${job.id} from another process because it has no active broker turn. Cancel it from the Antigravity session that started it.`
      );
    }
  }

  const cancelRequestedAt = nowIso();
  let preTerminalJob = null;
  let finalizingJob = null;
  updateState(workspaceRoot, (state) => {
    const index = state.jobs.findIndex((entry) => entry.id === job.id);
    const indexEntry = index === -1 ? null : state.jobs[index];
    const storedEntry = readStoredJobSafely(workspaceRoot, job.id);
    const finishedCandidate = findTerminalJobCandidate(indexEntry, storedEntry);
    if (finishedCandidate) {
      preTerminalJob = finishedCandidate;
      return;
    }
    if (indexEntry?.turnCompletedAt || storedEntry?.turnCompletedAt) {
      finalizingJob = indexEntry ?? storedEntry;
      return;
    }

    if (indexEntry) {
      state.jobs[index] = { ...indexEntry, cancelRequestedAt, updatedAt: cancelRequestedAt };
    }
    if (storedEntry) {
      writeJobFile(workspaceRoot, job.id, { ...storedEntry, cancelRequestedAt });
    }
  });

  if (finalizingJob) {
    throw new Error(`Job ${job.id} already finished its turn and is finalizing.`);
  }

  if (preTerminalJob) {
    if (preTerminalJob.status === "cancelled") {
      return {
        payload: {
          jobId: job.id,
          status: "cancelled",
          title: preTerminalJob.title ?? job.title,
          turnInterruptAttempted: false,
          turnInterrupted: false
        },
        rendered: renderCancelReport(preTerminalJob)
      };
    }
    throw new Error(`Job ${job.id} already ${preTerminalJob.status} before cancellation completed.`);
  }

  let interrupt = { attempted: false, interrupted: false, transport: null, detail: null };
  if (abortInProcess) {
    abortInProcess();
    interrupt = {
      attempted: Boolean(threadId && turnId),
      interrupted: true,
      transport: "in-process",
      detail: "Aborted in-process turn."
    };
  } else {
    interrupt = await interruptAppServerTurn(cwd, { threadId, turnId });
    if (interrupt.attempted) {
      try {
        const isEphemeralJob = (job.threadMode ?? existing.threadMode) === "ephemeral";
        const safeInterruptDetail = isEphemeralJob
          ? sanitizeTextForThreadId(interrupt.detail, threadId)
          : interrupt.detail;
        appendLogLine(
          job.logFile,
          interrupt.interrupted
            ? isEphemeralJob
              ? "Requested Codex turn interrupt for ephemeral run."
              : `Requested Codex turn interrupt for ${turnId} on ${threadId}.`
            : `Codex turn interrupt failed${safeInterruptDetail ? `: ${safeInterruptDetail}` : "."}`
        );
      } catch {
        // Ignore log write failures during cancellation.
      }
    }
  }

  if (crossProcessInProcess && !interrupt.interrupted) {
    let terminalAfterRollback = null;
    updateState(workspaceRoot, (state) => {
      const index = state.jobs.findIndex((entry) => entry.id === job.id);
      const indexEntry = index === -1 ? null : state.jobs[index];
      const storedEntry = readStoredJobSafely(workspaceRoot, job.id);
      const finishedCandidate = findTerminalJobCandidate(indexEntry, storedEntry);
      if (finishedCandidate) {
        terminalAfterRollback = finishedCandidate;
        return;
      }

      if (indexEntry && indexEntry.cancelRequestedAt === cancelRequestedAt) {
        const { cancelRequestedAt: _cleared, ...restIndex } = indexEntry;
        state.jobs[index] = { ...restIndex, updatedAt: nowIso() };
      }
      if (storedEntry && storedEntry.cancelRequestedAt === cancelRequestedAt) {
        const { cancelRequestedAt: _cleared, ...restStored } = storedEntry;
        writeJobFile(workspaceRoot, job.id, restStored);
      }
    });

    if (terminalAfterRollback) {
      if (terminalAfterRollback.status === "cancelled") {
        return {
          payload: {
            jobId: job.id,
            status: "cancelled",
            title: terminalAfterRollback.title ?? job.title,
            turnInterruptAttempted: interrupt.attempted,
            turnInterrupted: interrupt.interrupted
          },
          rendered: renderCancelReport(terminalAfterRollback)
        };
      }
      throw new Error(`Job ${job.id} already ${terminalAfterRollback.status} before cancellation completed.`);
    }

    throw new Error(
      `Cannot cancel in-process job ${job.id} from another process because it has no active broker turn. Cancel it from the Antigravity session that started it.`
    );
  }

  const latestSnapshot = readStoredJobSafely(workspaceRoot, job.id);
  const snapshotStatus = latestSnapshot?.status ?? job.status;
  const finalizingBeforeKill = Boolean(latestSnapshot?.turnCompletedAt);
  const finishedBeforeKill =
    finalizingBeforeKill ||
    snapshotStatus === "completed" ||
    snapshotStatus === "failed" ||
    snapshotStatus === "cancelled";

  const executionMode = latestSnapshot?.executionMode ?? existing.executionMode ?? job.executionMode ?? "worker";
  const targetPid = latestSnapshot?.pid ?? job.pid ?? existing.pid ?? null;
  const targetPidStartTime = latestSnapshot?.pidStartTime ?? existing.pidStartTime ?? job.pidStartTime ?? null;
  let terminatedPid = null;
  if (
    !finishedBeforeKill &&
    executionMode !== "in-process" &&
    targetPid !== process.pid &&
    Number.isInteger(targetPid) &&
    targetPid > 1 &&
    isTrackedProcessStillSame(targetPid, targetPidStartTime)
  ) {
    try {
      terminateProcessTree(targetPid);
      terminatedPid = targetPid;
    } catch {
      // Ignore process termination failures during cancellation.
    }
  }
  if (!finishedBeforeKill) {
    try {
      appendLogLine(job.logFile, "Cancelled by user.");
    } catch {
      // Ignore log write failures during cancellation.
    }
  }

  const completedAt = nowIso();
  let terminalJob = null;
  let finalizingAfterInterrupt = null;
  let lateWorkerPid = null;
  let lateWorkerPidStartTime = null;
  updateState(workspaceRoot, (state) => {
    const index = state.jobs.findIndex((entry) => entry.id === job.id);
    const indexEntry = index === -1 ? null : state.jobs[index];
    const storedEntry = readStoredJobSafely(workspaceRoot, job.id);

    const terminalCandidate = findTerminalJobCandidate(indexEntry, storedEntry);
    if (terminalCandidate) {
      terminalJob = terminalCandidate;
      return;
    }

    if (indexEntry?.turnCompletedAt || storedEntry?.turnCompletedAt) {
      finalizingAfterInterrupt = indexEntry ?? storedEntry;
      if (indexEntry && indexEntry.cancelRequestedAt === cancelRequestedAt) {
        const { cancelRequestedAt: _cleared, ...restIndex } = indexEntry;
        state.jobs[index] = { ...restIndex, updatedAt: nowIso() };
      }
      if (storedEntry && storedEntry.cancelRequestedAt === cancelRequestedAt) {
        const { cancelRequestedAt: _cleared, ...restStored } = storedEntry;
        writeJobFile(workspaceRoot, job.id, restStored);
      }
      return;
    }

    const candidateMode = storedEntry?.executionMode ?? indexEntry?.executionMode ?? executionMode;
    const candidatePid = storedEntry?.pid ?? indexEntry?.pid ?? null;
    const candidatePidStartTime = storedEntry?.pidStartTime ?? indexEntry?.pidStartTime ?? null;
    if (
      candidateMode !== "in-process" &&
      Number.isInteger(candidatePid) &&
      candidatePid > 1 &&
      candidatePid !== terminatedPid &&
      candidatePid !== process.pid
    ) {
      lateWorkerPid = candidatePid;
      lateWorkerPidStartTime = candidatePidStartTime;
    }

    const baseJob = indexEntry ?? job;
    const baseStored = storedEntry ?? existing;
    const nextJob = {
      ...baseJob,
      status: "cancelled",
      phase: "cancelled",
      pid: null,
      pidStartTime: null,
      launcherPid: null,
      launcherPidStartTime: null,
      completedAt,
      errorMessage: "Cancelled by user."
    };
    writeJobFile(workspaceRoot, job.id, {
      ...baseStored,
      ...nextJob,
      cancelledAt: completedAt
    });
    if (index === -1) {
      state.jobs.unshift({
        createdAt: completedAt,
        updatedAt: completedAt,
        ...nextJob
      });
    } else {
      state.jobs[index] = {
        ...indexEntry,
        ...nextJob,
        updatedAt: completedAt
      };
    }
    terminalJob = nextJob;
  });

  if (finalizingAfterInterrupt) {
    throw new Error(`Job ${job.id} already finished its turn and is finalizing.`);
  }

  if (
    Number.isInteger(lateWorkerPid) &&
    lateWorkerPid > 1 &&
    isTrackedProcessStillSame(lateWorkerPid, lateWorkerPidStartTime)
  ) {
    try {
      terminateProcessTree(lateWorkerPid);
    } catch {
      // Ignore process termination failures during late cancellation cleanup.
    }
  }

  if (terminalJob && terminalJob.status !== "cancelled") {
    throw new Error(`Job ${job.id} already ${terminalJob.status} before cancellation completed.`);
  }

  const resolvedJob = terminalJob ?? {
    ...job,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    completedAt,
    errorMessage: "Cancelled by user."
  };

  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: resolvedJob.title ?? job.title,
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted
  };

  return {
    payload,
    rendered: renderCancelReport(resolvedJob)
  };
}

/** Runs a persisted background job with optional AbortSignal cancellation forwarding. */
async function runStoredWorker(rawCwd, jobId, executor, options = {}) {
  if (!jobId) {
    throw new Error("Missing required --job-id for background worker.");
  }

  const cwd = resolveExistingCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const storedJob = readStoredJob(workspaceRoot, jobId);
  if (!storedJob) {
    throw new Error(`No stored job found for ${jobId}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${jobId} is missing its request payload.`);
  }

  const signal = options.signal ?? null;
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
    (controls) =>
      executor({
        ...request,
        signal,
        onProgress: progress,
        onTurnCompleted: controls?.markTurnCompleted ?? null
      }),
    { logFile, signal }
  );
}

/** Executes a queued background Codex task inside a detached worker process. */
export async function runTaskWorker({ cwd = null, jobId, signal = null } = {}) {
  await runStoredWorker(cwd, jobId, executeTaskRun, { signal });
}

/** Executes a queued background Codex review inside a detached worker process. */
export async function runReviewWorker({ cwd = null, jobId, signal = null } = {}) {
  await runStoredWorker(cwd, jobId, executeReviewRun, { signal });
}
