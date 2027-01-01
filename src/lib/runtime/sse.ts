import type { RuntimeHostClient } from "./client";
import type { RuntimeEvent, RuntimeReplay, RuntimeSnapshot } from "./contracts";

const encoder = new TextEncoder();
const HEARTBEAT_MS = 15_000;
// Bound grant-change detection even on a quiet member stream.
const MEMBER_HEARTBEAT_MS = 3_000;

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
  locate?: (sequence: number) => Promise<number | { cursor: number; snapshot: RuntimeSnapshot } | null>,
): ReadableStream<Uint8Array> {
  let cursor: number | null = locate ? null : after;
  let published = after;
  let opening = true;
  let stopped = false;
  let pulling = false;
  signal.addEventListener("abort", () => { stopped = true; }, { once: true });
  return new ReadableStream({
    async pull(controller) {
      if (stopped || pulling) return;
      pulling = true;
      try {
        const reset = (floorSeq = 0) => {
          controller.enqueue(encoder.encode(controlFrame("reset", { floorSeq })));
          stopped = true;
          controller.close();
        };
        const heartbeat = () => controller.enqueue(encoder.encode(`: heartbeat published=${published}\n${controlFrame("heartbeat", { publishedSeq: published })}`));
        const deadline = performance.now() + (locate ? MEMBER_HEARTBEAT_MS : HEARTBEAT_MS);
        let withheld = false;
        while (true) {
          if (cursor === null && locate) {
            const position = await locate(published);
            if (stopped) return;
            const first = opening;
            opening = false;
            if (position !== null && typeof position === "object") {
              if (authorizeBatch?.() === null) return reset();
              cursor = position.cursor;
              published = position.snapshot.snapshotSeq;
              const summary = { ...position.snapshot, serverTime: undefined };
              controller.enqueue(encoder.encode(`id: ${published}\n${controlFrame("snapshot", summary)}`));
              return;
            }
            cursor = position;
            // Confirm an exact join immediately. A private compaction later
            // in the same stream must never trigger an extra heartbeat.
            if (first && cursor !== null) return heartbeat();
          }
          if (cursor === null) return reset();
          const remaining = Math.ceil(deadline - performance.now());
          if (remaining <= 0) break;
          const replay: RuntimeReplay = await client.waitEvents(cursor, remaining, signal);
          if (stopped) return;
          if (!replay.reset && !replay.events.length) break;
          const allowed = authorizeBatch?.();
          // Withhold immediately, but announce a changed grant only at the
          // heartbeat deadline. A hidden event must never schedule the reset.
          if (locate && (withheld || allowed === null)) {
            withheld = true;
            cursor = replay.reset ? replay.floorSeq : replay.events.at(-1)!.seq;
            continue;
          }
          if (allowed === null) return reset();
          if (replay.reset) {
            if (!locate) return reset(replay.floorSeq);
            cursor = null; // Compaction may have retired only hidden rows.
            continue;
          }
          const frames: string[] = [];
          for (const event of replay.events) {
            cursor = event.seq;
            if (allowed && !allowed(event)) continue;
            published = locate ? published + 1 : cursor;
            frames.push(messageFrame(locate ? { ...event, seq: published } : event, published));
          }
          if (frames.length) {
            // The private journal batch boundary must not group public events.
            if (locate) for (const frame of frames) controller.enqueue(encoder.encode(frame));
            else controller.enqueue(encoder.encode(frames.join("")));
            return;
          }
        }
        // If access returned during this heartbeat, check the last delivered cursor.
        if (withheld) cursor = null;
        if (locate && authorizeBatch?.() === null) return reset();
        heartbeat();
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
