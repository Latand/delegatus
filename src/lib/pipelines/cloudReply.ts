import { HostedCloudError, HostedReplyTooLarge } from "./cloudHostedErrors";

/** A provider's JSON body, read no further than `limit` bytes. The declared
 * length refuses early; the bytes that arrive are what is counted. */
export async function boundedJson(response: Response, limit: number, label: string): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > limit) {
    try { await response.body?.cancel(); } catch { /* The refusal is already decided. */ }
    throw new HostedReplyTooLarge(label);
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new HostedReplyTooLarge(label);
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof HostedReplyTooLarge) throw error;
    throw new HostedCloudError(`${label} read failed`, "unavailable");
  } finally {
    try { await reader.cancel(); } catch { /* The reader is being released. */ }
    reader.releaseLock();
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; } catch { return null; }
}
