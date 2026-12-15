import fs from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";

import type { RuntimeSocketRequest, RuntimeSocketResponse } from "@/lib/runtime/contracts";

import type { McpHealthProbeAdmissions } from "./mcpHealthProbeAdmission";

const MAX_REQUEST_BYTES = 16 * 1024;

export type McpHealthProbeAdmissionConsumer = Pick<McpHealthProbeAdmissions, "consume">;

interface BunFfiModule {
  FFIType: { i32: number };
  dlopen(path: string, symbols: Record<string, unknown>): {
    symbols: { dup: (fd: number) => number };
  };
}

let cachedDup: ((fd: number) => number) | null = null;

function duplicateDescriptor(fd: number): number {
  if (!cachedDup) {
    const runtimeRequire = createRequire(import.meta.url);
    const ffi = runtimeRequire(`bun:${"ffi"}`) as BunFfiModule;
    const library = ffi.dlopen(
      process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
      {
        dup: {
          args: [ffi.FFIType.i32],
          returns: ffi.FFIType.i32,
        },
      },
    );
    cachedDup = (sourceFd) => library.symbols.dup(sourceFd);
  }
  return cachedDup(fd);
}

export interface McpHealthProbeAdmissionChannel {
  childFd: number;
  channel: Duplex;
  closeChildFd(): void;
  close(): void;
}

/**
 * Create an unnamed, connected Unix channel for one managed MCP child.
 *
 * The temporary pathname exists only while the two endpoints connect. The
 * child receives a duplicated raw descriptor, so Bun owns no parent-side
 * stdio watcher whose descriptor can race with later process launches.
 */
export async function createMcpHealthProbeAdmissionChannel(signal?: AbortSignal): Promise<McpHealthProbeAdmissionChannel> {
  signal?.throwIfAborted();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-health-channel-"));
  const socketPath = path.join(directory, "channel.sock");
  const server = net.createServer({ pauseOnConnect: true });
  let accepted: net.Socket | undefined;
  let client: net.Socket | undefined;
  let childFd: number | null = null;
  let stopped = false;
  let onAbort: (() => void) | undefined;
  let onConnect: (() => void) | undefined;
  try {
    const endpoints = await new Promise<{ accepted: net.Socket; client: net.Socket }>((resolve, reject) => {
      let connected = false;
      const checkConnected = () => {
        if (connected && accepted && client) resolve({ accepted, client });
      };
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      server.once("error", reject);
      server.once("connection", (socket) => {
        if (stopped) {
          socket.destroy();
          return;
        }
        accepted = socket;
        checkConnected();
      });
      server.listen(socketPath, () => {
        if (stopped || signal?.aborted) return;
        try {
          client = net.createConnection(socketPath);
          onConnect = () => {
            connected = true;
            checkConnected();
          };
          client.once("connect", onConnect);
          client.once("error", reject);
        } catch (error) {
          reject(error);
        }
      });
    });
    signal?.throwIfAborted();
    const handle = (endpoints.client as net.Socket & { _handle?: { fd?: unknown } })._handle;
    if (!handle || !Number.isInteger(handle.fd) || Number(handle.fd) < 0) {
      throw new Error("MCP health admission channel descriptor is unavailable");
    }
    childFd = duplicateDescriptor(Number(handle.fd));
    if (childFd < 0) throw new Error("MCP health admission channel descriptor duplication failed");
    endpoints.client.destroy();
    fs.unlinkSync(socketPath);
    server.close();
    fs.rmdirSync(directory);

    const closeChildFd = () => {
      if (childFd === null) return;
      const fd = childFd;
      childFd = null;
      try { fs.closeSync(fd); } catch { /* already closed */ }
    };
    const close = () => {
      closeChildFd();
      if (!endpoints.accepted.destroyed) endpoints.accepted.destroy();
    };
    return {
      childFd,
      channel: endpoints.accepted,
      closeChildFd,
      close,
    };
  } catch (error) {
    stopped = true;
    if (childFd !== null) {
      try { fs.closeSync(childFd); } catch { /* already closed */ }
    }
    if (onConnect) client?.off("connect", onConnect);
    client?.destroy();
    accepted?.destroy();
    server.close();
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

export function serveMcpHealthProbeAdmissionChannel(
  channel: Duplex,
  admissions: McpHealthProbeAdmissionConsumer,
): () => void {
  let buffer = "";
  let handled = false;
  const finish = (response: RuntimeSocketResponse) => {
    if (handled) return;
    handled = true;
    channel.end(JSON.stringify(response) + "\n");
  };
  channel.on("data", (chunk: Buffer | string) => {
    if (handled) return;
    buffer += String(chunk);
    if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES) {
      finish({ id: "unknown", ok: false, error: "runtime request exceeds limit" });
      return;
    }
    const newline = buffer.indexOf("\n");
    if (newline < 0) return;
    try {
      const request = JSON.parse(buffer.slice(0, newline)) as RuntimeSocketRequest;
      if (!request.id || request.method !== "mcp-health-probe-admission") {
        finish({ id: request.id || "unknown", ok: false, error: "runtime request method is unsupported" });
        return;
      }
      finish({
        id: request.id,
        ok: true,
        result: admissions.consume(request.params?.capability),
      });
    } catch {
      finish({ id: "unknown", ok: false, error: "runtime request is malformed" });
    }
  });
  const close = () => {
    if (!channel.destroyed) channel.destroy();
  };
  channel.once("error", close);
  channel.resume();
  return close;
}
