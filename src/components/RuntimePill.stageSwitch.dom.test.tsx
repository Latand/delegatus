import { soloReader } from "@/test-helpers/soloReader";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { installActEnv } from "@/test-helpers/actEnv";
import { Window } from "happy-dom";
import { createRoot, type Root } from "react-dom/client";

import { resetEngineAccountsStoresForTests } from "@/hooks/useEngineAccounts";
import { applyPipelineSnapshot, resetFilesClientCacheForTests } from "@/hooks/useFiles";
import { resetPickedAccountsForTests } from "@/lib/accounts/intendedAccount";
import { setLocale, translate } from "@/lib/i18n";
import type { Pipeline, PipelineRuntimeSwitch } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";

import { RuntimePill } from "./RuntimePill";
import type { RuntimeSession } from "./runtime/runtimeModel";
import { stageRunOf, switchFailureText } from "./stageRuntimeSwitch";
import { TaskToastHost } from "./tasks/taskToast";

/*
 * The conversation of a pipeline stage's running attempt. A choice in the
 * composer's runtime pill goes to the pipeline as `override-stage` with
 * `applyNow`, so the same attempt continues on it; the conversation's own
 * reconfigure is never sent. The switch record the pipeline keeps is what the
 * pill shows: under way, taken, or not taken with the reason in words.
 *
 * Account ids and labels are invented.
 */

soloReader();
const dom = new Window();
installActEnv();
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator,
  Node: dom.Node, HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent,
  PointerEvent: dom.MouseEvent,
  localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
});
let phone = true;
(dom as unknown as { matchMedia(query: string): unknown }).matchMedia = (query: string) => ({
  matches: phone,
  media: query,
  addEventListener() {},
  removeEventListener() {},
});

const ACCOUNTS = [
  { id: "acct-a", label: "Account A", kind: "managed", authPresent: true, authHealth: "authenticated", loginPending: false, loginState: "authenticated", deviceAuth: null },
  { id: "acct-b", label: "Account B", kind: "managed", authPresent: true, authHealth: "authenticated", loginPending: false, loginState: "authenticated", deviceAuth: null },
];

const file = {
  path: "/state/accounts/claude/acct-a/projects/viewer/stage.jsonl",
  root: "claude-projects", name: "stage.jsonl", project: "viewer",
  title: "Build the upload form", engine: "claude", kind: "session", fmt: "claude",
  parent: null, mtime: 1, size: 1, activity: "live", proc: "running", pid: 11,
  conversationId: "conversation_stage", model: "fable", effort: "high", fast: false,
  pendingQuestion: null, waitingInput: null,
  durableLineage: {
    kind: "spawn", role: "builder", parentConversationId: null, reviewsConversationId: null,
    memberships: [{ kind: "pipeline", containerId: "p-stage", role: "builder", slot: "build", stageId: "build", stageOrder: 0, round: null, parentConversationId: null }],
  },
} as unknown as FileEntry;

function pipeline(change: { state?: string; attemptState?: string; conversationId?: string; record?: Partial<PipelineRuntimeSwitch> } = {}): Pipeline {
  const seat = { engine: "claude", model: "fable", effort: "high", serviceTier: null, accountId: "acct-a" };
  const record = change.record ? {
    id: "p-stage:build:1:1", seq: 1, requestedAt: "2026-10-05T10:00:00.000Z", actor: { kind: "operator" }, mode: "fork",
    from: { ...seat, conversationId: "conversation_stage", launchId: null, sessionId: "session-stage", agentPath: file.path },
    to: { ...seat, model: "claude-opus-5-6", accountPinned: false },
    phase: "requested",
    ...change.record,
  } : null;
  return {
    id: "p-stage", project: "viewer", state: change.state ?? "running",
    stages: [{ id: "build", kind: "run", effectiveRole: { engine: "claude", model: "fable", effort: "high" } }],
    runs: [{ stageId: "build", attempts: [{
      n: 1, state: change.attemptState ?? "running", conversationId: change.conversationId ?? "conversation_stage",
      agentPath: file.path, sessionId: "session-stage", effectiveRole: { engine: "claude", model: "fable", effort: "high" },
      ...(record ? { runtimeSwitches: [record] } : {}),
    }] }],
  } as unknown as Pipeline;
}

const calls: { url: string; method: string; body: Record<string, unknown> | null }[] = [];
const realFetch = globalThis.fetch;
/** What the pipeline answers a write with. */
let answerPatch: () => Response = () => new Response("{}", { status: 500 });
/** What the stage account's Codex tier catalog answers; null is no catalog. */
let codexCatalog: unknown = null;
/** What one account's catalog answers instead, by its id. */
let codexCatalogOf: Record<string, unknown> = {};

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  phone = true;
  setLocale("en");
  calls.length = 0;
  resetEngineAccountsStoresForTests();
  resetPickedAccountsForTests();
  resetFilesClientCacheForTests();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === "string" ? input : (input as URL).toString());
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    calls.push({ url, method: init?.method ?? "GET", body });
    if (url === "/api/accounts") {
      return json({
        claude: { active: "acct-a", accounts: ACCOUNTS, migration: null, autoBalance: null },
        codex: { active: "acct-a", accounts: ACCOUNTS, migration: null, autoBalance: null },
      });
    }
    if (url === "/api/pipelines/p-stage") return answerPatch();
    if (url.startsWith("/api/accounts/codex/models")) {
      const own = codexCatalogOf[new URL(url, "http://localhost").searchParams.get("account") ?? ""];
      if (own) return json(own);
      return codexCatalog ? json(codexCatalog) : json({ error: "not found" }, 404);
    }
    if (url === "/api/conversation-host") return json({ ok: true, operationId: "op-parked" });
    return json({ ok: true });
  }) as typeof fetch;
});

afterEach(() => {
  codexCatalog = null;
  codexCatalogOf = {};
  globalThis.fetch = realFetch;
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  resetFilesClientCacheForTests();
});

async function settle(): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  }
}

async function publish(record: Pipeline): Promise<void> {
  await act(async () => { applyPipelineSnapshot(record, true); });
  await settle();
}

async function openSheet(shownFile: FileEntry = file, mobile = true): Promise<{ host: HTMLElement; root: Root }> {
  phone = mobile;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<><TaskToastHost /><RuntimePill file={shownFile} surface="structured" /></>);
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
  await act(async () => {
    (host.querySelector("[data-runtime-pill]") as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 5));
  });
  for (let attempt = 0; mobile && attempt < 40 && document.querySelectorAll("[data-runtime-sheet-account]").length < 2; attempt += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  }
  return { host, root };
}

async function choose(label: string): Promise<void> {
  const row = [...document.querySelectorAll("[data-runtime-sheet-row]")].find((item) => item.textContent === label) as HTMLButtonElement;
  await act(async () => { row.click(); });
  await settle();
}

const writes = () => calls.filter((call) => call.method === "PATCH");
const pill = (host: HTMLElement) => host.querySelector("[data-runtime-pill]") as HTMLButtonElement;
const accountLine = () => document.querySelector("[data-runtime-sheet-account-current]")!.textContent;

for (const locale of ["en", "uk"] as const) {
  for (const mobile of [false, true]) {
    test(`selector accessible names explain when the change takes effect: ${locale}, ${mobile ? "phone" : "desktop"}`, async () => {
      setLocale(locale);
      let ordinaryControls = 0;
      for (const running of [false, true]) {
        if (running) await publish(pipeline());
        const { host, root } = await openSheet(running ? file : { ...file, durableLineage: undefined }, mobile);
        try {
          const panel = document.querySelector(mobile ? '[role="dialog"]' : '[role="menu"]')!;
          const controls = panel.querySelectorAll("button").length + host.querySelectorAll("button").length;
          if (!running) ordinaryControls = controls;
          else expect(controls).toBe(ordinaryControls);
          const wording = translate(locale, running ? "mobile2.composer.stageNow" : "composer.runtimePill");
          expect(pill(host).getAttribute("aria-label")).toContain(wording);
          expect(panel.getAttribute("aria-label")).toContain(wording);
          if (running) {
            expect(pill(host).getAttribute("aria-label")).not.toContain(translate(locale, "composer.runtimePill"));
            expect(panel.getAttribute("aria-label")).not.toContain(translate(locale, "composer.runtimePill"));
          }
        } finally {
          await act(async () => root.unmount());
        }
      }
    });
  }
}

for (const edit of ["model", "effort", "account", "speed"] as const) {
  test(`the running-stage selector preserves displayed Ultrafast on a ${edit} edit`, async () => {
    const codexFile = { ...file, engine: "codex", fmt: "codex", root: "codex-sessions", path: "/state/accounts/codex/acct-a/sessions/stage.jsonl", model: "gpt-6-astra", effort: "high", fast: true, serviceTier: "ultrafast" } as FileEntry;
    const lane = pipeline();
    lane.stages[0]!.effectiveRole = { ...lane.stages[0]!.effectiveRole, engine: "codex", model: "gpt-6-astra" };
    lane.runs[0]!.attempts[0]!.effectiveRole = lane.stages[0]!.effectiveRole;
    await publish(lane);
    answerPatch = () => json({ ok: true, pipeline: lane });
    const { host, root } = await openSheet(codexFile);
    try {
      expect(pill(host).getAttribute("aria-label")).toContain("Ultrafast");
      if (edit === "account") {
        await act(async () => { (document.querySelector('[data-runtime-sheet-account="acct-b"]') as HTMLButtonElement).click(); });
        await settle();
      } else {
        await choose(edit === "model" ? "GPT-6.1-Sol" : edit === "effort" ? "Extra High" : "Standard");
      }
      expect(writes()).toHaveLength(1);
      expect(writes()[0]!.body).toMatchObject({ applyNow: true, serviceTier: edit === "speed" ? "standard" : "ultrafast" });
      if (edit === "account") expect(writes()[0]!.body?.account).toBe("acct-b");
    } finally {
      await act(async () => root.unmount());
    }
  });
}

test("Ultra chosen on a running Codex stage continues the attempt on ultrafast through the pipeline", async () => {
  const codexFile = { ...file, engine: "codex", fmt: "codex", root: "codex-sessions", path: "/state/accounts/codex/acct-a/sessions/stage.jsonl", model: "gpt-6-astra", effort: "high", fast: false } as FileEntry;
  const lane = pipeline();
  lane.stages[0]!.effectiveRole = { ...lane.stages[0]!.effectiveRole, engine: "codex", model: "gpt-6-astra" };
  lane.runs[0]!.attempts[0]!.effectiveRole = lane.stages[0]!.effectiveRole;
  await publish(lane);
  answerPatch = () => json({ ok: true, pipeline: lane });
  codexCatalog = { accounts: [{ id: "acct-a", label: "Account A", models: [{ slug: "gpt-6-astra", tiers: [{ id: "priority", name: "Fast" }, { id: "ultrafast", name: "Ultrafast" }] }] }] };
  const { root } = await openSheet(codexFile);
  try {
    await settle();
    expect(calls.some((call) => call.url === "/api/accounts/codex/models?account=acct-a")).toBe(true);
    await choose("Ultra — Ultrafast tier");
    expect(writes()).toHaveLength(1);
    expect(writes()[0]!.body).toMatchObject({ applyNow: true, engine: "codex", model: "gpt-6-astra", serviceTier: "ultrafast" });
    expect(calls.some((call) => call.body?.action === "speed")).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a model chosen on a running stage continues the attempt on it through the pipeline", async () => {
  await publish(pipeline());
  answerPatch = () => json({ ok: true, pipeline: pipeline({ record: {} }) });
  const { host, root } = await openSheet();
  await choose("Opus 5.6");

  expect(writes()).toEqual([{ url: "/api/pipelines/p-stage", method: "PATCH", body: { action: "override-stage", stageId: "build", applyNow: true, expectedAttempt: 1, expectedConversationId: "conversation_stage", engine: "claude", model: "claude-opus-5-6", effort: "high", serviceTier: null } }]);
  expect(calls.some((call) => call.url === "/api/conversation-host")).toBe(false);
  expect(pill(host).textContent).toContain("Opus 5.6");
  expect(pill(host).getAttribute("aria-busy")).toBe("true");
  expect(host.querySelector("[data-runtime-switch-pending]")).not.toBeNull();

  await publish(pipeline({ record: { phase: "committed" } }));
  expect(pill(host).getAttribute("aria-busy")).toBeNull();
  expect(host.querySelector("[data-runtime-pill-error]")).toBeNull();
  expect(host.textContent).toContain("Conversation settings applied");
  await act(async () => root.unmount());
});

test("a switch that rolled back says so by display names and returns the face to what runs", async () => {
  await publish(pipeline());
  answerPatch = () => json({ ok: true, pipeline: pipeline({ record: {} }) });
  const { host, root } = await openSheet();
  await choose("Opus 5.6");
  await publish(pipeline({ record: { phase: "rolled-back", outcome: "runtime switch failed; continued on previous runtime" } }));

  const words = "Switch to Opus 5.6 did not complete. The stage continues on Fable. The new runtime could not continue the attempt.";
  expect(host.querySelector("[data-runtime-pill-error]")?.textContent).toBe(words);
  expect(pill(host).getAttribute("title")).toBe(words);
  expect(accountLine()).toBe(words);
  expect(host.textContent).not.toContain("claude ·");
  expect(pill(host).textContent).toContain("Fable");
  expect(pill(host).getAttribute("aria-busy")).toBeNull();

  setLocale("uk");
  await publish(pipeline({ record: { phase: "failed", outcome: "stage stopped by kill during runtime switch" } }));
  expect(host.querySelector("[data-runtime-pill-error]")?.textContent)
    .toBe("Перехід на Opus 5.6 не вдався. Агент зупинився на Fable. Етап зупинили під час переходу.");
  await act(async () => root.unmount());
});

test("an account picked on a running stage moves the attempt now, and a rollback names both accounts", async () => {
  await publish(pipeline());
  const toB = { to: { engine: "claude", model: "fable", effort: "high", serviceTier: null, accountId: "acct-b", accountPinned: true } } as Partial<PipelineRuntimeSwitch>;
  answerPatch = () => json({ ok: true, pipeline: pipeline({ record: toB }) });
  const { root } = await openSheet();
  await act(async () => { (document.querySelector('[data-runtime-sheet-account="acct-b"]') as HTMLButtonElement).click(); });
  await settle();

  expect(writes().map((call) => call.body)).toEqual([{ action: "override-stage", stageId: "build", applyNow: true, expectedAttempt: 1, expectedConversationId: "conversation_stage", engine: "claude", model: "fable", effort: "high", serviceTier: null, account: "acct-b" }]);
  expect(calls.some((call) => call.url === "/api/conversation-host")).toBe(false);
  expect(accountLine()).toBe("runs on Account A · moving to Account B");

  await publish(pipeline({ record: { ...toB, phase: "rolled-back", outcome: "target account is no longer allowed" } }));
  expect(accountLine()).toBe("Switch to Fable · Account B did not complete. The stage continues on Fable · Account A. The selected account is no longer allowed for this project.");
  expect(document.querySelector('[data-runtime-sheet-account="acct-b"]')?.getAttribute("data-runtime-account-next")).toBeNull();
  await act(async () => root.unmount());
});

test("a switch refused before the turn was cut says the stage stays, and only a kill says the agent stopped", async () => {
  await publish(pipeline());
  answerPatch = () => json({ ok: true, pipeline: pipeline({ record: {} }) });
  const { host, root } = await openSheet();
  await choose("Opus 5.6");
  const shown = () => host.querySelector("[data-runtime-pill-error]")?.textContent;

  await publish(pipeline({ record: { phase: "failed", outcome: "target engine is unavailable; stage stays on its runtime" } }));
  expect(shown()).toBe("Did not switch to Opus 5.6. The stage stays on Fable. The selected engine is unavailable.");
  expect(shown()).not.toContain("stopped");
  await act(async () => root.unmount());

  /* The same words for every outcome, read off the record alone. */
  const words = (locale: "en" | "uk", change: Parameters<typeof pipeline>[0]) => {
    const record = pipeline(change);
    return switchFailureText((key, params) => translate(locale, key, params), stageRunOf(file, record)!, { account: (id) => id, effort: (tier) => tier });
  };
  expect(words("uk", { record: { phase: "failed", outcome: "runtime switch was not started: another delivery is pending" } }))
    .toBe("Перехід на Opus 5.6 не відбувся. Етап лишається на Fable. Попередній хід ще завершується.");
  expect(words("uk", { record: { phase: "failed", outcome: "target account is no longer allowed; stage stays on its runtime" } }))
    .toBe("Перехід на Opus 5.6 не відбувся. Етап лишається на Fable. Цей акаунт більше не дозволений для проєкту.");
  expect(words("en", { record: { phase: "failed", outcome: "could not stop the running agent: host busy" } }))
    .toBe("Did not switch to Opus 5.6. The stage stays on Fable. The running agent could not be stopped.");
  expect(words("en", { state: "needs_decision", attemptState: "needs_decision", record: { phase: "cutting", outcome: "runtime switch stop remains unconfirmed: host busy" } }))
    .toBe("Switch to Opus 5.6 is waiting for your decision. The agent has not been confirmed stopped yet.");
  expect(words("uk", { state: "needs_decision", attemptState: "needs_decision", record: { phase: "cutting", outcome: "runtime switch stop remains unconfirmed: host busy" } }))
    .toBe("Перехід на Opus 5.6 чекає на ваше рішення. Ще немає підтвердження, що агента зупинено.");
  expect(words("en", { state: "needs_decision", attemptState: "needs_decision", record: { phase: "switching", outcome: "runtime switch rollback refused: source account is no longer allowed" } }))
    .toBe("Switch to Opus 5.6 is waiting for your decision. The previous account is no longer allowed for this project.");
  expect(words("en", { state: "needs_decision", attemptState: "needs_decision", record: { phase: "failed", outcome: "stage stopped by kill during runtime switch" } }))
    .toBe("Switch to Opus 5.6 failed. The agent stopped on Fable. The stage was stopped during the switch.");
  expect(words("en", { record: { phase: "rolled-back", outcome: "provider said something of its own" } }))
    .toBe("Switch to Opus 5.6 did not complete. The stage continues on Fable.");
  expect(words("uk", { record: { phase: "rolled-back", outcome: "target account is no longer allowed on this project; the stage stays on its runtime" } }))
    .toBe("Перехід на Opus 5.6 не завершився. Етап продовжує на Fable. Цей акаунт більше не дозволений для проєкту.");
});

test("the sheet of a running stage says the change applies now, in both languages", async () => {
  await publish(pipeline());
  const { root } = await openSheet();
  const header = () => document.querySelector("[data-runtime-sheet-header]")!.textContent;
  expect(header()).toContain("Running stage");
  expect(header()).toContain("Applies now: the turn stops, the attempt goes on.");
  expect(header()).not.toContain("ext message");
  expect(document.querySelector('[data-runtime-sheet-account="acct-a"]')?.textContent).toContain("this attempt");
  expect(document.querySelector('[data-runtime-sheet-account="acct-b"]')?.getAttribute("aria-label")).toBe("Continue this attempt on Account B now");
  expect(document.querySelector("[data-runtime-sheet]")!.textContent).not.toContain("next message");
  await act(async () => root.unmount());

  setLocale("uk");
  const second = await openSheet();
  expect(header()).toContain("Етап у роботі");
  expect(header()).toContain("Діє одразу: хід зупиняється, спроба триває.");
  expect(document.querySelector("[data-runtime-sheet]")!.textContent).not.toContain("аступне повідомлення");
  expect(document.querySelector('[data-runtime-sheet-account="acct-a"]')?.textContent).toContain("ця спроба");
  await act(async () => second.root.unmount());
});

test("a refusal from the pipeline is the pill's error in words, and the face stays on what runs", async () => {
  await publish(pipeline());
  answerPatch = () => json({ error: "another runtime switch is in progress", code: "RUNTIME_SWITCH_IN_PROGRESS" }, 409);
  const { host, root } = await openSheet();
  await choose("Opus 5.6");

  expect(host.querySelector("[data-runtime-pill-error]")?.textContent).toBe("A model or account change is already under way.");
  expect(pill(host).textContent).toContain("Fable");
  expect(host.querySelector(".border-l-danger")?.textContent).toContain("A model or account change is already under way.");
  await act(async () => root.unmount());
});

test("a switch that was over before the page opened is shown without being announced again", async () => {
  await publish(pipeline({ record: { phase: "rolled-back", outcome: "runtime switch failed; continued on previous runtime" } }));
  const { host, root } = await openSheet();
  expect(host.querySelector("[data-runtime-pill-error]")?.textContent).toContain("Switch to Opus 5.6 did not complete.");
  expect(host.querySelector(".border-l-danger")).toBeNull();
  await act(async () => root.unmount());
});

test("a conversation that is no longer the stage's agent keeps its own reconfigure", async () => {
  await publish(pipeline({ conversationId: "conversation_successor" }));
  const { root } = await openSheet();
  expect(document.querySelector("[data-runtime-sheet-header]")!.textContent).toContain("Applies to your next message");
  expect(document.querySelector('[data-runtime-sheet-account="acct-a"]')?.textContent).toContain("next message");
  await choose("Opus 5.6");

  expect(writes()).toEqual([]);
  expect(calls.find((call) => call.url === "/api/conversation-host")?.body).toMatchObject({ action: "reconfigure", model: "claude-opus-5-6" });
  await act(async () => root.unmount());
});

/** The conversation's own session, carrying how its reconfigure `op-parked` ended. */
function settled(status: "applied" | "failed", reason?: string): RuntimeSession {
  return {
    conversationId: "conversation_stage",
    sessionKey: { engine: "claude", sessionId: "session-stage" },
    hostKind: "claude-broker", host: "hosted", turn: "idle", provenance: "structured",
    revision: 5, attentionIds: [],
    recentReceipts: [{
      operationId: "op-parked", idempotencyKey: "op-parked", conversationId: "conversation_stage",
      kind: "reconfigure", status, ...(reason ? { reason } : {}), at: "2026-10-05T10:00:00.000Z", revision: 5,
    }],
    accountId: "acct-a", parentConversationId: null, flowId: null, workflowId: null,
    cwd: "/repo", artifactPath: file.path,
    capabilities: { steer: true, structuredAttention: true },
    activeTurnId: null, pendingReconfigure: null, drift: null,
  };
}

test("a parked stage keeps the conversation's own reconfigure, and its failure is the pill's error", async () => {
  await publish(pipeline({ state: "needs_decision", attemptState: "needs_decision" }));
  const { host, root } = await openSheet();
  await choose("Opus 5.6");
  expect(writes()).toEqual([]);
  expect(calls.find((call) => call.url === "/api/conversation-host")?.body).toMatchObject({ action: "reconfigure", model: "claude-opus-5-6" });
  expect(pill(host).textContent).toContain("Opus 5.6");

  await act(async () => {
    root.render(<><TaskToastHost /><RuntimePill file={file} surface="structured" runtimeSession={settled("failed", "The provider refused the model")} /></>);
    await new Promise((r) => setTimeout(r, 5));
  });
  await settle();
  expect(host.querySelector("[data-runtime-pill-error]")?.textContent).toBe("The provider refused the model");
  expect(host.querySelector(".border-l-danger")?.textContent).toContain("The provider refused the model");
  expect(pill(host).textContent).toContain("Fable");
  expect(pill(host).getAttribute("aria-busy")).toBeNull();
  await act(async () => root.unmount());
});

test("a parked stage's reconfigure that applied is announced like any conversation's", async () => {
  await publish(pipeline({ state: "needs_decision", attemptState: "needs_decision" }));
  const { host, root } = await openSheet();
  await choose("Opus 5.6");
  await act(async () => {
    root.render(<><TaskToastHost /><RuntimePill file={file} surface="structured" runtimeSession={settled("applied")} /></>);
    await new Promise((r) => setTimeout(r, 5));
  });
  await settle();
  expect(host.textContent).toContain("Conversation settings applied");
  expect(host.querySelector("[data-runtime-pill-error]")).toBeNull();
  expect(pill(host).textContent).toContain("Opus 5.6");
  expect(pill(host).getAttribute("aria-busy")).toBeNull();
  await act(async () => root.unmount());
});

/* A pill that knows no model sends none, so the stage keeps the model it runs on; one whose transcript has not
   reported a model yet sends the model the launch asked for. */
for (const launchModel of [null, "gpt-6-luna"] as const) {
  test(`an effort picked on a running stage ${launchModel ? "launched on Luna before its transcript names a model sends that model" : "with no known model sends no model"}`, async () => {
    const codexFile = { ...file, engine: "codex", fmt: "codex", root: "codex-sessions", path: "/state/accounts/codex/acct-a/sessions/stage.jsonl", model: null, launchModel, effort: "high", fast: false } as FileEntry;
    const lane = pipeline();
    lane.stages[0]!.effectiveRole = { ...lane.stages[0]!.effectiveRole, engine: "codex", model: "gpt-6-luna" };
    lane.runs[0]!.attempts[0]!.effectiveRole = lane.stages[0]!.effectiveRole;
    await publish(lane);
    answerPatch = () => json({ ok: true, pipeline: lane });
    const { root } = await openSheet(codexFile);
    try {
      await choose("Extra High");
      expect(writes()).toHaveLength(1);
      const body = writes()[0]!.body!;
      expect(body).toMatchObject({ action: "override-stage", stageId: "build", applyNow: true, engine: "codex", effort: "xhigh" });
      if (launchModel) expect(body.model).toBe(launchModel);
      else expect("model" in body).toBe(false);
      expect(calls.some((call) => call.url === "/api/conversation-host")).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });
}

const astraCatalog = (...efforts: string[]) => ({ accounts: [{ id: "acct-a", label: "Account A", models: [{ slug: "gpt-6.3-astra", tiers: [], efforts }] }] });
const astraFile = (change: Partial<FileEntry> = {}) => ({ ...file, engine: "codex", root: "codex-sessions", fmt: "codex", model: "gpt-6.3-astra", effort: "xhigh", durableLineage: undefined,
  path: "/state/accounts/codex/acct-a/sessions/astra.jsonl", conversationId: "conversation_astra", ...change }) as unknown as FileEntry;
const modeRow = () => document.querySelector<HTMLButtonElement>('[data-runtime-value="persistent"], [data-runtime-persistent] button');
const reconfigured = () => calls.filter((call) => call.url === "/api/conversation-host").map((call) => call.body?.effort);

for (const mobile of [true, false]) test(`persistent mode is a switch beside the levels that returns to the earlier effort (${mobile ? "phone" : "desktop"})`, async () => {
  codexCatalog = astraCatalog("xhigh", "persistent");
  const { host, root } = await openSheet(astraFile(), mobile);
  await settle();
  expect(modeRow()?.getAttribute("aria-checked")).toBe("false");
  expect(document.body.textContent).toContain(translate("en", "reasoningTier.persistentHint"));
  if (mobile) expect(modeRow()!.querySelector('[data-runtime-switch="off"]')).not.toBeNull();
  expect(modeRow()!.closest('[role="radiogroup"], [role="group"]')).toBeNull();
  await act(async () => { modeRow()!.click(); });
  await settle();
  expect(reconfigured()).toEqual(["persistent"]);
  const face = host.querySelector<HTMLElement>("[data-runtime-pill]")!;
  expect(face.textContent).toContain("Persistent");
  expect(face.querySelector("[data-effort-persistent]")).not.toBeNull();
  expect(face.querySelector("[data-effort-pills]")).toBeNull();
  if (!mobile) await act(async () => { face.click(); });
  expect(modeRow()?.getAttribute("aria-checked")).toBe("true");
  if (mobile) expect(modeRow()!.querySelector('[data-runtime-switch="on"]')).not.toBeNull();
  await act(async () => { modeRow()!.click(); });
  await settle();
  expect(reconfigured()).toEqual(["persistent", "xhigh"]);
  await act(async () => { root.unmount(); });
});

test("persistent mode turned on elsewhere is left with the effort the server remembered", async () => {
  const { root } = await openSheet(astraFile({ effort: "persistent", effortBeforePersistent: "max" }));
  await act(async () => { modeRow()!.click(); });
  await settle();
  expect(reconfigured()).toEqual(["max"]);
  await act(async () => { root.unmount(); });
});

test("a model change out of persistent mode carries the remembered effort", async () => {
  const { root } = await openSheet(astraFile({ effort: "persistent", effortBeforePersistent: "max" }));
  const sol = [...document.querySelectorAll<HTMLButtonElement>("[data-runtime-sheet-row]")].find((row) => row.textContent === "GPT-6.2-Sol")!;
  await act(async () => { sol.click(); });
  await settle();
  expect(calls.findLast((call) => call.url === "/api/conversation-host")?.body).toMatchObject({ model: "gpt-6.2-sol", effort: "max" });
  await act(async () => { root.unmount(); });
});

test.each([["an older catalog", astraCatalog("xhigh", "ultra"), "gpt-6.3-astra"], ["no catalog", null, "gpt-6.3-astra"], ["another model", astraCatalog("persistent"), "gpt-6.2-sol"]] as const)("persistent mode is not offered with %s", async (_name, catalog, model) => {
  codexCatalog = catalog;
  const { root } = await openSheet(astraFile({ model }));
  await settle();
  expect(modeRow()).toBeNull();
  await act(async () => { root.unmount(); });
});

test("turning persistent mode off after the page was away returns to the last effort the conversation had, not to one this page saw", async () => {
  codexCatalog = astraCatalog("low", "xhigh", "max", "persistent");
  const { host, root } = await openSheet(astraFile(), false);
  const shows = async (change: Partial<FileEntry>) => { await act(async () => { root.render(<><TaskToastHost /><RuntimePill file={astraFile(change)} surface="structured" runtimeSession={{ ...settled("applied"), conversationId: "conversation_astra" }} /></>); }); await settle(); };
  const press = async () => { if (!modeRow()) await act(async () => { pill(host).click(); }); await settle(); await act(async () => { modeRow()!.click(); }); await settle(); };
  await press();
  await shows({ effort: "persistent", effortBeforePersistent: "xhigh" });
  // Another tab leaves the mode, picks an effort and enters the mode again.
  await shows({ effort: "low" });
  await shows({ effort: "persistent", effortBeforePersistent: "low" });
  await press();
  expect(reconfigured()).toEqual(["persistent", "low"]);
  await act(async () => { root.unmount(); });
  // Another browser knows only what the conversation carries.
  localStorage.clear();
  const later = await openSheet(astraFile({ effort: "persistent", effortBeforePersistent: "max" }), false);
  await act(async () => { modeRow()!.click(); });
  await settle();
  expect(reconfigured()).toEqual(["persistent", "low", "max"]);
  await act(async () => { later.root.unmount(); });
});

test("a stopped conversation's saved choice of persistent mode is left for the effort it replaced after a reload", async () => {
  codexCatalog = astraCatalog("low", "xhigh", "persistent");
  const open = async () => {
    phone = false;
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    await act(async () => { root.render(<><TaskToastHost /><RuntimePill file={astraFile({ proc: null, effort: "xhigh" })} surface="resume" /></>); });
    await settle();
    await act(async () => { pill(host).click(); });
    await settle();
    await act(async () => { modeRow()!.click(); });
    await settle();
    await act(async () => { root.unmount(); });
    return JSON.parse(localStorage.getItem("llvAgentRuntime:conversation_astra:resume")!);
  };
  expect(await open()).toMatchObject({ effort: "persistent", effortBeforePersistent: "xhigh" });
  const left = await open();
  expect(left.effort).toBe("xhigh");
  expect(left).not.toHaveProperty("effortBeforePersistent");
});

test("the mode of a running stage changes at the end of its turn; a level still takes the turn at once", async () => {
  codexCatalog = astraCatalog("high", "xhigh", "persistent");
  const lane = pipeline();
  lane.stages[0]!.effectiveRole = { ...lane.stages[0]!.effectiveRole, engine: "codex", model: "gpt-6.3-astra" };
  lane.runs[0]!.attempts[0]!.effectiveRole = lane.stages[0]!.effectiveRole;
  await publish(lane);
  answerPatch = () => json({ ok: true, pipeline: lane, runtimeSwitch: null, appliedNow: "turn-end" });
  const stage = astraFile({ conversationId: file.conversationId, durableLineage: file.durableLineage, effort: "high" });
  const { root } = await openSheet(stage);
  await settle();
  await act(async () => { modeRow()!.click(); });
  await settle();
  expect(writes().at(-1)!.body).toMatchObject({ action: "override-stage", effort: "persistent", applyNow: true, applyNowCut: "none" });
  await act(async () => { root.unmount(); });
  const again = await openSheet(stage);
  await choose("Extra High");
  expect(writes().at(-1)!.body).toMatchObject({ effort: "xhigh", applyNow: true });
  expect(writes().at(-1)!.body).not.toHaveProperty("applyNowCut");
  await act(async () => { again.root.unmount(); });
});

/* The choice saved for a resume belongs to that one resume. */
const resumeKey = "llvAgentRuntime:conversation_astra:resume";
const savedResume = () => JSON.parse(localStorage.getItem(resumeKey) ?? "null");
async function shown(change: Partial<FileEntry>, surface: "structured" | "resume", runtimeSession?: RuntimeSession) {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const render = async (next: Partial<FileEntry>, on: "structured" | "resume", session = runtimeSession) => {
    await act(async () => { root.render(<><TaskToastHost /><RuntimePill file={astraFile(next)} surface={on} runtimeSession={session} /></>); });
    await settle();
  };
  await render(change, surface);
  return { host, root, render };
}

test("persistent mode saved for a resume survives a failed one and is spent by the one that runs it", async () => {
  localStorage.setItem(resumeKey, JSON.stringify({ model: "gpt-6.3-astra", effort: "persistent", effortBeforePersistent: "xhigh", fast: false }));
  const page = await shown({ proc: null, effort: "high" }, "resume");
  // The host came up and died before it ran the choice; the next resume still asks for it.
  await page.render({ effort: "high" }, "structured");
  await page.render({ proc: null, effort: "high" }, "resume");
  expect(savedResume()).toMatchObject({ effort: "persistent" });
  // A reload finds the conversation running on it.
  await act(async () => { page.root.unmount(); });
  const reloaded = await shown({ effort: "persistent", effortBeforePersistent: "xhigh" }, "structured");
  expect(savedResume()).toBeNull();
  await reloaded.render({ proc: null, effort: "high" }, "resume");
  expect(reloaded.host.querySelector("[data-effort-persistent]")).toBeNull();
  await act(async () => { reloaded.root.unmount(); });
});

test("a later choice that took voids persistent mode saved for a resume; one that failed does not", async () => {
  phone = true;
  localStorage.setItem(resumeKey, JSON.stringify({ model: "gpt-6.3-astra", effort: "persistent", fast: false }));
  for (const status of ["failed", "applied"] as const) {
    const page = await shown({ effort: "high" }, "structured");
    await act(async () => { pill(page.host).click(); });
    await settle();
    await choose("Extra High");
    await page.render({ effort: status === "applied" ? "xhigh" : "high" }, "structured", { ...settled(status), conversationId: "conversation_astra" } as RuntimeSession);
    expect(savedResume()?.effort ?? null).toBe(status === "failed" ? "persistent" : null);
    await act(async () => { page.root.unmount(); });
  }
});

test.each([["acct-b", true], ["acct-a", false]] as const)("persistent mode is offered by the account the next message goes to (%s)", async (lists, offered) => {
  for (const id of ["acct-a", "acct-b"]) codexCatalogOf[id] = { accounts: [{ id, label: id, models: [{ slug: "gpt-6.3-astra", tiers: [], efforts: id === lists ? ["high", "persistent"] : ["high"] }] }] };
  phone = false;
  // It runs on account A, and a pick of account B waits for the next message.
  const page = await shown({ effort: "high" }, "structured", { ...settled("applied"), conversationId: "conversation_astra", recentReceipts: [],
    pendingReconfigure: { operationId: "pick-b", accountId: "acct-b", status: "queued" } } as unknown as RuntimeSession);
  await act(async () => { pill(page.host).click(); });
  await settle();
  expect(modeRow() !== null).toBe(offered);
  await act(async () => { page.root.unmount(); });
});

test.each(["applied", "failed", "superseded"] as const)("a stage's mode change is followed to its outcome, not to its admission (%s)", async (phase) => {
  codexCatalog = astraCatalog("high", "xhigh", "persistent");
  const lane = (change?: Record<string, unknown>) => {
    const made = pipeline();
    made.stages[0]!.effectiveRole = { ...made.stages[0]!.effectiveRole, engine: "codex", model: "gpt-6.3-astra" };
    Object.assign(made.runs[0]!.attempts[0]!, { effectiveRole: made.stages[0]!.effectiveRole, ...(change ? { turnEndChange: { id: "stage-turn-end-1", requestedAt: "2026-10-05T10:00:00.000Z",
      fromEffort: "high", toEffort: "persistent", stageEffort: "high", configuredEffort: "high", ...change } } : {}) });
    return made;
  };
  await publish(lane());
  answerPatch = () => json({ ok: true, pipeline: lane({ phase: "waiting" }), runtimeSwitch: null, appliedNow: "turn-end" });
  const { host, root } = await openSheet(astraFile({ conversationId: file.conversationId, durableLineage: file.durableLineage, effort: "high" }));
  await settle();
  await act(async () => { modeRow()!.click(); });
  await publish(lane({ phase: "waiting" }));
  // The turn may run for hours: the choice is shown and still on its way, and nothing says it took.
  expect(pill(host).getAttribute("aria-busy")).toBe("true");
  expect(host.textContent).not.toContain(translate("en", "runtimeConfig.applied"));
  const outcome = "persistent mode is not available for gpt-6.3-astra on this account";
  await publish(lane({ phase, settledAt: "2026-10-05T18:00:00.000Z", ...(phase === "failed" ? { outcome } : {}) }));
  expect(pill(host).getAttribute("aria-busy")).toBeNull();
  expect(host.textContent!.includes(translate("en", "runtimeConfig.applied"))).toBe(phase === "applied");
  expect(host.textContent!.includes(outcome)).toBe(phase === "failed");
  if (phase === "failed") expect(pill(host).textContent).not.toContain("Persistent");
  await act(async () => { root.unmount(); });
});
