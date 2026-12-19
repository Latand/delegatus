import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";

const BLOCK = 256 * 1024;

/** The caller owns the descriptor until this resolves. Verify the complete
 * object even for a suffix request. Keep one fingerprint per block so an
 * in-place rewrite between validation and a stream pull cannot splice bytes.
 * One absolute deadline covers both passes. */
export async function verifiedWindow(handle: FileHandle, size: number, digest: string,
  start: number, end: number, signal: AbortSignal, deadline: number, assertAccess?: () => void) {
  function check() {
    if (signal.aborted || Date.now() >= deadline) throw new Error("media read expired");
    assertAccess?.();
  }
  async function block(offset: number) {
    const data = Buffer.alloc(Math.min(BLOCK, size - offset));
    for (let at = 0; at < data.length;) {
      check();
      const { bytesRead } = await handle.read(data, at, data.length - at, offset + at);
      check();
      if (!bytesRead) throw new Error("media truncated");
      at += bytesRead;
    }
    return data;
  }
  const fingerprints: Buffer[] = [];
  const fingerprint = (data: Buffer) => createHash("sha256").update(data).digest();
  await withViewerOperation("media.verify", async () => {
    const hash = createHash("sha256");
    for (let offset = 0; offset < size; offset += BLOCK) {
      const data = await block(offset);
      fingerprints.push(fingerprint(data));
      hash.update(data);
    }
    if (hash.digest("hex") !== digest) throw new Error("media digest mismatch");
  });
  check();
  let offset = start - start % BLOCK;
  let finished = false;
  let timer: ReturnType<typeof setTimeout>;
  let expire: () => void;
  const close = async () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", expire);
    await handle.close().catch(() => {});
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      // A paused or disconnected client may never request another pull.
      expire = () => {
        if (finished) return;
        controller.error(new Error("media read expired"));
        void close();
      };
      timer = setTimeout(expire, Math.max(0, deadline - Date.now()));
      signal.addEventListener("abort", expire, { once: true });
      if (signal.aborted) expire();
    },
    async pull(controller) {
      try {
        const data = await block(offset);
        if (finished) return;
        check();
        if (!fingerprint(data).equals(fingerprints[offset / BLOCK]!)) throw new Error("media changed");
        controller.enqueue(new Uint8Array(data.subarray(Math.max(start - offset, 0), end - offset + 1)));
        offset += BLOCK;
        if (offset > end) {
          controller.close();
          await close();
        }
      } catch (error) {
        if (!finished) controller.error(error);
        await close();
      }
    },
    cancel: close,
  });
}
