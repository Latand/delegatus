/*
 * The landing's films through the real Worker entry and workerd's own asset
 * binding, with the routes of landing/wrangler.jsonc. The binding answers the
 * Worker without a Content-Length, which a fake binding in a Bun test hides.
 *
 * By default the site is a scratch folder with an invented film, and the
 * bundle reads an invented manifest naming it. With LANDING_DIST set to a
 * built landing/site/dist, the test serves that build's Ukrainian film with
 * the committed manifest instead.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";

const directory = fileURLToPath(new URL("../", import.meta.url));
const config = JSON.parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
const binding = config.durable_objects.bindings[0];

async function site() {
  if (process.env.LANDING_DIST) {
    const dist = process.env.LANDING_DIST;
    const name = (await readdir(join(dist, "media"))).find((file) => /^film-uk\.[0-9a-f]{12}\.mp4$/.test(file));
    assert.ok(name, `${dist}/media holds no Ukrainian film`);
    return { dist, path: `/media/${name}`, bytes: await readFile(join(dist, "media", name)), manifest: null, cleanup: async () => {} };
  }
  const dist = await mkdtemp(join(tmpdir(), "landing-media-"));
  // Over a megabyte, so the binding streams it in several chunks.
  const bytes = Buffer.from(Array.from({ length: 1_300_003 }, (_, index) => (index * 7) % 256));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const name = `film-uk.${sha256.slice(0, 12)}.mp4`;
  await mkdir(join(dist, "media"), { recursive: true });
  await writeFile(join(dist, "media", name), bytes);
  await writeFile(join(dist, "index.html"), "<!doctype html><title>landing</title>");
  await writeFile(join(dist, "404.html"), "<!doctype html><title>missing</title>");
  const manifest = { uk: { file: "film-uk.mp4", sha256, bytes: bytes.length } };
  return { dist, path: `/media/${name}`, bytes, manifest, cleanup: () => rm(dist, { recursive: true, force: true }) };
}

async function runtime(dist, manifest) {
  const plugins = manifest ? [{
    name: "invented-manifest",
    setup(builder) {
      builder.onLoad({ filter: /[\\/]site[\\/]media[\\/]film\.json$/ }, () => ({ contents: JSON.stringify(manifest), loader: "json" }));
    },
  }] : [];
  const { outputFiles: [bundle] } = await build({
    entryPoints: [join(directory, "entry.ts")],
    bundle: true, external: ["cloudflare:*"], format: "esm", target: "es2022", write: false, plugins,
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.text, compatibilityDate: config.compatibility_date,
    cf: false, port: 0, host: "127.0.0.1", log: new Log(LogLevel.NONE),
    assets: {
      directory: dist, binding: config.assets.binding, run_worker_first: config.assets.run_worker_first,
      routerConfig: { has_user_worker: true }, assetConfig: { not_found_handling: config.assets.not_found_handling },
    },
    durableObjects: { [binding.name]: { className: binding.class_name, useSQLite: true } },
    versionMetadata: config.version_metadata.binding,
    bindings: { ...config.vars },
    outboundService: () => new Response("No network in this test", { status: 503 }),
  }));
  const url = await mf.ready;
  // Real sockets, so the status, headers and length are what a browser sees.
  const send = async (path, init = {}) => {
    const response = await fetch(new URL(path, url), { redirect: "manual", ...init, headers: { "Accept-Encoding": "identity", ...init.headers } });
    return { response, body: Buffer.from(await response.arrayBuffer()) };
  };
  return { mf, send };
}

test("films answer ranges, preconditions and HEAD through workerd's asset binding", async () => {
  const film = await site();
  let mf;
  try {
    const r = await runtime(film.dist, film.manifest);
    mf = r.mf;
    const size = film.bytes.length;

    const whole = await r.send(film.path);
    assert.equal(whole.response.status, 200);
    assert.equal(whole.response.headers.get("content-length"), String(size));
    assert.equal(whole.response.headers.get("accept-ranges"), "bytes");
    assert.equal(whole.response.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.ok(whole.body.equals(film.bytes));
    const etag = whole.response.headers.get("etag");
    assert.ok(etag);

    const open = 1_000_000 < size ? size - 300_001 : 1;
    // Range units are case-insensitive (RFC 9110 §14.1).
    const ranges = [["bytes=100-199", 100, 199], ["bytes=-512", size - 512, size - 1], [`bytes=${open}-`, open, size - 1], ["BYTES=100-199", 100, 199], ["Bytes=-512", size - 512, size - 1]];
    for (const [range, start, end] of ranges) {
      const { response, body } = await r.send(film.path, { headers: { Range: range } });
      assert.equal(response.status, 206, range);
      assert.equal(response.headers.get("content-range"), `bytes ${start}-${end}/${size}`, range);
      assert.equal(response.headers.get("content-length"), String(end - start + 1), range);
      assert.ok(body.equals(film.bytes.subarray(start, end + 1)), range);
    }

    for (const unit of ["bytes", "BYTES"]) {
      const past = await r.send(film.path, { headers: { Range: `${unit}=${size + 1000}-` } });
      assert.equal(past.response.status, 416, unit);
      assert.equal(past.response.headers.get("content-range"), `bytes */${size}`, unit);
      assert.equal(past.body.length, 0, unit);
    }

    for (const headers of [{ "If-None-Match": etag }, { Range: "bytes=0-9", "If-None-Match": etag }, { Range: "bytes=0-9", "If-None-Match": `W/${etag}` }]) {
      const { response, body } = await r.send(film.path, { headers });
      assert.equal(response.status, 304, JSON.stringify(headers));
      assert.equal(body.length, 0);
    }
    const weakIfRange = await r.send(film.path, { headers: { Range: "bytes=0-9", "If-Range": `W/${etag}` } });
    assert.equal(weakIfRange.response.status, 200);
    assert.equal(weakIfRange.body.length, size);
    const strongIfRange = await r.send(film.path, { headers: { Range: "bytes=0-9", "If-Range": etag } });
    assert.equal(strongIfRange.response.status, 206);
    assert.ok(strongIfRange.body.equals(film.bytes.subarray(0, 10)));
    assert.equal((await r.send(film.path, { headers: { Range: "bytes=0-9", "If-Match": '"another"' } })).response.status, 412);

    for (const headers of [{}, { Range: "bytes=0-9" }]) {
      const { response, body } = await r.send(film.path, { method: "HEAD", headers });
      assert.equal(response.status, 200, JSON.stringify(headers));
      assert.equal(response.headers.get("content-length"), String(size));
      assert.equal(response.headers.get("content-range"), null);
      assert.equal(body.length, 0);
    }

    const missing = await r.send("/media/film-uk.000000000000.mp4", { headers: { Range: "bytes=0-9" } });
    assert.equal(missing.response.status, 404);
    assert.equal(missing.response.headers.get("content-range"), null);
    // Other paths keep their routes: the page from the binding, /api and /stats from the Worker.
    assert.equal((await r.send("/")).response.status, 200);
    assert.equal((await r.send("/api/unknown", { method: "POST" })).response.status, 404);
    assert.equal((await r.send("/stats")).response.status, 403);
  } finally {
    await mf?.dispose();
    await film.cleanup();
  }
});
