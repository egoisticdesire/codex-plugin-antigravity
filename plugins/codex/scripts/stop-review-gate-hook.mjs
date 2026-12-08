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

/** Resolves the workspace directory from the hook payload or current working directory. */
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
  return process.cwd();
}

/** Resolves the active conversation or session ID from the hook payload or environment. */
function resolveHookSessionId(input = {}) {
  return input.conversationId || input.session_id || process.env[SESSION_ID_ENV] || null;
}

/** Filters tracked jobs to the current session when a session ID is available. */
function filterJobsForCurrentSession(jobs, input = {}) {
  const sessionId = resolveHookSessionId(input);
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

/** Extracts assistant text content from a transcript JSON entry. */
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

/** Runs the synchronous Codex review task before allowing the agent turn to stop. */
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

/** Checks whether to skip the stop review gate due to termination reason or continuation cap. */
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

/** Entrypoint for the Antigravity Stop review gate hook. */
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
