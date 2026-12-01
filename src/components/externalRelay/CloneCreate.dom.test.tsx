import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import { installOnboardingDom, jsonResponse, settle } from "@/test-helpers/onboardingDom";
import type { PairedRelay } from "@/lib/externalRelay/store";

const harness = installOnboardingDom();
installActEnv();
const { createRoot } = await import("react-dom/client");
const { ExternalRelaySection } = await import("./ExternalRelaySection");
const { resetEngineAccountsStoresForTests } = await import("@/hooks/useEngineAccounts");
const { setLocale } = await import("@/lib/i18n");

const CREATE_URL = "https://t.me/newbot/manager_bot/nichna_sova_bot";
const REQUEST_URL = "/api/external-relay/relays/celestia/clone-requests/draft";
const expires = "2026-10-11T12:00:00.000Z";
const request = {
  request_id: "draft", create_url: CREATE_URL, expires_at: expires,
  name: "Нічна Сова", username: "nichna_sova_bot", requestedAt: "2026-10-11T11:00:00.000Z",
};
const created = {
  request_id: "draft", target_id: "new", name: "Night Owl", username: "nichna_sova_bot",
  createdAt: "2026-10-11T11:02:00.000Z", photo_failed: false,
};
type CloneState = Pick<PairedRelay, "cloneRequest" | "cloneCreated" | "cloneResult">;
let mounted: { root: Root; host: HTMLDivElement } | null = null;

afterEach(async () => {
  if (mounted) {
    await act(async () => mounted?.root.unmount());
    mounted.host.remove();
    mounted = null;
  }
  setLocale("en");
});

async function mount(state: CloneState, features = ["clone_create"]) {
  const relay = {
    id: "celestia", origin: "https://relay.example", name: "Celestia", description: "",
    owner: { namespace: "telegram", id: "owner", display_name: "Operator", handle: null },
    pairedAt: "2026-10-11T10:00:00.000Z", paused: false, targets: [], features,
  };
  let current = state;
  resetEngineAccountsStoresForTests();
  harness.setRoute((url, init) => {
    if (url === "/api/external-relay") return jsonResponse({ relays: [{ ...relay, ...current }], pending: [], status: [] });
    if (url === "/api/external-relay/known") return jsonResponse({ known: [] });
    if (url.startsWith("/api/accounts")) return jsonResponse({ claude: { active: "", accounts: [] }, codex: { active: "", accounts: [] } });
    if (url === REQUEST_URL && init?.method === "GET") return jsonResponse({ request: { status: "pending" } });
    if (url === REQUEST_URL && init?.method === "DELETE") {
      current = {};
      return new Response(null, { status: 204 });
    }
    return undefined;
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = { root, host };
  await act(async () => root.render(<ExternalRelaySection />));
  await act(async () => settle());
  return host.querySelector<HTMLElement>("[data-external-relay='celestia']")!;
}

function withoutForm(card: HTMLElement) {
  expect(card.querySelector("input, textarea, form")).toBeNull();
  expect(card.textContent).not.toMatch(/Створити клона|Create a clone|Спробувати ще|Try again|Retry setup/);
}

const writes = () => harness.calls.filter(call => call.method !== "GET")
  .map(call => [call.method, call.url]);

test.each([false, true])("open request renders only Open Telegram and Cancel (%s portrait)", async photo => {
  setLocale("uk");
  const card = await mount({ cloneRequest: { ...request, ...(photo ? { photo: { kind: "file", preview: "data:image/jpeg;base64,fixture" } } : {}) } });
  withoutForm(card);
  const status = card.querySelector("[data-clone-waiting]")!;
  expect(status.textContent).toContain("Чекаємо на Telegram");
  expect(status.textContent).toContain(request.name);
  expect(status.textContent).toContain(`@${request.username}`);
  expect(status.querySelector("time")?.dateTime).toBe(expires);
  expect(Boolean(status.querySelector("[data-clone-portrait]"))).toBe(photo);
  expect(Array.from(status.querySelectorAll("a, button"), control => control.textContent)).toEqual(["Відкрити Telegram", "Скасувати"]);
  expect(status.querySelector("a")?.href).toBe(CREATE_URL);
  expect(writes()).toEqual([]);
  await act(async () => status.querySelector("button")?.click());
  await act(async () => settle());
  expect(writes()).toEqual([["DELETE", REQUEST_URL]]);
  expect(card.querySelector("[data-clone-waiting]")).toBeNull();
  withoutForm(card);
});

test("polls an open request with GET while the settings card is mounted", async () => {
  await mount({ cloneRequest: request });
  await act(async () => Bun.sleep(3100));
  expect(harness.calls.filter(call => call.url === REQUEST_URL).map(call => call.method)).toEqual(["GET"]);
  expect(writes()).toEqual([]);
});

const terminal: [string, CloneState, string, string | undefined][] = [
  ["created", { cloneResult: { ...created, status: "created" } }, "Clone “Night Owl” created", "https://t.me/nichna_sova_bot"],
  ["photo failed", { cloneResult: { ...created, status: "created", photo_failed: true } }, "The photo could not be set", "https://t.me/nichna_sova_bot"],
  ["setup failed", { cloneCreated: { ...created, setup: { failed: "route", code: "unreachable" } } }, "Setting it up to be answered by this install failed", "https://t.me/nichna_sova_bot"],
  ["expired", { cloneResult: { request_id: "draft", status: "expired" } }, "The time to create it in Telegram ran out", undefined],
  ["failed", { cloneResult: { request_id: "draft", status: "failed", reason: "clone_limit" } }, "The service could not create the clone", undefined],
];

test.each(terminal)("shows %s without creation or retry controls", async (_state, stored, message, href) => {
  const card = await mount(stored);
  withoutForm(card);
  expect(card.textContent).toContain(message);
  const status = card.querySelector("[data-clone-created], [data-clone-ended]")!;
  expect(status.querySelector("a")?.href).toBe(href);
  expect(status.querySelector("button")).toBeNull();
  expect(writes()).toEqual([]);
});

test("keeps setup failure text readable against the danger alert fill", async () => {
  const card = await mount({ cloneCreated: { ...created, setup: { failed: "route", code: "unreachable" } } });
  const alert = card.querySelector<HTMLElement>("[data-clone-setup-failed] [role=alert]")!;
  expect(alert.className).toContain("text-primary");
  expect(alert.className).not.toContain("text-danger");
});

test("keeps the empty state and gates the clone status on the descriptor", async () => {
  const card = await mount({ cloneRequest: request }, ["requester_context"]);
  expect(card.textContent).toContain("The relay service lists no targets for you yet.");
  expect(card.querySelector("[data-clone-waiting]")).toBeNull();
  withoutForm(card);
  expect(writes()).toEqual([]);
});
