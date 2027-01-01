import type { RuntimeHostClient } from "./client";
import type { RuntimeEvent, RuntimeReplay } from "./contracts";

const encoder = new TextEncoder();
const HEARTBEAT_MS = 15_000;

export function runtimeCursor(queryValue: string | null, lastEventId: string | null): number {
  const values = [queryValue, lastEventId].filter((value): value is string => value !== null && value !== "");
  const cursors = values.map(Number);
  if (cursors.some((value) => !Number.isInteger(value) || value < 0)) throw new Error("cursor must be a non-negative sequence");
  return cursors.length ? Math.max(...cursors) : 0;
}

function messageFrame(data: unknown, id: number): string {
  return `id: ${id}\ndata: ${JSON.stringify(data)}\n\n`;
}

function controlFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** SSE blocks on the runtime-host waiter and pulls one bounded replay batch at a time.
 * A scoped reader supplies a translation from visible event count to the private journal. */
export function runtimeEventStream(
  client: RuntimeHostClient, after: number, signal: AbortSignal,
  authorizeBatch?: () => ((event: RuntimeEvent) => boolean) | null,
  locate?: (sequence: number) => Promise<number | null>,
): ReadableStream<Uint8Array> {
  let cursor: number | null = locate ? null : after;
  let published = after;
  let stopped = false;
  let pulling = false;
  signal.addEventListener("abort", () => { stopped = true; }, { once: true });
  return new ReadableStream({
    async pull(controller) {
      if (stopped || pulling) return;
      pulling = true;
      try {
        // A withheld batch advances only the host waiter. Keep the same
        // heartbeat deadline and public cursor as a quiet connection.
        const deadline = performance.now() + HEARTBEAT_MS;
        let remaining = HEARTBEAT_MS;
        let withheld = false;
        while (remaining > 0) {
          if (cursor === null && locate) {
            cursor = await locate(published);
            if (stopped) return;
            remaining = Math.ceil(deadline - performance.now());
            if (remaining <= 0) break;
          }
          const replay: RuntimeReplay | null = cursor === null ? null : await client.waitEvents(cursor, remaining, signal);
          if (stopped) return;
          if (replay && !replay.reset && !replay.events.length) break;
          const allowed = authorizeBatch?.();
          // Withhold immediately, but announce a changed grant only at the
          // heartbeat deadline. A hidden event must never schedule the reset.
          if (locate && (withheld || allowed === null) && replay) {
            withheld = true;
            cursor = replay.reset ? replay.floorSeq : replay.events.at(-1)!.seq;
            remaining = Math.ceil(deadline - performance.now());
            continue;
          }
          if (replay?.reset && locate && allowed) {
            // Compaction can retire only hidden rows. Locate the same public
            // cursor again without disclosing the journal floor.
            cursor = null;
            remaining = Math.ceil(deadline - performance.now());
            continue;
          }
          if (!replay || replay.reset || allowed === null) {
            controller.enqueue(encoder.encode(controlFrame("reset", { floorSeq: locate || allowed === null ? 0 : replay?.floorSeq })));
            stopped = true;
            controller.close();
            return;
          }
          const frames: string[] = [];
          for (const event of replay.events) {
            cursor = event.seq;
            if (allowed && !allowed(event)) continue;
            published = locate ? published + 1 : cursor;
            frames.push(messageFrame(locate ? { ...event, seq: published } : event, published));
          }
          if (frames.length) {
            controller.enqueue(encoder.encode(frames.join("")));
            return;
          }
          remaining = Math.ceil(deadline - performance.now());
        }
        // If access returned during this heartbeat, replay from the last delivered event.
        if (withheld) cursor = null;
        if (locate && authorizeBatch?.() === null) {
          controller.enqueue(encoder.encode(controlFrame("reset", { floorSeq: 0 })));
          stopped = true;
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(`: heartbeat published=${published}\n${controlFrame("heartbeat", { publishedSeq: published })}`));
      } catch {
        if (!stopped) {
          controller.enqueue(encoder.encode(controlFrame("fault", { code: "runtime-host-unavailable" })));
          stopped = true;
          controller.close();
        }
      } finally {
        pulling = false;
      }
    },
    cancel() {
      stopped = true;
    },
  });
}

export function runtimeEventFromJson(value: unknown): RuntimeEvent | null {
  return value && typeof value === "object" && typeof (value as { seq?: unknown }).seq === "number" ? value as RuntimeEvent : null;
}
