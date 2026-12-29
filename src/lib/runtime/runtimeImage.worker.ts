import { parentPort, workerData } from "node:worker_threads";
import { RuntimeImageStore, RuntimeImageWriterBusyError, type RuntimeImageUpload } from "./runtimeImageStore";

const { root, uploads, maxBytes } = workerData as { root: string; uploads: RuntimeImageUpload[]; maxBytes: number };
try {
  const refs = new RuntimeImageStore(root, { maxBytes }).putMany(uploads);
  parentPort!.postMessage({ refs });
} catch (error) {
  parentPort!.postMessage({ busy: error instanceof RuntimeImageWriterBusyError,
    error: error instanceof Error ? error.message : String(error) });
}
