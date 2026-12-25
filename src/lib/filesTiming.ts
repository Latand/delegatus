import { observeByteStream } from "./http/gzipResponse";
import { createLoopLogSink, viewerLoopMonitor } from "./viewerLoopMonitor";

export type FilesTiming = {
  caller: "owner" | "member" | "agent" | null;
  saved: boolean;
  bytes?: number;
  queueMs?: number;
  storesMs?: number;
  assembleMs?: number;
  jsonMs?: number;
  gzipMs?: number;
};

// Only the disjoint marks of a build this request performed. The scan header
// and cached projections describe earlier work. flows and projects are totals.
export function addBuildTiming(row: FilesTiming, timing: string, gzipMs?: string) {
  for (const [, name, duration] of timing.matchAll(/files-([a-z-]+);dur=([\d.]+)/g)) {
    const ms = Number(duration);
    if (!Number.isFinite(ms)) continue;
    switch (name) {
      case "worker-queue": row.queueMs = ms; break;
      case "json": row.jsonMs = ms; break;
      case "source": case "registry": case "flow-store": case "task-store": case "attention-dismissals":
        row.storesMs = (row.storesMs ?? 0) + ms;
        break;
      case "session-titles": case "project-affinity": case "flow-restore": case "authorship": case "role-titles":
      case "project-rate-limits": case "project-catalog": case "bridge-asks": case "finished-attention":
      case "attention-routes": case "project-cwds": case "board-summary":
        row.assembleMs = (row.assembleMs ?? 0) + ms;
    }
  }
  if (gzipMs && Number.isFinite(Number(gzipMs))) row.gzipMs = Number(gzipMs);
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
      const { caller, saved, queueMs, storesMs, assembleMs, jsonMs, gzipMs } = row;
      const total = (ready ?? end) - start;
      // Pause overlaps the phases. Body handover follows response preparation.
      const rest = total - (queueMs ?? 0) - (storesMs ?? 0) - (assembleMs ?? 0) - (jsonMs ?? 0) - (gzipMs ?? 0);
      // A late tick may only cross the reporting threshold during handover.
      // Clip that same poll at both boundaries before dividing its overlap.
      const overlap = pauses(), bodyPause = bodyPauses?.();
      const dropped = sink.dropped();
      sink.enqueue(`[files timing] ${JSON.stringify({
        summary: view === "summary", caller, status, saved, bytes: bytes ?? null,
        readyMs: ready === undefined ? null : round(total), elapsedMs: round(elapsed),
        queueMs: round(queueMs), storesMs: round(storesMs), assembleMs: round(assembleMs),
        jsonMs: round(jsonMs), gzipMs: round(gzipMs), restMs: round(rest),
        pauseOverlapMs: overlap === null ? null : round(Math.max(0, overlap - (bodyPause ?? 0))),
        bodyMs: handover && ready !== undefined ? round(end - ready) : null,
        bodyPauseMs: round(bodyPause),
        omitted,
      })}`);
      omitted = sink.dropped() === dropped ? 0 : omitted + 1;
    };
    const abort = () => finish("aborted", undefined, ready !== undefined);
    request.signal.addEventListener("abort", abort, { once: true });
    if (request.signal.aborted) abort();
    try {
      const response = await handler(request, row);
      ready = now();
      if (finished) return response;
      if (observeByteStream(response.body, (bytes, left) => finish(left ? "aborted" : response.status, bytes, true))) {
        bodyPauses = loop.pauseReader();
      } else finish(response.status, response.status === 304 ? 0 : row.bytes);
      return response;
    } catch (error) {
      finish(request.signal.aborted ? "aborted" : 500);
      throw error;
    }
  };
}
