import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NextRequest } from "next/server";
import type { Browser, Page } from "playwright-core";

import { openFixture, serveEvidenceFixture } from "@/components/kanban/issue1695BrowserHarness";
import { createLaneRepo, LANE_BRANCH } from "@/lib/laneReview/gitFixture";
import { laneChangesGET } from "@/lib/laneReview/http";
import type { Pipeline } from "@/lib/pipelines/types";
import { createTaskFilesCaches } from "@/lib/taskFiles/cache";
import { taskFileContentGET, taskFilesGET } from "@/lib/taskFiles/http";
import { realExec } from "@/lib/workflows/provision";

/* What an agent made, for the board driver's «what an agent made» case: a
   lane's repository with pictures, documents, a PDF, a page of code, a deleted
   file and a long list, read through the real route handlers, and the same
   files behind the links of one feed message. Every name and text is synthetic. */

export const MADE_LANE = "p-stop-once";
export const MADE_TASK = "t-stop-once";

type Lang = "en" | "uk";

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");

/** A drawn screen, so a frame shows whether a picture can be read. */
async function screenPicture(width: number, height: number, dark: boolean, title: string, rows: string[]): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  const unit = Math.min(width, 1440) / (width < height ? 390 : 1440) * (width < height ? 1 : 1);
  const ink = dark ? "#e9e9ef" : "#1c1c22";
  const quiet = dark ? "#9a9aa8" : "#6b6b78";
  const page = dark ? "#15151a" : "#f6f6f8";
  const raised = dark ? "#1f1f26" : "#ffffff";
  const pad = 24 * unit;
  const rowHeight = 64 * unit;
  const body = rows.map((row, index) => {
    const y = 132 * unit + index * (rowHeight + 10 * unit);
    if (y + rowHeight > height - pad) return "";
    return `<rect x="${pad}" y="${y}" width="${width - pad * 2}" height="${rowHeight}" rx="${10 * unit}" fill="${raised}"/>
      <circle cx="${pad + 26 * unit}" cy="${y + rowHeight / 2}" r="${5 * unit}" fill="${index % 3 === 0 ? "#3fa46a" : index % 3 === 1 ? "#5b7cfa" : "#d59a2f"}"/>
      <text x="${pad + 46 * unit}" y="${y + rowHeight / 2 + 5 * unit}" font-family="DejaVu Sans" font-size="${15 * unit}" fill="${ink}">${xml(row)}</text>`;
  }).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${page}"/>
    <text x="${pad}" y="${58 * unit}" font-family="DejaVu Sans" font-size="${24 * unit}" font-weight="bold" fill="${ink}">${xml(title)}</text>
    <text x="${pad}" y="${92 * unit}" font-family="DejaVu Sans" font-size="${14 * unit}" fill="${quiet}">${rows.length} results</text>${body}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** A PDF of plain pages, so the pane has more than one to draw. */
function plainPdf(pages: string[][]): Buffer {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${pages.map((_, index) => `${4 + index * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  pages.forEach((lines, index) => {
    const stream = `BT /F1 22 Tf 56 770 Td (${lines[0]}) Tj /F1 11 Tf ${lines.slice(1).map((line) => `0 -19 Td (${line}) Tj`).join(" ")} ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${5 + index * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => { const at = body.length; body += `${index + 1} 0 obj\n${object}\nendobj\n`; return at; });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.from(`${body}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

const component = (edited: boolean) => [
  `import { useEffect, useMemo, useRef, useState } from "react";`,
  ``,
  `import { rankResults, type SearchHit, type SearchQuery } from "@/lib/search/rank";`,
  ...(edited ? [`import { EmptyResults } from "./EmptyResults";`] : []),
  ``,
  `const PAGE = ${edited ? 40 : 20};`,
  ``,
  `/** The result list under the search field: ranked hits, a page at a time, with the matched words marked in place. */`,
  `export function SearchResults({ query, hits, onOpen }: { query: SearchQuery; hits: readonly SearchHit[]; onOpen: (hit: SearchHit) => void }) {`,
  `  const [shown, setShown] = useState(PAGE);`,
  `  const ranked = useMemo(() => rankResults(hits, query), [hits, query]);`,
  `  const list = useRef<HTMLUListElement>(null);`,
  ``,
  `  useEffect(() => {`,
  edited ? `    setShown(PAGE); // a new query starts from its first page, wherever the last one had been scrolled to` : `    setShown(20);`,
  `    list.current?.scrollTo({ top: 0 });`,
  `  }, [query]);`,
  ``,
  ...(edited ? [`  if (!ranked.length) return <EmptyResults query={query} />;`, ``] : [`  if (!ranked.length) return null;`, ``]),
  `  return (`,
  `    <ul ref={list} className="results">`,
  `      {ranked.slice(0, shown).map((hit) => (`,
  `        <li key={hit.id}>`,
  `          <button type="button" onClick={() => onOpen(hit)}>{hit.title}</button>`,
  `        </li>`,
  `      ))}`,
  `    </ul>`,
  `  );`,
  `}`,
  ``,
  ...Array.from({ length: 160 }, (_, index) => `export const weight${index + 1} = ${edited && index % 40 === 7 ? (index + 1) * 2 : index + 1}; // tuned on the recorded queries`),
  ``,
].join("\n");

const guide = (lang: Lang) => (lang === "uk" ? [
  "# Порожній пошук: що бачить людина", "",
  "Раніше порожній результат показував білу сторінку. Тепер він каже, чого саме не знайдено, і пропонує наступний крок.", "",
  "![Екран на комп'ютері](../../evidence/search-empty-1440-uk-dark.png)", "",
  "## Що змінилося", "", "- Перший екран показує **40** результатів замість 20.", "- Порожній стан має одну кнопку: «Шукати всюди».", "- Помилка сервера більше не виглядає як «нічого не знайдено».", "",
  "| Запит | Було, мс | Стало, мс |", "| --- | --- | --- |", "| перемикання акаунта | 412 | 96 |", "| експорт рахунків у CSV | 530 | 121 |", "",
  "```ts", "const PAGE = 40; // один екран на великому моніторі", "```", "",
  ...Array.from({ length: 10 }, (_, index) => [`## Крок ${index + 1}`, "", "Відкрийте дошку, введіть запит і перевірте, що підказка називає саме ці слова. Потім очистьте поле: список повертається на місце, де його залишили.", ""]).flat(),
] : [
  "# Empty search: what a person sees", "",
  "An empty result used to show a blank page. It now says what was not found and offers the next step.", "",
  "![The screen on a computer](../../evidence/search-empty-1440-en-dark.png)", "",
  "## What changed", "", "- The first screen shows **40** results instead of 20.", "- The empty state has one button: “Search everywhere”.", "- A server error no longer looks like “nothing found”.", "",
  "| Query | Before, ms | After, ms |", "| --- | --- | --- |", "| switch an account | 412 | 96 |", "| export invoices to CSV | 530 | 121 |", "",
  "```ts", "const PAGE = 40; // one screen on a large monitor", "```", "",
  ...Array.from({ length: 10 }, (_, index) => [`## Step ${index + 1}`, "", "Open the board, type a query and check that the hint names exactly those words. Then clear the field: the list returns to where it was left.", ""]).flat(),
]).join("\n");

const REPORT_HTML = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><body style="font:16px/1.5 sans-serif;max-width:720px;margin:32px auto;padding:0 16px"><h1>Timing report</h1><p>Every recorded query, before and after.</p><table border=1 cellpadding=8 style="border-collapse:collapse;width:100%"><tr><th>Query<th>Before<th>After${Array.from({ length: 48 }, (_, index) => `<tr><td>recorded query ${index + 1}<td>412 ms<td>${90 + index} ms`).join("")}</table>`;

type Phase = { lang: Lang; branch: "small" | "mixed" | "pending" | "words" | "full" | "large" | "binary"; pr: boolean };
type Scene = { base: string; stop: () => void; set: (next: Partial<Phase>) => void };

export async function serveMadeFiles(out: string): Promise<Scene> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "made-files-"));
  const lane = createLaneRepo(root);
  const picture = {
    desktop: { en: await screenPicture(2880, 1800, true, "Search", ["Nothing matches “invoice exprot”", "Did you mean: invoice export", "Search everywhere", "Recent: switch an account", "Recent: weekly limits"]), uk: await screenPicture(2880, 1800, true, "Пошук", ["Нічого не знайдено за «експорт рахунуків»", "Можливо, ви шукали: експорт рахунків", "Шукати всюди", "Недавнє: перемикання акаунта", "Недавнє: тижневі ліміти"]) },
    phone: { en: await screenPicture(780, 1688, false, "Search", ["Nothing matches", "Did you mean: export", "Search everywhere", "Recent: accounts", "Recent: limits"]), uk: await screenPicture(780, 1688, false, "Пошук", ["Нічого не знайдено", "Може, експорт?", "Шукати всюди", "Недавнє: акаунти", "Недавнє: ліміти"]) },
    page: await screenPicture(1170, 9000, false, "Every recorded query", Array.from({ length: 38 }, (_, index) => `Query ${index + 1}: ${90 + index} ms`)),
    wide: await screenPicture(4800, 700, true, "Search", ["Nothing matches “invoice exprot”", "Did you mean: invoice export", "Search everywhere"]),
  };
  const pdf = plainPdf(Array.from({ length: 6 }, (_, page) => [`Search timings, part ${page + 1}`, ...Array.from({ length: 34 }, (_, row) => `Query ${page * 34 + row + 1}: 412 ms before, ${90 + row} ms after, measured on the same recorded board`)]));

  lane.git("checkout", "-q", "main");
  lane.write("src/search/results.ts", "export const pageSize = 20;\n\nexport function results(matches: string[]) {\n  return matches.slice(0, pageSize);\n}\n");
  const base = lane.commit("search results");
  lane.git("update-ref", "refs/remotes/origin/main", base);
  lane.write("src/search/results.ts", "export const pageSize = 40;\n\nexport function results(matches: string[]) {\n  return matches.slice(0, pageSize);\n}\n");
  lane.write("src/search/empty.ts", "export function empty(query: string) {\n  return `No results for ${query}`;\n}\n");
  const small = lane.commit("show more results");
  lane.write("src/search/empty.ts", "export function empty(query: string) {\n  return `No matches for ${query}`;\n}\n");
  const words = lane.commit("adjust empty results");
  lane.write("src/app.ts", lane.git("show", "main:src/app.ts").replace("line 15", "search()") + "\n");
  for (const name of ["filters", "sort", "ranking", "links", "query", "history", "matches"]) {
    const lines = Array.from({ length: name === "matches" ? 38 : 40 }, (_, i) =>
      `test("${name} case ${i + 1}", () => checkResults("${name}", ${i + 1}));`);
    lane.write(`src/search/${name}.test.ts`, lines.join("\n") + "\n");
  }
  const full = lane.commit("search tests");
  lane.write("src/components/search/navigation/SearchResultsWithKeyboardNavigation.tsx", "export const shortcuts = [];\n");
  lane.write("src/components/search/navigation/RecentQueries.tsx", "export const recent = [];\n");
  const large = lane.commit("keyboard navigation");
  lane.write("assets/search.bin", Buffer.from([0, 1, 2]));
  for (let i = 1; i <= 28; i++) lane.write(`src/components/search/cases/recordedQueryCase${i}.test.ts`, "test case\n".repeat(i));
  lane.write("src/components/search/deeply/nested/folder/for/the/results/SearchResultsWithKeyboardNavigationAndRecentQueries.browser.test.tsx", "test case\n".repeat(124));
  const binary = lane.commit("recorded searches");
  lane.git("checkout", "-q", "--detach");
  const tips = { small, mixed: small, pending: base, words, full, large, binary };
  const phase: Phase = { lang: "en", branch: "small", pr: false };
  const pipeline = () => lane.pipeline({
    baseRef: base, worktreeDir: lane.dir,
    id: MADE_LANE, taskIds: [MADE_TASK], project: "repo-fixture", state: "completed",
    runs: phase.branch === "words" ? [{
      stageId: "build", attempts: [{ n: 1, effectiveRole: { access: "read-write" }, report: {
        at: "2026-10-23T09:00:00.000Z", verdict: {}, taskSummary: {
          headline: "Search results", text: "The result list now shows forty matches per page. ".repeat(8), left: "Check keyboard navigation.",
        },
      } }],
    }] as unknown as Pipeline["runs"] : [],
    workLinks: phase.pr ? [{ repository: "example/project", number: 42, kind: "pr", addedAt: "2026-10-23T09:10:00.000Z", addedBy: "agent" }] : [],
  });
  let caches = createTaskFilesCaches();
  const reviewDeps = { pipeline: (id: string) => (id === MADE_LANE ? pipeline() : null), exec: realExec };
  const fileDeps = () => ({ task: (id: string) => (id === MADE_TASK ? { id } : null), pipeline: reviewDeps.pipeline, scope: () => null, exec: realExec, caches });

  /* Longer than a search reads by itself, with one word past that. */
  const log = () => Array.from({ length: 3 * 1024 }, (_, index) => `${String(index + 1).padStart(6, "0")} ${index === 2_600 ? "rebuilt-index" : "answered"} `.padEnd(1023, "invoice export ")).join("\n") + "\n";

  /* The files the feed message links to, as `/api/artifact` answers them. */
  const linked = (name: string): { kind: string; mime: string; body: Uint8Array | string; frame?: string } | null => {
    if (/^empty-search.*\.md$/.test(name)) return { kind: "text", mime: "text/markdown; charset=utf-8", body: guide(phase.lang) };
    if (name === "search-whole-page.png") return { kind: "image", mime: "image/png", body: picture.page };
    if (name === "search-side-by-side.png") return { kind: "image", mime: "image/png", body: picture.wide };
    if (/1440.*\.png$/.test(name)) return { kind: "image", mime: "image/png", body: picture.desktop[phase.lang] };
    if (/390.*\.png$/.test(name)) return { kind: "image", mime: "image/png", body: picture.phone[phase.lang] };
    if (name.endsWith(".pdf")) return { kind: "pdf", mime: "application/pdf", body: pdf };
    if (name.endsWith(".tsx")) return { kind: "text", mime: "text/plain; charset=utf-8", body: component(true) };
    if (name.endsWith(".log")) return { kind: "text", mime: "text/plain; charset=utf-8", body: log() };
    if (name.endsWith(".html")) return { kind: "text", mime: "text/html; charset=utf-8", body: REPORT_HTML, frame: "/api/artifact/frame/scope/timings.html" };
    return null;
  };
  const refusals: Record<string, [number, string, string]> = {
    "accounts.md": [403, "access-denied", "path is outside the allowed roots"],
    "recording.txt": [413, "too-large", "artifact exceeds the configured byte bound"],
    "bundle.zip": [415, "unsupported", "not a previewable artifact type"],
  };
  const artifact = (request: Request) => {
    const url = new URL(request.url);
    const name = path.basename(url.searchParams.get("path") ?? "");
    const refused = refusals[name];
    if (refused) return Response.json({ error: refused[2], code: refused[1] }, { status: refused[0] });
    const file = linked(name);
    if (!file) return Response.json({ error: "file not found", code: "not-found" }, { status: 404 });
    const bytes = typeof file.body === "string" ? new TextEncoder().encode(file.body) : file.body;
    if (url.searchParams.get("mode") === "meta") return Response.json({ name, kind: file.kind, mime: file.mime, size: bytes.length, mtimeMs: 1790000000000, etag: "\"made\"", ...(file.frame ? { frame: file.frame } : {}) });
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "");
    const headers: Record<string, string> = { "content-type": file.mime, etag: "\"made\"", "accept-ranges": "bytes" };
    if (!range) return new Response(bytes as BodyInit, { headers: { ...headers, "content-length": String(bytes.length) } });
    const from = Number(range[1]);
    const to = Math.min(Number(range[2]), bytes.length - 1);
    return new Response(bytes.slice(from, to + 1) as BodyInit, { status: 206, headers: { ...headers, "content-range": `bytes ${from}-${to}/${bytes.length}`, "content-length": String(to - from + 1) } });
  };
  const server = await serveEvidenceFixture(out, undefined, {
    "/api/artifact": artifact,
    "/api/artifact/frame/scope/timings.html": () => new Response(REPORT_HTML, { headers: { "content-type": "text/html; charset=utf-8" } }),
    [`/api/pipelines/${MADE_LANE}`]: () => Response.json({ ok: true, pipeline: pipeline(), revision: "r1", stageDigests: {}, graphDigest: "g" }),
    [`/api/pipelines/${MADE_LANE}/changes`]: async (request: Request) => {
      return laneChangesGET(new NextRequest(request), MADE_LANE, reviewDeps);
    },
    [`/api/tasks/${MADE_TASK}/files`]: (request: Request) => taskFilesGET(new NextRequest(request), MADE_TASK, fileDeps()),
    [`/api/tasks/${MADE_TASK}/files/content`]: (request: Request) => taskFileContentGET(new NextRequest(request), MADE_TASK, fileDeps()),
    [`/api/tasks/${MADE_TASK}/album`]: () => Response.json({ items: [] }),
    "/pdfjs-dist/build/pdf.worker.min.mjs": () => new Response(Bun.file(path.resolve("node_modules/pdfjs-dist/build/pdf.worker.min.mjs")), { headers: { "content-type": "text/javascript" } }),
  });
  return {
    base: server.base,
    stop: () => {
      server.stop();
      lane.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    },
    set: (next) => {
      Object.assign(phase, next);
      caches = createTaskFilesCaches();
      const tip = tips[phase.branch];
      lane.git("update-ref", `refs/heads/${LANE_BRANCH}`, tip);
      lane.git("checkout", "-q", "--detach", tip);
      if (phase.branch === "mixed" || phase.branch === "pending") lane.write("draft.ts", "draft\n");
      else fs.rmSync(path.join(lane.dir, "draft.ts"), { force: true });
    },
  };
}

const VIEWS = ([[1440, 900], [1000, 700], [700, 900], [390, 844]] as const).flatMap(([width, height]) =>
  (["uk", "en"] as const).flatMap((lang) => (["light", "dark"] as const).map((theme) => ({ width, height, lang, theme }))));
const USUAL = "1440-uk-dark,1440-en-light,1000-en-dark,700-uk-light,390-uk-light,390-en-dark";

/** Each view has a lane and server of its own. */
export async function captureMadeFiles(browser: Browser, out: string, surface: "review" | "preview"): Promise<string[]> {
  const failures: string[] = [];
  const visits = VIEWS.flatMap(view => {
    const label = `${view.width}-${view.lang}-${view.theme}`;
    if (surface === "review" ? ![1440, 1000, 390].includes(view.width) : !USUAL.split(",").includes(label)) return [];
    return [{ ...view, label, surface, visit: surface === "review" ? review : preview }];
  });
  const run = async ({ width, height, lang, theme, label, surface, visit }: (typeof visits)[number]) => {
    const phone = width < 640;
    const scene = await serveMadeFiles(path.join(out, `.${surface}-${label}`));
    try {
      scene.set({ lang });
      const query = surface === "preview" ? "?runtime=structured&made-files=1#c=conversation_search-ver-2" : "?scenario=review-stops&made-files=1";
      const { context, page, pageErrors } = await openFixture(browser, `${scene.base}${query}`, { width, height }, theme, lang, "reduce", phone, phone ? 2 : 1);
      const shot = async (name: string) => {
        await page.evaluate(() => document.fonts.ready.then(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))));
        await page.screenshot({ path: path.join(out, `${surface}-${label}-${name}.png`) });
      };
      try {
        await visit(page, shot, scene, phone, lang);
      } catch (error) {
        failures.push(`${surface} ${label}: ${String(error).split("\n").slice(0, 6).join(" ")}`);
        await page.screenshot({ path: path.join(out, `${surface}-${label}-error.png`) }).catch(() => undefined);
      } finally {
        if (pageErrors.length) failures.push(`${surface} ${label}: page errors: ${pageErrors.join(" | ")}`);
        await context.close();
      }
    } finally {
      scene.stop();
      fs.rmSync(path.join(out, `.${surface}-${label}`), { recursive: true, force: true });
    }
  };
  const waiting = [...visits];
  await Promise.all(Array.from({ length: 4 }, async () => { for (let next = waiting.shift(); next; next = waiting.shift()) await run(next); }));
  return failures;
}

type Visit = (page: Page, shot: (name: string) => Promise<void>, scene: Scene, phone: boolean, lang: Lang) => Promise<void>;

const ready = async (page: Page) => {
  await page.locator('[data-artifact-state]:not([data-artifact-state="loading"])').waitFor({ timeout: 20_000 });
  await page.locator("[data-preview-body] :is([data-preview-failure], [data-preview-line], [data-md-document], [data-preview-picture] img, [data-pdf-page] canvas, [data-preview-frame])").first().waitFor();
};
/** One finger drawn from `from` to `to`, and two spread apart, as a phone reports them. */
const drawFinger = async (page: Page, from: { x: number; y: number }, to: { x: number; y: number }) => {
  const session = await page.context().newCDPSession(page);
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
  for (let at = 1; at <= 8; at++) await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x + ((to.x - from.x) * at) / 8, y: from.y + ((to.y - from.y) * at) / 8 }] });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await session.detach();
};
const spreadFingers = async (page: Page, centre: { x: number; y: number }, wide: number) => {
  const session = await page.context().newCDPSession(page);
  const points = (half: number) => [{ x: centre.x - half, y: centre.y, id: 0 }, { x: centre.x + half, y: centre.y, id: 1 }];
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(40) });
  for (let at = 1; at <= 8; at++) await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points(40 + ((wide - 40) * at) / 8) });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await session.detach();
};
const placeOf = (page: Page) => page.locator("[data-preview-place]").textContent();
const expectPlace = async (page: Page, place: string, how: string) => {
  await page.waitForFunction(expected => document.querySelector("[data-preview-place]")?.textContent === expected, place, { timeout: 5000 }).catch(async () => {
    throw new Error(`${how} left the preview at ${await placeOf(page)}, expected ${place}`);
  });
  await ready(page);
  const at = await placeOf(page);
  if (at !== place) throw new Error(`${how} left the preview at ${at}, expected ${place}`);
};

/** Nothing floats over a file its reader has stopped moving. */
const expectRest = async (page: Page, what: string) => {
  const covered = () => page.locator("[data-preview-pill]").evaluateAll((pills) => pills.filter((pill) => Number(getComputedStyle(pill).opacity) > 0.01).map((pill) => pill.textContent));
  /* A finger's throw goes on for a moment after the finger. */
  for (let waited = 0; waited < 6000 && (await covered()).length; waited += 200) await page.waitForTimeout(200);
  const over = await covered();
  if (over.length) throw new Error(`${what}: ${over.join(", ")} still covers the file at rest`);
};
const isWide = async (page: Page) => (await page.locator("[data-artifact-preview]").getAttribute("data-preview-wide")) === "true";

const preview: Visit = async (page, shot, _scene, phone) => {
  await page.waitForSelector("[data-file-link]", { timeout: 30_000 });
  await page.waitForTimeout(600);
  const links = page.locator("[data-file-link]");
  const names = ["markdown", "picture", "picture-phone", "picture-tall", "picture-wide", "pdf", "code", "html", "missing", "denied", "too-large", "log"];
  const place = (name: string) => `${names.indexOf(name) + 1} / ${names.length}`;
  /* The first link opens the message's files, and the rest are stepped to. */
  await links.first().scrollIntoViewIfNeeded();
  await links.first().click();
  const middle = { x: Math.round(page.viewportSize()!.width / 2), y: 420 };
  /* The control may already have gone to rest by the time a frame is taken. */
  const unzoom = () => page.locator("[data-preview-scale]").evaluate((button) => (button as HTMLElement).click());
  const pressInPage = async () => {
    const box = (await page.locator("[data-preview-frame]").boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + 200);
    await page.waitForTimeout(250);
  };
  for (const [index, name] of names.entries()) {
    if (index > 0) {
      if (phone) await drawFinger(page, { x: 330, y: 430 }, { x: 60, y: 440 });
      else await page.keyboard.press("ArrowRight");
    }
    await expectPlace(page, place(name), name);
    /* Without a choice of the person's, a picture has the window and a document stands beside the conversation. */
    if (!phone && (await isWide(page)) !== name.startsWith("picture")) throw new Error(`${name} opened ${(await isWide(page)) ? "over the window" : "in the panel"}`);
    if (name === "html") await page.frameLocator("[data-preview-frame]").locator("table").waitFor();
    if (phone && name === "missing") await page.locator('[data-preview-failure="missing"]').waitFor();
    await shot(name);
    if (name === "markdown") {
      await page.locator("[data-preview-about]").click();
      await shot("about");
      await page.keyboard.press("Escape");
      await page.locator("[data-preview-mode='source']").click();
      await shot("markdown-source");
      await page.locator("[data-preview-mode='rendered']").click();
      await page.waitForTimeout(300);
      if (phone) { await spreadFingers(page, middle, 90); await shot("markdown-zoomed"); await unzoom(); }
    }
    if (name === "picture") {
      if (phone) await spreadFingers(page, middle, 120);
      else { await page.mouse.move(middle.x, middle.y); await page.mouse.wheel(0, -600); }
      await shot("picture-zoomed");
      if (phone) await unzoom(); else await page.keyboard.press("0");
    }
    if (name === "picture-tall") {
      const scroller = page.locator('[data-preview-picture="page"] [data-preview-scroll]');
      const at = () => scroller.evaluate((element) => ({ top: element.scrollTop, width: element.querySelector("img")!.getBoundingClientRect().width, room: element.clientWidth, over: element.scrollWidth - element.clientWidth }));
      const opened = await at();
      if (opened.over > 0) throw new Error(`the whole page at rest is ${opened.over} px wider than its room`);
      if (opened.top !== 0 || opened.width < Math.min(1170, opened.room - 32)) throw new Error(`the whole page opened ${opened.width} px wide in ${opened.room} px, ${opened.top} px down`);
      if (phone) await drawFinger(page, { x: 195, y: 600 }, { x: 195, y: 420 });
      else { await page.mouse.move(middle.x, middle.y); await page.mouse.wheel(0, 600); }
      await page.waitForFunction(() => (document.querySelector('[data-preview-picture="page"] [data-preview-scroll]')?.scrollTop ?? 0) >= 100);
      await shot("picture-tall-further");
      if (phone) await spreadFingers(page, middle, 90); else await page.mouse.dblclick(middle.x, middle.y);
      await page.waitForTimeout(300);
      await shot("picture-tall-zoomed");
      if (phone) await unzoom(); else await page.keyboard.press("0");
      await expectRest(page, name);
    }
    if (name === "pdf") {
      if (phone) await drawFinger(page, { x: 195, y: 700 }, { x: 200, y: 160 });
      else { await page.keyboard.press("PageDown"); await page.mouse.move(1100 * (page.viewportSize()!.width / 1440), 430); }
      await shot("pdf-further");
      await page.mouse.move(2, 2);
      await expectRest(page, name);
      await shot("pdf-rest");
      await page.locator("[data-preview-about]").click();
      await shot("pdf-about");
      await page.keyboard.press("Escape");
    }
    if (name === "code") {
      await page.locator("[data-preview-find-open]").click();
      await page.locator("[data-preview-find] input").fill("query");
      await page.keyboard.press("Enter");
      await shot("code-find");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);
      if (await page.locator("[data-preview-find]").count()) throw new Error("Escape did not close the search");
      if (!(await page.locator("[data-artifact-preview]").count())) throw new Error("Escape closed the file with the search");
    }
    if (name === "log") {
      await page.locator("[data-preview-find-open]").click();
      await page.locator("[data-preview-find] input").fill("rebuilt-index");
      const says = page.locator("[data-preview-matches]", { hasText: "2.0 MiB" });
      await says.waitFor({ timeout: 40_000 });
      const field = (await page.locator("[data-preview-find] input").boundingBox())!;
      const last = (await page.locator("[data-preview-find] button").last().boundingBox())!;
      if (field.width < 100 || last.x + last.width > page.viewportSize()!.width) throw new Error(`the search has a field of ${field.width} px and ends at ${last.x + last.width}`);
      await shot("log-find-partial");
      await page.keyboard.press("Escape");
    }
    if (name === "html") {
      if (phone) {
        const report = page.frameLocator("[data-preview-frame]").locator("table");
        await report.evaluate(() => {
          document.addEventListener("scrollend", () => { document.body.dataset.scrolled = "yes"; }, { once: true });
        });
        await drawFinger(page, { x: 195, y: 600 }, { x: 195, y: 300 });
        await page.frameLocator("[data-preview-frame]").locator("body[data-scrolled]").waitFor({ timeout: 5000 });
        const down = await report.evaluate(() => document.scrollingElement!.scrollTop);
        if (down < 100) throw new Error(`the page scrolled ${down} px under the finger`);
        await expectPlace(page, place("html"), "a finger up the page");
        await shot("html-scrolled");
      } else {
        await pressInPage();
        await page.keyboard.press("ArrowRight");
        await expectPlace(page, place("missing"), "the arrow after a press in the page");
        await page.keyboard.press("ArrowLeft");
        await expectPlace(page, place("html"), "the arrow back");
      }
    }
  }
  if (!phone) {
    /* The same documents over the whole window, once the person asks for it; the choice stays for every file. */
    await page.keyboard.press("f");
    for (const name of ["html", "code", "pdf", "picture-wide", "markdown"]) {
      while ((await placeOf(page)) !== place(name)) { await page.keyboard.press("ArrowLeft"); await page.waitForTimeout(60); }
      await ready(page);
      if (!(await isWide(page))) throw new Error(`${name} gave up the window the person asked for`);
      await shot(`${name}-whole`);
    }
    for (let at = 1; at < names.indexOf("html") + 1; at += 1) await page.keyboard.press("ArrowRight");
    await expectPlace(page, place("html"), "the way back to the page");
    await pressInPage();
  }
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-artifact-preview]", { state: "detached" });
};

const openChanges = async (page: Page) => {
  await page.locator('[data-mobile2-bar] [data-mobile2-open="menu"]').click();
  await page.locator('[data-mobile2-menu-row="changes"]').click();
};
const openReview = async (page: Page, phone: boolean) => {
  if (phone) {
    await page.locator(`[data-phone-card="task:${MADE_TASK}"]`).click();
    await page.locator(`[data-phone-task-lane="${MADE_LANE}"] [data-open-stages="${MADE_LANE}"]`).first().click();
    return openChanges(page);
  }
  const card = page.locator(`[data-kanban-board] .card[data-id="task:${MADE_TASK}"]`);
  await card.waitFor({ state: "attached", timeout: 30_000 });
  if (!(await card.isVisible())) {
    const status = await card.evaluate((element) => element.closest("[data-status]")?.getAttribute("data-status") ?? null);
    if (status) await page.locator(`.tabs-nav [data-tab="${status}"]`).click();
  }
  await card.scrollIntoViewIfNeeded();
  await page.locator(`[data-menu="task:${MADE_TASK}"]`).click();
  await page.locator(`.menu [data-cm-shown] [data-cm-section="lane:${MADE_LANE}"]`).click();
  await page.locator('.menu [data-cm-shown] [data-cm-item="review-changes"]').click();
};

const review: Visit = async (page, shot, scene, phone, lang) => {
  await openReview(page, phone);
  const inline = page.locator("[data-lane-review-overview]");
  const large = page.locator("[data-lane-review-large]");
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const frame = async (state: string) => {
    await page.evaluate(() => {
      const area = document.querySelector<HTMLElement>("[data-lane-review-overview], [data-lane-review-large]")!;
      const range = document.createRange();
      const left = (el: Element) => {
        range.selectNodeContents(el);
        return range.getBoundingClientRect().left;
      };
      const title = document.querySelector("[data-lane-review-bar] h2, [data-mobile2-sheet-header] h2")!;
      const x = left(title);
      for (const el of area.querySelectorAll("[data-lane-review-count], [data-lane-review-break] span:first-child, li:first-child bdi:first-child")) {
        if (Math.abs(left(el) - x) > 1) throw new Error(`misaligned ${el.textContent}: ${left(el)} vs ${x}`);
      }
      if (area.scrollWidth > area.clientWidth) throw new Error("review overflows");
      if (/\b[0-9a-f]{10}\b|Search results|forty matches|Check keyboard navigation/.test(area.innerText)) throw new Error("commit or report above files");
    });
    await shot(state);
  };

  await inline.locator("[data-lane-review-row='+']", { hasText: "pageSize = 40" }).waitFor();
  if (await inline.locator("[data-lane-review-rows]").count() !== 2) throw new Error("missing inline diff");
  if (!phone) await inline.evaluate(area => {
    const box = area.closest("[role=dialog]")!.getBoundingClientRect();
    const end = [...area.querySelectorAll("[data-lane-review-rows]")].at(-1);
    if (box.width > 1000 || box.bottom - end!.getBoundingClientRect().bottom > 40 ||
        Math.abs(box.top + box.bottom - innerHeight) > 1) throw new Error("short review does not fit its content");
  });
  await frame("small");

  for (const branch of ["mixed", "pending"] as const) {
    scene.set({ branch });
    await refresh();
    const status = inline.locator(branch === "mixed" ? "[data-lane-review-uncommitted]" : "[data-lane-review-empty]");
    await status.waitFor();
    const expected = lang === "uk" ? "1 файл без коміту" : "1 uncommitted file";
    if (await status.innerText() !== expected || await inline.locator("[data-lane-review-rows]").count() !== (branch === "mixed" ? 2 : 0)) {
      throw new Error(`incorrect uncommitted status: ${await inline.innerText()}`);
    }
    await status.evaluate(el => {
      const area = el.closest("[data-lane-review-overview]")!.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el.querySelector("p") ?? el);
      const rect = range.getBoundingClientRect();
      if (rect.top < area.top || rect.bottom > area.bottom || rect.right > area.right) throw new Error("clipped uncommitted status");
    });
    await frame(branch);
  }

  scene.set({ branch: "words" });
  const report = page.waitForResponse(response => response.url().endsWith(`/api/pipelines/${MADE_LANE}`));
  await refresh();
  await inline.getByText("No matches for", { exact: false }).first().waitFor();
  if (!(await (await report).json()).pipeline.runs.length) throw new Error("missing report fixture");
  await frame("words");
  if (await inline.locator("[data-lane-review-row]").first().evaluate(row => row.getBoundingClientRect().top > innerHeight / 2)) throw new Error("diff starts too low");

  scene.set({ branch: "full" });
  await refresh();
  await inline.locator("[data-lane-review-break]").first().waitFor();
  if (await inline.locator("[data-lane-review-rows]").count() !== 10 ||
      await inline.locator("[data-lane-review-row='+'], [data-lane-review-row='-']").count() !== 285) throw new Error("incomplete ten-file review");
  const checkEdges = async (end: boolean) => {
    await page.evaluate(() => document.fonts.ready);
    await inline.evaluate((area, end) => {
      if (end) area.scrollTop = area.scrollHeight;
      if (Math.abs(area.scrollTop - (end ? area.scrollHeight - area.clientHeight : 0)) > 1) throw new Error("wrong scroll position");
      const { top, bottom } = area.getBoundingClientRect();
      const range = document.createRange();
      const blocks = [...area.querySelectorAll("[data-lane-review-rows]")];
      let visible = 0;
      for (const block of blocks) {
        const edge = Math.max(top, block.previousElementSibling!.getBoundingClientRect().bottom);
        for (const row of block.children) {
          const box = row.getBoundingClientRect();
          if (box.bottom <= edge || box.top >= bottom) continue;
          for (const cell of row.children) {
            range.selectNodeContents(cell);
            for (const line of range.getClientRects()) {
              if (line.bottom <= edge || line.top >= bottom) continue;
              if (line.top < edge || line.bottom > bottom) throw new Error(`diff text ${line.top}–${line.bottom} outside ${edge}–${bottom}`);
              visible++;
            }
          }
        }
      }
      if (!visible) throw new Error("no visible diff text");
      if (end) {
        const last = blocks.at(-1)!;
        const edge = last.previousElementSibling!.getBoundingClientRect().bottom;
        const first = [...last.children].find(row => row.getBoundingClientRect().bottom > edge);
        if (!first || first.getBoundingClientRect().top < edge - 1) throw new Error("partial first row under the filename");
        if (last.lastElementChild!.getBoundingClientRect().bottom > bottom) throw new Error("last line clipped");
      }
    }, end);
  };
  await checkEdges(false);
  await frame("full-top");
  await inline.evaluate(area => {
    const top = area.getBoundingClientRect().top;
    const blocks = [...area.querySelectorAll("[data-lane-review-rows]")];
    for (const block of blocks) {
      if (block.clientHeight < 500) continue;
      const button = block.previousElementSibling!;
      area.scrollTop += block.getBoundingClientRect().top - top + 48;
      const rect = button.getBoundingClientRect();
      if (Math.abs(rect.top - top) > 1 || !button.contains(document.elementFromPoint(rect.left + 20, top + 10)) ||
          !getComputedStyle(button).backgroundColor.startsWith("rgb(")) throw new Error(`lost file heading: ${button.textContent}`);
    }
    const middle = blocks[4]!;
    area.scrollTop += middle.querySelectorAll("[data-lane-review-row]")[6]!.getBoundingClientRect().top - top - middle.previousElementSibling!.clientHeight;
  });
  await frame("full-mid");
  await checkEdges(true);
  await frame("full-end");

  scene.set({ branch: "large", pr: true });
  await refresh();
  const pr = large.locator("a");
  await pr.waitFor();
  if (await pr.getAttribute("href") !== "https://github.com/example/project/pull/42" || await large.locator("li").count()) throw new Error("incorrect PR summary");
  if (await pr.evaluate(el => el.scrollWidth > el.clientWidth || el.getBoundingClientRect().right > innerWidth)) throw new Error("PR button clipped");
  await frame("github");

  scene.set({ pr: false });
  await refresh();
  const rows = large.locator("li");
  await rows.first().waitFor();
  if (await rows.count() !== 12 || await large.locator("a, button").count()) throw new Error("incorrect filename list");
  await frame("files");

  scene.set({ branch: "binary" });
  await refresh();
  await large.getByText("search.bin").waitFor();
  if (await rows.count() !== 42) throw new Error("missing binary or long paths");
  await frame("bin-top");
  await rows.last().scrollIntoViewIfNeeded();
  await frame("bin-end");
  await rows.evaluateAll(items => {
    for (const row of items) {
      const name = row.querySelector("bdi")!;
      const range = document.createRange();
      range.selectNodeContents(name);
      const lines = [...range.getClientRects()];
      const wrapped = lines.some(line => line.top !== lines[0].top);
      if (wrapped && lines.reduce((sum, line) => sum + line.width, 0) <= row.clientWidth) throw new Error(`split filename: ${name.textContent}`);
      if (wrapped) {
        const words = document.createTreeWalker(name, NodeFilter.SHOW_TEXT);
        while (words.nextNode()) {
          range.selectNodeContents(words.currentNode);
          if (range.getClientRects().length > 1) throw new Error(`split word: ${words.currentNode.textContent}`);
        }
      }
      if (row.scrollWidth > row.clientWidth) throw new Error(`clipped filename: ${name.textContent}`);
    }
  });
  if (await rows.last().evaluate(el => el.getBoundingClientRect().bottom > innerHeight)) throw new Error("last file clipped");
  if (await page.locator("[data-lane-review-rows]").count()) throw new Error("large change left a diff open");
};
