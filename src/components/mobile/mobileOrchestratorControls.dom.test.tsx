import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { diffTextLines } from "@/components/feed/diff";
import { translate } from "@/lib/i18n";
import { emptyStore } from "@/components/runtime/runtimeModel";
import { ORCHESTRATOR_PROMPT_VERSION, ORCHESTRATOR_SYSTEM_PROMPT } from "@/lib/orchestrator/prompt";
import type { FileEntry } from "@/lib/types";

/*
 * The phone's orchestrator CONTROLS (issue #1347), against the REAL
 * conversation screen at 390×844.
 *
 * The desktop dock's incumbent header carries the seat's identity and the one
 * control that acts on it — Rotate, which opens the seat's own configuration
 * (engine, model, reasoning, account, mandate) prefilled from the incumbent.
 * The phone had none of it: a live seat's pinned row opened the conversation
 * and nothing else, so an operator on a phone could not find where rotation
 * lived. Every claim here is about the phone's surface: the entry point is
 * VISIBLE on the row (not a hidden overflow), the sheet names the incumbent,
 * Rotate opens the same prefilled draft, confirm goes to the ROTATE route
 * exactly once per submission, and a landed rotation lands the phone in the
 * successor's conversation.
 */

const dom = new HappyWindow({ innerWidth: 390, innerHeight: 844 });
class TestResizeObserver { observe() {} unobserve() {} disconnect() {} }
Object.assign(globalThis, {
  window: dom,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom), document: dom.document, navigator: dom.navigator,
  Node: dom.Node, HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement,
  HTMLSelectElement: dom.HTMLSelectElement, HTMLTextAreaElement: dom.HTMLTextAreaElement,
  Event: dom.Event, CustomEvent: dom.CustomEvent, MouseEvent: dom.MouseEvent,
  PointerEvent: dom.PointerEvent ?? dom.MouseEvent,
  sessionStorage: dom.sessionStorage, localStorage: dom.localStorage,
  ResizeObserver: TestResizeObserver, IntersectionObserver: undefined,
});
(dom as unknown as { matchMedia: (q: string) => unknown }).matchMedia = (query: string) => ({
  matches: true, media: query, addEventListener() {}, removeEventListener() {},
});

const actualRuntimeHooks = await import("@/hooks/useRuntime");
const actualLogTail = await import("@/hooks/useLogTail");
mock.module("@/hooks/useRuntime", () => ({
  ...actualRuntimeHooks,
  useRuntimeBusState: () => ({ enabled: false, connection: "live", resyncedAt: null, lastEventAt: null, store: emptyStore() }),
  useRuntime: () => ({ enabled: false, connection: "live", resyncedAt: null, store: emptyStore() }),
  useRuntimeEnabled: () => false,
  useRuntimeSession: () => null,
  useRuntimeSessionFact: ((_id, read) => read(null, false)) as typeof actualRuntimeHooks.useRuntimeSessionFact,
  useRuntimeSessionByArtifact: () => null,
  useRuntimeReceiptsForArtifact: () => [],
  useRuntimeFlow: () => null,
  refreshRuntime: () => Promise.resolve(false),
}));
mock.module("@/hooks/useLogTail", () => ({
  useLogTail: () => ({
    lines: [], linesStart: 0, size: 0, loading: false, error: null, tickTime: null,
    paused: false, setPaused: () => undefined, clear: () => undefined,
    hasMore: false, loadingOlder: false, loadOlder: async () => 0, prependGen: 0,
  }),
}));

const { MobileFocusView } = await import("./MobileFocusView");
const { MobileSeatCard } = await import("./MobileSeatCard");
const { createMobileNav, MobileNavContext } = await import("./mobileNav");
const { fakeHistory } = await import("./mobileNavTestHistory");
const { resetOrchestratorSeatCacheForTests } = await import("../orchestrator/useOrchestratorSeat");
const { resetOrchestratorIncumbentCacheForTests } = await import("../orchestrator/useOrchestratorIncumbent");

interface SeatAnswer { seat: unknown; pending: unknown; exists: boolean }
interface Recorded { url: string; method: string; body: Record<string, unknown> }

let allowedId: string | null;
let catalogDown: boolean;
let seatAnswer: SeatAnswer;
let incumbentAnswer: Record<string, unknown>;
let postRotate: (body: Record<string, unknown>) => Promise<Response>;
const requests: Recorded[] = [];
const realFetch = globalThis.fetch;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/* `GET /api/accounts`, which answers both the launch module's catalog and the
   seat sheet's own read — the plan comes only from the latter (README §4.5:
   account · plan belongs in the sheet). */
const accounts = {
  claude: {
    active: "primary",
    accounts: [
      { id: "primary", label: "primary", authPresent: true },
      { id: "spare", label: "spare", authPresent: true, auth: { state: "ok", plan: "max" } },
    ],
  },
  codex: { active: "codex-primary", accounts: [{ id: "codex-primary", label: "codex-primary", authPresent: true }] },
};

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  requests.push({ url, method, body });
  if (url.startsWith("/api/orchestrator/rotate") && method === "POST") return postRotate(body);
  if (url.startsWith("/api/orchestrator/seat/status")) return json(incumbentAnswer);
  if (url.startsWith("/api/orchestrator/seat")) return json(seatAnswer);
  if (url.startsWith("/api/account-project-bindings?")) {
    const id = catalogDown ? "other" : allowedId;
    const policy = { restricted: !!id, allowed: id ? [{ accountId: id }] : [] };
    return json({ engines: { claude: policy, codex: policy } });
  }
  if (url.startsWith("/api/accounts")) return catalogDown ? json({}, 500) : json(accounts);
  return json({});
}) as typeof fetch;

const roots = new Set<Root>();
afterAll(() => {
  mock.module("@/hooks/useRuntime", () => actualRuntimeHooks);
  mock.module("@/hooks/useLogTail", () => actualLogTail);
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  resetOrchestratorSeatCacheForTests();
  resetOrchestratorIncumbentCacheForTests();
  nav = createMobileNav(navHost());
  allowedId = null;
  catalogDown = false;
  requests.length = 0;
  seatAnswer = { seat: seat(), pending: null, exists: true };
  incumbentAnswer = incumbent();
  postRotate = async () => json({
    ok: true, accepted: true, state: "accepted", conversationId: "conv_successor", launchId: "launch-b",
    transport: "structured", initialMessage: "pending", seat: seat({ conversationId: "conv_successor", path: "/successor.jsonl", predecessorConversationId: "conv_orchestrator" }),
  }, 202);
});
afterEach(() => {
  for (const root of roots) flushSync(() => root.unmount());
  roots.clear();
  dom.document.body.replaceChildren();
  dom.sessionStorage.clear();
  dom.localStorage.clear();
});

function conversation(over: Partial<FileEntry>): FileEntry {
  return {
    path: "/other.jsonl", root: "claude-projects", name: "other.jsonl", project: "atlas", title: "Some other work",
    engine: "claude", kind: "session", fmt: "claude", parent: null, mtime: 100, size: 1, activity: "live",
    proc: "running", pid: 3, conversationId: "conv_other", model: "sonnet", cwd: "/repo/atlas", projectRoot: "/repo/atlas",
    pendingQuestion: null, waitingInput: null,
    ...over,
  } as FileEntry;
}

const orchestrator = conversation({
  path: "/orchestrator.jsonl", name: "orchestrator.jsonl", title: "Run the Atlas board",
  conversationId: "conv_orchestrator", model: "opus", mtime: 10,
});
const successor = conversation({
  path: "/successor.jsonl", name: "successor.jsonl", title: "Run the Atlas board (successor)",
  conversationId: "conv_successor", model: "opus", mtime: 200, pid: 9,
});

function seat(over: Record<string, unknown> = {}) {
  return {
    project: "atlas", seatEpoch: 4, conversationId: "conv_orchestrator", path: "/orchestrator.jsonl",
    mandate: "You run the Atlas board.", promptVersion: 3, predecessorConversationId: "conv_predecessor", state: "active",
    intent: { clientRequestId: "seatreq-0001", mode: "spawn", launchId: "launch-0001", error: null },
    designatedAt: "2100-01-02T11:00:00.000Z", activatedAt: "2100-01-02T11:00:02.000Z",
    ...over,
  };
}

/** `GET /api/orchestrator/seat/status`: the incumbent as the server reads it. */
function incumbent(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    project: "atlas", designated: true, conversationId: "conv_orchestrator", predecessorConversationId: "conv_predecessor",
    engine: "claude", model: "opus", effort: "high", accountId: "spare", cwd: "/repo/atlas/worktrees/board",
    transcriptPath: "/orchestrator.jsonl",
    liveness: { lifecycle: "running", hostState: "alive", silentForMs: 0 },
    context: { tokens: 24_000, limit: 100_000, percent: 24, estimated: false, basis: "provider-reported usage" },
    transcriptFacts: { bytes: 4_096, messageCount: 12, toolCount: 3, compactionCount: 0 },
    rotation: { recommended: false, level: "none", reasons: [], thresholdUnknown: false },
    ...over,
  };
}

/*
 * The phone leaf that hosts the seat card. It sits in its own slot ahead of
 * the leaf, exactly as `ProjectDashboard` mounts it above the board and above
 * the catalog, and a tap on a live seat pins the conversation the screen below
 * shows. Every claim here is about the card and the sheet it opens.
 */
function Leaf({ files, nav }: { files: FileEntry[]; nav: ReturnType<typeof createMobileNav> }) {
  const [focus, setFocus] = useState<string | null>(null);
  return (
    <MobileNavContext.Provider value={nav}>
      <div data-testid="mobile-orchestrator-slot">
        <MobileSeatCard project="atlas" projectName="atlas" files={files} now={NOW} onOpenConversation={(file) => setFocus(file.path)} />
      </div>
      <MobileFocusView
        project="atlas"
        projectName="atlas"
        groups={[]}
        manual={files}
        files={files}
        flows={[]}
        pipelines={[]}
        tasks={[]}
        drafts={[]}
        loaded
        focus={focus}
        onSelect={(file) => setFocus(file.path)}
        onClose={() => undefined}
        onDraftClose={() => undefined}
        onDraftSpawned={() => undefined}
      />
    </MobileNavContext.Provider>
  );
}

/** The board's own clock, frozen. */
const NOW = Date.parse("2100-01-02T12:00:00.000Z") / 1000;

/* A fake history per mount: the navigation store says which sheet is open
   (§3.3), so an open sheet is never inherited by the next test. */
function navHost() {
  return fakeHistory("http://localhost/").host;
}

let nav = createMobileNav(navHost());
const view = (files: FileEntry[]) => <Leaf files={files} nav={nav} />;

async function settle(root: Root, element: React.ReactElement, rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync(() => root.render(element));
  }
}

async function mount(files: FileEntry[]): Promise<{ host: HTMLElement; root: Root; rerender: (next: FileEntry[]) => Promise<void> }> {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  flushSync(() => root.render(view(files)));
  await settle(root, view(files));
  return {
    host: host as unknown as HTMLElement,
    root,
    rerender: async (next: FileEntry[]) => {
      flushSync(() => root.render(view(next)));
      await settle(root, view(next), 2);
    },
  };
}

/* A controlled field, typed through its own React props — see the #979 suite. */
function type(field: HTMLTextAreaElement, value: string): void {
  const key = Object.keys(field).find((name) => name.startsWith("__reactProps$"))!;
  const props = (field as unknown as Record<string, { onChange(event: unknown): void }>)[key]!;
  field.value = value;
  flushSync(() => props.onChange({ target: field }));
}

const row = (host: HTMLElement) => host.querySelector("[data-mobile2-seat-card]") as HTMLElement;
const openButton = (host: HTMLElement) => host.querySelector("[data-mobile2-seat-open]") as HTMLButtonElement;
const controlsButton = (host: HTMLElement) => host.querySelector("[data-mobile2-seat-controls]") as HTMLButtonElement | null;
const sheet = (host: HTMLElement) => host.querySelector('[data-testid="mobile-orchestrator-sheet"]') as HTMLElement | null;
/* Rotate and the primary are the sheet's FOOTER — outside its body in the
   bottom sheet, inside the form in the draft — so both are looked up on the
   host rather than inside the body. */
const rotateButton = (host: HTMLElement) => host.querySelector("[data-orchestrator-rotate]") as HTMLButtonElement | null;
const confirmButton = (host: HTMLElement) => host.querySelector("[data-orchestrator-confirm]") as HTMLButtonElement;
const rotatePosts = () => requests.filter((request) => request.method === "POST" && request.url.startsWith("/api/orchestrator/rotate"));
const seatPosts = () => requests.filter((request) => request.method === "POST" && request.url === "/api/orchestrator/seat");
const focusedPath = (host: HTMLElement) =>
  host.querySelector('[data-testid="mobile-focused-pane"] [data-link-path]')?.getAttribute("data-link-path") ?? null;

/** Open the sheet from the row's controls entry point, and wait for the
    incumbent read the sheet asks for. */
async function openControls(host: HTMLElement, root: Root, files: FileEntry[]): Promise<HTMLElement> {
  const entry = controlsButton(host);
  expect(entry).not.toBeNull();
  flushSync(() => entry!.click());
  await settle(root, view(files), 4);
  const panel = sheet(host);
  expect(panel).not.toBeNull();
  return panel!;
}

/** Press Rotate and wait out the incumbent re-read the press starts. */
async function openRotate(host: HTMLElement, root: Root, files: FileEntry[]): Promise<void> {
  const rotate = rotateButton(host);
  expect(rotate).not.toBeNull();
  flushSync(() => rotate!.click());
  await settle(root, view(files), 5);
}

test("a live seat's pinned row carries a VISIBLE controls entry point beside the chip, at a phone tap target", async () => {
  const files = [conversation({}), orchestrator];
  const { host } = await mount(files);
  expect(row(host).getAttribute("data-mobile2-seat-state")).toBe("live");
  /* The row's own tap still opens the conversation (#979's decision)… */
  expect(row(host).getAttribute("data-mobile2-seat-tap")).toBe("conversation");

  /* …and the controls are a SECOND, always-rendered target right beside it —
     not a long-press, not a menu, not an overflow that touch never reveals. */
  const entry = controlsButton(host);
  expect(entry).not.toBeNull();
  expect(entry!.className).toContain("h-11");
  expect(entry!.className).toContain("w-11");
  expect(entry!.getAttribute("aria-haspopup")).toBe("dialog");
  const aria = entry!.getAttribute("aria-label") ?? "";
  expect(aria.toLowerCase()).toContain("rotate");
  /* Inside the pinned slot, so it can never scroll away with the chip strip. */
  expect(entry!.closest("[data-mobile2-seat-card]")).toBe(row(host));
  expect(entry!.closest(".overflow-x-auto")).toBeNull();
});

test("the controls sheet names the incumbent the way the desktop header does, shows its mandate, and offers Rotate", async () => {
  const files = [conversation({}), orchestrator];
  const { host, root } = await mount(files);
  const panel = await openControls(host, root, files);

  /* Opened deliberately on a live seat: it stays, it does not hand off. */
  expect(sheet(host)).not.toBeNull();
  expect(panel.getAttribute("data-orchestrator-sheet-state")).toBe("live");

  /* WHO holds the seat: the engine as a filled mark (README §5 — the only
     place on the phone a filled engine circle survives), the model at its
     tier, the account with its PLAN, and how long it has held the seat. */
  const identity = panel.querySelector("[data-orchestrator-incumbent]") as HTMLElement | null;
  expect(identity).not.toBeNull();
  expect(identity!.querySelector("[data-mobile2-seat-engine]")?.getAttribute("data-mobile2-seat-engine")).toBe("claude");
  expect(identity!.textContent).toContain("opus");
  expect(identity!.textContent).toContain("high");
  expect(identity!.textContent).toContain("spare");
  expect(identity!.textContent).toContain("Max plan");
  expect(identity!.querySelector("[data-mobile2-seat-held]")!.textContent).toContain("holding the seat for");
  /* The context meter fills with what REMAINS, and says so in words: 24 % of
     the window used is 76 % left (README §5, P2-4). */
  const context = identity!.querySelector("[data-mobile2-seat-context]") as HTMLElement;
  expect(context.getAttribute("data-mobile2-seat-context")).toBe("76");
  expect(context.textContent).toContain("76% left of 100K");
  expect(context.querySelector("[data-mobile2-meter]")!.getAttribute("aria-valuenow")).toBe("76");
  /* The handoff lineage, as a row that opens it. */
  const predecessor = panel.querySelector('[data-orchestrator-predecessor="conv_predecessor"]') as HTMLElement;
  expect(predecessor).not.toBeNull();
  expect(predecessor.textContent).toContain("Predecessor");
  expect(predecessor.textContent).toContain("open");

  /* The mandate the seat is running under is readable here, not only from a
     rotate draft that edits it: a heading that names the version, and a faded
     preview of the text under it (README §4.5). */
  const mandateView = panel.querySelector("[data-orchestrator-mandate-view]") as HTMLElement | null;
  expect(mandateView).not.toBeNull();
  expect(mandateView!.getAttribute("data-orchestrator-mandate-view")).toBe("preview");
  expect(mandateView!.textContent).toContain("You run the Atlas board.");
  /* Based on v3, and behind: the heading says both (#1452). */
  expect(mandateView!.textContent).toContain(`Mandate v3 — the current default is v${ORCHESTRATOR_PROMPT_VERSION}`);
  /* The preview is three lines until it is asked to be more. */
  const preview = mandateView!.querySelector("[data-orchestrator-mandate-preview]") as HTMLButtonElement;
  expect(preview.firstElementChild!.className).toContain("line-clamp-3");
  flushSync(() => preview.click());
  await settle(root, view(files), 1);
  expect((panel.querySelector("[data-orchestrator-mandate-view]") as HTMLElement).getAttribute("data-orchestrator-mandate-view")).toBe("expanded");

  /* The row that changes those rules says what changing them costs — and it
     opens the same draft Rotate does, because that IS what it takes. */
  const edit = panel.querySelector("[data-orchestrator-edit-mandate]") as HTMLButtonElement;
  expect(edit.className).toContain("min-h-11");
  expect(edit.textContent).toContain("Edit the mandate");
  expect(edit.textContent).toContain("replaces the orchestrator");
  expect(panel.textContent).toContain("Changing the mandate, model or account means a successor takes the seat.");
  /* Nothing about the host: the checkout is behind ⋯ › Details & host
     (README §10 P2-12), so the seat sheet has no working-dir row. */
  expect(panel.textContent).not.toContain("/repo/atlas/worktrees/board");

  /* Rotate: a labelled 44px control, and only a control — nothing rotates
     until the draft it opens is confirmed. */
  const rotate = rotateButton(host);
  expect(rotate).not.toBeNull();
  expect(rotate!.className).toContain("min-h-11");
  expect(rotate!.textContent).toContain("Rotate");
  expect(rotatePosts()).toHaveLength(0);
  /* The conversation stays one tap away as the footer's primary action. */
  expect(confirmButton(host).textContent).toContain("Open conversation");
});

/** The rotate draft's mandate line: one 44px press opens the diff and the editor (#2942). */
function foldButton(panel: HTMLElement): HTMLButtonElement {
  return panel.querySelector("[data-orchestrator-mandate-fold]") as HTMLButtonElement;
}

function lineCounts(oldText: string, newText: string): string {
  const rows = diffTextLines(oldText, newText);
  return `+${rows.filter((row) => row.t === "+").length} −${rows.filter((row) => row.t === "-").length}`;
}

test("Rotate opens the seat's configuration prefilled from the incumbent, and the draft is the SAME shape the desktop has", async () => {
  const files = [conversation({}), orchestrator];
  const { host, root } = await mount(files);
  await openControls(host, root, files);
  await openRotate(host, root, files);

  const panel = sheet(host)!;
  expect(panel.getAttribute("data-orchestrator-sheet-mode")).toBe("rotate");
  const draft = panel.querySelector('[data-orchestrator-draft="rotate"]');
  expect(draft).not.toBeNull();
  /* The seat is based on v3, so the successor starts from the CURRENT default.
     The section is ONE collapsed line, 44px tall, naming both versions and the
     lines that differ; the incumbent's own text is one 44px tap away (#1452).
     The server composes the handoff either way. */
  const counts = lineCounts("You run the Atlas board.", ORCHESTRATOR_SYSTEM_PROMPT);
  const fold = foldButton(panel);
  expect(fold.textContent).toBe(`Mandate v3 → v${ORCHESTRATOR_PROMPT_VERSION} · lines: ${counts}`);
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  expect(fold.className).toContain("min-h-11");
  expect(panel.querySelector("[data-orchestrator-mandate]")).toBeNull();
  expect(panel.querySelector("[data-orchestrator-mandate-diff]")).toBeNull();
  expect(panel.querySelector("[data-orchestrator-mandate-kind]")).toBeNull();
  expect(panel.querySelector("[data-orchestrator-mandate-stale]")!.textContent).toBe("Keep the incumbent's mandate (based on v3)");
  const keep = panel.querySelector("[data-orchestrator-keep-incumbent]") as HTMLButtonElement;
  expect(keep.className).toContain("min-h-11");
  /* Pressing the line opens the diff, then the text box under it; a second press closes both. */
  flushSync(() => fold.click());
  expect(fold.getAttribute("aria-expanded")).toBe("true");
  const diff = panel.querySelector("[data-orchestrator-mandate-diff]") as HTMLElement;
  const mandate = panel.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement;
  expect(mandate.value).toBe(ORCHESTRATOR_SYSTEM_PROMPT);
  expect(diff.compareDocumentPosition(mandate) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(diff.querySelectorAll('[data-orchestrator-mandate-diff-line="+"]')).toHaveLength(Number(counts.match(/\+(\d+)/)![1]));
  expect(diff.querySelectorAll('[data-orchestrator-mandate-diff-line="-"]')).toHaveLength(Number(counts.match(/−(\d+)/)![1]));
  flushSync(() => fold.click());
  expect(panel.querySelector("[data-orchestrator-mandate]")).toBeNull();
  flushSync(() => keep.click());
  await settle(root, view(files), 2);
  expect(foldButton(panel).textContent).toBe(`Mandate unchanged (v3; the current default is v${ORCHESTRATOR_PROMPT_VERSION}) (edit)`);
  expect(foldButton(panel).getAttribute("aria-expanded")).toBe("false");
  expect(panel.querySelector("[data-orchestrator-keep-incumbent]")).toBeNull();
  const restore = panel.querySelector("[data-orchestrator-restore-default]") as HTMLButtonElement;
  expect(restore.textContent).toContain("Restore default");
  expect(restore.className).toContain("min-h-11");
  /* Unchanged: «(edit)» reaches the editor alone, with no diff to show. */
  flushSync(() => foldButton(panel).click());
  expect(panel.querySelector("[data-orchestrator-mandate-diff]")).toBeNull();
  expect((panel.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement).value).toBe("You run the Atlas board.");
  flushSync(() => restore.click());
  await settle(root, view(files), 2);
  expect(foldButton(panel).textContent).toBe(`Mandate v3 → v${ORCHESTRATOR_PROMPT_VERSION} · lines: ${counts}`);
  expect(panel.querySelector("[data-orchestrator-keep-incumbent]")).not.toBeNull();
  expect(panel.textContent).toContain("Replace this project's orchestrator");
  /* The shared launch module: engine radios, the account the incumbent runs
     under, and the 44px floor applied from outside it. */
  const engines = [...panel.querySelector('[role="radiogroup"]')!.querySelectorAll('[role="radio"]')].map((node) => node.textContent);
  expect(engines).toEqual(["Claude", "Codex"]);
  const account = panel.querySelector('[role="radiogroup"][aria-label*="Claude"] [role="radio"][aria-checked="true"]');
  expect(account).not.toBeNull();
  expect(account!.getAttribute("data-launch-account")).toBe("spare");
  const model = panel.querySelector('select[aria-label="Agent model"]') as HTMLSelectElement;
  expect(model.value).toBe("opus");
  expect(panel.querySelector('[role="radiogroup"]')!.closest("[class*='min-h-11']")).not.toBeNull();
  /* The successor continues in the predecessor's checkout, and says so. */
  expect(panel.textContent).toContain("/repo/atlas/worktrees/board");
  /* Two ways out, both at the thumb, in the picture's own words — «the footer
     Cancel / Rotate orchestrator» (README §4.5) — and Cancel is the same word
     the create draft's footer carries, so one draft has one way out whichever
     route opened it. The desktop dock keeps its «Keep this one». */
  expect(confirmButton(host).textContent).toContain("Rotate orchestrator");
  expect(confirmButton(host).className).toContain("min-h-11");
  const cancel = panel.querySelector("[data-orchestrator-rotate-cancel]") as HTMLButtonElement;
  expect(cancel).not.toBeNull();
  expect(cancel.textContent).toBe("Cancel");
  expect(cancel.className).toContain("min-h-11");

  /* Cancel: back to the live view, nothing posted. */
  flushSync(() => cancel.click());
  await settle(root, view(files), 2);
  expect(sheet(host)!.getAttribute("data-orchestrator-sheet-mode")).toBe("live");
  expect(rotatePosts()).toHaveLength(0);
});

async function openAccountDraft(rotate: boolean) {
  if (!rotate) {
    seatAnswer = { seat: null, pending: null, exists: true };
    incumbentAnswer = { project: "atlas", designated: false };
  }
  const files = rotate ? [conversation({}), orchestrator] : [conversation({})];
  const { host, root } = await mount(files);
  if (rotate) {
    await openControls(host, root, files);
    await openRotate(host, root, files);
  } else {
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-mobile2-seat-invitation]")!.click());
    await settle(root, view(files), 4);
  }
  return { host, root, files };
}

for (const rotate of [false, true]) {
  for (const remedy of ["sign in", "add account"]) {
    test(`open phone ${rotate ? "rotation" : "creation"} recovers on the next interval after ${remedy}`, async () => {
      const login = remedy === "sign in";
      allowedId = login ? "primary" : "absent";
      const primary = accounts.claude.accounts[0]!;
      primary.authPresent = !login;
      const interval = window.setInterval;
      const clear = window.clearInterval;
      const timers = new Map<number, () => void>();
      window.setInterval = ((fn: () => void, ms: number) => {
        if (ms !== 4000) return interval.call(window, fn, ms);
        const id = -1 - timers.size;
        timers.set(id, fn);
        return id;
      }) as typeof window.setInterval;
      window.clearInterval = (id) => {
        if (typeof id === "number" && timers.delete(id)) return;
        Reflect.apply(clear, window, [id]);
      };
      try {
        const { host, root, files } = await openAccountDraft(rotate);
        if (!rotate) flushSync(() => host.querySelector<HTMLButtonElement>("[data-orchestrator-runs-on-change]")!.click());
        expect(confirmButton(host).disabled).toBe(true);
        expect(!!host.querySelector("[data-seat-account-warning] button")).toBe(login);
        expect(timers.size).toBe(1);
        primary.authPresent = true;
        allowedId = "primary";
        for (const tick of timers.values()) tick();
        await settle(root, view(files), 4);
        expect(host.querySelector("[data-seat-account-warning]")).toBeNull();
        expect(host.querySelector('[data-launch-account][aria-checked="true"]')?.getAttribute("data-launch-account")).toBe("primary");
        expect(confirmButton(host).disabled).toBe(false);
        expect(timers.size).toBe(0);
      } finally {
        primary.authPresent = true;
        window.setInterval = interval;
        window.clearInterval = clear;
      }
    });
  }

  test(`a phone ${rotate ? "rotation" : "creation"} omits account choices after a catalog failure`, async () => {
    catalogDown = true;
    const { host, root, files } = await openAccountDraft(rotate);
    expect(confirmButton(host).disabled).toBe(false);
    flushSync(() => confirmButton(host).click());
    await settle(root, view(files), 3);
    const posts = rotate ? rotatePosts() : seatPosts();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).not.toHaveProperty("accountId");
    expect(posts[0]!.body).not.toHaveProperty("outsideAccountId");
  });
}

test("confirming a rotation posts to the ROTATE route once — never the seat route, never raw spawn — with the adjusted seat settings", async () => {
  const files = [conversation({}), orchestrator];
  const { host, root } = await mount(files);
  await openControls(host, root, files);
  await openRotate(host, root, files);

  flushSync(() => foldButton(sheet(host)!).click());
  type(sheet(host)!.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement, "You run Atlas now. Talk to me here.");
  /* Adjust a seat setting end to end: the account this seat will run under.
     One tap on its chip picks it. */
  const account = sheet(host)!.querySelector('[role="radiogroup"][aria-label*="Claude"] [data-launch-account="primary"]') as HTMLButtonElement;
  flushSync(() => account.click());

  flushSync(() => confirmButton(host).click());
  await settle(root, view(files), 3);

  const posts = rotatePosts();
  expect(posts).toHaveLength(1);
  expect(seatPosts()).toHaveLength(0);
  expect(requests.some((request) => request.url.includes("/api/spawn"))).toBe(false);
  expect(posts[0]!.body).toMatchObject({ project: "atlas", mandate: "You run Atlas now. Talk to me here.", engine: "claude", model: "opus", effort: "high", accountId: "primary" });
  expect(String(posts[0]!.body.clientRequestId)).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
  /* No cwd: the server continues the successor in the predecessor's checkout. */
  expect(posts[0]!.body.cwd).toBeUndefined();
});

/* A Turbo-applied tier would otherwise become the successor's explicit choice;
   untouched, the rotate route's own inheritance decides the successor's tier. */
test("an untouched phone rotate draft on a Codex seat sends no speed, and says the tier is inherited", async () => {
  incumbentAnswer = incumbent({ engine: "codex", model: "gpt-6.1-sol", accountId: "codex-primary" });
  const codexSeat = { ...orchestrator, engine: "codex", model: "gpt-6.1-sol", serviceTier: "ultrafast", fast: true } as FileEntry;
  const files = [conversation({}), codexSeat];
  const { host, root } = await mount(files);
  await openControls(host, root, files);
  await openRotate(host, root, files);
  const speed = sheet(host)!.querySelector('select[aria-label="Codex speed mode"]') as HTMLSelectElement;
  expect(speed.value).toBe("");
  expect(speed.selectedOptions[0]?.textContent).toBe(translate("en", "draft.speedInherited"));
  flushSync(() => confirmButton(host).click());
  await settle(root, view(files), 3);
  const posts = rotatePosts();
  expect(posts).toHaveLength(1);
  expect(posts[0]!.body).toMatchObject({ engine: "codex", model: "gpt-6.1-sol" });
  expect("fast" in posts[0]!.body).toBe(false);
  expect("serviceTier" in posts[0]!.body).toBe(false);
});

test("a double tap rotates ONCE, and a retry after a lost reply replays the SAME key instead of rotating twice", async () => {
  postRotate = async () => {
    throw new Error("network down");
  };
  const files = [conversation({}), orchestrator];
  const { host, root } = await mount(files);
  await openControls(host, root, files);
  await openRotate(host, root, files);

  flushSync(() => {
    confirmButton(host).click();
    confirmButton(host).click();
  });
  await settle(root, view(files), 3);
  expect(rotatePosts()).toHaveLength(1);
  /* The reply was lost, so a successor may already exist: the draft says so
     and stays open over the incumbent, which is still on the seat. */
  expect(sheet(host)!.getAttribute("data-orchestrator-sheet-mode")).toBe("rotate");
  expect(sheet(host)!.querySelector("[data-orchestrator-intent-error]")!.textContent).toContain("replays the same request");
  expect(row(host).getAttribute("data-mobile2-seat-state")).toBe("live");

  postRotate = async () => json({ ok: true, replayed: true, conversationId: "conv_successor", seat: seat({ conversationId: "conv_successor", path: "/successor.jsonl" }) });
  flushSync(() => confirmButton(host).click());
  await settle(root, view(files), 3);
  const posts = rotatePosts();
  expect(posts).toHaveLength(2);
  expect(posts[1]!.body.clientRequestId).toBe(posts[0]!.body.clientRequestId);
});

test("a rotation the server refused surfaces in the draft with retry, and the retry carries a FRESH key", async () => {
  postRotate = async () => json({ error: "no orchestrator is designated for this project", code: "no_incumbent" }, 409);
  const files = [conversation({}), orchestrator];
  const { host, root } = await mount(files);
  await openControls(host, root, files);
  await openRotate(host, root, files);

  flushSync(() => confirmButton(host).click());
  await settle(root, view(files), 3);
  expect(sheet(host)!.querySelector("[data-orchestrator-intent-error]")!.textContent).toContain("no orchestrator is designated");
  /* The incumbent's conversation was never taken away by the failure. */
  expect(row(host).getAttribute("data-mobile2-seat-state")).toBe("live");
  expect(row(host).getAttribute("data-mobile2-seat-tap")).toBe("conversation");

  postRotate = async () => json({ ok: true, conversationId: "conv_successor", launchId: "launch-b", seat: seat({ conversationId: "conv_successor", path: "/successor.jsonl" }) }, 202);
  flushSync(() => confirmButton(host).click());
  await settle(root, view(files), 3);
  const posts = rotatePosts();
  expect(posts).toHaveLength(2);
  expect(posts[1]!.body.clientRequestId).not.toBe(posts[0]!.body.clientRequestId);
});

test("a landed rotation hands the phone off into the SUCCESSOR's conversation, with the composer", async () => {
  const files = [conversation({}), orchestrator, successor];
  const { host, root } = await mount(files);
  /* Default focus is the newest conversation; the incumbent is the seat. */
  expect(row(host).getAttribute("data-mobile2-seat-state")).toBe("live");
  await openControls(host, root, files);
  await openRotate(host, root, files);

  postRotate = async () => {
    /* The rotation landed: the next seat read reports the successor. */
    seatAnswer = { seat: seat({ conversationId: "conv_successor", path: "/successor.jsonl", predecessorConversationId: "conv_orchestrator", seatEpoch: 5 }), pending: null, exists: true };
    incumbentAnswer = incumbent({ conversationId: "conv_successor", transcriptPath: "/successor.jsonl", predecessorConversationId: "conv_orchestrator" });
    return json({ ok: true, accepted: true, state: "accepted", conversationId: "conv_successor", launchId: "launch-b", transport: "structured", initialMessage: "pending" }, 202);
  };
  flushSync(() => confirmButton(host).click());
  await settle(root, view(files), 6);

  /* The draft is gone with the incumbent it was replacing, and the phone is IN
     the successor's conversation — the standard focus view, composer included. */
  expect(sheet(host)).toBeNull();
  expect(focusedPath(host)).toBe("/successor.jsonl");
  expect(host.querySelector('[data-testid="bounded-mobile-composer"]')).not.toBeNull();
  expect(row(host).getAttribute("data-mobile2-seat-state")).toBe("live");
  expect(rotatePosts()).toHaveLength(1);
});

test("a seat whose transcript is not in view still reaches Rotate from the sheet — rotation is the way forward for a gone host", async () => {
  /* No file answers for the seat: the row's tap opens the sheet itself. */
  seatAnswer = { seat: seat({ conversationId: "conv_missing", path: "/missing.jsonl" }), pending: null, exists: true };
  incumbentAnswer = incumbent({ conversationId: "conv_missing", transcriptPath: "/missing.jsonl" });
  const files = [conversation({}), orchestrator];
  const { host, root } = await mount(files);
  expect(row(host).getAttribute("data-mobile2-seat-tap")).toBe("sheet");
  flushSync(() => openButton(host).click());
  await settle(root, view(files), 4);
  expect(sheet(host)).not.toBeNull();
  expect(rotateButton(host)).not.toBeNull();
  await openRotate(host, root, files);
  expect(sheet(host)!.querySelector('[data-orchestrator-draft="rotate"]')).not.toBeNull();
  /* A v3 seat, so the draft starts from the current default (#1452). */
  flushSync(() => foldButton(sheet(host)!).click());
  expect((sheet(host)!.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement).value).toBe(ORCHESTRATOR_SYSTEM_PROMPT);
});

test("Rotate over a seat on the CURRENT default says the mandate is unchanged and offers nothing to keep or diff (#1452, #2942)", async () => {
  seatAnswer = { seat: seat({ mandate: "You run the Atlas board, my way.", promptVersion: ORCHESTRATOR_PROMPT_VERSION }), pending: null, exists: true };
  const files = [conversation({}), orchestrator];
  const { host, root } = await mount(files);
  await openControls(host, root, files);
  const mandateView = sheet(host)!.querySelector("[data-orchestrator-mandate-view]") as HTMLElement;
  expect(mandateView.textContent).toContain(`Mandate v${ORCHESTRATOR_PROMPT_VERSION} —`);
  expect(mandateView.textContent).not.toContain("default v");
  await openRotate(host, root, files);

  const panel = sheet(host)!;
  expect(foldButton(panel).textContent).toBe(`Mandate unchanged (v${ORCHESTRATOR_PROMPT_VERSION}) (edit)`);
  expect(foldButton(panel).querySelector("svg")).toBeNull();
  expect(panel.querySelector("[data-orchestrator-mandate]")).toBeNull();
  expect(panel.querySelector("[data-orchestrator-mandate-stale]")).toBeNull();
  expect(panel.querySelector("[data-orchestrator-keep-incumbent]")).toBeNull();
  expect(panel.querySelector("[data-orchestrator-restore-default]")).toBeNull();
  flushSync(() => foldButton(panel).click());
  expect((panel.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement).value).toBe("You run the Atlas board, my way.");
  expect(panel.querySelector("[data-orchestrator-mandate-diff]")).toBeNull();
});

/* A minimal visualViewport stand-in — happy-dom has none, and the keyboard is
   the only thing that shrinks it (#983's signal, `useKeyboardInset`). */
function makeVisualViewport(height: number) {
  const listeners = new Set<() => void>();
  return {
    height, scale: 1, offsetTop: 0,
    addEventListener(type: string, cb: () => void) { if (type === "resize") listeners.add(cb); },
    removeEventListener(type: string, cb: () => void) { if (type === "resize") listeners.delete(cb); },
    resizeTo(next: number) {
      this.height = next;
      for (const cb of [...listeners]) cb();
    },
  };
}

test("the rotate draft stays operable with the keyboard open: the sheet pads the inset, the mandate is revealed once, the confirm survives", async () => {
  const vv = makeVisualViewport(844);
  (dom as unknown as Record<string, unknown>).visualViewport = vv;
  (globalThis as Record<string, unknown>).visualViewport = vv;
  try {
    const files = [conversation({}), orchestrator];
    const { host, root } = await mount(files);
    await openControls(host, root, files);
    await openRotate(host, root, files);

    /* The section opens on a press; the reveal then takes the EDITOR's label
       row to the scroller top, never the section's top (the diff above may be
       thousands of pixels tall). */
    flushSync(() => foldButton(sheet(host)!).click());
    const field = sheet(host)!.querySelector("[data-orchestrator-mandate]") as HTMLTextAreaElement;
    const block = field.parentElement as HTMLElement & { scrollIntoView: (options?: unknown) => void };
    const reveals: unknown[] = [];
    block.scrollIntoView = (options?: unknown) => { reveals.push(options); };
    expect(block.querySelector("label")?.textContent).toBe("Mandate");
    expect(block.querySelector("[data-orchestrator-mandate-diff]")).toBeNull();

    flushSync(() => field.focus());
    await settle(root, view(files), 2);
    expect(reveals).toHaveLength(0);

    /* The keyboard opens under the focused field (#983's signal). */
    flushSync(() => vv.resizeTo(508));
    await settle(root, view(files), 2);
    expect(reveals).toEqual([{ block: "start" }]);
    /* The full-height surface yields the keyboard's share, so the confirm at
       the thumb is above it rather than behind it. */
    const surface = sheet(host)!.parentElement as HTMLElement;
    expect(surface.style.paddingBottom).toBe("336px");
    expect(confirmButton(host)).not.toBeNull();
    expect(confirmButton(host).textContent).toContain("Rotate orchestrator");

    flushSync(() => vv.resizeTo(468));
    await settle(root, view(files), 2);
    expect(reveals).toHaveLength(1);
  } finally {
    delete (dom as unknown as Record<string, unknown>).visualViewport;
    delete (globalThis as Record<string, unknown>).visualViewport;
  }
});

test("each surface respects the inset that can hide it: the bottom sheet the home indicator, the draft both ends", async () => {
  const files = [conversation({}), orchestrator];
  const { host, root } = await mount(files);
  await openControls(host, root, files);
  /* A bottom sheet has no notch to clear — it starts partway down the screen —
     but its footer sits on the home indicator, so that inset is its own. */
  const bottom = host.querySelector('[data-mobile2-sheet="seat"]') as HTMLElement;
  expect(bottom.className).toContain("env(safe-area-inset-bottom)");
  expect(bottom.className).toContain("max-h-[88%]");

  /* The draft owns the whole viewport, so both ends are its problem. */
  await openRotate(host, root, files);
  const draft = host.querySelector('[data-mobile2-sheet="rotate"]')!.parentElement as HTMLElement;
  expect(draft.className).toContain("fixed inset-0");
  expect(draft.className).toContain("pb-[env(safe-area-inset-bottom)]");
  expect(draft.className).toContain("pt-[env(safe-area-inset-top)]");
});
