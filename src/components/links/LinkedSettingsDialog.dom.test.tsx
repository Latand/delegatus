import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { setLocale, translate, type MessageKey } from "@/lib/i18n";
import { installActEnv } from "@/test-helpers/actEnv";
import { soloReader } from "@/test-helpers/soloReader";

import { LinkedSettingsDialog } from "./LinkedSettingsDialog";
import { MINT_REFUSALS, mintRefusalMessage } from "./mintRefusal";

const dom = new Window();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
});
installActEnv();
soloReader();

const realFetch = globalThis.fetch;
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  globalThis.fetch = realFetch;
  document.body.innerHTML = "";
});

type View = ReturnType<typeof view>;
const view = (check: string, vouches = false, publicUrl: string | null = "https://board.example.test:8443") => ({
  self: { label: "stage", publicUrl, check: publicUrl ? { code: check, at: "2026-09-29T08:00:00.000Z" } : null },
  state: publicUrl ? check : null, entry: { port: 8898, publishable: true, localVouches: vouches }, keyOn: true, tailnetUrl: null,
});
const peer = (over: object = {}) => ({ id: "peer-1", label: "home-pc", url: "https://home.example.test", state: "active", error: null, lastCall: null, ...over });
const grant = (over: object = {}) => ({ id: "grant-1", label: "home-pc", created: 100, requests: 0, today: 3, sevenDays: 41, lastUsed: null, ...over });

type Fixture = {
  mint: { status: number; body: object };
  links: View;
  codes: object[];
  peers: object[];
  grants: object[];
  connect: { status: number; body: object };
  known: { key: string; name: string }[];
};
type Sent = { method: string; url: string; body: unknown };

function serve(mint: { status: number; body: object }, over: Partial<Fixture> = {}) {
  const fixture: Fixture = { mint, links: view("unverified"), codes: [], peers: [], grants: [], connect: { status: 200, body: { peer: peer() } }, known: [], ...over };
  const requests: Sent[] = [];
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);
    requests.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    if (url === "/api/links/codes" && method === "POST") return Response.json(fixture.mint.body, { status: fixture.mint.status });
    if (url === "/api/links/peers" && method === "POST") return Response.json(fixture.connect.body, { status: fixture.connect.status });
    if (url === "/api/links" && method === "POST") return Response.json(fixture.links);
    if (url === "/api/links") return Response.json(fixture.links);
    if (url === "/api/links/codes") return Response.json({ codes: fixture.codes });
    if (url === "/api/links/shared") return Response.json({ shared: { v: 1, all: false, projects: [] }, known: fixture.known, states: [] });
    if (url === "/api/links/peers") return Response.json({ peers: fixture.peers });
    if (url === "/api/links/grants") return Response.json({ grants: fixture.grants });
    return Response.json({ ok: true });
  }) as typeof fetch;
  return Object.assign(calls, { fixture, requests });
}

async function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => { root!.render(<LinkedSettingsDialog onClose={() => {}} />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const click = async (node: Element) => { await act(async () => { node.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event); }); await settle(); };
const byText = (text: string) => [...document.querySelectorAll("button")].find((node) => node.textContent === text) as HTMLElement | undefined;
const byLabel = (key: MessageKey) => document.querySelector(`[aria-label="${translate("en", key)}"]`) as HTMLElement | null;
/* A keydown between the value write and the input event is what makes happy-dom's keystroke reach React's onChange. */
const type = async (input: Element, text: string) => {
  await act(async () => {
    (input as HTMLElement).focus();
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "a", bubbles: true }) as unknown as Event);
    input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
};
const en = (key: MessageKey, params?: Record<string, string | number>) => translate("en", key, params);
const panel = (role: "accept" | "connect") => document.querySelector(`[data-linked-panel="${role}"]`) as HTMLElement;
const roleRadio = (role: "accept" | "connect") => document.querySelector(`[data-linked-role="${role}"]`) as HTMLElement;

async function allow() {
  const button = [...document.querySelectorAll("button")].find((node) => node.textContent === translate("en", "links.allow"));
  expect(button).toBeDefined();
  await act(async () => { button!.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

test("a refused mint says why next to the button", async () => {
  const calls = serve({ status: 409, body: { error: "unverified" } });
  await mount();
  await allow();
  const refusal = document.querySelector("[data-linked-mint-refusal]");
  expect(refusal?.getAttribute("role")).toBe("alert");
  expect(refusal?.getAttribute("data-linked-mint-refusal")).toBe("unverified");
  expect(refusal?.textContent).toBe(translate("en", "links.mint.unverified"));
  expect(document.querySelector("[data-pair-code]")).toBeNull();
  // The mint ran a fresh check, so the saved state is read again.
  expect(calls.filter((call) => call === "GET /api/links").length).toBe(2);
});

test("a refusal from the route, not mintCode, is named too", async () => {
  serve({ status: 403, body: { error: "owner-required" } });
  await mount();
  await allow();
  expect(document.querySelector("[data-linked-mint-refusal]")?.textContent).toBe(translate("en", "links.mint.owner-required"));
});

test("a minted code replaces an earlier refusal", async () => {
  serve({ status: 409, body: { error: "tls-failure" } });
  await mount();
  await allow();
  expect(document.querySelector("[data-linked-mint-refusal]")?.textContent).toBe(translate("en", "links.mint.tls-failure"));
  serve({ status: 200, body: { code: "ABCDEF-GHJKM-NPQRS", expiresAt: Date.now() + 600_000 } });
  await allow();
  expect(document.querySelector("[data-linked-mint-refusal]")).toBeNull();
  expect(document.querySelector("[data-pair-code] code")?.textContent).toBe("ABCDEF-GHJKM-NPQRS");
});

test("every refusal has its own sentence in both languages, and an unknown one is still named", () => {
  for (const refusal of MINT_REFUSALS) {
    for (const locale of ["en", "uk"] as const) {
      const key = `links.mint.${refusal}` as MessageKey;
      expect(translate(locale, key)).not.toBe(key);
    }
  }
  const t = (key: MessageKey, params?: Record<string, string | number>) => translate("uk", key, params);
  expect(mintRefusalMessage(t, "something-new")).toContain("something-new");
});

test("the code field's placeholder does not look like a code", async () => {
  serve({ status: 409, body: { error: "unverified" } });
  await mount();
  const input = document.querySelector(`input[aria-label="${translate("en", "links.peerCode")}"]`);
  const placeholder = input?.getAttribute("placeholder") ?? "";
  expect(placeholder).toBe(translate("en", "links.peerCodePlaceholder"));
  expect(placeholder).not.toMatch(/[0-9A-Z]{5,}-/);
});

test("the role defaults from the saved address, and switching keeps a half-typed form", async () => {
  serve({ status: 200, body: {} });
  await mount();
  expect(roleRadio("accept").getAttribute("aria-checked")).toBe("true");
  expect(roleRadio("connect").getAttribute("aria-checked")).toBe("false");
  expect(panel("accept").hasAttribute("hidden")).toBe(false);
  expect(panel("connect").hasAttribute("hidden")).toBe(true);
  act(() => root?.unmount()); root = null; document.body.innerHTML = "";

  serve({ status: 200, body: {} }, { links: view("ok", false, null) });
  await mount();
  expect(roleRadio("connect").getAttribute("aria-checked")).toBe("true");
  expect(panel("accept").hasAttribute("hidden")).toBe(true);
  await type(byLabel("links.peerAddress")!, "https://peer.example.test");
  await click(roleRadio("accept"));
  expect(roleRadio("accept").getAttribute("aria-checked")).toBe("true");
  expect(panel("connect").hasAttribute("hidden")).toBe(true);
  await click(roleRadio("connect"));
  await click(roleRadio("accept"));
  await click(roleRadio("connect"));
  expect((byLabel("links.peerAddress") as HTMLInputElement).value).toBe("https://peer.example.test");
  act(() => root?.unmount()); root = null; document.body.innerHTML = "";

  serve({ status: 200, body: {} }, { links: view("ok", false, null), grants: [grant()] });
  await mount();
  expect(roleRadio("accept").getAttribute("aria-checked")).toBe("true");
});

test("an address the server cannot open itself reads as a warning that does not block a code", async () => {
  serve({ status: 200, body: {} });
  await mount();
  const line = document.querySelector('[data-linked-state="unverified"]')!;
  expect(line.getAttribute("data-linked-severity")).toBe("warning");
  expect(line.getAttribute("role")).toBe("status");
  expect(line.textContent).toContain("https://board.example.test:8443");
  expect(line.textContent).toContain(en("links.state.unverified"));
  expect(line.textContent).toContain(en("links.checkFromOther", { address: "https://board.example.test:8443" }));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(document.querySelector('[data-linked-severity="blocking"]')).toBeNull();
  expect((byText(en("links.allow")) as HTMLButtonElement).disabled).toBe(false);
});

test("an unverified address blocks when the local entry vouches for local requests", async () => {
  serve({ status: 200, body: {} }, { links: view("unverified", true) });
  await mount();
  const line = document.querySelector('[data-linked-state="unverified"]')!;
  expect(line.getAttribute("data-linked-severity")).toBe("blocking");
  expect(line.textContent).toContain(en("links.state.unverifiedBlocking", { port: 8898 }));
  expect(line.textContent).toContain(en("links.severity.blocking"));
});

test("a rewritten Host shows what the server received beside what it expected, in both languages", async () => {
  const seen = { host: "127.0.0.1:8898", forwardedHost: "delegatus.example.com", forwardedProto: "https", forwarded: null, unknown: [] as string[] };
  const rewritten = (over: object) => { const base = view("host-rewritten"); return { ...base, self: { ...base.self, check: { code: "host-rewritten", at: "2026-09-29T08:00:00.000Z", expected: "delegatus.example.com", seen: { ...seen, ...over } } } }; };
  serve({ status: 200, body: {} }, { links: rewritten({}) });
  await mount();
  const box = document.querySelector('[data-linked-state="host-rewritten"]')!;
  expect(box.getAttribute("data-linked-severity")).toBe("blocking");
  expect(box.textContent).toContain(en("links.hostSeen.expected", { expected: "delegatus.example.com" }));
  expect([...box.querySelectorAll("dt")].map((node) => node.textContent)).toEqual(["Host", "X-Forwarded-Host", "X-Forwarded-Proto", "Forwarded"]);
  expect([...box.querySelectorAll("dd")].map((node) => node.textContent)).toEqual(["127.0.0.1:8898", "delegatus.example.com", "https", en("links.hostSeen.absent")]);
  expect(box.textContent).toContain(en("links.hostSeen.actionForwarded"));
  // The box gains sentences and no control.
  expect(box.querySelectorAll("button, a, input").length).toBe(0);
  act(() => root?.unmount()); root = null; document.body.innerHTML = "";

  // A proxy that sent no X-Forwarded-*: Next wrote both itself, so neither reads as received.
  serve({ status: 200, body: {} }, { links: rewritten({ forwardedHost: null, forwardedProto: null, unknown: ["forwardedHost", "forwardedProto"] }) });
  await mount();
  const plain = document.querySelector("[data-linked-host-seen]")!;
  expect([...plain.querySelectorAll("dd")].map((node) => node.textContent)).toEqual(["127.0.0.1:8898", en("links.hostSeen.unknown"), en("links.hostSeen.unknown"), en("links.hostSeen.absent")]);
  expect(plain.textContent).toContain(en("links.hostSeen.action"));
  expect(plain.textContent).not.toContain(en("links.hostSeen.actionForwarded"));
  act(() => root?.unmount()); root = null; document.body.innerHTML = "";

  // Host keeps the name and carries another port: the name was never lost,
  // whatever X-Forwarded-Host says.
  for (const lang of ["en", "uk"] as const) {
    for (const over of [
      { host: "delegatus.example.com:8898", forwardedHost: null, forwardedProto: null, unknown: ["forwardedHost", "forwardedProto"] },
      { host: "delegatus.example.com:8898", forwardedHost: "delegatus.example.com:8898" },
      { host: "delegatus.example.com:8898", forwardedHost: "delegatus.example.com" },
    ]) {
      serve({ status: 200, body: {} }, { links: rewritten(over) });
      await mount();
      act(() => setLocale(lang));
      const port = document.querySelector("[data-linked-host-seen]")!;
      expect(port.textContent).toContain(translate(lang, "links.hostSeen.action"));
      expect(port.textContent).not.toContain(translate(lang, "links.hostSeen.actionForwarded"));
      act(() => root?.unmount()); root = null; document.body.innerHTML = "";
    }
  }
  act(() => setLocale("en"));

  // A check saved before the detail existed keeps its one sentence.
  serve({ status: 200, body: {} }, { links: view("host-rewritten") });
  await mount();
  expect(document.querySelector('[data-linked-state="host-rewritten"]')?.textContent).toContain(en("links.state.host-rewritten"));
  expect(document.querySelector("[data-linked-host-seen]")).toBeNull();
  for (const key of ["links.hostSeen.expected", "links.hostSeen.absent", "links.hostSeen.unknown", "links.hostSeen.action", "links.hostSeen.actionForwarded"] as const) {
    expect(translate("uk", key, { expected: "x" })).not.toBe(translate("en", key, { expected: "x" }));
  }
});

test("genuine blockers stay blocking and a passing check reads ok", async () => {
  for (const code of ["needs-remote-entry", "http-public", "open-to-internet", "host-rewritten", "tls-failure"]) {
    serve({ status: 200, body: {} }, { links: view(code) });
    await mount();
    const line = document.querySelector(`[data-linked-state="${code}"]`);
    expect(line?.getAttribute("data-linked-severity")).toBe("blocking");
    expect(line?.textContent).toContain(en(`links.state.${code}` as MessageKey));
    expect(document.querySelector("[data-linked-banner]") !== null).toBe(code === "open-to-internet");
    act(() => root?.unmount()); root = null; document.body.innerHTML = "";
  }
  serve({ status: 200, body: {} }, { links: { ...view("ok"), state: "needs-access-key", keyOn: false } });
  await mount();
  expect(document.querySelector('[data-linked-state="needs-access-key"]')?.getAttribute("data-linked-severity")).toBe("blocking");
  act(() => root?.unmount()); root = null; document.body.innerHTML = "";
  serve({ status: 200, body: {} }, { links: view("ok") });
  await mount();
  expect(document.querySelector('[data-linked-state="ok"]')?.getAttribute("data-linked-severity")).toBe("ok");
});

test("a saved address that fails to save is a blocker on the address line", async () => {
  serve({ status: 200, body: {} });
  await mount();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === "/api/links" && init?.method === "POST") return Response.json({ error: "invalid-address" }, { status: 409 });
    return Response.json({ shared: { v: 1, all: false, projects: [] }, known: [], states: [], peers: [], grants: [] });
  }) as typeof fetch;
  await click(byText(en("links.save"))!);
  expect(document.querySelector('[data-linked-state="invalid-address"]')?.getAttribute("data-linked-severity")).toBe("blocking");
});

test("the code is shown with the exact saved address, each with a copy button", async () => {
  const written: string[] = [];
  Object.defineProperty(dom.navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { written.push(text); } } });
  serve({ status: 200, body: { code: "ABCDEF-GHJKM-NPQRS", expiresAt: Date.now() + 600_000 } }, { links: view("ok") });
  await mount();
  await allow();
  const panelNode = document.querySelector("[data-pair-code]")!;
  expect(panelNode.querySelector("[data-pair-address]")?.textContent).toBe("https://board.example.test:8443");
  expect(panelNode.querySelector("[data-pair-code-value]")?.textContent).toBe("ABCDEF-GHJKM-NPQRS");
  await click(panelNode.querySelector(`[aria-label="${en("links.copyAddress")}"]`)!);
  await click(panelNode.querySelector(`[aria-label="${en("links.copyCode")}"]`)!);
  expect(written).toEqual(["https://board.example.test:8443", "ABCDEF-GHJKM-NPQRS"]);
  expect(panelNode.textContent).toContain(en("links.copied"));
});

test("a used code names the machine that connected, and the grant row says who connects to whom", async () => {
  const fx = serve({ status: 200, body: { code: "ABCDEF-GHJKM-NPQRS", expiresAt: Date.now() + 600_000 } }, { links: view("ok") });
  await mount();
  fx.fixture.codes = [{ id: "ABCDEF", expiresAt: Date.now() + 600_000, wrongAttempts: 0, used: true, burned: false }];
  fx.fixture.grants = [grant({ id: "old", label: "laptop", created: 50 }), grant({ id: "new", label: "home-pc", created: 200 })];
  await allow();
  await settle();
  expect(document.querySelector("[data-linked-connected]")?.textContent).toBe(en("links.connectedHere", { name: "home-pc" }));
  const rows = [...document.querySelectorAll("[data-linked-grant]")].map((row) => row.textContent);
  expect(rows.some((row) => row?.includes(en("links.grantRow", { name: "home-pc" })))).toBe(true);
});

test("a code used with no new grant keeps the plain sentence", async () => {
  const fx = serve({ status: 200, body: { code: "ABCDEF-GHJKM-NPQRS", expiresAt: Date.now() + 600_000 } }, { links: view("ok") });
  await mount();
  fx.fixture.codes = [{ id: "ABCDEF", expiresAt: Date.now() + 600_000, wrongAttempts: 0, used: true, burned: false }];
  await allow();
  await settle();
  expect(document.querySelector("[data-linked-connected]")).toBeNull();
  expect(document.querySelector('[data-code-state="used"]')?.textContent).toBe(en("links.codeUsed"));
});

async function connectWith(fx: ReturnType<typeof serve>) {
  await click(roleRadio("connect"));
  await type(byLabel("links.peerAddress")!, "https://peer.example.test");
  await type(byLabel("links.peerCode")!, "ABCDEFGHJKMNPQRS");
  await act(async () => { byLabel("links.peerCode")!.closest("form")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
  await settle();
  return fx;
}

test("connecting names the machine it reached and lists it", async () => {
  const fx = serve({ status: 200, body: {} }, { links: view("ok", false, null) });
  await mount();
  await connectWith(fx);
  expect(fx.requests.find((sent) => sent.method === "POST" && sent.url === "/api/links/peers")?.body).toEqual({ url: "https://peer.example.test", code: "ABCDEFGHJKMNPQRS", name: "" });
  expect(panel("connect").querySelector("[data-linked-connected]")?.textContent).toBe(en("links.connectedThere", { name: "home-pc" }));
});

test("a failed connect is answered under the form and never as this install's address state", async () => {
  const expected: [string, string][] = [
    ["version", en("links.error.version")],
    ["not-delegatus", en("links.error.notDelegatus")],
    ["http-public", en("links.error.peerHttp")],
    ["invalid-address", en("links.error.peerAddress")],
    ["unreachable", en("links.error.unreachable")],
  ];
  for (const [code, sentence] of expected) {
    const fx = serve({ status: 200, body: {} }, { links: view("ok", false, null), connect: { status: 409, body: { error: code } } });
    await mount();
    await connectWith(fx);
    const failure = panel("connect").querySelector("[data-linked-connect-error]");
    expect(failure?.textContent).toBe(sentence);
    expect(failure?.getAttribute("role")).toBe("alert");
    expect(document.querySelector('[data-linked-state="http-public"], [data-linked-state="invalid-address"]')).toBeNull();
    act(() => root?.unmount()); root = null; document.body.innerHTML = "";
  }
  const fx = serve({ status: 200, body: {} }, { links: view("ok", false, null), connect: { status: 409, body: { error: "something-new" } } });
  await mount();
  await connectWith(fx);
  expect(panel("connect").querySelector("[data-linked-connect-error]")?.textContent).toBe(en("links.state.unavailable"));
});

test("a peer's failing sync reads as a sentence, and an unknown code is named", async () => {
  serve({ status: 200, body: {} }, { peers: [peer({ state: "failing", error: "malformed", detail: "reply-bytes" }), peer({ id: "peer-2", label: "office", state: "failing", error: "brand-new" })] });
  await mount();
  const errors = [...document.querySelectorAll("[data-linked-peer-error]")].map((node) => node.textContent);
  // A failed check is named as one, never as a version difference.
  expect(errors[0]).toBe(en("links.peerError.malformed", { name: "home-pc", limit: en("links.syncLimit.replyBytes") }));
  expect(errors[0]).not.toBe(en("links.peerError.version", { name: "home-pc" }));
  expect(errors[1]).toBe(en("links.peerError.other", { reason: "brand-new" }));
  expect(errors.every((text) => text !== "malformed" && text !== "brand-new")).toBe(true);
});

test("each way a board exchange stops reads as its own sentence, naming the field, in both languages", async () => {
  const cases: [string, string | undefined][] = [["malformed", "task-row.text"], ["malformed", "sm"], ["malformed", "sync-calls"], ["malformed", undefined], ["busy", undefined], ["local-busy", undefined], ["peer-failed", "worker-timeout"], ["local-failed", "disk-full"], ["sharing-changed", undefined]];
  for (const locale of ["en", "uk"] as const) {
    setLocale(locale);
    serve({ status: 200, body: {} }, { peers: cases.map(([error, detail], index) => peer({ id: `peer-${index}`, label: `machine-${index}`, state: "failing", error, detail })) });
    await mount();
    const errors = [...document.querySelectorAll("[data-linked-peer-error]")].map((node) => node.textContent!);
    expect(new Set(errors).size).toBe(cases.length);
    expect(errors[0]).toContain(translate(locale, "links.syncLimit.taskRow", { field: "text" }));
    expect(errors[6]).toContain("worker-timeout");
    expect(errors.some((text) => text === translate(locale, "links.peerError.version", { name: "machine-0" }))).toBe(false);
    act(() => root?.unmount()); root = null; document.body.innerHTML = "";
  }
  setLocale("en");
});

test("each Legatus switch changes just its own connection and reads the saved value back", async () => {
  const fx = serve({ status: 200, body: {} }, { peers: [peer()], grants: [grant({ legatus: true })] });
  await mount();
  const switches = () => [...document.querySelectorAll<HTMLInputElement>('[data-linked-settings] input[role="switch"]')];
  expect(switches().map(input => input.checked)).toEqual([false, true]);
  fx.fixture.peers = [peer({ legatus: true })];
  await click(switches()[0]!);
  expect(switches().map(input => input.checked)).toEqual([true, true]);
  fx.fixture.grants = [grant({ legatus: false })];
  await click(switches()[1]!);
  expect(switches().map(input => input.checked)).toEqual([true, false]);
  expect(fx.requests.filter(item => item.method === "PATCH")).toEqual([
    { method: "PATCH", url: "/api/links", body: { side: "peer", id: "peer-1", legatus: true } },
    { method: "PATCH", url: "/api/links", body: { side: "grant", id: "grant-1", legatus: false } },
  ]);
});

test("everything that worked before still calls the same routes", async () => {
  const fx = serve({ status: 200, body: { code: "ABCDEF-GHJKM-NPQRS", expiresAt: Date.now() + 600_000 } },
    { links: { ...view("ok"), keyOn: false }, peers: [peer()], grants: [grant()], known: [{ key: "repo-1", name: "Board" }] });
  await mount();
  const posted = (method: string, url: string) => fx.requests.filter((sent) => sent.method === method && sent.url === url).map((sent) => sent.body);
  await click(byText(en("links.save"))!);
  await click(byText(en("links.check"))!);
  fx.fixture.links = view("ok");
  await click(byText(en("links.turnOnKey"))!);
  expect(posted("POST", "/api/links")).toEqual([{ action: "save", publicUrl: "https://board.example.test:8443", label: "stage" }, { action: "check" }, { action: "key" }]);
  await click(byText(en("links.syncNow"))!);
  await click(byText(en("links.remove"))!);
  await click(byText(en("links.revoke"))!);
  expect(posted("POST", "/api/links/peers/peer-1").length).toBe(1);
  expect(posted("DELETE", "/api/links/peers/peer-1").length).toBe(1);
  expect(posted("DELETE", "/api/links/grants?id=grant-1").length).toBe(1);
  await click(document.querySelector('label input[type="checkbox"]:not([role="switch"])')!);
  expect(posted("PATCH", "/api/links/shared")).toEqual([{ all: true }]);
  await allow();
  await click(byText(en("links.cancelCode"))!);
  expect(posted("DELETE", "/api/links/codes?id=ABCDEF").length).toBe(1);
});


test.each(["revoked", "failing"])("a %s peer with a recent success has a danger sync line", async (state) => {
  serve({ status: 200, body: {} }, { peers: [peer({ state, lastCall: Date.now() - 60_000 })] });
  await mount();
  const line = document.querySelector("[data-linked-sync]")!;
  expect(line.getAttribute("data-linked-sync")).toBe("failing");
  expect(line.classList.contains("text-danger")).toBe(true);
  expect(line.textContent).toBe(en("links.syncFailing", { ago: "1 minute ago" }));
});

test("sync state is visible for outgoing and incoming links, including waiting and errors", async () => {
  const minutes = (count: number) => Date.now() - count * 60_000;
  serve({ status: 200, body: {} }, { peers: [peer({ lastCall: minutes(30), state: "failing", error: "unreachable" })], grants: [grant({ lastCall: minutes(2) }), grant({ id: "pending", lastCall: null }), grant({ id: "failed", lastCall: null, error: "malformed" }), grant({ id: "old", lastCall: minutes(40) })] });
  await mount();
  const lines = [...document.querySelectorAll("[data-linked-sync]")];
  expect(lines.map((node) => node.getAttribute("data-linked-sync"))).toEqual(["failing", "synced", "waiting", "failing", "stale"]);
  expect(lines.map((node) => node.textContent)).toEqual([
    en("links.syncFailing", { ago: "30 minutes ago" }),
    en("links.syncedAgo", { ago: "2 minutes ago" }),
    en("links.syncWaiting"),
    en("links.syncFailingNever"),
    en("links.syncStale", { ago: "40 minutes ago" }),
  ]);
  expect(lines.map((node) => ["text-danger", "text-success", "text-muted", "text-warning"].find((tone) => node.classList.contains(tone)))).toEqual(["text-danger", "text-success", "text-muted", "text-danger", "text-warning"]);
  expect(document.querySelector('[data-linked-grant-error="malformed"]')!.textContent).toBe(en("links.grantError.malformed", { name: "home-pc", limit: en("links.syncLimit.unnamed") }));
});

test("the connected machines come before the pairing steps once a link exists, and after them when none does", async () => {
  const position = () => {
    const machines = document.querySelector(`section[aria-label="${en("links.connectedMachines")}"]`)!;
    return machines.compareDocumentPosition(document.querySelector('[role="radiogroup"]')!);
  };
  serve({ status: 200, body: {} }, { peers: [peer({ lastCall: Date.now() })] });
  await mount();
  expect(position() & 4).toBe(4);
  act(() => root?.unmount()); root = null; document.body.innerHTML = "";
  serve({ status: 200, body: {} });
  await mount();
  expect(position() & 2).toBe(2);
});

test("successful link polling cannot hide an initial settings read failure", async () => {
  serve({ status: 200, body: {} });
  const read = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => String(input) === "/api/links" ? Promise.resolve(Response.json({ error: "unavailable" }, { status: 503 })) : read(input, init)) as typeof fetch;
  await mount();
  expect(document.querySelector('[data-linked-state="unavailable"]')!.textContent).toBe(en("links.state.unavailable"));
});

test("failed link metadata reads keep an honest error beside the settings", async () => {
  serve({ status: 200, body: {} });
  const read = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => String(input) === "/api/links/peers" ? Promise.resolve(Response.json({ error: "unavailable" }, { status: 503 })) : read(input, init)) as typeof fetch;
  await mount();
  expect(document.querySelector('[data-linked-state="unavailable"]')!.textContent).toBe(en("links.state.unavailable"));
});

test("cached successful sync ages to stale while metadata reads fail", async () => {
  const realNow = Date.now;
  const realInterval = globalThis.setInterval;
  const realWindowInterval = window.setInterval;
  const ticks: Array<() => void> = [];
  let now = realNow();
  Date.now = () => now;
  globalThis.setInterval = ((callback: () => void, ms: number) => { ticks.push(callback); return realInterval(callback, ms); }) as typeof setInterval;
  window.setInterval = ((callback: () => void, ms: number) => { ticks.push(callback); return realWindowInterval.call(window, callback, ms); }) as typeof window.setInterval;
  try {
    serve({ status: 200, body: {} }, { peers: [peer({ lastCall: now - 60_000 })], grants: [grant({ lastCall: now - 60_000 })] });
    await mount();
    expect(document.querySelectorAll('[data-linked-sync="synced"]')).toHaveLength(2);
    globalThis.fetch = (async () => Response.json({ error: "unavailable" }, { status: 503 })) as unknown as typeof fetch;
    now += 20 * 60_000;
    await act(async () => { for (const tick of ticks) tick(); });
    await settle();
    expect(document.querySelector('[data-linked-state="unavailable"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-linked-sync="stale"]')).toHaveLength(2);
    expect(document.querySelectorAll('[data-linked-sync="synced"]')).toHaveLength(0);
  } finally {
    act(() => root?.unmount()); root = null;
    Date.now = realNow;
    globalThis.setInterval = realInterval;
    window.setInterval = realWindowInterval;
  }
});

/* Audit B18: a sharing choice flips at once and a refusal flips it back with the reason. */
function heldShare(known: { key: string; name: string }[]) {
  const patches: unknown[] = [];
  let refuse: () => void = () => {};
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/links/shared" && method === "PATCH") {
      patches.push(JSON.parse(String(init!.body)));
      await new Promise<void>((resolve) => { refuse = resolve; });
      return Response.json({ error: "cannot-share" }, { status: 400 });
    }
    if (url === "/api/links/shared") return Response.json({ shared: { v: 1, all: false, projects: [] }, known, states: [] });
    if (url === "/api/links") return Response.json(view("ok"));
    if (url === "/api/links/codes") return Response.json({ codes: [] });
    if (url === "/api/links/peers") return Response.json({ peers: [] });
    if (url === "/api/links/grants") return Response.json({ grants: [] });
    return Response.json({ ok: true });
  }) as typeof fetch;
  return { patches, refuse: () => act(async () => { refuse(); await new Promise((resolve) => setTimeout(resolve, 0)); }) };
}

test("a project's sharing checkbox flips at once while the write is held, sends once, and a refusal flips it back with the reason", async () => {
  const server = heldShare([{ key: "repo-widgets", name: "Widgets" }]);
  await mount();
  const host = document.body as unknown as HTMLElement;
  const box = () => host.querySelector<HTMLInputElement>('[data-shared-project="repo-widgets"] input[type="checkbox"]')!;
  expect(box().checked).toBe(false);
  await act(async () => { box().click(); });
  expect(box().checked).toBe(true);
  expect(box().disabled).toBe(false);
  await act(async () => { box().click(); });
  expect(server.patches).toEqual([{ project: "repo-widgets", enabled: true }]);
  await server.refuse();
  expect(box().checked).toBe(false);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
});

test("the project menu's share switch flips at once and a refusal flips it back and marks the row failed", async () => {
  const { ShareProjectRow } = await import("./ShareProjectRow");
  const server = heldShare([{ key: "repo-widgets", name: "Widgets" }]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => { root!.render(<ShareProjectRow project="repo-widgets" variant="menu" />); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const row = () => host.querySelector<HTMLElement>("[data-share-project]")!;
  expect(row().dataset.shareProject).toBe("off");
  await act(async () => { host.querySelector<HTMLElement>("[data-share-project-switch]")!.click(); });
  expect(row().dataset.shareProject).toBe("on");
  await act(async () => { host.querySelector<HTMLElement>("[data-share-project-switch]")!.click(); });
  expect(server.patches).toHaveLength(1);
  await server.refuse();
  expect(row().dataset.shareProject).toBe("off");
  expect(host.textContent).toContain(translate("en", "links.shareFailed"));
});

test("opening the dialog re-runs a stale address check, keeps a fresh one, and asks nothing without an address", async () => {
  const checks = (fx: ReturnType<typeof serve>) => fx.requests.filter((sent) => sent.method === "POST" && sent.url === "/api/links").map((sent) => sent.body);
  const stale = serve({ status: 200, body: {} }, { links: view("host-rewritten") });
  await mount();
  expect(checks(stale)).toEqual([{ action: "check" }]);
  act(() => root?.unmount()); root = null; document.body.innerHTML = "";
  const recent = view("ok");
  recent.self!.check = { code: "ok", at: new Date().toISOString() };
  const fresh = serve({ status: 200, body: {} }, { links: recent });
  await mount();
  expect(checks(fresh)).toEqual([]);
  act(() => root?.unmount()); root = null; document.body.innerHTML = "";
  const none = serve({ status: 200, body: {} }, { links: view("ok", false, null) });
  await mount();
  expect(checks(none)).toEqual([]);
});

test("the role follows the address: a public https one accepts, a LAN http one or none connects", async () => {
  for (const [publicUrl, role] of [["https://board.example.test", "accept"], ["http://203.0.113.20:8898", "connect"], ["http://127.0.0.1:8898", "connect"], [null, "connect"]] as const) {
    serve({ status: 200, body: {} }, { links: view("ok", false, publicUrl) });
    await mount();
    expect([publicUrl, roleRadio(role).getAttribute("aria-checked")]).toEqual([publicUrl, "true"]);
    act(() => root?.unmount()); root = null; document.body.innerHTML = "";
  }
});

test("a blocking proxy fault shows a corrected Caddy and nginx configuration to copy; a passing check shows none", async () => {
  serve({ status: 200, body: {} }, { links: view("host-rewritten") });
  await mount();
  const snippet = () => document.querySelector<HTMLElement>("[data-linked-proxy-snippet]");
  const text = () => document.querySelector("[data-linked-proxy-text]")!.textContent!;
  expect(snippet()!.getAttribute("data-linked-proxy-snippet")).toBe("Caddy");
  expect(text()).toContain("board.example.test:8443 {");
  expect(text()).toContain("reverse_proxy 127.0.0.1:8898");
  expect(snippet()!.querySelector("[data-linked-copy]")!.getAttribute("aria-label")).toBe(en("links.proxy.copy", { name: "Caddy" }));
  await click(document.querySelector('[data-linked-proxy-server="nginx"]')!);
  expect(text()).toContain("server_name board.example.test;");
  expect(text()).toContain("proxy_set_header Host $http_host;");
  expect(text()).toContain("proxy_pass http://127.0.0.1:8898;");
  // Nothing to accept while the fault stands.
  expect(document.querySelector("[data-linked-start-address]")).toBeNull();
  act(() => root?.unmount()); root = null; document.body.innerHTML = "";
  for (const check of ["ok", "needs-access-key"]) {
    const answered = view(check);
    answered.self!.check = { code: check, at: new Date().toISOString() };
    serve({ status: 200, body: {} }, { links: answered });
    await mount();
    expect(snippet()).toBeNull();
    expect(document.querySelector("[data-linked-start-address]")?.textContent ?? null).toBe(check === "ok" ? "https://board.example.test:8443" : null);
    act(() => root?.unmount()); root = null; document.body.innerHTML = "";
  }
});

test("one press asks the other machine, opens its confirmation, and shows the wait with the match code", async () => {
  const fx = serve({ status: 200, body: {} }, { links: view("ok", false, null) });
  const confirmUrl = "https://work.example.test/links/authorize?request=0123456789abcdef0123456789abcdef";
  const waiting = { id: "proposal-1", url: "https://work.example.test", host: "work.example.test", match: "ABCD-EFGH", status: "waiting", expiresAt: Date.now() + 600_000, projects: [], source: "operator", confirmUrl };
  let proposals: object[] = [];
  const answered = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? "GET";
    if (!url.startsWith("/api/links/connect")) return answered(input as never, init);
    fx.requests.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    if (method === "POST") { proposals = [waiting]; return Response.json({ proposal: waiting }); }
    if (method === "DELETE") { proposals = [{ ...waiting, status: "cancelled", confirmUrl: undefined }]; return Response.json({ removed: true }); }
    return Response.json({ proposals });
  }) as typeof fetch;
  dom.happyDOM.setURL("https://home.example.test/");
  (dom as unknown as { open: () => unknown }).open = () => { throw Error("popup"); };
  await mount();
  const form = panel("connect").querySelector("form")!;
  await type(form.querySelector(`[aria-label="${en("links.propose.address")}"]`)!, "https://work.example.test");
  await click(form.querySelector("[data-linked-propose]")!);
  await act(async () => { form.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
  await settle();
  expect(fx.requests.find((sent) => sent.method === "POST" && sent.url === "/api/links/connect")?.body).toEqual({ url: "https://work.example.test" });
  expect(dom.location.href).toBe(confirmUrl);
  const card = document.querySelector('[data-linked-proposal="waiting"]')!;
  expect(card.querySelector("[data-linked-match]")!.textContent).toBe("ABCD-EFGH");
  expect(card.querySelector("a[data-linked-confirm]")!.getAttribute("href")).toBe(confirmUrl);
  expect(card.querySelector("a[data-linked-confirm]")!.getAttribute("rel")).toBe("noopener noreferrer");
  // No code field is involved: the pair-code form stays folded away.
  expect(document.querySelector('details[data-linked-code="connect"]')!.hasAttribute("open")).toBe(false);
  await click(card.querySelector("[data-linked-propose-cancel]")!);
  expect(fx.requests.some((sent) => sent.method === "DELETE" && sent.url === "/api/links/connect?id=proposal-1")).toBe(true);
  expect(document.querySelector('[data-linked-proposal="cancelled"]')).not.toBeNull();
});

test("a prepared link shows two plain names and the whole address, cancels and never submits settings", async () => {
  const calls: object[] = [];
  const preview = { origin: "https://work.example.test:8443", here: "Home", name: "<b>Server</b>", match: "ABCD-EFGH", id: "local" };
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body)));
    return Response.json({ preview });
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const closed: boolean[] = [];
  const hint = { ticket: "prepared", conversation: "active" };
  await act(async () => { root!.render(<LinkedSettingsDialog hint={hint} onClose={() => closed.push(true)} />); });
  await settle();
  for (const text of [preview.here, preview.name, preview.origin, preview.match]) expect(host.textContent).toContain(text);
  expect(host.querySelector('input:not([type="checkbox"]),b')).toBeNull();
  expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
  await click(host.querySelector("[data-link-cancel]")!);
  expect(closed).toEqual([true]);
  expect(calls).toEqual([{ action: "preview", ...hint }, { action: "cancel", id: "local" }]);
});

test("only tool results from the focused conversation signal a prepared link", async () => {
  const { previewTicket } = await import("./openLinkedSettings");
  const ticket = "a".repeat(32);
  const text = JSON.stringify({ ok: true, linkPreview: ticket });
  const mcp = (tool: string) => JSON.stringify({ type: "event_msg", payload: { type: "mcp_tool_call_end",
    invocation: { server: "viewer", tool }, result: { Ok: { content: [{ type: "text", text }] } } } });
  expect(previewTicket(mcp("link_propose"))).toBe(ticket);
  expect(previewTicket(mcp("search_memory"))).toBeNull();
  expect(previewTicket(JSON.stringify({ type: "user", message: { content: [
    { type: "tool_result", content: "other" }, { type: "tool_result", content: text },
  ] } }))).toBe(ticket);
  expect(previewTicket(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }))).toBeNull();
  expect(previewTicket(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: [{ type: "text", text }] }] } }))).toBe(ticket);
  expect(previewTicket(JSON.stringify({ type: "response_item", payload: { type: "function_call_output", output: text } }))).toBe(ticket);
  expect(previewTicket(JSON.stringify({ type: "response_item", payload: { type: "message", output: text } }))).toBeNull();
});

test("the receiving computer labels differing names and displays equal names once", async () => {
  const { LinkAuthorize } = await import("./LinkAuthorize");
  const peer = "Home computer", label = "Reported server";
  for (const requestedName of [label, "<img> & server"]) {
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    dom.happyDOM.setURL("https://work.example.test/links/authorize?request=selected");
    globalThis.fetch = (async (input: unknown) => {
      expect(input).toBe("/api/links/authorize?request=selected");
      return Response.json({ id: "selected", here: { label }, peer, requestedName, projects: [],
        state: "pending", match: "ABCD-EFGH", peerId: "fixture", expiresAt: 600000, refusal: null });
    }) as typeof fetch;
    await act(async () => { root!.render(<LinkAuthorize />); });
    await settle();
    expect(host.textContent).toContain(peer);
    expect(host.textContent!.split(label)).toHaveLength(2);
    expect(host.textContent).toContain(requestedName);
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelectorAll("[data-link-name-comparison] dd").length).toBe(label === requestedName ? 0 : 2);
    expect(host.querySelector("[data-link-authorize-link]")).not.toBeNull();
    act(() => root!.unmount());
    root = null;
  }
});

test("a fresh ticket follows focus and a late preview is cancelled after switching conversations", async () => {
  const { LinkedSettingsHost } = await import("./LinkedSettingsHost");
  const { LINK_RESULT_EVENT } = await import("./openLinkedSettings");
  const { viewBus } = await import("@/hooks/viewPresenceBus");
  const before = viewBus.getSlice();
  dom.happyDOM.setURL("https://home.example.test/");
  const path = "/sessions/home.jsonl", conversationId = "active";
  const files = [{ path, conversationId }] as import("@/lib/types").FileEntry[];
  const result = () => window.dispatchEvent(new window.CustomEvent(LINK_RESULT_EVENT, { detail: { ticket: "prepared", path } }));
  const calls: object[] = [];
  const reply = Promise.withResolvers<Response>();
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body)));
    return reply.promise;
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  try {
    await act(async () => { root!.render(<LinkedSettingsHost files={files} />); });
    await act(async () => { result(); });
    expect(calls).toEqual([]);
    viewBus.reportSlice({ ...before, focusedPath: path });
    await act(async () => { result(); });
    await settle();
    expect(calls).toEqual([{ action: "preview", ticket: "prepared", conversation: conversationId }]);
    await act(async () => { viewBus.reportSlice(before); });
    reply.resolve(Response.json({ preview: { id: "late" } }));
    await settle();
    expect(calls[1]).toEqual({ action: "cancel", id: "late" });
    expect(host.querySelector("[data-linked-settings]")).toBeNull();
  } finally { viewBus.reportSlice(before); }
});

test("a link result or link address opens nothing for a member, and the owner still sees it", async () => {
  const { LinkedSettingsHost } = await import("./LinkedSettingsHost");
  const { LINK_RESULT_EVENT } = await import("./openLinkedSettings");
  const { readTeamAuthority, setTeamViewForTests } = await import("@/components/team/teamClient");
  const { viewBus } = await import("@/hooks/viewPresenceBus");
  const before = viewBus.getSlice();
  const path = "/sessions/home.jsonl";
  const files = [{ path, conversationId: "active" }] as import("@/lib/types").FileEntry[];
  const solo = readTeamAuthority().view!;
  const reader = (role: "member" | "owner") => setTeamViewForTests({ ...solo, mode: "team", me: {
    id: role, name: role, role, initials: "A", status: "active", color: "teal", telegram: null,
  } });
  const calls = serve({ status: 200, body: {} });
  const host = document.createElement("div");
  document.body.appendChild(host);
  try {
    viewBus.reportSlice({ ...before, focusedPath: path });
    for (const hash of ["", "#link=https%3A%2F%2Fhome.example.test"]) {
      dom.happyDOM.setURL("https://home.example.test/" + hash);
      reader("member");
      root = createRoot(host);
      await act(async () => { root!.render(<LinkedSettingsHost files={files} />); });
      if (!hash) await act(async () => { window.dispatchEvent(new window.CustomEvent(LINK_RESULT_EVENT, { detail: { ticket: "prepared", path } })); });
      await settle();
      expect(host.querySelector("[data-linked-settings]")).toBeNull();
      expect(calls).toHaveLength(0);
      await act(async () => reader("owner"));
      await settle();
      expect(host.querySelector("[data-linked-settings]")).not.toBeNull();
      expect(calls.splice(0)).toContain("POST /api/links/connect");
      act(() => root!.unmount());
      root = null;
      calls.length = 0;
    }
  } finally {
    viewBus.reportSlice(before);
    act(() => soloReader());
  }
});

test("a lost Allow response recovers the matching proposal only, without resubmitting", async () => {
  dom.happyDOM.setURL("https://home.example.test/");
  const preview = { origin: "https://work.example.test", here: "Home", name: "Server", match: "ABCD-EFGH", id: "local" };
  const confirmUrl = preview.origin + "/links/authorize?request=" + "a".repeat(32);
  const calls: string[] = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const action = init?.body ? JSON.parse(String(init.body)).action : "read";
    calls.push(action);
    if (action === "allow") throw Error("offline");
    const proposal = { url: preview.origin, match: preview.match, confirmUrl, status: "waiting" };
    return Response.json(action === "preview" ? { preview } : { proposals: [{ ...proposal, match: "other", confirmUrl: confirmUrl + "0" }, proposal], peers: [] });
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<LinkedSettingsDialog hint={{ origin: preview.origin }} onClose={() => {}} />); });
  await settle();
  await click(host.querySelector("[data-link-allow]")!);
  await settle();
  expect(dom.location.href).toBe(confirmUrl);
  expect(calls).toEqual(["preview", "allow", "read"]);
});

test("an unrecognized proposal failure cannot render a peer diagnostic", async () => {
  serve({ status: 200, body: {} }, { links: view("ok", false, null) });
  const fallback = globalThis.fetch;
  const diagnostic = "echo " + "v".repeat(43);
  globalThis.fetch = (async (input: string, init?: RequestInit) => input === "/api/links/connect"
    ? Response.json({ proposals: [{ id: "failed", status: "failed", host: "work.example.test", url: "https://work.example.test", error: diagnostic }] })
    : fallback(input, init)) as typeof fetch;
  await mount();
  const failure = document.querySelector('[data-linked-proposal="failed"]')!;
  expect(failure.textContent).toContain(en("links.state.unavailable"));
  expect(failure.textContent?.includes(diagnostic)).toBe(false);
});

test("terminal sign-in clears the fragment before sending its proof, and cannot approve a link", async () => {
  const { LinkAuthorize } = await import("./LinkAuthorize");
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  dom.happyDOM.setURL("https://work.example.test/links/authorize#owner=fixture");
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    calls.push(String(input), window.location.hash);
    return Response.json({ ok: true });
  }) as typeof fetch;
  await act(async () => { root!.render(<LinkAuthorize />); });
  await settle();
  expect(calls).toEqual(["/api/links/owner", ""]);
  expect(host.textContent).toBe(en("links.confirm.signedIn"));
  expect(host.querySelector("button")).toBeNull();
});

test("Allow reviews a changed list again and keeps the unchecked Legatus choice", async () => {
  const hint = { origin: "https://work.example.test" };
  const draft = { ...hint, here: "Home", name: "Server", match: "ABCD-EFGH" };
  const calls: object[] = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body)));
    if (calls.length > 2) return Response.json({ error: "expired" });
    return Response.json({ preview: calls.length === 1 ? { ...draft, id: "first", visible: [] }
      : { ...draft, id: "second", visible: ["Harbor Web", "Studio Notes"] } });
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<LinkedSettingsDialog hint={hint} onClose={() => {}} />); });
  await settle();
  expect(host.textContent).toContain(en("links.review.none"));
  await click(host.querySelector("input")!);
  await click(host.querySelector("[data-link-allow]")!);
  expect(host.querySelector("input")?.checked).toBe(false);
  expect(host.textContent).toContain(en("links.review.changed"));
  expect(host.textContent).toContain("Studio Notes");
  expect(calls).toHaveLength(2);
  await click(host.querySelector("[data-link-allow]")!);
  expect(calls.slice(1)).toEqual(["first", "second"].map(id => ({ action: "allow", id, legatus: false })));
});

test("per-machine project controls keep new projects off and leave ordinary links alone", async () => {
  const known = [{ key: "widgets", name: "Widgets" }, { key: "notes", name: "Notes" }];
  const fx = serve({ status: 200, body: {} }, { known, peers: [peer({ allowedProjects: ["widgets"] }), peer({ id: "ordinary" })],
    grants: [grant({ allowedProjects: [] })] });
  const fallback = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const response = await fallback(input, init);
    if (input !== "/api/links/shared") return response;
    return Response.json({ shared: { v: 1, all: true, projects: [] }, known, effective: known, states: [] });
  }) as typeof fetch;
  await mount();
  const inputs = () => [...document.querySelectorAll<HTMLInputElement>("fieldset input")];
  expect(inputs().map(box => box.checked)).toEqual([true, false, false, false]);
  await click(inputs()[1]!);
  await click(inputs()[3]!);
  expect(fx.requests.filter(call => call.method === "PATCH").map(call => call.body)).toEqual([
    { side: "peer", id: "peer-1", project: "notes", enabled: true },
    { side: "grant", id: "grant-1", project: "notes", enabled: true },
  ]);
});
