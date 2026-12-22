// Modified from openai/codex-plugin-cc for Google Antigravity.
function severityRank(severity) {
  switch (severity) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    default:
      return 3;
  }
}

function formatLineRange(finding) {
  if (!finding.line_start) {
    return "";
  }
  if (!finding.line_end || finding.line_end === finding.line_start) {
    return `:${finding.line_start}`;
  }
  return `:${finding.line_start}-${finding.line_end}`;
}

/** Validates that a parsed review object has the required structure. */
export function validateReviewResultShape(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return "Expected a top-level JSON object.";
  }
  if (typeof data.verdict !== "string" || !data.verdict.trim()) {
    return "Missing string `verdict`.";
  }
  if (typeof data.summary !== "string" || !data.summary.trim()) {
    return "Missing string `summary`.";
  }
  if (!Array.isArray(data.findings)) {
    return "Missing array `findings`.";
  }
  if (!Array.isArray(data.next_steps)) {
    return "Missing array `next_steps`.";
  }
  return null;
}

function normalizeReviewFinding(finding, index) {
  const source = finding && typeof finding === "object" && !Array.isArray(finding) ? finding : {};
  const lineStart = Number.isInteger(source.line_start) && source.line_start > 0 ? source.line_start : null;
  const lineEnd =
    Number.isInteger(source.line_end) && source.line_end > 0 && (!lineStart || source.line_end >= lineStart)
      ? source.line_end
      : lineStart;

  return {
    severity: typeof source.severity === "string" && source.severity.trim() ? source.severity.trim() : "low",
    title: typeof source.title === "string" && source.title.trim() ? source.title.trim() : `Finding ${index + 1}`,
    body: typeof source.body === "string" && source.body.trim() ? source.body.trim() : "No details provided.",
    file: typeof source.file === "string" && source.file.trim() ? source.file.trim() : "unknown",
    line_start: lineStart,
    line_end: lineEnd,
    recommendation: typeof source.recommendation === "string" ? source.recommendation.trim() : ""
  };
}

function normalizeReviewResultData(data) {
  return {
    verdict: data.verdict.trim(),
    summary: data.summary.trim(),
    findings: data.findings.map((finding, index) => normalizeReviewFinding(finding, index)),
    next_steps: data.next_steps
      .filter((step) => typeof step === "string" && step.trim())
      .map((step) => step.trim())
  };
}

function isStructuredReviewStoredResult(storedJob) {
  const result = storedJob?.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }
  return (
    Object.prototype.hasOwnProperty.call(result, "result") ||
    Object.prototype.hasOwnProperty.call(result, "parseError")
  );
}

function formatJobLine(job) {
  const parts = [job.id, `${job.status || "unknown"}`];
  if (job.kindLabel) {
    parts.push(job.kindLabel);
  }
  if (job.title) {
    parts.push(job.title);
  }
  return parts.join(" | ");
}

function escapeMarkdownCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function isEphemeralJob(job, storedJob = null) {
  return (job?.threadMode ?? storedJob?.threadMode ?? storedJob?.result?.threadMode) === "ephemeral";
}

function getArchiveState(job, storedJob = null) {
  const value = job?.threadArchived ?? storedJob?.threadArchived ?? storedJob?.result?.threadArchived;
  if (value === "unknown") {
    return "unknown";
  }
  return Boolean(value);
}

function appendThreadMetadataLines(lines, { threadId, isResumable, isEphemeral, isArchived, indent = "" }) {
  if (!threadId || isEphemeral) {
    return;
  }
  lines.push(`${indent}Codex session ID: ${threadId}`);
  if (!isResumable) {
    return;
  }
  if (isArchived === true) {
    lines.push(`${indent}Resume with the plugin: /codex-rescue --thread-id ${threadId}`);
    lines.push(`${indent}Unarchive in Codex before running: codex resume ${threadId}`);
  } else if (isArchived === "unknown") {
    lines.push(`${indent}Archive status: unknown (archive request did not confirm completion)`);
    lines.push(`${indent}Resume with the plugin: /codex-rescue --thread-id ${threadId}`);
    lines.push(`${indent}If archived in Codex, unarchive it before running: codex resume ${threadId}`);
  } else {
    lines.push(`${indent}Resume in Codex: codex resume ${threadId}`);
  }
}

/** Renders a section listing jobs with follow-up command hints. */
function appendActiveJobsTable(lines, jobs) {
  lines.push("Active jobs:");
  lines.push("| Job | Kind | Status | Phase | Elapsed | Codex Session ID | Summary | Actions |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const job of jobs) {
    const actions = [`/codex-status ${job.id}`];
    if ((job.status === "queued" || job.status === "running") && !job.turnCompletedAt) {
      actions.push(`/codex-cancel ${job.id}`);
    }
    const visibleThreadId = isEphemeralJob(job) ? "" : (job.threadId ?? "");
    lines.push(
      `| ${escapeMarkdownCell(job.id)} | ${escapeMarkdownCell(job.kindLabel)} | ${escapeMarkdownCell(job.status)} | ${escapeMarkdownCell(job.phase ?? "")} | ${escapeMarkdownCell(job.elapsed ?? "")} | ${escapeMarkdownCell(visibleThreadId)} | ${escapeMarkdownCell(job.summary ?? "")} | ${actions.map((action) => `\`${action}\``).join("<br>")} |`
    );
  }
}

/** Appends detailed job metadata and next-step commands. */
function pushJobDetails(lines, job, options = {}) {
  lines.push(`- ${formatJobLine(job)}`);
  if (job.summary) {
    lines.push(`  Summary: ${job.summary}`);
  }
  if (job.phase) {
    lines.push(`  Phase: ${job.phase}`);
  }
  if (options.showElapsed && job.elapsed) {
    lines.push(`  Elapsed: ${job.elapsed}`);
  }
  if (options.showDuration && job.duration) {
    lines.push(`  Duration: ${job.duration}`);
  }
  const isArchived =
    job.threadId && options.threadArchivedByThreadId?.has(job.threadId)
      ? options.threadArchivedByThreadId.get(job.threadId)
      : getArchiveState(job);
  appendThreadMetadataLines(lines, {
    threadId: job.threadId ?? null,
    isResumable: job.resumable !== false && job.jobClass !== "review",
    isEphemeral: isEphemeralJob(job),
    isArchived,
    indent: "  "
  });
  if (job.logFile && options.showLog) {
    lines.push(`  Log: ${job.logFile}`);
  }
  if ((job.status === "queued" || job.status === "running") && !job.turnCompletedAt && options.showCancelHint) {
    lines.push(`  Cancel: /codex-cancel ${job.id}`);
  }
  if (job.status !== "queued" && job.status !== "running" && options.showResultHint) {
    lines.push(`  Result: /codex-result ${job.id}`);
  }
  if (job.status !== "queued" && job.status !== "running" && job.jobClass === "task" && job.write && options.showReviewHint) {
    lines.push("  Review changes: /codex-review --wait");
    lines.push("  Stricter review: /codex-adversarial-review --wait");
  }
  if (job.progressPreview?.length) {
    lines.push("  Progress:");
    for (const line of job.progressPreview) {
      lines.push(`    ${line}`);
    }
  }
}

function appendReasoningSection(lines, reasoningSummary) {
  if (!Array.isArray(reasoningSummary) || reasoningSummary.length === 0) {
    return;
  }

  lines.push("", "Reasoning:");
  for (const section of reasoningSummary) {
    lines.push(`- ${section}`);
  }
}

export function renderSetupReport(report) {
  const lines = [
    "# Codex Setup",
    "",
    `Status: ${report.ready ? "ready" : "needs attention"}`,
    "",
    "Checks:",
    `- node: ${report.node.detail}`,
    `- npm: ${report.npm.detail}`,
    `- codex: ${report.codex.detail}`,
    `- auth: ${report.auth.detail}`,
    `- session runtime: ${report.sessionRuntime.label}`,
    `- review gate: ${report.reviewGateEnabled ? "enabled" : "disabled"}`,
    `- default thread mode: ${report.defaultThreadMode ?? "mark-read"}`,
    ""
  ];

  if (report.actionsTaken.length > 0) {
    lines.push("Actions taken:");
    for (const action of report.actionsTaken) {
      lines.push(`- ${action}`);
    }
    lines.push("");
  }

  if (report.nextSteps.length > 0) {
    lines.push("Next steps:");
    for (const step of report.nextSteps) {
      lines.push(`- ${step}`);
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderReviewResult(parsedResult, meta) {
  if (!parsedResult.parsed) {
    const lines = [
      `# Codex ${meta.reviewLabel}`,
      "",
      "Codex did not return valid structured JSON.",
      "",
      `- Parse error: ${parsedResult.parseError}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", "Raw final message:", "", "```text", parsedResult.rawOutput, "```");
    }

    appendReasoningSection(lines, meta.reasoningSummary ?? parsedResult.reasoningSummary);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const validationError = validateReviewResultShape(parsedResult.parsed);
  if (validationError) {
    const lines = [
      `# Codex ${meta.reviewLabel}`,
      "",
      `Target: ${meta.targetLabel}`,
      "Codex returned JSON with an unexpected review shape.",
      "",
      `- Validation error: ${validationError}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", "Raw final message:", "", "```text", parsedResult.rawOutput, "```");
    }

    appendReasoningSection(lines, meta.reasoningSummary ?? parsedResult.reasoningSummary);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const data = normalizeReviewResultData(parsedResult.parsed);
  const findings = [...data.findings].sort((left, right) => severityRank(left.severity) - severityRank(right.severity));
  const lines = [
    `# Codex ${meta.reviewLabel}`,
    "",
    `Target: ${meta.targetLabel}`,
    `Verdict: ${data.verdict}`,
    "",
    data.summary,
    ""
  ];

  if (findings.length === 0) {
    lines.push("No material findings.");
  } else {
    lines.push("Findings:");
    for (const finding of findings) {
      const lineSuffix = formatLineRange(finding);
      lines.push(`- [${finding.severity}] ${finding.title} (${finding.file}${lineSuffix})`);
      lines.push(`  ${finding.body}`);
      if (finding.recommendation) {
        lines.push(`  Recommendation: ${finding.recommendation}`);
      }
    }
  }

  if (data.next_steps.length > 0) {
    lines.push("", "Next steps:");
    for (const step of data.next_steps) {
      lines.push(`- ${step}`);
    }
  }

  appendReasoningSection(lines, meta.reasoningSummary);

  return `${lines.join("\n").trimEnd()}\n`;
}

/** Renders native review stdout, failure details, stderr, and reasoning sections. */
export function renderNativeReviewResult(result, meta) {
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  const detail = String(result.failureMessage ?? result.error?.message ?? "").trim();
  const lines = [
    `# Codex ${meta.reviewLabel}`,
    "",
    `Target: ${meta.targetLabel}`,
    ""
  ];

  if (result.status !== 0) {
    const failureLine = detail ? `Codex review failed: ${detail}` : "Codex review failed.";
    lines.push(failureLine);
    if (stdout && stdout !== detail && stdout !== failureLine) {
      lines.push("", "Partial output:", "", stdout);
    }
  } else if (stdout) {
    lines.push(stdout);
  } else {
    lines.push("Codex review completed without any stdout output.");
  }

  if (stderr) {
    lines.push("", "stderr:", "", "```text", stderr, "```");
  }

  appendReasoningSection(lines, meta.reasoningSummary);

  return `${lines.join("\n").trimEnd()}\n`;
}

/** Renders a task result, surfacing a clear failure prefix and any partial output when non-zero status occurs. */
export function renderTaskResult(parsedResult, meta) {
  const isFailed =
    (typeof meta?.status === "number" && meta.status !== 0) ||
    (typeof parsedResult?.status === "number" && parsedResult.status !== 0) ||
    meta?.status === "failed" ||
    parsedResult?.status === "failed";
  const rawOutput = typeof parsedResult?.rawOutput === "string" ? parsedResult.rawOutput.trimEnd() : "";
  const detail = String(parsedResult?.failureMessage ?? parsedResult?.errorMessage ?? "").trim();

  if (isFailed) {
    const failureDetail = detail || rawOutput || "Codex did not return a final message.";
    const failureLine = failureDetail.startsWith("Codex task failed:")
      ? failureDetail
      : `Codex task failed: ${failureDetail}`;
    if (rawOutput && rawOutput !== failureDetail && rawOutput !== failureLine) {
      return `${failureLine}\n\nPartial output:\n${rawOutput}\n`;
    }
    return `${failureLine}\n`;
  }

  if (rawOutput) {
    return `${rawOutput}\n`;
  }

  const message = detail || "Codex did not return a final message.";
  return `${message}\n`;
}

export function renderStatusReport(report) {
  const allJobs = [
    ...(report.running ?? []),
    ...(report.latestFinished ? [report.latestFinished] : []),
    ...(report.recent ?? [])
  ];
  const threadArchivedByThreadId = new Map();
  const sortedJobs = [...allJobs].sort((left, right) =>
    String(right.threadArchiveObservedAt ?? right.completedAt ?? right.updatedAt ?? right.createdAt ?? "").localeCompare(
      String(left.threadArchiveObservedAt ?? left.completedAt ?? left.updatedAt ?? left.createdAt ?? "")
    )
  );
  for (const job of sortedJobs) {
    if (!job?.threadId || threadArchivedByThreadId.has(job.threadId)) {
      continue;
    }
    const explicitState = job.threadArchived ?? job.result?.threadArchived;
    if (explicitState === true || explicitState === false || explicitState === "unknown") {
      threadArchivedByThreadId.set(job.threadId, explicitState);
    }
  }

  const lines = [
    "# Codex Status",
    "",
    `Session runtime: ${report.sessionRuntime.label}`,
    `Review gate: ${report.config.stopReviewGate ? "enabled" : "disabled"}`,
    ""
  ];

  if (report.running.length > 0) {
    appendActiveJobsTable(lines, report.running);
    lines.push("");
    lines.push("Live details:");
    for (const job of report.running) {
      pushJobDetails(lines, job, {
        showElapsed: true,
        showLog: true,
        threadArchivedByThreadId
      });
    }
    lines.push("");
  }

  if (report.latestFinished) {
    lines.push("Latest finished:");
    pushJobDetails(lines, report.latestFinished, {
      showDuration: true,
      showLog: report.latestFinished.status === "failed",
      threadArchivedByThreadId
    });
    lines.push("");
  }

  if (report.recent.length > 0) {
    lines.push("Recent jobs:");
    for (const job of report.recent) {
      pushJobDetails(lines, job, {
        showDuration: true,
        showLog: job.status === "failed",
        threadArchivedByThreadId
      });
    }
    lines.push("");
  } else if (report.running.length === 0 && !report.latestFinished) {
    lines.push("No jobs recorded yet.", "");
  }

  if (report.needsReview) {
    lines.push("The stop-time review gate is enabled.");
    lines.push("Ending an eligible turn will trigger a fresh Codex stop-gate review and block if it finds issues.");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderJobStatusReport(job) {
  const lines = ["# Codex Job Status", ""];
  pushJobDetails(lines, job, {
    showElapsed: job.status === "queued" || job.status === "running",
    showDuration: job.status !== "queued" && job.status !== "running",
    showLog: true,
    showCancelHint: true,
    showResultHint: true,
    showReviewHint: true
  });
  return `${lines.join("\n").trimEnd()}\n`;
}

/** Returns whether a stored job or its index entry supports resuming in Codex. */
function isStoredJobResumable(job, storedJob) {
  return (
    job.resumable !== false &&
    storedJob?.resumable !== false &&
    job.jobClass !== "review" &&
    storedJob?.jobClass !== "review"
  );
}

/** Formats the trailing metadata block for stored task and review job results. */
function appendStoredJobMetadata(output, job, storedJob) {
  const normalized = output.endsWith("\n") ? output : `${output}\n`;
  const threadId = storedJob?.threadId ?? job.threadId ?? null;
  const isResumable = isStoredJobResumable(job, storedJob);
  const isEphemeral = isEphemeralJob(job, storedJob);
  const isArchived = getArchiveState(job, storedJob);
  const touchedFiles = Array.isArray(storedJob?.result?.touchedFiles) ? storedJob.result.touchedFiles : [];
  const footer = [];

  appendThreadMetadataLines(footer, {
    threadId,
    isResumable,
    isEphemeral,
    isArchived
  });
  if (touchedFiles.length > 0) {
    footer.push(`Touched files: ${touchedFiles.join(", ")}`);
  }

  if (footer.length === 0) {
    return normalized;
  }
  return `${normalized}\n${footer.join("\n")}\n`;
}

/** Renders stored task or review results with metadata and failure preservation. */
export function renderStoredJobResult(job, storedJob) {
  const threadId = storedJob?.threadId ?? job.threadId ?? null;
  const isResumable = isStoredJobResumable(job, storedJob);
  const isEphemeral = isEphemeralJob(job, storedJob);
  const isArchived = getArchiveState(job, storedJob);
  const isCancelled = job.status === "cancelled" || storedJob?.status === "cancelled";
  const isFailed = job.status === "failed" || storedJob?.status === "failed";
  const isReviewJob = job.jobClass === "review" || storedJob?.jobClass === "review";
  const rawOutput =
    (typeof storedJob?.result?.rawOutput === "string" && storedJob.result.rawOutput) ||
    (typeof storedJob?.result?.codex?.stdout === "string" && storedJob.result.codex.stdout) ||
    "";

  if (isCancelled) {
    const cancelReason =
      String(job.errorMessage ?? storedJob?.errorMessage ?? "").trim() || "Cancelled by user.";
    const lines = [
      `# ${job.title ?? "Codex Result"}`,
      "",
      `Job: ${job.id}`,
      "Status: cancelled",
      "",
      cancelReason
    ];
    const partialOutput = rawOutput.trimEnd();
    if (partialOutput && partialOutput !== cancelReason) {
      lines.push("", "Partial output:", partialOutput);
    }
    return appendStoredJobMetadata(`${lines.join("\n")}\n`, job, storedJob);
  }

  if (isStructuredReviewStoredResult(storedJob) && storedJob?.rendered) {
    return appendStoredJobMetadata(storedJob.rendered, job, storedJob);
  }

  if (isFailed) {
    if (isReviewJob && storedJob?.rendered) {
      return appendStoredJobMetadata(storedJob.rendered, job, storedJob);
    }
    if (storedJob?.rendered && /^Codex task failed:/m.test(storedJob.rendered)) {
      return appendStoredJobMetadata(storedJob.rendered, job, storedJob);
    }
    const bodyText = (rawOutput || storedJob?.rendered || "").trimEnd();
    const failurePrefix = isReviewJob ? "Codex review failed" : "Codex task failed";
    const failureDetail =
      String(
        job.errorMessage ??
          storedJob?.errorMessage ??
          storedJob?.result?.failureMessage ??
          storedJob?.result?.errorMessage ??
          ""
      ).trim() ||
      bodyText ||
      `${failurePrefix}.`;
    const failureLine =
      failureDetail === `${failurePrefix}.` || failureDetail.startsWith(`${failurePrefix}:`)
        ? failureDetail
        : `${failurePrefix}: ${failureDetail}`;
    const output =
      bodyText && bodyText !== failureDetail && bodyText !== failureLine
        ? `${failureLine}\n\nPartial output:\n${bodyText}\n`
        : `${failureLine}\n`;
    return appendStoredJobMetadata(output, job, storedJob);
  }

  if (rawOutput) {
    return appendStoredJobMetadata(rawOutput, job, storedJob);
  }

  if (storedJob?.rendered) {
    return appendStoredJobMetadata(storedJob.rendered, job, storedJob);
  }

  const lines = [
    `# ${job.title ?? "Codex Result"}`,
    "",
    `Job: ${job.id}`,
    `Status: ${job.status}`
  ];

  appendThreadMetadataLines(lines, {
    threadId,
    isResumable,
    isEphemeral,
    isArchived
  });

  const touchedFiles = Array.isArray(storedJob?.result?.touchedFiles) ? storedJob.result.touchedFiles : [];
  if (touchedFiles.length > 0) {
    lines.push(`Touched files: ${touchedFiles.join(", ")}`);
  }

  if (job.summary) {
    lines.push(`Summary: ${job.summary}`);
  }

  if (job.errorMessage) {
    lines.push("", job.errorMessage);
  } else if (storedJob?.errorMessage) {
    lines.push("", storedJob.errorMessage);
  } else {
    lines.push("", "No captured result payload was stored for this job.");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

/** Renders a human-readable job cancellation summary. */
export function renderCancelReport(job) {
  const lines = [
    "# Codex Cancel",
    "",
    `Cancelled ${job.id}.`,
    ""
  ];

  if (job.title) {
    lines.push(`- Title: ${job.title}`);
  }
  if (job.summary) {
    lines.push(`- Summary: ${job.summary}`);
  }
  lines.push("- Check `/codex-status` for the updated queue.");

  return `${lines.join("\n").trimEnd()}\n`;
}
