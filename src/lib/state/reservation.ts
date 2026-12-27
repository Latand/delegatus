import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { STATE_LOCK_WAIT_MS } from "./lockWait";
import type { Decision, WorkerRequest } from "./workerSlots";

export type Reservation = { id: number; file: string; request: WorkerRequest; cancelled: Int32Array };
type Pending = { message: Reservation; finish(result: Decision | Error): void };
type Channel = { file: string; worker: Worker; ready: boolean; pending: Map<number, Pending> };
let channel: Channel | undefined;
let sequence = 0;

// One writer thread per caller, pinned to its state directory. Keep it
// unreferenced between requests so one-shot commands can exit immediately.
function open(file: string): Channel {
  if (channel?.file === file) return channel;
  if (channel?.pending.size) throw new Error("worker state directory changed during admission");
  if (channel) void channel.worker.terminate();
  const bundled = path.join(process.cwd(), ".next/server/worker-reservation.js");
  const source = path.join(process.cwd(), "src/lib/state/reservation.worker.ts");
  const entry = process.env.NODE_ENV === "production" && fs.existsSync(bundled) ? bundled : source;
  const worker = new Worker(entry, { name: "worker-reservation", env: { ...process.env, LLV_STATE_DIR: path.dirname(file) } });
  const state: Channel = { file, worker, ready: false, pending: new Map() };
  const failed = (error: Error) => {
    if (channel === state) channel = undefined;
    for (const item of state.pending.values()) item.finish(error);
  };
  worker.on("error", failed);
  worker.on("exit", code => failed(new Error(`reservation thread exited (${code})`)));
  worker.on("message", (reply: "ready" | { id: number; decision: Decision }) => {
    if (reply === "ready") {
      state.ready = true;
      for (const item of state.pending.values()) worker.postMessage(item.message);
    } else state.pending.get(reply.id)?.finish(reply.decision);
  });
  return channel = state;
}

export function reserveOffLoop(file: string, request: WorkerRequest, signal?: AbortSignal): Promise<Decision> {
  signal?.throwIfAborted();
  const state = open(file);
  if (state.pending.size >= 256) throw new Error("worker admission queue full");
  const id = ++sequence;
  const cancelled = new Int32Array(new SharedArrayBuffer(4));
  const message = { file, request, id, cancelled };
  return new Promise((resolve, reject) => {
    const cancel = () => {
      Atomics.store(cancelled, 0, 1);
      finish(new Error("worker admission expired"));
    };
    const timer = setTimeout(cancel, STATE_LOCK_WAIT_MS);
    function finish(result: Decision | Error) {
      if (!state.pending.delete(id)) return;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      if (!state.pending.size) state.worker.unref();
      if (result instanceof Error) reject(result);
      else resolve(result);
    }
    signal?.addEventListener("abort", cancel, { once: true });
    state.pending.set(id, { message, finish });
    state.worker.ref();
    if (state.ready) state.worker.postMessage(message);
  });
}
