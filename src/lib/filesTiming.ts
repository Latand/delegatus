import type { FilesBuildTiming } from "@/app/api/files/response";
import { observeByteStream, responseBytes } from "./http/gzipResponse";
import { createLoopLogSink, viewerLoopMonitor } from "./viewerLoopMonitor";

export type FilesTiming = {
  caller: "owner" | "member" | "agent" | null;
  saved: boolean;
  wait?: { start: number; job: { dispatched?: number } };
  queueMs?: number;
  storesMs?: number;
  assembleMs?: number;
  jsonMs?: number;
  gzipMs?: number;
};

// A reader can leave during a build or join another queue after a refusal.
export function endQueueWait(row: FilesTiming, end: number) {
  if (!row.wait) return;
  const { start, job } = row.wait;
  row.queueMs = (row.queueMs ?? 0) + Math.max(0, Math.min(end, job.dispatched ?? end) - start);
  row.wait = undefined;
}

// Only the request that performed a fresh build receives its phase totals.
export function addBuildTiming(row: FilesTiming, build: FilesBuildTiming & { gzipMs?: string }) {
  for (const key of ["storesMs", "assembleMs", "jsonMs", "gzipMs"] as const) {
    const ms = Number(build[key]);
    if (Number.isFinite(ms)) row[key] = (row[key] ?? 0) + ms;
  }
}

const round = (ms?: number | null) => ms == null ? null : Math.round(ms * 10) / 10;
type Handler = (request: Request, timing?: FilesTiming) => Promise<Response>;

export function timedFiles(handler: Handler, sink = createLoopLogSink(), now = () => performance.now(), loop = viewerLoopMonitor) {
  // One token per second. Reserve the second burst token for slow reads.
  let tokens = 2, last = now(), omitted = 0;
  return async (request: Request): Promise<Response> => {
    const view = new URL(request.url).searchParams.get("view");
    if (request.method !== "GET" || view === "storage-health") return handler(request);
    const start = now(), pauses = loop.pauseReader();
    const row: FilesTiming = { caller: null, saved: false };
    let stream: ReturnType<typeof observeByteStream>;
    let ready: number | undefined, bodyPauses: typeof pauses | undefined, finished = false;
    const finish = (status: number | "aborted", bytes?: number, handover = false) => {
      if (finished) return;
      finished = true;
      request.signal.removeEventListener("abort", abort);
      const end = now(), elapsed = end - start;
      tokens = Math.min(2, tokens + (end - last) / 1000);
      last = end;
      if (tokens < (elapsed > 1000 ? 1 : 2)) { omitted++; return; }
      tokens--;
      endQueueWait(row, end);
      const { caller, saved, queueMs, storesMs, assembleMs, jsonMs, gzipMs } = row;
      const total = (ready ?? end) - start;
      // Pause overlaps the phases. Body handover follows response preparation.
      const rest = total - (queueMs ?? 0) - (storesMs ?? 0) - (assembleMs ?? 0) - (jsonMs ?? 0) - (gzipMs ?? 0);
      const measured = {
        summary: view === "summary", caller, status, saved, bytes: bytes ?? null,
        readyMs: ready === undefined ? null : round(total), elapsedMs: round(elapsed),
        queueMs: round(queueMs), storesMs: round(storesMs), assembleMs: round(assembleMs),
        jsonMs: round(jsonMs), gzipMs: round(gzipMs), restMs: round(rest),
        bodyMs: handover && ready !== undefined ? round(end - ready) : null,
        omitted,
      };
      omitted = 0;
      loop.resolvePause(end, late => {
        const overlap = pauses(end, late), bodyPause = bodyPauses?.(end, late);
        const dropped = sink.dropped();
        sink.enqueue(`[files timing] ${JSON.stringify({
          ...measured,
          pauseOverlapMs: overlap === null ? null : round(Math.max(0, overlap - (bodyPause ?? 0))),
          bodyPauseMs: round(bodyPause),
        })}`);
        if (sink.dropped() !== dropped) omitted += measured.omitted + 1;
      });
    };
    const abort = () => finish("aborted", stream?.offset, ready !== undefined);
    request.signal.addEventListener("abort", abort, { once: true });
    if (request.signal.aborted) abort();
    try {
      const response = await handler(request, row);
      ready = now();
      if (finished) return response;
      stream = observeByteStream(response.body, (bytes, left) => finish(left ? "aborted" : response.status, bytes, true));
      if (stream) bodyPauses = loop.pauseReader();
      else finish(response.status, responseBytes(response));
      return response;
    } catch (error) {
      finish(request.signal.aborted ? "aborted" : 500);
      throw error;
    }
  };
}
