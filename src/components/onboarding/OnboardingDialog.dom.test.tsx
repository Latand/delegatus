import { soloReader } from "@/test-helpers/soloReader";
import { afterAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

/*
 * #1876: the setup guide closes on Escape whatever holds focus. The capture
 * found a guide that ignored Escape once focus had left its panel, because the
 * key was only heard on the panel itself; it is now heard on the window for as
 * long as the dialog is open, Tab stays inside the panel, and focus returns to
 * whatever held it before the guide opened.
 */

soloReader();
const dom = new Window({ url: "http://localhost/" });
const matchMediaStub = (query: string) => ({
  matches: false,
  media: String(query),
  onchange: null,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
  dispatchEvent() { return false; },
});
(dom as unknown as { matchMedia: typeof matchMediaStub }).matchMedia = matchMediaStub;
const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
  MouseEvent: dom.MouseEvent,
  sessionStorage: dom.sessionStorage,
  CustomEvent: dom.CustomEvent,
  localStorage: dom.localStorage,
  matchMedia: matchMediaStub,
  fetch: (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    requests.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null });
    if (url.includes("/api/telegram/bot")) return json({ bot: botStatus });
    if (url.includes("/api/memory/source")) return json(memorySourceBody);
    if (url.includes("/api/projects/settings")) {
      if (init?.method === "PUT") {
        const written = (JSON.parse(String(init.body)) as { reportTelegram: { chat: string; name: string } | null }).reportTelegram;
        return json({ ok: true, reportTelegram: written ?? { chat: null }, reportDestination: written ? { ...written, source: "chosen" } : null, reportNameSuggestion: nameSuggestion, postableChats: 1 });
      }
      return json({ ok: true, reportNameSuggestion: nameSuggestion, ...reportSettings });
    }
    /* The route answers every kept write with the marker it wrote. */
    if (url.includes("/api/onboarding")) {
      if (init?.method !== "PUT") return onboardingRead();
      if (onboardingRefusal) return json({ error: onboardingRefusal }, 500);
      return json({ marker: { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, steps: {}, lastHealth: null, walk: null } });
    }
    /* The Orchestrator step's Legatus switch: off until a write turns it on. */
    if (url.includes("/api/operator/settings")) {
      if (init?.method === "PUT") legatusSetting = { enabled: (JSON.parse(String(init.body)) as { legatusEnabled: boolean }).legatusEnabled, changedAt: "2026-12-01T12:00:00.000Z", changedBy: { kind: "operator" } };
      return json({ ok: true, legatus: legatusSetting });
    }
    if (url.includes("/api/external-relay")) return json(relayBody);
    /* A case may hold the mapping's read open by answering with a promise of the catalog. */
    if (url.includes("/api/roles")) return init?.method === "PUT" && rolesPut ? rolesPut(JSON.parse(String(init.body))) : Promise.resolve(rolesBody).then((body) => json(body));
    if (url.includes("/api/transcribe/backend")) return json({ backend: "local", lockedByEnv: false, options: [] });
    if (url.includes("/api/access")) return json({ tailnetUrl: null, phone: { state: "missing", dnsName: null, viewerPort: 8898, servingPort: null, persisted: false }, phoneError: null });
    if (url.includes("/api/orchestrator/seat")) return Promise.resolve(new Response("{}", { status: 404 }));
    if (url.includes("/api/accounts/copilot")) return json({ cli: { present: false, reason: null }, active: "", accounts: [] });
    if (url.includes("/api/accounts/antigravity") && agyBody !== null) return json(agyBody);
    if (url.includes("/api/accounts/cli") && cliBody !== null) return json(cliBody);
    /* A case may hold the accounts read open by answering with a promise of its own. */
    if (url.endsWith("/api/accounts") || url.includes("/api/accounts?")) return accountsBody instanceof Promise ? accountsBody as Promise<Response> : json(accountsBody);
    return json({ claude: { active: "", accounts: [] }, codex: { active: "", accounts: [] } });
  },
});

/* What `GET /api/onboarding` answers; the host's marker cases set it. */
let onboardingRead: () => Promise<Response> = () => json({ marker: null });

/* What `/api/operator/settings` holds for the Legatus switch. */
let legatusSetting: { enabled: boolean; changedAt: string; changedBy: { kind: "operator" } } | null = null;

/* What `/api/external-relay` answers; the relay step's cases set it. */
let relayBody: unknown = { relays: [], pending: [], status: [] };

/* What `/api/roles` answers; the agent mapping's case sets it. */
let rolesBody: unknown = { schemaVersion: 2, roles: [] };
/* When set, answers `PUT /api/roles` (the move at creation); otherwise the catalog above answers it too. */
let rolesPut: ((body: unknown) => Promise<Response>) | null = null;

/* Every request the guide made, and what the bot panel's status read answers:
   the Telegram step's cases set it (docs/design/orchestrator-reports.md §5.6). */
const requests: { url: string; method: string; body: Record<string, unknown> | null }[] = [];
let nameSuggestion: string | null = "Widgets";
/* What the settings route answers about the destination: never chosen, and
   no chat the bot may post in, unless a case says otherwise. */
let reportSettings: Record<string, unknown> = { reportTelegram: null, reportDestination: null, postableChats: 0 };
/* What `/api/memory/source` answers; the Memory step's cases set it. */
let memorySourceBody: unknown = { choice: null, phase: null, orchestrator: false };
let botStatus: unknown = { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] };

/* What `/api/accounts/antigravity` answers; null leaves it to the unrouted fallback, which carries no Antigravity section. */
let agyBody: unknown = null;

/* What the step's "Check again" (`/api/accounts/cli`) answers; null leaves it to the unrouted fallback. */
let cliBody: unknown = null;

/* What `/api/accounts` answers; the orchestrator step's cases set it. */
const signedIn = (id: string, label: string) => ({ id, label, kind: "legacy", authPresent: true, loginPending: false, loginState: "authenticated", deviceAuth: null, auth: { state: "authenticated" } });
let accountsBody: unknown = { claude: { active: "", accounts: [] }, codex: { active: "", accounts: [] } };

const { OnboardingDialog } = await import("./OnboardingDialog");
/* The engine stores read `/api/accounts` once per process; each case that
   answers it differently starts them afresh. */
const { resetEngineAccountsStoresForTests } = await import("@/hooks/useEngineAccounts");
/* When set, the onboarding route refuses every write with this error. */
let onboardingRefusal: string | null = null;
function answerAccounts(body: unknown): void {
  accountsBody = body;
  resetEngineAccountsStoresForTests();
}

afterAll(() => { void dom.happyDOM.close(); });

test("shipped xhigh rows keep cost hints without a downgrade nudge, while custom heavier rows can reset", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const { ROLE_VARIANT_DEFAULTS } = await import("@/lib/roles/paramConfig");
  const roles = mergeRoleDefinitions({}).map((role) => ({
    ...role, promptPreview: role.promptScaffold,
    shipped: { config: role.config, variants: ROLE_VARIANT_DEFAULTS[role.id as keyof typeof ROLE_VARIANT_DEFAULTS] },
  }));
  rolesBody = { roles };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row='reviewer']")));
    flushSync(() => (host.querySelector("[data-mapping-group=rare] > button") as HTMLElement).click());
    expect(host.querySelectorAll("[data-mapping-nudge]")).toHaveLength(0);
    for (const id of ["reviewer", "architect", "prod-auditor"]) {
      const row = host.querySelector(`[data-mapping-row='${id}']`)!;
      expect(row.querySelectorAll("select")[1]!.value).toBe("xhigh");
      expect(row.querySelector("[data-cost-class]")?.getAttribute("data-cost-class")).toBe("very-heavy");
    }
    const effort = host.querySelectorAll("[data-mapping-row='reviewer'] select")[1] as HTMLSelectElement;
    flushSync(() => { effort.value = "max"; effort.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(host.querySelector("[data-mapping-nudge='reviewer']")).not.toBeNull();
    flushSync(() => (host.querySelector("[data-mapping-reset='reviewer']") as HTMLElement).click());
    expect(requests.filter((request) => request.method === "PUT" && request.url.includes("/api/roles")).at(-1)?.body).toEqual({ overrides: { reviewer: { config: null } } });
    expect(host.querySelector("[data-mapping-nudge='reviewer']")).toBeNull();
    expect((host.querySelectorAll("[data-mapping-row='reviewer'] select")[1] as HTMLSelectElement).value).toBe("xhigh");
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesBody = { roles: [] };
  }
});

test("the visual critic sits in the design and critique group on Opus high, and a change to its row saves", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  rolesBody = { roles: mergeRoleDefinitions({}).map((role) => ({ ...role, promptPreview: role.promptScaffold, shipped: { config: role.config } })) };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row='visual-critic']")));
    const row = host.querySelector("[data-mapping-row='visual-critic']")!;
    expect(row.closest("[data-mapping-group]")?.getAttribute("data-mapping-group")).toBe("design");
    expect(row.textContent).toContain("Visual critic");
    const [model, effort] = row.querySelectorAll("select") as unknown as HTMLSelectElement[];
    expect([model!.value, effort!.value]).toEqual(["opus", "high"]);
    flushSync(() => { effort!.value = "xhigh"; effort!.dispatchEvent(new Event("change", { bubbles: true })); });
    await until(() => requests.some((request) => request.method === "PUT" && JSON.stringify(request.body).includes("visual-critic")));
    expect(requests.filter((request) => request.method === "PUT" && request.url.includes("/api/roles")).at(-1)?.body)
      .toEqual({ overrides: { "visual-critic": { config: { engine: "claude", model: "opus", effort: "xhigh" } } } });
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesBody = { roles: [] };
  }
});

/* #3054: the memory cap belongs to no engine or model, so editing the row's
   runtime keeps the saved cap; only the row's reset clears it. */
test("a saved role memory cap survives model and engine edits and the bulk move, and reset clears it", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const { AgentMappingTable } = await import("./AgentMappingTable");
  const cap = 6 * 2 ** 30;
  const roles = mergeRoleDefinitions({ builder: { config: { engine: "codex", model: "gpt-6.1-sol", effort: "high", agentMemoryMaxBytes: cap } } })
    .map((role) => ({ ...role, promptPreview: role.promptScaffold, shipped: { config: mergeRoleDefinitions({}).find((row) => row.id === role.id)!.config } }));
  expect(roles.find((role) => role.id === "builder")!.config.agentMemoryMaxBytes).toBe(cap);
  rolesBody = { roles };
  requests.length = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const lastRolesWrite = () => requests.filter((request) => request.method === "PUT" && request.url.includes("/api/roles")).at(-1)?.body as { overrides: Record<string, { config: unknown }> } | undefined;
  const writes = () => requests.filter((request) => request.method === "PUT" && request.url.includes("/api/roles")).length;
  try {
    const both = { claude: { connected: true, account: null }, codex: { connected: true, account: null } };
    flushSync(() => root.render(<AgentMappingTable statuses={both} layout="table" onConnect={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row='builder']")));
    /* Only the cap differs from the shipped row, and the row still reads as changed. */
    expect(host.querySelector("[data-mapping-reset='builder']")).not.toBeNull();

    const model = host.querySelectorAll("[data-mapping-row='builder'] select")[0] as HTMLSelectElement;
    const other = [...model.options].map((option) => option.value).find((value) => value !== "gpt-6.1-sol")!;
    flushSync(() => { model.value = other; model.dispatchEvent(new Event("change", { bubbles: true })); });
    await until(() => writes() === 1);
    expect(lastRolesWrite()!.overrides.builder!.config).toMatchObject({ engine: "codex", model: other, agentMemoryMaxBytes: cap });
    await until(() => (host.querySelectorAll("[data-mapping-row='builder'] select")[0] as HTMLSelectElement).value === "gpt-6.1-sol");

    flushSync(() => (host.querySelector("[data-mapping-row='builder'] [data-engine-segment='claude']") as HTMLButtonElement).click());
    await until(() => writes() === 2);
    expect(lastRolesWrite()!.overrides.builder!.config).toMatchObject({ engine: "claude", agentMemoryMaxBytes: cap });
    await until(() => Boolean(host.querySelector("[data-mapping-reset='builder']")));

    flushSync(() => (host.querySelector("[data-mapping-reset='builder']") as HTMLElement).click());
    await until(() => writes() === 3);
    expect(lastRolesWrite()).toEqual({ overrides: { builder: { config: null } } });
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }

  /* With Codex out, the banner's bulk move carries the cap onto Claude too. */
  requests.length = 0;
  const bulkHost = document.createElement("div");
  document.body.appendChild(bulkHost);
  const bulkRoot = createRoot(bulkHost);
  try {
    const claudeOnly = { claude: { connected: true, account: null }, codex: { connected: false, account: null } };
    flushSync(() => bulkRoot.render(<AgentMappingTable statuses={claudeOnly} layout="table" onConnect={() => {}} />));
    await until(() => Boolean(bulkHost.querySelector("[data-mapping-move]")));
    (bulkHost.querySelector("[data-mapping-move]") as HTMLButtonElement).click();
    await until(() => writes() === 1);
    expect(lastRolesWrite()!.overrides.builder!.config).toMatchObject({ engine: "claude", agentMemoryMaxBytes: cap });
  } finally {
    flushSync(() => bulkRoot.unmount());
    bulkHost.remove();
    rolesBody = { roles: [] };
  }
});

/* The operator's case (2026-12-02): the accounts read took five seconds, and while it was out the mapping said Codex
   was not connected and offered to move its roles. While the read is out, and after it fails, nothing is blamed and
   nothing is offered; the answer, with every Codex account signed in, warns about nothing either. */
test("the mapping blames no engine while the accounts read is out or after it failed, and the answer warns about nothing", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const roles = mergeRoleDefinitions({}).map((role) => ({ ...role, promptPreview: role.promptScaffold, shipped: { config: role.config } }));
  expect(roles.some((role) => role.config.engine === "codex")).toBe(true);
  rolesBody = { roles };
  agyBody = AGY_MISSING;
  /* One held answer serves every read of it: the two engine stores and the guide's command check. */
  const reusable = (body: unknown) => { const response = new Response("{}"); response.json = async () => body; return response; };
  let land!: (response: Response) => void;
  answerAccounts(new Promise<Response>((resolve) => { land = resolve; }));
  requests.length = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  /* Antigravity's `agy` is missing here, a confirmed absence that keeps its own dot; Claude and Codex are what the read holds. */
  const blamed = () => ["[data-mapping-banner]", "[data-mapping-blocked]", "[data-mapping-connect]", "[data-engine-segment='codex'] [data-engine-state-dot]", "[data-engine-segment='claude'] [data-engine-state-dot]", "[data-mapping-neither]"].filter((selector) => host.querySelector(selector));
  try {
    flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row='reviewer']")));
    expect(host.querySelector("[data-mapping-accounts]")?.getAttribute("data-mapping-accounts")).toBe("loading");
    expect(blamed()).toEqual([]);
    expect(host.textContent).not.toContain("is not connected");
    const signedIn = (id: string) => ({ id, label: id, kind: "managed", authPresent: true, loginPending: false, loginState: "idle", deviceAuth: null, limits: { state: "stale", session: { usedPercent: 100 }, weekly: { usedPercent: 99 } } });
    land(reusable({ claude: { active: "a", cli: "found", accounts: [signedIn("a")] }, codex: { active: "a", cli: "found", accounts: ["a", "b", "c", "d"].map(signedIn) } }));
    await until(() => !host.querySelector("[data-mapping-accounts]"));
    /* Claude and Codex are signed in; only Antigravity, whose `agy` is missing, is confirmed absent, and no shipped row runs on it. */
    expect(host.querySelector("[data-mapping-banner]")).toBeNull();
    expect(host.querySelector("[data-mapping-neither]")).toBeNull();
    expect(host.querySelector("[data-mapping-row='reviewer']")!.getAttribute("data-mapping-blocked")).toBeNull();
    expect(host.querySelector("[data-mapping-row='reviewer'] [data-engine-segment='codex'] [data-engine-state-dot]")).toBeNull();
    expect(requests.some((request) => request.method === "PUT")).toBe(false);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
  /* A read that fails: one line with a retry, and still nothing blamed or moved. */
  answerAccounts(Promise.resolve(new Response("{}", { status: 503 })));
  const failedHost = document.createElement("div");
  document.body.appendChild(failedHost);
  const failedRoot = createRoot(failedHost);
  try {
    flushSync(() => failedRoot.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
    await until(() => failedHost.querySelector("[data-mapping-accounts]")?.getAttribute("data-mapping-accounts") === "failed");
    expect(failedHost.querySelector("[data-mapping-banner]")).toBeNull();
    expect(failedHost.querySelector("[data-mapping-row='reviewer']")!.getAttribute("data-mapping-blocked")).toBeNull();
    expect(failedHost.querySelector("[data-mapping-accounts-retry]")?.textContent).toBe("Try again");
    expect(requests.some((request) => request.method === "PUT")).toBe(false);
  } finally {
    flushSync(() => failedRoot.unmount());
    failedHost.remove();
    rolesBody = { roles: [] };
    agyBody = null;
    answerAccounts({ claude: { active: "", accounts: [] }, codex: { active: "", accounts: [] } });
  }
});

/* Visual judgement runs on Claude, never Codex: its row offers no Codex segment
   to click, and with Claude out the banner moves every other Claude row, the
   orchestrator's own among them (docs/design/onboarding-v2.md §5). */
test("the visual critic's row cannot move to Codex, alone or with the banner's bulk move", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const { AgentMappingTable } = await import("./AgentMappingTable");
  const roles = mergeRoleDefinitions({}).map((role) => ({ ...role, promptPreview: role.promptScaffold, shipped: { config: role.config } }));
  rolesBody = { roles };
  requests.length = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    const statuses = { claude: { connected: false, account: null }, codex: { connected: true, account: null } };
    flushSync(() => root.render(<AgentMappingTable statuses={statuses} layout="table" onConnect={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row='visual-critic']")));
    const codex = host.querySelector("[data-mapping-row='visual-critic'] [data-engine-segment='codex']") as HTMLButtonElement;
    expect(codex.disabled).toBe(true);
    expect(codex.getAttribute("title")).toBe("Visual critic runs on Claude only");
    expect((host.querySelector("[data-mapping-row='architect'] [data-engine-segment='codex']") as HTMLButtonElement).disabled).toBe(false);
    codex.click();
    expect(requests.some((request) => request.method === "PUT")).toBe(false);
    /* Each Claude row but the critic's counts and moves. */
    const claudeRows = roles.filter((role) => role.config.engine === "claude" && role.id !== "visual-critic").map((role) => role.id);
    expect(claudeRows).toContain("orchestrator");
    const move = host.querySelector("[data-mapping-move]") as HTMLButtonElement;
    move.click();
    await until(() => requests.some((request) => request.method === "PUT"));
    const overrides = (requests.find((request) => request.method === "PUT")!.body as { overrides: Record<string, unknown> }).overrides;
    expect(Object.keys(overrides)).not.toContain("visual-critic");
    for (const roleId of claudeRows) expect(Object.keys(overrides)).toContain(roleId);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesBody = { roles: [] };
  }
});

function key(target: EventTarget, name: string, shiftKey = false): void {
  target.dispatchEvent(new dom.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, shiftKey }) as unknown as Event);
}

test("Escape closes the guide with focus outside its panel, and focus returns to the opener", () => {
  const opener = document.createElement("button");
  opener.textContent = "Setup guide";
  const outside = document.createElement("button");
  outside.textContent = "somewhere else";
  document.body.append(opener, outside);
  opener.focus();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const closes: string[] = [];
  flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={(outcome) => closes.push(outcome)} />));
  const panel = host.querySelector<HTMLElement>("[role=dialog]")!;
  expect(document.activeElement).toBe(panel);

  /* Tab from outside the panel lands back inside it. */
  outside.focus();
  key(outside, "Tab");
  expect(panel.contains(document.activeElement)).toBe(true);

  outside.focus();
  expect(panel.contains(document.activeElement)).toBe(false);
  key(outside, "Escape");
  expect(closes).toEqual(["dismissed"]);

  flushSync(() => root.unmount());
  expect(document.activeElement).toBe(opener);
  opener.remove();
  outside.remove();
  host.remove();
});

test("once the guide is gone, Escape no longer reaches it", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const closes: string[] = [];
  flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={(outcome) => closes.push(outcome)} />));
  flushSync(() => root.unmount());
  key(document.body, "Escape");
  expect(closes).toEqual([]);
  host.remove();
});

test("an engine whose command is missing reads Not installed even with a credential present", async () => {
  const { EnginesStep } = await import("./EnginesStep");
  type State = Parameters<typeof EnginesStep>[0]["claude"];
  const engineState = (engine: "claude" | "codex") => ({
    engine,
    status: "ready",
    active: "main",
    accounts: [{ id: "main", label: "Main", authPresent: true }],
  }) as unknown as State;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(
    <EnginesStep claude={engineState("claude")} codex={engineState("codex")} antigravity={{ cli: "found", auth: "signed_in", plan: null, loaded: true, probing: false, inconclusive: false, probe: async () => {}, reload: async () => {} }} cli={{ claude: "found", codex: "missing" }} now={0} onRecheck={() => {}} />,
  ));
  expect(host.querySelector("[data-onboarding-engine=claude]")?.getAttribute("data-engine-state")).toBe("connected");
  const codex = host.querySelector("[data-onboarding-engine=codex]")!;
  expect(codex.getAttribute("data-engine-state")).toBe("missing");
  expect(codex.textContent).toContain("Not installed");
  expect(codex.textContent).not.toContain("Connected");
  /* A missing command offers no sign-in, whatever credential is on disk. */
  expect(codex.querySelector("[data-onboarding-sign-in], [data-onboarding-add-account]")).toBeNull();
  flushSync(() => root.unmount());
  host.remove();
});

test("without a bot the guide numbers Accounts, Roles, Project and Orchestrator, and Telegram sits under Later after Memory, counted to four", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  botStatus = { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] };
  flushSync(() => root.render(<OnboardingDialog mode="guide" marker={null} onClose={() => {}} />));
  const steps = Array.from(host.querySelectorAll("[data-onboarding-step]")).map((element) => element.getAttribute("data-onboarding-step"));
  expect(steps).toEqual(["engines", "agents", "project", "orchestrator", "memory", "telegram", "phone", "voice", "check", "relay"]);
  expect(Array.from(host.querySelectorAll("[data-step-mark=later]")).length).toBe(6);
  expect(host.textContent).toContain("Later, any time");
  expect(host.querySelector("[data-onboarding-step=engines]")?.getAttribute("aria-current")).toBe("step");
  expect(host.textContent).toContain("Step 1 of 4");
  /* Roles kept its stored id `agents` and is the second numbered step. */
  expect(host.querySelector("[data-onboarding-step=agents]")?.textContent).toBe("2Roles");
  expect(host.querySelector("[data-onboarding-step=telegram]")?.textContent).toBe("·Telegram");
  /* The step kept its stored id and reads Accounts; a guide opened by hand starts on it with no welcome. */
  expect(host.querySelector("[data-onboarding-step=engines]")?.textContent).toBe("1Accounts");
  expect(host.querySelector("[data-onboarding-dialog]")?.getAttribute("data-onboarding-current")).toBe("engines");
  expect(host.querySelector("[data-onboarding-welcome]")).toBeNull();
  expect(host.querySelector("h2")?.textContent).toBe("Your agent accounts");
  /* One row per program, Copilot last. */
  expect(Array.from(host.querySelectorAll("[data-onboarding-programs] > li")).map((row) => row.getAttribute("data-onboarding-engine"))).toEqual(["claude", "codex", "antigravity", "copilot"]);
  flushSync(() => root.unmount());
  host.remove();
});

test("with a bot already connected Telegram is the fourth numbered step, before the orchestrator, counted to five; Memory stays under Later", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  botStatus = connectedBot([chatView({})]);
  try {
    flushSync(() => root.render(<OnboardingDialog mode="guide" marker={null} onClose={() => {}} />));
    await until(() => (host.textContent ?? "").includes("Step 1 of 5"));
    const steps = Array.from(host.querySelectorAll("[data-onboarding-step]")).map((element) => element.getAttribute("data-onboarding-step"));
    expect(steps).toEqual(["engines", "agents", "project", "telegram", "orchestrator", "memory", "phone", "voice", "check", "relay"]);
    expect(Array.from(host.querySelectorAll("[data-step-mark=later]")).length).toBe(5);
    expect(host.querySelector("[data-onboarding-step=telegram]")?.textContent).toBe("4Telegram");
    expect(host.querySelector("[data-onboarding-step=engines]")?.textContent).toBe("1Accounts");
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    botStatus = { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] };
  }
});

test("the relay service step is optional: it offers the engine that answers, and leaving it unpaired is a skip", async () => {
  answerAccounts({ claude: { active: "a", accounts: [signedIn("a", "Main")] }, codex: { active: "", accounts: [] } });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  requests.length = 0;
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="relay" marker={null} onClose={() => {}} />));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(host.querySelector("[data-onboarding-current]")?.getAttribute("data-onboarding-current")).toBe("relay");
  expect(host.textContent).toContain("Answer for a relay service");
  expect(host.querySelector("[data-onboarding-relay-engine=claude]")?.getAttribute("aria-checked")).toBe("true");
  expect(host.querySelector("[data-external-relay-connect-known=celestia]")).not.toBeNull();
  flushSync(() => host.querySelector<HTMLElement>("[data-onboarding-primary]")!.click());
  expect(requests.find((request) => request.url.includes("/api/onboarding") && request.method === "PUT")?.body).toEqual({ steps: { relay: "skipped" } });
  expect(host.querySelector("[data-onboarding-current]")?.getAttribute("data-onboarding-current")).toBe("engines");
  flushSync(() => root.unmount());
  host.remove();
});

/* Audit B29: a step mark shows at once; a write the server did not keep puts
   the step back as it was and says so on its row, and Retry sends it again. */
test("a step mark the server did not keep puts the step back and says so on its row, with Retry", async () => {
  answerAccounts({ claude: { active: "a", accounts: [signedIn("a", "Main")] }, codex: { active: "", accounts: [] } });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  requests.length = 0;
  onboardingRefusal = "the marker file is read-only";
  try {
    flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="relay" marker={null} onClose={() => {}} />));
    await new Promise((resolve) => setTimeout(resolve, 20));
    flushSync(() => host.querySelector<HTMLElement>("[data-onboarding-primary]")!.click());
    /* The step is skipped at once: the guide moves on before the write answers. */
    expect(host.querySelector("[data-onboarding-current]")?.getAttribute("data-onboarding-current")).toBe("engines");
    await until(() => Boolean(host.querySelector("[data-onboarding-mark-failed=relay]")));
    expect(host.querySelector("[data-onboarding-mark-failed=relay]")?.textContent).toContain("Couldn't save this step");
    const writes = () => requests.filter((request) => request.url.includes("/api/onboarding") && request.method === "PUT").map((request) => request.body);
    expect(writes()).toEqual([{ steps: { relay: "skipped" } }]);

    onboardingRefusal = null;
    flushSync(() => host.querySelector<HTMLElement>("[data-onboarding-mark-retry=relay]")!.click());
    expect(host.querySelector("[data-onboarding-mark-failed=relay]")).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writes()).toEqual([{ steps: { relay: "skipped" } }, { steps: { relay: "skipped" } }]);
    expect(host.querySelector("[data-onboarding-mark-failed=relay]")).toBeNull();
  } finally {
    onboardingRefusal = null;
    flushSync(() => root.unmount());
    host.remove();
  }
});

test("the relay service step left without pairing is done, never skipped, when a relay was paired before", async () => {
  answerAccounts({ claude: { active: "a", accounts: [signedIn("a", "Main")] }, codex: { active: "", accounts: [] } });
  relayBody = {
    relays: [{ id: "relay-1", origin: "https://relay.example", name: "Example relay", description: "", owner: { namespace: "example", id: "owner-1", display_name: "Person A", handle: null }, pairedAt: "2026-09-27T10:00:00.000Z", paused: false, targets: [] }],
    pending: [],
    status: [],
  };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  requests.length = 0;
  try {
    const marker = { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, lastHealth: null, walk: null, steps: { engines: "done", project: null, telegram: null, orchestrator: null, agents: null, memory: null, phone: null, voice: null, check: null, relay: null } } as const;
    flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="relay" marker={marker} onClose={() => {}} />));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(host.querySelector("[data-external-relay=relay-1]")).not.toBeNull();
    expect(host.querySelector("[data-onboarding-relay-skip]")).toBeNull();
    flushSync(() => host.querySelector<HTMLElement>("[data-onboarding-primary]")!.click());
    const writes = requests.filter((request) => request.url.includes("/api/onboarding") && request.method === "PUT").map((request) => request.body);
    expect(writes).toEqual([{ steps: { relay: "done" } }]);
  } finally {
    relayBody = { relays: [], pending: [], status: [] };
    flushSync(() => root.unmount());
    host.remove();
  }
});

test("#2166: a six-step marker with Accounts and Agents done lands on Project; the Tour is gone", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const marker = { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, lastHealth: null, walk: null, steps: { engines: "done", project: null, telegram: null, orchestrator: null, agents: "done", memory: null, phone: null, voice: null, check: null, relay: null } } as const;
  flushSync(() => root.render(<OnboardingDialog mode="guide" marker={marker} onClose={() => {}} />));
  expect(host.querySelector("[data-onboarding-step=project]")?.getAttribute("aria-current")).toBe("step");
  expect(host.textContent).toContain("Step 3 of 4");
  expect(host.textContent).toContain("Pick the project it will work on");
  expect(host.querySelector("[data-onboarding-step=tour]")).toBeNull();
  /* What the marker stored for `agents` while it sat under Later is the Roles step's state now. */
  expect(host.querySelector("[data-onboarding-step=agents] [data-step-mark]")?.getAttribute("data-step-mark")).toBe("done");
  flushSync(() => root.unmount());
  host.remove();
});

test("a marker written before Roles was numbered, with Accounts done and Agents never opened, lands on Roles as step 2", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const marker = { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, lastHealth: null, walk: null, steps: { engines: "done", project: "done", telegram: null, orchestrator: null, agents: null, memory: null, phone: null, voice: null, check: null, relay: null } } as const;
  flushSync(() => root.render(<OnboardingDialog mode="guide" marker={marker} onClose={() => {}} />));
  expect(host.querySelector("[data-onboarding-dialog]")?.getAttribute("data-onboarding-current")).toBe("agents");
  expect(host.textContent).toContain("Step 2 of 4");
  expect(host.querySelector("h2")?.textContent).toBe("Who does what");
  expect(host.querySelector("[data-onboarding-step=project] [data-step-mark]")?.getAttribute("data-step-mark")).toBe("done");
  flushSync(() => root.unmount());
  host.remove();
});

test("#2166: a Later step is outside Back and Continue and returns to the guide step it was opened from", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} onClose={() => {}} />));
  flushSync(() => (host.querySelector("[data-onboarding-step=voice]") as HTMLElement).click());
  expect(host.querySelector("[data-onboarding-step=voice]")?.getAttribute("aria-current")).toBe("step");
  expect(host.textContent).toContain("Where your dictation is transcribed");
  expect(host.querySelector("[data-onboarding-back]")).toBeNull();
  const primary = host.querySelector("[data-onboarding-primary]") as HTMLElement;
  expect(primary.textContent).toBe("Back to setup");
  flushSync(() => primary.click());
  expect(host.querySelector("[data-onboarding-step=project]")?.getAttribute("aria-current")).toBe("step");
  flushSync(() => root.unmount());
  host.remove();
});

test("#2166: the Project step offers repositories without preselecting the current project", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const projects = [
    { project: "repo-notes", name: "notes-app", cwd: "projects/notes-app", conversations: 12 },
    { project: "unresolved", name: "Unresolved project", cwd: null, conversations: 3 },
    { project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 1 },
  ];
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} projects={projects} currentProject="repo-todo" onClose={() => {}} onCreateProject={async () => ({ ok: false, code: "ERROR" })} />));
  const rows = Array.from(host.querySelectorAll("[data-onboarding-project]"));
  expect(rows.map((row) => row.getAttribute("data-onboarding-project"))).toEqual(["repo-notes", "repo-todo"]);
  expect(host.querySelector("[data-onboarding-project=repo-todo]")?.getAttribute("aria-checked")).toBe("false");
  expect(host.textContent).toContain("12 conversations");
  expect(host.textContent).toContain("1 conversation");
  const next = host.querySelector<HTMLButtonElement>("[data-onboarding-primary]")!;
  expect(next.disabled).toBe(true);
  expect(host.querySelector("[data-create-project-form]")).toBeNull();
  flushSync(() => (host.querySelector("[data-onboarding-project-other]") as HTMLElement).click());
  expect(host.querySelector("[data-create-project-form]")).not.toBeNull();
  flushSync(() => (rows[1] as HTMLButtonElement).click());
  expect(next.disabled).toBe(false);
  flushSync(() => next.click());
  expect(currentOf(host)).toBe("orchestrator");
  flushSync(() => root.unmount());

  /* With no listed project the form is already open. */
  const empty = createRoot(host);
  flushSync(() => empty.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} projects={[projects[1]!]} onClose={() => {}} onCreateProject={async () => ({ ok: false, code: "ERROR" })} />));
  expect(host.querySelector("[data-onboarding-project]")).toBeNull();
  expect(host.querySelector("[data-create-project-form]")).not.toBeNull();
  flushSync(() => empty.unmount());
  host.remove();
});

/* Typing here calls the handler outside a browser event, so the form's effects (which tell the
   guide what it holds) run on the next task, as they do between a person's keystroke and click. */
async function typeName(host: HTMLElement, value: string): Promise<void> {
  const input = host.querySelector("[data-create-project-form] input") as HTMLInputElement;
  const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
  flushSync(() => (input as unknown as Record<string, { onChange: (event: unknown) => void }>)[propsKey]!.onChange({ target: { value } }));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

const onProjectStep = (host: HTMLElement) => (host.textContent ?? "").includes("Step 3 of 4");

test("the Project step: Continue with a name typed creates the project and moves on", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const creations: Array<[string, string | null]> = [];
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} projects={[]} onClose={() => {}} onCreateProject={async (name, folder) => {
    creations.push([name, folder]);
    return { ok: true, project: "repo-pr-gram", root: "projects/pr-gram" };
  }} />));
  const primary = () => host.querySelector("[data-onboarding-primary]") as HTMLElement;
  const create = host.querySelector("[data-create-project-form] button[type=submit]") as HTMLElement;
  /* One filled control while the name is typed: Continue, and Create stays a border. */
  expect(primary().className).toContain("bg-brand");
  expect(create.className).not.toContain("bg-brand");
  await typeName(host, "PR GRAM");
  flushSync(() => primary().click());
  await until(() => !onProjectStep(host));
  expect(creations).toEqual([["PR GRAM", null]]);
  expect(onProjectStep(host)).toBe(false);
  flushSync(() => root.unmount());
  host.remove();
});

test("the Project step: an empty name or a refused create keeps the guide on the step", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} projects={[]} onClose={() => {}} onCreateProject={async () => ({ ok: false, code: "NO_FREE_FOLDER" })} />));
  const next = host.querySelector<HTMLButtonElement>("[data-onboarding-primary]")!;
  expect(next.disabled).toBe(true);
  await typeName(host, "   ");
  expect(next.disabled).toBe(true);
  await typeName(host, "PR GRAM");
  flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
  await until(() => Boolean(host.querySelector("[data-create-project-form] [role=alert]")));
  expect(onProjectStep(host)).toBe(true);
  await typeName(host, "");
  expect(next.disabled).toBe(true);
  flushSync(() => next.click());
  expect(onProjectStep(host)).toBe(true);
  flushSync(() => root.unmount());
  host.remove();
});

test("the Project step: a taken name makes «Open it» the filled control, and Continue opens that project", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} projects={[]} onClose={() => {}} onCreateProject={async () => ({
    ok: false, code: "DUPLICATE_NAME", project: "repo-existing", displayName: "PR GRAM", root: "projects/pr-gram",
  })} />));
  await typeName(host, "PR GRAM");
  flushSync(() => (host.querySelector("[data-create-project-form]") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await until(() => Boolean(host.querySelector("[data-create-open-existing]")));
  const open = host.querySelector("[data-create-open-existing]") as HTMLElement;
  expect(open.className).toContain("bg-brand");
  expect(host.querySelector("[data-create-project-form] button[type=submit]")).toBeNull();
  /* The form reports its draft to the guide after it has drawn "Open it". */
  await until(() => !(host.querySelector("[data-onboarding-primary]") as HTMLElement).className.includes("bg-brand"));
  expect((host.querySelector("[data-onboarding-primary]") as HTMLElement).className).not.toContain("bg-brand");
  flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
  await until(() => !onProjectStep(host));
  expect(onProjectStep(host)).toBe(false);
  flushSync(() => root.unmount());
  host.remove();
});

test("#2166: Escape in the Project step's folder picker closes the picker, not the guide", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const closes: string[] = [];
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} projects={[]} onClose={(outcome) => closes.push(outcome)} onCreateProject={async () => ({ ok: false, code: "ERROR" })} />));
  /* The picker is the collapsed secondary path; the name alone is the default. */
  expect(host.querySelector("[data-directory-trigger]")).toBeNull();
  flushSync(() => (host.querySelector("[data-create-existing-toggle]") as HTMLElement).click());
  flushSync(() => (host.querySelector("[data-directory-trigger]") as HTMLElement).click());
  const combobox = host.querySelector("[role=combobox]") as HTMLElement;
  expect(combobox).not.toBeNull();
  flushSync(() => key(combobox, "Escape"));
  expect(closes).toEqual([]);
  expect(host.querySelector("[data-directory-picker=open]")).toBeNull();
  /* With the picker closed, Escape closes the guide as everywhere else. */
  flushSync(() => key(host.querySelector("[data-directory-trigger]")!, "Escape"));
  expect(closes).toEqual(["dismissed"]);
  flushSync(() => root.unmount());
  host.remove();
});

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !check(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

test("#2166: Create hands the project's draft a confirm on the chosen runtime and closes the guide as completed", async () => {
  answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "", cli: "found", accounts: [] }, copilot: { active: "", accounts: [] } });
  const { onOrchestratorDraftRequest, takePendingSeatConfirm } = await import("@/components/orchestrator/draftPrefill");
  const requests: unknown[] = [];
  const off = onOrchestratorDraftRequest((request) => requests.push(request));
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const closes: unknown[] = [];
  const projects = [{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }];
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} markerStatus="read" projects={projects} onClose={(outcome, steps) => closes.push({ outcome, steps })} />));
  chooseProject(host, "orchestrator");
  expect(host.textContent).toContain("Create its orchestrator");
  expect(host.textContent).toContain("The orchestrator takes your requests");
  expect(host.querySelector("[data-onboarding-primary]")?.textContent).toBe("Finish without it");
  await until(() => Boolean(host.querySelector<HTMLButtonElement>("[data-onboarding-orchestrator-create]:not([disabled])")) && (host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent ?? "").includes("account Main"));
  expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent).toContain("Claude · Opus");
  expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent).toContain("high effort");
  expect(host.querySelector("[data-onboarding-cost]")?.textContent).toContain("$0.60 for 100k uncached input + 10k output tokens");
  expect(host.querySelector("[data-onboarding-permissions]")?.textContent).toContain("without per-action confirmations by default");
  /* Codex is not connected, so no cheaper Codex choice is offered. */
  expect(host.querySelector("[data-onboarding-cheaper]")).toBeNull();

  flushSync(() => (host.querySelector("[data-onboarding-orchestrator-create]") as HTMLElement).click());
  off();
  expect(requests).toEqual([{ project: "repo-todo", launch: { engine: "claude", model: "opus", effort: "high", account: "default" }, confirm: true }]);
  expect(closes).toEqual([{ outcome: "completed", steps: { project: "done", orchestrator: "done" } }]);
  expect(takePendingSeatConfirm("repo-todo")).toMatchObject({ project: "repo-todo", launch: { account: "default" } });
  flushSync(() => root.unmount());
  host.remove();
});

test("the Orchestrator step carries the installation's Legatus switch, off until it is turned on there", async () => {
  legatusSetting = null;
  answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "", cli: "found", accounts: [] } });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const projects = [{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }];
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} markerStatus="read" projects={projects} onClose={() => {}} />));
  const toggle = () => host.querySelector<HTMLButtonElement>('[data-onboarding-legatus] [data-legatus-setting="onboarding"] [role="switch"]');
  await until(() => toggle()?.disabled === false);
  expect(toggle()?.getAttribute("aria-label")).toBe("Legatus answers forms");
  expect(toggle()?.getAttribute("aria-checked")).toBe("false");
  expect(host.querySelector("[data-onboarding-legatus]")?.textContent).toContain("Off: orchestrators' forms wait for your answer.");
  requests.length = 0;
  flushSync(() => toggle()!.click());
  await until(() => toggle()?.getAttribute("aria-checked") === "true");
  expect(requests.filter((request) => request.method === "PUT")).toEqual([{ url: "/api/operator/settings", method: "PUT", body: { legatusEnabled: true } }]);
  expect(legatusSetting).toMatchObject({ enabled: true });
  flushSync(() => root.unmount());
  host.remove();
  legatusSetting = null;
});

test("#2166: step 3 says what is missing: a project, an engine, or a signed-in account", async () => {
  const projects = [{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }];
  const host = document.createElement("div");
  document.body.appendChild(host);

  answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "", cli: "found", accounts: [] } });
  let root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} projects={[]} onClose={() => {}} />));
  await until(() => (host.textContent ?? "").includes("Pick a project first."));
  /* The Project row says it and leads to Project; with nothing chosen it offers no Change, and nothing below repeats it. */
  expect(host.querySelector("[data-onboarding-orchestrator-no-project]")?.textContent).toBe("Pick a project first.");
  expect((host.querySelector("[data-onboarding-orchestrator]")?.textContent ?? "").split("Pick a project first.").length - 1).toBe(1);
  expect([...host.querySelectorAll("[data-onboarding-orchestrator-go]")].map((button) => `${button.getAttribute("data-onboarding-orchestrator-go")}:${button.textContent}`)).toEqual(["project:Go to Project"]);
  expect(host.querySelector("[data-onboarding-orchestrator-change=project]")).toBeNull();
  /* The engine is connected, so its row still reads the runtime, with Change. */
  expect(host.querySelector("[data-onboarding-orchestrator-change=runs-on]")).not.toBeNull();
  expect(host.querySelector("[data-onboarding-orchestrator-create]")).toBeNull();
  flushSync(() => (host.querySelector("[data-onboarding-orchestrator-go=project]") as HTMLElement).click());
  expect(host.querySelector("[data-onboarding-step=project]")?.getAttribute("aria-current")).toBe("step");
  flushSync(() => root.unmount());

  answerAccounts({ claude: { active: "", cli: "found", accounts: [] }, codex: { active: "", cli: "found", accounts: [] } });
  root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} projects={projects} onClose={() => {}} />));
  chooseProject(host, "orchestrator");
  await until(() => (host.textContent ?? "").includes("Connect Claude or Codex first."));
  expect(host.querySelector("[data-onboarding-orchestrator-go=engines]")).not.toBeNull();
  flushSync(() => root.unmount());

  /* Two Claude accounts: Main signed in, Work signed out and active. The
     step starts on the signed-in one; chosen by hand, Work turns the
     button into its sign-in. */
  const signedOut = { id: "work", label: "Work", kind: "managed", authPresent: false, loginPending: false, loginState: "idle", deviceAuth: null, auth: { state: "signed_out" } };
  answerAccounts({ claude: { active: "work", cli: "found", accounts: [signedOut] }, codex: { active: "", cli: "found", accounts: [signedIn("cx", "Codex main")] } });
  root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} projects={projects} onClose={() => {}} />));
  chooseProject(host, "orchestrator");
  await until(() => Boolean(host.querySelector("[data-onboarding-orchestrator-create], [data-onboarding-orchestrator-signin]")) && (host.textContent ?? "").includes("account"));
  /* Claude has no signed-in account, so the runtime falls back to Codex. */
  expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent).toContain("Codex");
  flushSync(() => root.unmount());

  answerAccounts({ claude: { active: "work", cli: "found", accounts: [signedOut, { ...signedIn("default", "Main"), auth: { state: "signed_out" }, authPresent: true }] }, codex: { active: "", cli: "found", accounts: [] } });
  root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} projects={projects} onClose={() => {}} />));
  chooseProject(host, "orchestrator");
  await until(() => Boolean(host.querySelector("[data-onboarding-orchestrator-signin]")));
  expect(host.textContent).toContain("is signed out, so the orchestrator cannot start yet.");
  expect(host.querySelector("[data-onboarding-orchestrator-signin]")?.textContent).toContain("Sign in to Claude first");
  flushSync(() => (host.querySelector("[data-onboarding-orchestrator-signin]") as HTMLElement).click());
  expect(host.querySelector("[data-onboarding-step=engines]")?.getAttribute("aria-current")).toBe("step");
  flushSync(() => root.unmount());
  host.remove();
  answerAccounts({ claude: { active: "", accounts: [] }, codex: { active: "", accounts: [] } });
});

/* Onboarding v2, slice 1 (A5): with no engine the step read "Runs on Claude · Opus · account Main" and "It uses your
   Claude plan", and without a project its only stated blocker was the project. The row now names what is missing
   and leads to Accounts; nothing on the step claims a runtime. */
test("the orchestrator step with no engine claims no runtime: the Runs on row names what is missing and leads to Accounts, with and without a project", async () => {
  const projects = [{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }];
  const host = document.createElement("div");
  document.body.appendChild(host);
  const step = () => host.querySelector("[data-onboarding-orchestrator]")!;
  const named = () => host.querySelector("[data-onboarding-orchestrator-no-engine]");
  const occurrences = (text: string) => (step().textContent ?? "").split(text).length - 1;

  /* Nothing installed, nothing chosen: the step list still opens Orchestrator directly. With nobody signed
     in the Roles step has nothing to write, and its Continue waits only for the mapping to be read. */
  answerAccounts({ claude: { active: "", cli: "missing", accounts: [] }, codex: { active: "", cli: "missing", accounts: [] } });
  let root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" marker={null} markerStatus="read" projects={projects} onClose={() => {}} />));
  await until(() => host.querySelector("[data-onboarding-engine=claude]")?.getAttribute("data-engine-state") === "missing");
  requests.length = 0;
  flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
  expect(host.querySelector("[data-onboarding-dialog]")?.getAttribute("data-onboarding-current")).toBe("agents");
  await until(() => !(host.querySelector("[data-onboarding-primary]") as HTMLButtonElement).disabled);
  flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
  await until(() => host.querySelector("[data-onboarding-dialog]")?.getAttribute("data-onboarding-current") === "project");
  expect(requests.filter((request) => request.method === "PUT" && request.url.includes("/api/roles"))).toEqual([]);
  expect(host.querySelector<HTMLButtonElement>("[data-onboarding-primary]")!.disabled).toBe(true);
  flushSync(() => (host.querySelector("[data-onboarding-step=orchestrator]") as HTMLElement).click());
  expect(host.querySelector("[data-onboarding-dialog]")?.getAttribute("data-onboarding-current")).toBe("orchestrator");
  await until(() => Boolean(named()));
  expect(named()!.textContent).toBe("Connect Claude or Codex first.");
  expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")).toBeNull();
  expect(host.querySelector("[data-onboarding-orchestrator-change=runs-on]")).toBeNull();
  for (const claim of ["Opus", "account Main", "Claude plan", "API cost estimate"]) expect(step().textContent).not.toContain(claim);
  expect(host.querySelector("[data-onboarding-cost]")).toBeNull();
  expect(host.querySelector("[data-onboarding-permissions]")).not.toBeNull();
  /* Both blockers are stated the same way: each once, in its own row, with the one action that leads to its step. No row with nothing chosen reads Change. */
  expect(occurrences("Connect Claude or Codex first.")).toBe(1);
  expect(occurrences("Pick a project first.")).toBe(1);
  expect(host.querySelector("[data-onboarding-orchestrator-no-project]")?.textContent).toBe("Pick a project first.");
  expect([...host.querySelectorAll("[data-onboarding-orchestrator-go]")].map((button) => `${button.getAttribute("data-onboarding-orchestrator-go")}:${button.textContent}`)).toEqual(["project:Go to Project", "engines:Go to Accounts"]);
  expect(host.querySelector("[data-onboarding-orchestrator-change]")).toBeNull();
  expect(host.querySelector("[data-onboarding-orchestrator-create]")).toBeNull();
  expect(host.querySelector("[data-onboarding-primary]")?.textContent).toBe("Finish without it");
  flushSync(() => (host.querySelector("[data-onboarding-orchestrator-go=engines]") as HTMLElement).click());
  expect(host.querySelector("[data-onboarding-step=engines]")?.getAttribute("aria-current")).toBe("step");
  flushSync(() => root.unmount());

  /* Installed and signed out, with a project chosen: the engine is the only thing missing, said once. */
  const signedOut = { id: "work", label: "Work", kind: "managed", authPresent: false, loginPending: false, loginState: "idle", deviceAuth: null, auth: { state: "signed_out" } };
  answerAccounts({ claude: { active: "work", cli: "found", accounts: [signedOut] }, codex: { active: "", cli: "found", accounts: [] } });
  root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} markerStatus="read" projects={projects} onClose={() => {}} />));
  chooseProject(host, "orchestrator");
  await until(() => Boolean(named()));
  expect(occurrences("Connect Claude or Codex first.")).toBe(1);
  expect(step().textContent).not.toContain("Pick a project first.");
  expect(host.querySelector("[data-onboarding-orchestrator-no-project]")).toBeNull();
  expect(host.querySelector("[data-onboarding-orchestrator-change=project]")?.textContent).toBe("Change");
  expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")).toBeNull();
  expect(host.querySelector("[data-onboarding-orchestrator-signin]")).toBeNull();
  expect(host.querySelectorAll("[data-onboarding-orchestrator-go]").length).toBe(1);
  expect(host.querySelector("[data-onboarding-orchestrator-create]")).toBeNull();
  expect(step().textContent).not.toContain("Claude plan");
  flushSync(() => root.unmount());

  /* The same step once an engine is signed in: the row reads the runtime again, with Change, and the plan it spends. */
  answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "", cli: "found", accounts: [] } });
  root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} markerStatus="read" projects={projects} onClose={() => {}} />));
  chooseProject(host, "orchestrator");
  await until(() => (host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent ?? "").includes("account Main"));
  expect(named()).toBeNull();
  expect(host.querySelector("[data-onboarding-orchestrator-go]")).toBeNull();
  expect(host.querySelector("[data-onboarding-orchestrator-change=runs-on]")).not.toBeNull();
  expect(host.querySelector("[data-onboarding-orchestrator-plan]")?.textContent).toContain("It uses your Claude plan.");
  flushSync(() => root.unmount());
  host.remove();
  answerAccounts({ claude: { active: "", accounts: [] }, codex: { active: "", accounts: [] } });
});

/* While the engines' sign-in states are still being read the step claims neither: no missing engine yet. Each read
   is held and released by the case, and the case knows when the step has taken an answer in, so no state below
   depends on how long a read takes. */
test("the orchestrator step does not call an engine missing before the accounts read has answered", async () => {
  const { act } = await import("react");
  const real = globalThis.fetch;
  type Read = "roles" | "accounts";
  const gate = () => {
    let open: () => void = () => {};
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { opened, open };
  };
  let held = { roles: gate(), accounts: gate() };
  let rolesTaken = gate();
  let state: Record<Read, "unasked" | "held" | "answered"> = { roles: "unasked", accounts: "unasked" };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const read: Read | null = url.endsWith("/api/accounts") || url.includes("/api/accounts?") ? "accounts" : url.includes("/api/roles") ? "roles" : null;
    if (read === null) return real(input, init);
    const asked = { state, held: held[read], taken: rolesTaken };
    asked.state[read] = "held";
    await asked.held.opened;
    const response = await real(input, init);
    /* A read has answered once its caller holds the body. */
    const body = response.json.bind(response);
    response.json = async () => {
      const value = await body();
      asked.state[read] = "answered";
      if (read === "roles") asked.taken.open();
      return value;
    };
    return response;
  }) as typeof fetch;
  const none = { claude: { active: "", cli: "missing", accounts: [] }, codex: { active: "", cli: "missing", accounts: [] } };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const named = () => host.querySelector("[data-onboarding-orchestrator-no-engine]");
  const guide = <OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} projects={[]} onClose={() => {}} />;
  const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const actBefore = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
  let root = createRoot(host);
  try {
    /* The roles read has answered; the accounts read has not. `act` returns after the render the roles' answer
       caused, so the step below is the one that holds the roles and still waits for the engines. */
    answerAccounts(none);
    held.roles.open();
    flushSync(() => root.render(guide));
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
    try {
      await act(async () => { await rolesTaken.opened; });
    } finally {
      actEnvironment.IS_REACT_ACT_ENVIRONMENT = actBefore;
    }
    expect(state).toEqual({ roles: "answered", accounts: "held" });
    expect(host.querySelector("[data-onboarding-orchestrator]")).not.toBeNull();
    expect(named()).toBeNull();
    held.accounts.open();
    await until(() => Boolean(named()));
    expect(state.accounts).toBe("answered");
    expect(named()?.textContent).toBe("Connect Claude or Codex first.");
    expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")).toBeNull();
    flushSync(() => root.unmount());

    /* The other order: the accounts read has answered with no engine and the roles read has not. The row names the
       missing engine without waiting for the roles. */
    held = { roles: gate(), accounts: gate() };
    rolesTaken = gate();
    state = { roles: "unasked", accounts: "unasked" };
    answerAccounts(none);
    held.accounts.open();
    root = createRoot(host);
    flushSync(() => root.render(guide));
    await until(() => Boolean(named()));
    expect(state).toEqual({ roles: "held", accounts: "answered" });
    expect(named()?.textContent).toBe("Connect Claude or Codex first.");
    expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")).toBeNull();
  } finally {
    held.roles.open();
    held.accounts.open();
    flushSync(() => root.unmount());
    host.remove();
    globalThis.fetch = real;
    answerAccounts({ claude: { active: "", accounts: [] }, codex: { active: "", accounts: [] } });
  }
});

test("slice 3: the Dictation menu mode shows the Voice step alone, without the step list or the footer", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="voice" marker={null} onClose={() => {}} />));
  expect(host.querySelector("[data-onboarding-dialog]")?.getAttribute("data-onboarding-dialog")).toBe("voice");
  expect(host.querySelector("[data-onboarding-step]")).toBeNull();
  expect(host.querySelector("[data-onboarding-primary]")).toBeNull();
  expect(host.querySelector("[role=dialog]")?.getAttribute("aria-label")).toBe("Dictation");
  expect(host.textContent).toContain("Where your dictation is transcribed");
  for (let attempt = 0; attempt < 50 && !host.querySelector("[data-onboarding-voice]"); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(host.querySelector("[data-onboarding-voice]")).not.toBeNull();
  flushSync(() => root.unmount());
  host.remove();
});

/* Delegatus rename, slice 2: the guide names the product Delegatus in both
   languages, and the former name is gone from what it renders; #2166: the
   last step is the orchestrator's, in both languages. */
test("the guide's title names Delegatus and its last step creates the orchestrator, in en and in uk", async () => {
  const { setLocale } = await import("@/lib/i18n");
  const cases = [
    { locale: "en" as const, title: "Set up Delegatus", heading: "Create its orchestrator" },
    { locale: "uk" as const, title: "Налаштування Delegatus", heading: "Створіть його оркестратора" },
  ];
  try {
    for (const { locale, title, heading } of cases) {
      setLocale(locale);
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} onClose={() => {}} />));
      const panel = host.querySelector<HTMLElement>("[role=dialog]")!;
      expect(panel.getAttribute("aria-label")).toBe(title);
      expect(panel.querySelector("h2")?.textContent).toBe(heading);
      expect(host.textContent).not.toContain("Agent Log Viewer");
      flushSync(() => root.unmount());
      host.remove();
    }
  } finally {
    setLocale("en");
  }
});

/* docs/design/orchestrator-reports.md §5.6: the optional "Reports to Telegram"
   step, built from the bot panel's own pieces. Chats and names are invented. */

const PROJECTS = [{ project: "repo-widgets", name: "widgets", cwd: "projects/widgets", conversations: 2 }];
const chatView = (over: Record<string, unknown>) => ({
  chatId: "-100101", title: "Team Reports", type: "supergroup", username: null, isForum: false, member: true, alias: "team-reports",
  postAllowed: true, postable: true, seesAllMessages: false, readdToApply: false, lastMessageAt: null, lastPostAt: null, lastPostBy: null, storedMessages: 0, ...over,
});
const connectedBot = (chats: unknown[]) => ({
  connected: true, bot: { name: "Report Bot", username: "report_test_bot", canReadAllGroupMessages: false, canJoinGroups: true },
  receiving: "polling", lastUpdateAt: null, lastCheckedAt: null, chats, limits: [],
});

/* Counts the bot answers the dialog has read to the end, so a case waits for the state it needs instead of for a time. */
function watchBotAnswers() {
  const real = globalThis.fetch;
  let answered = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const response = await real(input, init);
    if (!url.startsWith("/api/telegram/bot") || init?.method === "POST") return response;
    const read = response.json.bind(response);
    response.json = async () => { try { return await read(); } finally { answered += 1; } };
    return response;
  }) as typeof fetch;
  return {
    answered: () => answered,
    /* Resolves once the answer counted so far has been applied: a macrotask boundary drains every microtask it started. */
    applied: async (count: number) => { await until(() => answered >= count); await new Promise((resolve) => setTimeout(resolve, 0)); },
    restore: () => { globalThis.fetch = real; },
  };
}

function renderTelegramStep(onClose: (outcome: string, steps?: unknown) => void = () => {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="telegram" marker={null} projects={PROJECTS} currentProject="repo-widgets" onClose={onClose} />));
  chooseProject(host, "telegram");
  return { host, done: () => { flushSync(() => root.unmount()); host.remove(); } };
}

test("with no bot connected Telegram sits under Later: the token form, no Skip, and one way back that settles nothing", async () => {
  requests.length = 0;
  botStatus = { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] };
  const { host, done } = renderTelegramStep();
  await until(() => (host.textContent ?? "").includes("paste the token BotFather gave you"));
  expect(host.textContent).toContain("Later, any time");
  expect(host.querySelector("[data-onboarding-step=telegram]")?.getAttribute("aria-current")).toBe("step");
  expect(host.querySelector("input[type=password]")).not.toBeNull();
  expect(host.textContent).toContain("reports carry no private information, and they are posted silently, with no links");
  expect(host.querySelector("[data-onboarding-telegram-skip]")).toBeNull();
  expect(host.querySelector("[data-onboarding-telegram-save]")).toBeNull();
  const footer = Array.from(host.querySelectorAll("footer button")).map((button) => button.textContent);
  expect(footer).toEqual(["Back to setup"]);
  expect((host.querySelector("footer [data-onboarding-primary]") as HTMLElement).className).not.toContain("bg-brand");
  flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
  /* Back to the guide step the Later row was opened from. */
  expect(host.querySelector("[data-onboarding-step=project]")?.getAttribute("aria-current")).toBe("step");
  expect(requests.filter((request) => request.url.includes("/api/projects/settings") && request.method === "PUT")).toEqual([]);
  done();
});

test("a connected bot makes Telegram the third numbered step: Continue is the one filled footer button and there is no Save or Skip", async () => {
  botStatus = connectedBot([chatView({})]);
  const { host, done } = renderTelegramStep();
  await until(() => (host.textContent ?? "").includes("Step 3 of 4"));
  await until(() => Boolean(host.querySelector("[data-onboarding-report-chat=team-reports]")));
  expect(host.querySelector("[data-onboarding-telegram-save]")).toBeNull();
  expect(host.querySelector("[data-onboarding-telegram-skip]")).toBeNull();
  const footer = Array.from(host.querySelectorAll("footer button")) as HTMLElement[];
  expect(footer.map((button) => button.textContent)).toEqual(["Back", "Continue"]);
  expect(footer.filter((button) => button.className.includes("bg-brand")).map((button) => button.textContent)).toEqual(["Continue"]);
  done();
  botStatus = { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] };
});

test("a bot connected inside the Later Telegram step keeps its filled Use this in the body and the footer's one way back bordered", async () => {
  requests.length = 0;
  botStatus = { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] };
  const watching = watchBotAnswers();
  const { host, done } = renderTelegramStep();
  await until(() => (host.textContent ?? "").includes("paste the token BotFather gave you"));
  /* The first read of the bot answered: no bot, so the lists are fixed. */
  await watching.applied(1);
  botStatus = connectedBot([chatView({})]);
  const token = host.querySelector("input[type=password]") as HTMLInputElement;
  token.value = "123456:ABC";
  flushSync(() => (token.closest("form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await until(() => Boolean(host.querySelector("[data-onboarding-telegram-save]")));
  /* The lists were fixed by the first answer: the step stays under Later, with its own filled action. */
  expect(host.textContent).toContain("Later, any time");
  expect(host.querySelector("[data-onboarding-telegram-save]")!.className).toContain("bg-brand");
  expect(Array.from(host.querySelectorAll("footer button")).map((button) => button.textContent)).toEqual(["Back to setup"]);
  expect((host.querySelector("footer [data-onboarding-primary]") as HTMLElement).className).not.toContain("bg-brand");
  done();
  watching.restore();
  botStatus = { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] };
});

/* A guide opened with no explicit step picks its first open step from the lists the first bot answer fixes. */
function renderFirstOpen(marker: unknown) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" marker={marker as never} markerStatus="read" projects={PROJECTS} currentProject="repo-widgets" onClose={() => {}} />));
  return { host, done: () => { flushSync(() => root.unmount()); host.remove(); } };
}
const settledMarker = () => ({ schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, lastHealth: null, walk: null, steps: { engines: "done", project: "done", telegram: null, orchestrator: null, agents: "done", memory: null, phone: null, voice: null, check: null, relay: null } });

test("a guide reopened with a bot connected lands on the unresolved Telegram step once the first bot answer is in, not on the orchestrator", async () => {
  botStatus = connectedBot([chatView({})]);
  const { host, done } = renderFirstOpen(settledMarker());
  try {
    await until(() => (host.textContent ?? "").includes("Step 4 of 5"));
    expect(host.querySelector("[data-onboarding-dialog]")?.getAttribute("data-onboarding-current")).toBe("telegram");
    expect(host.querySelector("[data-onboarding-step=telegram]")?.getAttribute("aria-current")).toBe("step");
    expect(host.textContent).not.toContain("Step 5 of 5");
  } finally {
    done();
    botStatus = { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] };
  }
});

test("the same reopened guide without a bot opens on the orchestrator as step 4 of 4", async () => {
  botStatus = { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] };
  const { host, done } = renderFirstOpen(settledMarker());
  try {
    await until(() => (host.textContent ?? "").includes("Step 4 of 4"));
    expect(host.querySelector("[data-onboarding-dialog]")?.getAttribute("data-onboarding-current")).toBe("orchestrator");
  } finally {
    done();
  }
});

test("a person who already moved to another step before the bot answered is not pulled back to Telegram", async () => {
  botStatus = connectedBot([chatView({})]);
  const gate: { release: () => void } = { release: () => {} };
  const held = new Promise<void>((resolve) => { gate.release = resolve; });
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("/api/telegram/bot")) await held;
    return real(input, init);
  }) as typeof fetch;
  const { host, done } = renderFirstOpen(settledMarker());
  try {
    await until(() => host.querySelector("[data-onboarding-step=orchestrator]") !== null);
    flushSync(() => (host.querySelector("[data-onboarding-step=orchestrator]") as HTMLElement).click());
    gate.release();
    await until(() => (host.textContent ?? "").includes("Step 4 of 4"));
    expect(host.querySelector("[data-onboarding-dialog]")?.getAttribute("data-onboarding-current")).toBe("orchestrator");
  } finally {
    gate.release();
    globalThis.fetch = real;
    done();
    botStatus = { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] };
  }
});

test("Continue on the numbered Telegram step saves the chosen chat first and moves on only once it is kept", async () => {
  requests.length = 0;
  botStatus = connectedBot([chatView({})]);
  const { host, done } = renderTelegramStep();
  await until(() => (host.textContent ?? "").includes("Step 3 of 4") && Boolean(host.querySelector("[data-onboarding-report-chat=team-reports]")));
  flushSync(() => (host.querySelector("[data-onboarding-report-chat=team-reports]") as HTMLElement).click());
  flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
  await until(() => host.querySelector("[data-onboarding-step=orchestrator]")?.getAttribute("aria-current") === "step");
  expect(requests.find((request) => request.url.includes("/api/projects/settings") && request.method === "PUT")!.body).toEqual({ project: "repo-widgets", reportTelegram: { chat: "team-reports", name: "Widgets" } });
  await until(() => requests.some((request) => request.url.includes("/api/onboarding") && JSON.stringify(request.body) === JSON.stringify({ steps: { telegram: "done" } })));
  done();
  botStatus = { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] };
});

test("a refused save keeps the numbered Telegram step open with its error, and nothing is marked done", async () => {
  requests.length = 0;
  botStatus = connectedBot([chatView({})]);
  const real = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/api/projects/settings") && init?.method === "PUT") { requests.push({ url, method: "PUT", body: JSON.parse(String(init.body)) }); return json({ error: "refused" }, 409); }
    return real(input, init);
  }) as typeof fetch;
  try {
    const { host, done } = renderTelegramStep();
    await until(() => (host.textContent ?? "").includes("Step 3 of 4") && Boolean(host.querySelector("[data-onboarding-report-chat=team-reports]")));
    flushSync(() => (host.querySelector("[data-onboarding-report-chat=team-reports]") as HTMLElement).click());
    flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
    await until(() => (host.textContent ?? "").includes("Could not save it"));
    expect(host.querySelector("[data-onboarding-step=telegram]")?.getAttribute("aria-current")).toBe("step");
    expect(requests.some((request) => request.url.includes("/api/onboarding") && JSON.stringify(request.body) === JSON.stringify({ steps: { telegram: "done" } }))).toBe(false);
    done();
  } finally {
    globalThis.fetch = real;
    botStatus = { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] };
  }
});

test("a connected bot lists the chats that accept posts, allows another in place, prefills the name and requires it, and Use this writes the destination", async () => {
  requests.length = 0;
  botStatus = connectedBot([chatView({}), chatView({ chatId: "-100202", title: "Lounge", alias: null, postAllowed: false, postable: false })]);
  const { host, done } = renderTelegramStep();
  await until(() => Boolean(host.querySelector("[data-onboarding-report-chat=team-reports]")) && (host.querySelector<HTMLInputElement>("[data-onboarding-report-name]")?.value ?? "") === "Widgets");
  await until(() => (host.textContent ?? "").includes("Step 3 of 4"));
  expect(host.textContent).toContain("Bot: Report Bot");
  expect(host.querySelector("[data-onboarding-report-chat=log-only]")).not.toBeNull();
  /* The chat the bot may not post to yet has the panel's own switch; the bot
     route answers the switch with both chats accepting posts. */
  botStatus = connectedBot([chatView({}), chatView({ chatId: "-100202", title: "Lounge", alias: "lounge" })]);
  const allow = host.querySelector("[role=switch]") as HTMLButtonElement;
  expect(allow.getAttribute("aria-label")).toContain("Lounge");
  flushSync(() => allow.click());
  await until(() => Boolean(host.querySelector("[data-onboarding-report-chat=lounge]")));
  expect(requests.find((request) => request.method === "POST")!.body).toEqual({ action: "chat", chatId: "-100202", alias: "lounge", postAllowed: true });

  /* Two chats now accept posts and none was chosen: nothing to use yet. */
  expect(host.querySelector("[data-onboarding-report-chat=team-reports]")!.getAttribute("aria-checked")).toBe("false");
  flushSync(() => (host.querySelector("[data-onboarding-report-chat=team-reports]") as HTMLElement).click());
  flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
  await until(() => requests.some((request) => request.url.includes("/api/projects/settings") && request.method === "PUT"));
  expect(requests.find((request) => request.url.includes("/api/projects/settings") && request.method === "PUT")!.body).toEqual({ project: "repo-widgets", reportTelegram: { chat: "team-reports", name: "Widgets" } });
  /* The step is marked once the server keeps the write, and the dialog moves on. */
  await until(() => requests.some((request) => request.url.includes("/api/onboarding") && JSON.stringify(request.body) === JSON.stringify({ steps: { telegram: "done" } })));
  done();
});

/* Only a project the operator marked reports to Telegram: with no choice
   stored, the step says reports are not going to Telegram and offers the
   chats, and nothing is preselected or marked in use, however many chats
   accept posts. */
const NOT_REPORTING = "Not reporting to Telegram: reports go to the log only until you pick a chat for this project.";

for (const [label, chats] of [
  ["exactly one allowed chat", [chatView({})]],
  ["several allowed chats", [chatView({}), chatView({ chatId: "-100202", title: "Lounge", alias: "lounge" })]],
] as const) {
  test(`a project that never chose, with ${label}, is not reporting to Telegram and nothing is preselected`, async () => {
    botStatus = connectedBot([...chats]);
    reportSettings = { reportTelegram: null, reportDestination: null, postableChats: chats.length };
    try {
      const { host, done } = renderTelegramStep();
      await until(() => Boolean(host.querySelector("[data-onboarding-report-not-reporting]")));
      expect(host.querySelector("[data-onboarding-report-not-reporting]")!.textContent).toBe(NOT_REPORTING);
      const radios = [...host.querySelectorAll("[data-onboarding-report-chat]")];
      expect(radios.map((node) => node.getAttribute("data-onboarding-report-chat"))).toEqual([...chats.map((chat) => chat.alias), "log-only"]);
      expect(radios.map((node) => node.getAttribute("aria-checked"))).toEqual(radios.map(() => "false"));
      expect(host.querySelector("[data-onboarding-report-in-use]")).toBeNull();
      /* Picking the chat is what marks it. */
      flushSync(() => (host.querySelector("[data-onboarding-report-chat=team-reports]") as HTMLElement).click());
      expect(host.querySelector("[data-onboarding-report-chat=team-reports]")!.getAttribute("aria-checked")).toBe("true");
      done();
    } finally {
      reportSettings = { reportTelegram: null, reportDestination: null, postableChats: 0 };
    }
  });
}

/* Allowing the bot's only chat inside the step offers it; it does not make it
   the destination. */
test("allowing the only chat in the step offers it without choosing it", async () => {
  botStatus = connectedBot([chatView({ alias: null, postAllowed: false, postable: false })]);
  reportSettings = { reportTelegram: null, reportDestination: null, postableChats: 0 };
  try {
    const { host, done } = renderTelegramStep();
    await until(() => Boolean(host.querySelector("[data-onboarding-report-not-reporting]")));
    expect(host.querySelector("[data-onboarding-report-chat=log-only]")!.getAttribute("aria-checked")).toBe("false");
    botStatus = connectedBot([chatView({})]);
    flushSync(() => (host.querySelector("[role=switch]") as HTMLElement).click());
    await until(() => Boolean(host.querySelector("[data-onboarding-report-chat=team-reports]")));
    expect(host.querySelector("[data-onboarding-report-chat=team-reports]")!.getAttribute("aria-checked")).toBe("false");
    expect(host.querySelector("[data-onboarding-report-in-use]")).toBeNull();
    expect(host.querySelector("[data-onboarding-report-not-reporting]")).not.toBeNull();
    done();
  } finally {
    reportSettings = { reportTelegram: null, reportDestination: null, postableChats: 0 };
  }
});

test("a private chat already open to agents is neither offered nor listed as a chat the bot may not post to", async () => {
  botStatus = connectedBot([chatView({}), chatView({ chatId: "700000303", title: "Person A", type: "private", alias: null }),
    chatView({ chatId: "-100303", title: "Quiet group", alias: null, postAllowed: false, postable: false })]);
  reportSettings = { reportTelegram: null, reportDestination: null, postableChats: 1 };
  try {
    const { host, done } = renderTelegramStep();
    await until(() => Boolean(host.querySelector("[data-onboarding-report-not-reporting]")));
    expect([...host.querySelectorAll("[role=switch]")].map((node) => node.getAttribute("aria-label"))).toEqual([expect.stringContaining("Quiet group")]);
    expect(host.textContent).not.toContain("Person A");
    done();
  } finally {
    reportSettings = { reportTelegram: null, reportDestination: null, postableChats: 0 };
  }
});

test("a stored Log only starts on Log only, in use, even with one allowed chat", async () => {
  botStatus = connectedBot([chatView({})]);
  reportSettings = { reportTelegram: { chat: null, changedAt: "2026-09-26T10:00:00.000Z", changedBy: "operator" }, reportDestination: null, postableChats: 1 };
  try {
    const { host, done } = renderTelegramStep();
    await until(() => host.querySelector("[data-onboarding-report-chat=log-only]")?.getAttribute("aria-checked") === "true");
    expect(host.querySelector("[data-onboarding-report-chat=team-reports]")!.getAttribute("aria-checked")).toBe("false");
    expect(host.querySelector("[data-onboarding-report-chat=log-only] [data-onboarding-report-in-use]")?.getAttribute("data-onboarding-report-in-use")).toBe("chosen");
    expect(host.querySelector("[data-onboarding-report-chat=team-reports] [data-onboarding-report-in-use]")).toBeNull();
    done();
  } finally {
    reportSettings = { reportTelegram: null, reportDestination: null, postableChats: 0 };
  }
});

/* The operator chose a chat, then switched posting off in the bot panel: the
   Viewer still addresses that chat, so the step shows it chosen and in use,
   says posts are refused, and Save cannot write it again. */
test("a chosen chat that refuses posts stays chosen and in use, cannot be saved again, and a pick moves Save on", async () => {
  requests.length = 0;
  botStatus = connectedBot([chatView({}), chatView({ chatId: "-100202", title: "Design Lounge", alias: "design-lounge", postAllowed: false, postable: false })]);
  reportSettings = { reportTelegram: { chat: "design-lounge", name: "Atlas", changedAt: "2026-09-26T10:00:00.000Z", changedBy: "operator" }, reportDestination: { chat: "design-lounge", name: "Atlas", source: "chosen" }, postableChats: 1 };
  try {
    const { host, done } = renderTelegramStep();
    await until(() => host.querySelector("[data-onboarding-report-chat=design-lounge]")?.getAttribute("aria-checked") === "true");
    const lounge = host.querySelector("[data-onboarding-report-chat=design-lounge]") as HTMLButtonElement;
    expect(lounge.disabled).toBe(true);
    expect(lounge.textContent).toContain("Design Lounge");
    expect(lounge.querySelector("[data-onboarding-report-in-use]")?.getAttribute("data-onboarding-report-in-use")).toBe("chosen");
    expect(lounge.querySelector("[data-onboarding-report-refused]")?.textContent).toBe("Agents may not post in this chat now, so reports reach the log only. Allow it, or pick another chat.");
    expect(host.querySelector("[data-onboarding-report-chat=team-reports]")!.getAttribute("aria-checked")).toBe("false");
    expect(host.querySelector("[data-onboarding-report-chat=team-reports] [data-onboarding-report-in-use]")).toBeNull();
    expect(host.querySelector<HTMLInputElement>("[data-onboarding-report-name]")!.value).toBe("Atlas");
    /* Nothing new is chosen, so Continue has nothing to write. */
    /* The switch to allow it again is right there. */
    expect((host.querySelector("[role=switch]") as HTMLElement).getAttribute("aria-label")).toContain("Design Lounge");
    flushSync(() => (host.querySelector("[data-onboarding-report-chat=team-reports]") as HTMLElement).click());
    expect(host.querySelector("[data-onboarding-report-chat=team-reports]")!.getAttribute("aria-checked")).toBe("true");
    expect(lounge.getAttribute("aria-checked")).toBe("false");
    expect(lounge.querySelector("[data-onboarding-report-in-use]")).not.toBeNull();
    flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
    await until(() => requests.some((request) => request.url.includes("/api/projects/settings") && request.method === "PUT"));
    expect(requests.find((request) => request.url.includes("/api/projects/settings") && request.method === "PUT")!.body).toMatchObject({ reportTelegram: { chat: "team-reports" } });
    done();
  } finally {
    reportSettings = { reportTelegram: null, reportDestination: null, postableChats: 0 };
  }
});

test("with no GitHub name to suggest, a chosen chat needs a name before it can be used", async () => {
  nameSuggestion = null;
  botStatus = connectedBot([chatView({}), chatView({ chatId: "-100202", title: "Lounge", alias: "lounge" })]);
  try {
    const { host, done } = renderTelegramStep();
    await until(() => Boolean(host.querySelector("[data-onboarding-report-chat=team-reports]")));
    flushSync(() => (host.querySelector("[data-onboarding-report-chat=team-reports]") as HTMLElement).click());
    expect(host.querySelector<HTMLInputElement>("[data-onboarding-report-name]")!.value).toBe("");
    expect(host.querySelector("[data-onboarding-report-name]")!.getAttribute("aria-invalid")).toBe("true");
    expect(host.textContent).toContain("Required with a chat: a folder name stays on this computer.");
    /* Continue holds on the step and writes nothing until the name is there. */
    requests.length = 0;
    flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
    expect(host.querySelector("[data-onboarding-step=telegram]")?.getAttribute("aria-current")).toBe("step");
    expect(requests.some((request) => request.method === "PUT")).toBe(false);
    /* Log only needs no name. */
    flushSync(() => (host.querySelector("[data-onboarding-report-chat=log-only]") as HTMLElement).click());
    flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
    await until(() => requests.some((request) => request.url.includes("/api/projects/settings") && request.method === "PUT"));
    done();
  } finally {
    nameSuggestion = "Widgets";
  }
});

test("a skipped Telegram step is settled: the guide never reopens on it", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const marker = { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, lastHealth: null, walk: null, steps: { engines: "done", project: "done", telegram: "skipped", orchestrator: null, agents: "done", memory: null, phone: null, voice: null, check: null, relay: null } } as const;
  flushSync(() => root.render(<OnboardingDialog mode="guide" marker={marker} onClose={() => {}} />));
  expect(host.querySelector("[data-onboarding-step=orchestrator]")?.getAttribute("aria-current")).toBe("step");
  flushSync(() => root.unmount());
  host.remove();
});

test("Continue on the Telegram step without choosing anything is a skip, and writes no destination", async () => {
  requests.length = 0;
  botStatus = connectedBot([chatView({})]);
  const { host, done } = renderTelegramStep();
  await until(() => Boolean(host.querySelector("[data-onboarding-report-chat=team-reports]")));
  flushSync(() => (host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
  expect(host.querySelector("[data-onboarding-step=orchestrator]")?.getAttribute("aria-current")).toBe("step");
  expect(requests.filter((request) => request.url.includes("/api/projects/settings") && request.method === "PUT")).toEqual([]);
  expect(requests.some((request) => request.url.includes("/api/onboarding") && JSON.stringify(request.body) === JSON.stringify({ steps: { telegram: "skipped" } }))).toBe(true);
  done();
});

test("the Telegram step reads in Ukrainian", async () => {
  const { setLocale } = await import("@/lib/i18n");
  setLocale("uk");
  try {
    botStatus = connectedBot([chatView({})]);
    const { host, done } = renderTelegramStep();
    await until(() => Boolean(host.querySelector("[data-onboarding-report-chat=log-only]")));
    expect(host.textContent).toContain("Надсилати звіти ще й у Telegram");
    expect(host.textContent).toContain("Лише журнал, без Telegram");
    expect(host.textContent).toContain("Назва у звітах");
    done();
  } finally {
    setLocale("en");
  }
});

/* docs/design/model-sizing-tiers.md §5 and §6: the mapping lists the
   small-change and docs rows, says which row an update reset and restores it
   in one click, and offers no Sonnet or Haiku where the server refuses them. */
test("the mapping shows the small-change and docs rows, a reset row with Restore, and no Sonnet on a denied row", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const { ROLE_VARIANT_DEFAULTS } = await import("@/lib/roles/paramConfig");
  const from = { engine: "claude", model: "opus", effort: "xhigh" };
  const roles = mergeRoleDefinitions({}).map((role) => ({
    ...role,
    promptPreview: role.promptScaffold,
    shipped: { config: role.config, ...(role.id in ROLE_VARIANT_DEFAULTS ? { variants: ROLE_VARIANT_DEFAULTS[role.id as keyof typeof ROLE_VARIANT_DEFAULTS] } : {}) },
  }));
  rolesBody = { schemaVersion: 3, roles, resets: [{ id: "2026-09-builder-frontend-opus-xhigh", row: "builder:frontend", from, at: "2026-09-27T08:00:00.000Z" }] };
  requests.length = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row]")));
    const rows = [...host.querySelectorAll("[data-mapping-row]")].map((row) => row.getAttribute("data-mapping-row"));
    expect(rows.slice(0, 10)).toEqual(["builder", "builder:trivial", "builder:frontend", "builder:docs", "builder:apply-fixes", "builder:frontend-fixes", "builder:docs-fixes", "reviewer", "reviewer:trivial", "verifier"]);
    /* docs/design/agent-prompt-contract.md §3 (a): the fix rows sit together. */
    expect(host.querySelector("[data-mapping-row='builder:frontend-fixes']")?.textContent).toContain("Builder, frontend fix rounds");
    expect(host.querySelector("[data-mapping-row='builder:docs-fixes']")?.textContent).toContain("Builder, docs fix rounds");
    expect(host.querySelector("[data-mapping-row='builder:trivial']")?.textContent).toContain("Builder, small changes");
    expect(host.querySelector("[data-mapping-row='builder:docs']")?.textContent).toContain("Builder, docs and text");
    expect(host.querySelector("[data-mapping-row='reviewer:trivial']")?.textContent).toContain("Reviewer, small changes");

    const retired = host.querySelector("[data-mapping-retired='builder:frontend']");
    expect(retired?.textContent).toContain("Set to the default when Delegatus updated (was Opus 5.5 · xhigh).");
    expect(host.querySelectorAll("[data-mapping-retired]")).toHaveLength(1);

    const modelsOf = (row: string) => [...host.querySelectorAll(`[data-mapping-row='${row}'] select`)][0]!.querySelectorAll("option");
    const ids = (row: string) => [...modelsOf(row)].map((option) => option.getAttribute("value"));
    expect(ids("architect")).not.toContain("sonnet");
    expect(ids("architect")).not.toContain("haiku");
    expect(ids("architect")).toContain("opus");
    expect(ids("builder:trivial")).toContain("sonnet");

    flushSync(() => (host.querySelector("[data-mapping-restore='builder:frontend']") as HTMLElement).click());
    await until(() => requests.some((request) => request.method === "PUT" && request.url.includes("/api/roles")));
    expect(requests.find((request) => request.method === "PUT")?.body).toEqual({ overrides: { builder: { variants: { frontend: from } } } });
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesBody = { schemaVersion: 2, roles: [] };
  }
});

test("the mapping keeps a role saved on a retired model, under its label, beside only the current choices", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const { listedModels } = await import("@/lib/agent/models");
  const saved = { engine: "codex" as const, model: "gpt-5.6-terra", effort: "ultra" };
  const current = { engine: "codex" as const, model: "gpt-6.1-sol", effort: "high" };
  const roles = mergeRoleDefinitions({ reviewer: { config: saved }, architect: { config: current } }).map((role) => ({ ...role, promptPreview: role.promptScaffold }));
  rolesBody = { schemaVersion: 5, roles };
  requests.length = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row]")));
    const selects = (row: string) => [...host.querySelectorAll<HTMLSelectElement>(`[data-mapping-row='${row}'] select`)];
    const [model, effort] = selects("reviewer");
    expect(model!.value).toBe("gpt-5.6-terra");
    expect(model!.selectedOptions[0]?.textContent).toBe("GPT-5.6-Terra");
    expect([...model!.options].map((option) => option.value)).toEqual(listedModels("codex", "gpt-5.6-terra").map((option) => option.id));
    expect(effort!.value).toBe("ultra");
    // A row on a current model offers the fresh choices alone.
    expect([...selects("architect")[0]!.options].map((option) => option.value)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"]);
    expect(requests.filter((request) => request.method === "PUT")).toEqual([]);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesBody = { schemaVersion: 2, roles: [] };
  }
});

test("the mapping effort edit carries a stored Codex tier for role and variant rows", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const config = { engine: "codex" as const, model: "gpt-6-astra", effort: "high", serviceTier: "ultrafast" };
  const roles = mergeRoleDefinitions({ reviewer: { config, variants: { trivial: config } } }).map((role) => ({ ...role, promptPreview: role.promptScaffold }));
  rolesBody = { schemaVersion: 5, roles };
  requests.length = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row]")));
    for (const row of ["reviewer", "reviewer:trivial"]) {
      requests.length = 0;
      const effort = host.querySelectorAll(`[data-mapping-row='${row}'] select`)[1] as HTMLSelectElement;
      flushSync(() => {
        effort.value = "xhigh";
        effort.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await until(() => requests.some((request) => request.method === "PUT"));
      const edited = { ...config, effort: "xhigh" };
      expect(requests.find((request) => request.method === "PUT")?.body).toEqual({
        overrides: { reviewer: row === "reviewer" ? { config: edited } : { variants: { trivial: edited } } },
      });
      await until(() => !host.querySelector("[aria-busy='true']"));
    }
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesBody = { schemaVersion: 2, roles: [] };
  }
});

/* docs/design/agent-prompt-contract.md §2.10 I: a role whose prompt text this
   install replaced says so, and one action puts the shipped text back. */
test("the mapping marks a replaced prompt and restores the shipped one", async () => {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const { ROLE_DEFAULTS } = await import("@/lib/roles/defaults");
  const roles = mergeRoleDefinitions({ architect: { promptScaffold: "An install's own architect text." } }).map((role) => ({
    ...role,
    promptPreview: role.promptScaffold,
    shipped: { config: role.config, promptScaffold: ROLE_DEFAULTS.find((shipped) => shipped.id === role.id)!.promptScaffold },
  }));
  rolesBody = { schemaVersion: 4, roles, resets: [] };
  requests.length = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
    await until(() => Boolean(host.querySelector("[data-mapping-row]")));
    expect(host.querySelectorAll("[data-mapping-custom-prompt]")).toHaveLength(1);
    expect(host.querySelector("[data-mapping-custom-prompt='architect']")?.textContent).toContain("Custom prompt text");
    flushSync(() => (host.querySelector("[data-mapping-prompt-reset='architect']") as HTMLElement).click());
    await until(() => requests.some((request) => request.method === "PUT" && request.url.includes("/api/roles")));
    expect(requests.find((request) => request.method === "PUT")?.body).toEqual({ overrides: { architect: { promptScaffold: null } } });
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesBody = { schemaVersion: 2, roles: [] };
  }
});

function chooseProject(host: HTMLElement, target: "telegram" | "orchestrator"): void {
  flushSync(() => (host.querySelector("[data-onboarding-step=project]") as HTMLElement).click());
  flushSync(() => (host.querySelector("[data-onboarding-project]") as HTMLElement).click());
  flushSync(() => (host.querySelector(`[data-onboarding-step=${target}]`) as HTMLElement).click());
}

test("linked earlier state is disclosed and clean start instructions preserve it", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="guide" marker={null} legacyState onClose={() => {}} />));
  const notice = host.querySelector("[data-onboarding-legacy-state]")!;
  expect(notice.textContent).toContain("existing state");
  const action = notice.querySelector("button")!;
  expect(action.getAttribute("aria-expanded")).toBe("false");
  const before = requests.length;
  flushSync(() => action.click());
  expect(action.getAttribute("aria-expanded")).toBe("true");
  expect(action.textContent).toBe("Hide these steps");
  expect(notice.textContent).toContain("Stop Delegatus and its runtime service.");
  expect(notice.textContent).toContain("Back up");
  for (const source of ["agent-log-viewer", "~/.claude/viewer-state", "~/.claude/viewer-inbox", "live-log-viewer"]) expect(notice.textContent).toContain(source);
  expect(requests.length).toBe(before);
  /* A later step opens on its own heading: no notice and no opened steps. */
  flushSync(() => host.querySelector<HTMLButtonElement>("[data-onboarding-primary]")!.click());
  expect(host.querySelector("[data-onboarding-legacy-state]")).toBeNull();
  expect(host.textContent).not.toContain("Stop Delegatus and its runtime service.");
  flushSync(() => root.render(<OnboardingDialog mode="guide" marker={null} legacyState={false} onClose={() => {}} />));
  expect(host.querySelector("[data-onboarding-legacy-state]")).toBeNull();
  flushSync(() => root.unmount());
  host.remove();
});

test("project search filters names and folders, excludes non-git and temporary entries, and keeps an explicit selection", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const projects = [
    { project: "repo-alpha", name: "Alpha", cwd: "projects/alpha", conversations: 1 },
    { project: "repo-beta", name: "Beta", cwd: "projects/backend", conversations: 2 },
    { project: "dir-notes", name: "Notes", cwd: "projects/notes", conversations: 1 },
    { project: "repo-temp", name: "Scratch", cwd: "tmp/scratch", conversations: 1 },
    { project: "repo-temp-nested", name: "Nested", cwd: "projects/temp/nested", conversations: 1 },
    { project: "repo-missing", name: "Missing", cwd: null, conversations: 1 },
  ];
  const render = (entries = projects) => flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="project" marker={null} projects={entries} currentProject="repo-alpha" onClose={() => {}} />));
  render([]);
  render(); // A late catalog must not select anything either.
  const ids = () => Array.from(host.querySelectorAll("[data-onboarding-project]")).map((row) => row.getAttribute("data-onboarding-project"));
  expect(ids()).toEqual(["repo-alpha", "repo-beta"]);
  expect(host.querySelector('[role=radio][aria-checked=true]')).toBeNull();
  const search = host.querySelector<HTMLInputElement>("input[type=search]")!;
  const type = (value: string) => flushSync(() => {
    search.value = value;
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  type("  ALPHA  ");
  expect(ids()).toEqual(["repo-alpha"]);
  type("backend");
  expect(ids()).toEqual(["repo-beta"]);
  flushSync(() => (host.querySelector("[data-onboarding-project=repo-beta]") as HTMLElement).click());
  type("nothing matches");
  expect(ids()).toEqual([]);
  expect(host.textContent).toContain("No matching projects.");
  type("");
  expect(ids()).toEqual(["repo-alpha", "repo-beta"]);
  expect(host.querySelector("[data-onboarding-project=repo-beta]")?.getAttribute("aria-checked")).toBe("true");
  flushSync(() => root.unmount());
  host.remove();
});

test("a new install can choose the cheaper orchestrator without changing saved roles", async () => {
  rolesBody = { roles: [] };
  answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, copilot: { active: "", accounts: [] } });
  const { onOrchestratorDraftRequest, takePendingSeatConfirm } = await import("@/components/orchestrator/draftPrefill");
  const launches: unknown[] = [];
  const off = onOrchestratorDraftRequest((request) => launches.push(request));
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const closes: unknown[] = [];
  const projects = [{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }];
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={null} markerStatus="read" projects={projects} onClose={(outcome, steps) => closes.push({ outcome, steps })} />));
  chooseProject(host, "orchestrator");
  expect(host.textContent).toContain("Create its orchestrator");
  expect(host.textContent).toContain("The orchestrator takes your requests");
  expect(host.querySelector("[data-onboarding-primary]")?.textContent).toBe("Finish without it");
  await until(() => Boolean(host.querySelector<HTMLButtonElement>("[data-onboarding-orchestrator-create]:not([disabled])")) && (host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent ?? "").includes("account Main"));
  expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent).toContain("Claude · Opus");
  expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent).toContain("high effort");
  expect(host.querySelector("[data-onboarding-cost]")?.textContent).toContain("$0.60 for 100k uncached input + 10k output tokens");
  expect(host.querySelector("[data-onboarding-permissions]")?.textContent).toContain("without per-action confirmations by default");

  expect(host.querySelector("[data-onboarding-cheaper]")?.textContent).toBe("Use cheaper Codex · GPT-6.1-Sol");
  const writesBefore = requests.filter((request) => request.method === "PUT" && request.url.includes("/api/roles")).length;
  flushSync(() => (host.querySelector("[data-onboarding-cheaper]") as HTMLElement).click());
  expect(host.querySelector("[data-onboarding-cost]")?.textContent).toContain("$0.30");
  expect(host.querySelector("[data-onboarding-cheaper]")).toBeNull();
  expect(requests.filter((request) => request.method === "PUT" && request.url.includes("/api/roles"))).toHaveLength(writesBefore);
  flushSync(() => (host.querySelector("[data-onboarding-orchestrator-create]") as HTMLElement).click());
  off();
  expect(launches).toEqual([{ project: "repo-todo", launch: { engine: "codex", model: "gpt-6.1-sol", effort: "high", account: "default" }, confirm: true }]);
  expect(closes).toEqual([{ outcome: "completed", steps: { project: "done", orchestrator: "done" } }]);
  expect(takePendingSeatConfirm("repo-todo")).toMatchObject({ project: "repo-todo", launch: { account: "default" } });
  flushSync(() => root.unmount());
  host.remove();
});

const noSteps = { engines: null, project: null, telegram: null, orchestrator: null, agents: null, memory: null, phone: null, voice: null, check: null, relay: null } as const;
const finishedMarkers = [
  ["an existing installation", { schemaVersion: 1, completedAt: null, dismissedAt: "2026-10-01T00:00:00.000Z", reason: "existing-install", lastHealth: null, walk: null, steps: noSteps }],
  ["a new install that completed the guide", { schemaVersion: 1, completedAt: "2026-10-01T00:00:00.000Z", dismissedAt: null, reason: null, lastHealth: null, walk: null, steps: { ...noSteps, engines: "done", project: "done", orchestrator: "done" } }],
  ["a new install that left the guide", { schemaVersion: 1, completedAt: null, dismissedAt: "2026-10-01T00:00:00.000Z", reason: null, lastHealth: null, walk: null, steps: { ...noSteps, engines: "done" } }],
] as const;

for (const [label, marker] of finishedMarkers) {
  test(`${label}: the reopened guide shows no cost estimate or cheaper choice`, async () => {
    rolesBody = { roles: [] };
    answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, copilot: { active: "", accounts: [] } });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const projects = [{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }];
    flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={marker} markerStatus="read" projects={projects} onClose={() => {}} />));
    chooseProject(host, "orchestrator");
    await until(() => Boolean(host.querySelector<HTMLButtonElement>("[data-onboarding-orchestrator-create]:not([disabled])")) && (host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent ?? "").includes("account Main"));
    expect(host.querySelector("[data-onboarding-orchestrator-create]:not([disabled])")).not.toBeNull();
    /* The saved launch configuration is what it offers. */
    expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent).toContain("Claude · Opus");
    expect(host.querySelector("[data-onboarding-permissions]")?.textContent).toContain("without per-action confirmations by default");
    expect({ cost: Boolean(host.querySelector("[data-onboarding-cost]")), cheaper: Boolean(host.querySelector("[data-onboarding-cheaper]")) }).toEqual({ cost: false, cheaper: false });
    flushSync(() => root.unmount());
    host.remove();
  });
}

test("a first run still in progress keeps the cost estimate and the cheaper choice", async () => {
  rolesBody = { roles: [] };
  answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, copilot: { active: "", accounts: [] } });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const marker = { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, lastHealth: null, walk: null, steps: { ...noSteps, engines: "done", project: "done" } } as const;
  const projects = [{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }];
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="orchestrator" marker={marker} markerStatus="read" projects={projects} onClose={() => {}} />));
  chooseProject(host, "orchestrator");
  await until(() => Boolean(host.querySelector<HTMLButtonElement>("[data-onboarding-orchestrator-create]:not([disabled])")) && (host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent ?? "").includes("account Main"));
  expect(host.querySelector("[data-onboarding-cost]")?.textContent).toContain("$0.60 for 100k uncached input + 10k output tokens");
  expect(host.querySelector("[data-onboarding-cheaper]")?.textContent).toBe("Use cheaper Codex · GPT-6.1-Sol");
  flushSync(() => root.unmount());
  host.remove();
});

/* The host reads the marker itself: only a successful read can make the guide
   a first run, so a read still pending or one that failed offers neither the
   cost estimate nor the cheaper choice, and Create keeps the saved launch. */
const onboardingGets = () => requests.filter((request) => request.method === "GET" && request.url.includes("/api/onboarding")).length;
const savedLaunch = { engine: "claude", model: "opus", effort: "high", account: "default" };
const helpShown = (host: HTMLElement) => ({ cost: Boolean(host.querySelector("[data-onboarding-cost]")), cheaper: Boolean(host.querySelector("[data-onboarding-cheaper]")) });

async function openHostOnOrchestrator(read: () => Promise<Response>, status: "pending" | "failed" | "read") {
  rolesBody = { roles: [] };
  answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, copilot: { active: "", accounts: [] } });
  onboardingRead = read;
  const { OnboardingHost } = await import("./OnboardingHost");
  const { openOnboarding } = await import("./useOnboarding");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const before = onboardingGets();
  flushSync(() => root.render(<OnboardingHost projects={[{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }]} />));
  await until(() => onboardingGets() > before);
  expect(onboardingGets()).toBe(before + 1);
  flushSync(() => openOnboarding("guide", "orchestrator"));
  await until(() => Boolean(host.querySelector(`[data-onboarding-marker=${status}]`)));
  expect(host.querySelector("[data-onboarding-dialog]")?.getAttribute("data-onboarding-marker")).toBe(status);
  chooseProject(host, "orchestrator");
  await until(() => Boolean(host.querySelector<HTMLButtonElement>("[data-onboarding-orchestrator-create]:not([disabled])")) && (host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent ?? "").includes("account Main"));
  expect(host.querySelector("[data-onboarding-orchestrator-create]:not([disabled])")).not.toBeNull();
  expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent).toContain("Claude · Opus");
  const done = () => {
    flushSync(() => root.unmount());
    host.remove();
    onboardingRead = () => json({ marker: null });
  };
  return { host, done };
}

async function createLaunches(host: HTMLElement): Promise<unknown[]> {
  const { onOrchestratorDraftRequest, takePendingSeatConfirm } = await import("@/components/orchestrator/draftPrefill");
  const launches: unknown[] = [];
  const off = onOrchestratorDraftRequest((request) => launches.push(request));
  flushSync(() => (host.querySelector("[data-onboarding-orchestrator-create]") as HTMLElement).click());
  off();
  takePendingSeatConfirm("repo-todo");
  return launches;
}

const unreadMarkers = [
  ["a refused marker read", () => json({ error: "marker unreadable" }, 500)],
  ["an unreachable marker read", () => Promise.reject(new TypeError("fetch failed"))],
  ["a marker read answered without a marker", () => json({ legacyState: false })],
] as const;

for (const [label, read] of unreadMarkers) {
  test(`host: ${label} offers no newcomer help and keeps the saved launch`, async () => {
    const { host, done } = await openHostOnOrchestrator(read, "failed");
    expect(helpShown(host)).toEqual({ cost: false, cheaper: false });
    expect(await createLaunches(host)).toEqual([{ project: "repo-todo", launch: savedLaunch, confirm: true }]);
    done();
  });
}

test("host: a marker read still pending offers no newcomer help until it answers a first run", async () => {
  let answer: (response: Response) => void = () => {};
  const held = new Promise<Response>((resolve) => { answer = resolve; });
  const { host, done } = await openHostOnOrchestrator(() => held, "pending");
  expect(helpShown(host)).toEqual({ cost: false, cheaper: false });
  answer(new Response(JSON.stringify({ marker: null }), { status: 200, headers: { "content-type": "application/json" } }));
  await until(() => Boolean(host.querySelector("[data-onboarding-marker=read]")) && Boolean(host.querySelector("[data-onboarding-cheaper]")));
  expect(helpShown(host)).toEqual({ cost: true, cheaper: true });
  done();
});

test("host: a marker read still pending keeps the saved launch", async () => {
  const { host, done } = await openHostOnOrchestrator(() => new Promise<Response>(() => {}), "pending");
  expect(helpShown(host)).toEqual({ cost: false, cheaper: false });
  expect(await createLaunches(host)).toEqual([{ project: "repo-todo", launch: savedLaunch, confirm: true }]);
  done();
});

const readMarkers = [
  ["no marker yet", null, true],
  ["a first run in progress", { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, lastHealth: null, walk: null, steps: { ...noSteps, engines: "done" } }, true],
  ...finishedMarkers.map(([label, marker]) => [label, marker, false] as const),
] as const;

for (const [label, marker, newcomer] of readMarkers) {
  test(`host: a read marker, ${label}, ${newcomer ? "offers" : "offers no"} newcomer help`, async () => {
    const { host, done } = await openHostOnOrchestrator(() => json({ marker }), "read");
    expect(helpShown(host)).toEqual({ cost: newcomer, cheaper: newcomer });
    if (!newcomer) expect(await createLaunches(host)).toEqual([{ project: "repo-todo", launch: savedLaunch, confirm: true }]);
    done();
  });
}

test("temporary path segments are excluded across platforms without hiding repository names containing temp", async () => {
  const { isGuideRepository } = await import("./ProjectStep");
  const repository = { project: "repo-fixture", name: "Fixture", conversations: 0 };
  for (const cwd of ["tmp/repo", "projects/.tmp/repo", "projects/TEMP/repo", "projects\\Temp\\repo"]) {
    expect(isGuideRepository({ ...repository, cwd })).toBe(false);
  }
  expect(isGuideRepository({ ...repository, cwd: "projects/template" })).toBe(true);
  expect(isGuideRepository({ ...repository, project: "dir-fixture", cwd: "projects/plain" })).toBe(false);
});

test("the guide preserves an existing installation's orchestrator runtime", async () => {
  const { orchestratorRuntime } = await import("./OrchestratorStep");
  const config = { engine: "codex" as const, model: "gpt-6-astra", effort: "xhigh" };
  expect(orchestratorRuntime(config, { claude: true, codex: true })).toEqual(config);
  expect(config).toEqual({ engine: "codex", model: "gpt-6-astra", effort: "xhigh" });
});

/* "Later, any time" → Memory: the Settings row in the dialog. Before an orchestrator exists the switch is off with
   its reason and the step offers the way to the orchestrator step; once one exists the switch can be turned on. */
for (const [label, orchestrator] of [["without an orchestrator", false], ["with an orchestrator", true]] as const) {
  test(`the Memory step ${label}: the switch is ${orchestrator ? "available and no way to the orchestrator is offered" : "disabled with the reason and a way to the orchestrator step"}`, async () => {
    memorySourceBody = { choice: null, phase: null, orchestrator };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep="memory" marker={null} onClose={() => {}} />));
      await until(() => Boolean(host.querySelector("[data-memory-source-state]")) && host.querySelector("[data-memory-source-state]")!.getAttribute("data-memory-source-state") !== "loading");
      expect(host.querySelector("[data-onboarding-step=memory]")?.getAttribute("aria-current")).toBe("step");
      expect(host.textContent).toContain("Keep one memory in Delegatus");
      const toggle = host.querySelector("[data-memory-source-switch]") as HTMLButtonElement;
      const go = host.querySelector("[data-onboarding-memory-go=orchestrator]") as HTMLElement | null;
      /* Memory is the step under Later: its footer is the one way back, bordered. */
      expect(Array.from(host.querySelectorAll("footer button")).map((button) => button.textContent)).toEqual(["Back to setup"]);
      expect((host.querySelector("footer [data-onboarding-primary]") as HTMLElement).className).not.toContain("bg-brand");
      if (!orchestrator) {
        expect(host.querySelector("[data-memory-source-state]")!.getAttribute("data-memory-source-state")).toBe("needs-orchestrator");
        expect(toggle.disabled).toBe(true);
        expect(host.querySelector("[data-memory-source-line]")!.textContent).toBe("Needs an orchestrator first: create one in a project.");
        expect(go?.textContent).toBe("Go to Orchestrator");
        flushSync(() => go!.click());
        expect(host.querySelector("[data-onboarding-step=orchestrator]")?.getAttribute("aria-current")).toBe("step");
      } else {
        expect(toggle.disabled).toBe(false);
        expect(go).toBeNull();
      }
    } finally {
      flushSync(() => root.unmount());
      host.remove();
      memorySourceBody = { choice: null, phase: null, orchestrator: false };
    }
  });
}

/* Onboarding v2, slice 4 (docs/design/onboarding-v2.md §5, §12.5): the Roles step is numbered, fits the mapping to
   the signed-in accounts and writes it on Continue; the orchestrator step no longer moves a row. The factory catalog is
   what a fresh install reads, and `statefulRoles` answers a write the way the server does: the catalog with the
   written rows applied, under a new revision. */
async function factoryCatalog() {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const { ROLE_VARIANT_DEFAULTS } = await import("@/lib/roles/paramConfig");
  const roles = mergeRoleDefinitions({}).map((role) => ({
    ...role, promptPreview: role.promptScaffold,
    shipped: { config: role.config, variants: ROLE_VARIANT_DEFAULTS[role.id as keyof typeof ROLE_VARIANT_DEFAULTS] },
  }));
  return { schemaVersion: 2, revision: "rev-factory", roles };
}
type RolePatch = { expectedRevision?: string; overrides: Record<string, { config?: Record<string, unknown> | null; variants?: Record<string, Record<string, unknown> | null> }> };
async function statefulRoles() {
  const factory = await factoryCatalog();
  let writes = 0;
  rolesBody = factory;
  rolesPut = async (raw) => {
    const patch = raw as RolePatch;
    const held = rolesBody as typeof factory;
    writes += 1;
    rolesBody = {
      ...held,
      revision: `rev-${writes}`,
      roles: held.roles.map((role) => {
        const entry = patch.overrides[role.id];
        if (!entry) return role;
        const variants = { ...role.variants } as Record<string, unknown>;
        for (const [variant, config] of Object.entries(entry.variants ?? {})) variants[variant] = config ?? (role.shipped.variants as Record<string, unknown> | undefined)?.[variant];
        return { ...role, ...("config" in entry ? { config: entry.config ?? role.shipped.config } : {}), ...(role.variants ? { variants } : {}) } as typeof role;
      }),
    };
    return json(rolesBody);
  };
}
/** The rows a write names, as row ids. */
const writtenRows = (body: unknown) => Object.entries((body as RolePatch).overrides)
  .flatMap(([id, entry]) => [...("config" in entry ? [id] : []), ...Object.keys(entry.variants ?? {}).map((variant) => `${id}:${variant}`)]).sort();
/** The factory rows on `engine`, as row ids, counted from the catalogue. The curator and Legatus are roles the mapping does not list. */
async function factoryRowsOn(engine: "claude" | "codex"): Promise<string[]> {
  const { roles } = await factoryCatalog();
  return roles.flatMap((role) => [
    ...(role.config.engine === engine ? [role.id as string] : []),
    ...Object.entries(role.variants ?? {}).filter(([, config]) => config.engine === engine).map(([variant]) => `${role.id}:${variant}`),
  ]).filter((id) => id !== "curator" && id !== "legatus").sort();
}
const ONE_PROJECT = [{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }];
const claudeOnly = () => answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "", cli: "found", accounts: [] }, copilot: { active: "", accounts: [] } });
const codexOnly = () => answerAccounts({ claude: { active: "", cli: "found", accounts: [] }, codex: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, copilot: { active: "", accounts: [] } });
const rolesWrites = () => requests.filter((request) => request.method === "PUT" && request.url.includes("/api/roles"));
const primaryOf = (host: HTMLElement) => host.querySelector("[data-onboarding-primary]") as HTMLButtonElement;

function openOn(step: "engines" | "agents" | "orchestrator", props: Partial<Parameters<typeof OnboardingDialog>[0]> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  requests.length = 0;
  flushSync(() => root.render(<OnboardingDialog mode="guide" initialStep={step} marker={null} markerStatus="read" projects={ONE_PROJECT} onClose={() => {}} {...props} />));
  const done = () => { flushSync(() => root.unmount()); host.remove(); rolesBody = { roles: [] }; rolesPut = null; agyBody = null; answerAccounts({ claude: { active: "", accounts: [] }, codex: { active: "", accounts: [] } }); };
  return { host, root, done };
}

async function openOrchestrator() {
  const opened = openOn("orchestrator");
  chooseProject(opened.host, "orchestrator");
  await until(() => Boolean(opened.host.querySelector<HTMLButtonElement>("[data-onboarding-orchestrator-create]:not([disabled])")));
  return opened;
}

test("one engine: Continue on Roles writes the rows the accounts moved, once, against the revision it read, marks the step done and opens Project", async () => {
  await statefulRoles();
  claudeOnly();
  agyBody = AGY_MISSING;
  const moved = await factoryRowsOn("codex");
  const { host, done } = openOn("engines");
  try {
    /* Accounts → Roles by Continue: reading the step writes nothing. */
    await until(() => primaryOf(host).textContent === "Continue" && primaryOf(host).className.includes("bg-brand"));
    flushSync(() => primaryOf(host).click());
    expect(currentOf(host)).toBe("agents");
    await until(() => Boolean(host.querySelector("[data-onboarding-roles-lead]")));
    expect(host.querySelector("[data-onboarding-roles-lead]")!.textContent).toBe(`Only Claude is signed in. ${moved.length} roles that would run on another engine start on Claude.`);
    /* One row per role, the rest under More. */
    expect([...host.querySelectorAll("[data-roles-row]")].map((row) => row.getAttribute("data-roles-row"))).toEqual(["builder", "reviewer", "verifier", "architect", "visual-critic", "orchestrator"]);
    expect(host.querySelector("[data-roles-more-toggle]")?.getAttribute("aria-expanded")).toBe("false");
    expect(host.textContent).toMatch(/Step 2 of \d/);
    expect(filledIn(host)).toEqual(["Continue"]);
    expect(rolesWrites()).toEqual([]);

    /* Continue is held while the write is out, and the guide moves only once it is kept. */
    const kept = rolesPut!;
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    rolesPut = async (body) => { await held; return kept(body); };
    flushSync(() => primaryOf(host).click());
    await until(() => rolesWrites().length === 1 && primaryOf(host).disabled);
    expect(primaryOf(host).disabled).toBe(true);
    expect(currentOf(host)).toBe("agents");
    flushSync(() => primaryOf(host).click());
    expect(rolesWrites()).toHaveLength(1);
    const body = rolesWrites()[0]!.body as RolePatch;
    expect(body.expectedRevision).toBe("rev-factory");
    expect(writtenRows(body)).toEqual(moved);
    expect(stepWrites()).toEqual([{ engines: "done" }]);
    answer();
    await until(() => currentOf(host) === "project");
    expect(currentOf(host)).toBe("project");
    expect(stepWrites()).toEqual([{ engines: "done" }, { agents: "done" }]);
    expect(host.querySelector("[data-onboarding-step=agents] [data-step-mark]")?.getAttribute("data-step-mark")).toBe("done");

    /* Back to Roles: the rows are written, so nothing is left to write and a second Continue sends nothing. */
    flushSync(() => (host.querySelector("[data-onboarding-back]") as HTMLElement).click());
    expect(currentOf(host)).toBe("agents");
    await until(() => Boolean(host.querySelector("[data-onboarding-roles-lead]")) && !primaryOf(host).disabled);
    expect(host.querySelector("[data-onboarding-roles-note]")!.textContent).toBe("You can change the roles later: Settings\u00a0→ Roles and workers.");
    flushSync(() => primaryOf(host).click());
    await until(() => currentOf(host) === "project");
    expect(rolesWrites()).toHaveLength(1);
  } finally {
    done();
  }
});

test("Undo after the guide: the table opened from the menu shows the receipt for what Roles wrote and Undo resets every moved row", async () => {
  await statefulRoles();
  claudeOnly();
  agyBody = AGY_MISSING;
  const moved = await factoryRowsOn("codex");
  const guide = openOn("agents");
  try {
    await until(() => Boolean(guide.host.querySelector("[data-onboarding-roles-lead]")) && !primaryOf(guide.host).disabled);
    flushSync(() => primaryOf(guide.host).click());
    await until(() => currentOf(guide.host) === "project");
  } finally {
    const kept = { body: rolesBody, put: rolesPut };
    guide.done();
    rolesBody = kept.body;
    rolesPut = kept.put;
  }
  claudeOnly();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
  try {
    await until(() => Boolean(host.querySelector("[data-mapping-receipt]")));
    expect(host.querySelector("[data-mapping-receipt]")!.textContent).toContain(`Moved ${moved.length} roles to Claude.`);
    const before = rolesWrites().length;
    flushSync(() => (host.querySelector("[data-mapping-undo]") as HTMLElement).click());
    await until(() => rolesWrites().length === before + 1);
    const undo = rolesWrites().at(-1)!.body as RolePatch;
    expect(writtenRows(undo)).toEqual(moved);
    const configs = Object.values(undo.overrides).flatMap((entry) => [...("config" in entry ? [entry.config] : []), ...Object.values(entry.variants ?? {})]);
    expect(configs).toHaveLength(moved.length);
    expect(configs.every((config) => config === null)).toBe(true);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    rolesPut = null;
    rolesBody = { roles: [] };
    answerAccounts({ claude: { active: "", accounts: [] }, codex: { active: "", accounts: [] } });
  }
});

test("a refused write keeps the guide on Roles with the reason and marks nothing; the next press writes and moves on", async () => {
  await statefulRoles();
  claudeOnly();
  agyBody = AGY_MISSING;
  const { host, done } = openOn("agents");
  try {
    await until(() => Boolean(host.querySelector("[data-onboarding-roles-lead]")) && !primaryOf(host).disabled);
    const kept = rolesPut!;
    rolesPut = async () => json({ error: "the roles file is read-only" }, 500);
    flushSync(() => primaryOf(host).click());
    await until(() => Boolean(host.querySelector("[data-onboarding-roles-error]")));
    expect(host.querySelector("[role=alert]")!.textContent).toBe("Could not save the mapping: the roles file is read-only. Nothing changed.");
    expect(currentOf(host)).toBe("agents");
    expect(stepWrites()).toEqual([]);
    await until(() => !primaryOf(host).disabled);
    rolesPut = kept;
    flushSync(() => primaryOf(host).click());
    await until(() => currentOf(host) === "project");
    expect(rolesWrites()).toHaveLength(2);
    expect(stepWrites()).toEqual([{ agents: "done" }]);
  } finally {
    done();
  }
});

test("Continue on Roles is held until the mapping has been read, so a second quick press on Accounts cannot pass the step unwritten", async () => {
  await statefulRoles();
  claudeOnly();
  agyBody = AGY_MISSING;
  /* The mapping's read is held: the step shows its place and the footer's button takes no press. */
  const catalog = rolesBody;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  rolesBody = held.then(() => catalog);
  const { host, done } = openOn("engines");
  try {
    await until(() => primaryOf(host).textContent === "Continue" && primaryOf(host).className.includes("bg-brand"));
    flushSync(() => primaryOf(host).click());
    expect(currentOf(host)).toBe("agents");
    expect(primaryOf(host).disabled).toBe(true);
    flushSync(() => primaryOf(host).click());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(currentOf(host)).toBe("agents");
    expect(host.querySelector("[data-onboarding-roles]")?.getAttribute("data-onboarding-roles")).toBe("loading");
    expect(stepWrites()).toEqual([{ engines: "done" }]);
    rolesBody = catalog;
    release();
    await until(() => !primaryOf(host).disabled);
    expect(host.querySelectorAll("[data-roles-row]")).toHaveLength(6);
    flushSync(() => primaryOf(host).click());
    await until(() => currentOf(host) === "project");
    expect(rolesWrites()).toHaveLength(1);
  } finally {
    done();
  }
});

test("a person who leaves Roles while its write is out is not pulled to Project when it answers", async () => {
  await statefulRoles();
  claudeOnly();
  agyBody = AGY_MISSING;
  const { host, done } = openOn("agents");
  try {
    await until(() => Boolean(host.querySelector("[data-onboarding-roles-lead]")) && !primaryOf(host).disabled);
    const kept = rolesPut!;
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    rolesPut = async (body) => { await held; return kept(body); };
    flushSync(() => primaryOf(host).click());
    await until(() => rolesWrites().length === 1);
    flushSync(() => (host.querySelector("[data-onboarding-step=voice]") as HTMLElement).click());
    expect(currentOf(host)).toBe("voice");
    answer();
    await until(() => stepWrites().some((steps) => (steps as Record<string, unknown>).agents === "done"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(currentOf(host)).toBe("voice");
    expect(host.querySelector("[data-onboarding-step=agents] [data-step-mark]")?.getAttribute("data-step-mark")).toBe("done");
  } finally {
    done();
  }
});

test("only Codex: Roles moves every Claude row but the visual critic, the orchestrator's own among them, and the orchestrator step then starts on that row", async () => {
  await statefulRoles();
  codexOnly();
  agyBody = AGY_MISSING;
  const moved = (await factoryRowsOn("claude")).filter((id) => id !== "visual-critic");
  expect(moved).toContain("orchestrator");
  const { host, done } = openOn("agents");
  try {
    await until(() => Boolean(host.querySelector("[data-onboarding-roles-lead]")) && !primaryOf(host).disabled);
    expect(host.querySelector("[data-onboarding-roles-lead]")!.textContent).toBe(`Only Codex is signed in. ${moved.length} roles that would run on another engine start on Codex. Still needs Claude: Visual critic.`);
    flushSync(() => primaryOf(host).click());
    await until(() => currentOf(host) === "project");
    expect(writtenRows(rolesWrites()[0]!.body)).toEqual(moved);
    chooseProject(host, "orchestrator");
    await until(() => Boolean(host.querySelector<HTMLButtonElement>("[data-onboarding-orchestrator-create]:not([disabled])")));
    expect(host.querySelector("[data-onboarding-orchestrator-runs-on]")!.textContent).toContain("Codex · GPT-6.1-Sol · medium effort");
    const advice = host.querySelector("[data-onboarding-orchestrator-advice]")!;
    expect(advice.textContent).toContain("Claude is recommended for the orchestrator.");
    expect(advice.querySelector("button")!.textContent).toBe("Connect Claude");
    /* The advice sits under "Runs on", inside its block. */
    expect(advice.previousElementSibling?.querySelector("[data-onboarding-orchestrator-runs-on]")).not.toBeNull();
    flushSync(() => (advice.querySelector("button") as HTMLElement).click());
    expect(host.querySelector("[data-onboarding-step=engines]")?.getAttribute("aria-current")).toBe("step");
  } finally {
    done();
  }
});

test("the orchestrator step moves no role: with one engine it names no roles, Create sends the draft at once and nothing is written to the mapping", async () => {
  rolesBody = await factoryCatalog();
  claudeOnly();
  const { onOrchestratorDraftRequest, takePendingSeatConfirm } = await import("@/components/orchestrator/draftPrefill");
  const drafts: unknown[] = [];
  const off = onOrchestratorDraftRequest((request) => drafts.push(request));
  const { host, done } = await openOrchestrator();
  try {
    /* Project and Runs on are the step's two facts; the Roles row and its Change are gone. */
    expect(Array.from(host.querySelectorAll("[data-onboarding-orchestrator-change]")).map((button) => button.getAttribute("data-onboarding-orchestrator-change"))).toEqual(["project", "runs-on"]);
    expect(host.querySelector("[data-onboarding-orchestrator]")!.textContent).not.toContain("will also run on");
    const create = host.querySelector("[data-onboarding-orchestrator-create]") as HTMLButtonElement;
    expect(create.closest("footer")).not.toBeNull();
    flushSync(() => create.click());
    expect(drafts).toEqual([{ project: "repo-todo", launch: { engine: "claude", model: "opus", effort: "high", account: "default" }, confirm: true }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rolesWrites()).toEqual([]);
    takePendingSeatConfirm("repo-todo");
  } finally {
    off();
    done();
  }
});

test("the orchestrator step carries exactly one filled button, Create in the footer, and none in the body", async () => {
  rolesBody = await factoryCatalog();
  claudeOnly();
  const { host, done } = await openOrchestrator();
  try {
    const filled = Array.from(host.querySelectorAll("button")).filter((button) => button.className.includes("bg-brand"));
    expect(filled.map((button) => button.textContent)).toEqual(["Create the orchestrator"]);
    expect(filled[0]!.closest("footer")).not.toBeNull();
    expect(host.querySelector("[data-onboarding-orchestrator]")!.querySelector("[data-onboarding-orchestrator-create]")).toBeNull();
    expect(Array.from(host.querySelectorAll("footer button")).map((button) => button.textContent)).toEqual(["Back", "Finish without it", "Create the orchestrator"]);
    /* A state with its own action in the body has no Create in the footer. */
  } finally {
    done();
  }
});

/* The mapping's engine choice reads Antigravity's recorded sign-in. An `/api/accounts`
   answer with no Antigravity section no longer reads as connected, every row on the
   engine offers Sign in, and that action lands on the engine's own card. */
async function openMappingOnAntigravity() {
  const { mergeRoleDefinitions } = await import("@/lib/roles/store");
  const { ENGINE_MODELS } = await import("@/lib/agent/models");
  const roles = mergeRoleDefinitions({}).map((role) => ({ ...role, promptPreview: role.promptScaffold, shipped: { config: role.config } }))
    .map((role) => role.id === "builder" ? { ...role, config: { engine: "antigravity" as const, model: ENGINE_MODELS.antigravity[0]!.id, effort: "high" } } : role);
  rolesBody = { roles };
  answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] } });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(<OnboardingDialog mode="mapping" marker={null} onClose={() => {}} />));
  await until(() => Boolean(host.querySelector("[data-mapping-row='builder']")));
  return { host, done: () => { flushSync(() => root.unmount()); host.remove(); agyBody = null; rolesBody = { roles: [] }; } };
}

test("Antigravity is not connected just because the accounts read has no section for it, and an answer that says nothing of it blames it for nothing", async () => {
  const { host, done } = await openMappingOnAntigravity();
  try {
    /* Neither read names `agy` or its sign-in: the engine is not known yet. It is not connected, and nothing claims it is not. */
    await until(() => host.querySelector("[data-mapping-accounts]")?.getAttribute("data-mapping-accounts") === "failed");
    const row = host.querySelector("[data-mapping-row='builder']")!;
    expect(row.getAttribute("data-mapping-blocked")).toBeNull();
    expect(row.querySelector("[data-mapping-connect]")).toBeNull();
    expect(row.querySelector("[data-engine-segment=antigravity] [data-engine-state-dot]")).toBeNull();
    expect(row.querySelector("[data-mapping-headroom]")).toBeNull();
    expect(host.querySelector("[data-mapping-banner]")).toBeNull();
    /* The same answer with its section: `agy` found and no sign-in recorded. No check has answered, and a launch counts
       that record as signed in, so nothing is confirmed absent: no row is blocked, no dot and no banner, after the
       mapping's one automatic check has also come back without an answer. */
    requests.length = 0;
    agyBody = { cli: "found", active: "default", accounts: [{ id: "default", label: "Default", kind: "legacy", auth: "unknown", plan: null, checkedAt: null, authPresent: false }] };
    flushSync(() => (host.querySelector("[data-mapping-accounts-retry]") as HTMLElement).click());
    await until(() => requests.some((request) => request.url.includes("/api/accounts/antigravity") && request.method === "POST") && !host.querySelector("[data-mapping-accounts]"));
    expect(row.getAttribute("data-mapping-blocked")).toBeNull();
    expect(row.querySelector("[data-mapping-connect]")).toBeNull();
    expect(row.querySelector("[data-engine-segment=antigravity] [data-engine-state-dot]")).toBeNull();
    expect(host.querySelector("[data-mapping-banner]")).toBeNull();
  } finally {
    done();
  }
});

test("an Antigravity recorded signed out is not connected, with its dot and Sign in", async () => {
  agyBody = { cli: "found", active: "default", accounts: [{ id: "default", label: "Default", kind: "legacy", auth: "signed_out", plan: null, checkedAt: null, authPresent: false }] };
  const { host, done } = await openMappingOnAntigravity();
  try {
    await until(() => Boolean(host.querySelector("[data-mapping-row='builder'] [data-mapping-connect=antigravity]")));
    const row = host.querySelector("[data-mapping-row='builder']")!;
    expect(row.getAttribute("data-mapping-blocked")).toBe("");
    expect(row.querySelector("[data-mapping-connect=antigravity]")?.textContent).toBe("Sign in");
    expect(row.querySelector("[data-engine-segment=antigravity] [data-engine-state-dot]")).not.toBeNull();
  } finally {
    done();
  }
});

test("a signed-in Antigravity reads connected in the mapping, and a missing agy reads How to install", async () => {
  agyBody = { cli: "found", active: "default", accounts: [{ id: "default", label: "Default", kind: "legacy", auth: "signed_in", plan: "Google AI Pro", checkedAt: null, authPresent: true }] };
  const connected = await openMappingOnAntigravity();
  try {
    await until(() => connected.host.querySelector("[data-mapping-row='builder']")?.getAttribute("data-mapping-blocked") === null);
    expect(connected.host.querySelector("[data-mapping-connect]")).toBeNull();
  } finally {
    connected.done();
  }
  agyBody = { cli: "missing", active: "default", accounts: [{ id: "default", label: "Default", kind: "legacy", auth: "unknown", plan: null, checkedAt: null, authPresent: false }] };
  const missing = await openMappingOnAntigravity();
  try {
    await until(() => Boolean(missing.host.querySelector("[data-mapping-row='builder'] [data-mapping-connect=antigravity]")));
    expect(missing.host.querySelector("[data-mapping-row='builder'] [data-mapping-connect=antigravity]")?.textContent).toBe("How to install");
  } finally {
    missing.done();
  }
});

test("Sign in on an Antigravity row of the mapping opens the Accounts step on Antigravity's row with focus on its check", async () => {
  agyBody = { cli: "found", active: "default", accounts: [{ id: "default", label: "Default", kind: "legacy", auth: "signed_out", plan: null, checkedAt: null, authPresent: false }] };
  const { host, done } = await openMappingOnAntigravity();
  try {
    await until(() => Boolean(host.querySelector("[data-mapping-connect=antigravity]")));
    flushSync(() => (host.querySelector("[data-mapping-row='builder'] [data-mapping-connect=antigravity]") as HTMLElement).click());
    await until(() => host.querySelector("[data-onboarding-engine=antigravity] [data-antigravity-check]") === document.activeElement && document.activeElement !== null);
    expect(host.querySelector("[data-onboarding-dialog]")?.getAttribute("data-onboarding-current")).toBe("engines");
    const card = host.querySelector("[data-onboarding-engine=antigravity]")!;
    expect(card.getAttribute("data-engine-state")).toBe("signed-out");
    expect(card.contains(document.activeElement)).toBe(true);
  } finally {
    done();
  }
});

/*
 * The welcome (docs/design/onboarding-v2.md §3.1): the cover of a guide that
 * opened by itself with no step settled. It is no step and stores nothing.
 */
const AGY_MISSING = { cli: "missing", active: "default", accounts: [{ id: "default", label: "Default", kind: "legacy", auth: "unknown", plan: null, checkedAt: null, authPresent: false }] };
const AGY_SIGNED_IN = { cli: "found", active: "default", accounts: [{ id: "default", label: "Default", kind: "legacy", auth: "signed_in", plan: "Google AI Pro", checkedAt: null, authPresent: true }] };
const claudeSignedIn = () => answerAccounts({ claude: { active: "default", cli: "found", accounts: [signedIn("default", "Main")] }, codex: { active: "", cli: "found", accounts: [] }, copilot: { active: "", accounts: [] } });
const nobodySignedIn = () => answerAccounts({ claude: { active: "", cli: "found", accounts: [] }, codex: { active: "", cli: "found", accounts: [] }, copilot: { active: "", accounts: [] } });
const nothingInstalled = () => answerAccounts({ claude: { active: "", cli: "missing", accounts: [] }, codex: { active: "", cli: "missing", accounts: [] }, copilot: { active: "", accounts: [] } });
const stepWrites = () => requests.filter((request) => request.method === "PUT" && request.url.includes("/api/onboarding") && request.body?.steps).map((request) => request.body!.steps);
const currentOf = (host: HTMLElement) => host.querySelector("[data-onboarding-dialog]")?.getAttribute("data-onboarding-current");
const welcomeOf = (host: HTMLElement) => host.querySelector("[data-onboarding-welcome]")?.getAttribute("data-onboarding-welcome") ?? null;
const filledIn = (host: HTMLElement) => Array.from(host.querySelectorAll("[data-onboarding-dialog] button")).filter((button) => button.className.split(/\s+/).includes("bg-brand")).map((button) => button.textContent);

function openGuide(props: Partial<Parameters<typeof OnboardingDialog>[0]> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  requests.length = 0;
  flushSync(() => root.render(<OnboardingDialog mode="guide" marker={null} markerStatus="read" onClose={() => {}} {...props} />));
  return { host, done: () => { flushSync(() => root.unmount()); host.remove(); agyBody = null; nobodySignedIn(); } };
}

test("a guide that opened by itself with nothing settled opens on its welcome: what was found, one question, and no step list or footer", async () => {
  claudeSignedIn();
  const { host, done } = openGuide({ selfOpened: true });
  try {
    /* Until every program has answered, the rows hold their place and no button is offered. */
    expect(welcomeOf(host)).toBe("loading");
    expect(host.querySelector("[data-onboarding-welcome] button")).toBeNull();
    await until(() => welcomeOf(host) === "found");
    expect(currentOf(host)).toBe("welcome");
    expect(host.querySelectorAll("[data-onboarding-step]")).toHaveLength(0);
    expect(host.querySelector("[data-onboarding-primary]")).toBeNull();
    expect(host.querySelector("footer")).toBeNull();
    expect(host.textContent).not.toContain("Step 1 of");
    expect(host.querySelector("h2")?.textContent).toBe("Welcome to Delegatus");
    expect(host.querySelector("[data-onboarding-welcome-programs]")?.textContent).toBe("Agent programs on this computer");
    const rows = Array.from(host.querySelectorAll("[data-onboarding-programs] > li"));
    expect(rows.map((row) => row.getAttribute("data-onboarding-engine"))).toEqual(["claude", "codex", "antigravity"]);
    expect(rows.map((row) => row.querySelector("[data-settings-row-label]")?.textContent)).toEqual(["Claude Code", "Codex", "Antigravity"]);
    expect(rows.map((row) => row.querySelector("[data-onboarding-engine-header]")?.textContent)).toEqual(["Connected", "Installed, signed out", "Could not check sign-in."]);
    for (const row of rows) expect(row.querySelectorAll("[data-settings-dot]")).toHaveLength(1);
    /* The cover starts nothing: its rows carry no action. */
    expect(rows.flatMap((row) => Array.from(row.querySelectorAll("button")).filter((button) => !button.hasAttribute("data-settings-dot")))).toHaveLength(0);
    expect(host.querySelector("[data-onboarding-welcome-question]")?.textContent).toBe("Want to add another account?");
    expect(host.querySelector("[data-onboarding-welcome-continue]")?.textContent).toBe("Continue with these");
    expect(host.querySelector("[data-onboarding-welcome-accounts]")?.textContent).toBe("Add an account");
    expect(filledIn(host)).toEqual(["Continue with these"]);
    /* Showing it stores nothing. */
    expect(stepWrites()).toEqual([]);
  } finally {
    done();
  }
});

test("Continue with these settles Accounts, opens Roles, and the welcome does not come back", async () => {
  claudeSignedIn();
  const { host, done } = openGuide({ selfOpened: true });
  try {
    await until(() => welcomeOf(host) === "found");
    flushSync(() => (host.querySelector("[data-onboarding-welcome-continue]") as HTMLElement).click());
    expect(welcomeOf(host)).toBeNull();
    expect(currentOf(host)).toBe("agents");
    expect(host.querySelector("[data-onboarding-step=agents]")?.getAttribute("aria-current")).toBe("step");
    expect(host.textContent).toMatch(/Step 2 of \d/);
    expect(stepWrites()).toEqual([{ engines: "done" }]);
    expect(host.querySelector("[data-onboarding-step=engines] [data-step-mark]")?.getAttribute("data-step-mark")).toBe("done");
    /* Back leads to the Accounts step itself. */
    flushSync(() => (Array.from(host.querySelectorAll("footer button")).find((button) => button.textContent === "Back") as HTMLElement).click());
    expect(currentOf(host)).toBe("engines");
    expect(welcomeOf(host)).toBeNull();
  } finally {
    done();
  }
});

test("the guide hands each program's version and path from the accounts read to its popover, and Check again replaces them", async () => {
  answerAccounts({
    claude: { active: "", cli: "found", accounts: [] }, codex: { active: "", cli: "found", accounts: [] }, copilot: { active: "", accounts: [] },
    cliInstalls: { claude: { path: "~/.local/bin/claude", version: "2.1.4" }, codex: { path: null, version: null } },
  });
  cliBody = { claude: "found", codex: "found", antigravity: "missing", cliInstalls: { claude: { path: "~/.local/bin/claude", version: "2.2.0" }, codex: { path: "~/.bun/bin/codex", version: "0.171.0" } } };
  const { host, done } = openGuide({ selfOpened: true });
  const popoverOf = (program: string) => {
    const dot = host.querySelector<HTMLElement>(`[data-onboarding-programs] > [data-onboarding-engine=${program}] [data-settings-dot]`)!;
    flushSync(() => dot.click());
    const text = document.querySelector("[data-settings-dot-popover]")?.textContent?.replaceAll("\u00a0", " ");
    flushSync(() => dot.click());
    return text;
  };
  try {
    await until(() => welcomeOf(host) === "signed-out");
    /* The cover's rows read the same install facts as the step's. */
    expect(popoverOf("claude")).toBe("Version 2.1.4 at ~/.local/bin/claude");
    /* A check that learned nothing of a program leaves its row the sentence it had. */
    expect(popoverOf("codex")).toBe("No account is signed in yet.");
    flushSync(() => (host.querySelector("[data-onboarding-welcome-accounts]") as HTMLElement).click());
    expect(currentOf(host)).toBe("engines");
    expect(popoverOf("claude")).toBe("Version 2.1.4 at ~/.local/bin/claude");
    /* Copilot's own read says it is not installed, which is what the step's Check again stands there for. */
    await until(() => host.querySelector("[data-onboarding-recheck]") !== null);
    flushSync(() => (host.querySelector("[data-onboarding-recheck]") as HTMLElement).click());
    await until(() => host.querySelector("[data-onboarding-programs] > [data-onboarding-engine=claude] [data-settings-dot]")?.getAttribute("aria-label")?.includes("2.2.0") === true);
    expect(popoverOf("claude")).toBe("Version 2.2.0 at ~/.local/bin/claude");
    expect(popoverOf("codex")).toBe("Version 0.171.0 at ~/.bun/bin/codex");
  } finally {
    cliBody = null;
    done();
  }
});

test("Add an account on the welcome opens the Accounts step and settles nothing", async () => {
  claudeSignedIn();
  const { host, done } = openGuide({ selfOpened: true });
  try {
    await until(() => welcomeOf(host) === "found");
    flushSync(() => (host.querySelector("[data-onboarding-welcome-accounts]") as HTMLElement).click());
    expect(welcomeOf(host)).toBeNull();
    expect(currentOf(host)).toBe("engines");
    expect(host.querySelector("[data-onboarding-step=engines]")?.getAttribute("aria-current")).toBe("step");
    expect(host.querySelector("h2")?.textContent).toBe("Your agent accounts");
    expect(stepWrites()).toEqual([]);
  } finally {
    done();
  }
});

test("with no agent program installed the welcome says so and its one button leads to Accounts", async () => {
  nothingInstalled();
  agyBody = AGY_MISSING;
  const { host, done } = openGuide({ selfOpened: true });
  try {
    await until(() => welcomeOf(host) === "nothing");
    expect(Array.from(host.querySelectorAll("[data-onboarding-programs] [data-onboarding-engine-header]")).map((line) => line.textContent)).toEqual(["Not installed", "Not installed", "Not installed"]);
    expect(host.querySelector("[data-onboarding-welcome-question]")?.textContent).toBe("No agent program is installed yet. The next step shows the command that installs each one.");
    expect(host.querySelector("[data-onboarding-welcome-continue]")).toBeNull();
    const buttons = Array.from(host.querySelectorAll("[data-onboarding-welcome] button")).filter((button) => !button.hasAttribute("data-settings-dot"));
    expect(buttons.map((button) => button.textContent)).toEqual(["Choose what to install"]);
    expect(filledIn(host)).toEqual(["Choose what to install"]);
    flushSync(() => (buttons[0] as HTMLElement).click());
    expect(currentOf(host)).toBe("engines");
    /* Each missing program shows its command there. */
    expect(Array.from(host.querySelectorAll("[data-onboarding-install]")).map((block) => block.getAttribute("data-onboarding-install"))).toEqual(["claude", "codex", "antigravity"]);
    expect(stepWrites()).toEqual([]);
  } finally {
    done();
  }
});

test("with programs installed and nobody signed in the welcome leads into the sign-in, and offers no Continue with these", async () => {
  nobodySignedIn();
  agyBody = { ...AGY_MISSING, cli: "found", accounts: [{ ...AGY_MISSING.accounts[0], auth: "signed_out" }] };
  const { host, done } = openGuide({ selfOpened: true });
  try {
    await until(() => welcomeOf(host) === "signed-out");
    expect(host.querySelector("[data-onboarding-welcome-question]")?.textContent).toBe("No agent account is signed in yet. The next step signs one in.");
    expect(host.querySelector("[data-onboarding-welcome-continue]")).toBeNull();
    expect(host.querySelector("[data-onboarding-welcome-accounts]")?.textContent).toBe("Sign in to an account");
    expect(filledIn(host)).toEqual(["Sign in to an account"]);
  } finally {
    done();
  }
});

test("the orchestrator starts on a compatible Codex account when the active login uses an API key", async () => {
  answerAccounts({ claude: { active: "", cli: "missing", accounts: [] }, codex: { active: "default", cli: "found", accounts: [
    { ...signedIn("default", "Main"), codexApiKey: true }, signedIn("second", "Second"),
  ] } });
  const projects = [{ project: "repo-todo", name: "todo-cli", cwd: "projects/todo-cli", conversations: 0 }];
  const { host, done } = openGuide({ initialStep: "orchestrator", projects });
  try {
    chooseProject(host, "orchestrator");
    const selected = () => host.querySelector("[data-onboarding-orchestrator-runs-on]")?.textContent;
    const create = () => host.querySelector<HTMLButtonElement>("[data-onboarding-orchestrator-create]");
    await until(() => Boolean(selected()?.includes("account Second")) && create()?.disabled === false);
    expect(selected()).toContain("account Second");
    expect(create()?.disabled).toBe(false);
  } finally { done(); }
});

test("an API-key login sends the newcomer to Codex sign-in even with a previous authenticated reading", async () => {
  answerAccounts({ claude: { active: "", cli: "missing", accounts: [] },
    codex: { active: "default", cli: "found", accounts: [{ ...signedIn("default", "Main"), codexApiKey: true }] } });
  agyBody = AGY_MISSING;
  const { host, done } = openGuide({ selfOpened: true });
  try {
    await until(() => welcomeOf(host) === "signed-out");
    expect(host.querySelector("[data-onboarding-welcome-continue]")).toBeNull();
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-onboarding-welcome-accounts]")!.click());
    const row = host.querySelector("[data-onboarding-engine=codex]")!;
    expect(row.textContent).toContain("ChatGPT subscription");
    expect(row.querySelector<HTMLButtonElement>("[data-onboarding-sign-in]")?.disabled).toBe(false);
    expect(host.querySelector("[data-onboarding-primary]")?.textContent).toBe("Continue without an agent");
  } finally { done(); }
});

test("an Antigravity sign-in alone is an account found: the welcome offers Continue with these", async () => {
  nobodySignedIn();
  agyBody = AGY_SIGNED_IN;
  const { host, done } = openGuide({ selfOpened: true });
  try {
    await until(() => welcomeOf(host) === "found");
    expect(Array.from(host.querySelectorAll("[data-onboarding-programs] [data-onboarding-engine-header]")).map((line) => line.textContent)).toEqual(["Installed, signed out", "Installed, signed out", "Connected · Google AI Pro"]);
    expect(host.querySelector("[data-onboarding-welcome-continue]")).not.toBeNull();
  } finally {
    done();
  }
});

test("the welcome belongs to a guide that opened by itself with no step settled: a settled step, a named step, or an opening by hand goes to the steps", () => {
  claudeSignedIn();
  const settled = { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, lastHealth: null, walk: null, steps: { ...noSteps, project: "skipped" } } as const;
  const untouched = { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, lastHealth: null, walk: null, steps: noSteps } as const;
  const cases: Array<[string, Partial<Parameters<typeof OnboardingDialog>[0]>, boolean]> = [
    ["by itself, a marker with nothing settled", { selfOpened: true, marker: untouched }, true],
    ["by itself, a step already settled", { selfOpened: true, marker: settled }, false],
    ["by itself, on a named step", { selfOpened: true, initialStep: "project" }, false],
    ["by hand", { selfOpened: false }, false],
    ["the roles table", { selfOpened: true, mode: "mapping" }, false],
  ];
  for (const [label, props, shown] of cases) {
    const { host, done } = openGuide(props);
    try {
      expect(`${label}: ${welcomeOf(host) !== null}`).toBe(`${label}: ${shown}`);
      if (!shown && props.mode !== "mapping") expect(host.querySelectorAll("[data-onboarding-step]").length).toBeGreaterThan(0);
    } finally {
      done();
    }
  }
});

test("on a phone the welcome keeps the guide's title in the header, with no step counter and no way back", async () => {
  claudeSignedIn();
  const phone = (query: string) => ({ ...matchMediaStub(query), matches: query.includes("max-width") });
  Object.assign(globalThis, { matchMedia: phone });
  (dom as unknown as { matchMedia: typeof phone }).matchMedia = phone;
  const { host, done } = openGuide({ selfOpened: true });
  try {
    await until(() => welcomeOf(host) === "found");
    expect(host.querySelector("[data-onboarding-step-list-toggle]")).toBeNull();
    expect(host.querySelector("header")?.textContent).toBe("Set up Delegatus");
    expect(host.querySelector("header button[aria-label='Back']")).toBeNull();
    /* From a phone the programs are on another computer. */
    expect(host.querySelector("[data-onboarding-welcome-programs]")?.textContent).toBe("Agent programs on the computer running Delegatus");
    flushSync(() => (host.querySelector("[data-onboarding-welcome-accounts]") as HTMLElement).click());
    expect(host.querySelector("[data-onboarding-step-list-toggle]")).not.toBeNull();
  } finally {
    done();
    Object.assign(globalThis, { matchMedia: matchMediaStub });
    (dom as unknown as { matchMedia: typeof matchMediaStub }).matchMedia = matchMediaStub;
  }
});

test("the Accounts footer says what continuing means: without an agent it is bordered and says so, with one it is the filled Continue", async () => {
  nobodySignedIn();
  agyBody = AGY_MISSING;
  const none = openGuide();
  try {
    await until(() => none.host.querySelector("[data-onboarding-primary]")?.textContent === "Continue without an agent");
    expect((none.host.querySelector("[data-onboarding-primary]") as HTMLElement).className).not.toContain("bg-brand");
    /* Nothing forces an account: it still moves on, and the step it leaves carries its warning in the list. */
    flushSync(() => (none.host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
    expect(currentOf(none.host)).toBe("agents");
    expect(none.host.querySelector("[data-onboarding-step=engines] [data-step-mark]")?.getAttribute("data-step-mark")).toBe("warn");
  } finally {
    none.done();
  }
  claudeSignedIn();
  const withClaude = openGuide();
  try {
    await until(() => (withClaude.host.querySelector("[data-onboarding-primary]") as HTMLElement | null)?.className.includes("bg-brand") === true);
    expect(withClaude.host.querySelector("[data-onboarding-primary]")?.textContent).toBe("Continue");
    expect(filledIn(withClaude.host)).toEqual(["Continue"]);
  } finally {
    withClaude.done();
  }
  nobodySignedIn();
  agyBody = AGY_SIGNED_IN;
  const withAntigravity = openGuide();
  try {
    await until(() => (withAntigravity.host.querySelector("[data-onboarding-primary]") as HTMLElement | null)?.className.includes("bg-brand") === true);
    expect(withAntigravity.host.querySelector("[data-onboarding-primary]")?.textContent).toBe("Continue");
    flushSync(() => (withAntigravity.host.querySelector("[data-onboarding-primary]") as HTMLElement).click());
    expect(withAntigravity.host.querySelector("[data-onboarding-step=engines] [data-step-mark]")?.getAttribute("data-step-mark")).toBe("done");
  } finally {
    withAntigravity.done();
  }
});

test("while the accounts are still being read the Accounts footer claims neither wording", () => {
  answerAccounts(new Promise(() => {}));
  const { host, done } = openGuide();
  try {
    const primary = host.querySelector("[data-onboarding-primary]") as HTMLElement;
    expect(primary.textContent).toBe("Continue");
    expect(primary.className).not.toContain("bg-brand");
  } finally {
    done();
  }
});

test("host: a first run opens the guide on its welcome, and the same guide opened by hand starts on Accounts", async () => {
  claudeSignedIn();
  onboardingRead = () => json({ marker: null, hostPlatform: "linux" });
  const { OnboardingHost } = await import("./OnboardingHost");
  const { openOnboarding } = await import("./useOnboarding");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingHost projects={[]} />));
    await until(() => welcomeOf(host) === "found");
    expect(currentOf(host)).toBe("welcome");
    flushSync(() => openOnboarding("guide"));
    await until(() => currentOf(host) === "engines");
    expect(welcomeOf(host)).toBeNull();
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    onboardingRead = () => json({ marker: null });
    nobodySignedIn();
  }
});

test("host: on a Windows host the Accounts rows read the system from the marker read", async () => {
  answerAccounts({ claude: { active: "", cli: "missing", accounts: [] }, codex: { active: "", cli: "missing", accounts: [] }, copilot: { active: "", accounts: [] } });
  onboardingRead = () => json({ marker: null, hostPlatform: "win32" });
  const { OnboardingHost } = await import("./OnboardingHost");
  const { openOnboarding } = await import("./useOnboarding");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingHost projects={[]} />));
    await until(() => host.querySelector("[data-onboarding-marker=read]") !== null);
    flushSync(() => openOnboarding("guide", "engines"));
    await until(() => host.querySelector("[data-onboarding-engine=codex]")?.getAttribute("data-engine-state") === "unsupported");
    expect(host.querySelector("[data-onboarding-engine=codex] [data-onboarding-engine-header]")?.textContent).toBe("Needs WSL 2 on Windows");
    expect(host.querySelector("[data-onboarding-engine=claude] code")?.textContent).toBe("irm https://claude.ai/install.ps1 | iex");
    expect(host.textContent).not.toContain("Delegatus in WSL can only see");
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    onboardingRead = () => json({ marker: null });
    nobodySignedIn();
  }
});

test("host: the WSL welcome and Accounts explain where to install and sign in in both languages", async () => {
  answerAccounts({ claude: { active: "", cli: "missing", accounts: [] }, codex: { active: "", cli: "missing", accounts: [] }, copilot: { active: "", accounts: [] } });
  onboardingRead = () => json({ marker: null, hostPlatform: "linux", hostWsl: true });
  const { OnboardingHost } = await import("./OnboardingHost");
  const { setLocale } = await import("@/lib/i18n");
  const { openOnboarding } = await import("./useOnboarding");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<OnboardingHost projects={[]} />));
    await until(() => host.querySelector("[data-onboarding-welcome]")?.textContent?.includes("Delegatus in WSL can only see") === true);
    flushSync(() => setLocale("uk"));
    expect(host.querySelector("[data-onboarding-welcome]")?.textContent).toContain("Встановіть агента й увійдіть до акаунта у WSL");
    flushSync(() => openOnboarding("guide", "engines"));
    await until(() => host.querySelector("[data-onboarding-accounts-step]")?.textContent?.includes("Встановіть агента й увійдіть до акаунта у WSL") === true);
    flushSync(() => setLocale("en"));
    expect(host.querySelector("[data-onboarding-accounts-step]")?.textContent).toContain("Install and sign in to your agent here");
    await until(() => host.querySelector("[data-onboarding-engine=codex]")?.getAttribute("data-engine-state") === "missing");
    expect(host.querySelector("[data-onboarding-engine=codex]")?.getAttribute("data-engine-state")).toBe("missing");
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    onboardingRead = () => json({ marker: null });
    nobodySignedIn();
    setLocale("en");
  }
});

test("Escape closes an open status popover alone, and the next Escape closes the guide", async () => {
  claudeSignedIn();
  const closes: string[] = [];
  const { host, done } = openGuide({ onClose: (outcome) => closes.push(outcome) });
  try {
    await until(() => host.querySelector("[data-onboarding-engine=claude]")?.getAttribute("data-engine-state") === "connected");
    const dot = host.querySelector<HTMLButtonElement>("[data-onboarding-engine=claude] [data-settings-dot]")!;
    flushSync(() => dot.click());
    expect(document.querySelectorAll("[data-settings-dot-popover]")).toHaveLength(1);
    flushSync(() => key(dot, "Escape"));
    expect(document.querySelectorAll("[data-settings-dot-popover]")).toHaveLength(0);
    expect(closes).toEqual([]);
    expect(host.querySelector("[data-onboarding-dialog]")).not.toBeNull();
    flushSync(() => key(dot, "Escape"));
    expect(closes).toEqual(["dismissed"]);
  } finally {
    done();
  }
});
