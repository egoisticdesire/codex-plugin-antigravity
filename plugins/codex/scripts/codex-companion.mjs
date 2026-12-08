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
  resolveCommandCwd,
  runReview,
  runReviewWorker,
  runSetup,
  runTask,
  runTaskWorker,
  runTransfer
} from "./lib/companion-service.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";

/** Печатает справку по CLI-подкомандам companion-скрипта. */
function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/codex-companion.mjs setup [--enable-review-gate|--disable-review-gate] [--json]",
      "  node scripts/codex-companion.mjs review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>]",
      "  node scripts/codex-companion.mjs adversarial-review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [focus text]",
      "  node scripts/codex-companion.mjs task [--background] [--write] [--thread-id <id>|--resume-last|--resume|--fresh] [--model <model|spark>] [--effort <none|minimal|low|medium|high|xhigh>] [prompt]",
      "  node scripts/codex-companion.mjs transfer [--source <claude-jsonl>] [--json]",
      "  node scripts/codex-companion.mjs status [job-id] [--all] [--json]",
      "  node scripts/codex-companion.mjs result [job-id] [--json]",
      "  node scripts/codex-companion.mjs cancel [job-id] [--json]"
    ].join("\n")
  );
}

/** Выводит отрендеренный текст или JSON-полезную нагрузку в stdout. */
function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

/** Выбирает JSON-объект или текстовый вывод в зависимости от флага `--json`. */
function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

/** Разбирает переданную одной строкой или массивом командную строку аргументов. */
function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) {
      return [];
    }
    return splitRawArgumentString(raw);
  }
  return argv;
}

/** Парсит аргументы подкоманды с поддержкой короткого флага `-C` для каталога. */
function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), {
    ...config,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  });
}

/** Считывает текст задания из `--prompt-file`, позиционных аргументов или stdin. */
function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

/** Обрабатывает подкоманду `setup`. */
async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate"]
  });

  const result = await runSetup({
    cwd: options.cwd,
    enableReviewGate: Boolean(options["enable-review-gate"]),
    disableReviewGate: Boolean(options["disable-review-gate"])
  });
  outputCommandResult(result.payload, result.rendered, options.json);
}

/** Обрабатывает подкоманды `review` и `adversarial-review`. */
async function handleReviewCommand(argv, reviewName) {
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
    logProgressToStderr: !options.json && !options.background
  });

  outputCommandResult(result.payload, result.rendered, options.json);
  if (typeof result.exitStatus === "number" && result.exitStatus !== 0) {
    process.exitCode = result.exitStatus;
  }
}

/** Обрабатывает подкоманду `task`. */
async function handleTask(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "cwd", "prompt-file", "thread-id"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background", "wait"],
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
    threadId: options["thread-id"] ?? null,
    resumeLast: Boolean(options["resume-last"] || options.resume),
    fresh: Boolean(options.fresh),
    background: Boolean(options.background),
    wait: Boolean(options.wait),
    logProgressToStderr: !options.json && !options.background
  });

  outputCommandResult(result.payload, result.rendered, options.json);
  if (typeof result.exitStatus === "number" && result.exitStatus !== 0) {
    process.exitCode = result.exitStatus;
  }
}

/** Обрабатывает подкоманду `transfer`. */
async function handleTransfer(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "source"],
    booleanOptions: ["json"]
  });

  const result = await runTransfer({
    cwd: options.cwd,
    source: options.source
  });
  outputCommandResult(result.payload, result.rendered, options.json);
}

/** Обрабатывает фоновый worker для `task`. */
async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });
  await runTaskWorker({
    cwd: options.cwd,
    jobId: options["job-id"]
  });
}

/** Обрабатывает фоновый worker для `review` и `adversarial-review`. */
async function handleReviewWorker(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });
  await runReviewWorker({
    cwd: options.cwd,
    jobId: options["job-id"]
  });
}

/** Обрабатывает подкоманду `status`. */
async function handleStatus(argv) {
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
    pollIntervalMs: options["poll-interval-ms"]
  });
  outputCommandResult(result.payload, result.rendered, options.json);
}

/** Обрабатывает подкоманду `result`. */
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

/** Обрабатывает подкоманду `task-resume-candidate`. */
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

/** Обрабатывает подкоманду `cancel`. */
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

/** Точка входа CLI-обёртки companion-скрипта. */
async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    printUsage();
    return;
  }

  switch (subcommand) {
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReviewCommand(argv, "Review");
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, "Adversarial Review");
      break;
    case "task":
      await handleTask(argv);
      break;
    case "transfer":
      await handleTransfer(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "review-worker":
      await handleReviewWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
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
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
