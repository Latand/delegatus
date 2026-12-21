import { describe, expect, test } from "bun:test";
import { mediaResponse, parseRange, withMedia } from "./media";
import worker, { type Env } from "./worker";

const FILE = Uint8Array.from({ length: 300_000 }, (_, index) => index % 251);
const ETAG = '"film-etag"';

/* What Workers static assets answer: the whole file with 200, whatever the
   Range header says, in chunks; 304 for a matching If-None-Match. */
function assets(seen: Request[] = []) {
  return {
    async fetch(request: Request) {
      seen.push(request);
      if (!new URL(request.url).pathname.startsWith("/media/film")) return new Response("Not found", { status: 404 });
      if (request.headers.get("If-None-Match") === ETAG) return new Response(null, { status: 304, headers: { ETag: ETAG } });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < FILE.length; at += 65_536) controller.enqueue(FILE.slice(at, at + 65_536));
          controller.close();
        },
      });
      return new Response(request.method === "HEAD" ? null : body, {
        headers: { "Content-Type": "video/mp4", "Content-Length": String(FILE.length), ETag: ETAG, "Cache-Control": "public, max-age=0, must-revalidate" },
      });
    },
  };
}

const get = (headers: Record<string, string> = {}, method = "GET") =>
  new Request("https://delegatus.org/media/film-en.0123456789ab.mp4", { method, headers });

describe("parseRange", () => {
  test("reads one byte range, an open end and a suffix", () => {
    expect(parseRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=900-", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=-5000", 1000)).toEqual({ start: 0, end: 999 });
    expect(parseRange("bytes=990-5000", 1000)).toEqual({ start: 990, end: 999 });
  });

  test("leaves several ranges, other units and junk to the whole file", () => {
    for (const header of ["bytes=0-1,5-6", "items=0-1", "bytes=-", "bytes=5-2", "nonsense"]) expect(parseRange(header, 1000)).toBeNull();
  });

  test("calls a range past the end unsatisfiable", () => {
    expect(parseRange("bytes=1000-", 1000)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 1000)).toBe("unsatisfiable");
  });
});

describe("mediaResponse", () => {
  test("answers a range with exactly its bytes, across chunk edges", async () => {
    for (const [start, end] of [[0, 0], [65_530, 65_545], [131_072, 262_143], [299_990, 299_999]] as const) {
      const response = await mediaResponse(get({ Range: `bytes=${start}-${end}` }), assets());
      expect(response.status).toBe(206);
      expect(response.headers.get("Content-Range")).toBe(`bytes ${start}-${end}/${FILE.length}`);
      expect(response.headers.get("Content-Length")).toBe(String(end - start + 1));
      expect(response.headers.get("Accept-Ranges")).toBe("bytes");
      expect(response.headers.get("Content-Type")).toBe("video/mp4");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(FILE.slice(start, end + 1));
    }
  });

  test("an open range runs to the end of the file", async () => {
    const response = await mediaResponse(get({ Range: "bytes=200000-" }), assets());
    expect(response.status).toBe(206);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(FILE.slice(200_000));
  });

  test("a request without a range gets the whole file and learns that ranges work", async () => {
    const response = await mediaResponse(get(), assets());
    expect(response.status).toBe(200);
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect((await response.arrayBuffer()).byteLength).toBe(FILE.length);
  });

  test("a range past the end answers 416 with the size", async () => {
    const response = await mediaResponse(get({ Range: `bytes=${FILE.length}-` }), assets());
    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe(`bytes */${FILE.length}`);
    expect(await response.text()).toBe("");
  });

  test("several ranges, a stale If-Range and a junk header fall back to the whole file", async () => {
    for (const headers of [{ Range: "bytes=0-1,4-5" }, { Range: "bytes=0-1", "If-Range": '"older"' }, { Range: "lines=1-2" }]) {
      const response = await mediaResponse(get(headers), assets());
      expect(response.status).toBe(200);
      expect((await response.arrayBuffer()).byteLength).toBe(FILE.length);
    }
    const current = await mediaResponse(get({ Range: "bytes=0-1", "If-Range": ETAG }), assets());
    expect(current.status).toBe(206);
  });

  test("a range is cut from the whole file even when the browser also sends its validator", async () => {
    const seen: Request[] = [];
    const response = await mediaResponse(get({ Range: "bytes=10-19", "If-None-Match": ETAG }), assets(seen));
    expect(response.status).toBe(206);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(FILE.slice(10, 20));
    expect(seen[0]!.headers.has("Range")).toBe(false);
    expect(seen[0]!.headers.has("If-None-Match")).toBe(false);
  });

  test("a revalidation without a range keeps the asset's 304", async () => {
    const response = await mediaResponse(get({ "If-None-Match": ETAG }), assets());
    expect(response.status).toBe(304);
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
  });

  test("HEAD with a range answers the headers of the part", async () => {
    const response = await mediaResponse(get({ Range: "bytes=0-9" }, "HEAD"), assets());
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Length")).toBe("10");
    expect(await response.text()).toBe("");
  });

  test("a missing file stays the asset's own answer", async () => {
    const response = await mediaResponse(new Request("https://delegatus.org/media/nothing.mp4", { headers: { Range: "bytes=0-" } }), assets());
    expect(response.status).toBe(404);
    expect(response.headers.has("Content-Range")).toBe(false);
  });

  test("an encoded asset is never cut", async () => {
    const encoded = {
      fetch: async () => new Response("abcdef", { headers: { "Content-Length": "6", "Content-Encoding": "br" } }),
    };
    const response = await mediaResponse(get({ Range: "bytes=0-1" }), encoded);
    expect(response.status).toBe(200);
  });
});

describe("the Worker with media", () => {
  const entry = withMedia(worker);
  const env = (seen: Request[]) => ({ ASSETS: assets(seen) }) as unknown as Env;

  test("sends /media/ to the range handler", async () => {
    const response = await entry.fetch(get({ Range: "bytes=0-3" }), env([]));
    expect(response.status).toBe(206);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(FILE.slice(0, 4));
  });

  test("leaves every other path to the Worker as before", async () => {
    const seen: Request[] = [];
    const page = await entry.fetch(new Request("https://delegatus.org/index.html", { headers: { Range: "bytes=0-3" } }), env(seen));
    expect(page.status).toBe(404);
    expect(page.headers.has("Accept-Ranges")).toBe(false);
    expect(seen).toHaveLength(1);
    const api = await entry.fetch(new Request("https://delegatus.org/api/nothing", { method: "POST" }), env([]));
    expect(api.status).toBe(404);
  });
});
