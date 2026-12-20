import "./fileScanner.workerMode";

import { listFilesWithProjectCatalog, type FileCatalogScan, type FileScanOptions } from "./scanner";
import { agentRegistry } from "./agent/registry";
import { stateLockAttempt, waitForStateLock } from "./state/lockWait";

type FileScannerWorkerRequest = {
  type: "scan";
  options: Omit<FileScanOptions, "onResourceSnapshot">;
  lockWaitMs?: number;
  resource?: boolean;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requestFrom(value: unknown): FileScannerWorkerRequest | null {
  if (!record(value) || value.type !== "scan" || !record(value.options)) return null;
  return value as FileScannerWorkerRequest;
}

function send(type: "resource" | "complete", snapshot: FileCatalogScan): void {
  process.stdout.write(`${JSON.stringify({ type, snapshot })}\n`);
}

async function run(value: unknown): Promise<void> {
  const request = requestFrom(value);
  if (!request) throw new Error("file scanner worker received an invalid request");
  // The cold registry constructor takes a schema writer transaction even for
  // a read-only scan. Admit it before any synchronous scanner projection uses
  // the facade. Only acquisition is retried; the scan's effects run once.
  await waitForStateLock("scanner.registry.open", () =>
    stateLockAttempt("scanner.registry.open", () => agentRegistry()), {
    waitMs: typeof request.lockWaitMs === "number" && Number.isFinite(request.lockWaitMs)
      ? Math.max(0, request.lockWaitMs) : 5 * 60_000,
    subject: "agent-registry",
  });
  const snapshot = await listFilesWithProjectCatalog(undefined, {
    ...request.options,
    onResourceSnapshot: request.resource === false ? undefined : (resource) => send("resource", resource),
  });
  send("complete", snapshot);
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  input += chunk;
  if (Buffer.byteLength(input) > 8 * 1024 * 1024) {
    process.stderr.write("file scanner worker input exceeded limit\n");
    process.exitCode = 1;
    process.stdin.destroy();
  }
});
process.stdin.on("end", () => {
  if (process.exitCode) return;
  try {
    void run(JSON.parse(input)).catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
});
