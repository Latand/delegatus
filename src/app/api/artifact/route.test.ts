import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NextRequest } from "next/server";
import { KEEP_PNG, KEEP_TEXT, localFileKeepFixture, legacyReportPictureFixture } from "@/lib/artifact/localFile.fixture";
import { admittedAs, lexicalAllowedRoots } from "@/lib/artifact/localFile";
import { seedAgentMarkdownEvidence } from "@/lib/artifact/agentMarkdown.fixture";
import { reportMediaRoot } from "@/lib/reportMedia/lookup";
import { MEMBER_COOKIE } from "@/lib/team/sessions";
import { TemporaryDataStore } from "@/lib/runtime/temporaryDataStore";
import { GET as frameGET } from "./frame/[...rest]/route";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-artifact-route-"));
const { GET: serve } = await import("./route");
const responses: Response[] = [];
async function GET(...args: Parameters<typeof serve>) {
  const response = await serve(...args); responses.push(response); return response;
}

const savedHome = process.env.HOME;
const savedState = process.env.LLV_STATE_DIR;
const savedCache = process.env.XDG_CACHE_HOME;
let home = "";

beforeEach(() => {
  home = fs.mkdtempSync(path.join(sandbox, "home-"));
  process.env.HOME = path.dirname(home);
  process.env.XDG_CACHE_HOME = path.join(home, "cache");
  process.env.LLV_STATE_DIR = path.join(home, "state");
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR, "project-catalog.json"), JSON.stringify({ files: { fixture: { cwd: home, projectRoot: home } } }));
});
afterEach(async () => {
  for (const response of responses.splice(0)) if (response.body && !response.body.locked) await response.body.cancel();
  if (savedState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = savedState;
  process.env.HOME = savedHome;
  if (savedCache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = savedCache;
  delete process.env.LLV_ARTIFACT_MAX_BYTES;
  delete process.env.LLV_EVIDENCE_ROOTS;
  delete process.env.LLV_TS_HOST;
});
afterAll(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function request(query: Record<string, string>, headers: Record<string, string> = {}): NextRequest {
  const url = new URL("http://127.0.0.1:8898/api/artifact");
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return new NextRequest(url, { headers: { host: "127.0.0.1", ...headers } });
}

function write(rel: string, content: string | Buffer): string {
  const abs = path.join(home, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

async function errorCode(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { code?: string }).code;
}

test("serves a text artifact with restrictive headers", async () => {
  const abs = write("notes/build.log", "line one\nline two\n");
  const res = await GET(request({ path: abs }));
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("accept-ranges")).toBe("bytes");
  expect(res.headers.get("etag")).toMatch(/^"[^"]+"$/);
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get("content-disposition")).toBe('inline; filename="build.log"');
  expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(await res.text()).toBe("line one\nline two\n");
});

test("download mode switches to attachment disposition", async () => {
  const abs = write("notes/report.md", "# heading\n");
  const res = await GET(request({ path: abs, download: "1" }));
  expect(res.status).toBe(200);
  expect(res.headers.get("content-disposition")).toBe('attachment; filename="report.md"');
});

test("a control/quote-bearing filename is sanitized in the disposition", async () => {
  const abs = write('weird"name.txt', "x");
  const res = await GET(request({ path: abs }));
  expect(res.status).toBe(200);
  expect(res.headers.get("content-disposition")).toBe('inline; filename="weird_name_.txt"');
});

test("meta mode returns identity and size, never bytes", async () => {
  const abs = write("src/main.ts", "export const answer = 42;\n");
  const res = await GET(request({ path: abs, mode: "meta" }));
  expect(res.status).toBe(200);
  const meta = (await res.json()) as Record<string, unknown>;
  expect(meta.name).toBe("main.ts");
  expect(meta.kind).toBe("text");
  expect(meta.size).toBe(26);
  expect(typeof meta.etag).toBe("string");
  expect(JSON.stringify(meta)).not.toContain("answer");
});

test("byte ranges return 206 with the exact window", async () => {
  const abs = write("big.txt", "0123456789");
  const res = await GET(request({ path: abs }, { range: "bytes=2-5" }));
  expect(res.status).toBe(206);
  expect(res.headers.get("content-range")).toBe("bytes 2-5/10");
  expect(await res.text()).toBe("2345");
});

test("an unsatisfiable range is 416, not a silent full body", async () => {
  const abs = write("big.txt", "0123456789");
  const res = await GET(request({ path: abs }, { range: "bytes=10-" }));
  expect(res.status).toBe(416);
  expect(res.headers.get("content-range")).toBe("bytes */10");
});

test("If-Match with a stale validator reports the file changed", async () => {
  const abs = write("live.log", "before");
  const first = await GET(request({ path: abs }));
  const etag = first.headers.get("etag")!;
  await first.arrayBuffer();
  const ok = await GET(request({ path: abs }, { "if-match": etag }));
  expect(ok.status).toBe(200);
  await ok.arrayBuffer();
  fs.writeFileSync(abs, "after — different mtime/size");
  const changed = await GET(request({ path: abs }, { "if-match": etag }));
  expect(changed.status).toBe(412);
  expect(await errorCode(changed)).toBe("changed");
});

test("paths outside the allowed roots are denied", async () => {
  const outside = path.join(sandbox, "outside.txt");
  fs.writeFileSync(outside, "secret");
  for (const p of [outside, "/etc/hostname", path.join(home, "..", "escape.txt")]) {
    const res = await GET(request({ path: p }));
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("access-denied");
  }
});

test("a symlink under home escaping the root is denied", async () => {
  const outside = path.join(sandbox, "target.txt");
  fs.writeFileSync(outside, "outside bytes");
  const link = path.join(home, "innocent.txt");
  fs.symlinkSync(outside, link);
  const res = await GET(request({ path: link }));
  expect(res.status).toBe(403);
  expect(await errorCode(res)).toBe("access-denied");
});

test("directories and FIFOs are refused as non-files", async () => {
  const dir = path.join(home, "adir.txt");
  fs.mkdirSync(dir);
  const dirRes = await GET(request({ path: dir }));
  expect(dirRes.status).toBe(404);
  expect(await errorCode(dirRes)).toBe("not-a-file");

  const fifo = path.join(home, "pipe.log");
  execSync(`mkfifo ${JSON.stringify(fifo)}`);
  const fifoRes = await GET(request({ path: fifo }));
  expect(fifoRes.status).toBe(404);
  expect(await errorCode(fifoRes)).toBe("not-a-file");
});

test("a missing file is an explicit 404", async () => {
  const res = await GET(request({ path: path.join(home, "gone.txt") }));
  expect(res.status).toBe(404);
  expect(await errorCode(res)).toBe("not-found");
});

test("unsupported extensions — including .jsonl transcripts — are refused", async () => {
  for (const rel of ["archive.zip", "session.jsonl", "noext"]) {
    const abs = write(rel, "content");
    const res = await GET(request({ path: abs }));
    expect(res.status).toBe(415);
    expect(await errorCode(res)).toBe("unsupported");
  }
});

test("content that contradicts the extension is refused", async () => {
  const fakePng = write("shot.png", "<!DOCTYPE html><script>alert(1)</script>");
  const pngRes = await GET(request({ path: fakePng }));
  expect(pngRes.status).toBe(415);
  expect(await errorCode(pngRes)).toBe("mime-mismatch");
  /* meta refuses too: the mismatch surfaces at open time */
  const pngMeta = await GET(request({ path: fakePng, mode: "meta" }));
  expect(pngMeta.status).toBe(415);

  const fakePdf = write("doc.pdf", "just text, no pdf header");
  const pdfRes = await GET(request({ path: fakePdf }));
  expect(pdfRes.status).toBe(415);
  expect(await errorCode(pdfRes)).toBe("mime-mismatch");

  const binaryTxt = write("data.txt", Buffer.from([0x00, 0x01, 0x02, 0x03]));
  const txtRes = await GET(request({ path: binaryTxt }));
  expect(txtRes.status).toBe(415);
  expect(await errorCode(txtRes)).toBe("mime-mismatch");
});

test("a file over the configured byte bound is refused as too large", async () => {
  process.env.LLV_ARTIFACT_MAX_BYTES = "16";
  const abs = write("huge.txt", "x".repeat(64));
  const res = await GET(request({ path: abs }));
  expect(res.status).toBe(413);
  expect(await errorCode(res)).toBe("too-large");
  const meta = await GET(request({ path: abs, mode: "meta" }));
  /* meta still answers, so the client can show size in the oversized state */
  expect(meta.status).toBe(200);
});

test("SVG is served with a sandboxing CSP; PDF passes magic-byte agreement", async () => {
  const svg = write("art.svg", '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const svgRes = await GET(request({ path: svg }));
  expect(svgRes.status).toBe(200);
  expect(svgRes.headers.get("content-type")).toBe("image/svg+xml");
  expect(svgRes.headers.get("content-security-policy")).toContain("sandbox");
  expect(svgRes.headers.get("content-security-policy")).toContain("script-src 'none'");

  const pdf = write("doc.pdf", "%PDF-1.4\n1 0 obj\nendobj\ntrailer\n%%EOF\n");
  const pdfRes = await GET(request({ path: pdf }));
  expect(pdfRes.status).toBe(200);
  expect(pdfRes.headers.get("content-type")).toBe("application/pdf");
});

test("cross-origin callers are rejected before any disk access", async () => {
  const abs = write("ok.txt", "content");
  const res = await GET(request({ path: abs }, { origin: "https://evil.example" }));
  expect(res.status).toBe(403);
});

test("~ and file:// spellings resolve inside the allowed root", async () => {
  write("linked/readme.md", "hello\n");
  for (const spelling of [`~/${path.basename(home)}/linked/readme.md`, `file://${home}/linked/readme.md`]) {
    const res = await GET(request({ path: spelling }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello\n");
  }
});

/* A 1×1 PNG: the evidence roots serve rasters, and the sniff must agree. */
const PNG_BYTES = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

for (const spelling of ["direct", "alias", "chain", "suffix", "hidden-folder", "folder-suffix", "normalized", "file-url", "folder-link", "tool-config", "git-alias", "nested", "nested-alias"]) {
  test(`hidden path policy refuses artifact ${spelling}`, async () => {
    const hidden = write(".env.local", "fixture private text\n");
    const notes = write(".meta/notes.txt", "fixture private text\n");
    write(".claude/settings.local.json", "fixture private text\n");
    const config = write(".git/config", "fixture private text\n");
    fs.symlinkSync(hidden, path.join(home, "alias.txt"));
    fs.symlinkSync(path.join(home, "alias.txt"), path.join(home, "chain.txt"));
    fs.symlinkSync(hidden, path.join(home, "report.txt:12"));
    fs.symlinkSync(path.dirname(notes), path.join(home, "meta-link"));
    fs.symlinkSync(config, path.join(home, "via-config.txt"));
    write(".worktrees/wt-a/.meta/notes.txt", "fixture private text\n");
    const nested = write(".worktrees/wt-a/.env.local", "fixture private text\n");
    fs.symlinkSync(nested, path.join(home, ".worktrees/wt-a/alias.txt"));
    const paths: Record<string, string> = {
      direct: hidden, alias: path.join(home, "alias.txt"), chain: path.join(home, "chain.txt"),
      suffix: path.join(home, "report.txt:12"), "hidden-folder": notes, "folder-suffix": `${notes}:12`,
      normalized: `${home}/sub/../.meta/notes.txt`, "file-url": `file://${notes}`,
      "folder-link": path.join(home, "meta-link/notes.txt"), "tool-config": path.join(home, ".claude/settings.local.json"),
      "git-alias": path.join(home, "via-config.txt"), nested: path.join(home, ".worktrees/wt-a/.meta/notes.txt"),
      "nested-alias": path.join(home, ".worktrees/wt-a/alias.txt"),
    };
    const res = await GET(request({ path: paths[spelling]!, ...(spelling === "alias" ? { download: "1" } : {}) }));
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain('"code":"access-denied"');
    expect(body).not.toContain("fixture private text");
  });
}

test("hidden path policy refuses a Codex checkout alias", async () => {
  const fixture = localFileKeepFixture(home);
  process.env.HOME = fixture.home;
  process.env.LLV_STATE_DIR = fixture.state;
  const hidden = path.join(fixture.codex, ".env.local");
  const alias = path.join(fixture.codex, "alias.txt");
  fs.writeFileSync(hidden, "fixture private text\n");
  fs.symlinkSync(hidden, alias);
  const res = await GET(request({ path: alias }));
  expect(res.status).toBe(403);
  expect(await errorCode(res)).toBe("access-denied");
});

test("hidden path policy refuses an artifact's legacy kept copy", async () => {
  const requested = path.join(home, ".hidden-kept.png");
  const store = reportMediaRoot();
  const file = `${"a".repeat(64)}.png`;
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, file), PNG_BYTES);
  fs.writeFileSync(path.join(store, "index.json"), JSON.stringify([{ path: requested, file, bytes: PNG_BYTES.length, mtimeMs: 1, at: 1, project: null }]));
  const res = await GET(request({ path: requested }));
  expect(res.status).toBe(403);
  expect(await errorCode(res)).toBe("access-denied");
});

test("keep path policy serves worktree reports and evidence with identical bytes", async () => {
  const fixture = localFileKeepFixture(home);
  process.env.HOME = fixture.home;
  process.env.LLV_STATE_DIR = fixture.state;
  process.env.LLV_EVIDENCE_ROOTS = `${fixture.evidence}:${fixture.external}`;
  for (const [files, bytes] of [[fixture.images, KEEP_PNG], [fixture.texts, Buffer.from(KEEP_TEXT)]] as const) {
    for (const file of files) {
      const res = await GET(request({ path: file }));
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
    }
  }
  const { keepReportPictures } = await import("@/lib/reportMedia/store");
  expect(await keepReportPictures([fixture.deletedProject], { now: 1000, projectOf: () => null })).toEqual([fixture.deletedProject]);
  fs.unlinkSync(fixture.deletedProject);
  const res = await GET(request({ path: fixture.deletedProject }));
  expect(res.status).toBe(200);
  expect(Buffer.from(await res.arrayBuffer())).toEqual(KEEP_PNG);
});

test("an evidence image under /var/tmp opens by default (#2084)", async () => {
  delete process.env.LLV_EVIDENCE_ROOTS;
  const lane = fs.mkdtempSync(path.join("/var/tmp", "llv-artifact-evidence-"));
  try {
    const render = path.join(lane, "after.png");
    fs.writeFileSync(render, PNG_BYTES);
    const res = await GET(request({ path: render }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG_BYTES)).toBe(true);
  } finally {
    fs.rmSync(lane, { recursive: true, force: true });
  }
});

test("direct evidence reads serve raster images only", async () => {
  const evidence = fs.mkdtempSync(path.join(sandbox, "evidence-"));
  const elsewhere = fs.mkdtempSync(path.join(sandbox, "elsewhere-"));
  process.env.LLV_EVIDENCE_ROOTS = evidence;
  const render = path.join(evidence, "lane", "shot.png");
  fs.mkdirSync(path.dirname(render), { recursive: true });
  fs.writeFileSync(render, PNG_BYTES);
  expect((await GET(request({ path: render }))).status).toBe(200);

  const notes = path.join(evidence, "notes.txt");
  fs.writeFileSync(notes, "text");
  const svg = path.join(evidence, "drawing.svg");
  fs.writeFileSync(svg, "<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
  const outside = path.join(elsewhere, "secret.png");
  fs.writeFileSync(outside, PNG_BYTES);
  const link = path.join(evidence, "link.png");
  fs.symlinkSync(outside, link);
  for (const p of [notes, svg, outside, link, path.join(evidence, "..", path.basename(elsewhere), "secret.png")]) {
    const res = await GET(request({ path: p }));
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("access-denied");
  }
});

test("evidence HTML metadata never exposes a direct body or download", async () => {
  const content = "<h1>Fixture disk report</h1>";
  const abs = write("state/evidence/agents/fixture/report.HTM", content);
  const meta = await GET(request({ path: abs, mode: "meta" }));
  expect(meta.status).toBe(200);
  const body = await meta.text();
  expect(JSON.parse(body)).toMatchObject({ name: "report.HTM", kind: "text", frameOnly: true });
  expect(body).not.toContain(content);
  const queries: Record<string, string>[] = [{ path: abs }, { path: abs, download: "1" }];
  for (const params of queries) {
    const res = await GET(request(params, { range: "bytes=0-9" }));
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("access-denied");
  }
  process.env.LLV_ARTIFACT_MAX_BYTES = "8";
  expect((await GET(request({ path: abs, mode: "meta" }))).status).toBe(413);
});

test.skipIf(process.platform === "win32")("default legacy temp admits rasters and denies HTML metadata", async () => {
  delete process.env.LLV_EVIDENCE_ROOTS;
  const legacy = path.join("/var/tmp", path.basename(home), "report");
  const denied = await GET(request({ path: `${legacy}.html`, mode: "meta" }));
  expect(denied.status).toBe(403);
  expect(await errorCode(denied)).toBe("access-denied");
  expect(admittedAs(`${legacy}.png`, lexicalAllowedRoots())).toBe("evidence");

  const explicit = fs.mkdtempSync(path.join(sandbox, "opted-in-evidence-"));
  process.env.LLV_EVIDENCE_ROOTS = explicit;
  const raster = path.join(explicit, "chart.png");
  const report = path.join(explicit, "report.html");
  fs.writeFileSync(raster, KEEP_PNG);
  fs.writeFileSync(report, "<h1>Opted-in report</h1>");
  const image = await GET(request({ path: raster }));
  expect(image.status).toBe(200);
  expect(Buffer.from(await image.arrayBuffer())).toEqual(KEEP_PNG);
  const metadata = await GET(request({ path: report, mode: "meta" }));
  expect(metadata.status).toBe(200);
  expect(await metadata.json()).toMatchObject({ frameOnly: true });
});

test("evidence metadata refuses escapes, hidden reports, the picture store and other formats", async () => {
  const abs = write("state/evidence/agents/fixture/report.html", "<p>Fixture report</p>");
  const outside = write("state/private/index.html", "<p>Private fixture</p>");
  const hidden = write("state/evidence/agents/fixture/.local/index.html", "<p>Private fixture</p>");
  const markdown = write("state/evidence/agents/fixture/notes.md", "# Fixture notes");
  const alias = path.join(path.dirname(abs), "alias.html");
  fs.symlinkSync(outside, alias);
  const pictureStore = path.join(reportMediaRoot(), "index.html");
  fs.mkdirSync(path.dirname(pictureStore), { recursive: true });
  fs.writeFileSync(pictureStore, "<p>Private fixture</p>");

  for (const file of [`${home}/state/evidence/../private/index.html`, alias, hidden, markdown, pictureStore]) {
    const res = await GET(request({ path: file, mode: "meta" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "access-denied" });
  }
});

test("saved agent Markdown paths follow their producer's workspace for metadata and bytes", async () => {
  const fixture = seedAgentMarkdownEvidence(home);
  const [owner, reader, other] = fixture.sessions;
  const body = "# Garden report\n\n## Seedlings\n\nThree trays.\n";
  const queries: Record<string, string>[] = [{ mode: "meta" }, {}, { download: "1" }];
  const read = (file: string, value: string | undefined, query: Record<string, string> = {}, headers: Record<string, string> = {}) =>
    GET(request({ path: file, ...query }, value ? { cookie: `${MEMBER_COOKIE}=${value}`, ...headers } : headers));
  const report = (directory: string, file = "report.md") => {
    const target = path.join(directory, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
    return target;
  };
  try {
    const parent = report(fixture.parent.directory);
    const child = report(fixture.child.directory, "notes/report.MARKDOWN");
    const foreign = report(fixture.foreign.directory);
    for (const [file, value] of [[parent, owner], [parent, reader], [child, owner], [child, reader], [foreign, other]] as const) {
      const meta = await read(file, value, { mode: "meta" });
      expect(meta.status).toBe(200);
      const metadata = await meta.json() as { kind: string; mime: string; etag: string; frame?: string };
      expect(metadata).toMatchObject({ kind: "text", mime: "text/plain; charset=utf-8", size: Buffer.byteLength(body) });
      expect(metadata.frame).toBeUndefined();
      const response = await read(file, value, {}, { "if-match": metadata.etag, range: "bytes=0-14" });
      expect(response.status).toBe(206);
      expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await response.text()).toBe(body.slice(0, 15));
      const download = await read(file, value, { download: "1" });
      expect(download.status).toBe(200);
      expect(download.headers.get("content-disposition")).toStartWith("attachment;");
      expect(await download.text()).toBe(body);
    }

    const missingHash = "d".repeat(32);
    const falseHash = "e".repeat(32);
    const absentLaunch = "fixture-absent-launch";
    const staleHash = createHash("sha256").update(absentLaunch).digest("hex").slice(0, 32);
    const missing = report(path.join(home, "state/evidence/agents", missingHash));
    const falseBinding = report(path.join(home, "state/evidence/agents", falseHash));
    const stale = report(path.join(home, "state/evidence/agents", staleHash));
    const index = new TemporaryDataStore();
    try {
      index.bindAgent(falseHash, fixture.child.launchId);
      index.bindAgent(staleHash, absentLaunch);
    } finally { index.close(); }
    const privateState = report(path.join(home, "state/private"));
    const hidden = report(fixture.child.directory, ".internal/report.md");
    const nonMarkdown = report(fixture.child.directory, "report.txt");
    const rootReport = report(path.join(home, "state/evidence"));
    const aliases = [privateState, foreign].map((target, i) => {
      const alias = path.join(fixture.child.directory, `alias-${i}.md`);
      fs.symlinkSync(target, alias);
      return alias;
    });
    const projectAlias = path.join(home, "from-project.md");
    fs.symlinkSync(child, projectAlias);
    const directoryAlias = path.join(fixture.child.directory, "other");
    fs.symlinkSync(fixture.foreign.directory, directoryAlias, "dir");
    for (const query of queries) {
      for (const [file, value, status, code] of [
        [parent, undefined, 401, "member_required"], [child, other, 403, "workspace_forbidden"], [foreign, reader, 403, "workspace_forbidden"],
        ...[privateState, hidden, nonMarkdown, rootReport, missing, falseBinding, stale, projectAlias, ...aliases, path.join(directoryAlias, "report.md")]
          .flatMap(file => [[file, owner, 403, "access-denied"], [file, reader, 403, undefined]] as const),
      ] as const) {
        const denied = await read(file, value, query);
        expect(denied.status, path.basename(file)).toBe(status);
        const text = await denied.text();
        if (code) expect(JSON.parse(text)).toMatchObject({ code });
        expect(text).not.toContain("Three trays");
      }
    }

    const forgedProject = await read(foreign, reader, { mode: "meta", project: fixture.project });
    expect(await errorCode(forgedProject)).toBe("workspace_forbidden");

    // The existing project HTML route still mints a frame for a workspace reader.
    const html = write("project-report.html", "<h1>Project report</h1>");
    const meta = await read(html, reader, { mode: "meta" });
    expect(meta.status).toBe(200);
    const frame = (await meta.json() as { frame: string }).frame;
    const rendered = await frameGET(new NextRequest(new URL(frame, "http://127.0.0.1:8898"), { headers: { host: "127.0.0.1" } }));
    expect(rendered.status).toBe(200);
    expect(await rendered.text()).toContain("<h1>Project report</h1>");
    expect((await read(html, other, { mode: "meta" })).status).toBe(403);

    const earlier = await read(child, reader, { mode: "meta" });
    const { etag } = await earlier.json() as { etag: string };
    fixture.revokeReader();
    const revoked = await read(child, reader, {}, { "if-match": etag });
    expect(revoked.status).toBe(403);
    expect(await errorCode(revoked)).toBe("workspace_forbidden");
  } finally { fixture.close(); }
});

test("a same-directory evidence HTML alias opens and a missing report returns not found", async () => {
  const report = write("state/evidence/agents/aliases/report.html", "<h1>Alias report</h1>");
  const alias = path.join(path.dirname(report), "latest.html");
  fs.symlinkSync(report, alias);
  const admitted = await GET(request({ path: alias, mode: "meta" }));
  expect(admitted.status).toBe(200);
  const metadata = await admitted.json() as { frame?: string };
  expect(metadata.frame).toMatch(/\/report\.html$/);

  const missing = await GET(request({ path: path.join(path.dirname(report), "missing.html"), mode: "meta" }));
  expect(missing.status).toBe(404);
  expect(await errorCode(missing)).toBe("not-found");
});

test("evidence HTML grants stay inside the admitting root and report directory", async () => {
  const firstRoot = fs.mkdtempSync(path.join(sandbox, "evidence-root-a-"));
  const secondRoot = fs.mkdtempSync(path.join(sandbox, "evidence-root-b-"));
  process.env.LLV_EVIDENCE_ROOTS = [firstRoot, secondRoot].join(path.delimiter);
  const firstReportDir = path.join(firstRoot, "agents", "first");
  const secondReportDir = path.join(secondRoot, "agents", "second");
  fs.mkdirSync(firstReportDir, { recursive: true });
  fs.mkdirSync(secondReportDir, { recursive: true });
  const report = path.join(firstReportDir, "index.html");
  const otherReport = path.join(secondReportDir, "index.html");
  fs.writeFileSync(report, "<p>first report</p>");
  fs.writeFileSync(otherReport, "<p>second report</p>");
  fs.symlinkSync(otherReport, path.join(firstReportDir, "cross-root.html"));

  const sibling = path.join(firstRoot, "agents", "sibling");
  fs.mkdirSync(sibling, { recursive: true });
  const siblingReport = path.join(sibling, "index.html");
  fs.writeFileSync(siblingReport, "<p>sibling report</p>");
  fs.symlinkSync(siblingReport, path.join(firstReportDir, "out-of-directory.html"));

  for (const alias of ["cross-root.html", "out-of-directory.html"]) {
    const response = await GET(request({ path: path.join(firstReportDir, alias), mode: "meta" }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "access-denied" });
  }
  expect((await GET(request({ path: report, mode: "meta" }))).status).toBe(200);
});

test("managed evidence root symlinks serve the report and raster, then refuse a retargeted root", async () => {
  const managed = path.join(process.env.LLV_STATE_DIR!, "evidence");
  fs.rmSync(managed, { recursive: true, force: true });
  const canonical = fs.mkdtempSync(path.join(sandbox, "managed-evidence-target-"));
  fs.symlinkSync(canonical, managed, "dir");
  const report = path.join(canonical, "agents", "fixture", "index.html");
  fs.mkdirSync(path.dirname(report), { recursive: true });
  fs.writeFileSync(report, "<p>managed report</p>");
  fs.writeFileSync(path.join(path.dirname(report), "chart.png"), KEEP_PNG);
  const response = await GET(request({ path: path.join(managed, "agents", "fixture", "index.html"), mode: "meta" }));
  expect(response.status).toBe(200);
  const { frame } = await response.json() as { frame: string };
  const signedDir = Buffer.from(frame.split("/")[4]!.split(".")[0]!, "base64url").toString("utf8");
  expect(signedDir).toBe(path.dirname(report));
  const { GET: getFrame } = await import("./frame/[...rest]/route");
  const read = async (url: string) => getFrame(new NextRequest(new URL(url, "http://127.0.0.1:8898"), { headers: { host: "127.0.0.1:8898" } }));
  expect(await (await read(frame)).text()).toContain("managed report");
  const chart = await read(frame.replace("index.html", "chart.png"));
  expect(chart.status).toBe(200);
  await chart.arrayBuffer();
  const replacement = fs.mkdtempSync(path.join(sandbox, "retargeted-evidence-root-"));
  fs.rmSync(managed);
  fs.symlinkSync(replacement, managed, "dir");
  expect((await read(frame)).status).toBe(403);
});

test("an evidence image opens from the tailnet origin the phone uses", async () => {
  const evidence = fs.mkdtempSync(path.join(sandbox, "evidence-"));
  process.env.LLV_EVIDENCE_ROOTS = evidence;
  process.env.LLV_TS_HOST = "viewer.tailnet-example.ts.net";
  const render = path.join(evidence, "phone.png");
  fs.writeFileSync(render, PNG_BYTES);
  const phone = await GET(request({ path: render }, {
    host: "viewer.tailnet-example.ts.net",
    origin: "https://viewer.tailnet-example.ts.net",
    "sec-fetch-site": "same-origin",
  }));
  expect(phone.status).toBe(200);
  expect(phone.headers.get("content-type")).toBe("image/png");
});

test("a .png link in an evidence root to a home file that is no image is refused", async () => {
  const evidence = fs.mkdtempSync(path.join(sandbox, "evidence-"));
  process.env.LLV_EVIDENCE_ROOTS = evidence;
  const notes = write(".env", "private home notes\n");
  const link = path.join(evidence, "leak.png");
  fs.symlinkSync(notes, link);
  const res = await GET(request({ path: link }));
  expect(res.status).toBe(403);
  expect(await errorCode(res)).toBe("access-denied");
});


test("file routes refuse unrelated home files while admitting registered projects and worktrees", async () => {
  // The publication gate isolates under the default evidence root; this case tests project admission alone.
  process.env.LLV_EVIDENCE_ROOTS = "";
  const { GET: image } = await import("../image/route");
  const state = process.env.LLV_STATE_DIR!;
  const catalog = path.join(state, "project-catalog.json");
  const previous = fs.existsSync(catalog) ? fs.readFileSync(catalog) : null;
  fs.mkdirSync(state, { recursive: true });
  const project = path.join(home, "project");
  const worktree = path.join(home, "checkout");
  fs.mkdirSync(project); fs.mkdirSync(worktree);
  fs.writeFileSync(catalog, JSON.stringify({ files: { a: { cwd: project, projectRoot: project }, b: { cwd: worktree, projectRoot: project } } }));
  try {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    for (const route of [GET, image]) {
      const privateFile = write("personal/notes.png", png);
      const refused = await route(request({ path: privateFile }));
      expect(refused.status).toBe(403);
      expect(await refused.text()).not.toContain(png.toString("base64"));
      for (const dir of ["project", "checkout"]) {
        const file = write(`${dir}/render.png`, png);
        const response = await route(request({ path: file }));
        expect(response.status).toBe(200);
        await response.arrayBuffer();
      }
      const escape = path.join(project, "escape.png");
      if (!fs.existsSync(escape)) fs.symlinkSync(privateFile, escape);
      expect((await route(request({ path: escape }))).status).toBe(403);
    }
  } finally {
    if (previous) fs.writeFileSync(catalog, previous); else fs.rmSync(catalog, { force: true });
  }
});

for (const hidden of [".private-picture.png", ".private/picture.png"]) {
  for (const spelling of ["deleted-alias", "direct-copy", "copy-alias", "deleted-checkout"]) {
    test(`hidden path policy refuses legacy retained ${hidden} via ${spelling}`, async () => {
      const legacy = legacyReportPictureFixture(path.join(home, "legacy-checkout"), hidden);
      const copyAlias = path.join(home, "copy-alias.png");
      fs.symlinkSync(legacy.copy, copyAlias);
      const file = spelling === "direct-copy" ? legacy.copy : spelling === "copy-alias" ? copyAlias : legacy.alias;
      if (spelling === "deleted-checkout") {
        fs.rmSync(path.join(home, "legacy-checkout"), { recursive: true, force: true });
        fs.writeFileSync(path.join(process.env.LLV_STATE_DIR!, "project-catalog.json"), JSON.stringify({ files: {} }));
      } else {
        expect(fs.existsSync(legacy.source)).toBeTrue();
      }
      const res = await GET(request({ path: file }));
      expect(res.status).toBe(403);
      expect(await errorCode(res)).toBe("access-denied");
    });
  }
}
