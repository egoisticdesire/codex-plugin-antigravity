#!/usr/bin/env node
// Modified from openai/codex-plugin-cc for Google Antigravity.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { getCodexAvailability } from "./lib/codex.mjs";
import { reconcileStaleJobs } from "./lib/companion-service.mjs";
import { sortJobsNewestFirst } from "./lib/job-control.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./lib/prompts.mjs";
import { getConfig, listJobs } from "./lib/state.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const STOP_REVIEW_TIMEOUT_MS = 14 * 60 * 1000;
const MAX_STOP_REVIEW_CONTINUATIONS = 2;
const TRANSCRIPT_TAIL_LIMIT_BYTES = 64 * 1024;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");

/** Reads the JSON hook payload for the Stop event from stdin. */
function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

/** Writes the JSON response expected by the Antigravity Stop hook contract. */
function emitOutput(payload = {}) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/** Writes an informational note to stderr without affecting the stdout contract. */
function logNote(message) {
  if (!message) {
    return;
  }
  process.stderr.write(`${message}\n`);
}

/** Collects unique workspace directories from the Stop hook payload or process cwd. */
function collectHookWorkspaces(input = {}) {
  const candidates = [];
  if (typeof input.cwd === "string" && input.cwd.trim()) {
    candidates.push(input.cwd.trim());
  }
  if (Array.isArray(input.workspacePaths)) {
    for (const entry of input.workspacePaths) {
      if (typeof entry === "string" && entry.trim()) {
        candidates.push(entry.trim());
      }
    }
  }
  if (candidates.length === 0) {
    candidates.push(process.cwd());
  }

  const seenRoots = new Set();
  const workspaces = [];
  for (const candidate of candidates) {
    const root = resolveWorkspaceRoot(candidate);
    if (seenRoots.has(root)) {
      continue;
    }
    seenRoots.add(root);
    workspaces.push({ cwd: candidate, workspaceRoot: root });
  }
  return workspaces;
}

/** Resolves the active conversation or session ID from the hook payload or environment. */
function resolveHookSessionId(input = {}) {
  return input.conversationId || input.session_id || process.env[SESSION_ID_ENV] || null;
}

/** Filters tracked jobs to the current session while keeping unscoped MCP jobs visible. */
function filterJobsForCurrentSession(jobs, input = {}) {
  const sessionId = resolveHookSessionId(input);
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId || !job.sessionId);
}

/** Extracts assistant text content from a transcript JSON entry. */
function extractAssistantTextFromEntry(entry) {
  if (!entry || typeof entry !== "object") {
    return "";
  }

  if (
    (entry.type === "PLANNER_RESPONSE" || (entry.source === "MODEL" && entry.type !== "GENERIC")) &&
    typeof entry.content === "string" &&
    entry.content.trim()
  ) {
    return entry.content.trim();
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

/** Reads the latest assistant response from the hook payload or trailing transcript chunk. */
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
    if (!stats.isFile()) {
      return "";
    }
    const startOffset = Math.max(0, stats.size - TRANSCRIPT_TAIL_LIMIT_BYTES);
    const fd = fs.openSync(transcriptPath, "r");
    let rawTail = "";
    try {
      const length = stats.size - startOffset;
      const buffer = Buffer.alloc(length);
      let totalRead = 0;
      while (totalRead < length) {
        const bytesRead = fs.readSync(fd, buffer, totalRead, length - totalRead, startOffset + totalRead);
        if (bytesRead <= 0) {
          break;
        }
        totalRead += bytesRead;
      }
      rawTail = buffer.subarray(0, totalRead).toString("utf8");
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
        // Ignore a truncated leading line from the tail slice or malformed JSON lines.
      }
    }
  } catch {
    return "";
  }

  return "";
}

/** Builds the stop-gate review prompt from the template and previous assistant response. */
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

/** Builds a setup diagnostic note when Codex CLI is unavailable for the review gate. */
function buildSetupNote(cwd) {
  const availability = getCodexAvailability(cwd);
  if (availability.available) {
    return null;
  }

  const detail = availability.detail ? ` ${availability.detail}.` : "";
  return `Codex is not set up for the review gate.${detail} Run /codex-setup.`;
}

/** Parses the strict ALLOW:/BLOCK: response returned by the stop-gate review. */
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
    const reason = text.slice("BLOCK:".length).trim() || text;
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

/** Runs the synchronous Codex review task before allowing the agent turn to stop. */
function runStopReview(cwd, input = {}, timeoutMs = STOP_REVIEW_TIMEOUT_MS) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return {
      ok: false,
      reason:
        "The Codex review gate timed out during the stop hook. Run /codex-review --wait manually or bypass the gate."
    };
  }

  const scriptPath = path.join(SCRIPT_DIR, "codex-companion.mjs");
  const prompt = buildStopReviewPrompt(input);
  const sessionId = resolveHookSessionId(input);
  const childEnv = {
    ...process.env,
    ...(sessionId ? { [SESSION_ID_ENV]: sessionId } : {})
  };
  const result = spawnSync(process.execPath, [scriptPath, "task", "--json", "--non-resumable"], {
    cwd,
    env: childEnv,
    input: prompt,
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true
  });

  if (result.error?.code === "ETIMEDOUT") {
    return {
      ok: false,
      reason:
        "The Codex review gate timed out during the stop hook. Run /codex-review --wait manually or bypass the gate."
    };
  }

  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || result.error?.message || "").trim();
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

/** Checks whether to skip the stop review gate due to termination reason or continuation cap. */
function shouldSkipStopReview(input = {}) {
  if (typeof input.terminationReason === "string" && input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") {
    return true;
  }

  if (input.continuationActive) {
    const executionNum = input.executionNum == null ? MAX_STOP_REVIEW_CONTINUATIONS : Number(input.executionNum);
    if (!Number.isFinite(executionNum) || executionNum >= MAX_STOP_REVIEW_CONTINUATIONS) {
      return true;
    }
  }

  return false;
}

/** Entrypoint for the Antigravity Stop review gate hook. */
function main() {
  const hookDeadlineMs = Date.now() + STOP_REVIEW_TIMEOUT_MS;
  const input = readHookInput();
  const workspaces = collectHookWorkspaces(input);
  const runningNotes = [];
  const enabledWorkspaces = [];

  for (const workspace of workspaces) {
    reconcileStaleJobs(workspace.workspaceRoot);
    const config = getConfig(workspace.workspaceRoot);
    const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(listJobs(workspace.workspaceRoot), input));
    const runningJob = jobs.find((job) => job.status === "queued" || job.status === "running");
    if (runningJob) {
      runningNotes.push(
        `Codex task ${runningJob.id} is still running. Check /codex-status and use /codex-cancel ${runningJob.id} if you want to stop it before ending the session.`
      );
    }
    if (config.stopReviewGate) {
      enabledWorkspaces.push(workspace);
    }
  }

  const runningTaskNote = runningNotes.length > 0 ? runningNotes.join(" ") : null;

  if (enabledWorkspaces.length === 0 || shouldSkipStopReview(input)) {
    logNote(runningTaskNote);
    emitOutput({});
    return;
  }

  for (const workspace of enabledWorkspaces) {
    const setupNote = buildSetupNote(workspace.cwd);
    if (setupNote) {
      logNote(setupNote);
      continue;
    }

    const review = runStopReview(workspace.cwd, input, hookDeadlineMs - Date.now());
    if (!review.ok) {
      emitOutput({
        decision: "continue",
        reason: runningTaskNote ? `${runningTaskNote} ${review.reason}` : review.reason
      });
      return;
    }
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
