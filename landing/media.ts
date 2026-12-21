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
 * The asset binding does not tell the Worker how long a file is: its answer
 * has no Content-Length. The films' lengths therefore come from
 * landing/site/media/film.json, the manifest the build checks every film
 * against before it copies it under its hashed name. A file the manifest does
 * not name is cut only when the binding states its length.
 *
 * Every file under /media/ carries the start of its SHA-256 in its name
 * (landing/site/build.ts), so it may be cached for good.
 */
import manifest from "./site/media/film.json";
import { hashedName } from "./site/filmData";

type Assets = { fetch(request: Request): Promise<Response> };

export const MEDIA_PREFIX = "/media/";
const IMMUTABLE = "public, max-age=31536000, immutable";

/* The path each film is served at, with its length in bytes. */
export function filmSizes(films: Record<string, { file: string; sha256: string; bytes: number }>): ReadonlyMap<string, number> {
  return new Map(Object.values(films).map((film) => [`${MEDIA_PREFIX}${hashedName(film.file, film.sha256)}`, film.bytes]));
}
const FILM_SIZES = filmSizes(manifest);

/* A single `bytes=` range against a file of `size` bytes: inclusive start and
   end, "unsatisfiable", or null when the header asks for something this
   handler answers with the whole file (several ranges, another unit, junk).
   Range units are case-insensitive (RFC 9110 §14.1), so `BYTES=` is a range. */
export function parseRange(header: string, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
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

/* Entity tags of an If-Match or If-None-Match header. */
const entityTags = (header: string) => header.split(",").map((tag) => tag.trim()).filter(Boolean);
const opaque = (tag: string) => (tag.startsWith("W/") ? tag.slice(2) : tag);
/* RFC 9110 §8.8.3.2: weak comparison ignores W/, strong comparison needs both tags strong. */
const weakMatch = (header: string, etag: string | null) =>
  header.trim() === "*" || (etag !== null && entityTags(header).some((tag) => opaque(tag) === opaque(etag)));
const strongMatch = (header: string, etag: string | null) =>
  header.trim() === "*" || (etag !== null && !etag.startsWith("W/") && entityTags(header).includes(etag));
const date = (value: string | null) => (value === null ? NaN : Date.parse(value));

/* The preconditions of RFC 9110 §13.2.2 for a GET or HEAD of a file that
   exists, in their order: 412, 304, or null to go on. */
export function precondition(request: Request, asset: Headers): 304 | 412 | null {
  const etag = asset.get("ETag");
  const modified = date(asset.get("Last-Modified"));
  const ifMatch = request.headers.get("If-Match");
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifMatch !== null) {
    if (!strongMatch(ifMatch, etag)) return 412;
  } else {
    const since = date(request.headers.get("If-Unmodified-Since"));
    if (!Number.isNaN(since) && !Number.isNaN(modified) && modified > since) return 412;
  }
  if (ifNoneMatch !== null) {
    if (weakMatch(ifNoneMatch, etag)) return 304;
  } else {
    const since = date(request.headers.get("If-Modified-Since"));
    if (!Number.isNaN(since) && !Number.isNaN(modified) && modified <= since) return 304;
  }
  return null;
}

/* RFC 9110 §13.1.5: a range is sent only when If-Range, if given, is a strong
   entity tag equal to the file's. A date or a weak tag gets the whole file. */
const rangeStillApplies = (ifRange: string | null, etag: string | null) =>
  ifRange === null || (ifRange.trim() !== "*" && strongMatch(ifRange.trim(), etag));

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

/* Workers send a streamed body with chunked encoding unless it runs through a
   FixedLengthStream of its length, which then becomes the Content-Length. */
type FixedLength = new (length: number) => TransformStream<Uint8Array, Uint8Array>;
function withLength(body: ReadableStream<Uint8Array>, length: number): ReadableStream<Uint8Array> {
  const Fixed = (globalThis as { FixedLengthStream?: FixedLength }).FixedLengthStream;
  return Fixed ? body.pipeThrough(new Fixed(length)) : body;
}

const CONDITIONAL = ["Range", "If-Range", "If-Match", "If-None-Match", "If-Modified-Since", "If-Unmodified-Since"];

export async function mediaResponse(request: Request, assets: Assets, sizes: ReadonlyMap<string, number> = FILM_SIZES): Promise<Response> {
  // The asset is always read whole and unconditionally: ASSETS has no ranges,
  // and the preconditions are decided here, before a range is cut.
  const plain = new Headers(request.headers);
  for (const name of CONDITIONAL) plain.delete(name);
  const asset = await assets.fetch(new Request(request.url, { method: request.method, headers: plain }));
  if (asset.status !== 200) return asset;
  const headers = new Headers(asset.headers);
  headers.set("Cache-Control", IMMUTABLE);
  headers.set("Accept-Ranges", "bytes");

  const done = async (status: 304 | 412 | 416, extra?: (headers: Headers) => void) => {
    await asset.body?.cancel();
    for (const name of ["Content-Length", "Content-Encoding"]) headers.delete(name);
    // A 304 keeps the file's metadata; a refusal describes no file.
    if (status !== 304) headers.delete("Content-Type");
    extra?.(headers);
    return new Response(null, { status, headers });
  };
  if (request.method === "GET" || request.method === "HEAD") {
    const failed = precondition(request, asset.headers);
    if (failed !== null) return done(failed);
  }

  const known = sizes.get(new URL(request.url).pathname);
  const stated = asset.headers.has("Content-Length") ? Number(asset.headers.get("Content-Length")) : undefined;
  // A manifest length the binding contradicts, or an encoded body, is never cut.
  const size = asset.headers.has("Content-Encoding") || (known !== undefined && stated !== undefined && known !== stated) ? NaN : known ?? stated ?? NaN;
  const sized = Number.isSafeInteger(size) && size > 0;
  if (sized) headers.set("Content-Length", String(size));
  const whole = () => new Response(asset.body && sized ? withLength(asset.body, size) : asset.body, { status: 200, headers });

  // HEAD describes the whole file whatever it asks for (RFC 9110 §14.2).
  const range = request.headers.get("Range");
  if (request.method !== "GET" || !range || !sized || !asset.body) return whole();
  if (!rangeStillApplies(request.headers.get("If-Range"), asset.headers.get("ETag"))) return whole();
  const wanted = parseRange(range, size);
  if (wanted === null) return whole();
  if (wanted === "unsatisfiable") return done(416, (h) => h.set("Content-Range", `bytes */${size}`));
  const length = wanted.end - wanted.start + 1;
  headers.set("Content-Range", `bytes ${wanted.start}-${wanted.end}/${size}`);
  headers.set("Content-Length", String(length));
  return new Response(withLength(slice(asset.body, wanted.start, wanted.end), length), { status: 206, headers });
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
