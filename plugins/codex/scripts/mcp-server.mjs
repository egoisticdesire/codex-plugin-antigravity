#!/usr/bin/env node
// Modified from openai/codex-plugin-cc for Google Antigravity.

import fs from "node:fs";
import process from "node:process";

import {
  clearBrokerSessionIfMatching,
  loadBrokerSession,
  sendBrokerShutdown,
  teardownBrokerSession,
  withBrokerLock
} from "./lib/broker-lifecycle.mjs";
import {
  assertExistingWorkspaceCwd,
  cancelJob,
  getResult,
  getResumeCandidate,
  getStatus,
  REASONING_EFFORT_LEVELS,
  reconcileStaleJobs,
  resolveCommandCwd,
  runReview,
  runSetup,
  runTask,
  THREAD_MODES
} from "./lib/companion-service.mjs";
import { terminateProcessTree } from "./lib/process.mjs";
import { listJobs } from "./lib/state.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const PLUGIN_MANIFEST_URL = new URL("../plugin.json", import.meta.url);
const PLUGIN_MANIFEST = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_URL, "utf8"));

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([DEFAULT_PROTOCOL_VERSION, "2024-11-05"]);
const BROKER_WORKSPACE_TOOLS = new Set(["codex_review", "codex_adversarial_review", "codex_task"]);
const SERVER_NAME = "codex-companion";
const PROGRESS_HEARTBEAT_INTERVAL_MS = 15_000;
const JSONRPC_PARSE_ERROR = -32700;
const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_INTERNAL_ERROR = -32603;

const REASONING_EFFORT_ENUM = [...REASONING_EFFORT_LEVELS];
const THREAD_MODE_ENUM = [...THREAD_MODES];
const REVIEW_SCOPE_ENUM = ["auto", "working-tree", "branch"];

const TOOL_DEFINITIONS = [
  {
    name: "codex_setup",
    description:
      "Check whether the local Codex CLI and authentication are ready, configure the default task thread mode, or toggle the stop-time review gate.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        cwd: {
          type: "string",
          description: "Workspace or repository path to inspect and configure."
        },
        enableReviewGate: {
          type: "boolean",
          description: "Enable the stop-time Codex review gate for this workspace."
        },
        disableReviewGate: {
          type: "boolean",
          description: "Disable the stop-time Codex review gate for this workspace."
        },
        threadMode: {
          type: "string",
          enum: THREAD_MODE_ENUM,
          description:
            "Set the default task thread mode for all workspaces. Use `mark-read` to mark saved threads read after the turn, `unread` to leave read state to Codex, `archive` to archive saved threads after the turn, or `ephemeral` to skip saving the thread. The initial default is `mark-read`."
        }
      }
    }
  },
  {
    name: "codex_review",
    description:
      "Run a read-only native Codex code review against local working-tree changes or a base branch.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the Git repository to review."
        },
        base: {
          type: "string",
          description: "Base git ref for branch diff review (for example main)."
        },
        scope: {
          type: "string",
          enum: REVIEW_SCOPE_ENUM,
          description: "Review target scope: auto, working-tree, or branch."
        },
        model: {
          type: "string",
          description: "Optional Codex model override."
        },
        background: {
          type: "boolean",
          description: "When true, queue the review in a detached worker and return its job ID."
        },
        sessionId: {
          type: "string",
          description: "Optional caller session ID used to group jobs."
        }
      }
    }
  },
  {
    name: "codex_adversarial_review",
    description:
      "Run a steerable read-only adversarial Codex review that challenges design choices, tradeoffs, assumptions, and edge cases.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the Git repository to review."
        },
        base: {
          type: "string",
          description: "Base git ref for branch diff review (for example main)."
        },
        scope: {
          type: "string",
          enum: REVIEW_SCOPE_ENUM,
          description: "Review target scope: auto, working-tree, or branch."
        },
        focus: {
          type: "string",
          description: "Optional challenge focus areas or design questions."
        },
        model: {
          type: "string",
          description: "Optional Codex model override."
        },
        background: {
          type: "boolean",
          description: "When true, queue the adversarial review in a detached worker and return its job ID."
        },
        sessionId: {
          type: "string",
          description: "Optional caller session ID used to group jobs."
        }
      }
    }
  },
  {
    name: "codex_task",
    description:
      "Run a Codex task, consultation, diagnosis, audit, or implementation pass. Defaults to read-only unless write=true.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the workspace or repository root."
        },
        prompt: {
          type: "string",
          description: "Instructions for Codex."
        },
        write: {
          type: "boolean",
          default: false,
          description: "Allow Codex to edit workspace files (workspace-write sandbox). Defaults to false (read-only)."
        },
        model: {
          type: "string",
          description: "Optional model override (for example gpt-5.4, gpt-5.4-mini, or spark)."
        },
        effort: {
          type: "string",
          enum: REASONING_EFFORT_ENUM,
          description: "Optional reasoning effort level."
        },
        threadMode: {
          type: "string",
          enum: THREAD_MODE_ENUM,
          description:
            "Override the default thread mode for this run. Use `mark-read`, `unread`, `archive`, or `ephemeral`. An ephemeral run starts a new thread that cannot be resumed."
        },
        threadId: {
          type: "string",
          description: "ID of the Codex thread to resume. When set, bypasses automatic session lookup."
        },
        resumeLast: {
          type: "boolean",
          description: "Resume the latest persisted Codex task thread in this workspace/session."
        },
        fresh: {
          type: "boolean",
          description: "Force starting a fresh Codex thread."
        },
        background: {
          type: "boolean",
          description: "When true, queue the task in a detached worker and return its job ID."
        },
        sessionId: {
          type: "string",
          description: "Optional caller session ID used to isolate resumable tasks."
        }
      }
    }
  },
  {
    name: "codex_resume_candidate",
    description:
      "Check whether there is a recent resumable Codex task thread in the current workspace or session.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the workspace or repository root."
        },
        sessionId: {
          type: "string",
          description: "Optional caller session ID."
        }
      }
    }
  },
  {
    name: "codex_status",
    description:
      "Show active and recent Codex jobs for a workspace, or inspect/wait on a specific job ID.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the workspace or repository root."
        },
        jobId: {
          type: "string",
          description: "Optional job ID or unique prefix."
        },
        all: {
          type: "boolean",
          description: "Include older finished jobs beyond the default limit."
        },
        wait: {
          type: "boolean",
          description: "Wait for the specified jobId to complete before returning."
        },
        timeoutMs: {
          type: "number",
          description: "Maximum time in milliseconds to wait when wait=true."
        },
        sessionId: {
          type: "string",
          description: "Optional caller session ID."
        }
      }
    }
  },
  {
    name: "codex_result",
    description:
      "Retrieve the stored final output and Codex session ID for a finished Codex job.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the workspace or repository root."
        },
        jobId: {
          type: "string",
          description: "Optional job ID or unique prefix. Defaults to the latest finished job."
        },
        sessionId: {
          type: "string",
          description: "Optional caller session ID."
        }
      }
    }
  },
  {
    name: "codex_cancel",
    description:
      "Cancel an active background Codex job and interrupt its app-server turn if running.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the workspace or repository root."
        },
        jobId: {
          type: "string",
          description: "Optional active job ID or unique prefix."
        },
        sessionId: {
          type: "string",
          description: "Optional caller session ID."
        }
      }
    }
  }
];

const TOOL_BY_NAME = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

/** Writes a JSON-RPC message to stdout using newline-delimited framing. */
function writeJsonRpc(message) {
  if (process.stdout.writableEnded) {
    return;
  }
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** Sends a JSON-RPC error response. */
function sendError(id, code, message, data = undefined) {
  const error = data === undefined ? { code, message } : { code, message, data };
  writeJsonRpc({ jsonrpc: "2.0", id, error });
}

/** Logs diagnostic messages to stderr without interfering with stdout JSON-RPC framing. */
function logDiagnostic(message) {
  process.stderr.write(`[codex-mcp] ${message}\n`);
}

/** Validates tool call arguments against the tool's JSON Schema before execution. */
function validateToolArguments(tool, rawArgs) {
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error(`Arguments for tool "${tool.name}" must be a JSON object.`);
  }

  const schema = tool.inputSchema;
  const allowedProps = schema.properties ?? {};
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!Object.prototype.hasOwnProperty.call(allowedProps, key)) {
        throw new Error(`Unknown argument "${key}" for tool "${tool.name}".`);
      }
    }
  }

  for (const requiredKey of schema.required ?? []) {
    const val = args[requiredKey];
    if (val === undefined || val === null || (allowedProps[requiredKey]?.type === "string" && String(val).trim() === "")) {
      throw new Error(`Missing required argument "${requiredKey}" for tool "${tool.name}".`);
    }
  }

  for (const [key, propSchema] of Object.entries(allowedProps)) {
    const value = args[key];
    if (value === undefined) {
      continue;
    }
    if (propSchema.type === "string" && typeof value !== "string") {
      throw new Error(`Argument "${key}" for tool "${tool.name}" must be a string.`);
    }
    if (propSchema.type === "boolean" && typeof value !== "boolean") {
      throw new Error(`Argument "${key}" for tool "${tool.name}" must be a boolean.`);
    }
    if (propSchema.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new Error(`Argument "${key}" for tool "${tool.name}" must be a finite number.`);
    }
    if (propSchema.enum && !propSchema.enum.includes(value)) {
      throw new Error(
        `Argument "${key}" for tool "${tool.name}" must be one of: ${propSchema.enum.join(", ")}.`
      );
    }
  }

  return args;
}

/** Appends compact thread and modified-file metadata to the codex_task response text. */
function formatTaskToolText(result) {
  const baseText = result.rendered.trimEnd();
  const isEphemeral = result.threadMode === "ephemeral";
  const archiveState = result.threadArchived ?? result.payload?.threadArchived;
  const footer = [];

  if (result.threadId && !isEphemeral) {
    footer.push(`Codex session ID: ${result.threadId}`);
    if (result.resumable !== false && archiveState === true) {
      footer.push(`Resume with the plugin: /codex-rescue --thread-id ${result.threadId}`);
      footer.push(`Unarchive in Codex before running: codex resume ${result.threadId}`);
    } else if (result.resumable !== false && archiveState === "unknown") {
      footer.push("Archive status: unknown (archive request did not confirm completion)");
      footer.push(`Resume with the plugin: /codex-rescue --thread-id ${result.threadId}`);
      footer.push(`If archived in Codex, unarchive it before running: codex resume ${result.threadId}`);
    }
  }
  if (result.jobId) {
    footer.push(`Job ID: ${result.jobId}`);
  }
  if (Array.isArray(result.touchedFiles) && result.touchedFiles.length > 0) {
    footer.push(`Touched files: ${result.touchedFiles.join(", ")}`);
  }

  if (footer.length === 0) {
    return result.rendered;
  }
  return `${baseText}\n\n---\n${footer.join("\n")}\n`;
}

/** Creates a progress reporter with periodic heartbeats for long-running MCP tool calls. */
function createMcpProgressSession(progressToken) {
  if (progressToken === undefined || progressToken === null) {
    return {
      onProgress: null,
      stop: () => {}
    };
  }

  let progressCount = 0;
  let stopped = false;

  function sendProgress(message) {
    if (stopped || !message) {
      return;
    }
    progressCount += 1;
    writeJsonRpc({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: {
        progressToken,
        progress: progressCount,
        message
      }
    });
  }

  const timer = setInterval(() => {
    sendProgress("Codex execution in progress...");
  }, PROGRESS_HEARTBEAT_INTERVAL_MS);
  timer.unref?.();

  return {
    onProgress(event) {
      const message =
        typeof event === "string" ? event.trim() : String(event?.message ?? "").trim();
      if (message) {
        sendProgress(message);
      }
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    }
  };
}

/** Starts the MCP server request loop over stdio. */
function startServer() {
  const trackedWorkspaceCwds = new Set();
  const activeCalls = new Set();
  const inFlightRequests = new Map();
  let stdinEnded = false;
  let shuttingDown = false;
  let lineBuffer = "";

  function trackWorkspace(rawCwd) {
    trackedWorkspaceCwds.add(resolveWorkspaceRoot(resolveCommandCwd(rawCwd)));
  }

  function isValidJsonRpcId(id) {
    return typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
  }

  function buildRequestKey(id) {
    return `${typeof id}:${String(id)}`;
  }

  function abortInFlightEntry(entry) {
    if (!entry || entry.cancelled) {
      return;
    }
    entry.cancelled = true;
    entry.controller.abort();
  }

  /** Dispatches a single MCP tool invocation and formats its response. */
  async function executeTool(toolName, args, progressToken, cancellationState = null) {
    if (args.cwd !== undefined) {
      assertExistingWorkspaceCwd(resolveCommandCwd(args.cwd));
    }
    if (BROKER_WORKSPACE_TOOLS.has(toolName)) {
      trackWorkspace(args.cwd);
    }
    const progressSession = createMcpProgressSession(progressToken);
    const forwardProgress = (event) => {
      if (!cancellationState?.cancelled) {
        progressSession.onProgress?.(event);
      }
    };

    try {
      switch (toolName) {
        case "codex_setup": {
          const result = await runSetup({
            cwd: args.cwd,
            enableReviewGate: Boolean(args.enableReviewGate),
            disableReviewGate: Boolean(args.disableReviewGate),
            threadMode: args.threadMode ?? null
          });
          return {
            content: [{ type: "text", text: result.rendered }],
            isError: false
          };
        }

        case "codex_review": {
          const result = await runReview({
            cwd: args.cwd,
            base: args.base ?? null,
            scope: args.scope ?? null,
            model: args.model ?? null,
            reviewName: "Review",
            background: Boolean(args.background),
            inProcess: !args.background,
            signal: cancellationState?.controller.signal ?? null,
            sessionId: args.sessionId ?? null,
            onProgress: forwardProgress,
            logProgressToStderr: false
          });
          return {
            content: [{ type: "text", text: result.rendered }],
            isError: typeof result.exitStatus === "number" && result.exitStatus !== 0
          };
        }

        case "codex_adversarial_review": {
          const result = await runReview({
            cwd: args.cwd,
            base: args.base ?? null,
            scope: args.scope ?? null,
            model: args.model ?? null,
            focusText: args.focus ?? "",
            reviewName: "Adversarial Review",
            background: Boolean(args.background),
            inProcess: !args.background,
            signal: cancellationState?.controller.signal ?? null,
            sessionId: args.sessionId ?? null,
            onProgress: forwardProgress,
            logProgressToStderr: false
          });
          return {
            content: [{ type: "text", text: result.rendered }],
            isError: typeof result.exitStatus === "number" && result.exitStatus !== 0
          };
        }

        case "codex_task": {
          const result = await runTask({
            cwd: args.cwd,
            prompt: args.prompt ?? "",
            write: Boolean(args.write),
            model: args.model ?? null,
            effort: args.effort ?? null,
            threadMode: args.threadMode ?? null,
            threadId: args.threadId ?? null,
            resumeLast: Boolean(args.resumeLast),
            fresh: Boolean(args.fresh),
            background: Boolean(args.background),
            inProcess: !args.background,
            signal: cancellationState?.controller.signal ?? null,
            sessionId: args.sessionId ?? null,
            errorSurface: "mcp",
            onProgress: forwardProgress,
            logProgressToStderr: false
          });
          const text = args.background ? result.rendered : formatTaskToolText(result);
          return {
            content: [{ type: "text", text }],
            isError: typeof result.exitStatus === "number" && result.exitStatus !== 0
          };
        }

        case "codex_resume_candidate": {
          const result = getResumeCandidate({
            cwd: args.cwd,
            sessionId: args.sessionId ?? null
          });
          return {
            content: [
              {
                type: "text",
                text: `${result.rendered}\n${JSON.stringify(result.payload, null, 2)}\n`
              }
            ],
            isError: false
          };
        }

        case "codex_status": {
          const result = await getStatus({
            cwd: args.cwd,
            jobId: args.jobId ?? "",
            all: Boolean(args.all),
            wait: Boolean(args.wait),
            timeoutMs: args.timeoutMs ?? null,
            signal: cancellationState?.controller.signal ?? null,
            sessionId: args.sessionId ?? null
          });
          return {
            content: [{ type: "text", text: result.rendered }],
            isError: false
          };
        }

        case "codex_result": {
          const result = getResult({
            cwd: args.cwd,
            jobId: args.jobId ?? "",
            sessionId: args.sessionId ?? null
          });
          return {
            content: [{ type: "text", text: result.rendered }],
            isError: result.payload?.job?.status === "failed"
          };
        }

        case "codex_cancel": {
          const result = await cancelJob({
            cwd: args.cwd,
            jobId: args.jobId ?? "",
            sessionId: args.sessionId ?? null
          });
          return {
            content: [{ type: "text", text: result.rendered }],
            isError: false
          };
        }

        default:
          throw new Error(`Unknown tool: ${toolName}`);
      }
    } finally {
      progressSession.stop();
    }
  }

  /** Gracefully stops active Codex brokers for workspaces with no active background jobs. */
  async function shutdownBrokers() {
    for (const workspaceRoot of trackedWorkspaceCwds) {
      let hasActiveJobs = false;
      try {
        reconcileStaleJobs(workspaceRoot);
        hasActiveJobs = listJobs(workspaceRoot).some((job) => job.status === "queued" || job.status === "running");
      } catch {
        hasActiveJobs = false;
      }
      if (hasActiveJobs) {
        continue;
      }
      await withBrokerLock(workspaceRoot, async () => {
        reconcileStaleJobs(workspaceRoot);
        let lockedActiveJobs = false;
        try {
          lockedActiveJobs = listJobs(workspaceRoot).some((job) => job.status === "queued" || job.status === "running");
        } catch {
          lockedActiveJobs = false;
        }
        if (lockedActiveJobs) {
          return;
        }
        const session = loadBrokerSession(workspaceRoot);
        if (!session) {
          return;
        }
        let permissionDenied = false;
        let forceKillWindows = false;
        if (session.endpoint) {
          const shutdownOutcome = await sendBrokerShutdown(session.endpoint).catch(() => ({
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
          endpoint: session.endpoint ?? null,
          pidFile: session.pidFile ?? null,
          logFile: session.logFile ?? null,
          sessionDir: session.sessionDir ?? null,
          pid: session.pid ?? null,
          pidStartTime: session.pidStartTime ?? null,
          killProcess: terminateProcessTree,
          forceKill: forceKillWindows
        });
        clearBrokerSessionIfMatching(workspaceRoot, session.endpoint);
      }).catch(() => {});
    }
  }

  async function shutdownAndExit(code = 0) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    for (const entry of inFlightRequests.values()) {
      abortInFlightEntry(entry);
    }
    if (activeCalls.size > 0) {
      await Promise.race([
        Promise.allSettled([...activeCalls]),
        new Promise((resolve) => {
          const timer = setTimeout(resolve, 1500);
          timer.unref?.();
        })
      ]);
    }
    await shutdownBrokers().catch((error) => {
      logDiagnostic(`Failed to shut down broker cleanly: ${error instanceof Error ? error.message : String(error)}`);
    });
    await new Promise((resolve) => {
      if (process.stdout.writableEnded) {
        resolve();
        return;
      }
      process.stdout.write("", () => resolve());
    });
    process.exit(code);
  }

  async function waitAndShutdownIfStdinEnded() {
    if (!stdinEnded || activeCalls.size > 0 || shuttingDown) {
      return;
    }
    await shutdownAndExit(0);
  }

  /** Handles a single decoded JSON-RPC request or notification and passes any response envelope to reply. */
  async function handleSingleMessage(message, reply = writeJsonRpc, { inBatch = false } = {}) {
    const replyResult = (id, result) => {
      reply({ jsonrpc: "2.0", id, result });
    };
    const replyError = (id, code, errorMessage, data = undefined) => {
      const error = data === undefined ? { code, message: errorMessage } : { code, message: errorMessage, data };
      reply({ jsonrpc: "2.0", id, error });
    };

    if (!message || typeof message !== "object" || Array.isArray(message)) {
      replyError(null, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC request.");
      return;
    }

    const safeErrorId = isValidJsonRpcId(message.id) ? message.id : null;
    if (message.jsonrpc !== "2.0") {
      replyError(safeErrorId, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC version.");
      return;
    }

    if (message.id !== undefined && !isValidJsonRpcId(message.id)) {
      replyError(null, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC request id.");
      return;
    }

    const hasId = message.id !== undefined;
    const method = message.method;
    if (typeof method !== "string") {
      replyError(hasId ? message.id : null, JSONRPC_INVALID_REQUEST, "Missing JSON-RPC method.");
      return;
    }

    if (
      message.params !== undefined &&
      (message.params === null || typeof message.params !== "object" || Array.isArray(message.params))
    ) {
      if (hasId) {
        replyError(message.id, JSONRPC_INVALID_PARAMS, "Invalid JSON-RPC params.");
      }
      return;
    }

    // Notifications without an id do not expect a response.
    if (!hasId) {
      if (method === "notifications/cancelled") {
        const rawRequestId = message.params?.requestId;
        if (isValidJsonRpcId(rawRequestId)) {
          abortInFlightEntry(inFlightRequests.get(buildRequestKey(rawRequestId)));
        }
      }
      return;
    }

    switch (method) {
      case "initialize": {
        if (inBatch) {
          replyError(message.id, JSONRPC_INVALID_REQUEST, "Batching initialize requests is not allowed.");
          return;
        }
        const params = message.params;
        if (
          !params ||
          typeof params !== "object" ||
          Array.isArray(params) ||
          typeof params.protocolVersion !== "string" ||
          !params.protocolVersion.trim() ||
          !params.clientInfo ||
          typeof params.clientInfo !== "object" ||
          Array.isArray(params.clientInfo)
        ) {
          replyError(
            message.id,
            JSONRPC_INVALID_PARAMS,
            "initialize requires non-empty string protocolVersion and object clientInfo."
          );
          return;
        }
        const requestedVersion = params.protocolVersion.trim();
        const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
          ? requestedVersion
          : DEFAULT_PROTOCOL_VERSION;
        replyResult(message.id, {
          protocolVersion: negotiatedVersion,
          capabilities: {
            tools: {}
          },
          serverInfo: {
            name: SERVER_NAME,
            version: PLUGIN_MANIFEST.version ?? "1.0.6"
          }
        });
        return;
      }

      case "ping":
        replyResult(message.id, {});
        return;

      case "tools/list":
        replyResult(message.id, { tools: TOOL_DEFINITIONS });
        return;

      case "tools/call": {
        const params = message.params;
        if (!params || typeof params !== "object" || typeof params.name !== "string") {
          replyError(message.id, JSONRPC_INVALID_PARAMS, "Missing tool name in tools/call.");
          return;
        }

        const tool = TOOL_BY_NAME.get(params.name);
        if (!tool) {
          replyError(message.id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${params.name}`);
          return;
        }

        let validatedArgs;
        try {
          validatedArgs = validateToolArguments(tool, params.arguments);
        } catch (validationError) {
          const text = validationError instanceof Error ? validationError.message : String(validationError);
          replyResult(message.id, {
            content: [{ type: "text", text }],
            isError: true
          });
          return;
        }

        const requestKey = buildRequestKey(message.id);
        const cancellationState = {
          controller: new AbortController(),
          cancelled: false
        };
        inFlightRequests.set(requestKey, cancellationState);

        try {
          const toolResult = await executeTool(
            tool.name,
            validatedArgs,
            params._meta?.progressToken,
            cancellationState
          );
          if (!cancellationState.cancelled) {
            replyResult(message.id, toolResult);
          }
        } catch (error) {
          if (!cancellationState.cancelled) {
            const text = error instanceof Error ? error.message : String(error);
            replyResult(message.id, {
              content: [{ type: "text", text }],
              isError: true
            });
          }
        } finally {
          inFlightRequests.delete(requestKey);
        }
        return;
      }

      default:
        replyError(message.id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  /** Handles single JSON-RPC payloads as well as JSON-RPC 2.0 batch arrays. */
  async function handleMessage(payload) {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        sendError(null, JSONRPC_INVALID_REQUEST, "Invalid JSON-RPC request.");
        return;
      }
      const batchResponses = [];
      await Promise.all(
        payload.map(async (item) => {
          try {
            await handleSingleMessage(
              item,
              (envelope) => {
                batchResponses.push(envelope);
              },
              { inBatch: true }
            );
          } catch (error) {
            const text = error instanceof Error ? error.message : String(error);
            logDiagnostic(`Unhandled message error: ${text}`);
            if (item && typeof item === "object" && isValidJsonRpcId(item.id)) {
              batchResponses.push({
                jsonrpc: "2.0",
                id: item.id,
                error: { code: JSONRPC_INTERNAL_ERROR, message: text }
              });
            }
          }
        })
      );
      if (batchResponses.length > 0) {
        writeJsonRpc(batchResponses);
      }
      return;
    }

    await handleSingleMessage(payload, writeJsonRpc);
  }

  function dispatchLine(line) {
    const trimmed = line.replace(/\r$/, "").trim();
    if (!trimmed) {
      return;
    }

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch (error) {
      sendError(
        null,
        JSONRPC_PARSE_ERROR,
        `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`
      );
      return;
    }

    const callPromise = handleMessage(message)
      .catch((error) => {
        const text = error instanceof Error ? error.message : String(error);
        logDiagnostic(`Unhandled message error: ${text}`);
        if (!Array.isArray(message) && message?.id !== undefined && isValidJsonRpcId(message.id)) {
          sendError(message.id, JSONRPC_INTERNAL_ERROR, text);
        }
      })
      .finally(() => {
        activeCalls.delete(callPromise);
        void waitAndShutdownIfStdinEnded();
      });

    activeCalls.add(callPromise);
  }

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    lineBuffer += chunk;
    let newlineIndex = lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = lineBuffer.slice(0, newlineIndex);
      lineBuffer = lineBuffer.slice(newlineIndex + 1);
      dispatchLine(line);
      newlineIndex = lineBuffer.indexOf("\n");
    }
  });

  process.stdin.on("end", () => {
    if (lineBuffer.trim()) {
      dispatchLine(lineBuffer);
      lineBuffer = "";
    }
    stdinEnded = true;
    void waitAndShutdownIfStdinEnded();
  });

  process.on("SIGTERM", () => {
    void shutdownAndExit(0);
  });

  process.on("SIGINT", () => {
    void shutdownAndExit(0);
  });

  process.stdout.on("error", (error) => {
    if (error?.code === "EPIPE") {
      void shutdownAndExit(0);
    }
  });
}

startServer();
