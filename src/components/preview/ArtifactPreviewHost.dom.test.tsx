import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import { formatArtifactFragment } from "@/lib/artifact/fragment";
import { setLocale } from "@/lib/i18n";

import { hostedSheetEdge, setHostedColumnLeft, setLeftShellInset } from "../shellLayout";
import { useModalLayer } from "../modalLayer";
import { useMenuDismiss } from "../kanban/kanbanMenus";
import { ArtifactPreviewHost } from "./ArtifactPreviewHost";
import { hostedRoom, hostedSheetWidth, roomForSheet } from "./PreviewFrame";
import { artifactMetaUrl } from "./artifactResource";
import { openArtifactPreview } from "./previewBus";

installActEnv();

/* A real http URL so the fragment-routing tests can read and write
   location.hash and history entries like a served page. */
const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
});

type Route = { status: number; body: string | object; headers?: Record<string, string> };
let fetchLog: { url: string; headers: Record<string, string> }[] = [];
let routes: ((url: URL, headers: Record<string, string>) => Route | null)[] = [];

function respond(route: Route): Response {
  const body = typeof route.body === "string" ? route.body : JSON.stringify(route.body);
  return new Response(body, { status: route.status, headers: route.headers });
}

(globalThis as { fetch: unknown }).fetch = (input: string | URL, init?: { headers?: Record<string, string> }) => {
  const url = new URL(String(input), "http://127.0.0.1:8898");
  const headers = Object.fromEntries(Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  fetchLog.push({ url: url.pathname + url.search, headers });
  for (const route of routes) {
    const hit = route(url, headers);
    if (hit) return Promise.resolve(respond(hit));
  }
  return Promise.resolve(respond({ status: 404, body: { error: "file not found", code: "not-found" } }));
};

const TEXT_PATH = "~/fixtures/report/build.log";
const TEXT_BODY = "first line\nsecond line\nthird line with needle\n";

function textRoutes(): void {
  routes = [
    (url, headers) => {
      if (!url.pathname.startsWith("/api/artifact")) return null;
      if (url.searchParams.get("path") !== TEXT_PATH) return null;
      if (url.searchParams.get("mode") === "meta") {
        return {
          status: 200,
          body: { name: "build.log", kind: "text", mime: "text/plain; charset=utf-8", size: TEXT_BODY.length, etag: '"e1"' },
        };
      }
      const range = headers["range"];
      const match = range?.match(/^bytes=(\d+)-(\d+)$/);
      const start = match ? Number(match[1]) : 0;
      const end = match ? Math.min(Number(match[2]), TEXT_BODY.length - 1) : TEXT_BODY.length - 1;
      return {
        status: match ? 206 : 200,
        body: TEXT_BODY.slice(start, end + 1),
        headers: { "content-range": `bytes ${start}-${end}/${TEXT_BODY.length}`, etag: '"e1"' },
      };
    },
  ];
}

let root: Root | null = null;
let host: ReturnType<typeof dom.document.createElement> | null = null;

beforeEach(() => {
  setLocale("en");
  fetchLog = [];
  routes = [];
  host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  dom.document.body.replaceChildren();
  /* The shared window carries its URL across tests: strip any fragment a
     fragment-routing test left behind so later tests start hash-free, and
     drain the async hashchange happy-dom schedules for every fragment
     mutation (the strip here, a close's replaceState inside a test) so no
     stray event fires into the next test outside act. */
  dom.history.replaceState(null, "", dom.location.pathname);
  await new Promise((resolve) => setTimeout(resolve, 0));
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

async function render(mobile = false): Promise<void> {
  await act(async () => {
    root!.render(<ArtifactPreviewHost mobile={mobile} />);
  });
}

function surface(): HTMLElement | null {
  return dom.document.querySelector("[data-artifact-preview]") as unknown as HTMLElement | null;
}

test("renders nothing until a preview opens, then shows title, size and bounded text", async () => {
  textRoutes();
  await render();
  expect(surface()).toBeNull();

  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();

  const sheet = surface();
  expect(sheet).not.toBeNull();
  expect(sheet!.getAttribute("data-artifact-state")).toBe("ready");
  expect(sheet!.getAttribute("data-artifact-kind")).toBe("text");
  const text = sheet!.textContent!;
  expect(text).toContain("build.log");
  expect(text).toContain("second line");
  /* line numbers are rendered in a dedicated gutter */
  expect(sheet!.querySelector("[data-line-number]")).not.toBeNull();
  expect(sheet!.querySelectorAll('a[download], [data-preview-open-external]').length).toBe(2);
  /* only the artifact route was touched: no snapshot, scan or transcript fetch */
  expect(fetchLog.length).toBeGreaterThan(0);
  for (const call of fetchLog) expect(call.url.startsWith("/api/artifact")).toBe(true);
  /* content requests are bounded byte ranges */
  const contentCalls = fetchLog.filter((call) => !call.url.includes("mode=meta"));
  expect(contentCalls.every((call) => /^bytes=\d+-\d+$/.test(call.headers["range"] ?? ""))).toBe(true);
});

test("search reports matches within the loaded content", async () => {
  textRoutes();
  await render();
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();

  const input = surface()!.querySelector("input[type='search']") as unknown as HTMLInputElement;
  expect(input).not.toBeNull();
  await act(async () => {
    input.value = "needle";
    input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
  expect(surface()!.textContent).toContain("1/1");
});

test("switching files hides the previous file's actions while the new metadata is pending", async () => {
  textRoutes();
  await render();
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();
  expect(surface()!.querySelectorAll("a").length).toBe(2);

  const previousFetch = globalThis.fetch;
  const pending = Promise.withResolvers<Response>();
  globalThis.fetch = Object.assign(() => pending.promise, { preconnect: previousFetch.preconnect });
  try {
    await act(async () => openArtifactPreview("~/fixtures/next.md"));
    expect(surface()!.getAttribute("data-artifact-state")).toBe("loading");
    expect(surface()!.querySelectorAll("a").length).toBe(0);
    await act(async () => pending.resolve(respond({ status: 403, body: { error: "access denied" } })));
    await flush();
    expect(surface()!.getAttribute("data-artifact-state")).toBe("denied");
    expect(surface()!.querySelectorAll("a").length).toBe(0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("missing, denied and oversized artifacts show explicit states", async () => {
  await render();

  routes = [() => ({ status: 404, body: { error: "file not found", code: "not-found" } })];
  await act(async () => openArtifactPreview("~/fixtures/gone.md"));
  await flush();
  expect(surface()!.getAttribute("data-artifact-state")).toBe("missing");
  expect(surface()!.querySelectorAll("a").length).toBe(0);
  expect(surface()!.querySelector('button[aria-label="Close preview"]')).not.toBeNull();

  routes = [() => ({ status: 403, body: { error: "path not allowed", code: "access-denied" } })];
  await act(async () => openArtifactPreview("~/fixtures/denied.md"));
  await flush();
  expect(surface()!.getAttribute("data-artifact-state")).toBe("denied");
  expect(surface()!.querySelectorAll("a").length).toBe(0);

  textRoutes();
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();
  expect(surface()!.querySelectorAll('a[download], [data-preview-open-external]').length).toBe(2);

  routes = [() => ({ status: 413, body: { error: "artifact exceeds the configured byte bound", code: "too-large" } })];
  await act(async () => openArtifactPreview("~/fixtures/huge.md"));
  await flush();
  expect(surface()!.getAttribute("data-artifact-state")).toBe("oversized");
});

test("a stale validator mid-read surfaces the changed state", async () => {
  routes = [
    (url) => url.searchParams.get("mode") === "meta"
      ? { status: 200, body: { name: "live.log", kind: "text", mime: "text/plain; charset=utf-8", size: 10, etag: '"old"' } }
      : { status: 412, body: { error: "file changed since the preview opened", code: "changed" } },
  ];
  await render();
  await act(async () => openArtifactPreview("~/fixtures/live.log"));
  await flush();
  await flush();
  expect(surface()!.getAttribute("data-artifact-state")).toBe("changed");
  expect(surface()!.querySelectorAll('a[download], [data-preview-open-external]').length).toBe(2);
});

for (const [status, state] of [[404, "missing"], [403, "denied"]] as const) {
  test(`a content read that becomes ${state} removes file actions despite earlier metadata`, async () => {
    routes = [(url) => url.searchParams.get("mode") === "meta"
      ? { status: 200, body: { name: "live.log", kind: "text", mime: "text/plain; charset=utf-8", size: 10, etag: '"old"' } }
      : { status, body: { error: state } }];
    await render();
    await act(async () => openArtifactPreview("~/fixtures/live.log"));
    await flush();
    await flush();
    expect(surface()!.getAttribute("data-artifact-state")).toBe(state);
    expect(surface()!.querySelectorAll("a").length).toBe(0);
  });
}

test("escape closes the preview, restores opener focus and never touches history", async () => {
  textRoutes();
  const opener = dom.document.createElement("button");
  dom.document.body.appendChild(opener);
  (opener as unknown as HTMLElement).focus();

  await render();
  const hashBefore = dom.location.hash;
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();
  expect(surface()).not.toBeNull();

  await act(async () => {
    dom.window.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never);
  });
  expect(surface()).toBeNull();
  expect(dom.location.hash).toBe(hashBefore);
  expect(dom.document.activeElement).toBe(opener);
});

/* A dialog that coordinates only through the modal-layer stack (search, the
   decision sheet, the pickers), the way every body-portalled dialog does. */
function Dialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useModalLayer({ containerRef: ref, onClose });
  return (
    <div ref={ref} tabIndex={-1} data-test-dialog="">
      <input data-test-dialog-input="" />
    </div>
  );
}

function PreviewWithDialog() {
  const [dialog, setDialog] = useState(false);
  return (
    <>
      <ArtifactPreviewHost mobile={false} />
      <button data-test-open-dialog="" onClick={() => setDialog(true)} />
      {dialog ? <Dialog onClose={() => setDialog(false)} /> : null}
    </>
  );
}

test("a modal dialog opened over the preview takes the first Escape; the second closes the preview", async () => {
  textRoutes();
  await act(async () => {
    root!.render(<PreviewWithDialog />);
  });
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();
  expect(surface()).not.toBeNull();

  await act(async () => {
    (dom.document.querySelector("[data-test-open-dialog]") as unknown as HTMLElement).click();
  });
  const dialog = () => dom.document.querySelector("[data-test-dialog]");
  const input = dom.document.querySelector("[data-test-dialog-input]") as unknown as HTMLElement;
  expect(dialog()).not.toBeNull();
  input.focus();

  await act(async () => {
    input.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never);
  });
  expect({ dialogOpen: dialog() !== null, previewOpen: surface() !== null }).toEqual({ dialogOpen: false, previewOpen: true });

  await act(async () => {
    dom.window.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never);
  });
  expect(surface()).toBeNull();
});

/* A board menu (the kanban menus dismiss through useMenuDismiss) opened over
   the preview. */
function BoardMenu({ anchor, onClose }: { anchor: HTMLElement; onClose: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useMenuDismiss(ref, anchor, onClose);
  return <div ref={ref} role="menu" data-test-board-menu="" />;
}

function PreviewWithBoardMenu() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <ArtifactPreviewHost mobile={false} />
      <button data-test-open-menu="" onClick={(event) => setAnchor(event.currentTarget)} />
      {anchor ? <BoardMenu anchor={anchor} onClose={() => setAnchor(null)} /> : null}
    </>
  );
}

test("a board menu opened over the preview takes the first Escape; the second closes the preview", async () => {
  textRoutes();
  await act(async () => {
    root!.render(<PreviewWithBoardMenu />);
  });
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();
  expect(surface()).not.toBeNull();

  await act(async () => {
    (dom.document.querySelector("[data-test-open-menu]") as unknown as HTMLElement).click();
  });
  const menu = () => dom.document.querySelector("[data-test-board-menu]");
  expect(menu()).not.toBeNull();

  await act(async () => {
    dom.document.body.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never);
  });
  expect({ menuOpen: menu() !== null, previewOpen: surface() !== null }).toEqual({ menuOpen: false, previewOpen: true });

  await act(async () => {
    dom.document.body.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never);
  });
  expect(surface()).toBeNull();
});

test("switching artifacts reuses the same sheet element", async () => {
  textRoutes();
  await render();
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();
  const first = surface();

  routes = [
    (url) => url.searchParams.get("mode") === "meta"
      ? { status: 200, body: { name: "other.md", kind: "text", mime: "text/plain; charset=utf-8", size: 4, etag: '"e2"' } }
      : { status: 206, body: "# hi", headers: { "content-range": "bytes 0-3/4", etag: '"e2"' } },
  ];
  await act(async () => openArtifactPreview("~/fixtures/other.md"));
  await flush();
  await flush();
  expect(surface()).toBe(first);
  expect(surface()!.textContent).toContain("other.md");
});

test("search walks every occurrence: a multi-hit line counts per occurrence and wrap reaches all", async () => {
  const OCC_PATH = "~/fixtures/occurrences.log";
  const OCC_BODY = "alpha needle beta needle\nplain line\nneedle end\n";
  routes = [
    (url) => {
      if (url.searchParams.get("path") !== OCC_PATH) return null;
      if (url.searchParams.get("mode") === "meta") {
        return {
          status: 200,
          body: { name: "occurrences.log", kind: "text", mime: "text/plain; charset=utf-8", size: OCC_BODY.length, etag: '"o1"' },
        };
      }
      return {
        status: 206,
        body: OCC_BODY,
        headers: { "content-range": `bytes 0-${OCC_BODY.length - 1}/${OCC_BODY.length}`, etag: '"o1"' },
      };
    },
  ];
  await render();
  await act(async () => openArtifactPreview(OCC_PATH));
  await flush();
  await flush();

  const input = surface()!.querySelector("input[type='search']") as unknown as HTMLInputElement;
  await act(async () => {
    input.value = "needle";
    input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
  const counter = () => surface()!.querySelector("[data-preview-matches]")!.textContent;
  /* three occurrences across two lines: two on line 0, one on line 2 */
  expect(counter()).toBe("1/3");

  const next = surface()!.querySelector('[aria-label="Next match"]') as unknown as HTMLElement;
  const prev = surface()!.querySelector('[aria-label="Previous match"]') as unknown as HTMLElement;
  await act(async () => next.click());
  expect(counter()).toBe("2/3");
  await act(async () => next.click());
  expect(counter()).toBe("3/3");
  await act(async () => next.click());
  expect(counter()).toBe("1/3");
  await act(async () => prev.click());
  expect(counter()).toBe("3/3");
});

const IMG_PATH = "~/fixtures/shot.png";

function imageRoute(contentStatus: number) {
  return (url: URL): Route | null => {
    if (url.searchParams.get("path") !== IMG_PATH) return null;
    if (url.searchParams.get("mode") === "meta") {
      return {
        status: 200,
        body: { name: "shot.png", kind: "image", mime: "image/png", size: 4, etag: '"i1"' },
      };
    }
    if (contentStatus === 413) return { status: 413, body: { error: "artifact exceeds the configured byte bound", code: "too-large" } };
    return { status: 200, body: "PNG!", headers: { etag: '"i1"' } };
  };
}

test("image bytes load through a validator-bound fetch into an object url", async () => {
  routes = [imageRoute(200)];
  await render();
  await act(async () => openArtifactPreview(IMG_PATH));
  await flush();
  await flush();
  await flush();

  expect(surface()!.getAttribute("data-artifact-state")).toBe("ready");
  const img = surface()!.querySelector("img");
  expect(img).not.toBeNull();
  expect((img!.getAttribute("src") ?? "").startsWith("blob:")).toBe(true);
  const content = fetchLog.filter((call) => !call.url.includes("mode=meta"));
  expect(content.length).toBe(1);
  expect(content[0].headers["if-match"]).toBe('"i1"');
});

test("an image over the byte bound shows the explicit oversized state", async () => {
  routes = [imageRoute(413)];
  await render();
  await act(async () => openArtifactPreview(IMG_PATH));
  await flush();
  await flush();
  await flush();
  expect(surface()!.getAttribute("data-artifact-state")).toBe("oversized");
});

test("mobile pane controls carry the 44px touch-target sizing", async () => {
  textRoutes();
  routes.push(imageRoute(200));
  await render(true);
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();

  const sheet = surface()!;
  const input = sheet.querySelector("input[type='search']")!;
  expect(input.className).toContain("h-11");
  await act(async () => {
    (input as unknown as HTMLInputElement).value = "needle";
    input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
  for (const label of ["Previous match", "Next match", "Wrap lines"]) {
    expect(sheet.querySelector(`[aria-label="${label}"]`)!.className).toContain("h-11 w-11");
  }

  await act(async () => openArtifactPreview(IMG_PATH));
  await flush();
  await flush();
  await flush();
  for (const label of ["Zoom out", "Zoom in", "Fit to pane"]) {
    expect(surface()!.querySelector(`[aria-label="${label}"]`)!.className).toContain("h-11 w-11");
  }
});

/* ── #884: the #a= fragment is the preview's own URL entry point ──────── */

/** Set the fragment and drain the hashchange happy-dom schedules on a later
    task, all inside act — no event may leak across act boundaries or into
    the next test. */
async function setHash(hash: string): Promise<void> {
  await act(async () => {
    dom.history.replaceState(null, "", hash || dom.location.pathname);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const navigateHash = setHash;

test("a pasted #a= URL opens the preview on load through the same /api/artifact authorization a click uses", async () => {
  textRoutes();
  await setHash(formatArtifactFragment(TEXT_PATH));
  await render();
  await flush();
  await flush();

  const sheet = surface();
  expect(sheet).not.toBeNull();
  expect(sheet!.getAttribute("data-artifact-state")).toBe("ready");
  expect(sheet!.textContent).toContain("build.log");
  /* The security invariant: the fragment funnels into the exact request a
     clicked link issues — no other read path exists. */
  expect(fetchLog[0].url).toBe(artifactMetaUrl(TEXT_PATH));
  for (const call of fetchLog) expect(call.url.startsWith("/api/artifact")).toBe(true);
});

test("fragment-named unsupported, out-of-root and missing paths land on the explicit states — never a silent redirect", async () => {
  routes = [() => ({ status: 415, body: { error: "not a previewable artifact type", code: "unsupported" } })];
  await setHash(formatArtifactFragment("~/checkouts/session.jsonl"));
  await render();
  await flush();
  expect(surface()!.getAttribute("data-artifact-state")).toBe("unsupported");

  routes = [() => ({ status: 403, body: { error: "path is outside the allowed roots", code: "access-denied" } })];
  await navigateHash(formatArtifactFragment("/outside/secret.md"));
  await flush();
  expect(surface()!.getAttribute("data-artifact-state")).toBe("denied");

  routes = [];
  await navigateHash(formatArtifactFragment("~/checkouts/gone.png"));
  await flush();
  expect(surface()!.getAttribute("data-artifact-state")).toBe("missing");
});

test("navigating the hash off the artifact fragment closes a fragment-opened preview; a click-opened one stays", async () => {
  textRoutes();
  await setHash(formatArtifactFragment(TEXT_PATH));
  await render();
  await flush();
  await flush();
  expect(surface()).not.toBeNull();

  await navigateHash("#p=board");
  expect(surface()).toBeNull();

  /* A click-opened preview is pure same-document state (#875): hash
     navigation elsewhere in the app must not tear it down. */
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();
  expect(surface()).not.toBeNull();
  await navigateHash("#p=elsewhere");
  expect(surface()).not.toBeNull();
});

test("closing a fragment-opened preview strips the fragment in place: no new history entry, no resurrect on reload", async () => {
  textRoutes();
  await setHash(formatArtifactFragment(TEXT_PATH));
  await render();
  await flush();
  await flush();
  expect(surface()).not.toBeNull();

  const length = dom.history.length;
  await act(async () => {
    dom.window.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never);
    /* Drain the async hashchange the strip's replaceState schedules, inside
       this act: the closed host must shrug it off (no reopen, no throw). */
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(surface()).toBeNull();
  expect(dom.location.hash).toBe("");
  expect(dom.history.length).toBe(length);
});

test("closing a click-opened preview leaves a foreign hash untouched", async () => {
  textRoutes();
  await setHash("#p=board");
  await render();
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();
  expect(surface()).not.toBeNull();

  await act(async () => {
    dom.window.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never);
  });
  expect(surface()).toBeNull();
  expect(dom.location.hash).toBe("#p=board");
});

test("the desktop sheet yields to the orchestrator dock so the board keeps its 320px (#977)", async () => {
  textRoutes();
  await render();
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();

  /* Nothing docked: the sheet budgets only the board's floor, as before —
     560 of a 1440px viewport, and the board gets the rest. */
  expect(surface()!.getAttribute("data-artifact-preview-inset")).toBe("0");
  expect(roomForSheet(1_440, 0)).toBe(1_120);

  /* The dock opens beside the rail (248 + 440 at its default). The sheet is
     fixed to the right edge and cannot see it in layout, so it reads the
     published inset — the one number its own clamp was missing. */
  await act(async () => setLeftShellInset(248 + 440));
  expect(surface()!.getAttribute("data-artifact-preview-inset")).toBe("688");
  /* At 1440 its remembered 560 yields to 432, and the board lands exactly on
     its 320px floor instead of the 192 it used to get. */
  expect(roomForSheet(1_440, 688)).toBe(432);
  expect(1_440 - 688 - Math.min(560, roomForSheet(1_440, 688))).toBe(320);
  /* Wider screens need no yielding: the remembered width survives. */
  expect(roomForSheet(1_920, 688)).toBeGreaterThan(560);
  /* And never below the sheet's own minimum, whatever the inset claims. */
  expect(roomForSheet(1_280, 900)).toBe(380);

  await act(async () => setLeftShellInset(0));
  expect(surface()!.getAttribute("data-artifact-preview-inset")).toBe("0");
});

/* Over the full-screen agent window the conversation is the window's right
   column, which starts after the window's margin and its agent list. */
test("opened over the agent window, the sheet keeps 320px of conversation measured from its column, or takes the window", async () => {
  /* The column's left edge at the widths the window stands in: 8 + 220 below
     1100 px, 248 + 8 + 220 from 1100 px up; the window itself starts at 8 / 256. */
  const visible = (stored: number, viewport: number, column: number, frame: number) => viewport - column - hostedSheetWidth(stored, viewport, column, frame);
  expect(hostedSheetWidth(560, 1_440, 504, 256)).toBe(560);
  expect(visible(560, 1_440, 504, 256)).toBeGreaterThanOrEqual(320);
  expect(hostedSheetWidth(560, 1_200, 504, 256)).toBe(376);
  expect(visible(560, 1_200, 504, 256)).toBe(320);
  /* 1000 px: the 560 the board geometry would give is cut to the floor. */
  expect(hostedSheetWidth(560, 1_000, 228, 8)).toBe(452);
  expect(visible(560, 1_000, 228, 8)).toBe(320);
  /* Where the narrowest useful sheet and the floor no longer fit, the sheet takes the window whole, however wide it was stored. */
  for (const [viewport, column, frame] of [[700, 228, 8], [850, 228, 8], [900, 228, 8], [1_100, 476, 256], [1_150, 476, 256]] as const) {
    for (const stored of [380, 560, 700]) {
      expect(hostedSheetWidth(stored, viewport, column, frame), `${viewport} stored ${stored}`).toBe(viewport - frame);
      expect(viewport - hostedSheetWidth(stored, viewport, column, frame), `${viewport} stored ${stored}`).toBeLessThanOrEqual(column);
    }
  }
  /* The only widths left are at most the room, or the whole window: nothing lands between, stored or dragged. */
  for (let viewport = 500; viewport <= 1_700; viewport += 7) {
    for (const [column, frame] of [[228, 8], [504, 256], [476, 256]] as const) {
      for (const stored of [380, 420, 560, 900]) {
        const width = hostedSheetWidth(stored, viewport, column, frame);
        const room = hostedRoom(viewport, column);
        if (room === null) expect(width, `${viewport}/${column}`).toBe(Math.max(380, viewport - frame));
        else expect(viewport - column - width, `${viewport}/${column}/${stored}`).toBeGreaterThanOrEqual(320);
      }
    }
  }
  expect(hostedRoom(908, 228)).toBe(360);
  expect(hostedRoom(907, 228)).toBeNull();
  /* The board's geometry is the same function without a host. */
  expect(roomForSheet(1_000, 228)).toBe(452);
  expect(roomForSheet(700, 228)).toBe(380);
  expect(roomForSheet(1_440, 0)).toBe(1_120);
});

test("the sheet sizes itself to the agent window's column while the window is open, and back to the board's geometry after", async () => {
  textRoutes();
  const happy = dom as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } };
  happy.happyDOM.setViewport({ width: 1_000, height: 760 });
  await render();
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();
  /* The board: the CSS clamp, whose max()/min() this DOM does not parse, so no pixel width is written. */
  expect(surface()!.getAttribute("style")).not.toContain("px;");

  await act(async () => setHostedColumnLeft(228, 8));
  expect(surface()!.getAttribute("data-artifact-preview-inset")).toBe("228");
  expect(surface()!.getAttribute("style")).toContain("width: 452px");
  /* The window is told where the sheet's edge stands, to wrap its conversation there. */
  expect(hostedSheetEdge()).toBe(548);

  /* The window's list narrows or the viewport shrinks: the sheet follows both. */
  await act(async () => happy.happyDOM.setViewport({ width: 700, height: 760 }));
  await act(async () => {
    dom.dispatchEvent(new dom.Event("resize") as never);
  });
  /* Too narrow for the floor: the sheet takes the window whole, the list included. */
  expect(surface()!.getAttribute("style")).toContain("width: 692px");
  expect(hostedSheetEdge()).toBe(8);

  await act(async () => setHostedColumnLeft(0));
  expect(surface()!.getAttribute("data-artifact-preview-inset")).toBe("0");
  expect(hostedSheetEdge()).toBe(0);
  happy.happyDOM.setViewport({ width: 1_024, height: 768 });
});

test("the mobile sheet ignores the dock — it is fullscreen and nothing is docked beside it", async () => {
  textRoutes();
  await render(true);
  await act(async () => setLeftShellInset(248 + 440));
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();
  expect(surface()!.style.width).toBe("");
  expect(surface()!.getAttribute("data-artifact-preview-inset")).toBeNull();
  await act(async () => setLeftShellInset(0));
});

test("the mobile sheet is a labelled full-height dialog", async () => {
  textRoutes();
  await render(true);
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();
  const sheet = surface()!;
  expect(sheet.getAttribute("role")).toBe("dialog");
  expect(sheet.getAttribute("aria-modal")).toBe("true");
  expect(sheet.getAttribute("aria-label")).toContain("build.log");
  expect(sheet.className).toContain("inset-0");
});

test("an open with a source reads that source and paints above the dialog layer; a later link keeps the layer but reads /api/artifact", async () => {
  const meta = { name: "notes.log", kind: "text", mime: "text/plain; charset=utf-8", size: 6, mtimeMs: 1, etag: '"gabc"', revision: { head: "c".repeat(40), committedAt: 1, headSource: "branch" } };
  routes = [
    (url) => (url.pathname === "/api/tasks/t/files/content" && url.searchParams.get("mode") === "meta" ? { status: 200, body: meta } : null),
    (url) => (url.pathname === "/api/tasks/t/files/content" ? { status: 206, body: "source" } : null),
    ...(textRoutes(), routes),
  ];
  await render();
  const source = { metaUrl: "/api/tasks/t/files/content?lane=l&mode=meta", contentUrl: "/api/tasks/t/files/content?lane=l" };
  await act(async () => openArtifactPreview("notes.log", { kind: "file", path: "notes.log", line: null, column: null, anchor: null }, { source, layer: "overlay" }));
  await flush();
  await flush();
  expect(fetchLog[0]!.url).toBe(source.metaUrl);
  expect(fetchLog.some((call) => call.url.startsWith("/api/artifact"))).toBe(false);
  expect(surface()!.style.zIndex).toBe("76");
  expect(surface()!.textContent).toContain("at ccccccc");
  expect(surface()!.querySelector("a[download]")!.getAttribute("href")).toBe(`${source.contentUrl}&download=1`);
  fetchLog = [];
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();
  expect(fetchLog.every((call) => call.url.startsWith("/api/artifact"))).toBe(true);
  expect(surface()!.style.zIndex).toBe("76");
});

test("an open without a source or a layer reads /api/artifact at the reader layer, as before", async () => {
  textRoutes();
  await render();
  await act(async () => openArtifactPreview(TEXT_PATH));
  await flush();
  await flush();
  expect(surface()!.style.zIndex).toBe("65");
  expect(surface()!.textContent).not.toContain("at ");
});
