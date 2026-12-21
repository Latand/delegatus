/*
 * Byte ranges for the landing's films.
 *
 * Workers static assets answer a Range request with 200 and the whole file,
 * without Accept-Ranges or Content-Range. Safari will not play a video from
 * such a server, and other browsers cannot seek to a part they have not
 * downloaded yet. `/media/*` therefore runs the Worker first
 * (`run_worker_first` in wrangler.jsonc): it reads the file from ASSETS and
 * answers the range itself, as Cloudflare's documentation suggests
 * (developers.cloudflare.com/workers/static-assets/billing-and-limitations/).
 *
 * Every file under /media/ carries the start of its SHA-256 in its name
 * (landing/site/build.ts), so it may be cached for good.
 */
type Assets = { fetch(request: Request): Promise<Response> };

export const MEDIA_PREFIX = "/media/";
const IMMUTABLE = "public, max-age=31536000, immutable";

/* A single `bytes=` range against a file of `size` bytes: inclusive start and
   end, "unsatisfiable", or null when the header asks for something this
   handler answers with the whole file (several ranges, another unit, junk). */
export function parseRange(header: string, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (suffix === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (match[2] && Number(match[2]) < start) return null;
  if (start >= size) return "unsatisfiable";
  return { start, end };
}

/* The bytes from `start` to `end` inclusive of a stream, read and dropped up to
   the start, then passed on until the end. */
function slice(body: ReadableStream<Uint8Array>, start: number, end: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        const from = offset;
        offset += value.byteLength;
        if (offset <= start) continue;
        const piece = value.subarray(Math.max(0, start - from), Math.min(value.byteLength, end + 1 - from));
        if (offset > end) {
          controller.enqueue(piece);
          controller.close();
          await reader.cancel();
          return;
        }
        controller.enqueue(piece);
        return;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

export async function mediaResponse(request: Request, assets: Assets): Promise<Response> {
  const range = request.headers.get("Range");
  const ifRange = request.headers.get("If-Range");
  // The asset is always read whole: ASSETS has no ranges, and a conditional
  // header could turn the answer into a 304 with no bytes to cut.
  const plain = new Headers(request.headers);
  for (const name of ["Range", "If-Range"]) plain.delete(name);
  if (range) for (const name of ["If-None-Match", "If-Modified-Since"]) plain.delete(name);
  const asset = await assets.fetch(new Request(request.url, { method: request.method, headers: plain }));
  const headers = new Headers(asset.headers);
  if (asset.status !== 200 && asset.status !== 304) return asset;
  headers.set("Cache-Control", IMMUTABLE);
  headers.set("Accept-Ranges", "bytes");

  const size = Number(asset.headers.get("Content-Length"));
  const whole = () => new Response(asset.body, { status: asset.status, headers });
  if (!range || asset.status !== 200 || !Number.isSafeInteger(size) || size <= 0 || asset.headers.has("Content-Encoding")) return whole();
  if (ifRange && ifRange !== asset.headers.get("ETag")) return whole();
  const wanted = parseRange(range, size);
  if (wanted === null) return whole();
  if (wanted === "unsatisfiable") {
    await asset.body?.cancel();
    headers.delete("Content-Length");
    headers.set("Content-Range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  headers.set("Content-Range", `bytes ${wanted.start}-${wanted.end}/${size}`);
  headers.set("Content-Length", String(wanted.end - wanted.start + 1));
  if (request.method === "HEAD" || !asset.body) return new Response(null, { status: 206, headers });
  return new Response(slice(asset.body, wanted.start, wanted.end), { status: 206, headers });
}

/* The Worker with /media/ answered here and every other path left to it. */
export function withMedia<E extends { ASSETS: Assets }>(handler: { fetch(request: Request, env: E): Promise<Response> }) {
  return {
    fetch(request: Request, env: E): Promise<Response> {
      if (new URL(request.url).pathname.startsWith(MEDIA_PREFIX)) return mediaResponse(request, env.ASSETS);
      return handler.fetch(request, env);
    },
  };
}
