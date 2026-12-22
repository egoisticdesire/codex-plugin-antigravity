// Modified from openai/codex-plugin-cc for Google Antigravity.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { canConnectLocalSockets, initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { clearBrokerSession, loadBrokerSession, sendBrokerShutdown, teardownBrokerSession } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { listJobs, saveState, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCP_SERVER = path.join(ROOT, "plugins", "codex", "scripts", "mcp-server.mjs");

// Isolate global plugin state (including threadMode config) from the user's host environment.
delete process.env.PLUGIN_DATA;
delete process.env.CODEX_COMPANION_APP_SERVER_ENDPOINT;
process.env.CODEX_PLUGIN_DATA = makeTempDir();

/** Starts the MCP server over stdio and returns a JSON-RPC client for tests. */
function startMcpHarness(env, cwd = ROOT) {
  const child = spawn(process.execPath, [MCP_SERVER], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"]
  });

  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  const rawResponses = [];
  const rawBatches = [];
  let stderr = "";

  const exitPromise = new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      for (const entry of pending.values()) {
        entry.reject(new Error(`MCP server exited unexpectedly (${code ?? signal})`));
      }
      pending.clear();
      resolve({ code, signal });
    });
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
      if (!line) {
        continue;
      }
      const message = JSON.parse(line);
      if (Array.isArray(message)) {
        rawBatches.push(message);
      } else if (message.id !== undefined && message.id !== null) {
        rawResponses.push(message);
        const handler = pending.get(message.id);
        if (handler) {
          pending.delete(message.id);
          handler.resolve(message);
        }
      } else {
        notifications.push(message);
      }
    }
  });

  function sendRaw(message) {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  function notify(method, params = {}) {
    sendRaw({ jsonrpc: "2.0", method, params });
  }

  async function close() {
    if (!child.stdin.writableEnded) {
      child.stdin.end();
    }
    return exitPromise;
  }

  return {
    child,
    notifications,
    rawResponses,
    rawBatches,
    getStderr: () => stderr,
    request,
    notify,
    sendRaw,
    close
  };
}

test("mcp-server exposes all 8 tools, handles errors safely, and shuts down broker on stdin close", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const a = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const a = 2;\n");

  const harness = startMcpHarness(buildEnv(binDir), repo);
  t.after(async () => {
    if (harness.child.exitCode === null) {
      harness.child.kill("SIGTERM");
    }
  });

  const init = await harness.request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" }
  });
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(init.result.serverInfo.name, "codex-companion");
  harness.notify("notifications/initialized", {});

  const pong = await harness.request("ping");
  assert.deepEqual(pong.result, {});

  const listed = await harness.request("tools/list");
  assert.deepEqual(
    listed.result.tools.map((tool) => tool.name),
    [
      "codex_setup",
      "codex_review",
      "codex_adversarial_review",
      "codex_task",
      "codex_resume_candidate",
      "codex_status",
      "codex_result",
      "codex_cancel"
    ]
  );
  const codexSetupTool = listed.result.tools.find((tool) => tool.name === "codex_setup");
  assert.deepEqual(codexSetupTool.inputSchema.properties.threadMode.enum, [
    "mark-read",
    "unread",
    "archive",
    "ephemeral"
  ]);
  const codexTaskTool = listed.result.tools.find((tool) => tool.name === "codex_task");
  assert.deepEqual(codexTaskTool.inputSchema.properties.effort.enum, [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent"
  ]);
  assert.deepEqual(codexTaskTool.inputSchema.properties.threadMode.enum, [
    "mark-read",
    "unread",
    "archive",
    "ephemeral"
  ]);

  // Verify codex_setup.
  const setupRes = await harness.request("tools/call", {
    name: "codex_setup",
    arguments: { cwd: repo }
  });
  assert.equal(setupRes.result.isError, false);
  assert.match(setupRes.result.content[0].text, /Status: ready/);

  // Verify foreground review and progress notifications.
  const reviewRes = await harness.request("tools/call", {
    name: "codex_review",
    arguments: { cwd: repo },
    _meta: { progressToken: "prog-review" }
  });
  assert.equal(reviewRes.result.isError, false);
  assert.match(reviewRes.result.content[0].text, /No material issues found/);
  assert.equal(
    harness.notifications.some(
      (n) => n.method === "notifications/progress" && n.params?.progressToken === "prog-review"
    ),
    true
  );

  // Verify adversarial review.
  const advRes = await harness.request("tools/call", {
    name: "codex_adversarial_review",
    arguments: { cwd: repo, focus: "check empty state" }
  });
  assert.equal(advRes.result.isError, false);
  assert.match(advRes.result.content[0].text, /Missing empty-state guard/);

  // Verify codex_task in read-only mode, write mode, explicit threadId, and resumeLast.
  const task1 = await harness.request("tools/call", {
    name: "codex_task",
    arguments: { cwd: repo, prompt: "read-only diagnosis", sessionId: "mcp-sess-1" }
  });
  assert.equal(task1.result.isError, false);
  const task1Text = task1.result.content[0].text;
  assert.match(task1Text, /Handled the requested task/);
  const threadMatch = task1Text.match(/Codex session ID: (\S+)/);
  assert.ok(threadMatch, "expected Codex session ID in codex_task footer");
  const thread1 = threadMatch[1];

  const task2 = await harness.request("tools/call", {
    name: "codex_task",
    arguments: { cwd: repo, prompt: "second fresh task", write: true, fresh: true, sessionId: "mcp-sess-1" }
  });
  assert.equal(task2.result.isError, false);
  const thread2 = task2.result.content[0].text.match(/Codex session ID: (\S+)/)?.[1];
  assert.ok(thread2 && thread2 !== thread1);

  const resumeById = await harness.request("tools/call", {
    name: "codex_task",
    arguments: { cwd: repo, threadId: thread1, prompt: "continue thread 1", sessionId: "mcp-sess-1" }
  });
  assert.equal(resumeById.result.isError, false);
  assert.equal(JSON.parse(fs.readFileSync(fakeStatePath, "utf8")).lastTurnStart.threadId, thread1);

  const candidate = await harness.request("tools/call", {
    name: "codex_resume_candidate",
    arguments: { cwd: repo, sessionId: "mcp-sess-1" }
  });
  assert.equal(candidate.result.isError, false);
  assert.match(candidate.result.content[0].text, /"available": true/);

  const resumeLast = await harness.request("tools/call", {
    name: "codex_task",
    arguments: { cwd: repo, resumeLast: true, prompt: "follow up latest", sessionId: "mcp-sess-1" }
  });
  assert.equal(resumeLast.result.isError, false);
  assert.match(resumeLast.result.content[0].text, /Resumed the prior run/);

  // Unknown tools and invalid arguments return errors without crashing the server.
  const unknownTool = await harness.request("tools/call", {
    name: "codex_nonexistent",
    arguments: { cwd: repo }
  });
  assert.equal(unknownTool.error.code, -32602);

  const badArgs = await harness.request("tools/call", {
    name: "codex_task",
    arguments: { cwd: repo, extraField: true }
  });
  assert.equal(badArgs.result.isError, true);
  assert.match(badArgs.result.content[0].text, /Unknown argument/);

  const badEffort = await harness.request("tools/call", {
    name: "codex_task",
    arguments: { cwd: repo, prompt: "invalid effort", effort: "turbo" }
  });
  assert.equal(badEffort.result.isError, true);
  assert.match(
    badEffort.result.content[0].text,
    /must be one of: none, minimal, low, medium, high, xhigh, max, ultra, persistent\./
  );

  const ultraTask = await harness.request("tools/call", {
    name: "codex_task",
    arguments: { cwd: repo, prompt: "deep check", effort: "ultra", fresh: true, sessionId: "mcp-sess-effort" }
  });
  assert.equal(ultraTask.result.isError, false);
  assert.equal(JSON.parse(fs.readFileSync(fakeStatePath, "utf8")).lastTurnStart.effort, "ultra");

  const stillAlive = await harness.request("ping");
  assert.deepEqual(stillAlive.result, {});

  const badVersionInit = await harness.request("initialize", {
    protocolVersion: "2099-01-01",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" }
  });
  assert.equal(badVersionInit.result.protocolVersion, "2025-03-26");

  // Closing stdin should shut down the broker and exit the MCP server cleanly with code 0.
  const socketsAllowed = await canConnectLocalSockets();
  await t.test("shared workspace broker is active before stdin closes", (sub) => {
    if (!socketsAllowed) {
      sub.skip("local Unix socket connect blocked by sandbox (EPERM)");
      return;
    }
    assert.notEqual(loadBrokerSession(repo), null);
  });
  const exit = await harness.close();
  assert.equal(exit.code, 0, harness.getStderr());
  assert.equal(loadBrokerSession(repo), null);

  // Foreground MCP tasks must record executionMode "in-process" with pid: null so cancel cannot kill the host server.
  const trackedTask = listJobs(repo).find((job) => job.jobClass === "task");
  assert.equal(trackedTask?.executionMode, "in-process");
  assert.equal(trackedTask?.pid, null);
});

test("mcp-server handles background review and concurrent codex_status/codex_cancel during slow task", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "interruptible-slow-task");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello updated\n");

  const harness = startMcpHarness(buildEnv(binDir), repo);
  t.after(async () => {
    if (harness.child.exitCode === null) {
      harness.child.kill("SIGTERM");
    }
  });

  await harness.request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" }
  });
  harness.notify("notifications/initialized", {});

  // Background review over MCP should return a jobId and finish cleanly.
  const bgReview = await harness.request("tools/call", {
    name: "codex_review",
    arguments: { cwd: repo, background: true, sessionId: "mcp-bg" }
  });
  assert.equal(bgReview.result.isError, false);
  const bgJobId = bgReview.result.content[0].text.match(/(review-[a-z0-9-]+)/)?.[1];
  assert.ok(bgJobId);

  const waitedStatus = await harness.request("tools/call", {
    name: "codex_status",
    arguments: { cwd: repo, jobId: bgJobId, wait: true, timeoutMs: 15000 }
  });
  assert.equal(waitedStatus.result.isError, false);
  assert.match(waitedStatus.result.content[0].text, /completed/);

  const bgResult = await harness.request("tools/call", {
    name: "codex_result",
    arguments: { cwd: repo, jobId: bgJobId }
  });
  assert.equal(bgResult.result.isError, false);
  assert.match(bgResult.result.content[0].text, /No material issues found/);

  // Slow background task with concurrent status polling and cancellation.
  const slowBgTask = await harness.request("tools/call", {
    name: "codex_task",
    arguments: { cwd: repo, prompt: "slow work", background: true, sessionId: "mcp-bg" }
  });
  const slowJobId = slowBgTask.result.content[0].text.match(/(task-[a-z0-9-]+)/)?.[1];
  assert.ok(slowJobId);

  // Wait for the task to enter queued or running state while verifying concurrent ping, notifications/cancelled, and status calls.
  harness.sendRaw({
    jsonrpc: "2.0",
    id: 777,
    method: "tools/call",
    params: {
      name: "codex_status",
      arguments: { cwd: repo, jobId: slowJobId, wait: true, timeoutMs: 10000 }
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  harness.notify("notifications/cancelled", { requestId: 777 });

  const [statusDuring, pingDuring] = await Promise.all([
    harness.request("tools/call", {
      name: "codex_status",
      arguments: { cwd: repo, jobId: slowJobId }
    }),
    harness.request("ping")
  ]);
  assert.equal(statusDuring.result.isError, false);
  assert.deepEqual(pingDuring.result, {});
  assert.equal(
    harness.rawResponses.some((entry) => entry.id === 777),
    false
  );

  // Closing MCP stdin while a detached background job is still active must preserve the shared workspace broker.
  const closeWhileActive = await harness.close();
  assert.equal(closeWhileActive.code, 0, harness.getStderr());
  const socketsAllowed = await canConnectLocalSockets();
  await t.test("shared workspace broker remains active while detached background job runs", (sub) => {
    if (!socketsAllowed) {
      sub.skip("local Unix socket connect blocked by sandbox (EPERM)");
      return;
    }
    assert.notEqual(loadBrokerSession(repo), null);
  });
  assert.equal(
    harness.rawResponses.some((entry) => entry.id === 777),
    false
  );

  const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");
  const cancelled = run("node", [SCRIPT, "cancel", slowJobId, "--cwd", repo, "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(JSON.parse(cancelled.stdout).status, "cancelled");

  const broker = loadBrokerSession(repo);
  if (broker) {
    if (broker.endpoint) {
      await sendBrokerShutdown(broker.endpoint).catch(() => {});
    }
    teardownBrokerSession(broker);
    clearBrokerSession(repo);
  }
});

test("mcp-server rejects invalid JSON-RPC envelopes and aborts slow foreground codex_task on notifications/cancelled", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "interruptible-slow-task");
  initGitRepo(repo);

  const harness = startMcpHarness(buildEnv(binDir), repo);
  t.after(async () => {
    if (harness.child.exitCode === null) {
      harness.child.kill("SIGTERM");
    }
  });

  await harness.request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" }
  });
  harness.notify("notifications/initialized", {});

  harness.sendRaw({ jsonrpc: "1.0", id: 901, method: "ping" });
  harness.sendRaw({ jsonrpc: "2.0", id: { nested: 1 }, method: "ping" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const versionErr = harness.rawResponses.find((entry) => entry.id === 901);
  assert.equal(versionErr?.error?.code, -32600);
  const badIdErr = harness.notifications.find(
    (entry) => entry.error?.code === -32600 && /request id/i.test(entry.error?.message ?? "")
  );
  assert.ok(badIdErr);

  harness.sendRaw({
    jsonrpc: "2.0",
    id: 902,
    method: "tools/call",
    params: {
      name: "codex_task",
      arguments: { cwd: repo, prompt: "slow foreground work", write: true, sessionId: "mcp-cancel-fg" }
    }
  });

  let runningJob = null;
  for (let i = 0; i < 40; i += 1) {
    runningJob = listJobs(repo).find((job) => job.sessionId === "mcp-cancel-fg" && job.status === "running");
    if (runningJob) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(runningJob, "expected foreground MCP task to enter running state");

  harness.notify("notifications/cancelled", { requestId: 902 });
  let cancelledJob = null;
  for (let i = 0; i < 40; i += 1) {
    cancelledJob = listJobs(repo).find((job) => job.id === runningJob.id);
    if (cancelledJob?.status === "cancelled") {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(cancelledJob?.status, "cancelled");

  const closeExit = await harness.close();
  assert.equal(closeExit.code, 0, harness.getStderr());
  assert.equal(
    harness.rawResponses.some((entry) => entry.id === 902),
    false
  );
});

test("MCP server rejects id: null, handles JSON-RPC 2.0 batches, rejects missing cwd, and flags failed codex_result", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "review-ok");
  initGitRepo(repo);

  const harness = startMcpHarness(buildEnv(binDir), repo);
  t.after(async () => {
    if (harness.child.exitCode === null) {
      harness.child.kill("SIGTERM");
    }
  });

  await harness.request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" }
  });
  harness.notify("notifications/initialized", {});

  harness.sendRaw({ jsonrpc: "2.0", id: null, method: "ping" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  const nullIdErr = harness.notifications.find(
    (entry) => entry.error?.code === -32600 && /request id/i.test(entry.error?.message ?? "")
  );
  assert.ok(nullIdErr);

  // Notification-only batch must produce zero responses.
  harness.sendRaw([{ jsonrpc: "2.0", method: "notifications/initialized" }]);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(harness.rawBatches.length, 0);

  // Empty batch returns a single -32600 error object.
  harness.sendRaw([]);
  await new Promise((resolve) => setTimeout(resolve, 80));
  const emptyBatchErr = harness.notifications.find(
    (entry) => entry.error?.code === -32600 && /Invalid JSON-RPC request/i.test(entry.error?.message ?? "")
  );
  assert.ok(emptyBatchErr);

  // Mixed batch returns one array with only request responses.
  harness.sendRaw([
    { jsonrpc: "2.0", id: 951, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 952, method: "unknown/method" }
  ]);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(harness.rawBatches.length, 1);
  const batch = harness.rawBatches[0];
  assert.equal(batch.length, 2);
  assert.deepEqual(
    batch.find((item) => item.id === 951)?.result,
    {}
  );
  assert.equal(batch.find((item) => item.id === 952)?.error?.code, -32601);

  const badCwdResponse = await harness.request("tools/call", {
    name: "codex_task",
    arguments: {
      cwd: path.join(repo, "does-not-exist"),
      prompt: "inspect"
    }
  });
  assert.equal(badCwdResponse.result.isError, true);
  assert.match(badCwdResponse.result.content[0].text, /Workspace directory does not exist/);

  const failedJob = {
    id: "task-failed-mcp",
    kind: "task",
    title: "Failed MCP Task",
    jobClass: "task",
    status: "failed",
    phase: "failed",
    workspaceRoot: repo,
    errorMessage: "Build failed.",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:05.000Z",
    result: {
      rawOutput: "Partial log."
    }
  };
  writeJobFile(repo, failedJob.id, failedJob);
  saveState(repo, {
    version: 1,
    config: { stopReviewGate: false },
    jobs: [failedJob]
  });

  const failedResultResponse = await harness.request("tools/call", {
    name: "codex_result",
    arguments: {
      cwd: repo,
      jobId: "task-failed-mcp"
    }
  });
  assert.equal(failedResultResponse.result.isError, true);
  assert.match(failedResultResponse.result.content[0].text, /^Codex task failed: Build failed\./);
  assert.match(failedResultResponse.result.content[0].text, /Partial output:\nPartial log\./);

  const closeExit = await harness.close();
  assert.equal(closeExit.code, 0, harness.getStderr());
});

test("MCP server rejects scalar params, batched initialize, and incomplete initialize params", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "review-ok");
  initGitRepo(repo);

  const harness = startMcpHarness(buildEnv(binDir), repo);
  t.after(async () => {
    if (harness.child.exitCode === null) {
      harness.child.kill("SIGTERM");
    }
  });

  // Incomplete initialize params must fail with -32602.
  const badInit = await harness.request("initialize", { protocolVersion: "2025-03-26" });
  assert.equal(badInit.error?.code, -32602);

  // Valid initialize succeeds.
  const goodInit = await harness.request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" }
  });
  assert.equal(goodInit.result.protocolVersion, "2025-03-26");
  harness.notify("notifications/initialized", {});

  // Scalar params on ping must fail with -32602.
  const scalarParamsResp = await harness.request("ping", "invalid-scalar");
  assert.equal(scalarParamsResp.error?.code, -32602);

  // Batched initialize must fail with -32600.
  const batchesBefore = harness.rawBatches.length;
  harness.sendRaw([
    {
      jsonrpc: "2.0",
      id: 975,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", clientInfo: { name: "batch", version: "1.0" } }
    }
  ]);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(harness.rawBatches.length, batchesBefore + 1);
  assert.equal(harness.rawBatches[batchesBefore][0]?.id, 975);
  assert.equal(harness.rawBatches[batchesBefore][0]?.error?.code, -32600);

  const closeExit = await harness.close();
  assert.equal(closeExit.code, 0, harness.getStderr());
});

test("MCP server supports global threadMode setup, per-run overrides, footers, and ephemeral resume conflicts", async (t) => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir, "review-ok");
  initGitRepo(repo);

  const env = buildEnv(binDir);
  delete env.PLUGIN_DATA;
  env.CODEX_PLUGIN_DATA = pluginDataDir;

  const harness = startMcpHarness(env, repo);
  t.after(async () => {
    if (harness.child.exitCode === null) {
      harness.child.kill("SIGTERM");
    }
  });

  await harness.request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" }
  });
  harness.notify("notifications/initialized", {});

  const setupRes = await harness.request("tools/call", {
    name: "codex_setup",
    arguments: { cwd: repo, threadMode: "archive" }
  });
  assert.equal(setupRes.result.isError, false);
  assert.match(setupRes.result.content[0].text, /- default thread mode: archive/);
  assert.match(setupRes.result.content[0].text, /Set the default thread mode to archive for all workspaces\./);

  const archivedTask = await harness.request("tools/call", {
    name: "codex_task",
    arguments: { cwd: repo, prompt: "archive this task", sessionId: "mcp-mode-sess" }
  });
  assert.equal(archivedTask.result.isError, false);
  const archivedText = archivedTask.result.content[0].text;
  const archivedThreadId = archivedText.match(/Codex session ID: (\S+)/)?.[1];
  assert.ok(archivedThreadId);
  assert.match(archivedText, new RegExp(`Resume with the plugin: /codex-rescue --thread-id ${archivedThreadId}`));
  assert.match(archivedText, new RegExp(`Unarchive in Codex before running: codex resume ${archivedThreadId}`));

  const ephemeralTask = await harness.request("tools/call", {
    name: "codex_task",
    arguments: { cwd: repo, prompt: "skip history", threadMode: "ephemeral", sessionId: "mcp-mode-sess" }
  });
  assert.equal(ephemeralTask.result.isError, false);
  const ephemeralText = ephemeralTask.result.content[0].text;
  assert.doesNotMatch(ephemeralText, /Codex session ID:/);
  assert.match(ephemeralText, /Job ID: task-/);

  const conflictResumeLast = await harness.request("tools/call", {
    name: "codex_task",
    arguments: { cwd: repo, prompt: "bad", resumeLast: true, threadMode: "ephemeral", sessionId: "mcp-mode-sess" }
  });
  assert.equal(conflictResumeLast.result.isError, true);
  assert.match(
    conflictResumeLast.result.content[0].text,
    /Cannot use threadMode "ephemeral" with resumeLast or threadId\. Choose mark-read, unread, or archive to resume a thread\./
  );

  const conflictThreadId = await harness.request("tools/call", {
    name: "codex_task",
    arguments: { cwd: repo, prompt: "bad", threadId: archivedThreadId, threadMode: "ephemeral", sessionId: "mcp-mode-sess" }
  });
  assert.equal(conflictThreadId.result.isError, true);
  assert.match(
    conflictThreadId.result.content[0].text,
    /Cannot use threadMode "ephemeral" with resumeLast or threadId\./
  );

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.equal(fakeState.archivedThreads.includes(archivedThreadId), true);

  const closeExit = await harness.close();
  assert.equal(closeExit.code, 0, harness.getStderr());
});
