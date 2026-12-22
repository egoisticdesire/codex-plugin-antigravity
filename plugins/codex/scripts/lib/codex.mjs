// Modified from openai/codex-plugin-cc for Google Antigravity.
/**
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").ReviewTarget} ReviewTarget
 * @typedef {import("./app-server-protocol").SandboxPolicy} SandboxPolicy
 * @typedef {import("./app-server-protocol").ThreadItem} ThreadItem
 * @typedef {import("./app-server-protocol").ThreadResumeParams} ThreadResumeParams
 * @typedef {import("./app-server-protocol").ThreadStartParams} ThreadStartParams
 * @typedef {import("./app-server-protocol").Turn} Turn
 * @typedef {import("./app-server-protocol").UserInput} UserInput
 * @typedef {((update: string | { message: string, phase: string | null, threadId?: string | null, turnId?: string | null, threadArchived?: boolean | "unknown", threadArchiveObservedAt?: string | null, stderrMessage?: string | null, logTitle?: string | null, logBody?: string | null }) => void)} ProgressReporter
 * @typedef {{
 *   threadId: string,
 *   ephemeral: boolean,
 *   rootThreadId: string,
 *   threadIds: Set<string>,
 *   threadTurnIds: Map<string, string>,
 *   threadLabels: Map<string, string>,
 *   turnId: string | null,
 *   bufferedNotifications: AppServerNotification[],
 *   completion: Promise<TurnCaptureState>,
 *   resolveCompletion: (state: TurnCaptureState) => void,
 *   rejectCompletion: (error: unknown) => void,
 *   finalTurn: Turn | null,
 *   completed: boolean,
 *   inferred: boolean,
 *   aborted: boolean,
 *   finalAnswerSeen: boolean,
 *   sawSubagentActivity: boolean,
 *   pendingCollaborations: Set<string>,
 *   activeSubagentTurns: Set<string>,
 *   completionTimer: ReturnType<typeof setTimeout> | null,
 *   lastAgentMessage: string,
 *   reviewText: string,
 *   reasoningSummary: string[],
 *   error: unknown,
 *   messages: Array<{ lifecycle: string, phase: string | null, text: string }>,
 *   fileChanges: ThreadItem[],
 *   commandExecutions: ThreadItem[],
 *   onProgress: ProgressReporter | null
 * }} TurnCaptureState
 */
import fs from "node:fs";
import path from "node:path";

import { readJsonFile } from "./fs.mjs";
import { BROKER_BUSY_RPC_CODE, BROKER_ENDPOINT_ENV, CodexAppServerClient } from "./app-server.mjs";
import { parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { BROKER_PROTOCOL_VERSION, loadBrokerSession } from "./broker-lifecycle.mjs";
import { binaryAvailable } from "./process.mjs";

const SERVICE_NAME = "antigravity_codex_plugin";
const TASK_THREAD_PREFIX = "Codex Companion Task";
const INFERRED_COMPLETION_GRACE_MS = 750;
const TURN_INTERRUPT_TIMEOUT_MS = 4000;
const THREAD_FINALIZE_TIMEOUT_MS = 4000;
const THREAD_ARCHIVE_TIMEOUT_MS = 12000;
const AUTH_STATUS_REQUEST_TIMEOUT_MS = 10000;
const SETTLED_TURN_STATUSES = new Set(["completed", "failed"]);
const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.";

function cleanCodexStderr(stderr) {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line && !line.startsWith("WARNING: proceeding, even though we could not update PATH:"))
    .join("\n");
}

/** @returns {ThreadStartParams} */
function buildThreadParams(cwd, options = {}) {
  return {
    cwd,
    model: options.model ?? null,
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only",
    serviceName: SERVICE_NAME,
    ephemeral: options.ephemeral ?? true
  };
}

/** @returns {ThreadResumeParams} */
function buildResumeParams(threadId, cwd, options = {}) {
  return {
    threadId,
    cwd,
    model: options.model ?? null,
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only"
  };
}

/** @returns {SandboxPolicy} */
function buildTurnSandboxPolicy(sandbox, cwd) {
  if (sandbox === "workspace-write") {
    return {
      type: "workspaceWrite",
      writableRoots: [cwd],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false
    };
  }
  return {
    type: "readOnly",
    networkAccess: false
  };
}

function createAbortError(message = "Operation aborted.") {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

/** @returns {UserInput[]} */
function buildTurnInput(prompt) {
  return [{ type: "text", text: prompt, text_elements: [] }];
}

function shorten(text, limit = 72) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function looksLikeVerificationCommand(command) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    command
  );
}

function buildTaskThreadName(prompt) {
  const excerpt = shorten(prompt, 56);
  return excerpt ? `${TASK_THREAD_PREFIX}: ${excerpt}` : TASK_THREAD_PREFIX;
}

function extractThreadId(message) {
  return message?.params?.threadId ?? null;
}

function extractTurnId(message) {
  if (message?.params?.turnId) {
    return message.params.turnId;
  }
  if (message?.params?.turn?.id) {
    return message.params.turn.id;
  }
  return null;
}

function collectTouchedFiles(fileChanges) {
  const paths = new Set();
  for (const fileChange of fileChanges) {
    for (const change of fileChange.changes ?? []) {
      if (change.path) {
        paths.add(change.path);
      }
    }
  }
  return [...paths];
}

function normalizeReasoningText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function extractReasoningSections(value) {
  if (!value) {
    return [];
  }

  if (typeof value === "string") {
    const normalized = normalizeReasoningText(value);
    return normalized ? [normalized] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractReasoningSections(entry));
  }

  if (typeof value === "object") {
    if (typeof value.text === "string") {
      return extractReasoningSections(value.text);
    }
    if ("summary" in value) {
      return extractReasoningSections(value.summary);
    }
    if ("content" in value) {
      return extractReasoningSections(value.content);
    }
    if ("parts" in value) {
      return extractReasoningSections(value.parts);
    }
  }

  return [];
}

function mergeReasoningSections(existingSections, nextSections) {
  const merged = [];
  for (const section of [...existingSections, ...nextSections]) {
    const normalized = normalizeReasoningText(section);
    if (!normalized || merged.includes(normalized)) {
      continue;
    }
    merged.push(normalized);
  }
  return merged;
}

/**
 * @param {ProgressReporter | null | undefined} onProgress
 * @param {string | null | undefined} message
 * @param {string | null | undefined} [phase]
 */
function emitProgress(onProgress, message, phase = null, extra = {}) {
  if (!onProgress || !message) {
    return;
  }
  if (!phase && Object.keys(extra).length === 0) {
    onProgress(message);
    return;
  }
  onProgress({ message, phase, ...extra });
}

function emitLogEvent(onProgress, options = {}) {
  if (!onProgress) {
    return;
  }

  onProgress({
    message: options.message ?? "",
    phase: options.phase ?? null,
    stderrMessage: options.stderrMessage ?? null,
    logTitle: options.logTitle ?? null,
    logBody: options.logBody ?? null
  });
}

/** Replaces known ephemeral thread IDs in diagnostic strings with a redacted placeholder. */
function sanitizeEphemeralText(text, threadIds) {
  if (typeof text !== "string" || !text || !threadIds) {
    return text;
  }
  let sanitized = text;
  for (const id of threadIds) {
    if (typeof id === "string" && id) {
      sanitized = sanitized.split(id).join("[ephemeral]");
    }
  }
  return sanitized;
}

function labelForThread(state, threadId) {
  if (!threadId || threadId === state.rootThreadId || threadId === state.threadId) {
    return null;
  }
  return state.threadLabels.get(threadId) ?? (state.ephemeral ? "subagent" : threadId);
}

function registerThread(state, threadId, options = {}) {
  if (!threadId) {
    return;
  }

  state.threadIds.add(threadId);
  const label =
    options.threadName ??
    options.name ??
    options.agentNickname ??
    options.agentRole ??
    state.threadLabels.get(threadId) ??
    null;
  if (label) {
    state.threadLabels.set(threadId, label);
  }
}

function describeStartedItem(state, item) {
  switch (item.type) {
    case "enteredReviewMode":
      return { message: `Reviewer started: ${item.review}`, phase: "reviewing" };
    case "commandExecution":
      return {
        message: `Running command: ${shorten(item.command, 96)}`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    case "fileChange":
      return { message: `Applying ${item.changes.length} file change(s).`, phase: "editing" };
    case "mcpToolCall":
      return { message: `Calling ${item.server}/${item.tool}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Running tool: ${item.tool}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => {
        const label = labelForThread(state, threadId);
        if (label) {
          return label;
        }
        return state.ephemeral ? (threadId === state.threadId ? "parent" : "subagent") : threadId;
      });
      const summary =
        subagents.length > 0
          ? `Starting subagent ${subagents.join(", ")} via collaboration tool: ${item.tool}.`
          : `Starting collaboration tool: ${item.tool}.`;
      return { message: summary, phase: "investigating" };
    }
    case "webSearch": {
      const query = shorten(item.query, 96);
      return {
        message: query ? `Searching: ${query}` : "Searching the web.",
        phase: "investigating"
      };
    }
    default:
      return null;
  }
}

function describeCompletedItem(state, item) {
  switch (item.type) {
    case "commandExecution": {
      const exitCode = item.exitCode ?? "?";
      const statusLabel = item.status === "completed" ? "completed" : item.status;
      return {
        message: `Command ${statusLabel}: ${shorten(item.command, 96)} (exit ${exitCode})`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    }
    case "fileChange":
      return { message: `File changes ${item.status}.`, phase: "editing" };
    case "mcpToolCall":
      return { message: `Tool ${item.server}/${item.tool} ${item.status}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Tool ${item.tool} ${item.status}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => {
        const label = labelForThread(state, threadId);
        if (label) {
          return label;
        }
        return state.ephemeral ? (threadId === state.threadId ? "parent" : "subagent") : threadId;
      });
      const summary =
        subagents.length > 0
          ? `Subagent ${subagents.join(", ")} ${item.status}.`
          : `Collaboration tool ${item.tool} ${item.status}.`;
      return { message: summary, phase: "investigating" };
    }
    case "exitedReviewMode":
      return { message: "Reviewer finished.", phase: "finalizing" };
    default:
      return null;
  }
}

/** @returns {TurnCaptureState} */
function createTurnCaptureState(threadId, options = {}) {
  let resolveCompletion;
  let rejectCompletion;
  const completion = new Promise((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });

  const threadIds = options.threadIds instanceof Set ? options.threadIds : new Set();
  threadIds.add(threadId);
  return {
    threadId,
    ephemeral: Boolean(options.ephemeral),
    rootThreadId: threadId,
    threadIds,
    threadTurnIds: new Map(),
    threadLabels: new Map(),
    turnId: null,
    bufferedNotifications: [],
    completion,
    resolveCompletion,
    rejectCompletion,
    finalTurn: null,
    completed: false,
    inferred: false,
    aborted: false,
    finalAnswerSeen: false,
    sawSubagentActivity: false,
    pendingCollaborations: new Set(),
    activeSubagentTurns: new Set(),
    completionTimer: null,
    lastAgentMessage: "",
    reviewText: "",
    reasoningSummary: [],
    error: null,
    messages: [],
    fileChanges: [],
    commandExecutions: [],
    onProgress: options.onProgress ?? null
  };
}

function clearCompletionTimer(state) {
  if (state.completionTimer) {
    clearTimeout(state.completionTimer);
    state.completionTimer = null;
  }
}

function completeTurn(state, turn = null, options = {}) {
  if (state.completed) {
    return;
  }

  clearCompletionTimer(state);
  state.completed = true;
  state.inferred = Boolean(options.inferred);

  if (turn) {
    state.finalTurn = turn;
    if (!state.turnId) {
      state.turnId = turn.id;
    }
    if (turn.status === "completed") {
      state.error = null;
    } else {
      state.error = state.error ?? turn.error ?? null;
    }
  } else if (!state.finalTurn) {
    state.finalTurn = {
      id: state.turnId ?? "inferred-turn",
      status: "completed"
    };
  }

  if (options.inferred) {
    emitProgress(state.onProgress, "Turn completion inferred after the main thread finished and subagent work drained.", "finalizing");
  }

  state.resolveCompletion(state);
}

/** Schedules inferred turn completion only after subagent collaboration activity drains. */
function scheduleInferredCompletion(state) {
  if (!state.sawSubagentActivity || state.completed || state.finalTurn || !state.finalAnswerSeen) {
    return;
  }

  if (state.pendingCollaborations.size > 0 || state.activeSubagentTurns.size > 0) {
    return;
  }

  clearCompletionTimer(state);
  state.completionTimer = setTimeout(() => {
    state.completionTimer = null;
    if (!state.sawSubagentActivity || state.completed || state.finalTurn || !state.finalAnswerSeen) {
      return;
    }
    if (state.pendingCollaborations.size > 0 || state.activeSubagentTurns.size > 0) {
      return;
    }
    completeTurn(state, null, { inferred: true });
  }, INFERRED_COMPLETION_GRACE_MS);
  state.completionTimer.unref?.();
}

function belongsToTurn(state, message) {
  const messageThreadId = extractThreadId(message);
  if (!messageThreadId || !state.threadIds.has(messageThreadId)) {
    return false;
  }
  if (message.method === "turn/started" && messageThreadId !== state.threadId) {
    return true;
  }
  const trackedTurnId = state.threadTurnIds.get(messageThreadId) ?? null;
  const messageTurnId = extractTurnId(message);
  return trackedTurnId === null || messageTurnId === null || messageTurnId === trackedTurnId;
}

function recordItem(state, item, lifecycle, threadId = null) {
  if (item.type === "collabAgentToolCall") {
    state.sawSubagentActivity = true;
    if (!threadId || threadId === state.threadId) {
      if (lifecycle === "started" || item.status === "inProgress") {
        state.pendingCollaborations.add(item.id);
      } else if (lifecycle === "completed") {
        state.pendingCollaborations.delete(item.id);
        scheduleInferredCompletion(state);
      }
    }
    for (const receiverThreadId of item.receiverThreadIds ?? []) {
      registerThread(state, receiverThreadId);
    }
  }

  if (item.type === "agentMessage") {
    const safeText = state.ephemeral ? sanitizeEphemeralText(item.text ?? "", state.threadIds) : (item.text ?? "");
    state.messages.push({
      lifecycle,
      phase: item.phase ?? null,
      text: safeText
    });
    if (safeText) {
      if (!threadId || threadId === state.threadId) {
        state.lastAgentMessage = safeText;
        if (lifecycle === "completed" && item.phase === "final_answer") {
          state.finalAnswerSeen = true;
          scheduleInferredCompletion(state);
        }
      }
      if (lifecycle === "completed") {
        const sourceLabel = labelForThread(state, threadId);
        emitLogEvent(state.onProgress, {
          message: sourceLabel ? `Subagent ${sourceLabel}: ${shorten(safeText, 96)}` : `Assistant message captured: ${shorten(safeText, 96)}`,
          stderrMessage: null,
          phase: item.phase === "final_answer" ? "finalizing" : null,
          logTitle: sourceLabel ? `Subagent ${sourceLabel} message` : "Assistant message",
          logBody: safeText
        });
      }
    }
    return;
  }

  if (item.type === "exitedReviewMode") {
    state.reviewText = item.review ?? "";
    if (lifecycle === "completed" && item.review) {
      emitLogEvent(state.onProgress, {
        message: "Review output captured.",
        stderrMessage: null,
        phase: "finalizing",
        logTitle: "Review output",
        logBody: item.review
      });
    }
    return;
  }

  if (item.type === "reasoning" && lifecycle === "completed") {
    const rawSections = extractReasoningSections(item.summary);
    const nextSections = state.ephemeral
      ? rawSections.map((section) => sanitizeEphemeralText(section, state.threadIds))
      : rawSections;
    state.reasoningSummary = mergeReasoningSections(state.reasoningSummary, nextSections);
    if (nextSections.length > 0) {
      const sourceLabel = labelForThread(state, threadId);
      emitLogEvent(state.onProgress, {
        message: sourceLabel
          ? `Subagent ${sourceLabel} reasoning: ${shorten(nextSections[0], 96)}`
          : `Reasoning summary captured: ${shorten(nextSections[0], 96)}`,
        stderrMessage: null,
        logTitle: sourceLabel ? `Subagent ${sourceLabel} reasoning summary` : "Reasoning summary",
        logBody: nextSections.map((section) => `- ${section}`).join("\n")
      });
    }
    return;
  }

  if (item.type === "fileChange" && lifecycle === "completed") {
    state.fileChanges.push(item);
    return;
  }

  if (item.type === "commandExecution" && lifecycle === "completed") {
    state.commandExecutions.push(item);
  }
}

function applyTurnNotification(state, message) {
  switch (message.method) {
    case "thread/started":
      if (message.params.thread.id && message.params.thread.id !== state.threadId) {
        state.sawSubagentActivity = true;
      }
      registerThread(state, message.params.thread.id, {
        threadName: message.params.thread.name,
        name: message.params.thread.name,
        agentNickname: message.params.thread.agentNickname,
        agentRole: message.params.thread.agentRole
      });
      break;
    case "thread/name/updated":
      registerThread(state, message.params.threadId, {
        threadName: message.params.threadName ?? null
      });
      break;
    case "turn/started":
      registerThread(state, message.params.threadId);
      state.threadTurnIds.set(message.params.threadId, message.params.turn.id);
      if ((message.params.threadId ?? null) !== state.threadId) {
        state.sawSubagentActivity = true;
        state.activeSubagentTurns.add(message.params.threadId);
      }
      emitProgress(
        state.onProgress,
        `Turn started (${message.params.turn.id}).`,
        "starting",
        (message.params.threadId ?? null) === state.threadId
          ? {
              threadId: message.params.threadId ?? null,
              turnId: message.params.turn.id ?? null
            }
          : {}
      );
      break;
    case "item/started":
      recordItem(state, message.params.item, "started", message.params.threadId ?? null);
      {
        const update = describeStartedItem(state, message.params.item);
        emitProgress(state.onProgress, update?.message, update?.phase ?? null);
      }
      break;
    case "item/completed":
      recordItem(state, message.params.item, "completed", message.params.threadId ?? null);
      {
        const update = describeCompletedItem(state, message.params.item);
        emitProgress(state.onProgress, update?.message, update?.phase ?? null);
      }
      break;
    case "error": {
      const errorThreadId = message.params.threadId ?? null;
      const rawErrorMessage = message.params.error?.message ?? "";
      const safeErrorMessage = state.ephemeral ? sanitizeEphemeralText(rawErrorMessage, state.threadIds) : rawErrorMessage;
      if (errorThreadId === state.threadId && !message.params.willRetry) {
        state.error = state.ephemeral
          ? { ...message.params.error, message: safeErrorMessage }
          : message.params.error;
        emitProgress(state.onProgress, `Codex error: ${safeErrorMessage}`, "failed");
      } else {
        emitProgress(state.onProgress, `Codex notice: ${safeErrorMessage}`, null);
      }
      break;
    }
    case "turn/completed":
      if ((message.params.threadId ?? null) !== state.threadId) {
        state.activeSubagentTurns.delete(message.params.threadId);
        state.threadTurnIds.delete(message.params.threadId);
        scheduleInferredCompletion(state);
        break;
      }
      emitProgress(
        state.onProgress,
        `Turn ${message.params.turn.status === "completed" ? "completed" : message.params.turn.status}.`,
        "finalizing"
      );
      completeTurn(state, message.params.turn);
      break;
    default:
      break;
  }
}

async function captureTurn(client, threadId, startRequest, options = {}) {
  const signal = options.signal ?? null;
  throwIfAborted(signal);
  const state = createTurnCaptureState(threadId, options);
  state.completion.catch(() => {});
  const previousHandler = client.notificationHandler;

  let interruptSent = false;
  let directCloseScheduled = false;
  const sendTurnInterruptOnce = () => {
    if (interruptSent || !state.turnId) {
      return;
    }
    interruptSent = true;
    void client.request("turn/interrupt", { threadId: state.threadId, turnId: state.turnId }).catch(() => {});
  };

  const scheduleDirectCloseOnAbort = () => {
    if (client.transport !== "direct" || directCloseScheduled) {
      return;
    }
    directCloseScheduled = true;
    setTimeout(() => {
      void client.close().catch(() => {});
    }, 300).unref?.();
  };

  const onAbort = () => {
    if (state.completed) {
      return;
    }
    state.aborted = true;
    sendTurnInterruptOnce();
    scheduleDirectCloseOnAbort();
    state.completed = true;
    clearCompletionTimer(state);
    state.rejectCompletion(createAbortError());
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  client.setNotificationHandler((message) => {
    if (!state.turnId) {
      state.bufferedNotifications.push(message);
      return;
    }

    if (message.method === "thread/started" || message.method === "thread/name/updated") {
      applyTurnNotification(state, message);
      return;
    }

    if (!belongsToTurn(state, message)) {
        if (previousHandler) {
          previousHandler(message);
        }
        return;
    }

    applyTurnNotification(state, message);
  });

  let settlingTurn = true;
  void client.exitPromise.then(() => {
    if (!settlingTurn || state.completed) {
      return;
    }
    state.completed = true;
    clearCompletionTimer(state);
    state.rejectCompletion(client.exitError ?? new Error("codex app-server connection closed before the turn completed."));
  });

  try {
    const startPromise = Promise.resolve().then(() => startRequest());
    startPromise.then(
      (response) => {
        options.onResponse?.(response, state);
        const resolvedTurnId = response.turn?.id ?? null;
        if (resolvedTurnId && !state.turnId) {
          state.turnId = resolvedTurnId;
          state.threadTurnIds.set(state.threadId, resolvedTurnId);
        }
        if (signal?.aborted || state.aborted) {
          sendTurnInterruptOnce();
          scheduleDirectCloseOnAbort();
        }
      },
      () => {}
    );

    const response = await Promise.race([startPromise, state.completion]);
    if (signal?.aborted || state.aborted) {
      sendTurnInterruptOnce();
      scheduleDirectCloseOnAbort();
      throw createAbortError();
    }
    for (const message of state.bufferedNotifications) {
      if (message.method === "thread/started" || message.method === "thread/name/updated" || belongsToTurn(state, message)) {
        applyTurnNotification(state, message);
      } else {
        if (previousHandler) {
          previousHandler(message);
        }
      }
    }
    state.bufferedNotifications.length = 0;

    if (response.turn?.status && response.turn.status !== "inProgress") {
      completeTurn(state, response.turn);
    }

    return await state.completion;
  } finally {
    settlingTurn = false;
    signal?.removeEventListener("abort", onAbort);
    clearCompletionTimer(state);
    client.setNotificationHandler(previousHandler ?? null);
  }
}

async function withAppServer(cwd, fn, options = {}) {
  const signal = options.signal ?? null;
  throwIfAborted(signal);
  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, { signal });
    throwIfAborted(signal);
    const result = await fn(client);
    await client.close();
    return result;
  } catch (error) {
    const taggedError = /** @type {Error & { transport?: string, rpcCode?: number, code?: string }} */ (error);
    const code = taggedError?.code;
    const brokerRequested =
      client?.transport === "broker" || taggedError?.transport === "broker" || Boolean(process.env[BROKER_ENDPOINT_ENV]);
    const shouldRetryDirect =
      !signal?.aborted &&
      ((brokerRequested && taggedError?.rpcCode === BROKER_BUSY_RPC_CODE) ||
        (brokerRequested && (code === "ENOENT" || code === "ECONNREFUSED" || code === "EPERM" || code === "EACCES")));

    if (client) {
      await client.close().catch(() => {});
      client = null;
    }

    if (!shouldRetryDirect) {
      throw error;
    }

    const directClient = await CodexAppServerClient.connect(cwd, { disableBroker: true, signal });
    try {
      throwIfAborted(signal);
      return await fn(directClient);
    } finally {
      await directClient.close();
    }
  }
}

async function startThread(client, cwd, options = {}) {
  const response = await client.request("thread/start", buildThreadParams(cwd, options));
  const threadId = response.thread.id;
  if (options.threadName) {
    try {
      await client.request("thread/name/set", { threadId, name: options.threadName });
    } catch (err) {
      // Only suppress "unknown variant/method" errors from older CLI versions
      // that don't support thread/name/set. Rethrow auth, network, or server errors.
      const msg = String(err?.message ?? err ?? "");
      if (!msg.includes("unknown variant") && !msg.includes("unknown method")) {
        throw err;
      }
    }
  }
  return response;
}

async function resumeThread(client, threadId, cwd, options = {}) {
  return client.request("thread/resume", buildResumeParams(threadId, cwd, options));
}

/** Checks whether an app-server resume error indicates that the target thread is archived. */
function isArchivedThreadError(error) {
  return /\bis archived\b/i.test(String(error?.message ?? error ?? ""));
}

/** Checks whether the given turn ID is positively confirmed as the latest recorded turn on the thread. */
function isLatestThreadTurn(thread, turnId, options = {}) {
  if (!turnId) {
    return false;
  }
  const turns = thread?.turns;
  if (!Array.isArray(turns) || turns.length === 0) {
    return false;
  }
  const latestTurn = turns[turns.length - 1];
  if (latestTurn?.id !== turnId) {
    return false;
  }
  if (options.requireSettled && !SETTLED_TURN_STATUSES.has(latestTurn?.status)) {
    return false;
  }
  return true;
}

/** Captures a thread's turn-history identity (count and latest turn ID) for rollback guards. */
function captureHistoryIdentity(thread) {
  if (!Array.isArray(thread?.turns)) {
    return null;
  }
  const turns = thread.turns;
  return {
    count: turns.length,
    latestTurnId: turns.length > 0 ? (turns[turns.length - 1]?.id ?? null) : null
  };
}

/** Checks whether two captured turn-history identities match. */
function sameHistoryIdentity(left, right) {
  return Boolean(left && right && left.count === right.count && left.latestTurnId === right.latestTurnId);
}

/** Marks a durable Codex thread as read via experimental readState RPC, revalidating once on matching-turn conflict. */
async function markThreadReadBestEffort(client, threadId, options = {}) {
  const { turnId = null } = options;
  const matchesCurrentTurn = (candidate) =>
    Boolean(turnId) &&
    candidate?.firstUnread?.type === "turn" &&
    candidate.firstUnread.turnId === turnId;
  const readThreadState = async () =>
    client.request(
      "thread/read",
      { threadId, includeTurns: true },
      { timeoutMs: THREAD_FINALIZE_TIMEOUT_MS }
    );
  const canSafelyMarkRead = (readResponse) => {
    if (!isThreadConfirmedIdle(readResponse?.thread)) {
      return { ok: false, alreadyRead: false, revision: null };
    }
    const readState = readResponse?.readState ?? null;
    if (!readState || readState.firstUnread == null || typeof readState.revision !== "string" || !readState.revision) {
      return { ok: false, alreadyRead: Boolean(readState && readState.firstUnread == null), revision: null };
    }
    if (!matchesCurrentTurn(readState) || !isLatestThreadTurn(readResponse?.thread, turnId, { requireSettled: true })) {
      return { ok: false, alreadyRead: false, revision: null };
    }
    return { ok: true, alreadyRead: false, revision: readState.revision };
  };

  try {
    const readResponse = await readThreadState();
    const initial = canSafelyMarkRead(readResponse);
    if (!initial.ok) {
      return { markedRead: initial.alreadyRead };
    }
    try {
      await client.request(
        "thread/readState/update",
        {
          threadId,
          operation: { type: "read" },
          expectedRevision: initial.revision
        },
        { timeoutMs: THREAD_FINALIZE_TIMEOUT_MS }
      );
      return { markedRead: true };
    } catch (updateError) {
      const rpcError = /** @type {Error & { data?: { reason?: string, readState?: { firstUnread?: { type?: string, turnId?: string } | null, revision?: string }, data?: { reason?: string, readState?: { firstUnread?: { type?: string, turnId?: string } | null, revision?: string } } } }} */ (updateError)?.data;
      const errorData = rpcError?.data ?? rpcError;
      const latestReadState = errorData?.readState ?? null;
      if (latestReadState && latestReadState.firstUnread == null) {
        return { markedRead: true };
      }
      if (errorData?.reason === "readStateConflict") {
        const refreshed = await readThreadState();
        const retryCheck = canSafelyMarkRead(refreshed);
        if (!retryCheck.ok) {
          return { markedRead: retryCheck.alreadyRead };
        }
        await client.request(
          "thread/readState/update",
          {
            threadId,
            operation: { type: "read" },
            expectedRevision: retryCheck.revision
          },
          { timeoutMs: THREAD_FINALIZE_TIMEOUT_MS }
        );
        return { markedRead: true };
      }
      return { markedRead: false };
    }
  } catch {
    return { markedRead: false };
  }
}

/** Checks whether a thread/read response positively confirms the thread is loaded and idle with no active turn. */
function isThreadConfirmedIdle(thread) {
  if (thread?.status?.type !== "idle") {
    return false;
  }
  if (Array.isArray(thread?.turns) && thread.turns.some((turn) => turn?.status === "inProgress")) {
    return false;
  }
  return true;
}

/** Archives a durable Codex thread best-effort without failing the parent operation. */
async function archiveThreadBestEffort(client, threadId) {
  try {
    await client.request("thread/archive", { threadId }, { timeoutMs: THREAD_ARCHIVE_TIMEOUT_MS });
    return { threadArchived: true };
  } catch (error) {
    if (isArchivedThreadError(error)) {
      return { threadArchived: true };
    }
    if (error?.code === "ETIMEDOUT" || /\btimed out\b/i.test(String(error?.message ?? error ?? ""))) {
      return { threadArchived: "unknown" };
    }
    return { threadArchived: false };
  }
}

/** Applies post-turn durable thread finalization (mark-read or archive) best-effort. */
async function finalizeDurableThread(client, threadId, threadMode, options = {}) {
  const { turnId = null, inferred = false, turnStatus = null } = options;
  if (!threadId || !threadMode || threadMode === "ephemeral" || threadMode === "unread") {
    return { markedRead: false, threadArchived: undefined, archiveSkipped: false, archiveObservedAt: null };
  }
  if (threadMode === "archive") {
    try {
      const readResponse = await client.request(
        "thread/read",
        { threadId, includeTurns: true },
        { timeoutMs: THREAD_FINALIZE_TIMEOUT_MS }
      );
      if (!isThreadConfirmedIdle(readResponse?.thread) || !isLatestThreadTurn(readResponse?.thread, turnId, { requireSettled: true })) {
        return { markedRead: false, threadArchived: undefined, archiveSkipped: true, archiveObservedAt: null };
      }
    } catch {
      return { markedRead: false, threadArchived: undefined, archiveSkipped: true, archiveObservedAt: null };
    }
    const archived = await archiveThreadBestEffort(client, threadId);
    return {
      markedRead: false,
      ...archived,
      archiveSkipped: false,
      archiveObservedAt: new Date().toISOString()
    };
  }
  if (threadMode === "mark-read") {
    if (turnStatus && !SETTLED_TURN_STATUSES.has(turnStatus)) {
      return { markedRead: false, threadArchived: undefined, archiveSkipped: false, archiveObservedAt: null };
    }
    const marked = await markThreadReadBestEffort(client, threadId, { turnId, inferred });
    return { threadArchived: undefined, archiveSkipped: false, archiveObservedAt: null, ...marked };
  }
  return { markedRead: false, threadArchived: undefined, archiveSkipped: false, archiveObservedAt: null };
}

/** Checks whether a thread/list error indicates an unsupported archived filter on older CLIs. */
function isUnsupportedArchivedFilterError(error) {
  const rpcCode = /** @type {Error & { rpcCode?: number, code?: string }} */ (error)?.rpcCode;
  const code = /** @type {Error & { code?: string }} */ (error)?.code;
  if (
    rpcCode === BROKER_BUSY_RPC_CODE ||
    code === "ENOENT" ||
    code === "ECONNREFUSED" ||
    code === "EPERM" ||
    code === "EACCES" ||
    code === "EPIPE" ||
    code === "ECONNRESET"
  ) {
    return false;
  }
  if (rpcCode === -32602) {
    return true;
  }
  return /unknown field|unknown variant|unexpected.*archived|invalid params|unsupported/i.test(
    String(error?.message ?? error ?? "")
  );
}

function buildResultStatus(turnState) {
  return turnState.finalTurn?.status === "completed" ? 0 : 1;
}

const BUILTIN_PROVIDER_LABELS = new Map([
  ["openai", "OpenAI"],
  ["ollama", "Ollama"],
  ["lmstudio", "LM Studio"]
]);

function normalizeProviderId(value) {
  const providerId = typeof value === "string" ? value.trim() : "";
  return providerId || null;
}

function formatProviderLabel(providerId, providerConfig = null) {
  const configuredName = typeof providerConfig?.name === "string" ? providerConfig.name.trim() : "";
  if (configuredName) {
    return configuredName;
  }
  if (!providerId) {
    return "The active provider";
  }
  return BUILTIN_PROVIDER_LABELS.get(providerId) ?? providerId;
}

function buildAuthStatus(fields = {}) {
  return {
    available: true,
    loggedIn: false,
    detail: "not authenticated",
    source: "unknown",
    authMethod: null,
    verified: null,
    requiresOpenaiAuth: null,
    provider: null,
    ...fields
  };
}

function resolveProviderConfig(configResponse) {
  const config = configResponse?.config;
  if (!config || typeof config !== "object") {
    return {
      providerId: null,
      providerConfig: null
    };
  }

  const providerId = normalizeProviderId(config.model_provider);
  const providers =
    config.model_providers && typeof config.model_providers === "object" && !Array.isArray(config.model_providers)
      ? config.model_providers
      : null;
  const providerConfig =
    providerId && providers?.[providerId] && typeof providers[providerId] === "object" ? providers[providerId] : null;

  return {
    providerId,
    providerConfig
  };
}

function buildAppServerAuthStatus(accountResponse, configResponse) {
  const account = accountResponse?.account ?? null;
  const requiresOpenaiAuth =
    typeof accountResponse?.requiresOpenaiAuth === "boolean" ? accountResponse.requiresOpenaiAuth : null;
  const { providerId, providerConfig } = resolveProviderConfig(configResponse);
  const providerLabel = formatProviderLabel(providerId, providerConfig);

  if (account?.type === "chatgpt") {
    const email = typeof account.email === "string" && account.email.trim() ? account.email.trim() : null;
    return buildAuthStatus({
      loggedIn: true,
      detail: email ? `ChatGPT login active for ${email}` : "ChatGPT login active",
      source: "app-server",
      authMethod: "chatgpt",
      verified: true,
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  if (account?.type === "apiKey") {
    return buildAuthStatus({
      loggedIn: true,
      detail: "API key configured (unverified)",
      source: "app-server",
      authMethod: "apiKey",
      verified: false,
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  if (requiresOpenaiAuth === false) {
    return buildAuthStatus({
      loggedIn: true,
      detail: `${providerLabel} is configured and does not require OpenAI authentication`,
      source: "app-server",
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  return buildAuthStatus({
    loggedIn: false,
    detail: `${providerLabel} requires OpenAI authentication`,
    source: "app-server",
    requiresOpenaiAuth,
    provider: providerId
  });
}

async function getCodexAuthStatusFromClient(client, cwd) {
  try {
    const accountResponse = await client.request(
      "account/read",
      { refreshToken: false },
      { timeoutMs: AUTH_STATUS_REQUEST_TIMEOUT_MS }
    );
    const configResponse = await client.request(
      "config/read",
      {
        includeLayers: false,
        cwd
      },
      { timeoutMs: AUTH_STATUS_REQUEST_TIMEOUT_MS }
    );

    return buildAppServerAuthStatus(accountResponse, configResponse);
  } catch (error) {
    const rpcCode = /** @type {Error & { rpcCode?: number }} */ (error)?.rpcCode;
    if (client.transport === "broker" && rpcCode === BROKER_BUSY_RPC_CODE) {
      throw error;
    }
    return buildAuthStatus({
      loggedIn: false,
      detail: error instanceof Error ? error.message : String(error),
      source: "app-server"
    });
  }
}

export function getCodexAvailability(cwd) {
  const versionStatus = binaryAvailable("codex", ["--version"], { cwd });
  if (!versionStatus.available) {
    return versionStatus;
  }

  const appServerStatus = binaryAvailable("codex", ["app-server", "--help"], { cwd });
  if (!appServerStatus.available) {
    return {
      available: false,
      detail: `${versionStatus.detail}; advanced runtime unavailable: ${appServerStatus.detail}`
    };
  }

  return {
    available: true,
    detail: `${versionStatus.detail}; advanced runtime available`
  };
}

export function getSessionRuntimeStatus(env = process.env, cwd = process.cwd()) {
  const envEndpoint = env?.[BROKER_ENDPOINT_ENV] ?? null;
  const savedSession = envEndpoint ? null : loadBrokerSession(cwd);
  let sessionEndpoint =
    savedSession?.protocolVersion === BROKER_PROTOCOL_VERSION ? (savedSession.endpoint ?? null) : null;
  if (sessionEndpoint) {
    try {
      const target = parseBrokerEndpoint(sessionEndpoint);
      if (target.kind === "unix" && !fs.existsSync(target.path)) {
        sessionEndpoint = null;
      }
    } catch {
      sessionEndpoint = null;
    }
  }
  const endpoint = envEndpoint ?? sessionEndpoint;
  if (endpoint) {
    return {
      mode: "shared",
      label: "shared session",
      detail: "This Antigravity session is configured to reuse one shared Codex runtime.",
      endpoint
    };
  }

  return {
    mode: "direct",
    label: "direct startup",
    detail: "No shared Codex runtime is active yet. The first review or task command will start one on demand.",
    endpoint: null
  };
}

export async function getCodexAuthStatus(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    return {
      available: false,
      loggedIn: false,
      detail: availability.detail,
      source: "availability",
      authMethod: null,
      verified: null,
      requiresOpenaiAuth: null,
      provider: null
    };
  }

  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, {
      env: options.env,
      reuseExistingBroker: true
    });
    return await getCodexAuthStatusFromClient(client, cwd);
  } catch (error) {
    const rpcCode = /** @type {Error & { rpcCode?: number }} */ (error)?.rpcCode;
    if (rpcCode === BROKER_BUSY_RPC_CODE) {
      await client?.close().catch(() => {});
      client = null;
      try {
        client = await CodexAppServerClient.connect(cwd, {
          env: options.env,
          disableBroker: true
        });
        return await getCodexAuthStatusFromClient(client, cwd);
      } catch (directError) {
        return buildAuthStatus({
          loggedIn: false,
          detail: directError instanceof Error ? directError.message : String(directError),
          source: "app-server"
        });
      }
    }
    return buildAuthStatus({
      loggedIn: false,
      detail: error instanceof Error ? error.message : String(error),
      source: "app-server"
    });
  } finally {
    if (client) {
      await client.close().catch(() => {});
    }
  }
}

/** Sends turn/interrupt through an existing shared app-server broker without spawning a cold process. */
export async function interruptAppServerTurn(cwd, { threadId, turnId }) {
  if (!threadId || !turnId) {
    return {
      attempted: false,
      interrupted: false,
      transport: null,
      detail: "missing threadId or turnId"
    };
  }

  const activeBrokerEndpoint = process.env[BROKER_ENDPOINT_ENV] || loadBrokerSession(cwd)?.endpoint || null;
  if (!activeBrokerEndpoint) {
    return {
      attempted: false,
      interrupted: false,
      transport: null,
      detail: "No active app-server broker session found."
    };
  }

  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, {
      reuseExistingBroker: true,
      allowDirectFallback: false
    });
    await client.request("turn/interrupt", { threadId, turnId }, { timeoutMs: TURN_INTERRUPT_TIMEOUT_MS });
    return {
      attempted: true,
      interrupted: true,
      transport: client.transport,
      detail: `Interrupted ${turnId} on ${threadId}.`
    };
  } catch (error) {
    return {
      attempted: true,
      interrupted: false,
      transport: client?.transport ?? null,
      detail: error instanceof Error ? error.message : String(error)
    };
  } finally {
    await client?.close().catch(() => {});
  }
}

export async function runAppServerReview(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex-setup`.");
  }

  return withAppServer(
    cwd,
    async (client) => {
      emitProgress(options.onProgress, "Starting Codex review thread.", "starting");
      const thread = await startThread(client, cwd, {
        model: options.model,
        sandbox: "read-only",
        ephemeral: true,
        threadName: options.threadName
      });
      const sourceThreadId = thread.thread.id;
      emitProgress(options.onProgress, `Thread ready (${sourceThreadId}).`, "starting", {
        threadId: sourceThreadId
      });
      const delivery = options.delivery ?? "inline";

      const turnState = await captureTurn(
        client,
        sourceThreadId,
        () =>
          client.request("review/start", {
            threadId: sourceThreadId,
            delivery,
            target: options.target
          }),
        {
          onProgress: options.onProgress,
          signal: options.signal ?? null,
          onResponse(response, state) {
            if (response.reviewThreadId) {
              state.threadIds.add(response.reviewThreadId);
              if (delivery === "detached") {
                state.threadId = response.reviewThreadId;
              }
            }
          }
        }
      );

      return {
        status: buildResultStatus(turnState),
        turnStatus: turnState.finalTurn?.status ?? null,
        threadId: turnState.threadId,
        sourceThreadId,
        turnId: turnState.turnId,
        reviewText: turnState.reviewText,
        reasoningSummary: turnState.reasoningSummary,
        turn: turnState.finalTurn,
        error: turnState.error ?? turnState.finalTurn?.error ?? null,
        stderr: cleanCodexStderr(client.stderr)
      };
    },
    { signal: options.signal ?? null }
  );
}

export async function runAppServerTurn(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex-setup`.");
  }

  return withAppServer(
    cwd,
    async (client) => {
      let threadId;
      let unarchivedForResume = false;
      const effectivePersist = options.resumeThreadId
        ? true
        : Boolean(options.persistThread) && options.threadMode !== "ephemeral";
      const knownEphemeralIds = new Set();
      let preTurnHistory = null;
      let archiveObservedAt = null;

      const restoreArchiveOnFailure = async (err) => {
        if (!unarchivedForResume) {
          return;
        }
        const targetThreadId = threadId ?? options.resumeThreadId;
        if (!targetThreadId) {
          return;
        }
        const attachArchiveOutcome = (outcome, observedAt = new Date().toISOString()) => {
          if (err && typeof err === "object") {
            err.threadArchived = outcome;
            err.threadId = targetThreadId;
            if (observedAt) {
              err.threadArchiveObservedAt = observedAt;
            }
          }
        };
        if (client.closing || client.exitResolved || !preTurnHistory) {
          attachArchiveOutcome(false, archiveObservedAt);
          return;
        }
        try {
          const readResponse = await client.request(
            "thread/read",
            { threadId: targetThreadId, includeTurns: true },
            { timeoutMs: THREAD_FINALIZE_TIMEOUT_MS }
          );
          if (
            !isThreadConfirmedIdle(readResponse?.thread) ||
            !sameHistoryIdentity(captureHistoryIdentity(readResponse?.thread), preTurnHistory)
          ) {
            attachArchiveOutcome(false, archiveObservedAt);
            return;
          }
        } catch {
          attachArchiveOutcome(false, archiveObservedAt);
          return;
        }
        const restored = await archiveThreadBestEffort(client, targetThreadId);
        if (restored.threadArchived === true || restored.threadArchived === "unknown") {
          attachArchiveOutcome(restored.threadArchived, new Date().toISOString());
        } else {
          attachArchiveOutcome(false, archiveObservedAt);
        }
      };

      if (options.resumeThreadId) {
        emitProgress(options.onProgress, `Resuming thread ${options.resumeThreadId}.`, "starting");
        let response;
        try {
          response = await resumeThread(client, options.resumeThreadId, cwd, {
            model: options.model,
            sandbox: options.sandbox,
            ephemeral: false
          });
        } catch (error) {
          if (!isArchivedThreadError(error)) {
            throw error;
          }
          try {
            await client.request(
              "thread/unarchive",
              { threadId: options.resumeThreadId },
              { timeoutMs: THREAD_FINALIZE_TIMEOUT_MS }
            );
          } catch (unarchiveError) {
            const isTimeout =
              unarchiveError?.code === "ETIMEDOUT" ||
              /\btimed out\b/i.test(String(unarchiveError?.message ?? ""));
            if (isTimeout && unarchiveError && typeof unarchiveError === "object") {
              unarchiveError.threadId = options.resumeThreadId;
              unarchiveError.threadArchived = "unknown";
              unarchiveError.threadArchiveObservedAt = new Date().toISOString();
            }
            throw unarchiveError;
          }
          unarchivedForResume = true;
          archiveObservedAt = new Date().toISOString();
          emitProgress(options.onProgress, `Unarchived thread ${options.resumeThreadId}.`, "starting", {
            threadId: options.resumeThreadId,
            threadArchived: false,
            threadArchiveObservedAt: archiveObservedAt
          });
          try {
            const snapshot = await client.request(
              "thread/read",
              { threadId: options.resumeThreadId, includeTurns: true },
              { timeoutMs: THREAD_FINALIZE_TIMEOUT_MS }
            );
            preTurnHistory = captureHistoryIdentity(snapshot?.thread);
          } catch {
            preTurnHistory = null;
          }
          try {
            response = await resumeThread(client, options.resumeThreadId, cwd, {
              model: options.model,
              sandbox: options.sandbox,
              ephemeral: false
            });
          } catch (retryError) {
            await restoreArchiveOnFailure(retryError);
            throw retryError;
          }
        }
        threadId = response.thread.id;
        const resumeHistory = captureHistoryIdentity(response.thread);
        if (preTurnHistory && resumeHistory && !sameHistoryIdentity(preTurnHistory, resumeHistory)) {
          preTurnHistory = null;
        } else if (!preTurnHistory && resumeHistory) {
          preTurnHistory = resumeHistory;
        }
        if (response.thread?.ephemeral === true) {
          const ephemeralError = new Error(`Cannot resume ephemeral Codex thread ${threadId}.`);
          await restoreArchiveOnFailure(ephemeralError);
          throw ephemeralError;
        }
        const hasActiveTurn =
          response.thread?.status?.type === "active" ||
          (Array.isArray(response.thread?.turns) && response.thread.turns.some((turn) => turn?.status === "inProgress"));
        if (hasActiveTurn) {
          // Never re-archive a thread with an active turn, since thread/archive shuts down loaded threads.
          const activeError = /** @type {Error & { threadId?: string, threadArchived?: boolean, threadArchiveObservedAt?: string | null }} */ (
            new Error(
              `Codex thread ${threadId} has an active turn. Wait for the turn to finish or cancel it before resuming the thread.`
            )
          );
          if (unarchivedForResume) {
            activeError.threadId = threadId;
            activeError.threadArchived = false;
            activeError.threadArchiveObservedAt = archiveObservedAt;
          }
          throw activeError;
        }
      } else {
        emitProgress(options.onProgress, "Starting Codex task thread.", "starting");
        const response = await startThread(client, cwd, {
          model: options.model,
          sandbox: options.sandbox,
          ephemeral: effectivePersist ? false : true,
          threadName: effectivePersist ? options.threadName : options.threadName ?? null
        });
        threadId = response.thread.id;
        if (effectivePersist) {
          archiveObservedAt = new Date().toISOString();
        } else if (threadId) {
          knownEphemeralIds.add(threadId);
        }
      }

      emitProgress(
        options.onProgress,
        effectivePersist ? `Thread ready (${threadId}).` : "Ephemeral thread ready.",
        "starting",
        { threadId }
      );

      const prompt = options.prompt?.trim() || options.defaultPrompt || "";
      if (!prompt) {
        const missingPromptError = new Error("A prompt is required for this Codex run.");
        await restoreArchiveOnFailure(missingPromptError);
        throw missingPromptError;
      }

      let turnStartDispatched = false;
      let turnStarted = false;
      let turnStartRejected = false;
      let turnState;
      try {
        turnState = await captureTurn(
          client,
          threadId,
          async () => {
            turnStartDispatched = true;
            try {
              const startResponse = await client.request("turn/start", {
                threadId,
                input: buildTurnInput(prompt),
                model: options.model ?? null,
                effort: options.effort ?? null,
                sandboxPolicy: options.sandboxPolicy ?? buildTurnSandboxPolicy(options.sandbox ?? "read-only", cwd),
                outputSchema: options.outputSchema ?? null
              });
              turnStarted = true;
              return startResponse;
            } catch (startError) {
              turnStartRejected = true;
              throw startError;
            }
          },
          {
            onProgress: options.onProgress,
            signal: options.signal ?? null,
            ephemeral: !effectivePersist,
            threadIds: !effectivePersist ? knownEphemeralIds : undefined
          }
        );
      } catch (error) {
        if (!turnStarted && (!turnStartDispatched || turnStartRejected)) {
          await restoreArchiveOnFailure(error);
        } else if (unarchivedForResume && error && typeof error === "object") {
          const taggedError = /** @type {Error & { threadId?: string, threadArchived?: boolean, threadArchiveObservedAt?: string | null }} */ (error);
          taggedError.threadId = threadId ?? options.resumeThreadId;
          taggedError.threadArchived = false;
          if (archiveObservedAt) {
            taggedError.threadArchiveObservedAt = archiveObservedAt;
          }
        }
        if (!effectivePersist && knownEphemeralIds.size > 0 && error instanceof Error && typeof error.message === "string") {
          error.message = sanitizeEphemeralText(error.message, knownEphemeralIds);
        }
        throw error;
      }

      const ephemeralIds = !effectivePersist ? new Set([threadId, ...knownEphemeralIds, ...turnState.threadIds]) : null;
      const rawTurnError = turnState.error ?? turnState.finalTurn?.error ?? null;
      const safeTurnError =
        ephemeralIds &&
        rawTurnError &&
        typeof rawTurnError === "object" &&
        "message" in rawTurnError &&
        typeof rawTurnError.message === "string"
          ? { ...rawTurnError, message: sanitizeEphemeralText(rawTurnError.message, ephemeralIds) }
          : rawTurnError;
      const rawStderr = cleanCodexStderr(client.stderr);
      const safeStderr = ephemeralIds ? sanitizeEphemeralText(rawStderr, ephemeralIds) : rawStderr;
      const safeFinalMessage = ephemeralIds
        ? sanitizeEphemeralText(turnState.lastAgentMessage, ephemeralIds)
        : turnState.lastAgentMessage;
      const safeReasoningSummary = ephemeralIds
        ? turnState.reasoningSummary.map((section) => sanitizeEphemeralText(section, ephemeralIds))
        : turnState.reasoningSummary;

      const preFinalResult = {
        status: buildResultStatus(turnState),
        turnStatus: turnState.finalTurn?.status ?? null,
        threadId,
        turnId: turnState.turnId,
        ...(unarchivedForResume ? { threadArchived: false, threadArchiveObservedAt: archiveObservedAt } : {}),
        finalMessage: safeFinalMessage,
        reasoningSummary: safeReasoningSummary,
        turn: turnState.finalTurn,
        error: safeTurnError,
        stderr: safeStderr,
        fileChanges: turnState.fileChanges,
        touchedFiles: collectTouchedFiles(turnState.fileChanges),
        commandExecutions: turnState.commandExecutions
      };

      let turnCompletionAccepted = true;
      try {
        const accepted = options.onTurnCompleted?.(preFinalResult);
        if (accepted === false) {
          turnCompletionAccepted = false;
        }
      } catch {
        // Never allow post-turn bookkeeping errors to trigger a transport retry of a completed turn.
      }

      const skipFinalization =
        !effectivePersist ||
        !turnCompletionAccepted ||
        turnState.finalTurn?.status === "interrupted" ||
        Boolean(options.signal?.aborted);
      const finalization = skipFinalization
        ? { markedRead: false, threadArchived: undefined, archiveSkipped: false, archiveObservedAt: null }
        : await finalizeDurableThread(client, threadId, options.threadMode ?? null, {
            turnId: turnState.turnId,
            inferred: Boolean(turnState.inferred),
            turnStatus: turnState.finalTurn?.status ?? null
          });

      let resolvedThreadArchived;
      let resolvedArchiveObservedAt = null;
      if (finalization.archiveObservedAt) {
        resolvedThreadArchived = finalization.threadArchived;
        resolvedArchiveObservedAt = finalization.archiveObservedAt;
      } else if (finalization.archiveSkipped) {
        if (unarchivedForResume || !options.resumeThreadId) {
          resolvedThreadArchived = false;
          resolvedArchiveObservedAt = archiveObservedAt;
        }
      } else if (effectivePersist && (!options.resumeThreadId || unarchivedForResume)) {
        resolvedThreadArchived = false;
        resolvedArchiveObservedAt = archiveObservedAt;
      }

      return {
        ...preFinalResult,
        threadArchived: resolvedThreadArchived,
        ...(resolvedArchiveObservedAt ? { threadArchiveObservedAt: resolvedArchiveObservedAt } : {}),
        markedRead: finalization.markedRead
      };
    },
    { signal: options.signal ?? null }
  );
}

export async function findLatestTaskThread(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex-setup`.");
  }

  return withAppServer(cwd, async (client) => {
    const activeResponse = await client.request("thread/list", {
      cwd,
      limit: 20,
      sortKey: "updated_at",
      sourceKinds: ["appServer"],
      searchTerm: TASK_THREAD_PREFIX
    });
    let archivedThreads = [];
    try {
      const archivedResponse = await client.request("thread/list", {
        cwd,
        limit: 20,
        sortKey: "updated_at",
        sourceKinds: ["appServer"],
        archived: true,
        searchTerm: TASK_THREAD_PREFIX
      });
      archivedThreads = Array.isArray(archivedResponse?.data) ? archivedResponse.data : [];
    } catch (error) {
      if (!isUnsupportedArchivedFilterError(error)) {
        throw error;
      }
      archivedThreads = [];
    }

    const candidates = [...(activeResponse?.data ?? []), ...archivedThreads]
      .filter((thread) => typeof thread.name === "string" && thread.name.startsWith(TASK_THREAD_PREFIX))
      .sort((left, right) => (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0));

    return candidates[0] ?? null;
  });
}

export function buildPersistentTaskThreadName(prompt) {
  return buildTaskThreadName(prompt);
}

export function parseStructuredOutput(rawOutput, fallback = {}) {
  if (!rawOutput) {
    return {
      parsed: null,
      parseError: fallback.failureMessage || "Codex did not return a final structured message.",
      rawOutput: rawOutput ?? "",
      ...fallback
    };
  }

  try {
    return {
      parsed: JSON.parse(rawOutput),
      parseError: null,
      rawOutput,
      ...fallback
    };
  } catch (error) {
    return {
      parsed: null,
      parseError: error.message,
      rawOutput,
      ...fallback
    };
  }
}

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}

export { DEFAULT_CONTINUE_PROMPT, TASK_THREAD_PREFIX };
