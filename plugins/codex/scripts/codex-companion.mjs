#!/usr/bin/env node
// Modified from openai/codex-plugin-cc for Google Antigravity.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import {
  cancelJob,
  getResult,
  getResumeCandidate,
  getStatus,
  REASONING_EFFORT_LEVELS,
  resolveCommandCwd,
  runReview,
  runReviewWorker,
  runSetup,
  runTask,
  runTaskWorker,
  THREAD_MODES
} from "./lib/companion-service.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";

/** Prints CLI usage help for companion subcommands. */
function printUsage() {
  console.log(
    [
      "Usage:",
      `  node scripts/codex-companion.mjs setup [--enable-review-gate|--disable-review-gate] [--thread-mode <${THREAD_MODES.join("|")}>] [--json]`,
      "  node scripts/codex-companion.mjs review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model|spark>]",
      "  node scripts/codex-companion.mjs adversarial-review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model|spark>] [focus text]",
      `  node scripts/codex-companion.mjs task [--wait|--background] [--write] [--prompt-file <path>] [--thread-id <id>|--resume-last|--resume|--fresh] [--model <model|spark>] [--effort <${REASONING_EFFORT_LEVELS.join("|")}>] [--thread-mode <${THREAD_MODES.join("|")}>] [prompt]`,
      "  node scripts/codex-companion.mjs status [job-id] [--all] [--wait] [--timeout-ms <ms>] [--json]",
      "  node scripts/codex-companion.mjs result [job-id] [--json]",
      "  node scripts/codex-companion.mjs cancel [job-id] [--json]"
    ].join("\n")
  );
}

/** Writes rendered text or a formatted JSON payload to stdout. */
function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

/** Outputs either the JSON payload or the rendered text based on --json. */
function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

/** Parses CLI arguments passed either as a raw flag string or an argv array without splitting plain prompts. */
function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) {
      return [];
    }
    if (/^\s*(?:--[A-Za-z]|-[A-Za-z](?:\s|=|$))/.test(raw)) {
      return splitRawArgumentString(raw);
    }
  }
  return argv;
}

/** Parses subcommand flags with support for the -C working-directory shorthand. */
function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), {
    ...config,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  });
}

/** Reads prompt text from --prompt-file, positional arguments, or piped stdin. */
function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

/** Handles the `setup` subcommand. */
async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "thread-mode"],
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate"]
  });

  const result = await runSetup({
    cwd: options.cwd,
    enableReviewGate: Boolean(options["enable-review-gate"]),
    disableReviewGate: Boolean(options["disable-review-gate"]),
    threadMode: Object.prototype.hasOwnProperty.call(options, "thread-mode") ? options["thread-mode"] : null
  });
  outputCommandResult(result.payload, result.rendered, options.json);
}

/** Handles the `review` and `adversarial-review` subcommands. */
async function handleReviewCommand(argv, reviewName, signal) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "cwd"],
    booleanOptions: ["json", "background", "wait"],
    aliasMap: {
      m: "model"
    }
  });

  const result = await runReview({
    cwd: options.cwd,
    base: options.base,
    scope: options.scope,
    model: options.model,
    focusText: positionals.join(" ").trim(),
    reviewName,
    background: Boolean(options.background),
    wait: Boolean(options.wait),
    signal,
    logProgressToStderr: !options.json && !options.background
  });

  outputCommandResult(result.payload, result.rendered, options.json);
  if (typeof result.exitStatus === "number" && result.exitStatus !== 0) {
    process.exitCode = result.exitStatus;
  }
}

/** Handles the `task` subcommand. */
async function handleTask(argv, signal) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "thread-mode", "cwd", "prompt-file", "thread-id"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background", "wait", "non-resumable"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options.cwd);
  const prompt = readTaskPrompt(cwd, options, positionals);

  const result = await runTask({
    cwd,
    prompt,
    write: Boolean(options.write),
    model: options.model,
    effort: options.effort,
    threadMode: Object.prototype.hasOwnProperty.call(options, "thread-mode") ? options["thread-mode"] : null,
    threadId: Object.prototype.hasOwnProperty.call(options, "thread-id") ? options["thread-id"] : null,
    resumeLast: Boolean(options["resume-last"] || options.resume),
    fresh: Boolean(options.fresh),
    background: Boolean(options.background),
    wait: Boolean(options.wait),
    resumable: !options["non-resumable"],
    signal,
    logProgressToStderr: !options.json && !options.background
  });

  outputCommandResult(result.payload, result.rendered, options.json);
  if (typeof result.exitStatus === "number" && result.exitStatus !== 0) {
    process.exitCode = result.exitStatus;
  }
}

/** Handles the detached `task-worker` background entrypoint. */
async function handleTaskWorker(argv, signal = null) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });
  await runTaskWorker({
    cwd: options.cwd,
    jobId: options["job-id"],
    signal
  });
}

/** Handles the detached `review-worker` background entrypoint. */
async function handleReviewWorker(argv, signal = null) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });
  await runReviewWorker({
    cwd: options.cwd,
    jobId: options["job-id"],
    signal
  });
}

/** Handles the `status` subcommand. */
async function handleStatus(argv, signal = null) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"]
  });

  const result = await getStatus({
    cwd: options.cwd,
    jobId: positionals[0] ?? "",
    all: Boolean(options.all),
    wait: Boolean(options.wait),
    timeoutMs: options["timeout-ms"],
    pollIntervalMs: options["poll-interval-ms"],
    signal
  });
  outputCommandResult(result.payload, result.rendered, options.json);
}

/** Handles the `result` subcommand. */
function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const result = getResult({
    cwd: options.cwd,
    jobId: positionals[0] ?? ""
  });
  outputCommandResult(result.payload, result.rendered, options.json);
}

/** Handles the `task-resume-candidate` subcommand. */
function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const result = getResumeCandidate({
    cwd: options.cwd
  });
  outputCommandResult(result.payload, result.rendered, options.json);
}

/** Handles the `cancel` subcommand. */
async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const result = await cancelJob({
    cwd: options.cwd,
    jobId: positionals[0] ?? ""
  });
  outputCommandResult(result.payload, result.rendered, options.json);
}

/** Entrypoint for the companion CLI wrapper. */
async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    printUsage();
    return;
  }

  const runController = new AbortController();
  const handleTerminationSignal = (signalName) => {
    if (!runController.signal.aborted) {
      runController.abort();
      process.exitCode = signalName === "SIGINT" ? 130 : 143;
      setTimeout(() => {
        process.exit(process.exitCode);
      }, 1000).unref?.();
    }
  };
  process.on("SIGTERM", handleTerminationSignal);
  process.on("SIGINT", handleTerminationSignal);

  try {
    switch (subcommand) {
      case "setup":
        await handleSetup(argv);
        break;
      case "review":
        await handleReviewCommand(argv, "Review", runController.signal);
        break;
      case "adversarial-review":
        await handleReviewCommand(argv, "Adversarial Review", runController.signal);
        break;
      case "task":
        await handleTask(argv, runController.signal);
        break;
      case "task-worker":
        await handleTaskWorker(argv, runController.signal);
        break;
      case "review-worker":
        await handleReviewWorker(argv, runController.signal);
        break;
      case "status":
        await handleStatus(argv, runController.signal);
        break;
      case "result":
        handleResult(argv);
        break;
      case "task-resume-candidate":
        handleTaskResumeCandidate(argv);
        break;
      case "cancel":
        await handleCancel(argv);
        break;
      default:
        throw new Error(`Unknown subcommand: ${subcommand}`);
    }
  } finally {
    process.off("SIGTERM", handleTerminationSignal);
    process.off("SIGINT", handleTerminationSignal);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  if (process.exitCode == null || process.exitCode === 0) {
    process.exitCode = 1;
  }
});
