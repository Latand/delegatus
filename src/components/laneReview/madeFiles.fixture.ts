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

const LONG_NAME = "src/lib/search/a-really-long-file-name-that-somebody-gave-to-a-helper-of-the-search-ranking-tests.test.ts";

type Scene = {
  base: string;
  stop: () => void;
  /** Holds the review's first read until released. */
  hold: () => () => void;
  /** What the lane's branch, reports and refusals are for the next reads. */
  set: (next: Partial<Phase>) => void;
  moveBranch: () => void;
};
type Phase = { lang: Lang; branch: "work" | "empty" | "many" | "moved" | "pair" | "one" | "phones" | "gone" | "shown"; words: "summary" | "result" | "none" | "long"; refuse: null | "git" | "agent" };

export async function serveMadeFiles(out: string): Promise<Scene> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "made-files-"));
  const lane = createLaneRepo(root);
  const picture = {
    desktop: { en: await screenPicture(2880, 1800, true, "Search", ["Nothing matches “invoice exprot”", "Did you mean: invoice export", "Search everywhere", "Recent: switch an account", "Recent: weekly limits"]), uk: await screenPicture(2880, 1800, true, "Пошук", ["Нічого не знайдено за «експорт рахунуків»", "Можливо, ви шукали: експорт рахунків", "Шукати всюди", "Недавнє: перемикання акаунта", "Недавнє: тижневі ліміти"]) },
    phone: { en: await screenPicture(780, 1688, false, "Search", ["Nothing matches", "Did you mean: export", "Search everywhere", "Recent: accounts", "Recent: limits"]), uk: await screenPicture(780, 1688, false, "Пошук", ["Нічого не знайдено", "Може, експорт?", "Шукати всюди", "Недавнє: акаунти", "Недавнє: ліміти"]) },
    before: await screenPicture(2880, 1800, true, "Search", []),
    page: await screenPicture(1170, 9000, false, "Every recorded query", Array.from({ length: 38 }, (_, index) => `Query ${index + 1}: ${90 + index} ms`)),
    wide: await screenPicture(4800, 700, true, "Search", ["Nothing matches “invoice exprot”", "Did you mean: invoice export", "Search everywhere"]),
  };
  const pdf = plainPdf(Array.from({ length: 6 }, (_, page) => [`Search timings, part ${page + 1}`, ...Array.from({ length: 34 }, (_, row) => `Query ${page * 34 + row + 1}: 412 ms before, ${90 + row} ms after, measured on the same recorded board`)]));

  lane.git("checkout", "-q", "main");
  lane.write("src/components/search/SearchResults.tsx", component(false));
  lane.write("src/lib/search/rank.ts", Array.from({ length: 60 }, (_, index) => `export const rank${index + 1} = ${index + 1};`).join("\n") + "\n");
  lane.write("public/empty-search.png", picture.before);
  const mainTip = lane.commit("search as it was");
  lane.git("update-ref", "refs/remotes/origin/main", mainTip);
  lane.git("checkout", "-q", LANE_BRANCH);
  lane.git("merge", "-q", "--no-edit", "main");
  for (const lang of ["en", "uk"] as const) {
    lane.write(`docs/search/empty-search-${lang}.md`, guide(lang));
    lane.write(`evidence/search-empty-1440-${lang}-dark.png`, picture.desktop[lang]);
    lane.write(`evidence/search-empty-390-${lang}-light.png`, picture.phone[lang]);
  }
  lane.write("docs/search/timings-of-every-recorded-query-before-and-after-the-change.pdf", pdf);
  lane.write("docs/search/timings.html", REPORT_HTML);
  lane.write("public/empty-search.png", picture.desktop.en);
  lane.write("src/components/search/SearchResults.tsx", component(true));
  lane.write("src/components/search/EmptyResults.tsx", "export function EmptyResults({ query }: { query: { text: string } }) {\n  return <p>Nothing matches “{query.text}”.</p>;\n}\n");
  lane.write("src/lib/search/rank.ts", Array.from({ length: 60 }, (_, index) => `export const rank${index + 1} = ${index === 30 ? 310 : index + 1};`).join("\n") + "\n");
  const work = lane.commit("empty search says what to do");
  for (const area of ["accounts", "agents", "alerts", "billing", "board", "history", "inbox", "limits", "members", "projects", "settings", "voice"]) {
    lane.write(`src/features/${area}/index.ts`, `export { ${area}Search } from "./${area}Search";\n`);
  }
  lane.write("src/lib/search/export.min.json", `{"queries":[${Array.from({ length: 900 }, (_, index) => `{"id":${index + 1},"before":412,"after":${90 + (index % 40)}}`).join(",")}]}\n`);
  for (let index = 0; index < 31; index += 1) lane.write(`src/lib/search/recorded/queries-of-the-week-${String(index + 1).padStart(2, "0")}.json`, `{ "week": ${index + 1} }\n`);
  const many = lane.commit("recorded queries");
  lane.git("checkout", "-q", "--detach");
  /* Small lanes: one picture of a computer, one of a phone, two of a phone, one
     that deletes, with a strip, a page taken whole and a file nobody can read, and
     one whose pictures are the task's and not the branch's. */
  const from = (message: string, change: () => void) => { lane.git("checkout", "-q", mainTip); change(); return lane.commit(message); };
  const pair = from("a picture and a guide", () => {
    lane.write("public/empty-search.png", picture.desktop.uk);
    lane.write("docs/search/empty-search-uk.md", guide("uk"));
  });
  const one = from("a phone's picture", () => {
    lane.write("evidence/search-empty-390-uk-light.png", picture.phone.uk);
    lane.write("src/components/search/SearchResults.tsx", component(true));
  });
  const phones = from("two pictures of a phone", () => {
    for (const lang of ["uk", "en"] as const) lane.write(`evidence/search-empty-390-${lang}-light.png`, picture.phone[lang]);
    lane.write("src/components/search/SearchResults.tsx", component(true));
  });
  const gone = from("takes the old search away", () => {
    for (const name of ["src/components/search/SearchResults.tsx", "public/empty-search.png"]) fs.rmSync(path.join(lane.dir, name));
    lane.write("assets/logo.bin", Buffer.from([0, 7, 7, 7, 0, 255]));
    lane.write("evidence/whole-page-of-every-recorded-query-on-a-phone-1170.png", picture.page);
    lane.write("evidence/side-by-side-of-all-widths.png", picture.wide);
    lane.write("docs/search/timings.html", REPORT_HTML);
    lane.write(LONG_NAME, Array.from({ length: 30 }, (_, index) => `test("query ${index + 1} is ranked above the older one even when the words come in another order and the reader has already opened it twice today", () => { expect(rankResults(recorded[${index}], { text: "invoice export", scope: "everywhere" })[0]?.id).toBe("hit-${index + 1}"); });`).join("\n") + "\n");
  });
  const shown = from("code alone", () => lane.write("src/components/search/SearchResults.tsx", component(true)));
  const tips = { work, many, empty: mainTip, moved: work, pair, one, phones, gone, shown };

  const phase: Phase = { lang: "en", branch: "work", words: "summary", refuse: null };
  const words = () => {
    const uk = phase.lang === "uk";
    if (phase.words === "none") return {};
    if (phase.words === "long") return { taskSummary: uk
      ? { headline: "Порожній пошук у SearchResults більше не показує білу сторінку, а на телефоні підказка не ховається за клавіатурою", text: "Коли нічого не знайдено, пошук називає слова запиту й пропонує одну кнопку «Шукати всюди». Перша сторінка показує 40 результатів замість 20.\n\nПомилка сервера тепер не схожа на порожній результат: src/components/search/SearchResults.tsx розрізняє ці два стани. На телефоні підказка стоїть над клавіатурою, а поле не втрачає фокус після очищення. Відповідь приходить учетверо швидше, бо список упорядковується один раз на запит, а не під час кожного малювання. Старі посилання на пошук працюють, як і раніше, і відкриваються на тому самому місці списку.", left: "Перевірити на справжній дошці після оновлення і вирішити, чи лишати підказку схожого написання для запитів коротших за три літери." }
      : { headline: "An empty search in SearchResults no longer shows a blank page, and on a phone the hint is not hidden by the keyboard", text: "When nothing matches, the search names the words it looked for and offers one button, “Search everywhere”. The first page shows 40 results instead of 20.\n\nA server error no longer looks like an empty result: src/components/search/SearchResults.tsx tells the two apart. On a phone the hint stands above the keyboard and the field keeps its focus after it is cleared. Answers come four times faster because the list is ordered once per query and not on every paint. Old links to the search work as before.", left: "Check it on a real board after the update and decide whether to keep the close spelling for queries shorter than three letters." } };
    const result = uk ? "Порожній пошук тепер каже, чого не знайдено, і пропонує шукати всюди." : "An empty search now says what was not found and offers to search everywhere.";
    return {
      result,
      ...(phase.words === "summary" ? { taskSummary: uk
        ? { headline: "Порожній пошук більше не біла сторінка", text: "Коли нічого не знайдено, пошук називає слова запиту, пропонує схоже написання і одну кнопку «Шукати всюди». Перша сторінка показує 40 результатів замість 20, а відповідь приходить учетверо швидше. Помилка сервера тепер не схожа на порожній результат.", left: "Перевірити на справжній дошці після оновлення." }
        : { headline: "An empty search is no longer a blank page", text: "When nothing matches, the search names the words it looked for, offers a close spelling and one button, “Search everywhere”. The first page shows 40 results instead of 20 and answers four times faster. A server error no longer looks like an empty result.", left: "Check it on a real board after the update." } } : {}),
    };
  };
  const frames = () => (["pair", "one", "phones", "gone"].includes(phase.branch) ? [] : [["1440", "dark"], ["390", "light"]]).map(([width, theme]) => ({ path: `search/search-empty-${width}-${phase.lang}-${theme}.png`, sha256: "0".repeat(64), width: Number(width), lang: phase.lang, theme }));
  const pipeline = () => lane.pipeline({
    id: MADE_LANE, taskIds: [MADE_TASK], project: "repo-fixture", state: "completed",
    task: phase.lang === "uk" ? "Порожній пошук має пояснювати, що робити далі" : "An empty search should say what to do next",
    stages: [{ id: "build", name: "build", outputs: ["docs/search"] }, { id: "critic", name: "critic" }],
    runs: [
      { stageId: "build", attempts: [{ n: 1, state: "passed", startedAt: "2026-10-23T08:00:00.000Z", completedAt: "2026-10-23T09:10:00.000Z", conversationId: "conversation-build", effectiveRole: { access: "read-write", engine: "claude" }, report: { seq: 1, at: "2026-10-23T09:10:00.000Z", verdict: { status: "pass", frames: frames() }, summary: phase.words === "none" ? null : "Show what an empty search looked for and one next step.", ...words() } }] },
      { stageId: "critic", attempts: [{ n: 1, state: "passed", startedAt: "2026-10-23T09:11:00.000Z", completedAt: "2026-10-23T09:20:00.000Z", conversationId: "conversation-critic", effectiveRole: { access: "read-only", engine: "claude" }, report: { seq: 2, at: "2026-10-23T09:20:00.000Z", verdict: { status: "pass" }, summary: "Reads well.", result: phase.lang === "uk" ? "Екрани читаються на всіх розмірах." : "The screens read well at every size." } }] },
    ],
  } as unknown as Partial<Pipeline>);

  let caches = createTaskFilesCaches();
  let held: Promise<void> | null = null;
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
  const album = () => {
    const source = { key: "conversation-build", conversationId: "conversation-build", path: "/t/build.jsonl", stage: { pipelineId: MADE_LANE, stageId: "build", attempt: 1 } };
    const items = frames().map((frame, index) => ({ id: `made-${index}`, src: `/api/artifact?path=${encodeURIComponent(`/e/${frame.path}`)}`, name: path.basename(frame.path), ts: 1790000000000 - index, via: "named", source, isNew: false }));
    return Response.json({ items, total: items.length, nextCursor: null, indexing: false, lastOpenedAt: null, newCount: 0 });
  };

  const server = await serveEvidenceFixture(out, undefined, {
    "/api/artifact": artifact,
    "/api/artifact/frame/scope/timings.html": () => new Response(REPORT_HTML, { headers: { "content-type": "text/html; charset=utf-8" } }),
    [`/api/pipelines/${MADE_LANE}`]: () => Response.json({ ok: true, pipeline: pipeline(), revision: "r1", stageDigests: {}, graphDigest: "g" }),
    [`/api/pipelines/${MADE_LANE}/changes`]: async (request: Request) => {
      if (held) await held;
      if (phase.refuse === "agent") return Response.json({ error: "only the operator reviews a lane's changes", code: "operator_only" }, { status: 403 });
      if (phase.refuse === "git") return Response.json({ error: "the lane's base commit cannot be resolved", code: "base_unavailable" }, { status: 409 });
      return laneChangesGET(new NextRequest(request), MADE_LANE, reviewDeps);
    },
    [`/api/tasks/${MADE_TASK}/files`]: (request: Request) => taskFilesGET(new NextRequest(request), MADE_TASK, fileDeps()),
    [`/api/tasks/${MADE_TASK}/files/content`]: (request: Request) => taskFileContentGET(new NextRequest(request), MADE_TASK, fileDeps()),
    [`/api/tasks/${MADE_TASK}/album`]: album,
    "/pdfjs-dist/build/pdf.worker.min.mjs": () => new Response(Bun.file(path.resolve("node_modules/pdfjs-dist/build/pdf.worker.min.mjs")), { headers: { "content-type": "text/javascript" } }),
  });
  return {
    base: server.base,
    stop: () => {
      server.stop();
      lane.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    },
    hold: () => {
      let release = () => {};
      held = new Promise<void>((resolve) => { release = () => { held = null; resolve(); }; });
      return release;
    },
    set: (next) => {
      Object.assign(phase, next);
      caches = createTaskFilesCaches();
      lane.git("update-ref", `refs/heads/${LANE_BRANCH}`, tips[phase.branch]);
    },
    moveBranch: () => {
      lane.git("checkout", "-q", LANE_BRANCH);
      lane.write("src/components/search/SearchResults.tsx", `// kept first\n${component(true).replace("const PAGE = 40;", "const PAGE = 60;")}`);
      tips.moved = lane.commit("moves after the review began");
      lane.git("checkout", "-q", "--detach");
    },
  };
}

const VIEWS = ([[1440, 900], [1000, 700], [700, 900], [390, 844]] as const).flatMap(([width, height]) =>
  (["uk", "en"] as const).flatMap((lang) => (["light", "dark"] as const).map((theme) => ({ width, height, lang, theme }))));
const USUAL = "1440-uk-dark,1440-en-light,1000-en-dark,700-uk-light,390-uk-light,390-en-dark";

/** Frames of both surfaces. `LLV_MADE_FILES` names the views (`1440-uk-dark,390-en-dark`),
    `LLV_MADE_FILES_SURFACE` the visits (`preview`, `review` or `lanes`). Each has a
    lane and a server of its own, so four of them run side by side. */
export async function captureMadeFiles(browser: Browser, out: string): Promise<string[]> {
  const failures: string[] = [];
  const only = (process.env.LLV_MADE_FILES || USUAL).split(",");
  const surfaces = process.env.LLV_MADE_FILES_SURFACE;
  const visits = VIEWS.flatMap((view) => {
    const label = `${view.width}-${view.lang}-${view.theme}`;
    if (!only.includes(label)) return [];
    return ([["preview", preview], ["review", review], ["lanes", lanes]] as const).flatMap(([surface, visit]) => (surfaces && !surfaces.split(",").includes(surface) ? [] : [{ ...view, label, surface, visit }]));
  });
  const run = async ({ width, height, lang, theme, label, surface, visit }: (typeof visits)[number]) => {
    const phone = width < 640;
    const scene = await serveMadeFiles(path.join(out, `.${surface}-${label}`));
    try {
      scene.set({ lang });
      const query = surface === "preview" ? "?runtime=structured&made-files=1#c=conversation_search-ver-2" : "?scenario=review-stops&made-files=1";
      const { context, page, pageErrors } = await openFixture(browser, `${scene.base}${query}`, { width, height }, theme, lang, "reduce", phone, phone ? 2 : 1);
      const shot = async (name: string) => { await page.waitForTimeout(250); await page.screenshot({ path: path.join(out, `${surface === "lanes" ? "review" : surface}-${label}-${name}.png`) }); };
      try {
        await visit(page, shot, scene, phone);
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

type Visit = (page: Page, shot: (name: string) => Promise<void>, scene: Scene, phone: boolean) => Promise<void>;

const ready = async (page: Page) => {
  await page.waitForFunction(() => document.querySelector("[data-artifact-preview]")?.getAttribute("data-artifact-state") !== "loading", undefined, { timeout: 20_000 });
  await page.waitForTimeout(700);
};
/** One finger drawn from `from` to `to`, and two spread apart, as a phone reports them. */
const drawFinger = async (page: Page, from: { x: number; y: number }, to: { x: number; y: number }) => {
  const session = await page.context().newCDPSession(page);
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
  for (let at = 1; at <= 8; at++) await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x + ((to.x - from.x) * at) / 8, y: from.y + ((to.y - from.y) * at) / 8 }] });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};
const spreadFingers = async (page: Page, centre: { x: number; y: number }, wide: number) => {
  const session = await page.context().newCDPSession(page);
  const points = (half: number) => [{ x: centre.x - half, y: centre.y, id: 0 }, { x: centre.x + half, y: centre.y, id: 1 }];
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(40) });
  for (let at = 1; at <= 8; at++) await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points(40 + ((wide - 40) * at) / 8) });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};
const placeOf = (page: Page) => page.locator("[data-preview-place]").textContent();
const expectPlace = async (page: Page, place: string, how: string) => {
  await ready(page);
  const at = await placeOf(page);
  if (at !== place) throw new Error(`${how} left the preview at ${at}, not ${place}`);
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
      await page.waitForTimeout(500);
      if ((await at()).top < 100) throw new Error("the whole page did not scroll");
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
        /* The page's own scroll stays its own. */
        await drawFinger(page, { x: 195, y: 600 }, { x: 195, y: 300 });
        await page.waitForTimeout(400);
        const down = await page.frames().find((frame) => frame.url().includes("/api/artifact/frame/"))!.evaluate(() => document.scrollingElement!.scrollTop);
        if (down < 100) throw new Error(`the page scrolled ${down} px under the finger`);
        await expectPlace(page, place("html"), "a finger up the page");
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

/** What both visits to the review do with it and hold it to. */
const reviewHands = async (page: Page, shot: (name: string) => Promise<void>, scene: Scene, phone: boolean) => {
  const file = (name: string) => page.locator(`[data-lane-review-files="list"] [data-lane-review-file="${name}"]`);
  const height = page.viewportSize()!.height;
  const lang = (await page.evaluate(() => localStorage.getItem("llv_lang"))) === "uk" ? "uk" : "en";
  /* The width chosen beside a conversation says nothing about the review. */
  await page.evaluate(() => localStorage.setItem("llvPreviewWide", "0"));
  /* Every row of pictures starts at the column's left edge. It ends at the right
     one, or where its pictures, each in its own shape, end. None holds one of several. */
  const expectRows = async (name: string, onFirstScreen = height > 800) => {
    const seen = await page.locator("[data-lane-review-pictures]").evaluate((section) => {
      const own = section.getBoundingClientRect();
      return {
        kept: Number(section.getAttribute("data-lane-review-pictures")),
        rows: [...section.children].map((row) => ({
          left: Math.round(row.firstElementChild!.getBoundingClientRect().left - own.left),
          right: Math.round(own.right - row.lastElementChild!.getBoundingClientRect().right),
          tiles: [...row.children].map((tile) => {
            const { width, height } = tile.getBoundingClientRect();
            const { naturalWidth, naturalHeight } = tile.querySelector("img")!;
            return { width: Math.round(width), height: Math.round(height), whole: Math.abs(width - (height * naturalWidth) / naturalHeight) <= 3 };
          }),
        })),
        row: document.querySelector("[data-lane-review-file]")!.getBoundingClientRect().bottom,
        foot: section.closest("[data-preview-scroll]")!.getBoundingClientRect().bottom,
      };
    });
    if (seen.rows.some((row) => row.left !== 0 || (row.right > 1 && !row.tiles.every((tile) => tile.whole)) || row.right < 0 || (row.tiles.length < 2 && seen.kept > 1))) throw new Error(`${name}: ragged pictures ${JSON.stringify(seen)}`);
    if (onFirstScreen && seen.row > seen.foot) throw new Error(`${name}: the first file ends at ${seen.row}, past the first screen`);
  };
  /** The file over the whole window has the review's number, and no place beside a conversation. */
  /** A shortened name stays inside its line and is more than an ellipsis; with no room at all it is empty. */
  const expectNames = async (line: string) => {
    const wrong = await page.locator(`${line} [data-short-name]`).evaluateAll((names, line) => names.flatMap((name) => {
      const over = name.getBoundingClientRect().right - name.closest(line)!.getBoundingClientRect().right;
      return name.textContent && (name.textContent === "…" || over > 1) ? [`"${name.textContent}" ends ${Math.round(over)} px past its line`] : [];
    }), line);
    if (wrong.length) throw new Error(wrong.join("; "));
  };
  /** The two compared commits are read without a pointer: whole, on one line, inside the page. */
  const expectPair = async (what: string) => {
    const seen = await page.locator("[data-lane-review-pair]").evaluate((element) => { const box = element.getBoundingClientRect(); return { text: element.textContent ?? "", left: box.left, right: box.right, height: box.height, room: innerWidth }; });
    if (!/^[0-9a-f]{10} → [0-9a-f]{10}$/.test(seen.text) || seen.left < 0 || seen.right > seen.room || seen.height > 24) throw new Error(`${what}: the compared commits read ${JSON.stringify(seen)}`);
  };
  const openWhole = async (selector = "[data-lane-review-whole]") => {
    const here = await page.locator("[data-lane-review-place]").textContent();
    await page.locator(selector).click();
    await ready(page);
    if ((await placeOf(page)) !== here) throw new Error(`the review says ${here} and the whole file ${await placeOf(page)}`);
    if (phone) return;
    await page.keyboard.press("f");
    if (!(await isWide(page)) || (await page.locator("[data-preview-wide-toggle]").count())) throw new Error("the whole file stands beside a conversation that is not there");
  };
  const closeWhole = async () => { await page.keyboard.press("Escape"); await page.locator("[data-artifact-preview]").waitFor({ state: "detached" }); };
  /** On a phone the last row of pixels is the file's. */
  const expectEdge = async (what: string) => {
    const foot = await page.locator("[data-mobile2-lane-review]").evaluate((element) => element.lastElementChild!.getBoundingClientRect().bottom);
    if (Math.abs(foot - height) > 0.5) throw new Error(`${what} ends at ${foot} of ${height}`);
  };
  /** The row of the open file is in the column's view. */
  const expectInColumn = async (name: string) => {
    const column = page.locator("nav:has([data-lane-review-files='column'])");
    if (!(await column.isVisible())) return;
    const inside = await column.evaluate((nav) => { const row = nav.querySelector('[aria-current="true"]')!.getBoundingClientRect(); const box = nav.getBoundingClientRect(); return row.top >= box.top && row.bottom <= box.bottom; });
    if (!inside) throw new Error(`${name} is open and its row is out of the column's view`);
  };
  const opened = async (name: string) => { await page.locator(`[data-lane-review-file-view="${name}"]`).waitFor(); await page.waitForTimeout(400); };
  const CODE = "src/components/search/SearchResults.tsx";
  /** Another lane, over the one that is open. */
  const reopen = async (name: string, phase: Partial<Phase>, wait: string) => {
    scene.set(phase);
    if (!(await page.locator("[data-lane-review-state]").count())) await openReview(page, phone);
    else if (phone) { await page.locator("[data-mobile2-close]").last().click(); await page.waitForTimeout(200); await openChanges(page); }
    else {
      /* Escape goes back to the first page, then out. */
      if (await page.locator("[data-lane-review-file-view]").count()) { await page.keyboard.press("Escape"); await page.locator("[data-lane-review-overview]").waitFor(); }
      await page.keyboard.press("Escape");
      await page.locator("[data-lane-review]").waitFor({ state: "detached" });
      await openReview(page, phone);
    }
    await page.locator(wait).first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(500);
    await shot(name);
  };
  return { file, opened, reopen, height, lang, CODE, expectRows, expectPair, expectInColumn, expectNames, openWhole, closeWhole, expectEdge };
};

const review: Visit = async (page, shot, scene, phone) => {
  const { file, opened, reopen, lang, CODE, expectRows, expectPair, expectInColumn, openWhole, closeWhole, expectEdge } = await reviewHands(page, shot, scene, phone);
  const release = scene.hold();
  await openReview(page, phone);
  await page.waitForTimeout(500);
  await shot("loading");
  release();
  await file(CODE).waitFor({ timeout: 20_000 });
  await page.waitForTimeout(500);
  await expectRows("overview");
  await shot("overview");
  await expectPair("overview");
  await page.locator("[data-lane-review-picture]").first().click();
  await page.locator("[data-lane-review-file-view] [data-preview-picture]").waitFor();
  await page.waitForTimeout(400);
  await shot("overview-picture");
  if (phone) await expectEdge("the picture");
  await openWhole();
  await shot("overview-picture-whole");
  await closeWhole();
  await page.locator("[data-lane-review-back]").click();
  await file(CODE).scrollIntoViewIfNeeded();
  await page.locator("[data-lane-review-overview]").evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await shot("overview-files");
  await file(`docs/search/empty-search-${lang}.md`).click();
  await opened(`docs/search/empty-search-${lang}.md`);
  await shot("document");
  /* From one file to the next as a person does it: a key, or a finger. */
  const before = await page.locator("[data-lane-review-file-view]").getAttribute("data-lane-review-file-view");
  if (phone) await drawFinger(page, { x: 330, y: 430 }, { x: 60, y: 440 }); else await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(700);
  const after = await page.locator("[data-lane-review-file-view]").getAttribute("data-lane-review-file-view");
  if (after === before) throw new Error(`the step stayed on ${before}`);
  await page.locator("[data-lane-review-back]").click();
  await file("docs/search/timings-of-every-recorded-query-before-and-after-the-change.pdf").click();
  await page.waitForSelector("canvas");
  await page.waitForTimeout(700);
  await shot("pdf");
  await page.locator("[data-lane-review-back]").click();
  await file("public/empty-search.png").click();
  await opened("public/empty-search.png");
  await shot("picture");
  await page.locator("[data-lane-review-back]").click();
  await file(CODE).click();
  await opened(CODE);
  await shot("code");
  if (phone) {
    await spreadFingers(page, { x: 195, y: 420 }, 70);
    await shot("code-zoomed");
  }
  /* The agent goes on working. A person who comes back to the window stays on their file and sees what it is now. */
  scene.moveBranch();
  scene.set({ branch: "moved" });
  await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
  await page.locator("[data-lane-review-rows]", { hasText: "// kept first" }).waitFor();
  await opened(CODE);
  await shot("code-moved");
  /* The other lanes a person can open: many files, said in one line, said nothing, none, refused. */
  await reopen("sixty", { branch: "many", words: "summary" }, "[data-lane-review-words]");
  await expectRows("sixty");
  await page.locator("[data-lane-review-overview]").evaluate((element) => { element.scrollTop = element.querySelector("[data-lane-review-count]")!.getBoundingClientRect().top - element.getBoundingClientRect().top - 12; });
  await shot("sixty-files");
  await page.locator("[data-lane-review-overview]").evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await shot("sixty-end");
  const header = () => page.locator(phone ? "[data-lane-review-named]" : "[data-lane-review-bar] h2").evaluate((element) => (element as HTMLElement).innerText);
  await file("src/features/members/index.ts").click();
  await opened("src/features/members/index.ts");
  const named = await header();
  await shot("sixty-same-name");
  if (phone) await drawFinger(page, { x: 330, y: 430 }, { x: 60, y: 440 }); else await page.keyboard.press("ArrowRight");
  await opened("src/features/projects/index.ts");
  if ((await header()) === named) throw new Error(`two files are both called ${named}`);
  await page.locator("[data-lane-review-back]").click();
  const LATE = "src/lib/search/recorded/queries-of-the-week-30.json";
  await file(LATE).click();
  await opened(LATE);
  await expectInColumn(LATE);
  await shot("sixty-late-file");
  await openWhole();
  await page.locator("[data-preview-about]").click();
  await page.waitForTimeout(300);
  const menu = await page.locator("[data-preview-facts]").evaluate((element) => {
    const box = element.getBoundingClientRect();
    const list = element.querySelector("[data-preview-files]")!.getBoundingClientRect();
    const inside = (selector: string, from: DOMRect) => { const at = element.querySelector(selector)!.getBoundingClientRect(); return at.top >= from.top - 1 && at.bottom <= from.bottom + 1; };
    return { download: inside("[data-preview-download]", box), copy: inside("[data-preview-copy-path]", box), current: inside('[aria-current="true"]', list) };
  });
  if (!menu.download || !menu.copy || !menu.current) throw new Error(`the file menu hides something: ${JSON.stringify(menu)}`);
  await shot("sixty-whole-about");
  await page.keyboard.press("Escape");
  await closeWhole();
  await page.locator("[data-lane-review-back]").click();
  await file("src/lib/search/export.min.json").click();
  await opened("src/lib/search/export.min.json");
  await page.locator("[data-lane-review-cut]").scrollIntoViewIfNeeded();
  await shot("sixty-cut-end");
  await openWhole("[data-lane-review-cut-whole]");
  if (!(await page.locator("[data-artifact-preview]").innerText()).includes('"id":900')) throw new Error("the end of the cut file cannot be reached");
  await shot("sixty-cut-whole");
  await closeWhole();
  await page.locator("[data-lane-review-back]").click();
  await reopen("result-only", { branch: "many", words: "result" }, "[data-lane-review-words]");
  await reopen("no-words", { branch: "work", words: "none" }, "[data-lane-review-no-words]");
  await reopen("empty", { branch: "empty", words: "none" }, "[data-lane-review-empty]");
  await expectPair("empty");
  await reopen("empty-words", { branch: "empty", words: "result" }, "[data-lane-review-empty]");
  await expectPair("empty-words");
  await reopen("error-git", { branch: "work", words: "summary", refuse: "git" }, "[data-lane-review-error]");
  await reopen("error-access", { refuse: "agent" }, "[data-lane-review-error]");
  scene.set({ refuse: null });
};

/** The small lanes, each with a shape of its own. */
const lanes: Visit = async (page, shot, scene, phone) => {
  const { file, opened, reopen, height, CODE, expectRows, expectNames, openWhole, closeWhole, expectEdge } = await reviewHands(page, shot, scene, phone);
  /* Long words leave the pictures less room, and the files keep theirs. */
  await reopen("pair", { branch: "pair", words: "long" }, "[data-lane-review-picture] img");
  await expectRows("pair", !phone && height > 800);
  const gaps = await page.locator("[data-lane-review-words]").evaluate((words) => [...words.children].map((part, at, all) => (at ? part.getBoundingClientRect().top - all[at - 1]!.getBoundingClientRect().bottom : 0)));
  if (gaps.at(-1)! < gaps.at(-2)! + 8) throw new Error(`what is left stands as near as a paragraph: ${gaps.join(", ")}`);
  await reopen("one", { branch: "one", words: "summary" }, "[data-lane-review-picture] img");
  await expectRows("one");
  await reopen("phones", { branch: "phones" }, "[data-lane-review-picture] img");
  await expectRows("phones");
  await reopen("shown", { branch: "shown" }, "[data-lane-review-picture] img");
  await expectRows("shown");
  await page.locator("[data-lane-review-picture]").last().click();
  await page.locator("[data-lane-review-file-view] [data-preview-picture]").waitFor();
  await openWhole();
  await shot("shown-picture-whole");
  await closeWhole();
  await page.locator("[data-lane-review-back]").click();
  await reopen("gone", { branch: "gone", words: "long" }, "[data-lane-review-picture] img");
  await expectRows("gone", !phone && height > 800);
  await page.locator("[data-lane-review-overview]").evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await shot("gone-end");
  await expectNames("[data-lane-review-file]");
  if (phone) await expectEdge("the list");
  await file("evidence/side-by-side-of-all-widths.png").click();
  await opened("evidence/side-by-side-of-all-widths.png");
  await shot("gone-wide");
  await page.locator("[data-lane-review-back]").click();
  await file(LONG_NAME).click();
  await opened(LONG_NAME);
  await shot("gone-long-lines");
  await expectNames(phone ? "[data-lane-review-named]" : "[data-lane-review-bar] h2");
  /* The whole file steps through the review's own pages, the deleted ones too, and leaves the review on the last. */
  await openWhole();
  await shot("gone-long-lines-whole");
  const pages = Number((await placeOf(page))!.split(" / ")[1]);
  for (let step = 0; step < pages && !(await page.locator('[data-preview-failure="removed"]').count()); step += 1) {
    if (phone) await drawFinger(page, { x: 330, y: 430 }, { x: 60, y: 440 }); else await page.keyboard.press("ArrowRight");
    await ready(page);
  }
  const there = await placeOf(page);
  await shot("gone-deleted-whole");
  await closeWhole();
  await opened(CODE);
  if ((await page.locator("[data-lane-review-place]").textContent()) !== there) throw new Error(`closed at ${there}, the review is somewhere else`);
  await shot("gone-deleted-code");
  if (phone) {
    /* A phone with a home indicator: the file runs under it, and its end clears it. */
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setSafeAreaInsetsOverride" as never, { insets: { top: 47, bottom: 34 } } as never);
    await page.waitForTimeout(300);
    const end = page.locator("[data-lane-review-diff]");
    await end.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await expectEdge("the file over the indicator");
    const last = await page.locator("[data-lane-review-row]").last().evaluate((row) => row.getBoundingClientRect().bottom);
    if (last > height - 34) throw new Error(`the last line ends at ${last}, under the home indicator`);
    await shot("indicator-code");
    await page.locator("[data-lane-review-back]").click();
    await page.locator("[data-lane-review-overview]").evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await shot("indicator-list");
  }
};
