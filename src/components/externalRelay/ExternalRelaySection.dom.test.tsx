import { afterEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { listedModels } from "@/lib/agent/models";
import type { TFunction } from "@/lib/i18n";

import { installActEnv } from "@/test-helpers/actEnv";
import { installOnboardingDom, jsonResponse, settle, typeInto } from "@/test-helpers/onboardingDom";

/*
 * The external relay's operator surface (docs/design/relay.md §B.9), every
 * state it draws: the connect form, the code and link while the owner acts in
 * the relay service, the identity to confirm, a pairing that ended there, a
 * paired relay with its targets folded to one row each and unfolded in place,
 * poller state, last outcome and last progress, the relay's ⋯ with pause and
 * disconnect, and the setup guide's step that pairs only once an account of
 * the chosen engine is signed in. The card holds settings only: nothing a
 * relay's chat said is shown or fetched here.
 */

const harness = installOnboardingDom();
installActEnv();
const { createRoot } = await import("react-dom/client");
const { ExternalRelaySection } = await import("./ExternalRelaySection");
const { RelayStep } = await import("@/components/onboarding/RelayStep");
const { resetEngineAccountsStoresForTests } = await import("@/hooks/useEngineAccounts");
const { setLocale } = await import("@/lib/i18n");
const { ExternalRelaySettingsDialog } = await import("./ExternalRelaySettingsDialog");

const OWNER = { namespace: "example", id: "owner-1", display_name: "Person A", handle: "@person_a" };
const target = (over: Record<string, unknown> = {}) => ({
  id: "bot-1", name: "Support bot", answered_by: "service", fallback: "service", enabled: true,
  engine: null, model: null, effort: null, project: null, concurrency: 1, hardCapMinutes: 30, ...over,
});
const relay = (over: Record<string, unknown> = {}) => ({
  id: "relay-1", origin: "https://relay.example", name: "Example relay", description: "Answers chat questions.",
  owner: OWNER, pairedAt: "2026-09-28T10:00:00.000Z", paused: false, targets: [target()], ...over,
});
const pending = (over: Record<string, unknown> = {}) => ({
  id: "pair-1", origin: "https://relay.example", name: "Example relay", description: "Answers chat questions.",
  code: "ABCD-EFGH", verify_url: "https://relay.example/pair?c=ABCD-EFGH", expires_at: new Date(Date.now() + 600_000).toISOString(),
  poll_interval_s: 3, ...over,
});
const signedIn = (id: string) => ({ id, label: id, kind: "managed", authPresent: true, authHealth: "authenticated", loginPending: false, loginState: "authenticated", deviceAuth: null });

let mounted: { root: Root; host: HTMLDivElement } | null = null;
afterEach(async () => {
  if (mounted) {
    const { root, host } = mounted;
    await act(async () => root.unmount());
    host.remove();
    mounted = null;
  }
});
async function mount(node: ReactNode): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = { root, host };
  await act(async () => root.render(node));
  await act(async () => settle());
  return host;
}
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
  await act(async () => settle());
};
/** Unfolds a target's row, where its engine, model, effort, concurrency, member limit and project are. */
const unfold = async (row: Element) => {
  if (row.querySelector("[data-external-relay-target-fold]")?.getAttribute("aria-expanded") !== "true") await click(row.querySelector("[data-external-relay-target-fold]"));
  return row;
};
const switchOf = (row: Element) => row.querySelector<HTMLButtonElement>("[data-external-relay-answered-by]")!;
/** The relay's ⋯ menu, opened, and its row named `label`. */
const menuRow = async (card: Element, label: string) => {
  await click(card.querySelector("[data-external-relay-menu] [data-bar-more]"));
  return Array.from(card.querySelectorAll<HTMLButtonElement>("[data-bar-more-menu] button")).find((button) => button.textContent === label);
};
function accounts(body: { claude?: unknown[]; codex?: unknown[] }): void {
  resetEngineAccountsStoresForTests();
  answers.accounts = { claude: { active: "", accounts: body.claude ?? [] }, codex: { active: "", accounts: body.codex ?? [] } };
}
const answers: { accounts: unknown; relay: unknown; relayStatus: number; pairing: unknown } = {
  accounts: { claude: { active: "", accounts: [] }, codex: { active: "", accounts: [] } },
  relay: { relays: [], pending: [], status: [] },
  relayStatus: 200,
  pairing: { status: "pending" },
};
function route(extra?: (url: string, init: RequestInit | undefined) => Response | Promise<Response> | undefined) {
  harness.setRoute((url, init) => {
    const answer = extra?.(url, init);
    if (answer) return answer;
    if (url.endsWith("/api/accounts")) return jsonResponse(answers.accounts);
    if (url.includes("/api/accounts/")) return jsonResponse({ cli: { present: false, reason: null }, active: "", accounts: [] });
    if (url === "/api/external-relay") return jsonResponse(answers.relay, answers.relayStatus);
    if (url.startsWith("/api/external-relay/pairings/") && (init?.method ?? "GET") === "GET") return jsonResponse({ pairing: answers.pairing });
    return undefined;
  });
}

test("a custom address, reached behind the disclosure, pairs and shows the code and the link while the owner acts in the service", async () => {
  accounts({ codex: [signedIn("work")] });
  answers.relay = { relays: [], pending: [], status: [] };
  answers.pairing = { status: "pending" };
  route((url, init) => url === "/api/external-relay/pairings" && init?.method === "POST" ? jsonResponse({ pairing: pending() }, 201) : undefined);
  const host = await mount(<ExternalRelaySection pairEngine="codex" />);
  expect(host.querySelector("[data-external-relay-connect]")).toBeNull();
  await click(host.querySelector("[data-external-relay-other-toggle]"));
  const form = host.querySelector("[data-external-relay-connect]")!;
  expect(form.textContent).toContain("Connect a relay service");
  await act(async () => typeInto(form.querySelector("input")!, "https://relay.example"));
  await act(async () => (form.querySelector("button[type=submit]") as HTMLButtonElement).click());
  await act(async () => settle());
  expect(harness.calls.find((call) => call.url === "/api/external-relay/pairings")?.body).toEqual({ url: "https://relay.example" });

  const waiting = host.querySelector("[data-external-relay-pairing]")!;
  expect(waiting.getAttribute("data-external-relay-pairing")).toBe("pending");
  expect(waiting.querySelector("[data-external-relay-code]")?.textContent).toBe("ABCD-EFGH");
  expect(waiting.querySelector("a")?.getAttribute("href")).toBe("https://relay.example/pair?c=ABCD-EFGH");
  expect(waiting.querySelector("a")?.getAttribute("rel")).toBe("noopener noreferrer");
  expect(waiting.textContent).toContain("Waiting for you to confirm in the relay service");

});

test("a pending pairing resumes on open: the identity to confirm, confirm sends its id, and unset targets take the chosen engine", async () => {
  accounts({ codex: [signedIn("work")] });
  answers.relay = { relays: [], pending: [pending()], status: [] };
  answers.pairing = { status: "awaiting_install", owner: OWNER, targets: [] };
  route((url, init) => {
    if (url === "/api/external-relay/pairings/pair-1" && init?.method === "POST") {
      answers.relay = { relays: [relay({ targets: [target({ engine: "codex", model: "gpt-6-astra" })] })], pending: [], status: [] };
      return jsonResponse({ relay: relay() });
    }
    if (url === "/api/external-relay/relays/relay-1" && init?.method === "PATCH") return jsonResponse({ relay: relay() });
    return undefined;
  });
  const paired: string[] = [];
  const host = await mount(<ExternalRelaySection pairEngine="codex" onPaired={(value) => paired.push(value.id)} />);
  const owner = host.querySelector("[data-external-relay-owner]");
  expect(owner?.textContent).toBe("The relay service says this is Person A (@person_a). Is this you?");
  await click(Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "Yes, pair"));
  expect(harness.calls.find((call) => call.url === "/api/external-relay/pairings/pair-1" && call.method === "POST")?.body).toEqual({ ownerId: "owner-1" });
  expect(harness.calls.find((call) => call.method === "PATCH")?.body).toEqual({ target: { id: "bot-1", engine: "codex", model: "gpt-6.1-sol" } });
  expect(paired).toEqual(["relay-1"]);
  expect(host.querySelector("[data-external-relay=relay-1]")).toBeTruthy();
  expect(host.querySelector("[data-external-relay-connect-area]")).toBeTruthy();
});

test("a pairing the service declined shows its reason as text and starts again", async () => {
  accounts({});
  answers.relay = { relays: [], pending: [pending({ verify_url: "javascript:alert(1)" })], status: [] };
  answers.pairing = { status: "denied", reason: "<b>not admitted</b>" };
  route();
  const host = await mount(<ExternalRelaySection />);
  const ended = host.querySelector("[data-external-relay-pairing]")!;
  expect(ended.getAttribute("data-external-relay-pairing")).toBe("denied");
  expect(ended.textContent).toContain("The relay service declined this pairing.");
  expect(ended.textContent).toContain("<b>not admitted</b>");
  expect(ended.querySelector("b")).toBeNull();
  /* Starting again is a new pairing: it carries the board's repeat icon, never a back chevron. */
  const again = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "Start again");
  expect(again?.querySelector("svg.lucide-rotate-ccw")).toBeTruthy();
  expect(again?.querySelector("svg.lucide-chevron-left")).toBeNull();
  await click(again);
  expect(host.querySelector("[data-external-relay-connect-area]")).toBeTruthy();
});

test("a relay-provided link that is not a web address is never rendered as one", async () => {
  accounts({});
  answers.relay = { relays: [], pending: [pending({ verify_url: "javascript:alert(1)" })], status: [] };
  answers.pairing = { status: "pending" };
  route();
  const host = await mount(<ExternalRelaySection />);
  expect(host.querySelector("[data-external-relay-code]")?.textContent).toBe("ABCD-EFGH");
  expect(host.querySelector("a")).toBeNull();
});

test("a paired relay: poller state, last outcome and progress, per-target settings, and no answering without a signed-in account", async () => {
  accounts({ claude: [signedIn("main")] });
  answers.relay = {
    relays: [relay({ targets: [
      target({ engine: "claude", model: "opus", effort: "low", concurrency: 2, answered_by: "install" }),
      target({ id: "bot-2", name: "Sales bot", engine: "codex", model: "gpt-6-astra" }),
      target({ id: "bot-3", name: "New bot" }),
    ] })],
    pending: [],
    status: [{ id: "relay-1", state: { state: "unreachable", lastOutcome: "declined:busy", lastOutcomeAt: "2026-09-28T10:05:00.000Z", lastProgress: { targetId: "bot-1", label: "Reading the thread", at: "2026-09-28T10:04:00.000Z" } }, running: { "bot-1": 1, "bot-2": 0, "bot-3": 0 } }],
  };
  route((url, init) => url === "/api/external-relay/relays/relay-1" && init?.method === "PATCH" ? jsonResponse({ relay: relay() }) : undefined);
  const host = await mount(<ExternalRelaySection />);
  const card = host.querySelector("[data-external-relay=relay-1]")!;
  expect(card.textContent).toContain("Paired as Person A (@person_a)");
  expect(card.querySelector("[data-external-relay-state]")?.getAttribute("data-external-relay-state")).toBe("unreachable");
  expect(card.querySelector("[data-external-relay-state]")?.className).toContain("text-warning");
  expect(card.querySelector("[data-external-relay-last-outcome]")?.textContent).toContain("Declined: the target was at its concurrency");
  /* The last progress names the target and the time; its label is only the line's tooltip. */
  const progress = card.querySelector("[data-external-relay-last-progress]")!;
  expect(progress.textContent).toContain("Support bot · ");
  expect(progress.getAttribute("title")).toBe("Reading the thread");

  /* Each target is one folded row: its model, running count and limit, and the switch. */
  const first = card.querySelector("[data-external-relay-target=bot-1]")!;
  expect(first.querySelector("[data-external-relay-running]")?.textContent).toBe("Opus 5.5 · 1 of 2 running · 10/h");
  /* The effort ladder belongs to the model, so it sits right after the model's name. */
  expect(first.querySelector("[data-external-relay-running] [data-effort-pills]")?.previousElementSibling?.textContent).toBe("Opus 5.5");
  expect(first.querySelector("[data-external-relay-target-fold]")?.getAttribute("aria-expanded")).toBe("false");
  expect(first.querySelectorAll("select")).toHaveLength(0);
  expect(switchOf(first).getAttribute("role")).toBe("switch");
  expect(switchOf(first).getAttribute("aria-checked")).toBe("true");
  expect(switchOf(first).getAttribute("aria-label")).toBe("Answered by this install · Support bot");

  /* Unfolded in place: the new-agent form's engine pills, model and effort, then concurrency and the member limit. */
  await unfold(first);
  expect(first.querySelector('[data-external-relay-engine] [role=radio][aria-checked="true"]')?.textContent).toBe("Claude");
  expect(Array.from(first.querySelectorAll("select")).map((select) => (select as HTMLSelectElement).value)).toEqual(["opus", "low", "2", ""]);
  expect(Array.from(first.querySelectorAll("select")).map((select) => select.getAttribute("aria-label"))).toEqual(["Model · Support bot", "Effort · Support bot", "At once · Support bot", "Project · Support bot"]);
  expect((first.querySelector("[data-external-relay-member-limit]") as HTMLInputElement).value).toBe("10");
  /* One row is open at a time. */
  const second = card.querySelector("[data-external-relay-target=bot-2]")!;
  await unfold(second);
  expect(first.querySelectorAll("select")).toHaveLength(0);

  /* Codex has no signed-in account: its target cannot be switched to this install. */
  expect(switchOf(second).disabled).toBe(true);
  expect(second.querySelector("[data-external-relay-running]")?.className).toContain("text-warning");
  expect(second.querySelector("[data-external-relay-no-account]")?.textContent).toBe("No Codex account is signed in here. Sign one in first.");

  /* A target with no engine yet says what it needs and cannot answer. */
  const third = card.querySelector("[data-external-relay-target=bot-3]")!;
  expect(switchOf(third).disabled).toBe(true);
  expect(third.querySelector("[data-external-relay-running]")?.textContent).toBe("Choose an engine and a model");

  /* Changing the engine sends that engine's default model and clears the effort. */
  await unfold(first);
  await click(Array.from(first.querySelectorAll("[data-external-relay-engine] [role=radio]")).find((radio) => radio.textContent === "Codex"));
  expect(harness.calls.find((call) => call.method === "PATCH")?.body).toEqual({ target: { id: "bot-1", engine: "codex", model: "gpt-6.1-sol", effort: null } });
});

/** Picks `value` in a select as the operator would, firing its change. */
const choose = async (select: HTMLSelectElement | null | undefined, value: string) => {
  expect(select).toBeTruthy();
  await act(async () => { select!.value = value; select!.dispatchEvent(new window.Event("change", { bubbles: true })); });
  await act(async () => settle());
};

test("the model keeps the effort only where the new model has it, and the effort and concurrency save what was picked", async () => {
  accounts({ codex: [signedIn("work")] });
  answers.relay = { relays: [relay({ targets: [target({ engine: "codex", model: "gpt-6-astra", effort: "ultra", concurrency: 1, answered_by: "install" })] })], pending: [], status: [] };
  route((url, init) => url === "/api/external-relay/relays/relay-1" && init?.method === "PATCH" ? jsonResponse({ relay: relay() }) : undefined);
  const host = await mount(<ExternalRelaySection />);
  const row = await unfold(host.querySelector("[data-external-relay-target=bot-1]")!);
  const select = (label: string) => row.querySelector<HTMLSelectElement>(`select[aria-label="${label} · Support bot"]`);
  const patches = () => harness.calls.filter((call) => call.method === "PATCH").map((call) => [call.url, call.body]);

  /* GPT-6.1 Terra has «ultra» too, so the effort goes along; GPT-6 Luna has no «ultra», so it falls back to the default. */
  await choose(select("Model"), "gpt-6.1-terra");
  await choose(select("Model"), "gpt-6-luna");
  /* An effort is saved as picked, and «Default» as none. */
  await choose(select("Effort"), "high");
  await choose(select("Effort"), "");
  await choose(select("At once"), "3");
  expect(patches()).toEqual([
    ["/api/external-relay/relays/relay-1", { target: { id: "bot-1", model: "gpt-6.1-terra", effort: "ultra" } }],
    ["/api/external-relay/relays/relay-1", { target: { id: "bot-1", model: "gpt-6-luna", effort: null } }],
    ["/api/external-relay/relays/relay-1", { target: { id: "bot-1", effort: "high" } }],
    ["/api/external-relay/relays/relay-1", { target: { id: "bot-1", effort: null } }],
    ["/api/external-relay/relays/relay-1", { target: { id: "bot-1", concurrency: 3 } }],
  ]);
});

test("a target saved on a retired model keeps it selected under its label beside only the current choices", async () => {
  accounts({ codex: [signedIn("work")], claude: [signedIn("main")] });
  answers.relay = { relays: [relay({ targets: [
    target({ engine: "codex", model: "gpt-5.6-sol", effort: "high", answered_by: "install" }),
    target({ id: "bot-2", name: "Sales bot", engine: "claude", model: "claude-haiku-4-5", answered_by: "install" }),
    target({ id: "bot-3", name: "Cloud bot", engine: "codex-cloud", model: "gpt-6.1-sol", answered_by: "install" }),
  ] })], pending: [], status: [] };
  const earlier = harness.calls.length;
  const host = await mount(<ExternalRelaySection />);
  const modelOf = async (id: string, name: string) => {
    const row = await unfold(host.querySelector(`[data-external-relay-target=${id}]`)!);
    const select = row.querySelector<HTMLSelectElement>(`select[aria-label="Model · ${name}"]`)!;
    return { value: select.value, chosen: select.selectedOptions[0]?.textContent, options: Array.from(select.options).map((option) => option.value) };
  };
  expect(await modelOf("bot-1", "Support bot")).toEqual({ value: "gpt-5.6-sol", chosen: "GPT-5.6-Sol", options: [...listedModels("codex").map((option) => option.id), "gpt-5.6-sol"] });
  expect(await modelOf("bot-2", "Sales bot")).toEqual({ value: "claude-haiku-4-5", chosen: "Haiku 4.5", options: [...listedModels("claude").map((option) => option.id), "claude-haiku-4-5"] });
  // The existing Cloud selection stays selected beside the GPT-6.2 additions.
  expect(await modelOf("bot-3", "Cloud bot")).toEqual({ value: "gpt-6.1-sol", chosen: "GPT-6.1-Sol", options: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol"] });
  // Reading a saved choice writes nothing back.
  expect(harness.calls.slice(earlier).filter((call) => call.method === "PATCH")).toEqual([]);
});

test("the switch routes a target to this install or back to the service, and the card fetches nothing a chat said", async () => {
  accounts({ claude: [signedIn("main")] });
  answers.relay = { relays: [relay({ targets: [target({ engine: "claude", model: "opus" }), target({ id: "bot-2", name: "Sales bot", engine: "claude", model: "opus", answered_by: "install" })] })], pending: [], status: [] };
  route((url, init) => url.startsWith("/api/external-relay/relays/relay-1/targets/") && init?.method === "PATCH" ? jsonResponse({ target: {} }) : undefined);
  const host = await mount(<ExternalRelaySection />);
  const card = host.querySelector("[data-external-relay=relay-1]")!;
  await click(switchOf(card.querySelector("[data-external-relay-target=bot-1]")!));
  await click(switchOf(card.querySelector("[data-external-relay-target=bot-2]")!));
  expect(harness.calls.filter((call) => call.method === "PATCH").map((call) => [call.url, call.body])).toEqual([
    ["/api/external-relay/relays/relay-1/targets/bot-1", { answered_by: "install" }],
    ["/api/external-relay/relays/relay-1/targets/bot-2", { answered_by: "service" }],
  ]);
  for (const row of card.querySelectorAll("[data-external-relay-target]")) await unfold(row);
  expect(harness.calls.some((call) => call.url.includes("/answers") || call.url.includes("/conversations"))).toBe(false);
  expect(card.querySelector("[data-external-relay-answers], [data-external-relay-answers-toggle], [data-external-relay-exchange]")).toBeNull();
});

test("a relay whose credential was refused reads as an error, and a paused one offers Resume and its failed targets refresh", async () => {
  accounts({});
  answers.relay = {
    relays: [relay(), relay({ id: "relay-2", name: "Second relay", paused: true })],
    pending: [],
    status: [
      { id: "relay-1", state: { state: "credential_rejected", lastOutcome: null, lastOutcomeAt: null, lastProgress: null }, running: {} },
      { id: "relay-2", state: { state: "paused", lastOutcome: "targets:unreachable", lastOutcomeAt: null, lastProgress: null }, running: {} },
    ],
  };
  route((url, init) => url === "/api/external-relay/relays/relay-2" && init?.method === "PATCH" ? jsonResponse({ relay: relay() }) : undefined);
  const host = await mount(<ExternalRelaySection />);
  const refused = host.querySelector("[data-external-relay=relay-1] [data-external-relay-state]")!;
  expect(refused.textContent).toBe("The service no longer accepts this pairing. Disconnect and pair again.");
  expect(refused.className).toContain("text-danger");
  expect(host.querySelector("[data-external-relay=relay-1] [data-external-relay-last-outcome]")?.textContent).toBe("None yet");
  const paused = host.querySelector("[data-external-relay=relay-2]")!;
  expect(paused.querySelector("[data-external-relay-state]")?.getAttribute("data-external-relay-state")).toBe("paused");
  // A targets refresh that failed keeps the list and says why.
  expect(paused.querySelector("[data-external-relay-last-outcome]")?.textContent).toBe("Could not refresh the targets. The relay service could not be reached.");
  await click(await menuRow(paused, "Resume"));
  expect(harness.calls.find((call) => call.method === "PATCH")?.body).toEqual({ paused: false });
  /* Pause and Disconnect sit behind the relay's ⋯. */
  expect(await menuRow(host.querySelector("[data-external-relay=relay-1]")!, "Pause")).toBeTruthy();
  const disconnect = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-external-relay=relay-1] [data-bar-more-menu] button")).find((button) => button.textContent === "Disconnect");
  await click(disconnect);
  expect(harness.calls.find((call) => call.method === "DELETE")?.url).toBe("/api/external-relay/relays/relay-1");
});

test("a staging Viewer says relays are off there", async () => {
  accounts({});
  answers.relayStatus = 409;
  answers.relay = { error: "staging" };
  route();
  const host = await mount(<ExternalRelaySection />);
  expect(host.querySelector("[role=alert]")?.textContent).toBe("This is a staging Delegatus, where relays stay off.");
  answers.relayStatus = 200;
});

const engineState = (engine: "claude" | "codex", list: ReturnType<typeof signedIn>[]) => ({
  engine, accounts: list, active: list[0]?.id ?? "", identityVersion: 0, status: "ready", notice: null, challenge: null, mutation: null, migration: null, autoBalance: null,
}) as unknown as Parameters<typeof RelayStep>[0]["claude"];

test("the setup guide's step pairs only when an account of the chosen engine is signed in", async () => {
  accounts({ claude: [signedIn("main")] });
  answers.relay = { relays: [], pending: [], status: [] };
  route();
  const gone: string[] = [];
  const reported: boolean[] = [];
  const props = { claude: engineState("claude", [signedIn("main")]), codex: engineState("codex", []), onGoEngines: () => gone.push("engines"), onPaired: () => {}, onHasRelay: (paired: boolean) => reported.push(paired), onSkip: () => gone.push("skip") };
  const host = await mount(<RelayStep {...props} />);
  expect(host.querySelector("[data-onboarding-relay-engine=claude]")?.getAttribute("aria-checked")).toBe("true");
  expect(host.querySelector("[data-onboarding-relay-account]")?.getAttribute("data-onboarding-relay-account")).toBe("signed-in");
  expect((host.querySelector("[data-external-relay-connect-known=celestia]") as HTMLButtonElement).disabled).toBe(false);
  await click(host.querySelector("[data-external-relay-other-toggle]"));
  expect((host.querySelector("[data-external-relay-connect] input") as HTMLInputElement).disabled).toBe(false);

  await click(host.querySelector("[data-onboarding-relay-engine=codex]"));
  expect(host.querySelector("[data-onboarding-relay-account]")?.getAttribute("data-onboarding-relay-account")).toBe("signed-out");
  expect(host.textContent).toContain("No Codex account is signed in here. Sign one in first.");
  expect((host.querySelector("[data-external-relay-connect] input") as HTMLInputElement).disabled).toBe(true);
  expect((host.querySelector("[data-external-relay-connect-known=celestia]") as HTMLButtonElement).disabled).toBe(true);
  await click(Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "Go to Accounts"));
  await click(host.querySelector("[data-onboarding-relay-skip]"));
  expect(gone).toEqual(["engines", "skip"]);
  expect(reported.at(-1)).toBe(false);
});

test("the setup guide's step reports a relay paired earlier and offers no Skip while one is paired", async () => {
  accounts({ claude: [signedIn("main")] });
  answers.relay = { relays: [relay()], pending: [], status: [] };
  route();
  const reported: boolean[] = [];
  const props = { claude: engineState("claude", [signedIn("main")]), codex: engineState("codex", []), onGoEngines: () => {}, onPaired: () => {}, onHasRelay: (paired: boolean) => reported.push(paired), onSkip: () => {} };
  const host = await mount(<RelayStep {...props} />);
  expect(host.querySelector("[data-external-relay=relay-1]")).not.toBeNull();
  expect(reported.at(-1)).toBe(true);
  expect(host.querySelector("[data-onboarding-relay-skip]")).toBeNull();
});

test("in Ukrainian the relay surface writes times and dates as uk-UA does, on a 24-hour clock to the minute", async () => {
  accounts({ claude: [signedIn("main")] });
  const outcomeAt = "2026-09-28T17:08:43.000Z";
  const progressAt = "2026-09-28T17:07:10.000Z";
  const pairedAt = "2026-09-27T17:27:16.000Z";
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  answers.relay = {
    relays: [relay({ pairedAt, targets: [target({ engine: "claude", model: "opus", effort: "low" })] })],
    pending: [pending({ id: "pair-2", expires_at: expiresAt })],
    status: [{ id: "relay-1", state: { state: "polling", lastOutcome: "answered", lastOutcomeAt: outcomeAt, lastProgress: { targetId: "bot-1", label: "Пишу відповідь", at: progressAt } }, running: {} }],
  };
  answers.pairing = { status: "pending" };
  route();
  setLocale("uk");
  try {
    const host = await mount(<ExternalRelaySection />);
    const card = host.querySelector("[data-external-relay=relay-1]")!;
    const minute = (at: string) => new Date(at).toLocaleTimeString("uk-UA", { hour: "2-digit", minute: "2-digit" });
    expect(card.querySelector("[data-external-relay-last-outcome]")?.textContent).toBe(`Відповіли · ${minute(outcomeAt)}`);
    expect(card.querySelector("[data-external-relay-last-progress]")?.textContent).toBe(`Support bot · ${minute(progressAt)}`);
    /* The pairing date is short: day, month's abbreviation and the minute, without seconds or this year. */
    expect(card.querySelector("[data-external-relay-paired-at]")?.textContent).toBe(`Під’єднано як Person A (@person_a) · ${new Date(pairedAt).toLocaleString("uk-UA", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`);
    expect(card.querySelector("[data-external-relay-paired-at]")?.textContent).toMatch(/вер\./);
    const pairing = host.querySelector("[data-external-relay-pairing]")!;
    expect(pairing.textContent).toContain(`Код дійсний до ${minute(expiresAt)}.`);
    for (const text of [pairing.textContent, card.textContent]) {
      expect(text).not.toMatch(/AM|PM/);
      expect(text).not.toMatch(/\d:\d{2}:\d{2}/);
      expect(text).not.toMatch(/\d{2}\.\d{2}\.2026/);
    }
    await unfold(card.querySelector("[data-external-relay-target=bot-1]")!);
    const effort = card.querySelector<HTMLSelectElement>('select[aria-label^="Зусилля"]')!;
    expect(card.querySelector("[data-external-relay-running]")?.textContent).toContain("10/год");
    expect(effort.value).toBe("low");
    expect(effort.selectedOptions[0]?.textContent).toBe("низькі");
    expect(Array.from(effort.options).map((option) => option.value)).toContain("xhigh");
    expect(Array.from(effort.options).map((option) => option.textContent)).toContain("дуже високі");
  } finally {
    setLocale("en");
  }
});

test("a pairing from another year names its year; English times are on the same 24-hour clock", async () => {
  accounts({ claude: [signedIn("main")] });
  const pairedAt = "2025-03-04T09:14:00.000Z";
  answers.relay = { relays: [relay({ pairedAt })], pending: [], status: [{ id: "relay-1", state: { state: "polling", lastOutcome: "answered", lastOutcomeAt: "2026-09-28T17:08:43.000Z", lastProgress: null }, running: {} }] };
  route();
  const host = await mount(<ExternalRelaySection />);
  const card = host.querySelector("[data-external-relay=relay-1]")!;
  expect(card.querySelector("[data-external-relay-paired-at]")?.textContent).toBe(`Paired as Person A (@person_a) · ${new Date(pairedAt).toLocaleString("en-US", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}`);
  expect(card.querySelector("[data-external-relay-paired-at]")?.textContent).toMatch(/Mar \d+, 2025/);
  expect(card.querySelector("[data-external-relay-last-outcome]")?.textContent).toMatch(/^Answered · \d{2}:\d{2}$/);
  expect(card.textContent).not.toMatch(/AM|PM/);
});

test("the settings dialog explains what a relay is until one is paired, then opens on the relay", async () => {
  accounts({ claude: [signedIn("main")] });
  answers.relay = { relays: [], pending: [], status: [] };
  route();
  let host = await mount(<ExternalRelaySettingsDialog onClose={() => {}} />);
  expect(host.querySelector("[data-external-relay-intro]")?.textContent).toContain("A relay service can send this install questions");
  await act(async () => mounted!.root.unmount());
  host.remove();
  mounted = null;

  answers.relay = { relays: [relay()], pending: [], status: [] };
  host = await mount(<ExternalRelaySettingsDialog onClose={() => {}} />);
  expect(host.querySelector("[data-external-relay=relay-1]")).toBeTruthy();
  expect(host.querySelector("[data-external-relay-intro]")).toBeNull();
});

test("a refusal made by this install, or its own failure, never reads as the relay service's refusal", async () => {
  const { relayErrorText } = await import("./relayWords");
  const { translate } = await import("@/lib/i18n");
  for (const locale of ["en", "uk"] as const) {
    const t: TFunction = (key, params) => translate(locale, key, params);
    for (const code of ["refused_here", "local_error"]) {
      const text = relayErrorText(t, code);
      expect(text).toContain("Delegatus");
      expect(text).not.toBe(t("externalRelay.error.other", { code }));
      expect(text).not.toMatch(/relay service|Сервіс/i);
    }
  }
});

const CELESTIA = "https://chatmoderator.botfather.dev";
const celestiaPending = (over: Record<string, unknown> = {}) => pending({
  origin: CELESTIA, name: "Celestia Connect", description: "", verify_url: "https://t.me/celestia_bot?start=pair-ABCD", ...over,
});
type FakeWindow = { opener: unknown; closed: boolean; location: { href: string }; document: { body: { textContent: string } }; close: () => void };
/** Stands in for `window.open` and records what the click did with the window it opened. */
function windowOpen(mode: "opens" | "blocked") {
  const opened: { url: string | undefined; target: string | undefined; win: FakeWindow }[] = [];
  const win: FakeWindow = { opener: "page", closed: false, location: { href: "about:blank" }, document: { body: { textContent: "" } }, close() { this.closed = true; } };
  (harness.dom as unknown as { open: unknown }).open = (url?: string, target?: string) => {
    if (mode === "blocked") return null;
    opened.push({ url, target, win });
    return win;
  };
  return { opened, win };
}
const knownButton = (host: HTMLElement) => host.querySelector<HTMLButtonElement>("[data-external-relay-connect-known=celestia]");

test("the Celestia button leads, shows its icon and description from the descriptor, and the address field stays behind a disclosure", async () => {
  accounts({ claude: [signedIn("main")] });
  answers.relay = { relays: [relay()], pending: [], status: [] };
  route((url) => url === "/api/external-relay/known" ? jsonResponse({ known: [{ id: "celestia", name: "Celestia", origin: CELESTIA, description: "Answers on your own machine.", iconUrl: `${CELESTIA}/.well-known/celestia-connect.jpg` }] }) : undefined);
  const host = await mount(<ExternalRelaySection />);
  const section = host.querySelector("[data-external-relay-section]")!;
  expect(section.firstElementChild?.getAttribute("data-external-relay-connect-area")).toBe("");
  const block = host.querySelector("[data-external-relay-known=celestia]")!;
  expect(knownButton(host)?.textContent).toBe("Connect Celestia");
  expect(block.textContent).toContain("Answers on your own machine.");
  expect(block.querySelector("img")?.getAttribute("src")).toBe(`${CELESTIA}/.well-known/celestia-connect.jpg`);
  expect(host.querySelector("[data-external-relay-connect]")).toBeNull();
  const toggle = host.querySelector("[data-external-relay-other-toggle]")!;
  expect(toggle.textContent).toBe("Other address…");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector("[data-external-relay-connect] input")).toBeTruthy();
  await click(toggle);
  expect(host.querySelector("[data-external-relay-connect]")).toBeNull();
});

test("with no descriptor the button still works under the listed name, and a connected Celestia replaces the button", async () => {
  accounts({});
  answers.relay = { relays: [], pending: [], status: [] };
  route();
  const host = await mount(<ExternalRelaySection />);
  expect(knownButton(host)?.textContent).toBe("Connect Celestia");
  expect(host.querySelector("[data-external-relay-monogram]")?.textContent).toBe("C");
  answers.relay = { relays: [relay({ origin: CELESTIA, name: "Celestia Connect" })], pending: [], status: [] };
  const connected = await mount(<ExternalRelaySection />);
  expect(knownButton(connected)).toBeNull();
  expect(connected.querySelector("[data-external-relay]")?.textContent).toContain("Celestia Connect");
  expect(connected.querySelector("[data-external-relay-other-toggle]")).toBeTruthy();
});

test("one click pairs with the built-in origin, opens the window inside the click and points it at the verify link", async () => {
  accounts({ claude: [signedIn("main")] });
  answers.relay = { relays: [], pending: [], status: [] };
  answers.pairing = { status: "pending" };
  const { opened, win } = windowOpen("opens");
  let release: (value: Response) => void = () => {};
  const held = new Promise<Response>((resolve) => { release = resolve; });
  route((url, init) => url === "/api/external-relay/pairings" && init?.method === "POST" ? held : undefined);
  const host = await mount(<ExternalRelaySection />);
  // The click itself: the window is already open while the pairing request is still in flight.
  await act(async () => knownButton(host)!.click());
  expect(opened).toHaveLength(1);
  expect(opened[0]!.url).toBe("about:blank");
  expect(opened[0]!.target).toBe("_blank");
  expect(win.opener).toBeNull();
  expect(win.location.href).toBe("about:blank");
  expect(harness.calls.find((call) => call.url === "/api/external-relay/pairings")?.body).toEqual({ url: CELESTIA });

  await act(async () => { release(jsonResponse({ pairing: celestiaPending() }, 201)); await settle(); });
  expect(win.location.href).toBe("https://t.me/celestia_bot?start=pair-ABCD");
  expect(win.closed).toBe(false);
  expect(opened).toHaveLength(1);
  const card = host.querySelector("[data-external-relay-pairing]")!;
  expect(card.querySelector("[data-external-relay-code]")?.textContent).toBe("ABCD-EFGH");
  expect(card.textContent).toContain("Waiting for you to confirm in the relay service");
  expect(card.querySelector("a")?.getAttribute("data-external-relay-link")).toBe("again");
  expect(card.querySelector("a")?.textContent).toBe("Open the pairing page again");
});

test("when the browser blocks the window, the pairing card offers the link as the way in", async () => {
  accounts({ claude: [signedIn("main")] });
  answers.relay = { relays: [], pending: [], status: [] };
  answers.pairing = { status: "pending" };
  windowOpen("blocked");
  route((url, init) => url === "/api/external-relay/pairings" && init?.method === "POST" ? jsonResponse({ pairing: celestiaPending() }, 201) : undefined);
  const host = await mount(<ExternalRelaySection />);
  await click(knownButton(host));
  const link = host.querySelector("[data-external-relay-pairing] a")!;
  expect(link.getAttribute("href")).toBe("https://t.me/celestia_bot?start=pair-ABCD");
  expect(link.getAttribute("data-external-relay-link")).toBe("open");
  expect(link.textContent).toBe("Open the relay service's pairing page");
  expect(host.querySelector("[data-external-relay-code]")?.textContent).toBe("ABCD-EFGH");
});

test("a pairing with no usable link closes the window it opened, and a failed start closes it too", async () => {
  accounts({ claude: [signedIn("main")] });
  answers.relay = { relays: [], pending: [], status: [] };
  answers.pairing = { status: "pending" };
  const first = windowOpen("opens");
  route((url, init) => url === "/api/external-relay/pairings" && init?.method === "POST" ? jsonResponse({ pairing: celestiaPending({ verify_url: "javascript:alert(1)" }) }, 201) : undefined);
  const host = await mount(<ExternalRelaySection />);
  await click(knownButton(host));
  expect(first.win.closed).toBe(true);
  expect(first.win.location.href).toBe("about:blank");
  expect(host.querySelector("[data-external-relay-pairing] a")).toBeNull();
  expect(host.querySelector("[data-external-relay-code]")?.textContent).toBe("ABCD-EFGH");
});

test("the window follows only an https verify link on the relay's origin or its verify channel; any other link closes it and stays in the card", async () => {
  accounts({ claude: [signedIn("main")] });
  answers.pairing = { status: "pending" };
  const cases: { verify: string; navigates: boolean }[] = [
    { verify: "https://t.me/celestia_bot?start=pair-ABCD", navigates: true },
    { verify: `${CELESTIA}/pair?c=ABCD-EFGH`, navigates: true },
    { verify: `${CELESTIA.replace(/^https:/, "http:")}/pair`, navigates: false },
    { verify: "https://elsewhere.example/pair", navigates: false },
    { verify: "http://elsewhere.example/pair", navigates: false },
  ];
  for (const { verify, navigates } of cases) {
    answers.relay = { relays: [], pending: [], status: [] };
    const { win } = windowOpen("opens");
    route((url, init) => url === "/api/external-relay/pairings" && init?.method === "POST" ? jsonResponse({ pairing: celestiaPending({ verify_url: verify }) }, 201) : undefined);
    const host = await mount(<ExternalRelaySection />);
    await click(knownButton(host));
    expect(win.location.href).toBe(navigates ? verify : "about:blank");
    expect(win.closed).toBe(!navigates);
    const link = host.querySelector("[data-external-relay-pairing] a");
    expect(link?.getAttribute("data-external-relay-link")).toBe(navigates ? "again" : "open");
    if (!navigates) expect(link?.getAttribute("href")).toBe(verify);
  }
});

test("a service that is not available over https yet reads as that, in English and Ukrainian, and closes the window", async () => {
  accounts({ claude: [signedIn("main")] });
  answers.relay = { relays: [], pending: [], status: [] };
  const { win } = windowOpen("opens");
  route((url, init) => url === "/api/external-relay/pairings" && init?.method === "POST" ? jsonResponse({ error: "http_public" }, 409) : undefined);
  const host = await mount(<ExternalRelaySection />);
  await click(knownButton(host));
  const block = host.querySelector("[data-external-relay-known=celestia]")!;
  expect(block.querySelector("[role=alert]")?.textContent).toBe("This service is not available over a secure connection yet. Try again later.");
  expect(win.closed).toBe(true);
  expect(block.querySelector("[role=alert]")?.textContent).not.toMatch(/http_public|refused \(/);
  expect(knownButton(host)?.disabled).toBe(false);
  const { relayErrorText } = await import("./relayWords");
  const { translate } = await import("@/lib/i18n");
  expect(relayErrorText((key, params) => translate("uk", key, params), "http_public")).toBe("Сервіс поки що недоступний через захищене з’єднання. Спробуйте пізніше.");
});

test("a first Celestia connection takes the signed-in engine's default model and is answered by this install", async () => {
  accounts({ claude: [signedIn("main")] });
  answers.relay = { relays: [], pending: [celestiaPending()], status: [] };
  answers.pairing = { status: "awaiting_install", owner: OWNER, targets: [] };
  const celestia = relay({ origin: CELESTIA, name: "Celestia Connect", targets: [target(), target({ id: "bot-2", name: "Other chat", answered_by: "install" })] });
  route((url, init) => {
    if (url === "/api/external-relay/pairings/pair-1" && init?.method === "POST") return jsonResponse({ relay: celestia });
    if (init?.method === "PATCH") return jsonResponse({ relay: celestia, target: {} });
    return undefined;
  });
  const host = await mount(<ExternalRelaySection />);
  expect(host.querySelector("[data-external-relay-owner]")?.textContent).toBe("The relay service says this is Person A (@person_a). Is this you?");
  await click(Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "Yes, pair"));
  const patches = harness.calls.filter((call) => call.method === "PATCH");
  const { defaultModelFor } = await import("@/lib/agent/models");
  expect(patches.map((call) => [call.url, call.body])).toEqual([
    ["/api/external-relay/relays/relay-1", { target: { id: "bot-1", engine: "claude", model: defaultModelFor("claude") } }],
    ["/api/external-relay/relays/relay-1/targets/bot-1", { answered_by: "install" }],
    ["/api/external-relay/relays/relay-1", { target: { id: "bot-2", engine: "claude", model: defaultModelFor("claude") } }],
  ]);
});

test("a first Celestia connection with no signed-in account leaves the targets for the operator", async () => {
  accounts({});
  answers.relay = { relays: [], pending: [celestiaPending()], status: [] };
  answers.pairing = { status: "awaiting_install", owner: OWNER, targets: [] };
  const celestia = relay({ origin: CELESTIA, name: "Celestia Connect" });
  route((url, init) => url === "/api/external-relay/pairings/pair-1" && init?.method === "POST" ? jsonResponse({ relay: celestia }) : undefined);
  const host = await mount(<ExternalRelaySection />);
  await click(Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "Yes, pair"));
  expect(harness.calls.filter((call) => call.method === "PATCH")).toEqual([]);
});

test("in Ukrainian the button, its lead and the disclosure are written in Ukrainian", async () => {
  accounts({ claude: [signedIn("main")] });
  answers.relay = { relays: [], pending: [], status: [] };
  route();
  setLocale("uk");
  try {
    const host = await mount(<ExternalRelaySection />);
    expect(knownButton(host)?.textContent).toBe("Під’єднати Celestia");
    expect(host.querySelector("[data-external-relay-known]")?.textContent).toContain("Celestia відкриється в новій вкладці.");
    expect(host.querySelector("[data-external-relay-other-toggle]")?.textContent).toBe("Інша адреса…");
  } finally {
    setLocale("en");
  }
});

test("the member limit shows the default, saves a number on leaving the field, and saves an empty field as no limit", async () => {
  accounts({ claude: [signedIn("main")] });
  answers.relay = { relays: [relay({ targets: [target({ engine: "claude", model: "opus", answered_by: "install" })] })], pending: [], status: [] };
  route((url, init) => url === "/api/external-relay/relays/relay-1" && init?.method === "PATCH" ? jsonResponse({ relay: relay() }) : undefined);
  const host = await mount(<ExternalRelaySection />);
  const row = await unfold(host.querySelector("[data-external-relay-target=bot-1]")!);
  const field = row.querySelector("[data-external-relay-member-limit]") as HTMLInputElement;
  expect(field.value).toBe("10");
  expect(row.textContent).toContain("Answers per member per hour");
  expect(row.textContent).toContain("The owner and chat admins are not counted.");
  const patches = () => harness.calls.filter((call) => call.method === "PATCH").map((call) => call.body);
  await act(async () => { field.focus(); });
  await act(async () => typeInto(field, "3"));
  await act(async () => { field.blur(); });
  await act(async () => settle());
  expect(patches()).toEqual([{ target: { id: "bot-1", memberLimitPerHour: 3 } }]);
  await act(async () => { field.focus(); });
  await act(async () => typeInto(field, ""));
  await act(async () => { field.blur(); });
  await act(async () => settle());
  expect(patches().at(-1)).toEqual({ target: { id: "bot-1", memberLimitPerHour: null } });
});


test("the settings render server-derived grant status and review destination without a grant switch", async () => {
  accounts({ codex: [signedIn("work")] });
  answers.relay = { relays: [relay({ targets: [
    target({ grantStatus: "active" }),
    target({ id: "bot-2", name: "Other bot", grantStatus: "suspended" }),
    target({ id: "bot-3", grantStatus: "none" }),
  ] })], pending: [], status: [], reviewDestination: { targetName: "Other bot", installationOwner: false } };
  route();
  const host = await mount(<ExternalRelaySection />);
  expect(host.querySelector("[data-external-relay-review-destination]")?.textContent)
    .toBe("Prototype reviews go to the pairing owner’s private chat with Other bot.");
  const rows = Array.from(host.querySelectorAll("[data-external-relay-target]"));
  const statuses = async () => {
    const rendered = [];
    for (const row of rows) {
      await unfold(row);
      rendered.push(row.querySelector("[data-external-relay-grant-status]")?.textContent);
    }
    return rendered;
  };
  expect(rows[0]?.querySelector("[data-external-relay-grant-caption]")?.textContent).toBe("Active grants");
  expect(await statuses()).toEqual(["Active grants", "Suspended grants", "No grants"]);
  expect(host.querySelectorAll('[role="switch"]')).toHaveLength(rows.length);
  try {
    await act(async () => setLocale("uk"));
    expect(host.querySelector("[data-external-relay-review-destination]")?.textContent)
      .toBe("Рев’ю прототипів надходять у приватний чат власника підключення з Other bot.");
    expect(await statuses()).toEqual(["Дозволи діють", "Дозволи призупинено", "Дозволів немає"]);
  } finally { await act(async () => setLocale("en")); }
});

test("the selected installation owner's review destination is described in both languages", async () => {
  answers.relay = { relays: [relay()], pending: [], status: [],
    reviewDestination: { targetName: "Installation bot", installationOwner: true } };
  route();
  const host = await mount(<ExternalRelaySection />);
  const notice = host.querySelector("[data-external-relay-review-destination]")!;
  expect(notice.textContent).toBe("Prototype reviews go to the installation owner’s private chat with Installation bot.");
  try {
    await act(async () => setLocale("uk"));
    expect(notice.textContent).toBe("Рев’ю прототипів надходять у приватний чат власника інсталяції з Installation bot.");
  } finally { await act(async () => setLocale("en")); }
});

for (const locale of ["en", "uk"] as const) test(`an unresolved owner stop stays visible in relay settings (${locale})`, async () => {
  accounts({ claude: [signedIn("main")] });
  answers.relay = { relays: [relay()], pending: [], status: [{ id: "relay-1", state: {
    state: "paused", lastOutcome: "owner_stop_pending", lastOutcomeAt: null, lastProgress: null }, running: {} }] };
  route(); setLocale(locale);
  try {
    const host = await mount(<ExternalRelaySection />);
    expect(host.querySelector("[data-external-relay-last-outcome]")?.textContent).toBe(locale === "en"
      ? "Owner turn is still stopping; Delegatus will retry." : "Запуск власника ще зупиняється; Delegatus повторить спробу.");
  } finally { setLocale("en"); }
});

test("a retained custody alarm shows beside the last request's own result", async () => {
  accounts({ claude: [signedIn("main")] });
  const state = { state: "polling", lastOutcome: "answered", lastOutcomeAt: "2026-09-28T17:08:43.000Z", lastProgress: null };
  answers.relay = { relays: [relay()], pending: [], status: [{ id: "relay-1", state: { ...state, alarm: "owner_stop_quarantined", alarmAt: "2026-09-28T17:00:00.000Z" }, running: {} }] };
  route();
  const host = await mount(<ExternalRelaySection />);
  const outcome = host.querySelector("[data-external-relay-last-outcome]")?.textContent;
  expect(host.querySelector("[data-external-relay-alarm]")?.getAttribute("data-external-relay-alarm")).toBe("owner_stop_quarantined");
  answers.relay = { relays: [relay()], pending: [], status: [{ id: "relay-1", state: { ...state, alarm: null, alarmAt: null }, running: {} }] };
  const calm = await mount(<ExternalRelaySection />);
  expect(calm.querySelector("[data-external-relay-alarm]")).toBeNull();
  expect(calm.querySelector("[data-external-relay-last-outcome]")?.textContent).toBe(outcome!);
});

test("a delivered failure notice reads differently from an answer", async () => {
  accounts({ claude: [signedIn("main")] });
  const outcomes: (string | null | undefined)[] = [];
  for (const lastOutcome of ["answered", "failure_notice"]) {
    answers.relay = { relays: [relay()], pending: [], status: [{ id: "relay-1", state: { state: "polling", lastOutcome, lastOutcomeAt: null, lastProgress: null }, running: {} }] };
    route();
    outcomes.push((await mount(<ExternalRelaySection />)).querySelector("[data-external-relay-last-outcome]")?.textContent);
  }
  expect(outcomes[0]).toBeTruthy();
  expect(outcomes[1]).toBeTruthy();
  expect(outcomes[1]).not.toBe(outcomes[0]);
});

/* Audit B35, B36: a target's settings and pause or resume show at once; the
   other controls stay usable, and a refusal shows the stored value with the error. */
function heldPatch() {
  const pending: Array<(response: Response) => void> = [];
  route((url, init) => (url === "/api/external-relay/relays/relay-1" && init?.method === "PATCH" ? new Promise<Response>((resolve) => { pending.push(resolve); }) : undefined));
  return (response: Response) => act(async () => { pending.shift()!(response); await settle(); });
}

test("a held target setting shows at once, the other settings stay usable, and a refusal puts the stored value back with the error", async () => {
  accounts({ codex: [signedIn("work")] });
  answers.relay = { relays: [relay({ targets: [target({ engine: "codex", model: "gpt-6-sol", effort: "medium", concurrency: 1, answered_by: "install" })] })], pending: [], status: [] };
  const answer = heldPatch();
  const host = await mount(<ExternalRelaySection />);
  const row = await unfold(host.querySelector("[data-external-relay-target=bot-1]")!);
  const select = (label: string) => row.querySelector<HTMLSelectElement>(`select[aria-label="${label} · Support bot"]`)!;
  await choose(select("Effort"), "high");
  expect(select("Effort").value).toBe("high");
  expect(select("At once").disabled).toBe(false);
  await choose(select("At once"), "2");
  expect(select("At once").value).toBe("2");
  expect(harness.calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([{ target: { id: "bot-1", effort: "high" } }, { target: { id: "bot-1", concurrency: 2 } }]);
  await answer(jsonResponse({ error: "relay_unreachable" }, 502));
  expect(select("Effort").value).toBe("medium");
  expect(select("At once").value).toBe("2");
  expect(host.querySelector("[data-external-relay=relay-1] [role=alert]")).not.toBeNull();
  await answer(jsonResponse({ relay: relay() }));
});

test("Pause reads as paused at once and the menu offers Resume; a refusal shows the relay running again with the error", async () => {
  accounts({});
  answers.relay = { relays: [relay()], pending: [], status: [{ id: "relay-1", state: { state: "polling", lastOutcome: null, lastOutcomeAt: null, lastProgress: null }, running: {} }] };
  const answer = heldPatch();
  const host = await mount(<ExternalRelaySection />);
  const card = host.querySelector("[data-external-relay=relay-1]")!;
  await click(await menuRow(card, "Pause"));
  expect(card.querySelector("[data-external-relay-state]")?.getAttribute("data-external-relay-state")).toBe("paused");
  const resume = await menuRow(card, "Resume");
  expect(resume?.disabled).toBe(true);
  expect(harness.calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([{ paused: true }]);
  await answer(jsonResponse({ error: "relay_unreachable" }, 502));
  expect(card.querySelector("[data-external-relay-state]")?.getAttribute("data-external-relay-state")).toBe("polling");
  /* The menu opened above is still open: its row reads Pause again. */
  expect(Array.from(card.querySelectorAll<HTMLButtonElement>("[data-bar-more-menu] button")).find((button) => button.textContent === "Pause")?.disabled).toBe(false);
  expect(card.querySelector("[role=alert]")).not.toBeNull();
});

const CLOUD_HEADERS: Record<string, string> = { "gpt-6.1-sol": "Codex Cloud · GPT-6.1-Sol", "gpt-6.2-sol": "Codex Cloud · GPT-6.2-Sol", "gpt-6.2-astra": "Codex Cloud · GPT-6.2-Astra", "gpt-6.3-astra": "Codex Cloud · GPT-6.3-Astra" };
const runningLine = (row: Element) => row.querySelector("[data-external-relay-running]")?.textContent ?? "";

test.each(["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra"])("a Cloud target offers and selects %s without a local account", async model => {
  accounts({});
  answers.relay = { relays: [relay({ targets: [target({ engine: "codex-cloud", model, answered_by: "install" })] })], pending: [], status: [] };
  route();
  const host = await mount(<ExternalRelaySection />);
  const row = host.querySelector("[data-external-relay-target=bot-1]")!;
  expect(row.textContent).toContain("Codex Cloud");
  expect(runningLine(row)).toContain(CLOUD_HEADERS[model]!);
  expect(row.querySelector("[data-external-relay-no-account]")).toBeNull();
  expect(switchOf(row).disabled).toBe(false);
  await unfold(row);
  expect(runningLine(row)).toContain(CLOUD_HEADERS[model]!);
  expect(row.querySelector('[aria-pressed="true"]')?.textContent).toBe("Codex Cloud");
  const picker = row.querySelector<HTMLSelectElement>('select[aria-label="Model · Support bot"]')!;
  expect([...picker.options].map(option => option.value)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol"]);
  expect(picker.value).toBe(model);
  expect(picker.selectedOptions[0]?.textContent).toBe(CLOUD_HEADERS[model]!.replace("Codex Cloud · ", ""));
  const next = model === "gpt-6.2-sol" ? "gpt-6.2-astra" : "gpt-6.2-sol";
  await choose(picker, next);
  expect(harness.calls.filter(call => call.method === "PATCH").at(-1)?.body).toEqual({ target: { id: "bot-1", model: next, effort: null } });
});


test("pairing a built-in relay activates its Cloud target without a local account", async () => {
  accounts({});
  const cloudRelay = relay({ origin: CELESTIA, targets: [target({ engine: "codex-cloud", model: "gpt-6.1-sol" })] });
  answers.relay = { relays: [], pending: [celestiaPending({ owner: OWNER })], status: [] };
  answers.pairing = { status: "awaiting_install", owner: OWNER };
  route((url, init) => {
    if (url === "/api/external-relay/pairings/pair-1" && init?.method === "POST") {
      answers.relay = { relays: [cloudRelay], pending: [], status: [] };
      return jsonResponse({ relay: cloudRelay });
    }
    if (url === "/api/external-relay/relays/relay-1/targets/bot-1" && init?.method === "PATCH") {
      cloudRelay.targets[0]!.answered_by = "install";
      return jsonResponse({ target: {} });
    }
    return undefined;
  });
  const host = await mount(<ExternalRelaySection />);
  await click(Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Yes, pair"));
  expect(harness.calls.some(call => call.url.endsWith("/targets/bot-1") && call.method === "PATCH")).toBe(true);
  expect(harness.calls.some(call => call.url === "/api/external-relay/relays/relay-1" && call.method === "PATCH")).toBe(false);
  expect(host.textContent).toContain("Codex Cloud");
});

for (const surface of ["settings", "onboarding"] as const) {
  for (const engine of ["codex-cloud", null] as const) {
    test(`${surface} pairing configures five elsewhere clones without changing their bindings (${engine ?? "local default"})`, async () => {
      setLocale("en");
      accounts({ claude: [signedIn("main")] });
      answers.relay = { relays: [], pending: [celestiaPending({ expires_at: "2099-01-01T00:00:00Z" })], status: [] };
      answers.pairing = { status: "awaiting_install", owner: OWNER, targets: [] };
      const clones = Array.from({ length: 5 }, (_, i) => target({ id: `clone-${i + 1}`, engine, model: engine ? "gpt-6.1-sol" : null, answered_elsewhere: true }));
      const bindings = new Map(clones.map(t => [t.id, "other-install"]));
      const paired = relay({ origin: CELESTIA, targets: clones });
      route((url, init) => {
        if (url.endsWith("/pairings/pair-1") && init?.method === "POST") {
          answers.relay = { relays: [paired], pending: [], status: [] };
          return jsonResponse({ relay: paired });
        }
        if (init?.method === "PATCH") {
          if (url.includes("/targets/")) bindings.set(url.split("/").at(-1)!, "this-install");
          return jsonResponse({ relay: paired });
        }
        return undefined;
      });
      const host = await mount(surface === "settings" ? <ExternalRelaySection /> : <RelayStep claude={engineState("claude", [signedIn("main")])} codex={engineState("codex", [])} onHasRelay={() => {}} onSkip={() => {}} onGoEngines={() => {}} onPaired={() => {}} />);
      await click(Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Yes, pair"));
      expect(harness.calls.filter(c => c.method === "PATCH" && c.url.includes("/targets/"))).toEqual([]);
      expect([...bindings.values()]).toEqual(Array(5).fill("other-install"));
      expect(harness.calls.filter(c => c.method === "PATCH").length).toBe(engine ? 0 : 5);
      expect(host.querySelectorAll("[data-external-relay-answer-source]")).toHaveLength(5);
      expect([...host.querySelectorAll("[data-external-relay-answer-source]")].map(el => el.textContent)).toEqual(Array(5).fill("Answered by another install"));
    });
  }
}

for (const locale of ["en", "uk"] as const) {
  test(`${locale} shows all three answer sources and confirms one explicit move; cancellation and failed writes preserve the route`, async () => {
    setLocale(locale);
    accounts({});
    const clones = [target({ id: "elsewhere", name: "Shared clone", engine: "codex-cloud", model: "gpt-6.1-sol", answered_elsewhere: true }),
      target({ id: "here", answered_by: "install" }), target({ id: "service" })];
    answers.relay = { relays: [relay({ targets: clones })], pending: [], status: [] };
    const nativePrompts: string[] = [];
    const original = window.confirm;
    window.confirm = (text) => { nativePrompts.push(String(text)); return true; };
    route((url, init) => init?.method === "PATCH" && url.endsWith("/targets/elsewhere") ? jsonResponse({ error: "unreachable" }, 502) : undefined);
    try {
      const host = await mount(<ExternalRelaySection />);
      expect([...host.querySelectorAll("[data-external-relay-answer-source]")].map(el => el.textContent)).toEqual(locale === "en"
        ? ["Answered by another install", "Answered by this install", "Answered by the service"]
        : ["Відповідає інша інсталяція", "Відповідає ця інсталяція", "Відповідає сервіс"]);
      expect(host.querySelector("[data-external-relay-release-elsewhere]")?.textContent).toBe(locale === "en"
        ? "Switching on moves it here from the other install." : "Увімкнення перенесе його сюди з іншої інсталяції.");
      const control = switchOf(host.querySelector('[data-external-relay-target="elsewhere"]')!);
      const dialog = () => host.querySelector<HTMLElement>("[data-external-relay-move-confirm]");
      expect(dialog()).toBeNull();
      await click(control);
      expect(harness.calls.filter(c => c.method === "PATCH")).toEqual([]);
      expect(dialog()?.getAttribute("role")).toBe("alertdialog");
      expect(dialog()?.textContent).toContain(locale === "en" ? "Move “Shared clone” from the other install to this install? The other install will stop answering this clone."
        : "Перенести «Shared clone» з іншої інсталяції до цієї? Інша інсталяція припинить відповідати цьому клону.");
      const go = dialog()!.querySelector<HTMLElement>("[data-external-relay-move-go]")!;
      const cancel = dialog()!.querySelector<HTMLElement>("[data-external-relay-move-cancel]")!;
      expect(go.textContent).toBe(locale === "en" ? "Move here" : "Перенести сюди");
      expect(cancel.textContent).toBe(locale === "en" ? "Cancel" : "Скасувати");
      await click(cancel);
      expect(dialog()).toBeNull();
      expect(harness.calls.filter(c => c.method === "PATCH")).toEqual([]);
      await click(control);
      await click(dialog()!.querySelector<HTMLElement>("[data-external-relay-move-go]")!);
      expect(dialog()).toBeNull();
      expect(nativePrompts).toEqual([]);
      expect(harness.calls.filter(c => c.method === "PATCH").map(c => c.body)).toEqual([{ answered_by: "install", confirmTakeover: true }]);
      expect(control.getAttribute("aria-checked")).toBe("false");
      expect(host.querySelector("[role=alert]")).toBeTruthy();
      route((url, init) => {
        if (init?.method !== "PATCH" || !url.endsWith("/targets/elsewhere")) return undefined;
        Object.assign(clones[0]!, { answered_by: "install", answered_elsewhere: false });
        return jsonResponse({ target: clones[0] });
      });
      await click(control);
      await click(dialog()!.querySelector<HTMLElement>("[data-external-relay-move-go]")!);
      expect(harness.calls.filter(c => c.method === "PATCH")).toHaveLength(1);
      expect(switchOf(host.querySelector('[data-external-relay-target="elsewhere"]')!).getAttribute("aria-checked")).toBe("true");
      expect(clones.slice(1).map(t => t.answered_by)).toEqual(["install", "service"]);
    } finally { window.confirm = original; setLocale("en"); }
  });
}

for (const locale of ["en", "uk"] as const) {
  test(`${locale} a confirmed move the relay refuses says to release the clone on the other install first, then a plain switch-on moves it`, async () => {
    setLocale(locale);
    accounts({});
    const clones = [target({ id: "elsewhere", name: "Shared clone", engine: "codex-cloud", model: "gpt-6.1-sol", answered_elsewhere: true }), target({ id: "service" })];
    answers.relay = { relays: [relay({ targets: clones })], pending: [], status: [] };
    route((url, init) => init?.method === "PATCH" && url.endsWith("/targets/elsewhere") ? jsonResponse({ error: "answered_elsewhere" }, 409) : undefined);
    // The section re-reads the relay list on an interval. Hold every interval the section starts and fire them by hand,
    // so the refresh that sees the release happens at a chosen step, whatever the period is.
    const realSetInterval = window.setInterval.bind(window);
    const originalSetInterval = window.setInterval;
    const intervals: Array<() => void> = [];
    window.setInterval = ((handler: () => void) => {
      intervals.push(handler);
      return realSetInterval(() => {}, 2 ** 31 - 1);
    }) as unknown as typeof window.setInterval;
    try {
      const host = await mount(<ExternalRelaySection />);
      const row = () => host.querySelector<HTMLElement>('[data-external-relay-target="elsewhere"]')!;
      const notice = () => row().querySelector<HTMLElement>("[data-external-relay-move-refused]");
      const relayReads = () => harness.calls.filter(c => c.url === "/api/external-relay" && c.method === "GET").length;
      const dialog = () => row().querySelector<HTMLElement>("[data-external-relay-move-confirm]");
      const control = switchOf(row());
      await click(control);
      expect(dialog()).not.toBeNull();
      await click(dialog()!.querySelector<HTMLElement>("[data-external-relay-move-go]")!);
      expect(harness.calls.filter(c => c.method === "PATCH").map(c => c.body)).toEqual([{ answered_by: "install", confirmTakeover: true }]);
      expect(dialog()).toBeNull();
      expect(control.getAttribute("aria-checked")).toBe("false");
      expect(notice()?.getAttribute("role")).toBe("alert");
      expect(notice()?.textContent).toBe(locale === "en"
        ? "Not moved. Switch off “Answered by this install” on the other install first, then switch it on here."
        : "Не перенесено. Спочатку вимкніть «Відповідає ця інсталяція» на іншій інсталяції, потім увімкніть тут.");
      // The notice sits beside the clone it concerns; the card shows no second alert and the row drops its promise to move.
      expect(host.querySelectorAll("[role=alert]")).toHaveLength(1);
      expect(host.querySelector("[data-external-relay-release-elsewhere]")).toBeNull();
      expect(notice()!.closest("[data-external-relay-target-fold]")).toBeNull();
      if (locale === "uk") return;
      // The other install lets go. Until the settings read that, the notice stays.
      Object.assign(clones[0]!, { answered_elsewhere: false });
      await act(async () => settle());
      expect(notice()).not.toBeNull();
      // Their next refresh reads the release: the notice goes and a plain switch-on is one unconfirmed write.
      expect(intervals.length).toBeGreaterThan(0);
      const readsBefore = relayReads();
      await act(async () => { for (const fire of intervals) fire(); });
      await act(async () => settle());
      expect(relayReads()).toBeGreaterThan(readsBefore);
      expect(notice()).toBeNull();
      route((url, init) => {
        if (init?.method !== "PATCH" || !url.endsWith("/targets/elsewhere")) return undefined;
        Object.assign(clones[0]!, { answered_by: "install" });
        return jsonResponse({ target: clones[0] });
      });
      await click(control);
      expect(dialog()).toBeNull();
      expect(harness.calls.filter(c => c.method === "PATCH").map(c => c.body)).toEqual([{ answered_by: "install" }]);
    } finally { window.setInterval = originalSetInterval; setLocale("en"); }
  });
}

for (const refusal of [{ status: 502, error: "unreachable" }, { status: 409, error: "not_ready" }] as const) {
  test(`a confirmed move refused with ${refusal.error} says so under the clone's row, with no move notice`, async () => {
    setLocale("en");
    accounts({});
    answers.relay = { relays: [relay({ targets: [target({ id: "elsewhere", engine: "codex-cloud", model: "gpt-6.1-sol", answered_elsewhere: true })] })], pending: [], status: [] };
    route((url, init) => init?.method === "PATCH" ? jsonResponse({ error: refusal.error }, refusal.status) : undefined);
    const host = await mount(<ExternalRelaySection />);
    await click(switchOf(host.querySelector('[data-external-relay-target="elsewhere"]')!));
    await click(host.querySelector<HTMLElement>("[data-external-relay-move-go]")!);
    expect(host.querySelector("[data-external-relay-move-refused]")).toBeNull();
    expect(host.querySelectorAll("[role=alert]")).toHaveLength(1);
    expect(host.querySelector("[role=alert]")!.closest('[data-external-relay-target="elsewhere"]')).not.toBeNull();
    expect(harness.calls.filter(c => c.method === "PATCH")).toHaveLength(1);
  });
}

test("pairing still adopts a service-only Cloud clone", async () => {
  accounts({});
  answers.relay = { relays: [], pending: [celestiaPending({ expires_at: "2099-01-01T00:00:00Z" })], status: [] };
  answers.pairing = { status: "awaiting_install", owner: OWNER, targets: [] };
  const paired = relay({ origin: CELESTIA, targets: [target({ engine: "codex-cloud", model: "gpt-6.1-sol", answered_elsewhere: false })] });
  route((url, init) => url.endsWith("/pairings/pair-1") && init?.method === "POST" ? jsonResponse({ relay: paired }) : init?.method === "PATCH" ? jsonResponse({ target: {} }) : undefined);
  const host = await mount(<ExternalRelaySection />);
  await click(Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Yes, pair"));
  expect(harness.calls.filter(c => c.method === "PATCH").map(c => [c.url, c.body])).toEqual([["/api/external-relay/relays/relay-1/targets/bot-1", { answered_by: "install" }]]);
});

test("reopening a created clone answered elsewhere shows the result without sending a write", async () => {
  accounts({});
  const paired = relay({ origin: CELESTIA, features: ["clone_create"], targets: [target({ engine: "codex-cloud", model: "gpt-6.1-sol", answered_elsewhere: true })],
    cloneResult: { status: "created", request_id: "created-elsewhere", target_id: "bot-1", name: "Support bot", username: "support_bot", photo_failed: false, createdAt: "2026-11-17T12:00:00Z" } });
  answers.relay = { relays: [paired], pending: [], status: [] };
  route();
  const host = await mount(<ExternalRelaySection />);
  expect(host.querySelector("[data-clone-created]")?.textContent).toContain("Clone “Support bot” created: @support_bot.");
  expect(host.querySelector("[data-clone-setup-failed]")).toBeNull();
  expect(harness.calls.filter(c => c.method !== "GET")).toEqual([]);
});

for (const surface of ["settings", "onboarding"] as const) {
  test(`${surface} pairing continues after one of five targets returns answered_elsewhere 409`, async () => {
    accounts({ claude: [signedIn("main")] });
    answers.relay = { relays: [], pending: [celestiaPending({ expires_at: "2099-01-01T00:00:00Z" })], status: [] };
    answers.pairing = { status: "awaiting_install", owner: OWNER, targets: [] };
    const clones = Array.from({ length: 5 }, (_, i) => target({ id: `clone-${i + 1}`, engine: "codex-cloud", model: "gpt-6.1-sol" }));
    const paired = relay({ origin: CELESTIA, targets: clones });
    let pairedCount = 0;
    route((url, init) => {
      if (url.endsWith("/pairings/pair-1") && init?.method === "POST") {
        answers.relay = { relays: [paired], pending: [], status: [] };
        return jsonResponse({ relay: paired });
      }
      if (init?.method !== "PATCH" || !url.includes("/targets/")) return undefined;
      const clone = clones.find(t => t.id === url.split("/").at(-1))!;
      if (clone.id === "clone-3") {
        Object.assign(clone, { answered_elsewhere: true });
        return jsonResponse({ error: "answered_elsewhere", target_id: clone.id, message: "Release it there first" }, 409);
      }
      Object.assign(clone, { answered_by: "install" });
      return jsonResponse({ target: clone });
    });
    const onPaired = () => { pairedCount++; };
    const host = await mount(surface === "settings" ? <ExternalRelaySection onPaired={onPaired} />
      : <RelayStep claude={engineState("claude", [signedIn("main")])} codex={engineState("codex", [])} onHasRelay={() => {}} onSkip={() => {}} onGoEngines={() => {}} onPaired={onPaired} />);
    await click(Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Yes, pair"));
    expect(pairedCount).toBe(1);
    expect(harness.calls.filter(c => c.method === "PATCH").map(c => c.url.split("/").at(-1))).toEqual(clones.map(t => t.id));
    expect(clones.map(t => t.answered_by)).toEqual(["install", "install", "service", "install", "install"]);
    const elsewhere = host.querySelector('[data-external-relay-target="clone-3"]')!;
    expect(elsewhere.querySelector("[data-external-relay-answer-source]")?.textContent).toBe("Answered by another install");
    expect(elsewhere.querySelector("[data-external-relay-release-elsewhere]")?.textContent).toBe("Switching on moves it here from the other install.");
    expect(host.querySelector("[role=alert]")).toBeNull();
  });
}

test("a target's project is chosen, cleared and kept through the existing settings write, with no caption under the select", async () => {
  accounts({ codex: [signedIn("work")] });
  const projects = [{ project: "repo-atlas", label: "Atlas" }, { project: "repo-beacon", label: "Beacon" }];
  answers.relay = { relays: [relay({ targets: [
    target({ engine: "codex", model: "gpt-6-astra", answered_by: "install", grantStatus: "none" }),
    target({ id: "bot-2", name: "Other bot", engine: "codex", model: "gpt-6-astra", project: "repo-retired", grantStatus: "suspended" }),
  ] })], pending: [], status: [], projects };
  route((url, init) => url === "/api/external-relay/relays/relay-1" && init?.method === "PATCH" ? jsonResponse({ relay: relay() }) : undefined);
  const host = await mount(<ExternalRelaySection />);
  const patches = () => harness.calls.filter((call) => call.method === "PATCH").map((call) => call.body);
  const first = await unfold(host.querySelector("[data-external-relay-target=bot-1]")!);
  const select = (row: Element, name: string) => row.querySelector<HTMLSelectElement>(`select[aria-label="Project · ${name}"]`)!;
  /** What stands directly after the project row. */
  const after = (row: Element, name: string) => select(row, name).closest("label")!.nextElementSibling;
  expect(Array.from(select(first, "Support bot").options).map(option => [option.value, option.text]))
    .toEqual([["", "Not set"], ["repo-atlas", "Atlas"], ["repo-beacon", "Beacon"]]);
  expect(select(first, "Support bot").value).toBe("");
  expect(after(first, "Support bot")?.querySelector("[data-external-relay-grant-status]")).toBeTruthy();
  await choose(select(first, "Support bot"), "repo-atlas");
  expect(first.querySelector("[data-external-relay-project-confirm]")).toBeNull();
  expect(patches()).toEqual([{ target: { id: "bot-1", project: "repo-atlas" } }]);

  // A stored project no longer offered stays selected without showing its key, and clearing it saves null.
  const second = await unfold(host.querySelector("[data-external-relay-target=bot-2]")!);
  expect(select(second, "Other bot").value).toBe("repo-retired");
  expect(select(second, "Other bot").selectedOptions[0]?.textContent).toBe("Unavailable project");
  expect(Array.from(select(second, "Other bot").options).map(option => option.text)).toEqual(["Not set", "Unavailable project", "Atlas", "Beacon"]);
  await choose(select(second, "Other bot"), "");
  expect(second.querySelector("[data-external-relay-project-confirm]")).toBeNull();
  expect(patches().at(-1)).toEqual({ target: { id: "bot-2", project: null } });
  try {
    await act(async () => setLocale("uk"));
    expect(second.querySelector("select[aria-label='Проєкт · Other bot'] option")?.textContent).toBe("Не вибрано");
  } finally { await act(async () => setLocale("en")); }
});

for (const locale of ["en", "uk"] as const) {
  test(`${locale} a project change on a target with active grants is written only after its confirmation`, async () => {
    setLocale(locale);
    accounts({ codex: [signedIn("work")] });
    const projects = [{ project: "repo-atlas", label: "Atlas" }, { project: "repo-beacon", label: "Beacon" }];
    answers.relay = { relays: [relay({ targets: [target({ engine: "codex", model: "gpt-6-astra", answered_by: "install", project: "repo-atlas", grantStatus: "active" })] })], pending: [], status: [], projects };
    route((url, init) => url === "/api/external-relay/relays/relay-1" && init?.method === "PATCH" ? jsonResponse({ relay: relay() }) : undefined);
    try {
      const host = await mount(<ExternalRelaySection />);
      const patches = () => harness.calls.filter((call) => call.method === "PATCH").map((call) => call.body);
      const row = await unfold(host.querySelector("[data-external-relay-target=bot-1]")!);
      const select = () => row.querySelector<HTMLSelectElement>("[data-external-relay-project]")!;
      const dialog = () => row.querySelector<HTMLElement>("[data-external-relay-project-confirm]");
      expect(dialog()).toBeNull();
      await choose(select(), "repo-beacon");
      expect(patches()).toEqual([]);
      expect(select().value).toBe("repo-beacon");
      expect(dialog()?.getAttribute("role")).toBe("alertdialog");
      expect(dialog()?.querySelector("p")?.textContent).toBe(locale === "en"
        ? "Changing the project suspends this target’s trusted requesters, the owner included, until they are added again for the new project."
        : "Зміна проєкту призупинить довірених людей цієї цілі, зокрема власника, доки їх не додадуть знову для нового проєкту.");
      expect(Array.from(dialog()!.querySelectorAll("button")).map((button) => button.textContent)).toEqual(locale === "en" ? ["Cancel", "Change project"] : ["Скасувати", "Змінити проєкт"]);
      await click(dialog()!.querySelector("[data-external-relay-project-cancel]"));
      expect(dialog()).toBeNull();
      expect(select().value).toBe("repo-atlas");
      // Escape cancels too, and choosing the stored project again drops the question.
      await choose(select(), "");
      await act(async () => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      expect(dialog()).toBeNull();
      await choose(select(), "repo-beacon");
      await choose(select(), "repo-atlas");
      expect(dialog()).toBeNull();
      expect(patches()).toEqual([]);
      await choose(select(), "repo-beacon");
      await click(dialog()!.querySelector("[data-external-relay-project-go]"));
      expect(dialog()).toBeNull();
      expect(patches()).toEqual([{ target: { id: "bot-1", project: "repo-beacon" } }]);
    } finally { setLocale("en"); }
  });
}

test("a refused target write is said under the control that asked, brought into view once, and under the header once the row is folded", async () => {
  accounts({ codex: [signedIn("work")] });
  const projects = [{ project: "repo-atlas", label: "Atlas" }];
  answers.relay = { relays: [relay({ targets: [target({ engine: "codex", model: "gpt-6-sol", effort: "medium", answered_by: "install" }), target({ id: "bot-2", name: "Other bot" })] })], pending: [], status: [], projects };
  route((url, init) => init?.method === "PATCH" ? jsonResponse({ error: "refused_here" }, 400) : undefined);
  const shown: Element[] = [];
  const prototype = harness.dom.HTMLElement.prototype as unknown as { scrollIntoView(options?: unknown): void };
  const original = prototype.scrollIntoView;
  prototype.scrollIntoView = function (this: Element) { shown.push(this); };
  try {
    const host = await mount(<ExternalRelaySection />);
    const row = await unfold(host.querySelector("[data-external-relay-target=bot-1]")!);
    const select = (label: string) => row.querySelector<HTMLSelectElement>(`select[aria-label="${label} · Support bot"]`)!;
    const refusal = () => host.querySelector<HTMLElement>("[data-external-relay-target-refusal]")!;
    const onlyRefusal = () => {
      expect(host.querySelectorAll("[role=alert]")).toHaveLength(1);
      expect(refusal().textContent).toBe("Delegatus did not accept this change. Reload and try again.");
      expect(refusal().closest("[data-external-relay-target]")).toBe(row);
      expect(shown.at(-1)).toBe(refusal());
    };
    await choose(select("Project"), "repo-atlas");
    expect(select("Project").value).toBe("");
    onlyRefusal();
    expect(refusal().previousElementSibling).toBe(select("Project").closest("label"));
    await choose(select("At once"), "2");
    onlyRefusal();
    expect(refusal().previousElementSibling).toBe(select("At once").closest("label"));
    await choose(select("Effort"), "high");
    onlyRefusal();
    expect(refusal().previousElementSibling?.contains(select("Effort"))).toBe(true);
    const limit = row.querySelector<HTMLInputElement>("[data-external-relay-member-limit]")!;
    await act(async () => { limit.focus(); });
    await act(async () => typeInto(limit, "5"));
    await act(async () => { limit.blur(); await settle(); });
    onlyRefusal();
    expect(refusal().previousElementSibling?.previousElementSibling).toBe(limit.closest("label"));
    // The switch of the header row, and a setting whose row has since been folded, answer under the header.
    const header = () => row.querySelector("[data-external-relay-target-fold]")!.parentElement;
    await click(switchOf(row));
    onlyRefusal();
    expect(refusal().previousElementSibling).toBe(header());
    await choose(select("Project"), "repo-atlas");
    onlyRefusal();
    // Opening another target folds this one: the message moves to its header and the scroll stays put.
    const scrolls = shown.length;
    await click(host.querySelector("[data-external-relay-target=bot-2] [data-external-relay-target-fold]"));
    expect(shown).toHaveLength(scrolls);
    expect(host.querySelectorAll("[role=alert]")).toHaveLength(1);
    expect(refusal().previousElementSibling).toBe(header());
    // A refused pause belongs to the card.
    await click(await menuRow(host.querySelector("[data-external-relay=relay-1]")!, "Pause"));
    expect(host.querySelector("[data-external-relay-target-refusal]")).toBeNull();
    expect(host.querySelectorAll("[role=alert]")).toHaveLength(1);
  } finally { prototype.scrollIntoView = original; }
});

test("trusted requesters are read again once the new project is saved, never on the unsaved choice", async () => {
  accounts({ codex: [signedIn("work")] });
  const projects = [{ project: "repo-atlas", label: "Atlas" }];
  const stored = () => relay({ targets: [target({ engine: "codex", model: "gpt-6-astra", answered_by: "install", project: saved, grantStatus: "none" })] });
  let saved: string | null = null;
  answers.relay = { relays: [stored()], pending: [], status: [], projects };
  const reads: (string | null)[] = [];
  const pendingWrites: Array<(response: Response) => void> = [];
  route((url, init) => {
    if (url.startsWith("/api/external-relay/trusted-requesters")) {
      reads.push(saved);
      return jsonResponse({ relay: "relay-1", target: "bot-1", targetName: "Support bot", project: saved, revision: 0, canStart: true, entries: [], pending: null, otherSession: null, history: [] });
    }
    if (url === "/api/external-relay/relays/relay-1" && init?.method === "PATCH") return new Promise<Response>((resolve) => { pendingWrites.push(resolve); });
    return undefined;
  });
  const host = await mount(<ExternalRelaySection />);
  const row = await unfold(host.querySelector("[data-external-relay-target=bot-1]")!);
  expect(reads).toEqual([null]);
  await choose(row.querySelector<HTMLSelectElement>("[data-external-relay-project]")!, "repo-atlas");
  expect(reads).toEqual([null]);
  await act(async () => { saved = "repo-atlas"; answers.relay = { relays: [stored()], pending: [], status: [], projects }; pendingWrites.shift()!(jsonResponse({ relay: stored() })); await settle(); });
  expect(reads).toEqual([null, "repo-atlas"]);
  expect(row.querySelector("[data-trusted-requesters] form")).not.toBeNull();
});

test("each select's title carries the value it shows, and a trusted requester names its project, never the stored key", async () => {
  accounts({ codex: [signedIn("work")] });
  const [model] = listedModels("codex", null);
  const projects = [{ project: "repo-atlas", label: "Atlas" }];
  answers.relay = { relays: [relay({ targets: [target({ engine: "codex", model: model!.id, effort: "high", answered_by: "install", project: "repo-atlas", grantStatus: "active" })] })], pending: [], status: [], projects };
  const entry = (id: string, project: string) => ({ id, label: id, kind: "paired-owner", tier: "owner", project, addedAt: "2026-11-30T09:00:00.000Z", active: true });
  route((url) => url.startsWith("/api/external-relay/trusted-requesters")
    ? jsonResponse({ relay: "relay-1", target: "bot-1", targetName: "Support bot", project: "repo-atlas", revision: 1, canStart: true,
      entries: [entry("First", "repo-atlas"), entry("Second", "repo-retired")], pending: null, otherSession: null, history: [] })
    : undefined);
  const host = await mount(<ExternalRelaySection />);
  const row = await unfold(host.querySelector("[data-external-relay-target=bot-1]")!);
  const title = (label: string) => row.querySelector(`select[aria-label="${label} · Support bot"]`)!.getAttribute("title");
  expect([title("Project"), title("Model"), title("Effort")]).toEqual(["Atlas", model!.label, "high"]);

  const lines = () => Array.from(row.querySelectorAll("[data-trusted-requesters] li p:nth-child(2)")).map(line => line.textContent);
  expect(lines()).toEqual(["Pairing owner · Owner tier · Active · Atlas", "Pairing owner · Owner tier · Active · Unavailable project"]);
  // The removal confirmation names the entry's project the same way.
  await click(row.querySelector("[data-trusted-requesters] li button"));
  const confirm = row.querySelector("[data-requester-confirm=remove]")!;
  expect(confirm.textContent).toContain("Support bot · Atlas");
  expect(confirm.textContent).not.toContain("repo-");
});

test("a relay target's effort picker offers persistent mode where its project's accounts have it, and a cloud target's does not", async () => {
  accounts({ codex: [signedIn("work")] });
  answers.relay = { relays: [relay({ targets: [
    target({ engine: "codex", model: "gpt-6.3-astra", effort: "high", project: "atlas", answered_by: "install" }),
  ] })], pending: [], status: [] };
  route((url, init) => url === "/api/external-relay/relays/relay-1" && init?.method === "PATCH" ? jsonResponse({ relay: relay() })
    : url.startsWith("/api/accounts/codex/models") ? jsonResponse({ accounts: [{ id: "work", label: "work", models: [{ slug: "gpt-6.3-astra", tiers: [], efforts: ["high", "persistent"] }] }] }) : undefined);
  const host = await mount(<ExternalRelaySection />);
  const row = await unfold(host.querySelector("[data-external-relay-target=bot-1]")!);
  const select = row.querySelector<HTMLSelectElement>(`select[aria-label="Effort · Support bot"]`)!;
  expect([...select.options].map(option => option.value)).toContain("persistent");
  expect(harness.calls.find(call => call.url.startsWith("/api/accounts/codex/models"))!.url).toContain("project=atlas");
  await choose(select, "persistent");
  expect(harness.calls.filter(call => call.method === "PATCH").map(call => call.body)).toEqual([{ target: { id: "bot-1", effort: "persistent" } }]);
});
