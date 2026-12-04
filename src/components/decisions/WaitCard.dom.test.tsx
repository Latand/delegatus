import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

import { installActEnv } from "@/test-helpers/actEnv";
import type { SecretRequestView } from "@/lib/secretRequests/view";

/*
 * «Needs you» holds the forms that wait for an answer (operator, 2026-12-04):
 * a decision keeps its questions, and a secret request stands in two lines,
 * what it asks the secret for over the project, until the operator opens it
 * into its entry form. Nothing in the column hides a card.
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
const { setLocale, translate } = await import("@/lib/i18n");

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
let posts: unknown[];
const realFetch = globalThis.fetch;

beforeEach(() => {
  setLocale("en");
  secrets = [secret("a", "The payment key\nfor refunds on the test shop"), secret("b", "The bot token")];
  posts = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== "GET") posts.push({ url, body: init.body });
    return Response.json({ project: "*", decisions: [FORM], secretRequests: secrets });
  }) as unknown as typeof fetch;
});
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  dom.document.body.innerHTML = "";
  globalThis.fetch = realFetch;
});

async function render(touch = false) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<DecisionOriginProvider value={{ projectName: (project) => ({ shop: "shop-web" })[project] ?? project }}>
      <LegatusColumn project={null} tab="decisions" onTab={() => {}} count={3} touch={touch} />
    </DecisionOriginProvider>);
  });
  await settle();
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
const click = async (element: Element | null | undefined) => { expect(element).toBeTruthy(); await act(async () => { (element as HTMLElement).click(); }); await settle(); };
const secretCard = (request: SecretRequestView) => host.querySelector(`[data-decision-row="${request.id}"]`)?.closest<HTMLElement>("[data-wait-card]") ?? null;
const listed = () => Number(host.querySelector("[data-decision-list]")!.getAttribute("data-decision-list"));

for (const touch of [false, true]) test(`${touch ? "phone" : "desktop"}: the column lists the form and both requests, each request in two lines with nothing to hide it`, async () => {
  await render(touch);
  expect(listed()).toBe(3);
  /* The form keeps its question, open. */
  expect(host.querySelector(`[data-decision-review="${FORM.id}"]`)!.textContent).toContain("Which instalment provider?");
  for (const request of secrets) {
    const card = secretCard(request)!;
    expect(card).not.toBeNull();
    expect(card.querySelector("[data-wait-reason]")!.textContent).toBe(translate("en", "secretRequest.titleFor", { target: request.purpose.split("\n")[0]! }));
    expect(card.querySelector("[data-wait-project]")!.textContent).toBe("shop-web");
    for (const raw of ["PAYMENTS_KEY", ".env", "for refunds on the test shop"]) expect(card.textContent).not.toContain(raw);
    /* A whole-row press target, 44 px tall on any pointer. */
    expect(card.querySelector("[data-wait-details]")!.className).toContain("min-h-11");
  }
  expect(host.querySelector("[data-wait-dismiss]")).toBeNull();
  expect(host.querySelector("[data-wait-undo]")).toBeNull();
  expect(posts).toEqual([]);
});

test("a request opens into its entry form on one press and folds back, and the form beside it keeps its row", async () => {
  await render();
  await click(secretCard(secrets[0]!)!.querySelector("[data-wait-details]"));
  expect(host.querySelector(`[data-secret-request="${secrets[0]!.id}"] input[type="password"]`)).not.toBeNull();
  /* The other request stays short; the form folds to its row and keeps its place. */
  expect(secretCard(secrets[1]!)).not.toBeNull();
  expect(host.querySelector(`[data-decision-row="${FORM.id}"]`)).not.toBeNull();
  await click(host.querySelector(`[data-secret-request="${secrets[0]!.id}"] [data-decision-collapse]`));
  expect(host.querySelector(`[data-secret-request="${secrets[0]!.id}"]`)).toBeNull();
  expect(secretCard(secrets[0]!)).not.toBeNull();
  expect(posts).toEqual([]);
});

test("a link that names a request opens its entry form at once", async () => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<DecisionList project="shop" focus={{ reviewId: secrets[1]!.id, nonce: 1 }} />); });
  await settle();
  expect(host.querySelector(`[data-secret-request="${secrets[1]!.id}"] input`)).not.toBeNull();
  expect(secretCard(secrets[0]!)).not.toBeNull();
});
