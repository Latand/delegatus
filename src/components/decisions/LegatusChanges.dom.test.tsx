import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

import { installActEnv } from "@/test-helpers/actEnv";

/* What Legatus changed, and the one tap that puts it back, against a fetch that answers as the two routes do. */

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
installActEnv();
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, Element: dom.Element,
  MouseEvent: dom.MouseEvent, Event: dom.Event, CustomEvent: dom.CustomEvent, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  matchMedia: (query: string) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {} }),
});

const { LegatusChanges } = await import("./LegatusChanges");
const { DecisionOriginProvider } = await import("./decisionOrigin");
type Change = import("@/lib/orchestrator/legatusChanges").LegatusChangeView;

const id = (n: number) => `chg_${n.toString(16).padStart(40, "0")}`;
const change = (n: number, over: Partial<Change> = {}): Change => ({ projects: over.project === null ? [] : ["repo-alpha"],
  id: id(n), at: `2026-12-${String(n).padStart(2, "0")}T09:30:00.000Z`, author: "legatus", phase: "accepted", project: "repo-alpha", tool: "update_task", action: null,
  subject: { kind: "task", id: `task-${n}` }, reason: `Reason ${n}`, before: { text: `Old ${n}` }, after: { text: `New ${n}\nmore` }, outcome: null, undo: "ready", undoneAt: null, undoneBy: null, ...over,
});

const originalFetch = globalThis.fetch;
let root: Root | null = null;
let pages: Record<string, { changes: Change[]; next: string | null }> = {};
let undo: (id: string) => Response | Promise<Response>;
const calls: string[] = [];
beforeEach(() => {
  calls.length = 0;
  undo = () => Response.json({ error: "no" }, { status: 500 });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (url.pathname.endsWith("/undo")) return undo(url.pathname.split("/").at(-2)!);
    return Response.json(pages[url.searchParams.get("after") ?? ""]);
  }) as unknown as typeof fetch;
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  globalThis.fetch = originalFetch;
  document.body.replaceChildren();
});
async function render(): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host);
    root.render(<DecisionOriginProvider value={{ projectName: project => project === "repo-alpha" ? "Alpha" : project }}><LegatusChanges clock={() => Date.parse("2026-12-24T12:00:00.000Z")} /></DecisionOriginProvider>);
  });
  return host;
}
const rowOf = (host: HTMLElement, n: number) => host.querySelector<HTMLElement>(`[data-legatus-change="${id(n)}"]`)!;
const click = (element: Element | null) => act(async () => {
  if (!element) throw new Error("nothing to click");
  element.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as never);
});

test("a change names its author, project, subject and reason, and shows the value on both sides on request", async () => {
  pages = { "": { changes: [change(3), change(2, { project: null, subject: { kind: "account", engine: "codex", accountId: "account-a" }, before: { inUse: true }, after: { inUse: false } })], next: null } };
  const host = await render();
  const row = rowOf(host, 3);
  for (const words of ["Legatus", "Alpha", "Task: New 3", "Reason 3"]) expect(row.textContent).toContain(words);
  expect(row.textContent).not.toContain("Old 3");
  await click(row.querySelector("[data-legatus-values]"));
  expect(row.textContent).toContain("Old 3");
  const account = rowOf(host, 2);
  await click(account.querySelector("[data-legatus-values]"));
  for (const words of ["This installation", "Account: account-a", "In use", "on", "off"]) expect(account.textContent).toContain(words);
});

test("one tap undoes a change; the row says so and offers it no more", async () => {
  pages = { "": { changes: [change(3), change(2, { undo: "none", phase: "unknown" })], next: null } };
  undo = target => Response.json({ change: change(3, { id: target, undo: "undone", undoneAt: "2026-12-24T11:00:00.000Z", undoneBy: "operator" }) });
  const host = await render();
  expect(rowOf(host, 2).querySelector("[data-legatus-undo]")).toBeNull();
  await click(rowOf(host, 3).querySelector("[data-legatus-undo]"));
  expect(calls.filter(call => call.startsWith("POST"))).toEqual([`POST /api/legatus/changes/${id(3)}/undo`]);
  expect(rowOf(host, 3).querySelector('[data-legatus-state="undone"]')).not.toBeNull();
  expect(rowOf(host, 3).querySelector("[data-legatus-undo]")).toBeNull();
});

test("a refused undo says why beside its row and can be tried again", async () => {
  pages = { "": { changes: [change(3)], next: null } };
  undo = () => Response.json({ error: "later", code: "changed_since" }, { status: 409 });
  const host = await render();
  await click(rowOf(host, 3).querySelector("[data-legatus-undo]"));
  const refused = rowOf(host, 3).querySelector("[data-legatus-undo-failed]")!.textContent;
  undo = () => { throw new Error("offline"); };
  await click(rowOf(host, 3).querySelector("[data-legatus-undo]"));
  const failed = rowOf(host, 3).querySelector("[data-legatus-undo-failed]")!.textContent;
  expect(refused).toBeTruthy();
  expect(failed).toBeTruthy();
  expect(failed).not.toBe(refused);
  expect(rowOf(host, 3).querySelector("[data-legatus-undo]")!.hasAttribute("disabled")).toBe(false);
});

test("older changes follow the first page, and an installation with none shows nothing", async () => {
  pages = { "": { changes: [change(3)], next: id(3) }, [id(3)]: { changes: [change(2), change(1)], next: null } };
  const host = await render();
  await click(host.querySelector("[data-legatus-older]"));
  expect([...host.querySelectorAll("[data-legatus-change]")].map(row => row.getAttribute("data-legatus-change"))).toEqual([id(3), id(2), id(1)]);
  expect(host.querySelector("[data-legatus-older]")).toBeNull();
  await act(async () => { root!.unmount(); });
  pages = { "": { changes: [], next: null } };
  expect((await render()).querySelector("[data-legatus-changes]")).toBeNull();
});

test("a mark, a link and an archive read as what they mean, and one change names every project it touched", async () => {
  const mark = { subject: "conversation_a", at: "2026-12-02T09:30:00.000Z" };
  pages = { "": { changes: [
    change(4, { subject: { kind: "attention", keys: ["conversation_a"] }, before: { conversation_a: null }, after: { conversation_a: mark } }),
    change(3, { subject: { kind: "task-link", taskId: "task-1", path: "agent.jsonl", conversationId: "conversation_b" }, before: { link: null }, after: { link: { path: "agent.jsonl", conversationId: "conversation_b" } } }),
    change(2, { project: null, projects: ["repo-alpha", "repo-beta"], subject: { kind: "archive", conversations: [] }, before: { archived: [] }, after: { archived: ["one.jsonl", "two.jsonl"] } }),
  ], next: null } };
  const host = await render();
  // One row shows its values at a time.
  const values = async (n: number) => { await click(rowOf(host, n).querySelector("[data-legatus-values]")); return rowOf(host, n).textContent!; };
  const flag = await values(4), link = await values(3), archive = await values(2);
  expect(flag).toContain("off → on");
  expect(flag).not.toContain("conversation_a");
  expect(link).toContain("conversation_b");
  expect(link).not.toContain("{");
  for (const words of ["Alpha, repo-beta", "0 → 2"]) expect(archive).toContain(words);
});
