// Modified from openai/codex-plugin-cc for Google Antigravity.
/**
 * @typedef {Error & { data?: unknown, rpcCode?: number, transport?: string, code?: string }} ProtocolError
 * @typedef {import("./app-server-protocol").AppServerMethod} AppServerMethod
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").AppServerNotificationHandler} AppServerNotificationHandler
 * @typedef {import("./app-server-protocol").ClientInfo} ClientInfo
 * @typedef {import("./app-server-protocol").CodexAppServerClientOptions} CodexAppServerClientOptions
 * @typedef {import("./app-server-protocol").InitializeCapabilities} InitializeCapabilities
 */
import fs from "node:fs";
import net from "node:net";
import process from "node:process";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { parseBrokerEndpoint } from "./broker-endpoint.mjs";
import {
  BROKER_PROTOCOL_VERSION,
  clearBrokerSessionIfMatchingLocked,
  ensureBrokerSession,
  loadBrokerSession
} from "./broker-lifecycle.mjs";
import { buildSpawnSpec, terminateProcessTree } from "./process.mjs";

const PLUGIN_MANIFEST_URL = new URL("../../plugin.json", import.meta.url);
const PLUGIN_MANIFEST = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_URL, "utf8"));

export const BROKER_ENDPOINT_ENV = "CODEX_COMPANION_APP_SERVER_ENDPOINT";
export const BROKER_BUSY_RPC_CODE = -32001;
const INCOMPATIBLE_BROKER_ERROR_CODE = "EBROKER_INCOMPATIBLE";
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_INITIALIZE_TIMEOUT_MS = 10000;
const BROKER_CLOSE_DESTROY_TIMEOUT_MS = 250;
const SPAWNED_EXIT_CLOSE_FALLBACK_MS = 250;

/** @type {ClientInfo} */
const DEFAULT_CLIENT_INFO = {
  title: "Codex Plugin (Antigravity)",
  name: "Antigravity",
  version: PLUGIN_MANIFEST.version ?? "0.0.0"
};

/** @type {InitializeCapabilities} */
const DEFAULT_CAPABILITIES = {
  experimentalApi: true,
  requestAttestation: false,
  optOutNotificationMethods: [
    "item/agentMessage/delta",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/summaryPartAdded",
    "item/reasoning/textDelta"
  ]
};

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function createProtocolError(message, data) {
  const error = /** @type {ProtocolError} */ (new Error(message));
  error.data = data;
  if (data?.code !== undefined) {
    error.rpcCode = data.code;
  }
  return error;
}

/** Creates an AbortError compatible with standard cancellation checks. */
function createAbortError(message = "Operation aborted.") {
  const error = /** @type {ProtocolError} */ (new Error(message));
  error.name = "AbortError";
  return error;
}

class AppServerClientBase {
  constructor(cwd, options = {}) {
    this.cwd = cwd;
    this.options = options;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
    this.closing = false;
    this.exitResolved = false;
    this.exitError = null;
    /** @type {AppServerNotificationHandler | null} */
    this.notificationHandler = null;
    this.lineBuffer = "";
    this.transport = "unknown";

    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  /**
   * @template {AppServerMethod} M
   * @param {M} method
   * @param {import("./app-server-protocol").AppServerRequestParams<M>} params
   * @param {{ timeoutMs?: number | null, signal?: AbortSignal | null }} [requestOptions]
   * @returns {Promise<import("./app-server-protocol").AppServerResponse<M>>}
   */
  request(method, params, requestOptions = {}) {
    if (this.closing || this.exitResolved) {
      return Promise.reject(this.exitError ?? new Error("codex app-server client is closed."));
    }
    const signal = requestOptions?.signal ?? null;
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    const id = this.nextId;
    this.nextId += 1;
    const timeoutMs = requestOptions?.timeoutMs ?? null;

    return new Promise((resolve, reject) => {
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        this.pending.delete(id);
        cleanup();
        reject(createAbortError());
      };
      if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          cleanup();
          const timeoutError = createProtocolError(`codex app-server ${method} timed out after ${timeoutMs}ms.`);
          timeoutError.code = "ETIMEDOUT";
          reject(timeoutError);
        }, timeoutMs);
        timer.unref?.();
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        method,
        resolve(value) {
          cleanup();
          resolve(value);
        },
        reject(error) {
          cleanup();
          reject(error);
        }
      });
      try {
        this.sendMessage({ id, method, params });
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        reject(error);
      }
    });
  }

  notify(method, params = {}) {
    if (this.closing || this.exitResolved) {
      return;
    }
    this.sendMessage({ method, params });
  }

  handleChunk(chunk) {
    this.lineBuffer += chunk;
    let newlineIndex = this.lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.lineBuffer.slice(0, newlineIndex);
      this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
      this.handleLine(line);
      newlineIndex = this.lineBuffer.indexOf("\n");
    }
  }

  handleLine(line) {
    if (!line.trim()) {
      return;
    }

    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.handleExit(createProtocolError(`Failed to parse codex app-server JSONL: ${error.message}`, { line }));
      return;
    }

    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.handleExit(createProtocolError("Received non-object JSONL frame from codex app-server.", { line }));
      return;
    }

    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message);
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);

      if (message.error) {
        pending.reject(createProtocolError(message.error.message ?? `codex app-server ${pending.method} failed.`, message.error));
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }

    if (message.method && this.notificationHandler) {
      this.notificationHandler(/** @type {AppServerNotification} */ (message));
    }
  }

  handleServerRequest(message) {
    this.sendMessage({
      id: message.id,
      error: buildJsonRpcError(-32601, `Unsupported server request: ${message.method}`)
    });
  }

  handleExit(error) {
    if (this.exitResolved) {
      return;
    }

    this.exitResolved = true;
    this.exitError = error ?? null;

    for (const pending of this.pending.values()) {
      pending.reject(this.exitError ?? new Error("codex app-server connection closed."));
    }
    this.pending.clear();
    this.resolveExit(undefined);
  }

  sendMessage(_message) {
    throw new Error("sendMessage must be implemented by subclasses.");
  }
}

class SpawnedCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "direct";
  }

  async initialize() {
    const signal = this.options.signal ?? null;
    if (signal?.aborted) {
      throw createAbortError();
    }
    const env = this.options.env ?? process.env;
    const spec = buildSpawnSpec("codex", ["app-server"], { cwd: this.cwd, env });
    if (spec.missing) {
      const error = /** @type {NodeJS.ErrnoException} */ (new Error("spawn codex ENOENT"));
      error.code = "ENOENT";
      throw error;
    }
    this.proc = spawn(spec.command, spec.args, {
      cwd: this.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: spec.shell,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      windowsHide: true
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");

    this.proc.stdin.on("error", (error) => {
      this.handleExit(error);
    });

    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    this.proc.on("error", (error) => {
      this.handleExit(error);
    });

    let exitObserved = false;
    let exitedCode = null;
    let exitedSignal = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let exitFallbackTimer = null;

    const finalizeProcessExit = () => {
      if (exitFallbackTimer) {
        clearTimeout(exitFallbackTimer);
        exitFallbackTimer = null;
      }
      const stderr = this.stderr.trim();
      const detail =
        exitedCode === 0
          ? null
          : createProtocolError(
              `codex app-server exited unexpectedly (${exitedSignal ? `signal ${exitedSignal}` : `exit ${exitedCode}`}).${stderr ? `\n${stderr}` : ""}`
            );
      this.handleExit(detail);
    };

    this.proc.on("exit", (code, signal) => {
      exitObserved = true;
      exitedCode = code;
      exitedSignal = signal;
      exitFallbackTimer = setTimeout(finalizeProcessExit, SPAWNED_EXIT_CLOSE_FALLBACK_MS);
      exitFallbackTimer.unref?.();
    });

    this.proc.on("close", (code, signal) => {
      if (!exitObserved) {
        exitedCode = code;
        exitedSignal = signal;
      }
      finalizeProcessExit();
    });

    this.readline = readline.createInterface({ input: this.proc.stdout });
    this.readline.on("line", (line) => {
      this.handleLine(line);
    });

    await this.request(
      "initialize",
      {
        clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
        capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES
      },
      {
        timeoutMs: this.options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS,
        signal: this.options.signal ?? null
      }
    );
    this.notify("initialized", {});
  }

  async close() {
    if (this.closing) {
      await this.exitPromise;
      return;
    }

    this.closing = true;

    if (this.readline) {
      this.readline.close();
    }

    if (!this.proc) {
      this.handleExit(null);
      return;
    }

    if (!this.proc.killed) {
      try {
        this.proc.stdin.end();
      } catch {
        // Ignore already-ended stdin during shutdown.
      }
      if (this.proc.exitCode === null) {
        setTimeout(() => {
          if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
            // On Windows, kill the entire child tree including any .cmd shim wrapper.
            if (process.platform === "win32") {
              try {
                terminateProcessTree(this.proc.pid);
              } catch {
                // Best-effort cleanup inside an unref'd timer.
              }
            } else {
              try {
                this.proc.kill("SIGTERM");
              } catch {
                // Ignore already-exited process.
              }
            }
          }
        }, 50).unref?.();
      }
    }

    await this.exitPromise;
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const stdin = this.proc?.stdin;
    if (!stdin) {
      throw new Error("codex app-server stdin is not available.");
    }
    stdin.write(line);
  }
}

class BrokerCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "broker";
    this.endpoint = options.brokerEndpoint;
  }

  async initialize() {
    const signal = this.options.signal ?? null;
    if (signal?.aborted) {
      throw createAbortError();
    }
    const target = parseBrokerEndpoint(this.endpoint);
    const connectTimeoutMs = this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

    await new Promise((resolve, reject) => {
      let settled = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let connectTimer = null;
      const cleanup = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        signal?.removeEventListener("abort", onAbort);
      };
      const finishResolve = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(undefined);
      };
      const finishReject = (error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      };
      const onAbort = () => {
        const abortError = createAbortError();
        finishReject(abortError);
        this.socket?.destroy();
      };

      this.socket = net.createConnection({ path: target.path });
      this.socket.setEncoding("utf8");

      if (typeof connectTimeoutMs === "number" && Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0) {
        connectTimer = setTimeout(() => {
          const timeoutError = createProtocolError(`Timed out connecting to Codex broker after ${connectTimeoutMs}ms.`);
          timeoutError.code = "ETIMEDOUT";
          finishReject(timeoutError);
          this.socket?.destroy(timeoutError);
        }, connectTimeoutMs);
        connectTimer.unref?.();
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      this.socket.on("connect", finishResolve);
      this.socket.on("data", (chunk) => {
        this.handleChunk(chunk);
      });
      this.socket.on("error", (error) => {
        finishReject(error);
        this.handleExit(error);
      });
      this.socket.on("close", () => {
        if (!settled) {
          finishReject(this.exitError ?? new Error("codex app-server broker connection closed before connecting."));
        }
        this.handleExit(this.exitError);
      });
    });

    const requestedCapabilities = this.options.capabilities ?? DEFAULT_CAPABILITIES;
    const initResult = await this.request(
      "initialize",
      {
        clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
        capabilities: requestedCapabilities
      },
      {
        timeoutMs: this.options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS,
        signal
      }
    );
    const requestedExperimentalApi = Boolean(requestedCapabilities?.experimentalApi);
    const brokerProtocolVersion =
      initResult && "brokerProtocolVersion" in initResult ? initResult.brokerProtocolVersion : undefined;
    const brokerCapabilities =
      initResult && "capabilities" in initResult ? initResult.capabilities : undefined;
    const brokerSupportsExperimentalApi =
      brokerProtocolVersion === BROKER_PROTOCOL_VERSION || brokerCapabilities?.experimentalApi === true;
    if (requestedExperimentalApi && !brokerSupportsExperimentalApi && this.options.allowDirectFallback !== false) {
      const incompatibleError = createProtocolError(
        "Shared Codex broker does not advertise required experimentalApi support."
      );
      incompatibleError.code = INCOMPATIBLE_BROKER_ERROR_CODE;
      throw incompatibleError;
    }
    this.notify("initialized", {});
  }

  async close() {
    if (this.closing) {
      await this.exitPromise;
      return;
    }

    this.closing = true;
    if (!this.socket) {
      this.handleExit(null);
      return;
    }

    if (!this.socket.destroyed) {
      try {
        this.socket.end();
      } catch {
        this.socket.destroy();
      }
    }
    const destroyTimer = setTimeout(() => {
      if (!this.exitResolved && this.socket && !this.socket.destroyed) {
        this.socket.destroy();
      }
    }, BROKER_CLOSE_DESTROY_TIMEOUT_MS);
    destroyTimer.unref?.();
    try {
      await this.exitPromise;
    } finally {
      clearTimeout(destroyTimer);
    }
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const socket = this.socket;
    if (!socket) {
      throw new Error("codex app-server broker connection is not connected.");
    }
    socket.write(line);
  }
}

export class CodexAppServerClient {
  static async connect(cwd, options = {}) {
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    let brokerEndpoint = null;
    let loadedFromSession = false;
    const pinnedEnvEndpoint = options.brokerEndpoint ?? options.env?.[BROKER_ENDPOINT_ENV] ?? process.env[BROKER_ENDPOINT_ENV] ?? null;
    if (!options.disableBroker) {
      brokerEndpoint = pinnedEnvEndpoint;
      if (!brokerEndpoint && options.reuseExistingBroker) {
        brokerEndpoint = loadBrokerSession(cwd)?.endpoint ?? null;
        loadedFromSession = Boolean(brokerEndpoint);
      }
      if (!brokerEndpoint && !options.reuseExistingBroker) {
        const brokerSession = await ensureBrokerSession(cwd, { env: options.env });
        brokerEndpoint = brokerSession?.endpoint ?? null;
      }
      if (options.signal?.aborted) {
        throw createAbortError();
      }
    }
    if (!options.disableBroker && !brokerEndpoint && options.allowDirectFallback === false) {
      const error = /** @type {ProtocolError} */ (new Error("No active app-server broker session found."));
      error.transport = "broker";
      error.code = "ENOENT";
      throw error;
    }
    const client = brokerEndpoint
      ? new BrokerCodexAppServerClient(cwd, { ...options, brokerEndpoint })
      : new SpawnedCodexAppServerClient(cwd, options);
    try {
      await client.initialize();
      return client;
    } catch (error) {
      await client.close().catch(() => {});
      if (client.transport === "broker") {
        const taggedError = /** @type {ProtocolError} */ (error);
        taggedError.transport = "broker";
        const code = taggedError?.code;
        const isStaleSocketError =
          code === "ENOENT" || code === "ECONNREFUSED" || code === "EPIPE" || code === "ECONNRESET";
        const isPermissionError = code === "EPERM" || code === "EACCES";
        const isIncompatibleBroker = code === INCOMPATIBLE_BROKER_ERROR_CODE;
        if (isStaleSocketError && (loadedFromSession || !pinnedEnvEndpoint)) {
          await clearBrokerSessionIfMatchingLocked(cwd, brokerEndpoint).catch(() => {});
        }
        if (options.allowDirectFallback !== false && (isPermissionError || isStaleSocketError || isIncompatibleBroker)) {
          const directClient = new SpawnedCodexAppServerClient(cwd, options);
          try {
            await directClient.initialize();
            return directClient;
          } catch (directError) {
            await directClient.close().catch(() => {});
            throw directError;
          }
        }
      }
      throw error;
    }
  }
}
