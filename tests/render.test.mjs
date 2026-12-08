// Modified from openai/codex-plugin-cc for Google Antigravity.
import test from "node:test";
import assert from "node:assert/strict";

import { renderReviewResult, renderStoredJobResult } from "../plugins/codex/scripts/lib/render.mjs";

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
