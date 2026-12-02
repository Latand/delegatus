import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

import { installActEnv } from "@/test-helpers/actEnv";
import { drawnLaneMovement } from "@/lib/pipelines/laneMovement";
import type { Pipeline } from "@/lib/pipelines/types";
import type { SecretRequestView } from "@/lib/secretRequests/view";

/*
 * The short cards of «Needs you»: a stopped lane and a secret request in two
 * lines, their raw words under «Details», one touch that takes them off the
 * list through the dismissal route, and a short Undo. The forms in the same
 * list keep their questions.
 */

const dom = new Window({ url: "http://localhost/" });
installActEnv();
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, Element: dom.Element,
  HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement, Event: dom.Event, CustomEvent: dom.CustomEvent,
  localStorage: dom.localStorage, getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
});
const { LegatusColumn } = await import("@/components/legatus/LegatusScreen");
const { DecisionOriginProvider } = await import("./decisionOrigin");
const { DecisionList } = await import("./DecisionColumn");
const { NeedsYouWaitRows } = await import("@/components/legatus/NeedsYouWaitRows");
const { receipts } = await import("@/components/mobile/MobileReceipt");
const { overlayDismissals, resetDismissalOverlayForTests, useDismissalOverlay } = await import("@/components/attention/dismissalOverlay");
const { buildNeedsYouQueue } = await import("@/components/attention/attentionQueue");
const { setLocale, translate } = await import("@/lib/i18n");

const RAW = "no allowed codex account has capacity for project shop (allowed codex accounts: main); resetsAt=unknown · Viewer publication: owner; owner lane-a, epoch 1";
const lane = (id: string, title: string, project: string, over: Record<string, unknown> = {}): Pipeline => ({
  id, task: title, taskIds: [], project, state: "needs_decision", stateDetail: RAW, createdAt: "2026-11-25T10:00:00.000Z", closedAt: null, pausedState: null,
  stages: [{ id: "build", kind: "run", effectiveRole: { engine: "codex", roleId: "builder" }, next: null }], cursor: { stageId: "build", state: "pending" },
  runs: [{ stageId: "build", attempts: [{ n: 1, state: "needs_decision", startedAt: "2026-11-25T10:00:00.000Z", completedAt: "2026-11-25T10:05:00.000Z", agentPath: null, error: null, effectiveRole: { engine: "codex" } }] }],
  ...over,
}) as unknown as Pipeline;
const LANES = [lane("lane-a", "Refund from invoice", "shop"), lane("lane-b", "Nightly digest", "bot")];
const secret = (id: string, purpose: string): SecretRequestView => ({
  id: `sr_${id.repeat(32)}`, project: "shop", state: "pending", createdAt: Date.UTC(2026, 10, 25, 19), expiresAt: Date.UTC(2100, 10, 26),
  requester: { title: "Builder", engine: "codex", role: "agent" }, purpose,
  destination: { kind: "env", key: "PAYMENTS_KEY", path: "/workspace/shop/.env", effect: "env-add", git: "ignored" }, destinationRevision: id.repeat(64), format: "token",
});
const FORM = { id: `pr_${"f".repeat(32)}`, title: "Which provider?", project: "shop", taskId: null, createdAt: "2026-11-25T12:00:00.000Z", source: { conversationId: null }, variants: [],
  questions: [{ id: "q", text: "Which instalment provider?", options: [{ label: "The bank", recommended: true }, { label: "The service" }] }] };

let root: Root | undefined;
let host: HTMLElement;
let secrets: SecretRequestView[];
let posts: Array<Record<string, unknown>>;
let answerDismissal: (body: { target: { kind: string }; undo: boolean }) => Response | Promise<Response>;
const realFetch = globalThis.fetch;

beforeEach(() => {
  setLocale("en");
  resetDismissalOverlayForTests();
  receipts.dismiss();
  secrets = [secret("a", "The payment key\nfor refunds on the test shop"), secret("b", "The bot token")];
  posts = [];
  answerDismissal = (body) => Response.json({ ok: true, dismissed: [body.target], alreadyClear: [], changed: [], at: new Date().toISOString(), by: { kind: "operator" }, undo: body.undo });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url === "/api/attention/dismissals") {
      const body = JSON.parse(String(init!.body)) as { target: { kind: string; requestId?: string }; undo: boolean };
      posts.push(body);
      return answerDismissal(body);
    }
    return Response.json({ project: "*", decisions: [FORM], secretRequests: secrets });
  }) as unknown as typeof fetch;
});
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  dom.document.body.innerHTML = "";
  globalThis.fetch = realFetch;
});

const NOW = Date.now() / 1000;
const opened: string[] = [];
/* The Viewer's own read: the polled lanes under the dismissal layer, into the one queue. */
function Column({ touch }: { touch: boolean }) {
  const { pipelines } = useDismissalOverlay([], LANES);
  const entries = buildNeedsYouQueue([], pipelines, NOW, []);
  return <DecisionOriginProvider value={{ projectName: (project) => ({ shop: "shop-web", bot: "tg-bot" })[project] ?? project }}>
    <LegatusColumn project={null} tab="decisions" onTab={() => {}} count={entries.length} touch={touch} waits={{ entries, onOpen: (entry) => opened.push(entry.id) }} />
  </DecisionOriginProvider>;
}
async function render(touch = false) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<Column touch={touch} />); });
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
const click = async (element: Element | null | undefined) => { expect(element).toBeTruthy(); await act(async () => { (element as HTMLElement).click(); }); await settle(); };
const laneCard = (id: string) => host.querySelector<HTMLElement>(`[data-legatus-wait-id="${id}"]`);
const secretCard = (request: SecretRequestView) => host.querySelector(`[data-decision-row="${request.id}"]`)?.closest<HTMLElement>("[data-wait-card]") ?? null;
const listed = () => Number(host.querySelector("[data-decision-list]")!.getAttribute("data-decision-list"));

test("a stopped lane says the project and the reason; the engine's words, the title and the way in stand under Details", async () => {
  await render();
  const card = laneCard("lane-a")!;
  expect(card.querySelector("[data-wait-reason]")!.textContent).toBe(translate("en", "needs.why.limit", { engine: "Codex" }));
  expect(card.querySelector("[data-wait-project]")!.textContent).toBe("shop-web");
  for (const raw of ["resetsAt", "epoch", "Refund from invoice"]) expect(card.textContent).not.toContain(raw);
  const details = card.querySelector("[data-wait-details]")!;
  expect(details.getAttribute("aria-expanded")).toBe("false");
  await click(details);
  expect(details.getAttribute("aria-expanded")).toBe("true");
  expect(card.querySelector("[data-wait-raw]")!.textContent).toBe(RAW);
  await click(card.querySelector("[data-wait-open]"));
  expect(opened.at(-1)).toBe("lane-a");
  expect(posts).toEqual([]);
});

test("a failed launch is the same short card: its error under Details, its own reason in the dismissal", async () => {
  const file = { path: "spawn:launch-1", conversationId: "conversation_launch", project: "shop", title: "Refund worker", mtime: NOW } as never;
  const item = { id: "spawn:launch-1:launch-failed", file, project: "shop", tier: "blocked", since: NOW - 60,
    reason: { kind: "launch", id: "spawn:launch-1:launch-failed", since: NOW - 60, raisedAt: NOW - 60, clocked: true, header: "spawn ENOENT codex", dismissal: null, route: null } } as never;
  const dismissed: unknown[] = [];
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<NeedsYouWaitRows entries={[{ kind: "conversation", id: "spawn:launch-1:launch-failed", item }]} onOpen={(entry) => opened.push(entry.id)} onDismiss={(subject) => dismissed.push(subject)} />); });
  const card = host.querySelector("[data-wait-card]")!;
  expect(card.querySelector("[data-wait-reason]")!.textContent).toBe(translate("en", "needs.why.launch"));
  expect(card.textContent).not.toContain("ENOENT");
  await click(card.querySelector("[data-wait-details]"));
  expect(card.querySelector("[data-wait-raw]")!.textContent).toBe("spawn ENOENT codex");
  await click(card.querySelector("[data-wait-dismiss]"));
  expect(dismissed).toEqual([{ kind: "conversation", conversationId: "conversation_launch", path: "spawn:launch-1", reasonId: "spawn:launch-1:launch-failed", reason: "launch" }]);
});

test("one press takes a stopped lane off the list at once and leaves the lane alone; Undo brings it back", async () => {
  let release: (response: Response) => void = () => {};
  const held = new Promise<Response>((resolve) => { release = resolve; });
  answerDismissal = (body) => body.undo ? Response.json({ ok: true, dismissed: [body.target], alreadyClear: [], changed: [], at: new Date().toISOString(), by: { kind: "operator" }, undo: true }) : held;
  await render();
  expect(listed()).toBe(5);
  const button = laneCard("lane-a")!.querySelector<HTMLElement>("[data-wait-dismiss]")!;
  button.focus();
  await click(button);
  /* The server has not answered: the card is gone, the rest closed up, and the next card holds the focus. */
  expect(laneCard("lane-a")).toBeNull();
  expect(laneCard("lane-b")).not.toBeNull();
  expect(listed()).toBe(4);
  expect((document.activeElement as HTMLElement).closest("[data-legatus-wait-id]")?.getAttribute("data-legatus-wait-id")).toBe("lane-b");
  expect(posts).toEqual([{ target: { kind: "pipeline", pipelineId: "lane-a", laneMovedAt: drawnLaneMovement(LANES[0]!) }, undo: false, surface: "desktop" }]);

  await click(host.querySelector("[data-wait-undo]"));
  expect(laneCard("lane-a")).not.toBeNull();
  /* The undo waits for the first answer, so the two requests never cross. */
  expect(posts).toHaveLength(1);
  release(Response.json({ ok: true, dismissed: [{ kind: "pipeline", pipelineId: "lane-a" }], alreadyClear: [], changed: [], at: new Date().toISOString(), by: { kind: "operator" }, undo: false }));
  await settle();
  expect(posts.map((post) => post.undo)).toEqual([false, true]);
  expect(laneCard("lane-a")).not.toBeNull();
  expect(host.querySelector("[data-wait-said]")).toBeNull();
});

test("a refused or lost dismissal brings the card back and says so without the server's words", async () => {
  for (const refuse of [() => Response.json({ ok: false, error: "private server detail" }, { status: 503 }), () => { throw new Error("private network detail"); }]) {
    answerDismissal = refuse;
    await render();
    await click(laneCard("lane-b")!.querySelector("[data-wait-dismiss]"));
    expect(laneCard("lane-b")).not.toBeNull();
    expect(host.querySelector('[data-wait-said][role="alert"]')!.textContent).toBe(translate("en", "needs.row.failed"));
    await act(async () => root!.unmount());
    root = undefined;
    host.remove();
  }
});

test("a lane that parked again since it was drawn stays on the list", async () => {
  answerDismissal = (body) => Response.json({ ok: true, dismissed: [], alreadyClear: [], changed: [body.target], at: new Date().toISOString(), by: { kind: "operator" }, undo: false });
  await render();
  await click(laneCard("lane-a")!.querySelector("[data-wait-dismiss]"));
  expect(laneCard("lane-a")).not.toBeNull();
  expect(host.querySelector("[data-wait-undo]")).toBeNull();
});

test("a secret request stands short, opens into its entry, and leaves on one press without a decline", async () => {
  await render();
  const card = secretCard(secrets[0]!)!;
  expect(card.querySelector("[data-wait-reason]")!.textContent).toContain("The payment key");
  for (const raw of ["PAYMENTS_KEY", ".env", "for refunds on the test shop"]) expect(card.textContent).not.toContain(raw);
  /* The form beside them keeps its question, open. */
  expect(host.querySelector(`[data-decision-review="${FORM.id}"]`)!.textContent).toContain("Which instalment provider?");

  await click(card.querySelector("[data-wait-details]"));
  expect(host.querySelector(`[data-secret-request="${secrets[0]!.id}"] input[type="password"]`)).not.toBeNull();
  /* Open or short, the same one action is there. */
  await click(host.querySelector(`[data-secret-request="${secrets[0]!.id}"]`)!.parentElement!.querySelector("[data-wait-dismiss]"));
  expect(posts).toEqual([{ target: { kind: "secret-request", requestId: secrets[0]!.id }, undo: false, surface: "desktop" }]);
  expect(host.querySelector(`[data-secret-request="${secrets[0]!.id}"]`)).toBeNull();
  expect(secretCard(secrets[0]!)).toBeNull();
  expect(secretCard(secrets[1]!)).not.toBeNull();
  expect(host.querySelector(`[data-decision-review="${FORM.id}"]`)).not.toBeNull();

  await click(host.querySelector("[data-wait-undo]"));
  expect(secretCard(secrets[0]!)).not.toBeNull();
});

test("a request dismissed elsewhere is off this list too; a link that names it still opens it", async () => {
  secrets = [{ ...secrets[0]!, dismissed: true }, secrets[1]!];
  await render();
  expect(secretCard(secrets[0]!)).toBeNull();
  expect(secretCard(secrets[1]!)).not.toBeNull();
  await act(async () => { root!.render(<DecisionList project="shop" focus={{ reviewId: secrets[0]!.id, nonce: 1 }} />); });
  await settle();
  expect(host.querySelector(`[data-secret-request="${secrets[0]!.id}"] input`)).not.toBeNull();
});

test("on the phone the Undo is the shell's receipt", async () => {
  await render(true);
  await click(laneCard("lane-a")!.querySelector("[data-wait-dismiss]"));
  expect(host.querySelector("[data-wait-said]")).toBeNull();
  expect(receipts.getState()?.inverse?.kind).toBe("undo");
  expect(posts[0]).toMatchObject({ surface: "phone" });
  await act(async () => { receipts.undo(); });
  await settle();
  expect(laneCard("lane-a")).not.toBeNull();
});

test("the queue leaves out what the server marks dismissed, so the counters follow the list", () => {
  const notice = { id: secrets[0]!.id, project: "shop", createdAt: 1, expiresAt: 2, target: "x" };
  expect(buildNeedsYouQueue([], LANES, 1_800_000_000, [], null, [], [], [notice, { ...notice, id: secrets[1]!.id, dismissed: true }]).map((entry) => entry.id)).toEqual(["lane-a", "lane-b", secrets[0]!.id]);
  const dismissed = LANES.map((row) => ({ ...row, dismissedAt: new Date().toISOString() }));
  expect(buildNeedsYouQueue([], overlayDismissals([], dismissed)?.pipelines ?? dismissed, 1_800_000_000, [])).toEqual([]);
});
