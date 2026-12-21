import { describe, expect, test } from "bun:test";
import manifest from "./site/media/film.json";
import { filmSizes, mediaResponse, parseRange, precondition, withMedia } from "./media";
import worker, { type Env } from "./worker";

const FILE = Uint8Array.from({ length: 300_000 }, (_, index) => index % 251);
const ETAG = '"film-etag"';
const PATH = "/media/film-en.0123456789ab.mp4";
const SIZES = new Map([[PATH, FILE.length]]);

/* What the Workers asset binding answers a Worker: the whole file with 200 in
   chunks, whatever the Range header says, and no Content-Length (local workerd
   shows the same). `stated` adds the length a plain HTTP server would send. */
function assets(seen: Request[] = [], { stated = false, etag = ETAG, lastModified }: { stated?: boolean; etag?: string; lastModified?: string } = {}) {
  return {
    async fetch(request: Request) {
      seen.push(request);
      if (!new URL(request.url).pathname.startsWith("/media/film")) return new Response("Not found", { status: 404 });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < FILE.length; at += 65_536) controller.enqueue(FILE.slice(at, at + 65_536));
          controller.close();
        },
      });
      const headers: Record<string, string> = { "Content-Type": "video/mp4", ETag: etag, "Cache-Control": "public, max-age=0, must-revalidate" };
      if (stated) headers["Content-Length"] = String(FILE.length);
      if (lastModified) headers["Last-Modified"] = lastModified;
      return new Response(request.method === "HEAD" ? null : body, { headers });
    },
  };
}

const get = (headers: Record<string, string> = {}, method = "GET", path = PATH) =>
  new Request(`https://delegatus.org${path}`, { method, headers });
const serve = (headers: Record<string, string> = {}, options?: Parameters<typeof assets>[1], method = "GET") =>
  mediaResponse(get(headers, method), assets([], options), SIZES);

describe("parseRange", () => {
  test("reads one byte range, an open end and a suffix", () => {
    expect(parseRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=900-", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=-5000", 1000)).toEqual({ start: 0, end: 999 });
    expect(parseRange("bytes=990-5000", 1000)).toEqual({ start: 990, end: 999 });
  });

  test("reads the unit in any case", () => {
    for (const unit of ["BYTES", "Bytes", "bYtEs"]) {
      expect(parseRange(`${unit}=100-199`, 1000)).toEqual({ start: 100, end: 199 });
      expect(parseRange(`${unit}=-100`, 1000)).toEqual({ start: 900, end: 999 });
      expect(parseRange(`${unit}=1000-`, 1000)).toBe("unsatisfiable");
    }
  });

  test("leaves several ranges, other units and junk to the whole file", () => {
    for (const header of ["bytes=0-1,5-6", "items=0-1", "bytes=-", "bytes=5-2", "nonsense"]) expect(parseRange(header, 1000)).toBeNull();
  });

  test("calls a range past the end unsatisfiable", () => {
    expect(parseRange("bytes=1000-", 1000)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 1000)).toBe("unsatisfiable");
  });
});

describe("filmSizes", () => {
  test("names each film by the path the build copies it to, with the manifest's length", () => {
    const sizes = filmSizes(manifest);
    expect(sizes.get(`/media/film-en.${manifest.en.sha256.slice(0, 12)}.mp4`)).toBe(manifest.en.bytes);
    expect(sizes.get(`/media/film-uk.${manifest.uk.sha256.slice(0, 12)}.mp4`)).toBe(manifest.uk.bytes);
    expect(sizes.size).toBe(2);
  });
});

describe("mediaResponse", () => {
  test("answers a range with exactly its bytes, across chunk edges, when the binding states no length", async () => {
    for (const [start, end] of [[0, 0], [65_530, 65_545], [131_072, 262_143], [299_990, 299_999]] as const) {
      const response = await serve({ Range: `bytes=${start}-${end}` });
      expect(response.status).toBe(206);
      expect(response.headers.get("Content-Range")).toBe(`bytes ${start}-${end}/${FILE.length}`);
      expect(response.headers.get("Content-Length")).toBe(String(end - start + 1));
      expect(response.headers.get("Accept-Ranges")).toBe("bytes");
      expect(response.headers.get("Content-Type")).toBe("video/mp4");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(FILE.slice(start, end + 1));
    }
  });

  test("an open range runs to the end of the file and a suffix takes its last bytes", async () => {
    const open = await serve({ Range: "bytes=200000-" });
    expect(open.status).toBe(206);
    expect(open.headers.get("Content-Range")).toBe(`bytes 200000-299999/${FILE.length}`);
    expect(new Uint8Array(await open.arrayBuffer())).toEqual(FILE.slice(200_000));
    const suffix = await serve({ Range: "bytes=-512" });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("Content-Range")).toBe(`bytes ${FILE.length - 512}-${FILE.length - 1}/${FILE.length}`);
    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(FILE.slice(-512));
  });

  test("a unit in another case is cut like bytes=", async () => {
    for (const unit of ["BYTES", "Bytes"]) {
      const response = await serve({ Range: `${unit}=100-199` });
      expect(response.status).toBe(206);
      expect(response.headers.get("Content-Range")).toBe(`bytes 100-199/${FILE.length}`);
      expect(response.headers.get("Content-Length")).toBe("100");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(FILE.slice(100, 200));
    }
    expect((await serve({ Range: `BYTES=${FILE.length}-` })).status).toBe(416);
  });

  test("a request without a range gets the whole file, its length and that ranges work", async () => {
    const response = await serve();
    expect(response.status).toBe(200);
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(response.headers.get("Content-Length")).toBe(String(FILE.length));
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect((await response.arrayBuffer()).byteLength).toBe(FILE.length);
  });

  test("a range past the end answers 416 with the size", async () => {
    const response = await serve({ Range: `bytes=${FILE.length}-` });
    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe(`bytes */${FILE.length}`);
    expect(response.headers.has("Content-Type")).toBe(false);
    expect(await response.text()).toBe("");
  });

  test("a file the manifest does not name is cut only when the binding states its length", async () => {
    const unknown = await mediaResponse(get({ Range: "bytes=0-9" }), assets(), new Map());
    expect(unknown.status).toBe(200);
    expect(unknown.headers.has("Content-Length")).toBe(false);
    expect((await unknown.arrayBuffer()).byteLength).toBe(FILE.length);
    const stated = await mediaResponse(get({ Range: "bytes=0-9" }), assets([], { stated: true }), new Map());
    expect(stated.status).toBe(206);
    expect(new Uint8Array(await stated.arrayBuffer())).toEqual(FILE.slice(0, 10));
  });

  test("a stated length that contradicts the manifest leaves the file whole", async () => {
    const response = await mediaResponse(get({ Range: "bytes=0-9" }), assets([], { stated: true }), new Map([[PATH, FILE.length + 1]]));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Length")).toBe(String(FILE.length));
    expect((await response.arrayBuffer()).byteLength).toBe(FILE.length);
  });

  test("several ranges and a junk header fall back to the whole file", async () => {
    for (const headers of [{ Range: "bytes=0-1,4-5" }, { Range: "lines=1-2" }]) {
      const response = await serve(headers);
      expect(response.status).toBe(200);
      expect((await response.arrayBuffer()).byteLength).toBe(FILE.length);
    }
  });

  test("If-Range sends the range only for a strong tag equal to the file's", async () => {
    const current = await serve({ Range: "bytes=0-1", "If-Range": ETAG });
    expect(current.status).toBe(206);
    for (const ifRange of ['"older"', `W/${ETAG}`, "Wed, 21 Oct 2026 07:28:00 GMT"]) {
      const response = await serve({ Range: "bytes=0-1", "If-Range": ifRange });
      expect(response.status).toBe(200);
      expect((await response.arrayBuffer()).byteLength).toBe(FILE.length);
    }
    // A weak tag on the file matches no If-Range, even the same weak tag.
    const weak = await serve({ Range: "bytes=0-1", "If-Range": 'W/"film-etag"' }, { etag: 'W/"film-etag"' });
    expect(weak.status).toBe(200);
  });

  test("a matching If-None-Match answers 304 before any range, and the binding is asked unconditionally", async () => {
    for (const ifNoneMatch of [ETAG, `W/${ETAG}`, `"other", ${ETAG}`, "*"]) {
      const seen: Request[] = [];
      const response = await mediaResponse(get({ Range: "bytes=10-19", "If-None-Match": ifNoneMatch, "If-Range": ETAG }), assets(seen), SIZES);
      expect(response.status).toBe(304);
      expect(response.headers.get("ETag")).toBe(ETAG);
      expect(response.headers.has("Content-Range")).toBe(false);
      expect(response.headers.has("Content-Length")).toBe(false);
      expect(await response.text()).toBe("");
      for (const name of ["Range", "If-Range", "If-None-Match"]) expect(seen[0]!.headers.has(name)).toBe(false);
    }
    const revalidation = await serve({ "If-None-Match": ETAG });
    expect(revalidation.status).toBe(304);
    expect(revalidation.headers.get("Accept-Ranges")).toBe("bytes");
    const stale = await serve({ Range: "bytes=10-19", "If-None-Match": '"older"' });
    expect(stale.status).toBe(206);
    expect(new Uint8Array(await stale.arrayBuffer())).toEqual(FILE.slice(10, 20));
  });

  test("If-Match refuses another file with 412 and passes the same one to its range", async () => {
    const refused = await serve({ Range: "bytes=0-9", "If-Match": '"older"' });
    expect(refused.status).toBe(412);
    expect(await refused.text()).toBe("");
    // If-Match compares strongly: a weak tag on the file never matches.
    expect((await serve({ "If-Match": 'W/"film-etag"' }, { etag: 'W/"film-etag"' })).status).toBe(412);
    const passed = await serve({ Range: "bytes=0-9", "If-Match": ETAG });
    expect(passed.status).toBe(206);
  });

  test("dates decide when the file has no matching tag header", async () => {
    const lastModified = "Mon, 21 Dec 2026 10:00:00 GMT";
    const before = "Sun, 20 Dec 2026 10:00:00 GMT";
    expect((await serve({ "If-Modified-Since": lastModified, Range: "bytes=0-9" }, { lastModified })).status).toBe(304);
    expect((await serve({ "If-Modified-Since": before, Range: "bytes=0-9" }, { lastModified })).status).toBe(206);
    expect((await serve({ "If-Unmodified-Since": before }, { lastModified })).status).toBe(412);
    // If-None-Match outranks If-Modified-Since.
    expect((await serve({ "If-None-Match": '"older"', "If-Modified-Since": lastModified }, { lastModified })).status).toBe(200);
  });

  test("HEAD ignores Range and describes the whole file with no body", async () => {
    const cases: Record<string, string>[] = [{}, { Range: "bytes=0-9" }, { Range: `bytes=${FILE.length}-` }];
    for (const headers of cases) {
      const response = await serve(headers, undefined, "HEAD");
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Length")).toBe(String(FILE.length));
      expect(response.headers.has("Content-Range")).toBe(false);
      expect(response.headers.get("Accept-Ranges")).toBe("bytes");
      expect(await response.text()).toBe("");
    }
    expect((await serve({ "If-None-Match": ETAG }, undefined, "HEAD")).status).toBe(304);
  });

  test("a missing file stays the asset's own answer", async () => {
    const response = await mediaResponse(get({ Range: "bytes=0-" }, "GET", "/media/nothing.mp4"), assets(), SIZES);
    expect(response.status).toBe(404);
    expect(response.headers.has("Content-Range")).toBe(false);
  });

  test("an encoded asset is never cut", async () => {
    const encoded = {
      fetch: async () => new Response("abcdef", { headers: { "Content-Length": "6", "Content-Encoding": "br" } }),
    };
    const response = await mediaResponse(get({ Range: "bytes=0-1" }), encoded, SIZES);
    expect(response.status).toBe(200);
  });
});

describe("precondition", () => {
  const file = new Headers({ ETag: ETAG });
  const ask = (headers: Record<string, string>) => precondition(get(headers), file);

  test("follows RFC 9110's order: If-Match, then If-None-Match", () => {
    expect(ask({})).toBeNull();
    expect(ask({ "If-Match": '"older"', "If-None-Match": ETAG })).toBe(412);
    expect(ask({ "If-Match": ETAG, "If-None-Match": ETAG })).toBe(304);
    expect(ask({ "If-Match": "*" })).toBeNull();
    expect(ask({ "If-None-Match": '"a", "b"' })).toBeNull();
  });
});

describe("the Worker with media", () => {
  const entry = withMedia(worker);
  const env = (seen: Request[]) => ({ ASSETS: assets(seen, { stated: true }) }) as unknown as Env;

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
