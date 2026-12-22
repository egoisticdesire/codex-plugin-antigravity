// Modified from openai/codex-plugin-cc for Google Antigravity.
import fs from "node:fs";
import process from "node:process";

import { getProcessIdentity } from "./process.mjs";
import { readJobFile, resolveJobFile, resolveJobLogFile, updateState, writeJobFile } from "./state.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";

export function nowIso() {
  return new Date().toISOString();
}

function normalizeProgressEvent(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const threadArchived =
      value.threadArchived === true || value.threadArchived === false || value.threadArchived === "unknown"
        ? value.threadArchived
        : undefined;
    const threadArchiveObservedAt =
      typeof value.threadArchiveObservedAt === "string" && value.threadArchiveObservedAt.trim()
        ? value.threadArchiveObservedAt.trim()
        : null;
    return {
      message: String(value.message ?? "").trim(),
      phase: typeof value.phase === "string" && value.phase.trim() ? value.phase.trim() : null,
      threadId: typeof value.threadId === "string" && value.threadId.trim() ? value.threadId.trim() : null,
      turnId: typeof value.turnId === "string" && value.turnId.trim() ? value.turnId.trim() : null,
      threadArchived,
      threadArchiveObservedAt,
      stderrMessage: value.stderrMessage == null ? null : String(value.stderrMessage).trim(),
      logTitle: typeof value.logTitle === "string" && value.logTitle.trim() ? value.logTitle.trim() : null,
      logBody: value.logBody == null ? null : String(value.logBody).trimEnd()
    };
  }

  return {
    message: String(value ?? "").trim(),
    phase: null,
    threadId: null,
    turnId: null,
    threadArchived: undefined,
    threadArchiveObservedAt: null,
    stderrMessage: String(value ?? "").trim(),
    logTitle: null,
    logBody: null
  };
}

export function appendLogLine(logFile, message) {
  const normalized = String(message ?? "").trim();
  if (!logFile || !normalized) {
    return;
  }
  fs.appendFileSync(logFile, `[${nowIso()}] ${normalized}\n`, "utf8");
}

export function appendLogBlock(logFile, title, body) {
  if (!logFile || !body) {
    return;
  }
  fs.appendFileSync(logFile, `\n[${nowIso()}] ${title}\n${String(body).trimEnd()}\n`, "utf8");
}

export function createJobLogFile(workspaceRoot, jobId, title) {
  const logFile = resolveJobLogFile(workspaceRoot, jobId);
  fs.writeFileSync(logFile, "", { encoding: "utf8", mode: 0o600 });
  if (title) {
    appendLogLine(logFile, `Starting ${title}.`);
  }
  return logFile;
}

/** Creates a job metadata record stamped with the resolved session identifier. */
export function createJobRecord(base, options = {}) {
  const env = options.env ?? process.env;
  const sessionId = options.sessionId ?? env[options.sessionIdEnv ?? SESSION_ID_ENV];
  return {
    ...base,
    createdAt: nowIso(),
    ...(sessionId ? { sessionId } : {})
  };
}

export function createJobProgressUpdater(workspaceRoot, jobId) {
  let lastPhase = null;
  let lastThreadId = null;
  let lastTurnId = null;
  let lastThreadArchived = undefined;
  let lastArchiveObservedAt = null;

  return (event) => {
    const normalized = normalizeProgressEvent(event);
    const patch = { id: jobId };
    let changed = false;

    if (normalized.phase && normalized.phase !== lastPhase) {
      lastPhase = normalized.phase;
      patch.phase = normalized.phase;
      changed = true;
    }

    if (normalized.threadId && normalized.threadId !== lastThreadId) {
      lastThreadId = normalized.threadId;
      patch.threadId = normalized.threadId;
      changed = true;
    }

    if (normalized.turnId && normalized.turnId !== lastTurnId) {
      lastTurnId = normalized.turnId;
      patch.turnId = normalized.turnId;
      changed = true;
    }

    if (
      normalized.threadArchived !== undefined &&
      (normalized.threadArchived !== lastThreadArchived || normalized.threadArchiveObservedAt !== lastArchiveObservedAt)
    ) {
      lastThreadArchived = normalized.threadArchived;
      lastArchiveObservedAt = normalized.threadArchiveObservedAt;
      patch.threadArchived = normalized.threadArchived;
      if (normalized.threadArchiveObservedAt) {
        patch.threadArchiveObservedAt = normalized.threadArchiveObservedAt;
      }
      changed = true;
    }

    if (!changed) {
      return;
    }

    updateState(workspaceRoot, (state) => {
      const timestamp = nowIso();
      const index = state.jobs.findIndex((entry) => entry.id === jobId);
      const existing = index === -1 ? null : state.jobs[index];
      const storedJob = readStoredJobOrNull(workspaceRoot, jobId);
      if (existing?.status === "cancelled" || storedJob?.status === "cancelled") {
        return;
      }

      if (storedJob) {
        writeJobFile(workspaceRoot, jobId, {
          ...storedJob,
          ...patch
        });
      }

      if (index === -1) {
        state.jobs.unshift({
          createdAt: timestamp,
          updatedAt: timestamp,
          ...patch
        });
        return;
      }

      state.jobs[index] = {
        ...existing,
        ...patch,
        updatedAt: timestamp
      };
    });
  };
}

export function createProgressReporter({ stderr = false, logFile = null, onEvent = null } = {}) {
  if (!stderr && !logFile && !onEvent) {
    return null;
  }

  return (eventOrMessage) => {
    const event = normalizeProgressEvent(eventOrMessage);
    const stderrMessage = event.stderrMessage ?? event.message;
    if (stderr && stderrMessage) {
      process.stderr.write(`[codex] ${stderrMessage}\n`);
    }
    try {
      appendLogLine(logFile, event.message);
      appendLogBlock(logFile, event.logTitle, event.logBody);
    } catch (error) {
      process.stderr.write(`[codex] Failed to append job log: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    try {
      onEvent?.(event);
    } catch (error) {
      process.stderr.write(`[codex] Progress observer failed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  };
}

function readStoredJobOrNull(workspaceRoot, jobId) {
  const jobFile = resolveJobFile(workspaceRoot, jobId);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  return readJobFile(jobFile);
}

/** Persists terminal job status unless already cancelled, converting requested interrupts cleanly. */
function persistFinalJobIfNotCancelled(workspaceRoot, jobId, patch, fullRecord, options = {}) {
  let cancelled = false;
  updateState(workspaceRoot, (state) => {
    const timestamp = nowIso();
    const index = state.jobs.findIndex((entry) => entry.id === jobId);
    const existing = index === -1 ? null : state.jobs[index];
    if (existing?.status === "cancelled") {
      cancelled = true;
      return;
    }
    const storedJob = readStoredJobOrNull(workspaceRoot, jobId);
    if (storedJob?.status === "cancelled") {
      cancelled = true;
      return;
    }

    const cancelRequestedAt = storedJob?.cancelRequestedAt ?? existing?.cancelRequestedAt ?? null;
    const isInterruptedOrFailed = fullRecord.status !== "completed" || options.turnStatus === "interrupted";
    const resolvedFullRecord =
      cancelRequestedAt && isInterruptedOrFailed
        ? {
            ...fullRecord,
            status: "cancelled",
            phase: "cancelled",
            summary: "Cancelled by user.",
            pid: null,
            pidStartTime: null,
            launcherPid: null,
            launcherPidStartTime: null,
            errorMessage: "Cancelled by user.",
            rendered: null,
            cancelledAt: fullRecord.completedAt ?? timestamp
          }
        : fullRecord;
    const resolvedPatch =
      cancelRequestedAt && isInterruptedOrFailed
        ? {
            ...patch,
            status: "cancelled",
            phase: "cancelled",
            summary: "Cancelled by user.",
            pid: null,
            pidStartTime: null,
            launcherPid: null,
            launcherPidStartTime: null,
            errorMessage: "Cancelled by user.",
            cancelledAt: patch.completedAt ?? timestamp
          }
        : patch;

    if (cancelRequestedAt && isInterruptedOrFailed) {
      cancelled = true;
    }

    writeJobFile(workspaceRoot, jobId, resolvedFullRecord);
    if (index === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...resolvedPatch
      });
      return;
    }
    const baseExisting =
      existing && !Object.prototype.hasOwnProperty.call(resolvedFullRecord, "threadArchived")
        ? (() => {
            const { threadArchived: _a, threadArchiveObservedAt: _t, ...rest } = existing;
            return rest;
          })()
        : existing;
    state.jobs[index] = {
      ...baseExisting,
      ...resolvedPatch,
      updatedAt: timestamp
    };
  });
  return !cancelled;
}

/** Omits bulky request payloads from state.json index entries while preserving full job files. */
export function stripIndexRequestPayload(record) {
  if (!record || typeof record !== "object") {
    return record;
  }
  const { request: _request, ...indexRecord } = record;
  return indexRecord;
}

export async function runTrackedJob(job, runner, options = {}) {
  const isInProcess = options.executionOwner === "in-process";
  const rawProcessIdentity = getProcessIdentity(process.pid);
  const ownerPidStartTime = typeof rawProcessIdentity === "string" && rawProcessIdentity ? rawProcessIdentity : null;
  const workerPidStartTime = !isInProcess && ownerPidStartTime ? ownerPidStartTime : null;
  const runningRecord = {
    ...job,
    status: "running",
    startedAt: nowIso(),
    phase: "starting",
    ownerPid: process.pid,
    ...(ownerPidStartTime ? { ownerPidStartTime } : {}),
    pid: isInProcess ? null : process.pid,
    ...(workerPidStartTime ? { pidStartTime: workerPidStartTime } : {}),
    launcherPid: null,
    launcherPidStartTime: null,
    executionMode: isInProcess ? "in-process" : "worker",
    logFile: options.logFile ?? job.logFile ?? null
  };
  const runningIndexRecord = stripIndexRequestPayload(runningRecord);

  let preCancelledRecord = null;
  let abortedBeforeStart = false;
  updateState(job.workspaceRoot, (state) => {
    const timestamp = nowIso();
    const index = state.jobs.findIndex((entry) => entry.id === job.id);
    const existing = index === -1 ? null : state.jobs[index];
    const storedJob = readStoredJobOrNull(job.workspaceRoot, job.id);
    if (existing?.status === "cancelled" || storedJob?.status === "cancelled") {
      preCancelledRecord = storedJob ?? existing;
      return;
    }

    if (existing?.cancelRequestedAt || storedJob?.cancelRequestedAt || options.signal?.aborted) {
      abortedBeforeStart = true;
      if (existing || storedJob) {
        const base = storedJob ?? existing;
        const cancelledRecord = {
          ...base,
          status: "cancelled",
          phase: "cancelled",
          pid: null,
          pidStartTime: null,
          launcherPid: null,
          launcherPidStartTime: null,
          errorMessage: "Cancelled by user.",
          completedAt: timestamp,
          cancelledAt: timestamp
        };
        writeJobFile(job.workspaceRoot, job.id, cancelledRecord);
        if (index !== -1) {
          state.jobs[index] = {
            ...existing,
            status: "cancelled",
            phase: "cancelled",
            pid: null,
            pidStartTime: null,
            launcherPid: null,
            launcherPidStartTime: null,
            errorMessage: "Cancelled by user.",
            completedAt: timestamp,
            cancelledAt: timestamp,
            updatedAt: timestamp
          };
        }
      }
      return;
    }

    writeJobFile(job.workspaceRoot, job.id, runningRecord);
    if (index === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...runningIndexRecord
      });
      return;
    }

    state.jobs[index] = {
      ...existing,
      ...runningIndexRecord,
      updatedAt: timestamp
    };
  });

  if (preCancelledRecord || abortedBeforeStart || options.signal?.aborted) {
    return {
      exitStatus: 1,
      threadId: preCancelledRecord?.threadId ?? null,
      turnId: preCancelledRecord?.turnId ?? null,
      payload: preCancelledRecord?.result ?? {},
      rendered: preCancelledRecord?.rendered ?? "",
      summary: "Cancelled by user.",
      cancelled: true
    };
  }

  const markTurnCompleted = (info = {}) => {
    const turnStatus = info?.turnStatus ?? null;
    if (turnStatus === "interrupted") {
      return false;
    }
    let marked = false;
    const turnCompletedAt = nowIso();
    updateState(job.workspaceRoot, (state) => {
      const index = state.jobs.findIndex((entry) => entry.id === job.id);
      const existing = index === -1 ? null : state.jobs[index];
      const storedJob = readStoredJobOrNull(job.workspaceRoot, job.id);
      if (existing?.status === "cancelled" || storedJob?.status === "cancelled") {
        return;
      }
      const cancelRequestedAt = storedJob?.cancelRequestedAt ?? existing?.cancelRequestedAt ?? null;
      if (cancelRequestedAt && turnStatus !== "completed") {
        return;
      }
      marked = true;
      const snapshot = info?.snapshot ?? null;
      const snapshotSummary = snapshot?.summary ?? undefined;
      const snapshotThreadMode = snapshot?.threadMode ?? undefined;
      const pendingThreadMode = snapshotThreadMode ?? existing?.threadMode ?? storedJob?.threadMode ?? null;
      const pendingThreadArchived = pendingThreadMode === "archive" ? "unknown" : undefined;
      const pendingArchiveObservedAt = pendingThreadArchived ? turnCompletedAt : undefined;
      const snapshotResumable = snapshot?.resumable === false ? false : undefined;
      const snapshotExitStatus = typeof snapshot?.exitStatus === "number" ? snapshot.exitStatus : undefined;
      const snapshotErrorMessage =
        snapshotExitStatus !== undefined && snapshotExitStatus !== 0
          ? String(snapshot?.payload?.failureMessage ?? snapshot?.payload?.errorMessage ?? snapshot?.summary ?? "").trim() ||
            null
          : null;
      if (index !== -1) {
        state.jobs[index] = {
          ...existing,
          phase: "finalizing",
          turnCompletedAt,
          ...(snapshotSummary ? { summary: snapshotSummary } : {}),
          ...(snapshotThreadMode ? { threadMode: snapshotThreadMode } : {}),
          ...(pendingThreadArchived ? { threadArchived: pendingThreadArchived } : {}),
          ...(pendingArchiveObservedAt ? { threadArchiveObservedAt: pendingArchiveObservedAt } : {}),
          ...(snapshotResumable === false ? { resumable: false } : {}),
          updatedAt: turnCompletedAt
        };
      }
      if (storedJob) {
        writeJobFile(job.workspaceRoot, job.id, {
          ...storedJob,
          phase: "finalizing",
          turnCompletedAt,
          ...(snapshotSummary ? { summary: snapshotSummary } : {}),
          ...(snapshotThreadMode ? { threadMode: snapshotThreadMode } : {}),
          ...(pendingThreadArchived ? { threadArchived: pendingThreadArchived } : {}),
          ...(pendingArchiveObservedAt ? { threadArchiveObservedAt: pendingArchiveObservedAt } : {}),
          ...(snapshotResumable === false ? { resumable: false } : {}),
          ...(snapshotExitStatus !== undefined ? { finalizingExitStatus: snapshotExitStatus } : {}),
          ...(snapshotErrorMessage ? { errorMessage: snapshotErrorMessage } : {}),
          ...(snapshot?.payload
            ? {
                result: {
                  ...snapshot.payload,
                  ...(pendingThreadArchived ? { threadArchived: pendingThreadArchived } : {})
                }
              }
            : {}),
          ...(typeof snapshot?.rendered === "string" ? { rendered: snapshot.rendered } : {})
        });
      }
    });
    if (marked) {
      options.onTurnCompleted?.();
    }
    return marked;
  };

  let execution;
  try {
    execution = await runner({ markTurnCompleted });
  } catch (error) {
    const cancelledBySignal = error?.name === "AbortError" || Boolean(options.signal?.aborted);
    const errorMessage = cancelledBySignal
      ? "Cancelled by user."
      : error instanceof Error
        ? error.message
        : String(error);
    const terminalStatus = cancelledBySignal ? "cancelled" : "failed";
    const existing = readStoredJobOrNull(job.workspaceRoot, job.id) ?? runningRecord;
    const completedAt = nowIso();
    const errorThreadArchived =
      error?.threadArchived === true || error?.threadArchived === false || error?.threadArchived === "unknown"
        ? error.threadArchived
        : undefined;
    const errorArchiveObservedAt =
      typeof error?.threadArchiveObservedAt === "string" && error.threadArchiveObservedAt
        ? error.threadArchiveObservedAt
        : undefined;
    const errorThreadId =
      typeof error?.threadId === "string" && error.threadId && !existing.threadId ? error.threadId : undefined;
    const fullRecord = {
      ...existing,
      status: terminalStatus,
      phase: terminalStatus,
      errorMessage,
      ...(errorThreadId ? { threadId: errorThreadId } : {}),
      ...(errorThreadArchived !== undefined ? { threadArchived: errorThreadArchived } : {}),
      ...(errorArchiveObservedAt ? { threadArchiveObservedAt: errorArchiveObservedAt } : {}),
      pid: null,
      pidStartTime: null,
      launcherPid: null,
      launcherPidStartTime: null,
      completedAt,
      ...(cancelledBySignal ? { cancelledAt: completedAt } : {}),
      logFile: options.logFile ?? job.logFile ?? existing.logFile ?? null
    };
    const patch = {
      id: job.id,
      status: terminalStatus,
      phase: terminalStatus,
      ...(errorThreadId ? { threadId: errorThreadId } : {}),
      ...(errorThreadArchived !== undefined ? { threadArchived: errorThreadArchived } : {}),
      ...(errorArchiveObservedAt ? { threadArchiveObservedAt: errorArchiveObservedAt } : {}),
      pid: null,
      pidStartTime: null,
      launcherPid: null,
      launcherPidStartTime: null,
      errorMessage,
      completedAt
    };
    persistFinalJobIfNotCancelled(job.workspaceRoot, job.id, patch, fullRecord, {
      turnStatus: cancelledBySignal ? "interrupted" : null
    });
    throw error;
  }

  const completionStatus = execution.exitStatus === 0 ? "completed" : "failed";
  const completedAt = nowIso();
  const failureDetail =
    completionStatus === "failed"
      ? String(execution.payload?.failureMessage ?? execution.payload?.errorMessage ?? execution.summary ?? "").trim() ||
        null
      : null;
  const fullRecord = {
    ...runningRecord,
    status: completionStatus,
    summary: execution.summary,
    threadId: execution.threadId ?? null,
    turnId: execution.turnId ?? null,
    ...(execution.threadMode ? { threadMode: execution.threadMode } : {}),
    ...(execution.resumable === false ? { resumable: false } : {}),
    ...(execution.threadArchived === true || execution.threadArchived === false || execution.threadArchived === "unknown"
      ? { threadArchived: execution.threadArchived }
      : {}),
    ...(execution.threadArchiveObservedAt ? { threadArchiveObservedAt: execution.threadArchiveObservedAt } : {}),
    pid: null,
    pidStartTime: null,
    launcherPid: null,
    launcherPidStartTime: null,
    phase: completionStatus === "completed" ? "done" : "failed",
    ...(failureDetail ? { errorMessage: failureDetail } : {}),
    completedAt,
    result: execution.payload,
    rendered: execution.rendered
  };
  const patch = {
    id: job.id,
    status: completionStatus,
    threadId: execution.threadId ?? null,
    turnId: execution.turnId ?? null,
    ...(execution.threadMode ? { threadMode: execution.threadMode } : {}),
    ...(execution.resumable === false ? { resumable: false } : {}),
    ...(execution.threadArchived === true || execution.threadArchived === false || execution.threadArchived === "unknown"
      ? { threadArchived: execution.threadArchived }
      : {}),
    ...(execution.threadArchiveObservedAt ? { threadArchiveObservedAt: execution.threadArchiveObservedAt } : {}),
    summary: execution.summary,
    phase: completionStatus === "completed" ? "done" : "failed",
    ...(failureDetail ? { errorMessage: failureDetail } : {}),
    pid: null,
    pidStartTime: null,
    launcherPid: null,
    launcherPidStartTime: null,
    completedAt
  };
  const retryDelaysMs = [0, 25, 75];
  let persisted = false;
  let lastPersistError = null;
  for (let attempt = 0; attempt < retryDelaysMs.length; attempt += 1) {
    if (retryDelaysMs[attempt] > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
    }
    try {
      persisted = persistFinalJobIfNotCancelled(job.workspaceRoot, job.id, patch, fullRecord, {
        turnStatus: execution.turnStatus ?? null
      });
      lastPersistError = null;
      break;
    } catch (persistError) {
      lastPersistError = persistError;
    }
  }
  if (lastPersistError) {
    try {
      const currentStored = readStoredJobOrNull(job.workspaceRoot, job.id);
      if (currentStored?.status !== "cancelled") {
        writeJobFile(job.workspaceRoot, job.id, fullRecord);
      }
    } catch {
      // Preserve best-effort terminal snapshot without masking the original persistence error.
    }
    throw lastPersistError;
  }
  if (persisted) {
    try {
      appendLogBlock(options.logFile ?? job.logFile ?? null, "Final output", execution.rendered);
    } catch (logError) {
      process.stderr.write(
        `[codex] Failed to append final output log: ${logError instanceof Error ? logError.message : String(logError)}\n`
      );
    }
    return execution;
  }
  return {
    ...execution,
    cancelled: true
  };
}
