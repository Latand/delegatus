import { randomUUID } from "node:crypto";
import { ServerResponse } from "node:http";

/**
 * A route's answer from bytes that are already gzip.
 *
 * Next 16.4 copies a route's headers onto the Node response and leaves out
 * `content-encoding` (send-response.js, FORBIDDEN_HEADERS). Its compression
 * layer then finds no encoding there and compresses the bytes again, so the
 * browser inflates one layer of two. The same layer sends an answer untouched
 * when the Node response already names an encoding. The route therefore names
 * the encoding under a header of its own, and the Node response turns that
 * header into `content-encoding` as Next copies it.
 *
 * The body asks at its first read whether that happened. Where nothing copied
 * the header (another server, a later Next that filters it, a test calling the
 * route) the body is the plain JSON, which is what the answer then claims.
 */
const ENCODED_BODY_HEADER = "x-llv-encoded-body";

/** `labelled`: the Node response names gzip. `started`: the body's first bytes left. */
type Pending = { labelled: boolean; started: boolean };
const PENDING_MAX = 1024;
const host = globalThis as typeof globalThis & { __llvEncodedBodies?: Map<string, Pending> };

function pendingBodies(): Map<string, Pending> {
  if (host.__llvEncodedBodies) return host.__llvEncodedBodies;
  const pending = host.__llvEncodedBodies = new Map<string, Pending>();
  const setHeader = ServerResponse.prototype.setHeader;
  ServerResponse.prototype.setHeader = function (name, value) {
    if (name !== ENCODED_BODY_HEADER) return setHeader.call(this, name, value);
    const body = pending.get(String(value));
    pending.delete(String(value));
    if (!body || body.started) return this;
    body.labelled = true;
    return setHeader.call(this, "content-encoding", "gzip");
  };
  return pending;
}

/* Queued work runs between two pieces. The pieces are large because each of
   those turns costs a busy loop tens of milliseconds: a compressed board has
   one of them, where 64 KB pieces had dozens. */
const PIECE_BYTES = 1024 * 1024;

type Handover = (bytes: number, cancelled: boolean) => void;
type StreamState = { done?: Handover; offset: number };
const streams = new WeakMap<ReadableStream, StreamState>();
const sizes = new WeakMap<Response, number>();

// Small JSON refusals can replace another response after its body was built.
export function sizedJson<T extends Response>(response: T, body: unknown): T {
  sizes.set(response, Buffer.byteLength(JSON.stringify(body)));
  return response;
}

export function responseBytes(response: Response) {
  if (response.status === 304) return 0;
  const bytes = response.headers.get("x-llv-files-bytes");
  return bytes === null ? sizes.get(response) : Number(bytes);
}

/** Observe only the final route body. Internal reads and discarded projections
 * also use byteStream. Never wrap, pull or lock a stream for diagnostics. */
export function observeByteStream(stream: ReadableStream | null, done: Handover) {
  const state = stream && streams.get(stream);
  if (!state) return;
  state.done = done;
  return state;
}

/** The bytes in pieces, chosen when the first one is asked for. */
export function byteStream(bytes: () => Uint8Array, cancelled?: () => void): ReadableStream<Uint8Array> {
  let body: Uint8Array | undefined;
  const state: StreamState = { offset: 0 };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { offset } = state;
      if (offset) await new Promise<void>((resolve) => { setImmediate(resolve); });
      body ??= bytes();
      const end = Math.min(offset + PIECE_BYTES, body.byteLength);
      if (end > offset) controller.enqueue(body.subarray(offset, end));
      state.offset = end;
      if (end === body.byteLength) {
        controller.close();
        state.done?.(end, false);
      }
    },
    cancel() { cancelled?.(); state.done?.(state.offset, true); },
  }, { highWaterMark: 0 });
  streams.set(stream, state);
  return stream;
}

/** Answer `gzip` under exactly one gzip layer, or `plain` where the encoding cannot be named. */
export function gzipResponse(gzip: Uint8Array, plain: () => Uint8Array, headers: HeadersInit): Response {
  const pending = pendingBodies();
  const id = randomUUID(), state: Pending = { labelled: false, started: false };
  pending.set(id, state);
  if (pending.size > PENDING_MAX) pending.delete(pending.keys().next().value!);
  const all = new Headers(headers);
  all.set(ENCODED_BODY_HEADER, id);
  return new Response(byteStream(() => {
    state.started = true;
    pending.delete(id);
    return state.labelled ? gzip : plain();
  }, () => pending.delete(id)), { headers: all });
}
