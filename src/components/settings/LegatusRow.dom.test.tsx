import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { NextRequest } from "next/server";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installActEnv } from "@/test-helpers/actEnv";

/* Both homes of the Legatus switch (Settings → Roles and the guide's
   Orchestrator step) draw this row; here it talks to the real settings route
   over a sandboxed state directory, so a write is what a later read finds. */
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-legatus-row-"));
const ORIGINAL_STATE = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = SANDBOX;

const dom = new Window({ url: "http://127.0.0.1:8899" });
installActEnv();
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement, Event: dom.Event, MouseEvent: dom.MouseEvent, localStorage: dom.localStorage, getComputedStyle: dom.getComputedStyle.bind(dom) });

const { GET, PUT } = await import("@/app/api/operator/settings/route");
const { soloBrowserSession } = await import("@/lib/agent/operatorSession");
const { readOperatorSettings, resetOperatorSettingsForTests } = await import("@/lib/operator/settings");
const { LegatusRow } = await import("./LegatusRow");
const { setLocale, translate } = await import("@/lib/i18n");

const ORIGIN = "http://127.0.0.1:8899";
const originalFetch = globalThis.fetch;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  document.body.innerHTML = "";
  globalThis.fetch = originalFetch;
  setLocale("en");
  fs.rmSync(path.join(SANDBOX, "operator-settings.json"), { force: true });
  resetOperatorSettingsForTests();
});

afterAll(() => {
  if (ORIGINAL_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = ORIGINAL_STATE;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
  void dom.happyDOM.close();
});

/** The browser's requests, answered by the route itself: as the owner's own browser, or as a page without the owner's session. */
function serveRoute(as: "owner" | "visitor") {
  const writes: unknown[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    expect(String(url)).toBe("/api/operator/settings");
    const credentials: Record<string, string> = as === "owner" ? { cookie: `llv_operator=${soloBrowserSession()}`, "sec-fetch-site": "same-origin" } : {};
    const request = new NextRequest(`${ORIGIN}/api/operator/settings`, {
      method: init?.method ?? "GET",
      headers: { "content-type": "application/json", origin: ORIGIN, host: "127.0.0.1:8899", ...credentials },
      ...(init?.body ? { body: init.body } : {}),
    });
    if (init?.method === "PUT") { writes.push(JSON.parse(String(init.body))); return PUT(request); }
    return GET(request);
  }) as unknown as typeof fetch;
  return writes;
}

async function render(surface: "settings" | "onboarding") {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<LegatusRow surface={surface} />); });
  await settle();
  return () => document.querySelector<HTMLButtonElement>(`[data-legatus-setting="${surface}"] [role="switch"]`)!;
}

async function settle() {
  for (let i = 0; i < 5; i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

test.each(["en", "uk"] as const)("%s: off by default; Settings turns it on, the guide reads it back and turns it off", async locale => {
  setLocale(locale);
  const writes = serveRoute("owner");
  let toggle = await render("settings");
  expect(toggle().getAttribute("aria-label")).toBe(translate(locale, "settings.legatus.label"));
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(toggle().disabled).toBe(false);
  expect(document.body.textContent).toContain(translate(locale, "settings.legatus.off"));
  expect(readOperatorSettings().legatus).toBeNull();

  await act(async () => { toggle().click(); });
  await settle();
  expect(writes).toEqual([{ legatusEnabled: true }]);
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(document.body.textContent).toContain(translate(locale, "settings.legatus.on"));
  expect(readOperatorSettings().legatus).toMatchObject({ enabled: true, changedBy: { kind: "operator" } });

  /* A fresh process reads the file the write left, and the guide's row shows it. */
  await act(async () => root!.unmount());
  document.body.innerHTML = "";
  resetOperatorSettingsForTests();
  toggle = await render("onboarding");
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  await act(async () => { toggle().click(); });
  await settle();
  expect(writes).toEqual([{ legatusEnabled: true }, { legatusEnabled: false }]);
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  resetOperatorSettingsForTests();
  expect(readOperatorSettings().legatus).toMatchObject({ enabled: false, changedBy: { kind: "operator" } });
});

test.each(["en", "uk"] as const)("%s: a page without the owner's session is refused, says so, and the switch stays off", async locale => {
  setLocale(locale);
  const writes = serveRoute("visitor");
  const toggle = await render("settings");
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  await act(async () => { toggle().click(); });
  await settle();
  expect(writes).toEqual([{ legatusEnabled: true }]);
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(translate(locale, "settings.legatus.ownerOnly"));
  expect(readOperatorSettings().legatus).toBeNull();
});

test("a lost write reply shows what is stored, and a failed one says it could not save", async () => {
  serveRoute("owner");
  const route = globalThis.fetch;
  let mode: "lose" | "fail" | null = null;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (init?.method === "PUT" && mode === "lose") { await route(url as string, init); return Response.json({}, { status: 502 }); }
    if (init?.method === "PUT" && mode === "fail") return Response.json({}, { status: 500 });
    return route(url as string, init);
  }) as unknown as typeof fetch;
  const toggle = await render("onboarding");
  mode = "lose";
  await act(async () => { toggle().click(); });
  await settle();
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(translate("en", "settings.legatus.failed"));
  mode = "fail";
  await act(async () => { toggle().click(); });
  await settle();
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(readOperatorSettings().legatus?.enabled).toBe(true);
});

test.each(["en", "uk"] as const)("%s: both surfaces recover the saved On state after a failed read", async locale => {
  setLocale(locale);
  const writes = serveRoute("owner");
  const initial = await render("settings");
  await act(async () => { initial().click(); });
  await settle();
  await act(async () => { root!.unmount(); });
  expect(readOperatorSettings().legatus?.enabled).toBe(true);

  const route = globalThis.fetch;
  for (const surface of ["settings", "onboarding"] as const) {
    let fail = true;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => fail ? Response.json({}, { status: 500 }) : route(url as string, init)) as unknown as typeof fetch;
    const toggle = await render(surface);
    expect(toggle()).toBeNull();
    expect(document.body.textContent).not.toContain(translate(locale, "settings.legatus.off"));
    expect(document.body.textContent).not.toContain(translate(locale, "settings.legatus.on"));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(translate(locale, "settings.legatus.unread"));
    fail = false;
    const retry = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === translate(locale, "settings.privacy.retry"))!;
    await act(async () => { retry.click(); });
    await settle();
    expect(toggle().disabled).toBe(false);
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    await act(async () => { root!.unmount(); });
    root = undefined;
  }
  expect(writes).toEqual([{ legatusEnabled: true }]);
});
