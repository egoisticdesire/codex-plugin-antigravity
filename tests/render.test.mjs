// Modified from openai/codex-plugin-cc for Google Antigravity.
import test from "node:test";
import assert from "node:assert/strict";

import {
  renderJobStatusReport,
  renderNativeReviewResult,
  renderReviewResult,
  renderStoredJobResult,
  renderTaskResult
} from "../plugins/codex/scripts/lib/render.mjs";

test("renderReviewResult degrades gracefully when JSON is missing required review fields", () => {
  const output = renderReviewResult(
    {
      parsed: {
        verdict: "approve",
        summary: "Looks fine."
      },
      rawOutput: JSON.stringify({
        verdict: "approve",
        summary: "Looks fine."
      }),
      parseError: null
    },
    {
      reviewLabel: "Adversarial Review",
      targetLabel: "working tree diff"
    }
  );

  assert.match(output, /Codex returned JSON with an unexpected review shape\./);
  assert.match(output, /Missing array `findings`\./);
  assert.match(output, /Raw final message:/);
});

test("renderStoredJobResult prefers rendered output for structured review jobs", () => {
  const output = renderStoredJobResult(
    {
      id: "review-123",
      status: "completed",
      title: "Codex Adversarial Review",
      jobClass: "review",
      threadId: "thr_123"
    },
    {
      threadId: "thr_123",
      rendered: "# Codex Adversarial Review\n\nTarget: working tree diff\nVerdict: needs-attention\n",
      result: {
        result: {
          verdict: "needs-attention",
          summary: "One issue.",
          findings: [],
          next_steps: []
        },
        rawOutput:
          '{"verdict":"needs-attention","summary":"One issue.","findings":[],"next_steps":[]}'
      }
    }
  );

  assert.match(output, /^# Codex Adversarial Review/);
  assert.doesNotMatch(output, /^\{/);
  assert.match(output, /Codex session ID: thr_123/);
  assert.doesNotMatch(output, /Resume in Codex:/);
});

test("renderStoredJobResult emits resume command and touched files for resumable tasks and omits resume for non-resumable jobs", () => {
  const resumable = renderStoredJobResult(
    {
      id: "task-resumable",
      status: "completed",
      title: "Codex Task",
      jobClass: "task",
      resumable: true,
      threadId: "thr_task_1"
    },
    {
      threadId: "thr_task_1",
      resumable: true,
      result: {
        rawOutput: "Applied fix.\n",
        touchedFiles: ["src/a.js", "src/b.js"]
      }
    }
  );
  assert.match(resumable, /Codex session ID: thr_task_1/);
  assert.match(resumable, /Resume in Codex: codex resume thr_task_1/);
  assert.match(resumable, /Touched files: src\/a\.js, src\/b\.js/);

  const nonResumable = renderStoredJobResult(
    {
      id: "task-ephemeral",
      status: "completed",
      title: "Codex Task",
      jobClass: "task",
      resumable: false,
      threadId: "thr_task_2"
    },
    {
      threadId: "thr_task_2",
      resumable: false,
      result: {
        rawOutput: "One-off diagnostic.\n"
      }
    }
  );
  assert.match(nonResumable, /Codex session ID: thr_task_2/);
  assert.doesNotMatch(nonResumable, /Resume in Codex:/);
});

test("renderTaskResult and renderStoredJobResult report failure prefix while preserving partial output", () => {
  const renderedFailure = renderTaskResult(
    {
      status: 1,
      rawOutput: "Halfway analysis.",
      failureMessage: "Rate limit exceeded."
    },
    { status: 1 }
  );
  assert.match(renderedFailure, /^Codex task failed: Rate limit exceeded\./);
  assert.match(renderedFailure, /Partial output:\nHalfway analysis\./);

  const storedFailure = renderStoredJobResult(
    {
      id: "task-failed",
      status: "failed",
      title: "Codex Task",
      jobClass: "task",
      errorMessage: "Worker exited."
    },
    {
      status: "failed",
      errorMessage: "Worker exited.",
      result: {
        rawOutput: "Partial step."
      }
    }
  );
  assert.match(storedFailure, /^Codex task failed: Worker exited\./);
  assert.match(storedFailure, /Partial output:\nPartial step\./);
});

test("renderNativeReviewResult surfaces failure details and renderJobStatusReport skips resume hint for non-resumable jobs", () => {
  const nativeFailure = renderNativeReviewResult(
    {
      status: 1,
      stdout: "Halfway review note",
      stderr: "",
      failureMessage: "Quota exceeded"
    },
    { reviewLabel: "Review", targetLabel: "working tree diff" }
  );
  assert.match(nativeFailure, /Codex review failed: Quota exceeded/);
  assert.match(nativeFailure, /Partial output:\n\nHalfway review note/);

  const reviewStatus = renderJobStatusReport({
    id: "review-status-1",
    status: "completed",
    kindLabel: "review",
    title: "Codex Review",
    jobClass: "review",
    threadId: "thr_ephemeral_rev"
  });
  assert.doesNotMatch(reviewStatus, /Resume in Codex:/);

  const stopGateStatus = renderJobStatusReport({
    id: "task-stop-1",
    status: "completed",
    kindLabel: "task",
    title: "Codex Task",
    jobClass: "task",
    resumable: false,
    threadId: "thr_stop_gate"
  });
  assert.doesNotMatch(stopGateStatus, /Resume in Codex:/);

  const resumableTaskStatus = renderJobStatusReport({
    id: "task-res-1",
    status: "completed",
    kindLabel: "task",
    title: "Codex Task",
    jobClass: "task",
    resumable: true,
    threadId: "thr_res_task"
  });
  assert.match(resumableTaskStatus, /Resume in Codex: codex resume thr_res_task/);
});

test("renderStoredJobResult surfaces cancelled status and partial output instead of stale failure text", () => {
  const cancelledTask = renderStoredJobResult(
    {
      id: "task-cancelled-1",
      status: "cancelled",
      title: "Codex Task",
      jobClass: "task",
      errorMessage: "Cancelled by user.",
      threadId: "thr_cancel_task"
    },
    {
      status: "cancelled",
      threadId: "thr_cancel_task",
      errorMessage: "Cancelled by user.",
      rendered: "Codex task failed: interrupted\n",
      result: {
        rawOutput: "Partial step before interrupt.\n"
      }
    }
  );
  assert.match(cancelledTask, /# Codex Task/);
  assert.match(cancelledTask, /Status: cancelled/);
  assert.match(cancelledTask, /Cancelled by user\./);
  assert.match(cancelledTask, /Partial output:\nPartial step before interrupt\./);
  assert.doesNotMatch(cancelledTask, /^Codex task failed:/m);

  const cancelledReview = renderStoredJobResult(
    {
      id: "review-cancelled-1",
      status: "cancelled",
      title: "Codex Adversarial Review",
      jobClass: "review",
      threadId: "thr_cancel_rev"
    },
    {
      status: "cancelled",
      jobClass: "review",
      threadId: "thr_cancel_rev",
      rendered: "# Codex Adversarial Review\n\nCodex did not return valid structured JSON.\n",
      result: {
        rawOutput: "{\"verdict\":",
        parseError: "Unexpected end of JSON input",
        result: null
      }
    }
  );
  assert.match(cancelledReview, /Status: cancelled/);
  assert.match(cancelledReview, /Cancelled by user\./);
  assert.doesNotMatch(cancelledReview, /unexpected review shape|did not return valid structured JSON/i);
  assert.doesNotMatch(cancelledReview, /Resume in Codex:/);
});
