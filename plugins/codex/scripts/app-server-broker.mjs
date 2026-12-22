#!/usr/bin/env node
// Modified from openai/codex-plugin-cc for Google Antigravity.

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { parseArgs } from "./lib/args.mjs";
import { BROKER_BUSY_RPC_CODE, CodexAppServerClient } from "./lib/app-server.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";
import {
  BROKER_PROTOCOL_VERSION,
  clearBrokerSessionIfMatchingLocked,
  unlinkIfExists
} from "./lib/broker-lifecycle.mjs";

const STREAMING_METHODS = new Set(["turn/start", "review/start", "thread/compact/start"]);
const BROKER_FAST_RPC_METHODS = new Set([
  "thread/read",
  "thread/readState/update",
  "thread/unarchive",
  "turn/interrupt"
]);
const BROKER_FAST_RPC_TIMEOUT_MS = 5000;
const BROKER_ARCHIVE_RPC_TIMEOUT_MS = 11000;
const BROKER_CONTROL_RPC_TIMEOUT_MS = 30000;
const DEFAULT_BROKER_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const BROKER_IDLE_TIMEOUT_ENV = "CODEX_COMPANION_BROKER_IDLE_MS";

/** Resolves the broker idle shutdown timeout in milliseconds, or null when disabled. */
function resolveBrokerIdleTimeoutMs(rawValue = process.env[BROKER_IDLE_TIMEOUT_ENV]) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return DEFAULT_BROKER_IDLE_TIMEOUT_MS;
  }
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

function buildStreamThreadIds(method, params, result) {
  const threadIds = new Set();
  if (params?.threadId) {
    threadIds.add(params.threadId);
  }
  if (method === "review/start" && result?.reviewThreadId) {
    threadIds.add(result.reviewThreadId);
  }
  return threadIds;
}

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function send(socket, message) {
  if (socket.destroyed) {
    return;
  }
  socket.write(`${JSON.stringify(message)}\n`);
}

function isInterruptRequest(message) {
  return message?.method === "turn/interrupt";
}

function writePidFile(pidFile) {
  if (!pidFile) {
    return;
  }
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, `${process.pid}\n`, "utf8");
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (subcommand !== "serve") {
    throw new Error(
      "Usage: node scripts/app-server-broker.mjs serve --endpoint <value> [--cwd <path>] [--pid-file <path>] [--log-file <path>] [--idle-timeout-ms <ms>]"
    );
  }

  const { options } = parseArgs(argv, {
    valueOptions: ["cwd", "pid-file", "log-file", "endpoint", "idle-timeout-ms"]
  });

  if (!options.endpoint) {
    throw new Error("Missing required --endpoint.");
  }

  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  const endpoint = String(options.endpoint);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const pidFile = options["pid-file"] ? path.resolve(options["pid-file"]) : null;
  const logFile = options["log-file"] ? path.resolve(options["log-file"]) : null;
  const sessionDir =
    listenTarget.kind === "unix"
      ? path.dirname(listenTarget.path)
      : pidFile
        ? path.dirname(pidFile)
        : logFile
          ? path.dirname(logFile)
          : null;
  const idleTimeoutMs = resolveBrokerIdleTimeoutMs(options["idle-timeout-ms"]);

  const appClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  let activeRequestSocket = null;
  let activeRequestInFlight = false;
  let activeStartStream = null;
  let activeStreamSocket = null;
  let activeStreamThreadIds = null;
  let activeStreamState = null;
  let idleTimer = null;
  let shuttingDown = false;
  let shutdownPromise = null;
  const sockets = new Set();

  /** Interrupts an orphaned active turn when its owning stream socket closes unexpectedly. */
  function interruptOrphanedStream(stream) {
    if (
      !stream ||
      shuttingDown ||
      stream.interruptDispatched ||
      !stream.primaryThreadId ||
      !stream.turnId
    ) {
      return;
    }
    stream.interruptDispatched = true;
    void appClient
      .request("turn/interrupt", {
        threadId: stream.primaryThreadId,
        turnId: stream.turnId
      })
      .catch(() => {});
  }

  /** Resets or arms the idle shutdown timer when no active clients remain. */
  function refreshIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (idleTimeoutMs === null || shuttingDown) {
      return;
    }
    if (sockets.size > 0 || activeRequestSocket || activeRequestInFlight || activeStreamSocket) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (shuttingDown || sockets.size > 0 || activeRequestSocket || activeRequestInFlight || activeStreamSocket) {
        return;
      }
      shutdown(server)
        .catch(() => {})
        .finally(() => {
          process.exit(0);
        });
    }, idleTimeoutMs);
  }

  function clearSocketOwnership(socket) {
    if (activeRequestSocket === socket) {
      activeRequestSocket = null;
    }
    if (activeStartStream && activeStartStream.socket === socket) {
      activeStartStream.disconnected = true;
    }
    const startInFlightForSocket = activeRequestInFlight && activeStartStream?.socket === socket;
    if (activeStreamSocket === socket) {
      const orphanedStream = activeStreamState;
      if (orphanedStream && orphanedStream.socket === socket) {
        orphanedStream.disconnected = true;
        if (!startInFlightForSocket) {
          interruptOrphanedStream(orphanedStream);
          activeStreamState = null;
        }
      }
      if (!startInFlightForSocket) {
        activeStreamSocket = null;
        activeStreamThreadIds = null;
      }
    } else if (activeStreamState && activeStreamState.socket === socket) {
      activeStreamState.disconnected = true;
      if (!startInFlightForSocket) {
        interruptOrphanedStream(activeStreamState);
        activeStreamState = null;
      }
    }
    refreshIdleTimer();
  }

  function routeNotification(message) {
    const activeStream = activeStreamState ?? activeStartStream;
    if (message.method === "turn/started" && activeStream) {
      const notifThreadId = message.params?.threadId ?? null;
      const notifTurnId = message.params?.turn?.id ?? null;
      if (!activeStream.primaryThreadId && notifThreadId) {
        activeStream.primaryThreadId = notifThreadId;
      }
      if (
        !activeStream.turnId &&
        notifTurnId &&
        (!notifThreadId || !activeStream.primaryThreadId || notifThreadId === activeStream.primaryThreadId)
      ) {
        activeStream.turnId = notifTurnId;
      }
    }

    const target =
      activeRequestSocket && !activeRequestSocket.destroyed
        ? activeRequestSocket
        : activeStreamSocket && !activeStreamSocket.destroyed
          ? activeStreamSocket
          : null;
    if (target) {
      send(target, message);
    }

    if (message.method === "turn/completed") {
      const threadId = message.params?.threadId ?? null;
      if (activeStartStream) {
        if (threadId) {
          activeStartStream.completedThreadsDuringStart.add(threadId);
        } else {
          activeStartStream.completedDuringStart = true;
        }
        const matchesKnownPrimary = !threadId || Boolean(activeStreamThreadIds && activeStreamThreadIds.has(threadId));
        if (matchesKnownPrimary) {
          activeStartStream.completed = true;
          activeStartStream.completedDuringStart = true;
          activeStreamSocket = null;
          activeStreamThreadIds = null;
          activeStreamState = null;
          refreshIdleTimer();
        }
      } else if (activeStreamState) {
        const matchesStream =
          !threadId ||
          (activeStreamThreadIds
            ? activeStreamThreadIds.has(threadId)
            : !activeStreamState.primaryThreadId || threadId === activeStreamState.primaryThreadId);
        if (matchesStream) {
          activeStreamState.completed = true;
          activeStreamSocket = null;
          activeStreamThreadIds = null;
          activeStreamState = null;
          refreshIdleTimer();
        }
      }
    }
  }

  /** Idempotently clears broker metadata first, closes server and app-server client, and unlinks broker files. */
  async function shutdown(server) {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shuttingDown = true;
    shutdownPromise = (async () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      const closeServer = new Promise((resolve) => server.close(resolve));
      for (const socket of sockets) {
        socket.end();
      }
      const forceDestroyTimer = setTimeout(() => {
        for (const socket of sockets) {
          socket.destroy();
        }
      }, 250);
      forceDestroyTimer.unref?.();
      await closeServer;
      clearTimeout(forceDestroyTimer);
      await clearBrokerSessionIfMatchingLocked(cwd, endpoint).catch(() => {});
      await appClient.close().catch(() => {});
      if (listenTarget.kind === "unix") {
        unlinkIfExists(listenTarget.path);
      }
      unlinkIfExists(pidFile);
      unlinkIfExists(logFile);
      if (sessionDir && fs.existsSync(sessionDir)) {
        try {
          fs.rmdirSync(sessionDir);
        } catch {
          // Preserve non-empty directories when caller placed other files there.
        }
      }
    })();
    return shutdownPromise;
  }

  appClient.setNotificationHandler(routeNotification);

  const server = net.createServer((socket) => {
    sockets.add(socket);
    refreshIdleTimer();
    socket.setEncoding("utf8");
    let buffer = "";
    let lineQueue = Promise.resolve();

    async function processSocketLine(line) {
      if (!line.trim()) {
        return;
      }

      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        send(socket, {
          id: null,
          error: buildJsonRpcError(-32700, `Invalid JSON: ${error.message}`)
        });
        return;
      }

      if (!message || typeof message !== "object" || Array.isArray(message)) {
        send(socket, {
          id: null,
          error: buildJsonRpcError(-32600, "Invalid JSON-RPC request.")
        });
        return;
      }

      if (message.id !== undefined && message.method === "initialize") {
        send(socket, {
          id: message.id,
          result: {
            userAgent: "codex-companion-broker",
            brokerProtocolVersion: BROKER_PROTOCOL_VERSION,
            capabilities: {
              experimentalApi: true
            }
          }
        });
        return;
      }

      if (message.method === "initialized" && message.id === undefined) {
        return;
      }

      if (message.id !== undefined && message.method === "broker/shutdown") {
        send(socket, { id: message.id, result: {} });
        await shutdown(server);
        process.exit(0);
      }

      if (message.id === undefined) {
        return;
      }

      const allowInterruptDuringActiveStream =
        isInterruptRequest(message) &&
        activeStreamSocket &&
        activeStreamSocket !== socket &&
        !activeRequestInFlight &&
        !activeRequestSocket;

      if (
        (activeRequestInFlight ||
          (activeRequestSocket && activeRequestSocket !== socket) ||
          (activeStreamSocket && activeStreamSocket !== socket)) &&
        !allowInterruptDuringActiveStream
      ) {
        send(socket, {
          id: message.id,
          error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is busy.")
        });
        return;
      }

      if (allowInterruptDuringActiveStream) {
        try {
          const result = await appClient.request(message.method, message.params ?? {}, {
            timeoutMs: BROKER_FAST_RPC_TIMEOUT_MS
          });
          send(socket, { id: message.id, result });
        } catch (error) {
          send(socket, {
            id: message.id,
            error: buildJsonRpcError(error.rpcCode ?? -32000, error.message, error.data?.data)
          });
        }
        return;
      }

      const isStreaming = STREAMING_METHODS.has(message.method);
      const localStream = isStreaming
        ? {
            socket,
            method: message.method,
            primaryThreadId: message.params?.threadId ?? null,
            turnId: message.params?.turnId ?? null,
            completedThreadsDuringStart: new Set(),
            completed: false,
            completedDuringStart: false,
            disconnected: false,
            interruptDispatched: false
          }
        : null;
      activeRequestInFlight = true;
      activeRequestSocket = socket.destroyed ? null : socket;
      activeStartStream = localStream;
      if (isStreaming) {
        activeStreamSocket = socket.destroyed ? null : socket;
        activeStreamThreadIds = message.params?.threadId ? new Set([message.params.threadId]) : null;
        activeStreamState = localStream;
      }

      try {
        const requestOptions = isStreaming
          ? {}
          : {
              timeoutMs: BROKER_FAST_RPC_METHODS.has(message.method)
                ? BROKER_FAST_RPC_TIMEOUT_MS
                : message.method === "thread/archive"
                  ? BROKER_ARCHIVE_RPC_TIMEOUT_MS
                  : BROKER_CONTROL_RPC_TIMEOUT_MS
            };
        const result = await appClient.request(message.method, message.params ?? {}, requestOptions);
        if (localStream) {
          const resolvedThreadId =
            (message.method === "review/start" ? result?.reviewThreadId : null) ??
            result?.threadId ??
            localStream.primaryThreadId ??
            null;
          const resolvedTurnId = result?.turn?.id ?? localStream.turnId ?? null;
          if (resolvedThreadId) {
            localStream.primaryThreadId = resolvedThreadId;
          }
          if (resolvedTurnId) {
            localStream.turnId = resolvedTurnId;
          }
        }
        send(socket, { id: message.id, result });
        if (isStreaming) {
          const streamThreadIds = buildStreamThreadIds(message.method, message.params ?? {}, result);
          const completedDuringStart =
            Boolean(localStream?.completedDuringStart) ||
            [...streamThreadIds].some((id) => localStream?.completedThreadsDuringStart?.has(id));
          const turnStillActive =
            !completedDuringStart &&
            !localStream?.completed &&
            (!result?.turn?.status || result.turn.status === "inProgress");
          if (localStream?.disconnected || socket.destroyed) {
            if (turnStillActive) {
              interruptOrphanedStream(localStream);
            }
            if (activeStreamSocket === socket || activeStreamState === localStream) {
              activeStreamSocket = null;
              activeStreamThreadIds = null;
              activeStreamState = null;
            }
          } else if (turnStillActive) {
            activeStreamSocket = socket;
            activeStreamThreadIds = streamThreadIds;
            activeStreamState = localStream;
          } else if (activeStreamSocket === socket || activeStreamState === localStream) {
            activeStreamSocket = null;
            activeStreamThreadIds = null;
            activeStreamState = null;
          }
        }
      } catch (error) {
        send(socket, {
          id: message.id,
          error: buildJsonRpcError(error.rpcCode ?? -32000, error.message, error.data?.data)
        });
        if (isStreaming && (activeStreamSocket === socket || activeStreamState === localStream)) {
          activeStreamSocket = null;
          activeStreamThreadIds = null;
          activeStreamState = null;
        }
      } finally {
        activeRequestInFlight = false;
        if (activeStartStream === localStream) {
          activeStartStream = null;
        }
        if (activeRequestSocket === socket) {
          activeRequestSocket = null;
        }
        if (localStream?.disconnected && (activeStreamSocket === socket || activeStreamState === localStream)) {
          activeStreamSocket = null;
          activeStreamThreadIds = null;
          activeStreamState = null;
        }
        refreshIdleTimer();
      }
    }

    socket.on("data", (chunk) => {
      refreshIdleTimer();
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
        lineQueue = lineQueue.then(() => processSocketLine(line)).catch((error) => {
          process.stderr.write(`Broker socket error: ${error instanceof Error ? error.message : String(error)}\n`);
        });
      }
    });

    socket.on("close", () => {
      sockets.delete(socket);
      clearSocketOwnership(socket);
    });

    socket.on("error", () => {
      sockets.delete(socket);
      clearSocketOwnership(socket);
    });
  });

  server.on("error", (error) => {
    process.stderr.write(`Broker server error: ${error instanceof Error ? error.message : String(error)}\n`);
    void shutdown(server)
      .catch(() => {})
      .finally(() => {
        process.exit(1);
      });
  });

  void appClient.exitPromise.then(() => {
    if (shuttingDown) {
      return;
    }
    void shutdown(server)
      .catch(() => {})
      .finally(() => {
        process.exit(1);
      });
  });

  process.on("SIGTERM", async () => {
    await shutdown(server);
    process.exit(0);
  });

  process.on("SIGINT", async () => {
    await shutdown(server);
    process.exit(0);
  });

  writePidFile(pidFile);

  server.listen(listenTarget.path, () => {
    refreshIdleTimer();
  });
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
