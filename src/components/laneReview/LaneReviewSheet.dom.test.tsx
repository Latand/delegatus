import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

/* What a lane changed, rendered by React over the real route handler
   (docs/design/lane-diff-comments.md): the changes go through
   `laneChangesGET` against a real git repository, with only the lane's own
   record stubbed. State is sandboxed before anything that reads it loads. */

/* Each case drives real git several times; a loaded runner needs more than 5 s. */
setDefaultTimeout(30_000);

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-lane-review-sheet-"));
const OLD_STATE = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");

class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
  Node: dom.Node, Element: dom.Element, CSS: dom.CSS, HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event, KeyboardEvent: dom.KeyboardEvent, MouseEvent: dom.MouseEvent, PointerEvent: dom.PointerEvent ?? dom.MouseEvent,
  ResizeObserver: TestResizeObserver, IntersectionObserver: undefined,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });

const { NextRequest } = await import("next/server");
const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { laneChangesGET } = await import("@/lib/laneReview/http");
const { createLaneRepo, LANE_BRANCH } = await import("@/lib/laneReview/gitFixture");
const { realExec } = await import("@/lib/workflows/provision");
const { setLocale } = await import("@/lib/i18n");
const { LaneReviewSheet } = await import("./LaneReviewSheet");
const { LaneReviewPhoneSheet } = await import("./LaneReviewPhoneSheet");
const { onArtifactPreview } = await import("@/components/preview/previewBus");

import type { ArtifactPreviewRequest } from "@/components/preview/previewBus";
import type { PreviewFile } from "@/components/preview/previewQueue";
import type { LaneRepo } from "@/lib/laneReview/gitFixture";
import type { Pipeline, PipelineStageAttempt } from "@/lib/pipelines/types";

let lane: LaneRepo;
let pipeline: Pipeline;
let summaryStatus: number | null;
let asked: string[];
let root: Root | null = null;
let host: HTMLElement;
let closed: number;

const reported = (report: Record<string, unknown>): Pipeline["runs"] => [{
  stageId: "build",
  attempts: [{ n: 1, startedAt: "2026-10-23T08:00:00.000Z", conversationId: "conversation-build", effectiveRole: { access: "read-write", engine: "claude" }, report: { at: "2026-10-23T09:00:00.000Z", summary: "Internal notes.", verdict: {}, ...report } } as unknown as PipelineStageAttempt],
}];

async function serve(input: string): Promise<Response> {
  const url = new URL(input, "http://localhost");
  asked.push(`${url.pathname}${url.search}`);
  if (url.pathname === `/api/pipelines/${pipeline.id}`) return Response.json({ pipeline });
  if (url.pathname.startsWith("/api/tasks/")) return Response.json({ items: [] });
  if (summaryStatus !== null && !url.search) return Response.json({ error: "git could not list the lane's changes" }, { status: summaryStatus });
  return laneChangesGET(new NextRequest(url, { headers: { host: "localhost", "sec-fetch-site": "same-origin" } }), pipeline.id, { pipeline: (id) => (id === pipeline.id ? pipeline : null), exec: realExec });
}

beforeEach(() => {
  lane = createLaneRepo(SANDBOX);
  lane.git("checkout", "-q", LANE_BRANCH);
  lane.git("restore", "--source=main", "assets/logo.bin");
  lane.commit("text only");
  lane.git("checkout", "-q", "--detach");
  pipeline = lane.pipeline();
  summaryStatus = null;
  asked = [];
  closed = 0;
  setLocale("en");
  host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.appendChild(host as never);
});

afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = null;
  host.remove();
  lane.cleanup();
});

afterAll(() => {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
  if (OLD_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = OLD_STATE;
});

function mount() {
  root = createRoot(host);
  flushSync(() => root!.render(<LaneReviewSheet pipelineId={pipeline.id} title="Lane fixture" onClose={() => { closed += 1; }} fetchPort={serve} />));
}
function unmount() {
  flushSync(() => root!.unmount());
  root = null;
}

/* The sheet stands over the page, in a portal of its own. */
const $ = <T extends Element = HTMLElement>(selector: string) => dom.document.querySelector(selector) as unknown as T | null;
const $$ = (selector: string) => [...dom.document.querySelectorAll(selector)] as unknown as HTMLElement[];
const text = () => dom.document.body.textContent ?? "";

async function until(check: () => boolean, label: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}; the sheet reads: ${text().slice(0, 600)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function click(selector: string) {
  const element = $(selector);
  if (!element) throw new Error(`no ${selector}`);
  flushSync(() => element.click());
}

const press = (selector: string, key: string) => flushSync(() => { $(selector)!.dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as never); });
const openFile = () => $("[data-lane-review-file-view]")?.getAttribute("data-lane-review-file-view") ?? null;
const state = () => $("[data-lane-review]")?.getAttribute("data-lane-review-state");
const rows = () => $("[data-lane-review-rows]")?.textContent ?? "";

/** The two commits the page says it compares. */
const compared = () => $("[data-lane-review-pair]")?.textContent ?? null;
const pairOf = (base: string, head: string) => [base, head].map((name) => lane.git("rev-parse", name).slice(0, 10)).join(" → ");

async function ready() {
  mount();
  await until(() => Boolean($("[data-lane-review-file]")), "the file list");
}

function moveBranch() {
  lane.git("checkout", "-q", LANE_BRANCH);
  lane.write("src/app.ts", `line 0a\nline 0b\n${fs.readFileSync(path.join(lane.dir, "src/app.ts"), "utf8")}`);
  lane.commit("two lines on top");
  lane.git("checkout", "-q", "--detach");
}
const comeBack = () => dom.dispatchEvent(new dom.Event("focus") as never);

describe("on a computer", () => {
  test("loading, then the first page: what the agent did, then the files under what happened to them", async () => {
    pipeline = { ...pipeline, runs: reported({ taskSummary: { headline: "The empty page now helps", text: "It names the words it looked for.\n\nIt offers one button.", left: "Check it on a real board." } }) };
    mount();
    expect(state()).toBe("loading");
    await until(() => Boolean($("[data-lane-review-words]")), "the first page");
    expect([...$("[data-lane-review-words]")!.children].map((part) => part.textContent)).toEqual(["The empty page now helps", "It names the words it looked for.", "It offers one button.", "Left to do: Check it on a real board."]);
    /* What changed, what is new, what is gone, each said once over its files. */
    expect($$("[data-lane-review-group]").map((group) => [group.getAttribute("data-lane-review-group"), [...group.querySelectorAll("[data-lane-review-file]")].map((row) => row.getAttribute("data-lane-review-file"))]))
      .toEqual([["update", ["src/app.ts"]], ["add", ["src/added.ts"]], ["delete", ["src/gone.ts"]]]);
    expect($$("[data-lane-review-rows]")).toHaveLength(3);
    expect(rows()).toContain("line five");
    expect($('[data-lane-review-file="src/app.ts"]')!.textContent).toBe("app.tssrc+2−1");
    expect($("[data-lane-review-count]")!.textContent).toBe("3 files+3−2");
    expect(compared()).toBe(pairOf("main", LANE_BRANCH));
  });

  test("the review is only read: nothing in it takes words or sends them", async () => {
    await ready();
    click('[data-lane-review-file="src/app.ts"]');
    await until(() => rows().includes("line five"), "the changed lines");
    expect($("textarea, input, [contenteditable]")).toBeNull();
    expect($$("[data-lane-review-rows] button")).toEqual([]);
    expect(asked.every((url) => url.startsWith(`/api/pipelines/${pipeline.id}`) || url.startsWith("/api/tasks/"))).toBe(true);
  });

  test("lines carry the numbers of the version they are in; a line that is gone has none", async () => {
    await ready();
    click('[data-lane-review-file="src/app.ts"]');
    await until(() => rows().includes("line five"), "the changed lines");
    const numbered = $$("[data-lane-review-row]").map((row) => `${row.getAttribute("data-lane-review-row")}${row.querySelector("[data-lane-review-number]")!.textContent}`);
    expect(numbered.slice(0, 6)).toEqual([" 2", " 3", " 4", "-", "+5", " 6"]);
    expect($$("[data-lane-review-break]").map((gap) => gap.textContent)).toEqual(["1 unchanged line", "14 unchanged lines"]);
  });

  test("the arrows step from file to file", async () => {
    await ready();
    click('[data-lane-review-file="src/app.ts"]');
    press("[data-lane-review]", "ArrowRight");
    expect(openFile()).toBe("src/added.ts");
    press("[data-lane-review]", "ArrowRight");
    expect(openFile()).toBe("src/gone.ts");
    /* The last file is the end, and the first page stands before the first one. */
    press("[data-lane-review]", "ArrowRight");
    expect(openFile()).toBe("src/gone.ts");
    for (let at = 0; at < 4; at++) press("[data-lane-review]", "ArrowLeft");
    expect(openFile()).toBeNull();
    expect($("[data-lane-review-overview]")).not.toBeNull();
    expect(closed).toBe(0);
  });

  test("Escape goes back one step at a time", async () => {
    await ready();
    click('[data-lane-review-file="src/app.ts"]');
    press("[data-lane-review]", "Escape");
    expect(openFile()).toBeNull();
    expect(closed).toBe(0);
    press("[data-lane-review]", "Escape");
    expect(closed).toBe(1);
  });

  test("the branch moves: a person who comes back stays on their file and sees what it is now", async () => {
    await ready();
    click('[data-lane-review-file="src/app.ts"]');
    await until(() => rows().includes("line five"), "the changed lines");
    moveBranch();
    comeBack();
    /* The lines they were reading stay until the new ones are here. */
    await until(() => { expect(rows()).toContain("line five"); return rows().includes("line 0a"); }, "the new version");
    expect(openFile()).toBe("src/app.ts");
    expect(asked.some((url) => url.includes("/changes?"))).toBe(false);
    /* A re-read that finds nothing new, or fails, leaves the page as it is. */
    const reads = asked.length;
    summaryStatus = 500;
    comeBack();
    await until(() => asked.length > reads, "the failed read");
    expect(rows()).toContain("line 0a");
  });

  test("pictures: a pressed tile opens the review's own page of the picture, and Back returns to the tile", async () => {
    lane.git("checkout", "-q", LANE_BRANCH);
    lane.write("evidence/board-1440.svg", "<svg/>");
    lane.write("evidence/board-390.svg", "<svg/>");
    lane.commit("pictures");
    lane.git("checkout", "-q", "--detach");
    pipeline = { ...pipeline, taskIds: ["t-1"], runs: reported({ result: "Done." }) };
    await ready();
    await until(() => Boolean($("[data-lane-review-picture]")), "picture tiles");
    expect($$("[data-lane-review-picture]").map((tile) => tile.getAttribute("data-lane-review-picture"))).toEqual(["board-1440.svg", "board-390.svg"]);
    click('[data-lane-review-picture="board-390.svg"]');
    expect(openFile()).toBe("evidence/board-390.svg");
    expect($("[data-lane-review-whole]")).not.toBeNull();
    expect($('[data-lane-review-files="column"] [aria-current="true"]')!.getAttribute("data-lane-review-file")).toBe("evidence/board-390.svg");
    click("[data-lane-review-back]");
    await until(() => (dom.document.activeElement as unknown as HTMLElement | null)?.getAttribute("data-lane-review-picture") === "board-390.svg", "the focus on the tile");
  });

  test("the whole file steps through the review's own pages, and closing it leaves the review on the last one", async () => {
    pipeline = { ...pipeline, taskIds: ["t-1"] };
    const opened: ArtifactPreviewRequest[] = [];
    const stop = onArtifactPreview((request) => { opened.push(request); });
    try {
      await ready();
      click('[data-lane-review-file="src/app.ts"]');
      click("[data-lane-review-whole]");
      const { layer, siblings, onLeave } = opened[0]!;
      expect(layer).toBe("overlay");
      /* Every file has its number here, those with nothing to open too. */
      expect(siblings!.map(({ path: name, refused }) => [name, refused])).toEqual([["src/app.ts", undefined], ["src/added.ts", undefined], ["src/gone.ts", "removed"]]);
      flushSync(() => onLeave!(siblings![0] as PreviewFile));
      expect(openFile()).toBe("src/app.ts");
      flushSync(() => onLeave!(siblings![2] as PreviewFile));
      expect(openFile()).toBe("src/gone.ts");
    } finally {
      stop();
    }
  });

  test("a long line within the byte budget is shown in full", async () => {
    lane.git("checkout", "-q", LANE_BRANCH);
    lane.write("src/export.min.json", `${"x".repeat(5_000)}tail\n`);
    lane.commit("one long line");
    await ready();
    expect(text()).toContain("tail");
  });

  test("all 400 changed lines appear under the ten filenames on open", async () => {
    lane.git("checkout", "-q", LANE_BRANCH);
    lane.git("restore", "--source=main", "--staged", "--worktree", ".");
    for (let i = 0; i < 10; i++) lane.write(`part-${i}.txt`, "line\n".repeat(40));
    lane.commit("exact limit");
    await ready();
    expect($$("[data-lane-review-file]")).toHaveLength(10);
    expect($$("[data-lane-review-row]")).toHaveLength(400);
    expect($("[data-lane-review-pr]")).toBeNull();
  });

  test("large changes have no file pages and gain one GitHub link when a PR appears", async () => {
    lane.git("checkout", "-q", LANE_BRANCH);
    lane.write("src/long.ts", "extra\n".repeat(401));
    lane.commit("over budget");
    mount();
    await until(() => Boolean($("[data-lane-review-counts]")), "file counts");
    expect($("[data-lane-review-count]")!.textContent).toBe("4 files+404−2");
    expect($$("[data-lane-review-counts] li").map(row => row.textContent)).toEqual([
      "src/added.ts+1", "src/app.ts+2−1", "src/gone.ts−1", "src/long.ts+401",
    ]);
    press("[data-lane-review]", "ArrowRight");
    expect(openFile()).toBeNull();
    expect($("[data-lane-review-large] :is(button,a)")).toBeNull();
    expect(asked).toEqual([`/api/pipelines/${pipeline.id}/changes`]);
    pipeline.workLinks = [{ kind: "pr", repository: "example/project", number: 42, addedAt: "2026-10-23T09:10:00.000Z", addedBy: "agent" }];
    comeBack();
    await until(() => Boolean($("[data-lane-review-pr]")), "PR link");
    expect($$("[data-lane-review-large] a").map(link => link.getAttribute("href"))).toEqual(["https://github.com/example/project/pull/42"]);
    expect($("[data-lane-review-counts], [data-lane-review-rows]")).toBeNull();
    expect(asked.every(url => url.endsWith("/changes"))).toBe(true);
  });

  test("a delayed small reply cannot replace newer counts after focus returns", async () => {
    const stale = await serve(`/api/pipelines/${pipeline.id}/changes`);
    let release!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    let first = true;
    const fetchPort = (url: string) => {
      if (!first) return serve(url);
      first = false;
      return pending;
    };
    root = createRoot(host);
    flushSync(() => root!.render(<LaneReviewSheet pipelineId={pipeline.id} title="Lane fixture" onClose={() => {}} fetchPort={fetchPort} />));
    await until(() => !first, "initial request");
    lane.git("checkout", "-q", LANE_BRANCH);
    lane.write("extra.txt", "extra\n".repeat(401));
    lane.commit("cross the limit");
    comeBack();
    await until(() => Boolean($("[data-lane-review-counts]")), "latest request");
    release(stale);
    await until(() => stale.bodyUsed, "older response");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect($("[data-lane-review-counts]")).not.toBeNull();
    expect($("[data-lane-review-rows]")).toBeNull();
  });

  test("a binary added while a file is open replaces the diff with counts", async () => {
    await ready();
    click('[data-lane-review-file="src/app.ts"]');
    lane.git("checkout", "-q", LANE_BRANCH);
    lane.write("image.bin", Buffer.from([0, 1]));
    lane.commit("binary");
    comeBack();
    await until(() => Boolean($("[data-lane-review-counts]")), "binary summary");
    expect(text()).toContain("image.binBinary");
    expect(openFile()).toBeNull();
    expect(text()).not.toContain("line five");
  });

  test("a lane that changed nothing says so in one sentence, and a refusal says why and what to do", async () => {
    lane.git("update-ref", `refs/heads/${LANE_BRANCH}`, lane.git("rev-parse", "main"));
    mount();
    await until(() => Boolean($("[data-lane-review-empty]")), "the empty page");
    expect(state()).toBe("empty");
    expect([...$("[data-lane-review-empty]")!.children].map((line) => line.textContent)).toEqual(["This work has not changed any files yet.", pairOf("main", "main")]);
    expect($("[data-lane-review-files]")).toBeNull();
    unmount();

    summaryStatus = 500;
    mount();
    await until(() => state() === "error", "error");
    expect($("[data-lane-review-error]")!.textContent).toContain("The changes did not load.");
    summaryStatus = null;
    click("[data-lane-review-error] button");
    await until(() => state() === "empty", "the retried read");
  });
});

describe("on a phone", () => {
  const mountPhone = () => {
    root = createRoot(host);
    flushSync(() => root!.render(<LaneReviewPhoneSheet pipelineId={pipeline.id} onClose={() => { closed += 1; }} fetchPort={serve} />));
  };

  test("the two compared commits are words on the page, with files, without any, and with the agent's words alone", async () => {
    mountPhone();
    await until(() => Boolean($("[data-lane-review-file]")), "the phone list");
    expect(compared()).toBe(pairOf("main", LANE_BRANCH));
    expect($("[data-lane-review-pair]")!.closest("button, a, [title]")).toBeNull();
    unmount();

    lane.git("update-ref", `refs/heads/${LANE_BRANCH}`, lane.git("rev-parse", "main"));
    mountPhone();
    await until(() => Boolean($("[data-lane-review-empty]")), "the empty page");
    expect(compared()).toBe(pairOf("main", "main"));
    unmount();

    pipeline = { ...pipeline, runs: reported({ result: "Looked, and changed nothing." }) };
    mountPhone();
    await until(() => Boolean($("[data-lane-review-words]")), "the words");
    expect($("[data-lane-review-empty]")).not.toBeNull();
    expect(compared()).toBe(pairOf("main", "main"));
  });

  test("the same files one at a time, each with its folder in the header", async () => {
    lane.git("checkout", "-q", LANE_BRANCH);
    for (const area of ["accounts", "agents"]) lane.write(`src/${area}/index.ts`, `export const ${area} = 1;\n`);
    lane.commit("two files of one name");
    lane.git("checkout", "-q", "--detach");
    mountPhone();
    await until(() => Boolean($("[data-lane-review-file]")), "the phone list");
    click('[data-lane-review-file="src/accounts/index.ts"]');
    await until(() => rows().includes("export const accounts"), "the phone's lines");
    expect($("[data-lane-review-file]")).toBeNull();
    expect($("[data-lane-review-place]")!.textContent).toBe("2 / 5");
    expect($("[data-lane-review-named]")!.textContent).toContain("src/accounts");
    expect($("textarea, input, [data-lane-review-rows] button")).toBeNull();
    /* Back is the list, not the board. */
    press("[data-mobile2-lane-review]", "Escape");
    expect($("[data-lane-review-file]")).not.toBeNull();
    expect(closed).toBe(0);
  });
});
