import { afterAll, afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { installMessages } from "../../../bin/install-messages.mjs";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { changelogDelta, summarizeDelta } from "@/lib/selfUpdate/changelog";
import type { ProcessView, Revision, Snapshot, Step } from "@/lib/selfUpdate/types";
import { CHECKOUT_STEPS, MANAGED_STEPS, idleCheck, idleUpdate, pendingSteps, stoppedProcess } from "@/lib/selfUpdate/types";

/*
 * #2007: the Update surface's states, rendered from Snapshots the server
 * would send. The copy under test is the accepted prototype's, carried into
 * the Viewer in en and uk; the honesty rules it carries are asserted here:
 * nothing reads as done until both processes are healthy on the build, the
 * stale notice appears only once an update is published, a failed step's log
 * wraps, and every SHA is spelled with 7 characters.
 */

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  localStorage: dom.localStorage,
});

const { SelfUpdateView } = await import("./SelfUpdateView");
const { publishBlockerNames } = await import("./blockerNames");
const { resetDrainDecisionsForTests } = await import("./AutoDrainDecision");
const { actionError, day } = await import("./selfUpdateCopy");
type ViewState = import("./SelfUpdateView").ViewState;
const { setLocale } = await import("@/lib/i18n");

afterAll(() => { void dom.happyDOM.close(); });

const OLD = "7fb73451111111111111111111111111111111aa";
const NEW = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const NOW = new Date(2026, 8, 22, 12, 6, 0).getTime();
const AT = new Date(2026, 8, 22, 12, 4, 0).toISOString();
const NEXT = new Date(2026, 8, 22, 13, 4, 0).toISOString();

const rev = (sha: string, version: string): Revision => ({ version, sha, short: sha.slice(0, 7), date: "2026-09-22T09:00:00Z" });
const OLD_REV = rev(OLD, "1.2.2");
const NEW_REV = rev(NEW, "1.2.3");

function proc(role: "web" | "runtimeHost", overrides: Partial<ProcessView> = {}): ProcessView {
  return {
    ...stoppedProcess(),
    state: "healthy",
    pid: role === "web" ? 48213 : 48190,
    port: role === "web" ? 45123 : null,
    socket: role === "runtimeHost" ? "/var/tmp/state/runtime-host.sock" : null,
    startedAt: new Date(NOW - (2 * 3600 + 14 * 60) * 1000).toISOString(),
    lastHealthAt: new Date(2026, 8, 22, 12, 4, 31).toISOString(),
    lastHealthOk: true,
    revision: OLD.slice(0, 7),
    tail: [],
    ...overrides,
  };
}

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    mode: "checkout",
    unsupportedReason: null,
    installed: OLD_REV,
    serving: { web: OLD_REV, runtimeHost: OLD_REV },
    available: null,
    check: idleCheck(),
    update: idleUpdate(CHECKOUT_STEPS),
    processes: { web: proc("web"), runtimeHost: proc("runtimeHost") },
    busy: null,
    meta: { branch: "main", remote: "/var/tmp/remote.git", checkout: "/var/tmp/checkout", pollMinutes: 60, serverTime: new Date(NOW).toISOString() },
    ...overrides,
  };
}

const available = (): Partial<Snapshot> => ({
  available: NEW_REV,
  check: {
    ...idleCheck(),
    state: "update-available",
    at: AT,
    nextPollAt: NEXT,
    relation: "behind",
    behind: 5,
    delta: {
      commits: [
        { short: "a1b2c3d", subject: "Seat tick: one standing wake card per project" },
        { short: "b2c3d4e", subject: "Say which process serves what" },
      ],
      summary: {
        commitCount: 5,
        entryCount: 2,
        counts: [{ type: "Added", count: 1 }, { type: "Fixed", count: 1 }],
        groups: [
          { type: "Added", items: ["Board placements are stored in `state.sqlite`."], more: 0 },
          { type: "Fixed", items: ["The composer keeps a draft on reconnect."], more: 3 },
        ],
      },
    },
  },
});

/** What a managed install's check selected: by default `NEW`, verified, as the
    branch tip. */
const selection = (overrides: Partial<Extract<NonNullable<Snapshot["managedUpdate"]>, { state: "ready" }>> = {}): NonNullable<Snapshot["managedUpdate"]> =>
  ({ state: "ready", target: NEW_REV, newer: null, delta: available().check!.delta!, behind: 5, ...overrides });
const verified = (): Partial<Snapshot> => ({ ...available(), managedUpdate: selection() });

function steps(states: Step["state"][], extra: Partial<Record<number, Partial<Step>>> = {}): Step[] {
  return pendingSteps(CHECKOUT_STEPS).map((step, index) => ({
    ...step,
    state: states[index] ?? "pending",
    startedAt: states[index] === "running" ? new Date(NOW - 63_000).toISOString() : null,
    durationMs: states[index] === "done" ? 1_200 : states[index] === "failed" ? 63_000 : null,
    tail: states[index] === "pending" ? [] : [`${step.name} output`],
    ...extra[index],
  }));
}

const calls: string[] = [];
const actions = {
  toggleAuto: () => calls.push("toggle-auto"),
  check: () => calls.push("check"),
  update: () => calls.push("update"),
  retry: () => calls.push("retry"),
  updateAgent: () => calls.push("update-agent"),
  restartWeb: () => calls.push("restart-web"),
  armHost: () => calls.push("arm-host"),
  cancelHost: () => calls.push("cancel-host"),
  confirmHost: () => calls.push("confirm-host"),
  toggleLog: (id: string) => calls.push(`toggle:${id}`),
  reload: () => calls.push("reload"),
};

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  host?.remove();
  root = null;
  calls.length = 0;
  setLocale("en");
});

function render(s: Snapshot, state: Partial<ViewState> = {}, live: "sse" | "polling" | "connecting" = "sse"): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  flushSync(() => root!.render(
    <SelfUpdateView
      snapshot={s}
      live={live}
      actions={actions}
      state={{ now: NOW, armed: false, openLogs: new Set(), pending: new Set(), error: null, waitingForWeb: false, reloadTo: null, ...state }}
    />,
  ));
  return host;
}

const text = (element: Element | null) => (element?.textContent ?? "").replace(/\s+/g, " ").trim();
const section = (el: HTMLElement, name: string) => el.querySelector<HTMLElement>(`[data-section="${name}"]`);
const button = (el: HTMLElement, action: string) => el.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);

describe("administrator self-update policy", () => {
  for (const locale of ["en", "uk"] as const) for (const mode of ["managed", "checkout", "package", "unsupported"] as const) {
    test(`policy hides all update actions in ${mode} (${locale})`, () => {
      setLocale(locale);
      const el = render(snapshot({ mode, selfUpdateDisabled: true, ...available(),
        action: { id: "update-first", button: true },
      }));
      expect(el.querySelector("[data-section='updates-disabled']")).not.toBeNull();
      expect(el.querySelectorAll("button").length).toBe(0);
      expect(text(el)).toContain(locale === "uk" ? "Адміністратор вимкнув" : "disabled by the administrator");
      expect(text(el)).toContain(locale === "uk" ? "командний рядок" : "command-line");
    });
  }
});

describe("MCP update failure guidance", () => {
  for (const locale of ["en", "uk"] as const) {
    test.each([
      ["MCP runtime is missing tools: suggest_replies", "installed updater", "Встановлений оновлювач"],
      ["MCP candidate did not register declared tools: new_read. Retrying the same image will not help; choose a corrected release.", "declares MCP tools", "заявляє інструменти MCP"],
      ["MCP candidate is missing deployment contract tools: board_snapshot. Retrying the same image will not help; choose a corrected release.", "required for deployment", "потрібні для розгортання"],
      ["MCP candidate tool catalog is invalid. Retrying the same image will not help; choose a corrected release.", "invalid MCP tool catalog", "некоректний каталог інструментів MCP"],
    ])(`catalog failures explain cause and futile retry in ${locale}: %s`, (reason, en, uk) => {
      setLocale(locale);
      const s = snapshot({ mode: "managed", ...available(), update: {
        ...idleUpdate(MANAGED_STEPS), state: "failed", target: NEW, targetShort: NEW.slice(0, 7),
        startedAt: AT, finishedAt: new Date(NOW).toISOString(),
        steps: pendingSteps(MANAGED_STEPS).map(step => step.name === "health"
          ? { ...step, state: "failed", failure: null, tail: [reason] } : step),
      } });
      const el = render(s);
      expect(text(el.querySelector("[data-cause]"))).toContain(locale === "en" ? en : uk);
      const guidance = text(el.querySelector("[data-retry-guidance]"));
      expect(guidance).toContain(locale === "en" ? "will not help" : "не допоможе");
      expect(button(el, "retry")).toBeNull();
      button(el, "update")!.click();
      expect(calls).toEqual(["update"]);
    });

    test(`a transient MCP failure explains that retry may help in ${locale}`, () => {
      setLocale(locale);
      const el = render(snapshot({ mode: "managed", ...available(), update: {
        ...idleUpdate(MANAGED_STEPS), state: "failed", target: NEW, targetShort: NEW.slice(0, 7), startedAt: AT, finishedAt: new Date(NOW).toISOString(),
        steps: pendingSteps(MANAGED_STEPS).map(step => step.name === "health"
          ? { ...step, state: "failed", failure: null, tail: ["MCP startup timed out"] } : step),
      } }));
      expect(text(el.querySelector("[data-cause]"))).toBe("MCP startup timed out");
      expect(text(el.querySelector("[data-retry-guidance]"))).toContain(locale === "en" ? "may help" : "може допомогти");
    });
  }
});

describe("automatic updates", () => {
  test.each(["en", "uk"] as const)("a candidate retry shows the next check in %s", locale => {
    setLocale(locale);
    const s = snapshot({ mode: "managed" });
    s.auto = { availability: "available", enabled: true, off: null, phase: "idle", target: NEW_REV,
      green: { state: "green" }, blockers: null, waitingSince: null, longWait: false,
      deferred: { at: AT, until: NEXT, reason: "candidate-retry" } };
    expect(text(section(render(s), "auto"))).toContain(locale === "en" ? "Next check at" : "Наступна перевірка о");
  });
  test.each(["en", "uk"] as const)("the expired hold explains admitted launches and retry time in %s", locale => {
    setLocale(locale);
    const s = snapshot();
    s.auto = { availability: "available", enabled: true, off: null, phase: "waiting", target: NEW_REV,
      green: { state: "green" }, blockers: null, waitingSince: AT, longWait: false, drain: null,
      deferred: { at: AT, until: NEXT, reason: "launch-hold-expired" } };
    const copy = text(section(render(s), "auto"));
    expect(copy).toContain(locale === "en" ? "New work can start" : "Нову роботу можна запускати");
    expect(copy).toContain(locale === "en" ? "try again at" : "повторить спробу о");
  });
  test.each(["en", "uk"] as const)("named draining and overrun states in %s", (locale) => {
    setLocale(locale);
    const s = snapshot();
    s.auto = { availability: "available", enabled: true, off: null, phase: "waiting", target: null, green: { state: "green" },
      blockers: { turns: 1, stages: 1, operatorActiveAt: null, busy: true, busyReason: "seat-tick", memoryMb: null, unreadable: null,
        turnList: [{ conversationId: "conversation_worker", engine: "codex", project: "Example", seat: false, stage: null }],
        stageList: [{ pipelineId: "pipeline_example", stageId: "build", task: "Finish the feature", cursor: "running", conversationId: "conversation_builder" }] },
      waitingSince: AT, longWait: true, drain: { state: "draining", at: AT } };
    for (const [state, phrase] of [["draining", locale === "en" ? "Waiting since" : "Очікуємо від"],
      ["overran", locale === "en" ? "waited for 6 h" : "Оновлення очікує вже 6 год"]] as const) {
      s.auto.drain = { state, at: AT };
      const copy = text(section(render(s), "auto"));
      expect(copy).toContain(phrase);
      if (state === "draining") expect(copy).toContain(locale === "en"
        ? "Running work finishes before the update starts." : "Оновлення почнеться після завершення поточної роботи.");
      expect(copy).toContain("build · Finish the feature");
      expect(copy).toContain(locale === "en" ? "Example · Codex agent" : "Example · Агент Codex");
      // Rows that name the work replace the counts of the same work.
      expect(copy).not.toContain(locale === "en" ? "Agent turns running" : "Працюють ходи агентів");
      expect(copy).not.toContain(locale === "en" ? "Pipeline stages running" : "Працюють етапи пайплайна");
      expect(copy).toContain(locale === "en" ? "Orchestrator wake in progress" : "Триває пробудження оркестратора");
      flushSync(() => root!.unmount());
      host?.remove();
    }
  });

  /* What the server really sends: a project key and conversation ids. */
  const KEY = "repo-0f1e2d3c4b5a69788796a5b4c3d2e1f0";
  const productionBlockers = () => ({ turns: 4, stages: 1, operatorActiveAt: null, busy: false, memoryMb: null, unreadable: null,
    stageList: [{ pipelineId: "pipeline_7c1d", stageId: "build", task: "Ship the billing export", cursor: "running", conversationId: "conversation_0d9c3b7e-51a4-4c2e-9f10-6b7a8c9d0e1f" }],
    turnList: [
      { conversationId: "conversation_0d9c3b7e-51a4-4c2e-9f10-6b7a8c9d0e1f", engine: "claude", project: KEY, seat: false, stage: { pipelineId: "pipeline_7c1d", stageId: "build" } },
      { conversationId: "conversation_4f6d2a10-9b7e-4c55-8a31-2f0e6d7c9b12", engine: "claude", project: KEY, seat: false, stage: null },
      { conversationId: "conversation_91a2b3c4-d5e6-4f70-8a9b-0c1d2e3f4a5b", engine: "codex", project: KEY, seat: false, stage: null },
      { conversationId: "conversation_aa11bb22-cc33-4d44-8e55-ff6677889900", engine: "codex", project: KEY, seat: true, stage: null },
    ] });
  const decided = (): Snapshot => {
    const s = snapshot();
    s.auto = { availability: "available", enabled: true, off: null, phase: "waiting", target: NEW_REV, green: { state: "green" },
      blockers: productionBlockers(), waitingSince: AT, longWait: true, drain: { state: "overran", at: AT },
      decision: { id: "drain-current", at: AT, project: KEY, blockers: productionBlockers() } };
    return s;
  };
  const RAW = /repo-[0-9a-f]{16,}|conversation_[0-9a-f-]{8,}|[0-9a-f]{8}-[0-9a-f]{3}/;

  test.each(["en", "uk"] as const)("the work an update interrupts is named in the operator's terms in %s", (locale) => {
    setLocale(locale);
    publishBlockerNames({ projects: { [KEY]: "Billing" }, conversations: { "conversation_4f6d2a10-9b7e-4c55-8a31-2f0e6d7c9b12": "Reconcile the March invoices" } });
    try {
      const card = render(decided()).querySelector("[data-auto-drain-decision]")!;
      const rows = [...card.querySelectorAll("li")].map((row) => text(row));
      // The stage's own turn folds into its stage row: four pieces of work, four rows.
      expect(rows).toEqual(["build · Ship the billing export", "Billing · Reconcile the March invoices",
        locale === "en" ? "Billing · Codex agent" : "Billing · Агент Codex", locale === "en" ? "Billing · orchestrator" : "Billing · оркестратор"]);
      expect(text(card)).not.toMatch(RAW);
      flushSync(() => root!.unmount());
      host?.remove();
      // After «Keep waiting» the dialog's own list names the same work the same way.
      const kept = decided();
      kept.auto!.decision = null;
      kept.auto!.drain = { state: "overran", at: AT, choice: "keep-waiting" };
      const list = [...render(kept).querySelectorAll("[data-auto-blockers] li")].map((row) => text(row));
      expect(list).toEqual(rows);
    } finally { publishBlockerNames({ projects: {}, conversations: {} }); }
  });

  test("a project and a conversation nobody has named yet still show no key and no id", () => {
    const card = render(decided()).querySelector("[data-auto-drain-decision]")!;
    expect([...card.querySelectorAll("li")].map((row) => text(row))).toEqual(["build · Ship the billing export", "Claude agent", "Codex agent", "Orchestrator"]);
    expect(text(card)).not.toMatch(RAW);
  });

  test("a pending decision lists the blocking work once and without counts", () => {
    const el = render(decided());
    expect(el.querySelector("[data-auto-blockers]")).toBeNull();
    const copy = text(section(el, "auto"));
    expect(copy.split("build · Ship the billing export")).toHaveLength(2);
    expect(copy).not.toContain("Agent turns running");
    expect(copy).not.toContain("Pipeline stages running");
    expect(el.querySelector("[data-drain-state]")).toBeNull();
  });

  test.each(["en", "uk"] as const)("an answered overrun says what was chosen and offers no choice in %s", (locale) => {
    setLocale(locale);
    const pending = text(render(decided()).querySelector("[data-auto-drain-decision]"));
    flushSync(() => root!.unmount());
    host?.remove();
    const choice = locale === "en" ? /Deploy now may interrupt|keep waiting lets/ : /Оновлення зараз може перервати|очікування дозволяє/;
    expect(pending).toMatch(choice);
    for (const [chosen, phrase] of [["keep-waiting", locale === "en" ? "You chose to keep waiting" : "Ви обрали чекати далі"],
      ["deploy-now", locale === "en" ? "You chose to deploy now" : "Ви обрали оновити зараз"]] as const) {
      const s = decided();
      s.auto!.decision = null;
      s.auto!.drain = { state: "overran", at: AT, choice: chosen };
      const el = render(s);
      const line = text(el.querySelector(`[data-drain-state="overran"][data-drain-choice="${chosen}"]`));
      expect(line).toContain(phrase);
      expect(pending).not.toContain(line);
      expect(text(section(el, "auto"))).not.toMatch(choice);
      expect(button(el, "deploy-now")).toBeNull();
      expect(button(el, "keep-waiting")).toBeNull();
      flushSync(() => root!.unmount());
      host?.remove();
    }
  });

  test.each(["keep-waiting", "deploy-now"] as const)("the six-hour %s choice posts its identity and broadcasts the accepted snapshot", async (choice) => {
    const s = decided();
    const savedFetch = globalThis.fetch;
    const posted: unknown[] = [];
    let accepted: unknown;
    const observe = (event: Event) => { accepted = (event as CustomEvent).detail; };
    window.addEventListener("llv:auto-drain-decision", observe);
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ...s, auto: { ...s.auto, decision: null } }));
    }) as typeof fetch;
    try {
      const el = render(s);
      expect(text(section(el, "auto"))).not.toContain("Waiting over");
      button(el, choice)!.click();
      await Bun.sleep(0);
      expect(posted).toEqual([{ decisionId: "drain-current", choice }]);
      expect(accepted).toMatchObject({ snapshot: { auto: { decision: null } }, ticket: expect.any(Number) });
    } finally {
      globalThis.fetch = savedFetch;
      window.removeEventListener("llv:auto-drain-decision", observe);
    }
  });

  test("a refused decision takes the snapshot the refusal carries and asks for no retry", async () => {
    const s = decided();
    const current = { ...s, auto: { ...s.auto!, decision: null, drain: { state: "overran" as const, at: AT, choice: "keep-waiting" as const } } };
    const savedFetch = globalThis.fetch;
    // The feed re-renders the surface from the snapshot it is handed.
    const observe = (event: Event) => {
      flushSync(() => root!.unmount());
      host?.remove();
      render((event as CustomEvent<{ snapshot: Snapshot }>).detail.snapshot);
    };
    window.addEventListener("llv:auto-drain-decision", observe);
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "This automatic update decision is no longer pending", code: "auto-switch-superseded", snapshot: current }), { status: 409 })) as unknown as typeof fetch;
    try {
      button(render(s), "keep-waiting")!.click();
      await Bun.sleep(0);
      await Bun.sleep(0);
      expect(host!.querySelector("[data-auto-drain-decision]")).toBeNull();
      expect(text(host)).not.toContain("Try again");
      expect(text(host)).toContain("You chose to keep waiting");
    } finally {
      globalThis.fetch = savedFetch;
      window.removeEventListener("llv:auto-drain-decision", observe);
    }
  });

  test("a decision the network lost keeps the card and asks to try again", async () => {
    const savedFetch = globalThis.fetch;
    globalThis.fetch = (async () => { throw new TypeError("network"); }) as unknown as typeof fetch;
    try {
      const el = render(decided());
      button(el, "deploy-now")!.click();
      await Bun.sleep(0);
      await Bun.sleep(0);
      const card = el.querySelector("[data-auto-drain-decision]");
      expect(text(card?.querySelector('[role="alert"]') ?? null)).toBe("Could not record the decision. Try again.");
      expect(button(el, "deploy-now")?.disabled).toBe(false);
    } finally { globalThis.fetch = savedFetch; }
  });

  /* Audit B15: «Keep waiting» leaves at once; a lost answer brings the card back with the reason. */
  test("Keep waiting takes the card away at once while the answer is held, sends once, and a lost answer brings it back with the reason", async () => {
    const savedFetch = globalThis.fetch;
    const posted: unknown[] = [];
    let fail!: () => void;
    globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)));
      return new Promise<Response>((_resolve, reject) => { fail = () => reject(new TypeError("network")); });
    }) as unknown as typeof fetch;
    try {
      const el = render(decided());
      flushSync(() => button(el, "keep-waiting")!.click());
      expect(el.querySelector("[data-auto-drain-decision]")).toBeNull();
      expect(posted).toEqual([{ decisionId: "drain-current", choice: "keep-waiting" }]);
      fail();
      await Bun.sleep(0);
      await Bun.sleep(0);
      const card = el.querySelector("[data-auto-drain-decision]");
      expect(card).not.toBeNull();
      expect(text(card?.querySelector('[role="alert"]') ?? null)).toBe("Could not record the decision. Try again.");
      expect(posted).toHaveLength(1);
    } finally { globalThis.fetch = savedFetch; resetDrainDecisionsForTests(); }
  });

  test("the switch, blockers, serving revisions and history are visible", () => {
    const s = snapshot();
    s.auto = { availability: "available", enabled: true, off: null, phase: "waiting", target: { sha: "a".repeat(40), short: "aaaaaaa", version: "1", date: "" }, green: { state: "green" },
      blockers: { turns: 2, stages: 1, operatorActiveAt: null, busy: false, memoryMb: null, unreadable: null }, waitingSince: new Date(NOW - 60_000).toISOString(), longWait: false };
    s.history = [{ at: new Date(NOW).toISOString(), by: "auto", kind: "build", target: "a".repeat(40), from: null, outcome: "done" }];
    const el = render(s);
    expect(text(section(el, "auto"))).toContain("Agent turns running: 2");
    expect(text(section(el, "auto"))).toContain("Pipeline stages running: 1");
    expect(text(section(el, "auto"))).toContain("Built aaaaaaa; web serves");
    expect(button(el, "toggle-auto")?.disabled).toBe(false);
    click(button(el, "toggle-auto"));
    expect(calls).toEqual(["toggle-auto"]);
    flushSync(() => root!.unmount());
    host?.remove();
    setLocale("uk");
    const uk = render(s);
    expect(text(section(uk, "auto"))).toContain("Автооновлення");
    expect(text(section(uk, "auto"))).toContain("Працюють ходи агентів: 2");
  });

  test("a switch of automatic updates is listed with who made it and when", () => {
    const s = snapshot();
    s.auto = { availability: "available", enabled: true, off: null, phase: "idle", target: null, green: null, blockers: null, waitingSince: null, longWait: false,
      changedAt: AT, changedBy: { kind: "seat", conversationId: "conversation_seat", via: "mcp" } };
    s.history = [
      { at: AT, by: "seat", kind: "auto-on", target: "", from: null, outcome: "done", writer: { kind: "seat", conversationId: "conversation_seat", via: "mcp" } },
      { at: AT, by: "operator", kind: "auto-off", target: "", from: null, outcome: "done", writer: { kind: "operator", conversationId: null, via: "dialog" } },
    ];
    const rows = [...section(render(s), "auto")!.querySelectorAll("li")].map(text);
    expect(rows).toEqual([`Automatic updates on · by the orchestrator · ${day(AT, "en")} 12:04`, `Automatic updates off · by you · ${day(AT, "en")} 12:04`]);
    flushSync(() => root!.unmount());
    host?.remove();
    setLocale("uk");
    const uk = [...section(render(s), "auto")!.querySelectorAll("li")].map(text);
    expect(uk).toEqual([`Автооновлення увімкнено · оркестратор · ${day(AT, "uk")} 12:04`, `Автооновлення вимкнено · вручну · ${day(AT, "uk")} 12:04`]);
  });

  test.each([
    ["en", "pending", "required-build", "waiting for green checks: required-build", "quiet moment"],
    ["uk", "pending", "required-build", "чекає на зелені перевірки: required-build", "тиху хвилину"],
    ["en", "red", "required-build", "waiting for green checks: required-build", "quiet moment"],
    ["uk", "red", "required-build", "чекає на зелені перевірки: required-build", "тиху хвилину"],
    ["en", "unknown", "GitHub HTTP 503", "waiting for green checks: GitHub HTTP 503", "quiet moment"],
    ["uk", "unknown", "GitHub HTTP 503", "чекає на зелені перевірки: GitHub HTTP 503", "тиху хвилину"],
  ] as const)("%s dialog shows a %s check blocker during a built update wait", (locale, state, detail, expected, staleQuiet) => {
    setLocale(locale);
    const s = snapshot();
    s.auto = { availability: "available", enabled: true, off: null, phase: "not-green", target: rev("a".repeat(40), "1"),
      green: { state, detail }, blockers: { turns: 2, stages: 1, operatorActiveAt: null, busy: false, memoryMb: null, unreadable: null },
      waitingSince: new Date(NOW - 25 * 60 * 60_000).toISOString(), longWait: true };
    const copy = text(section(render(s), "auto"));
    expect(copy).toContain(expected);
    expect(copy).not.toContain(staleQuiet);
    expect(copy).not.toContain(locale === "en" ? "Agent turns running" : "Працюють ходи агентів");
    expect(copy).not.toContain(locale === "en" ? "Waiting over 24 hours" : "Очікування понад 24 години");
  });

  test.each(["en", "uk"] as const)("managed installs offer the auto switch in %s", (locale) => {
    setLocale(locale);
    const s = snapshot();
    s.mode = "managed";
    s.auto = { availability: "available", enabled: false, off: null, phase: "idle", target: null, green: null, blockers: null, waitingSince: null, longWait: false };
    const el = render(s);
    expect(button(el, "toggle-auto")?.disabled).toBe(false);
    expect(text(section(el, "auto"))).toContain(locale === "en" ? "You choose when to deploy" : "обираєте час розгортання");
    expect(text(section(el, "auto"))).not.toContain(locale === "en" ? "uses its deployment flow" : "використовує свій механізм розгортання");
  });

  test("managed auto progress and rollback name the target and reason", () => {
    const s = snapshot();
    s.mode = "managed";
    s.auto = { availability: "available", enabled: true, off: null, phase: "deploying", target: NEW_REV,
      green: { state: "green" }, blockers: null, waitingSince: AT, longWait: false };
    expect(text(section(render(s), "auto"))).toContain(`Deploying ${NEW.slice(0, 7)} automatically`);
    flushSync(() => root!.unmount());
    host?.remove();
    s.auto = { ...s.auto, enabled: false, phase: "idle", off: { at: AT, target: NEW, stage: "deploy", reason: "candidate health failed" } };
    expect(text(section(render(s), "auto"))).toContain(`deployment of ${NEW.slice(0, 7)} failed: candidate health failed`);
  });

  test("an older launcher shows the one-time checkout command in both languages", () => {
    const s = snapshot();
    s.auto = { availability: "launcher-upgrade", enabled: false, off: null, phase: "idle", target: null, green: null, blockers: null, waitingSince: null, longWait: false };
    const en = render(s);
    expect(button(en, "toggle-auto")?.disabled).toBe(true);
    expect(text(section(en, "auto"))).toContain("git checkout <installed-release-sha> -- bin/cli.mjs");
    expect(text(section(en, "auto"))).toContain("git show HEAD:bin/cli.mjs > bin/cli-checkout.mjs");
    expect(text(section(en, "auto"))).toContain("releasePointer");
    expect(text(section(en, "auto"))).toContain("containing the checkout launcher bootstrap");
    expect(text(section(en, "auto"))).toContain("leave checkout HEAD in place");
    flushSync(() => root!.unmount());
    host?.remove();
    setLocale("uk");
    const uk = render(s);
    expect(button(uk, "toggle-auto")?.disabled).toBe(true);
    expect(text(section(uk, "auto"))).toContain("git checkout <sha-встановленого-релізу> -- bin/cli.mjs");
    expect(text(section(uk, "auto"))).toContain("git show HEAD:bin/cli.mjs > bin/cli-checkout.mjs");
    expect(text(section(uk, "auto"))).toContain("releasePointer");
    expect(text(section(uk, "auto"))).toContain("не змінюйте HEAD checkout");
  });

  test("the update card names an automatic build after it finishes", () => {
    const s = snapshot();
    s.update = { ...idleUpdate(), state: "done", target: "a".repeat(40), targetShort: "aaaaaaa", trigger: "auto", finishedAt: new Date(NOW).toISOString() };
    const el = render(s);
    expect(text(section(el, "update"))).toContain("Started automatically.");
  });

  test("a hand-managed checkout at the tracked tip offers a manual rebuild", () => {
    const s = snapshot();
    s.check = { ...s.check, state: "up-to-date", relation: "equal" };
    s.available = null;
    s.auto = { availability: "hand-managed", enabled: true, off: null, phase: "idle", target: null, green: null, blockers: null, waitingSince: null, longWait: false };
    const el = render(s);
    expect(text(section(el, "update"))).toContain("Build this checkout");
    expect(button(el, "update")?.disabled).toBe(false);
  });
});
const click = (element: Element | null) => element!.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event);

describe("check", () => {
  test("not checked yet: the update section asks for a check", () => {
    const el = render(snapshot());
    expect(text(el.querySelector("[data-status]"))).toBe("Not checked yet");
    expect(text(section(el, "update"))).toContain("Run a check to see if an update is available.");
    expect(text(section(el, "header"))).toContain(`Running1.2.2 · 7fb7345`);
    click(button(el, "check"));
    expect(calls).toEqual(["check"]);
  });

  test("checking: the button waits", () => {
    const el = render(snapshot({ check: { ...idleCheck(), state: "checking" } }));
    expect(text(el.querySelector("[data-status]"))).toBe("Checking origin/main…");
    expect(button(el, "check")!.disabled).toBe(true);
  });

  test("up to date says when it looked and when it looks next", () => {
    const el = render(snapshot({ check: { ...idleCheck(), state: "up-to-date", at: AT, nextPollAt: NEXT, relation: "equal" } }));
    expect(text(el.querySelector("[data-status]"))).toBe("Up to date, checked at 12:04 · Next check at 13:04");
    expect(text(section(el, "update"))).toContain("Nothing to build: 7fb7345 is the newest revision of origin/main.");
  });

  test("ahead of the remote is up to date and says by how much", () => {
    const el = render(snapshot({ check: { ...idleCheck(), state: "up-to-date", at: AT, nextPollAt: NEXT, relation: "ahead", ahead: 2 } }));
    expect(text(el.querySelector("[data-status]"))).toContain("Ahead of origin/main by 2 commits");
  });

  test("a failed check shows git's own line and offers a retry", () => {
    const el = render(snapshot({ check: { ...idleCheck(), state: "failed", at: AT, nextPollAt: NEXT, error: "fatal: unable to access 'https://example.invalid/': Could not resolve host" } }));
    expect(text(el.querySelector("[data-status]"))).toContain("Check failed at 12:04");
    expect(text(el.querySelector('[data-error="check"]'))).toContain("Could not resolve host");
    expect(text(button(el, "check"))).toBe("Retry check");
    expect(text(section(el, "update"))).toContain("The last check failed, so there is nothing to build yet.");
  });
});

describe("update available and what changes", () => {
  test("the header, the target, the pending steps and the delta", () => {
    const el = render(snapshot(available()));
    expect(text(el.querySelector("[data-status]"))).toBe("Update available · 5 commits behind origin/main · checked 12:04");
    expect(text(section(el, "header"))).toContain("Available1.2.3 · a1b2c3d");
    const update = section(el, "update")!;
    expect(text(update.querySelector("h2"))).toBe("Update to a1b2c3d (1.2.3)");
    expect(text(update)).toContain("After you confirm, Delegatus builds and applies the update");
    expect([...update.querySelectorAll("[data-step]")].map(text)).toEqual(["Fetch a1b2c3d", "Check out a1b2c3d", "Install dependencies", "Build", "Ready"]);
    const changes = section(el, "changes")!;
    expect(text(changes.querySelector("[data-summary]"))).toBe("5 commits · 2 changelog entries (1 Added, 1 Fixed)");
    expect(changes.querySelector("code")?.textContent).toBe("state.sqlite");
    expect(text(changes)).toContain("+3 more");
    expect([...changes.querySelectorAll("[data-commit]")].map(text)).toEqual(["a1b2c3d", "b2c3d4e"]);
    click(button(el, "update"));
    expect(calls).toEqual(["update"]);
  });
});

/* #2594: the installation answers before the work in progress is read. */
describe("work in progress beside an available update", () => {
  const work = (evidence: Partial<NonNullable<Snapshot["workEvidence"]>>, resumeWork?: Snapshot["resumeWork"]) => snapshot({ ...available(),
    workEvidence: { state: "pending", since: AT, at: null, error: null, phases: null, ...evidence }, ...(resumeWork ? { resumeWork } : {}) });
  const line = (el: HTMLElement) => el.querySelector<HTMLElement>("[data-work]");

  test.each(["en", "uk"] as const)("pending, read and unreadable in %s, and the Update button stays usable", (locale) => {
    setLocale(locale);
    const pending = render(work({}));
    expect(line(pending)?.dataset.work).toBe("pending");
    expect(text(line(pending))).toBe(locale === "en" ? "Reading the work in progress…" : "Читаю роботу, що триває…");
    expect(text(section(pending, "update"))).not.toMatch(/: 0/);
    expect(button(pending, "update")?.disabled).toBe(false);
    root?.unmount(); host?.remove();

    const ready = render(work({ state: "ready", since: null, at: AT }, { turns: 2, stages: 1, turnList: [], stageList: [], unreadable: null }));
    expect(line(ready)?.dataset.work).toBe("ready");
    expect(text(line(ready))).toBe(locale === "en"
      ? "Agent turns running: 2 · Pipeline stages running: 1 · read at 12:04"
      : "Працюють ходи агентів: 2 · Працюють етапи пайплайна: 1 · прочитано о 12:04");
    root?.unmount(); host?.remove();

    const failed = render(work({ state: "unavailable", since: null, at: AT, error: "runtime host is unavailable" }));
    expect(line(failed)?.dataset.work).toBe("unavailable");
    expect(text(line(failed))).toBe(locale === "en" ? "Cannot read agent activity: runtime host is unavailable" : "Не вдалося прочитати активність агентів: runtime host is unavailable");
  });

  test("a reading that stopped at an unreadable journal shows no counts", () => {
    setLocale("en");
    const el = render(work({ state: "ready", since: null, at: AT }, { turns: 0, stages: 0, turnList: [], stageList: [], unreadable: "custody journal unreadable" }));
    expect(line(el)?.dataset.work).toBe("unavailable");
    expect(text(section(el, "update"))).toContain("Cannot read agent activity: custody journal unreadable");
    expect(text(section(el, "update"))).not.toMatch(/running: 0/);
  });

  test("a snapshot read without the work says nothing about it", () => {
    const el = render(snapshot(available()));
    expect(line(el)).toBeNull();
  });
});

describe("changelog items as formatted text", () => {
  const RELEASE = fs.readFileSync(new URL("../../lib/selfUpdate/__fixtures__/changelog-1.4.0.md", import.meta.url), "utf8");
  const BEFORE = RELEASE.replace(/## \[1\.4\.0\][\s\S]*?(?=## \[1\.3\.0\])/, "");
  const withChangelog = (oldText: string, newText: string): Partial<Snapshot> => {
    const base = available();
    return { ...base, check: { ...base.check!, delta: { commits: base.check!.delta!.commits, summary: summarizeDelta(changelogDelta(oldText, newText), 41) } } };
  };
  const entries = (el: HTMLElement) => [...section(el, "changes")!.querySelectorAll<HTMLElement>("li[data-entry]")];
  const toggle = (item: Element) => flushSync(() => click(item.querySelector('[data-action="toggle-entry"]')));
  /** Text outside code spans, where a leftover mark would show. */
  const prose = (element: Element): string[] => {
    const walker = document.createTreeWalker(element, 4);
    const out: string[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) if (!node.parentElement?.closest("code")) out.push(node.textContent ?? "");
    return out;
  };

  test("the 1.4.0 section: bold leads, code and PR links are elements, and no mark is left", () => {
    const el = render(snapshot(withChangelog(BEFORE, RELEASE)));
    const changes = section(el, "changes")!;
    expect(text(changes.querySelector("[data-summary]"))).toBe("41 commits · 32 changelog entries (15 Added, 5 Changed, 10 Fixed, 2 Removed)");
    const MARKS = /\*\*|\[#?\w|\]\(|`|<\w/;
    expect(prose(changes).join("")).not.toMatch(MARKS);
    /* Eight per type, and the rest counted. */
    expect(entries(el)).toHaveLength(8 + 5 + 8 + 2);
    expect([...changes.querySelectorAll("h3 + ul + p")].map(text)).toEqual(["+7 more", "+2 more"]);

    const board = entries(el)[0]!;
    expect(board.getAttribute("data-entry")).toBe("collapsed");
    expect(text(board.querySelector("strong"))).toBe("The phone board is the desktop's kanban.");
    expect(text(board)).toBe("The phone board is the desktop's kanban. More ▸");
    toggle(board);
    expect(board.getAttribute("data-entry")).toBe("open");
    expect(board.querySelector("[aria-expanded]")?.getAttribute("aria-expanded")).toBe("true");
    expect(text(board)).toEndWith("Done opens twenty cards at a time (#2096, #2083). Less ▾");
    expect([...board.querySelectorAll("a")].map((a) => [text(a), a.getAttribute("href"), a.getAttribute("target"), a.getAttribute("rel")])).toEqual([
      ["#2096", "https://github.com/example/delegatus/pull/2096", "_blank", "noopener noreferrer"],
      ["#2083", "https://github.com/example/delegatus/pull/2083", "_blank", "noopener noreferrer"],
    ]);
    toggle(board);
    expect(text(board)).toBe("The phone board is the desktop's kanban. More ▸");

    /* An entry that fits shows whole, its PR link with it. */
    const mandate = entries(el).find((item) => text(item).startsWith("The orchestrator mandate"))!;
    expect(mandate.getAttribute("data-entry")).toBe("whole");
    expect(mandate.querySelector("button")).toBeNull();
    expect(mandate.querySelector("a")?.getAttribute("href")).toBe("https://github.com/example/delegatus/pull/2101");

    for (const item of entries(el)) if (item.getAttribute("data-entry") === "collapsed") toggle(item);
    expect(entries(el).every((item) => item.getAttribute("data-entry") !== "collapsed")).toBe(true);
    expect(prose(changes).join("")).not.toMatch(MARKS);
    /* Every bold lead among the shown entries: 8 Added, 2 Changed, 6 Fixed. */
    expect(changes.querySelectorAll("li > strong:first-child")).toHaveLength(16);
    expect([...changes.querySelectorAll("code")].map(text).slice(0, 6)).toEqual(["I", "create_task", "update_task", "icon", "pipeline_action", "attach-link"]);
    expect(changes.querySelector('a[href="https://lucide.dev"]')?.textContent).toBe("lucide");
  });

  test("a collapsed entry with no bold lead ends on a word, outside every span", () => {
    const item = [
      "- Attention requests, reply suggestions and per-project seat tick settings are",
      "  stored in SQLite (`state.sqlite`, collections `attention`,",
      "  `reply_suggestions` and `seat_tick_settings`) instead of `attention.json`,",
      "  `reply-suggestions.json` and `seat-tick-settings.json`. A write commits only",
      "  the rows it changed ([#1905]).",
      "",
      "[#1905]: https://x.dev/pull/1905",
    ].join("\n");
    const el = render(snapshot(withChangelog("", `## [Unreleased]\n\n### Changed\n\n${item}\n`)));
    expect(text(section(el, "changes"))).toContain("reply_suggestions and… More ▸");
    const entry = entries(el)[0]!;
    expect(text(entry)).toBe("Attention requests, reply suggestions and per-project seat tick settings are stored in SQLite (state.sqlite, collections attention, reply_suggestions and… More ▸");
    expect([...entry.querySelectorAll("code")].map(text)).toEqual(["state.sqlite", "attention", "reply_suggestions"]);
    toggle(entry);
    expect([...entry.querySelectorAll("code")].map(text)).toEqual(["state.sqlite", "attention", "reply_suggestions", "seat_tick_settings", "attention.json", "reply-suggestions.json", "seat-tick-settings.json"]);
    expect(entry.querySelector("a")?.getAttribute("href")).toBe("https://x.dev/pull/1905");
  });

  test("markup the page does not support reads as text, and no HTML from the changelog renders", () => {
    const hostile = [
      "## [Unreleased]", "", "### Added", "",
      "- <img src=x onerror=\"window.pwned=1\"><script>alert(2)</script> Tags drop, <b>text</b> stays",
      "- ~~Struck~~, ![a shot](shot.png), a note[^1], [an unknown ref] and [a script](javascript:alert(1))",
      "- A [link](https://x.dev/a \"title\") and <https://x.dev/b>",
    ].join("\n");
    const el = render(snapshot(withChangelog("", hostile)));
    const changes = section(el, "changes")!;
    expect(text(changes)).not.toMatch(/<\w|~~|!\[|\[\^|\]\(/);
    expect(changes.querySelector("img, script, iframe, b, [onerror]")).toBeNull();
    expect(entries(el).map(text)).toEqual([
      "alert(2) Tags drop, text stays",
      "Struck, a shot, a note, an unknown ref and a script",
      "A link and https://x.dev/b",
    ]);
    expect([...changes.querySelectorAll("ul a")].map((a) => a.getAttribute("href"))).toEqual(["https://x.dev/a", "https://x.dev/b"]);
  });

  test("the expand speaks the operator's language", () => {
    setLocale("uk");
    const el = render(snapshot(withChangelog(BEFORE, RELEASE)));
    const board = entries(el)[0]!;
    expect(text(board.querySelector("button"))).toBe("Докладніше ▸");
    toggle(board);
    expect(text(board.querySelector("button"))).toBe("Згорнути ▾");
  });
});

describe("a running update", () => {
  test("says which step of five and ticks the running one; nothing else can start", () => {
    const el = render(snapshot({
      ...available(),
      busy: "update",
      update: { ...idleUpdate(CHECKOUT_STEPS), state: "running", target: NEW, targetShort: "a1b2c3d", targetVersion: "1.2.3", startedAt: new Date(NOW - 70_000).toISOString(), steps: steps(["done", "done", "done", "running"]) },
    }));
    const update = section(el, "update")!;
    expect(update.getAttribute("data-update")).toBe("running");
    expect(text(update)).toContain("Updating… step 4 of 5");
    expect(text(update.querySelector('[data-step="build"]'))).toContain("Build · 1 m 03 s");
    expect(update.querySelector('[data-step="build"] [data-icon="running"]')).not.toBeNull();
    expect(button(el, "check")!.disabled).toBe(true);
    expect(button(el, "check")!.title).toBe("Update in progress");
    expect(button(el, "restart-web")!.disabled).toBe(true);
    expect(button(el, "arm-host")!.disabled).toBe(true);
    /* The build is not published yet: no process is told it serves an old release. */
    expect(el.querySelector("[data-stale]")).toBeNull();
  });
});

describe("a failed update", () => {
  test("a moved remote offers a new check, then the checked commit beside its changelog", () => {
    const moved = steps(["failed"], { 0: { failure: { kind: "remote-moved", expected: "a1b2c3d", fetched: "f7e6ce4" } } });
    const failed = { ...idleUpdate(CHECKOUT_STEPS), state: "failed" as const, target: NEW, targetShort: NEW.slice(0, 7), steps: moved };
    let el = render(snapshot({ ...available(), update: failed }));
    expect(section(el, "update")?.getAttribute("data-update")).toBe("failed");
    expect(button(el, "retry")).toBeNull();
    expect(text(button(el, "check-failed"))).toBe("Check again");
    click(button(el, "check-failed"));
    expect(calls).toEqual(["check"]);

    flushSync(() => root!.unmount());
    el = render(snapshot({ ...available(), check: { ...available().check!, state: "checking" }, update: failed }));
    expect(button(el, "check-failed")?.disabled).toBe(true);

    flushSync(() => root!.unmount());
    const newer = rev("f7e6ce4".padEnd(40, "1"), "1.2.4");
    el = render(snapshot({ ...available(), available: newer, update: failed }));
    expect(section(el, "update")?.getAttribute("data-update")).toBe("failed");
    expect(text(button(el, "update-checked"))).toBe("Update to checked f7e6ce4");
    expect(text(section(el, "changes"))).toContain("Board placements are stored");
    click(button(el, "update-checked"));
    expect(calls).toEqual(["check", "update"]);

    flushSync(() => root!.unmount());
    setLocale("uk");
    el = render(snapshot({ ...available(), available: newer, update: failed }));
    expect(text(button(el, "update-checked"))).toBe("Оновити до перевіреної версії f7e6ce4");
  });

  test("a failed build can retry its target or update to a newer checked commit", () => {
    const failed = steps(["done", "done", "done", "failed"], { 3: { failure: { kind: "exit", code: 1 } } });
    const newer = rev("f7e6ce4".padEnd(40, "1"), "1.2.4");
    const el = render(snapshot({ ...available(), available: newer, update: { ...idleUpdate(CHECKOUT_STEPS), state: "failed", target: NEW, targetShort: NEW.slice(0, 7), steps: failed } }));
    expect(section(el, "update")?.getAttribute("data-update")).toBe("failed");
    expect(text(button(el, "retry"))).toBe("Retry from build");
    expect(text(button(el, "update-checked"))).toBe("Update to checked f7e6ce4");
    click(button(el, "retry"));
    click(button(el, "update-checked"));
    expect(calls).toEqual(["retry", "update"]);
  });

  test("names the step, keeps the processes untouched, shows the error line and wraps the log", () => {
    const failedSteps = steps(["done", "done", "done", "failed"], { 3: { exitCode: 1, tail: ["Creating an optimized production build", "error: Type error: nope"] } });
    const el = render(snapshot({
      ...available(),
      update: { ...idleUpdate(CHECKOUT_STEPS), state: "failed", target: NEW, targetShort: "a1b2c3d", targetVersion: "1.2.3", startedAt: new Date(NOW - 70_000).toISOString(), finishedAt: new Date(NOW - 7_000).toISOString(), steps: failedSteps },
    }), { openLogs: new Set(["step-build"]) });
    const update = section(el, "update")!;
    expect(text(update.querySelector('[data-outcome="failed"]'))).toContain("Update stopped at build after 1 m 03 s. The running processes were not touched; the build happens in its own release directory.");
    expect(text(update.querySelector("[data-cause]"))).toBe("error: Type error: nope");
    expect(text(button(el, "retry"))).toBe("Retry from build");
    expect(text(update.querySelector('[data-step="build"]'))).toContain("Build · 1 m 03 s · exit 1");
    const log = update.querySelector('[data-log="step-build"]')!;
    expect(log.className).toContain("whitespace-pre-wrap");
    expect(update.querySelector('a[href="/api/self-update/steps/build/log"]')).not.toBeNull();
  });
});

describe("done: counted per process, only once healthy on the build", () => {
  const done = (web: Partial<ProcessView>, host: Partial<ProcessView>, busy: Snapshot["busy"] = null) => snapshot({
    installed: NEW_REV,
    serving: { web: web.revision === "a1b2c3d" ? NEW_REV : OLD_REV, runtimeHost: host.revision === "a1b2c3d" ? NEW_REV : OLD_REV },
    check: { ...idleCheck(), state: "up-to-date", at: AT, nextPollAt: NEXT, relation: "equal" },
    busy,
    update: { ...idleUpdate(CHECKOUT_STEPS), state: "done", target: NEW, targetShort: "a1b2c3d", targetVersion: "1.2.3", startedAt: new Date(NOW - 252_000).toISOString(), finishedAt: new Date(NOW).toISOString(), steps: steps(["done", "done", "done", "done", "done"]) },
    processes: { web: proc("web", web), runtimeHost: proc("runtimeHost", host) },
  });

  test("built and not running yet: the header stays amber and each process says it serves the old release", () => {
    const el = render(done({}, {}));
    expect(text(el.querySelector('[data-outcome="done"]'))).toBe("Built a1b2c3d in 4 m 12 s. The installation apply is pending verification of the launcher, web and runtime host.");
    expect(text(el.querySelector("[data-status]"))).toBe("a1b2c3d is built · the installation apply is pending verification · checked 12:04");
    expect(text(section(el, "header"))).toContain("Built1.2.3 · a1b2c3d");
    expect([...el.querySelectorAll("[data-stale]")].map(text)).toEqual([
      "Serves 7fb7345; a1b2c3d is built. Apply the whole installation together.",
      "Serves 7fb7345; a1b2c3d is built. Apply the whole installation together.",
    ]);
  });

  test("web restarted onto it: web runs it, the runtime host is next", () => {
    const el = render(done({ revision: "a1b2c3d" }, {}));
    expect(text(el.querySelector('[data-outcome="done"]'))).toContain("The installation apply is pending verification of the launcher, web and runtime host.");
    expect(text(el.querySelector("[data-status]"))).toBe("a1b2c3d is built · the installation apply is pending verification · checked 12:04");
    expect(text(section(el, "header"))).toContain("Web runs1.2.3 · a1b2c3d");
    expect(text(section(el, "header"))).toContain("Runtime host runs1.2.2 · 7fb7345");
  });

  test("a web process still starting on the build does not count yet", () => {
    const el = render(done({ revision: "a1b2c3d", state: "starting" }, {}, "restart-web"));
    expect(text(el.querySelector('[data-outcome="done"]'))).toContain("The installation apply is pending verification");
  });

  test("both on it: done, and the header is green", () => {
    const el = render(done({ revision: "a1b2c3d" }, { revision: "a1b2c3d" }));
    expect(text(el.querySelector('[data-outcome="done"]'))).toContain("Web and the runtime host now run it.");
    expect(text(el.querySelector("[data-status]"))).toBe("Up to date, checked at 12:04 · Next check at 13:04");
    expect(el.querySelector("[data-stale]")).toBeNull();
  });
});

describe("process blocks", () => {
  test("healthy: PID, port or socket, uptime and the last health read", () => {
    const el = render(snapshot());
    /* The separators are drawn between the facts (spaced by margin). */
    expect(text(section(el, "web"))).toContain("PID 48213·port 45123");
    expect(text(section(el, "web"))).toContain("up 2 h 14 m·checked 12:04:31");
    expect(text(section(el, "host"))).toContain("PID 48190·runtime-host.sock");
    expect(text(section(el, "host"))).toContain("Restarting the runtime host briefly pauses message delivery. Agents keep running.");
    expect(text(section(el, "web"))).toContain("Restarting web ends agent turns in progress.");
    expect(section(el, "web")!.querySelector("[data-badge]")!.getAttribute("data-badge")).toBe("healthy");
    click(button(el, "restart-web"));
    click(button(el, "arm-host"));
    expect(calls).toEqual(["restart-web", "arm-host"]);
  });

  test("the runtime host restart asks first, inline", () => {
    const el = render(snapshot(), { armed: true });
    const confirm = el.querySelector('[data-confirm][role="alertdialog"]')!;
    expect(text(confirm)).toContain("Message delivery pauses for a few seconds while the runtime host restarts. Agents keep running.");
    expect(button(el, "arm-host")).toBeNull();
    click(button(el, "confirm-host"));
    click(button(el, "cancel-host"));
    expect(calls).toEqual(["confirm-host", "cancel-host"]);
  });

  test("stopping, starting, failed and stopped each say what happens", () => {
    let el = render(snapshot({ busy: "restart-runtime-host", processes: { web: proc("web", { state: "stopping" }), runtimeHost: proc("runtimeHost", { state: "stopping" }) } }));
    expect(text(section(el, "web"))).toContain("Stopping PID 48213…");
    expect(text(section(el, "host"))).toContain("Stopping PID 48190… agents are being dropped");
    flushSync(() => root!.unmount());
    el = render(snapshot({ processes: { web: proc("web", { state: "starting" }), runtimeHost: proc("runtimeHost", { state: "starting" }) } }));
    expect(text(section(el, "web"))).toContain("Starting on port 45123… waiting for HTTP 200");
    expect(text(section(el, "host"))).toContain("Starting… waiting for the socket and the fence");
    flushSync(() => root!.unmount());
    el = render(snapshot({ processes: {
      web: proc("web", { state: "failed", error: { kind: "exit", code: 1, signal: null, afterMs: 800 } }),
      runtimeHost: proc("runtimeHost", { state: "stopped", pid: null, startedAt: null, revision: null }),
    } }));
    expect(text(section(el, "web")!.querySelector('[data-error="process"]'))).toBe("Exited with code 1 after 0.8 s");
    expect(text(section(el, "host"))).toContain("Not running");
    /* A stopped host supervises nobody: starting it asks nothing. */
    expect(text(button(el, "start-host"))).toBe("Start runtime host");
    click(button(el, "start-host"));
    expect(calls).toEqual(["confirm-host"]);
  });

  test("a release that did not start says so, and that the previous one runs again", () => {
    const el = render(snapshot({ processes: { web: proc("web", { error: { kind: "fell-back", revision: "a1b2c3d", detail: "exited before it answered (exit code 3)" } }), runtimeHost: proc("runtimeHost") } }));
    expect(text(section(el, "web")!.querySelector('[data-error="process"]'))).toBe("a1b2c3d did not start, so the previous release runs again: exited before it answered (exit code 3)");
  });
});

describe("managed install", () => {
  const managed = (overrides: Partial<Snapshot>) => snapshot({ mode: "managed", meta: { ...snapshot().meta, checkout: null }, update: idleUpdate(MANAGED_STEPS), ...overrides });

  test("an update is a deployment, and restarts come with it", () => {
    const el = render(managed(verified()));
    expect(text(section(el, "update"))).toContain("This deploys the new version: the runtime host builds an image, switches web to it once it passes a health check, then hands itself over to its new generation.");
    expect([...section(el, "update")!.querySelectorAll("[data-step]")].map(text)).toEqual(["Resolve a1b2c3d", "Build image", "Start candidate", "Health check", "Switch web", "Hand over runtime host"]);
    expect(button(el, "restart-web")).toBeNull();
    expect(button(el, "arm-host")).toBeNull();
    expect(text(section(el, "host"))).toContain("A deployment ends by handing the runtime host over to its new generation.");
    expect(text(el.querySelector("footer"))).toContain("Managed install");
  });

  test("while web switches and the host hands over, each block says so", () => {
    const running = (index: number) => MANAGED_STEPS.map((name, at) => ({ ...pendingSteps(MANAGED_STEPS)[at]!, state: at < index ? "done" as const : at === index ? "running" as const : "pending" as const }));
    let el = render(managed({ busy: "update", processes: { web: proc("web", { state: "starting" }), runtimeHost: proc("runtimeHost") }, update: { ...idleUpdate(MANAGED_STEPS), state: "running", target: NEW, targetShort: "a1b2c3d", steps: running(4), startedAt: new Date(NOW - 60_000).toISOString() } }));
    expect(text(section(el, "web"))).toContain("Switching to a1b2c3d… waiting for its health check");
    flushSync(() => root!.unmount());
    el = render(managed({ busy: "update", processes: { web: proc("web"), runtimeHost: proc("runtimeHost", { state: "starting" }) }, update: { ...idleUpdate(MANAGED_STEPS), state: "running", target: NEW, targetShort: "a1b2c3d", steps: running(5), startedAt: new Date(NOW - 60_000).toISOString() } }));
    expect(text(section(el, "host"))).toContain("Handing over to a1b2c3d… waiting for the successor");
  });

  test("a rolled-back deployment says the previous release serves again, and offers Update", () => {
    const failedAt = MANAGED_STEPS.map((name, at) => ({ ...pendingSteps(MANAGED_STEPS)[at]!, state: at < 3 ? "done" as const : at === 3 ? "failed" as const : "pending" as const, tail: at === 3 ? ["candidate health gate failed: GET / answered 500"] : [] }));
    const el = render(managed({ ...verified(), update: { ...idleUpdate(MANAGED_STEPS), state: "failed", rolledBack: true, target: NEW, targetShort: "a1b2c3d", steps: failedAt, startedAt: new Date(NOW - 90_000).toISOString(), finishedAt: new Date(NOW).toISOString() } }));
    expect(text(el.querySelector('[data-outcome="failed"]'))).toContain("Deployment stopped at health check after 1 m 30 s. Rollback completed; current component revisions are shown above.");
    expect(button(el, "retry")).toBeNull();
    expect(text(button(el, "update"))).toBe("Update");
  });

  test.each(["en", "uk"] as const)("a newer external success keeps the failed attempt and both serving identities (%s)", locale => {
    setLocale(locale);
    const previousAttempt = { ...idleUpdate(MANAGED_STEPS), state: "failed" as const, target: OLD, targetShort: OLD.slice(0, 7),
      steps: pendingSteps(MANAGED_STEPS).map(step => step.name === "health" ? { ...step, state: "failed" as const, failure: { kind: "error" as const, text: "First boot loop gate refused" } } : step) };
    const el = render(managed({ serving: { web: NEW_REV, runtimeHost: null },
      previousAttempt, update: { ...idleUpdate(MANAGED_STEPS), state: "done", target: NEW, targetShort: NEW.slice(0, 7) } }));
    expect(text(section(el, "previous-attempt"))).toContain(OLD.slice(0, 7));
    expect(text(section(el, "previous-attempt"))).toContain("First boot loop gate refused");
    expect(text(section(el, "header"))).toContain(NEW.slice(0, 7));
    expect(text(section(el, "header"))).toContain(locale === "uk" ? "ревізія невідома" : "unknown revision");
    expect(text(section(el, "header"))).not.toContain(locale === "uk" ? "Runtime host працює на" : "Runtime host runs");
    expect(button(el, "retry")).toBeNull();
  });

  test.each(["en", "uk"] as const)("a completed deployment leaves an unknown host revision unconfirmed (%s)", locale => {
    setLocale(locale);
    const el = render(managed({ installed: NEW_REV, serving: { web: NEW_REV, runtimeHost: null },
      processes: { web: proc("web", { revision: NEW.slice(0, 7) }), runtimeHost: proc("runtimeHost", { state: "failed", revision: null }) },
      update: { ...idleUpdate(MANAGED_STEPS), state: "done", target: NEW, targetShort: NEW.slice(0, 7) } }));
    expect(text(el.querySelector('[data-outcome="done"]'))).toContain(locale === "uk"
      ? "Поточні ревізії компонентів показано вище." : "current component revisions are shown above.");
    expect(text(el.querySelector('[data-outcome="done"]'))).not.toContain(locale === "uk"
      ? "Тепер на ній працюють і веб, і runtime host." : "Web and the runtime host now run it.");
  });

  test("pending rollback retains its failed target beside a newer check", () => {
    const newer = rev("f7e6ce4".padEnd(40, "1"), "1.2.4");
    const el = render(managed({ ...available(), available: newer, managedUpdate: selection({ target: newer }), busy: "update", update: { ...idleUpdate(MANAGED_STEPS), state: "failed",
      rollback: "running", target: NEW, targetShort: NEW.slice(0, 7),
      steps: pendingSteps(MANAGED_STEPS).map(step => step.name === "health" ? { ...step, state: "failed", failure: { kind: "error", text: "adoption timed out" } } : step) } }));
    expect(text(section(el, "update"))).toContain(NEW.slice(0, 7));
    expect(text(section(el, "update"))).toContain("adoption timed out");
    expect(text(el.querySelector('[data-outcome="failed"]'))).toContain("Rollback is in progress");
    expect(text(el.querySelector('[data-outcome="failed"]'))).not.toContain("previous release serves again");
    expect(text(section(el, "update")!.querySelector("[data-selection]"))).toContain(newer.short);
    expect(button(el, "update")!.disabled).toBe(true);
  });

  test("done means both processes run it", () => {
    const el = render(managed({
      installed: NEW_REV,
      serving: { web: NEW_REV, runtimeHost: NEW_REV },
      check: { ...idleCheck(), state: "up-to-date", at: AT, nextPollAt: NEXT, relation: "equal" },
      processes: { web: proc("web", { revision: "a1b2c3d" }), runtimeHost: proc("runtimeHost", { revision: "a1b2c3d" }) },
      update: { ...idleUpdate(MANAGED_STEPS), state: "done", target: NEW, targetShort: "a1b2c3d", steps: MANAGED_STEPS.map((name, at) => ({ ...pendingSteps(MANAGED_STEPS)[at]!, state: "done" as const })), startedAt: new Date(NOW - 300_000).toISOString(), finishedAt: new Date(NOW).toISOString() },
    }));
    expect(text(el.querySelector('[data-outcome="done"]'))).toBe("Deployed a1b2c3d in 5 m 00 s. Web and the runtime host now run it.");
  });
});

/* docs/design/update-newest-verified-agent-fallback.md: Update installs the
   newest revision that passed every check, and a failed update can be handed
   to an agent. */
describe("managed install: the newest verified revision", () => {
  const managed = (overrides: Partial<Snapshot>) => snapshot({ mode: "managed", meta: { ...snapshot().meta, checkout: null }, update: idleUpdate(MANAGED_STEPS), ...overrides });
  const TIP = rev("f7e6ce4".padEnd(40, "1"), "1.2.4");
  const compared = (state: Partial<Snapshot>) => managed({ ...available(), available: TIP, ...state });
  const none = (state: "measuring" | "none" | "up-to-date", detail?: string): NonNullable<Snapshot["managedUpdate"]> => ({ state, ...(detail ? { detail } : {}), delta: null, behind: 0 });
  const words = {
    en: { status: "Verified update available · 5 commits · checked 12:04", newer: "f7e6ce4 is newer and still being checked. The version above passed all checks.",
      failedNewer: "f7e6ce4 is newer and failed its checks. The version above passed all checks.", title: "Update to a1b2c3d (1.2.3)",
      measuring: "Update appears here once a newer version passes all checks.", measuringStatus: "A newer version is still being checked · checked 12:04",
      none: "No newer version can be installed.", noneStatus: "No newer version passed the checks · checked 12:04",
      unavailable: "Delegatus could not read the data it compares versions with.", github: "The check results could not be read from GitHub.", next: "Next check at 13:04",
      upToDate: "The next version appears here once it passes all checks.", upToDateStatus: "Up to date, checked at 12:04 · Next check at 13:04",
      failedTitle: "Update to f7e6ce4 failed", heldTitle: "Earlier request did not run",
      held: "The request to install f7e6ce4 (1.2.4) stopped while that version was still being checked. It will not start on its own.",
      installs: "Update installs a1b2c3d (1.2.3), the newest version that passed all checks.", start: "Let an agent update", open: "Open the agent",
      note: "asks you before every step", liveNote: "An agent is working on this update." },
    uk: { status: "Є перевірене оновлення · 5 комітів · перевірено о 12:04", newer: "f7e6ce4 новіша й ще перевіряється. Версія вище пройшла всі перевірки.",
      failedNewer: "f7e6ce4 новіша, але не пройшла перевірок. Версія вище пройшла всі перевірки.", title: "Оновити до a1b2c3d (1.2.3)",
      measuring: "Оновлення з’явиться тут, щойно новіша версія пройде всі перевірки.", measuringStatus: "Новіша версія ще перевіряється · перевірено о 12:04",
      none: "Жодну новішу версію не можна встановити.", noneStatus: "Жодна новіша версія не пройшла перевірок · перевірено о 12:04",
      unavailable: "Delegatus не зміг прочитати дані, за якими порівнює версії.", github: "Не вдалося отримати результати перевірок із GitHub.", next: "Наступна перевірка о 13:04",
      upToDate: "Наступна версія з’явиться тут, щойно пройде всі перевірки.", upToDateStatus: "Актуальна версія, перевірено о 12:04 · Наступна перевірка о 13:04",
      failedTitle: "Оновлення до f7e6ce4 не вдалося", heldTitle: "Попередній запит не виконано",
      held: "Запит на встановлення f7e6ce4 (1.2.4) зупинився, поки ця версія ще перевірялася. Сам він не запуститься.",
      installs: "«Оновити» встановить a1b2c3d (1.2.3) — найновішу версію, що пройшла всі перевірки.", start: "Доручити оновлення агенту", open: "Відкрити агента",
      note: "він питає вас", liveNote: "Агент працює над цим оновленням." },
  } as const;

  /** The card's buttons in order, each with whether it is drawn as the primary one. */
  const row = (el: HTMLElement) => [...section(el, "update")!.querySelectorAll<HTMLButtonElement>('button[data-action]:not([data-action="toggle-log"])')]
    .map((node) => [node.getAttribute("data-action"), node.className.includes("bg-brand")]);

  test.each(["en", "uk"] as const)("%s: offers the verified revision, and names the newer tip as no error", (locale) => {
    setLocale(locale);
    const copy = words[locale];
    for (const [state, line] of [["measuring", copy.newer], ["failed", copy.failedNewer]] as const) {
      const el = render(compared({ managedUpdate: selection({ newer: { revision: TIP, state } }) }));
      const update = section(el, "update")!;
      expect(text(update.querySelector("h2"))).toBe(copy.title);
      expect(text(update.querySelector("[data-newer]"))).toBe(line);
      expect(update.querySelector('[data-outcome="failed"], [data-error]')).toBeNull();
      expect(text(el.querySelector("[data-status]"))).toBe(copy.status);
      /* The header advertises the verified revision, never the tip. */
      expect(text(section(el, "header"))).toContain("a1b2c3d");
      expect(text(section(el, "header"))).not.toContain("f7e6ce4");
      expect(text(section(el, "changes"))).toContain("Board placements are stored");
      expect(button(el, "update")!.disabled).toBe(false);
      flushSync(() => root!.unmount());
      host?.remove();
    }
  });

  test.each(["en", "uk"] as const)("%s: a tip still being measured is stated neutrally and offers nothing", (locale) => {
    setLocale(locale);
    const el = render(compared({ managedUpdate: none("measuring") }));
    expect(text(section(el, "update")!.querySelector("[data-selection='measuring']"))).toBe(words[locale].measuring);
    expect(text(el.querySelector("[data-status]"))).toStartWith(words[locale].measuringStatus);
    expect(el.querySelector('[data-icon="failed"], [data-error], [data-section="changes"]')).toBeNull();
    expect(button(el, "update")).toBeNull();
    expect(button(el, "update-agent")).toBeNull();
    expect(text(section(el, "header"))).not.toContain("f7e6ce4");
  });

  test.each(["en", "uk"] as const)("%s: nothing verified is a warning, with the server's own words behind the log toggle", (locale) => {
    setLocale(locale);
    const s = compared({ managedUpdate: none("none", "typecheck failed") });
    const el = render(s);
    const block = section(el, "update")!.querySelector("[data-selection='none']")!;
    expect(text(block)).toContain(words[locale].none);
    expect(text(block)).not.toContain("typecheck failed");
    click(block.querySelector("[data-action='toggle-log']"));
    expect(calls).toEqual(["toggle:selection"]);
    expect(text(el.querySelector("[data-status]"))).toStartWith(words[locale].noneStatus);
    expect(section(el, "update")!.className).toContain("--color-warning");
    expect(button(el, "update")).toBeNull();
    flushSync(() => root!.unmount());
    host?.remove();
    expect(text(render(s, { openLogs: new Set(["selection"]) }).querySelector("[data-selection-detail]"))).toBe("typecheck failed");
  });

  test.each(["en", "uk"] as const)("%s: unreadable evidence says why and when it looks again", (locale) => {
    setLocale(locale);
    const el = render(compared({ managedUpdate: { state: "unavailable", detail: "API rate limit exceeded", delta: null, behind: 0 } }));
    const block = section(el, "update")!.querySelector("[data-selection='unavailable']")!;
    expect(text(block)).toContain(words[locale].unavailable);
    expect(text(block)).not.toContain("API rate limit exceeded");
    expect(text(block)).toContain(words[locale].next);
    expect(button(el, "update")).toBeNull();
    flushSync(() => root!.unmount());
    host?.remove();
    /* A reset later than the schedule is when a check can next succeed. */
    const later = render(compared({ managedUpdate: { state: "unavailable", source: "github", detail: "API rate limit exceeded", nextAt: new Date(2026, 8, 22, 14, 30).toISOString(), delta: null, behind: 0 } }), { openLogs: new Set(["selection"]) });
    const github = later.querySelector("[data-selection='unavailable']")!;
    expect(text(github)).toContain(words[locale].github);
    expect(text(github)).toContain("14:30");
    expect(text(github.querySelector("[data-selection-detail]"))).toBe("API rate limit exceeded");
  });

  test.each(["en", "uk"] as const)("%s: nothing newer is said once, and the card says what comes next", (locale) => {
    setLocale(locale);
    const el = render(managed({ check: { ...idleCheck(), state: "up-to-date", at: AT, nextPollAt: NEXT, relation: "equal" }, managedUpdate: none("up-to-date") }));
    expect(text(el.querySelector("[data-status]"))).toBe(words[locale].upToDateStatus);
    expect(text(section(el, "update")!.querySelector("[data-selection='up-to-date']"))).toBe(words[locale].upToDate);
    expect(button(el, "update")).toBeNull();
  });

  test("a managed tip with no selection yet offers nothing and claims no update", () => {
    const el = render(compared({}));
    expect(text(section(el, "update"))).toContain("Run a check to see if an update is available.");
    expect(text(el.querySelector("[data-status]"))).toBe("Not checked yet");
    expect(button(el, "update")).toBeNull();
  });

  test("while a check runs the last selection is not offered", () => {
    const el = render(managed({ ...available(), check: { ...available().check!, state: "checking" }, managedUpdate: selection() }));
    expect(button(el, "update")).toBeNull();
    expect(text(section(el, "update"))).toContain("Checking origin/main…");
  });

  const failedUpdate = (reason: string) => ({ ...idleUpdate(MANAGED_STEPS), state: "failed" as const, target: TIP.sha, targetShort: TIP.short, deploymentId: "deploy_fixture",
    startedAt: new Date(NOW - 90_000).toISOString(), finishedAt: new Date(NOW).toISOString(),
    steps: pendingSteps(MANAGED_STEPS).map(step => step.name === "health" ? { ...step, state: "failed" as const, tail: [reason] } : step) });

  test.each(["en", "uk"] as const)("%s: a failure gives its reason, Update and the agent button, and a live agent is opened", (locale) => {
    setLocale(locale);
    const copy = words[locale];
    let el = render(compared({ managedUpdate: selection(), update: failedUpdate("Candidate readiness timed out"), updateAgent: { updateId: "deploy_fixture", live: false } }));
    const update = section(el, "update")!;
    expect(text(update.querySelector("h2"))).toBe(copy.failedTitle);
    expect(text(update.querySelector("[data-cause]"))).toBe("Candidate readiness timed out");
    expect(text(update.querySelector("[data-selection='ready']"))).toBe(copy.installs);
    /* What Update installs is said before the buttons. */
    expect(update.querySelector("[data-selection='ready']")!.compareDocumentPosition(button(el, "update")!) & 4).toBe(4);
    expect(row(el)).toEqual([["update", true], ["update-agent", false]]);
    expect(text(update.querySelector("[data-agent='offered']"))).toContain(copy.note);
    expect(text(button(el, "update-agent"))).toBe(copy.start);
    expect(button(el, "retry")).toBeNull();
    expect(button(el, "update-checked")).toBeNull();
    click(button(el, "update"));
    click(button(el, "update-agent"));
    expect(calls).toEqual(["update", "update-agent"]);

    flushSync(() => root!.unmount());
    host?.remove();
    el = render(compared({ managedUpdate: selection(), update: failedUpdate("Candidate readiness timed out"), updateAgent: { updateId: "deploy_fixture", live: true, conversationId: "conversation_agent" } }));
    expect(text(button(el, "update-agent"))).toBe(copy.open);
    expect(text(section(el, "update")!.querySelector("[data-agent='live']"))).toContain(copy.liveNote);
    /* With the agent at work, opening it is the primary action. */
    expect(row(el)).toEqual([["update-agent", true], ["update", false]]);
  });

  test("the agent request disables every action on the failed card", () => {
    const el = render(compared({ managedUpdate: selection(), update: failedUpdate("x"), updateAgent: { updateId: "deploy_fixture", live: false } }), { pending: new Set(["agent"]) });
    expect(button(el, "update")!.disabled).toBe(true);
    expect(button(el, "update-agent")!.disabled).toBe(true);
  });

  test("a failed revision that Update would install again is not named a second time", () => {
    const el = render(compared({ managedUpdate: selection(), update: { ...failedUpdate("x"), target: NEW, targetShort: NEW.slice(0, 7) } }));
    expect(section(el, "update")!.querySelector("[data-selection]")).toBeNull();
    expect(button(el, "update")).not.toBeNull();
  });

  test("a failure while nothing is verified keeps the agent button and offers no Update", () => {
    const el = render(compared({ managedUpdate: none("measuring"), update: failedUpdate("x"), updateAgent: { updateId: "deploy_fixture", live: false } }));
    expect(button(el, "update")).toBeNull();
    expect(button(el, "update-agent")).not.toBeNull();
    expect(text(section(el, "update")!.querySelector("[data-selection='measuring']"))).toBe(words.en.measuring);
  });

  /* An explicit request earlier code left behind: refused while its artifact
     was still being measured, with a retry time the panel no longer shows. */
  const heldUpdate = () => ({ ...failedUpdate("candidate artifact evidence is pending"), targetVersion: TIP.version, retryReason: "artifact-evidence" as const });

  test.each(["en", "uk"] as const)("%s: an old request that never ran is told apart from what Update installs", locale => {
    setLocale(locale);
    const copy = words[locale];
    const el = render(compared({ managedUpdate: selection(), update: heldUpdate(), updateAgent: { updateId: "deploy_fixture", live: false } }));
    const update = section(el, "update")!;
    expect(update.getAttribute("data-update")).toBe("held");
    expect(text(update.querySelector("h2"))).toBe(copy.heldTitle);
    expect(text(update.querySelector("[data-held]"))).toBe(copy.held);
    expect(text(update.querySelector("[data-selection='ready']"))).toBe(copy.installs);
    expect(update.querySelector("[data-outcome='failed'], [data-cause], [data-error]")).toBeNull();
    expect(row(el)).toEqual([["update", true]]);
    click(button(el, "update"));
    expect(calls).toEqual(["update"]);
  });

  test.each(["en", "uk"] as const)("%s: an old request beside a tip still being checked offers nothing and repeats no header status", locale => {
    setLocale(locale);
    const copy = words[locale];
    const el = render(compared({ managedUpdate: none("measuring"), update: heldUpdate() }));
    const update = section(el, "update")!;
    expect(text(update.querySelector("[data-held]"))).toBe(copy.held);
    expect(text(update.querySelector("[data-selection='measuring']"))).toBe(copy.measuring);
    expect(text(update)).not.toContain(copy.measuringStatus.split(" · ")[0]!);
    expect(row(el)).toEqual([]);
  });

  test("an old request beside a live agent opens the agent first", () => {
    const el = render(compared({ managedUpdate: selection(), update: heldUpdate(), updateAgent: { updateId: "deploy_fixture", live: true, conversationId: "conversation_agent" } }));
    expect(row(el)).toEqual([["update-agent", true], ["update", false]]);
  });

  test("a checkout failure keeps its retry and gains the agent button; no failure has none", () => {
    const failed = { ...idleUpdate(CHECKOUT_STEPS), state: "failed" as const, target: NEW, targetShort: NEW.slice(0, 7), attemptId: "attempt-1", steps: steps(["done", "done", "done", "failed"]) };
    let el = render(snapshot({ ...available(), update: failed, updateAgent: { updateId: "attempt-1", live: false } }));
    expect(row(el)).toEqual([["retry", true], ["update-agent", false]]);
    expect([...el.querySelectorAll("[data-failed-actions] button")].map((node) => node.getAttribute("data-action"))).toEqual(["retry", "update-agent"]);
    flushSync(() => root!.unmount());
    host?.remove();
    el = render(snapshot({ ...available(), update: failed, updateAgent: { updateId: "attempt-1", live: true, conversationId: "conversation_agent" } }));
    expect(row(el)).toEqual([["update-agent", true], ["retry", false]]);
    flushSync(() => root!.unmount());
    host?.remove();
    el = render(snapshot(available()));
    expect(button(el, "update-agent")).toBeNull();
  });
});

describe("the rest of the surface", () => {
  test("an install that cannot update itself says why and offers nothing", () => {
    const el = render(snapshot({ mode: "unsupported", unsupportedReason: "not-a-checkout" }));
    expect(text(el)).toContain("This package needs launcher supervision.");
    expect(button(el, "check")).toBeNull();
  });

  test("after Restart web the page says it reconnects, then offers to reload onto the new server", () => {
    let el = render(snapshot(), { waitingForWeb: true });
    expect(text(el.querySelector('[data-banner="waiting"]'))).toBe("Web is restarting. This page reconnects when it answers again.");
    flushSync(() => root!.unmount());
    el = render(snapshot(), { reloadTo: "a1b2c3d" });
    expect(text(el.querySelector('[data-banner="reload"]'))).toContain("Web now runs a1b2c3d. Reload the page to use it.");
    click(button(el, "reload"));
    expect(calls).toEqual(["reload"]);
  });

  test("the footer says when live updates fell back to polling", () => {
    const el = render(snapshot(), {}, "polling");
    expect(text(el.querySelector("footer"))).toContain("Live updates unavailable, polling");
    expect(text(el.querySelector("footer"))).toContain("Checks every 60 min");
  });

  test("a refusal is worded from its code, and what the page saw itself is worded too", () => {
    let el = render(snapshot(), { error: actionError(409, { code: "busy-update", error: "Busy: update" } as never) });
    expect(text(el.querySelector('[data-error="action"]'))).toBe("An update is running.");
    flushSync(() => root!.unmount());
    el = render(snapshot(), { error: actionError(503, { code: "deployment-refused", detail: "runtime host socket is unavailable" }) });
    expect(text(el.querySelector('[data-error="action"]'))).toBe("The runtime host did not take the deployment: runtime host socket is unavailable");
    flushSync(() => root!.unmount());
    el = render(snapshot(), { error: actionError(403, { error: "this is an operator-only action" } as never) });
    expect(text(el.querySelector('[data-error="action"]'))).toBe("Only the operator can update or restart Delegatus.");
    flushSync(() => root!.unmount());
    el = render(snapshot(), { error: actionError(502, null) });
    expect(text(el.querySelector('[data-error="action"]'))).toBe("The request failed (HTTP 502).");
  });

  test.each([
    ["en", "The selected revision is not green (privacy-publication, typecheck)."],
    ["uk", "Вибрана ревізія ще не має зеленого статусу CI (privacy-publication, typecheck)."],
  ] as const)("%s renders the failed CI checks in a deployment refusal", (locale, expected) => {
    setLocale(locale);
    const payload = { code: "deployment-refused", detail: "red",
      green: { state: "red" as const, detail: "typecheck", checks: ["privacy-publication", "typecheck"] } };
    const el = render(snapshot(), { error: actionError(409, payload) });
    expect(text(el.querySelector('[data-error="action"]'))).toBe(expected);
  });

  test("a runtime-host refusal keeps its own wording in Ukrainian", () => {
    setLocale("uk");
    const el = render(snapshot(), { error: actionError(503, { code: "deployment-refused" }) });
    expect(text(el.querySelector('[data-error="action"]'))).toBe("Runtime host не прийняв розгортання");
  });

  test.each([
    ["en", "Optional CI checks failed for this update (Minimum macOS SQLite, Windows (native))."],
    ["uk", "Необов’язкові перевірки CI для цього оновлення не пройшли (Minimum macOS SQLite, Windows (native))."],
  ] as const)("%s warns about all failed optional checks on an admitted update", (locale, expected) => {
    setLocale(locale);
    const el = render(snapshot(), { optionalCheckFailures: ["Minimum macOS SQLite", "Windows (native)"] });
    expect(text(el.querySelector('[data-warning="optional-checks"][role="status"]'))).toBe(expected);
    expect(el.querySelector('[data-error="action"]')).toBeNull();
  });

  /* The confirmation scrolls the dialog to the Update card, which sits below
     the header whenever the content stacks in one column, so the card's own
     actions (Update, Retry) draw their outcome in that card at every size and
     the header draws only the other actions'. */
  describe("an Update or Retry outcome is drawn in the Update card", () => {
    const refusal = actionError(409, { code: "deployment-refused", detail: "red",
      green: { state: "red" as const, detail: "typecheck", checks: ["privacy-publication", "typecheck"] } });
    const updateOutcome = { error: refusal, optionalCheckFailures: ["Windows (native)"] };
    const REFUSED = "The selected revision is not green (privacy-publication, typecheck).";
    const WARNED = "Optional CI checks failed for this update (Windows (native)).";
    const running = { ...idleUpdate(CHECKOUT_STEPS), state: "running" as const, trigger: "operator" as const, target: NEW, targetShort: NEW.slice(0, 7), targetVersion: "1.2.3", startedAt: new Date(NOW - 5_000).toISOString(), steps: steps(["running"]) };
    const failed = { ...idleUpdate(CHECKOUT_STEPS), state: "failed" as const, target: NEW, targetShort: NEW.slice(0, 7), steps: steps(["failed"]) };
    const done = { ...idleUpdate(CHECKOUT_STEPS), state: "done" as const, trigger: "operator" as const, target: NEW, targetShort: NEW.slice(0, 7), targetVersion: "1.2.3", startedAt: new Date(NOW - 5_000).toISOString(), finishedAt: new Date(NOW).toISOString(), steps: steps(["done"]) };
    const states: [string, Snapshot][] = [
      ["nothing to update", snapshot()],
      ["an update to confirm", snapshot(available())],
      ["a running update", snapshot({ ...available(), busy: "update", update: running })],
      ["a finished update", snapshot({ ...available(), update: done })],
      ["a failed update", snapshot({ ...available(), update: failed })],
      ["a request that never ran", snapshot({ mode: "managed", ...verified(), update: { ...idleUpdate(MANAGED_STEPS), state: "failed", retryReason: "artifact-evidence", target: NEW, targetShort: NEW.slice(0, 7) } })],
    ];
    const outcomeLines = (root: Element | null) => [...(root?.querySelectorAll('[data-error="action"], [data-warning="optional-checks"]') ?? [])].map(text);

    test.each(states)("%s: the card draws it once and the header draws none of it", (_name, s) => {
      const el = render(s, { updateOutcome });
      expect(outcomeLines(section(el, "update"))).toEqual([REFUSED, WARNED]);
      expect(outcomeLines(section(el, "header"))).toEqual([]);
      expect(outcomeLines(el)).toHaveLength(2);
    });

    test("another action's outcome stays in the header beside the card's own", () => {
      const el = render(snapshot(available()), { updateOutcome, error: actionError(502, null) });
      expect(outcomeLines(section(el, "update"))).toEqual([REFUSED, WARNED]);
      expect(outcomeLines(section(el, "header"))).toEqual(["The request failed (HTTP 502)."]);
    });

    test("a refusal alone leaves no warning behind, and the reverse", () => {
      let el = render(snapshot(available()), { updateOutcome: { error: refusal } });
      expect(outcomeLines(section(el, "update"))).toEqual([REFUSED]);
      flushSync(() => root!.unmount());
      el = render(snapshot(available()), { updateOutcome: { error: null, optionalCheckFailures: ["Windows (native)"] } });
      expect(outcomeLines(section(el, "update"))).toEqual([WARNED]);
    });

    test("Ukrainian wording reaches the card", () => {
      setLocale("uk");
      const el = render(snapshot(available()), { updateOutcome });
      const card = section(el, "update")!;
      expect(text(card.querySelector('[data-error="action"]'))).toBe("Вибрана ревізія ще не має зеленого статусу CI (privacy-publication, typecheck).");
      expect(text(card.querySelector('[data-warning="optional-checks"]'))).toBe("Необов’язкові перевірки CI для цього оновлення не пройшли (Windows (native)).");
    });
  });

  /* The install action's card sits above the header, and its confirmation
     scrolls to that card, so the card draws the action's outcome itself on
     every layout and the header draws none of it. */
  describe("an install action's outcome is drawn in its own card", () => {
    const refusal = actionError(409, { code: "deployment-refused", detail: "red",
      green: { state: "red" as const, detail: "typecheck", checks: ["privacy-publication", "typecheck"] } });
    const installOutcome = { error: refusal, optionalCheckFailures: ["Windows (native)"] };
    const REFUSED = "The selected revision is not green (privacy-publication, typecheck).";
    const WARNED = "Optional CI checks failed for this update (Windows (native)).";
    const outcomeLines = (root: Element | null) => [...(root?.querySelectorAll('[data-error="action"], [data-warning="optional-checks"]') ?? [])].map(text);
    const action = { id: "restart-service" as const, button: true, unit: "delegatus.service" };
    const states: [string, Snapshot][] = [
      ["a built revision awaiting the launcher's restart", snapshot({ ...available(), action })],
      ["an unsupported layout with a start action", snapshot({ mode: "unsupported", unsupportedReason: "no-launcher", action: { id: "start-service", button: true, unit: "delegatus.service" } })],
    ];

    test.each(states)("%s: the card draws it once", (_name, s) => {
      const el = render(s, { installOutcome });
      expect(outcomeLines(section(el, "install-action"))).toEqual([REFUSED, WARNED]);
      expect(outcomeLines(section(el, "header"))).toEqual([]);
      expect(outcomeLines(el)).toHaveLength(2);
    });

    test("the outcome heads the card, above the words and the button it answers", () => {
      const card = section(render(snapshot({ ...available(), action }), { installOutcome }), "install-action")!;
      expect(card.firstElementChild?.getAttribute("data-error")).toBe("action");
      expect(card.querySelector('[data-action="install-action"]')).not.toBeNull();
    });

    test("the card's outcome and another action's stay apart", () => {
      const el = render(snapshot({ ...available(), action }), { installOutcome, error: actionError(502, null) });
      expect(outcomeLines(section(el, "install-action"))).toEqual([REFUSED, WARNED]);
      expect(outcomeLines(section(el, "header"))).toEqual(["The request failed (HTTP 502)."]);
    });

    test("without an install outcome the card draws no outcome line", () => {
      expect(outcomeLines(section(render(snapshot({ ...available(), action }), { updateOutcome: { error: refusal } }), "install-action"))).toEqual([]);
    });

    /* A confirmed Restart launcher relaunches the Viewer; the snapshot that
       answers afterwards has no action. The card the person pressed in keeps
       the answer and drops the action's words and button. */
    describe("once the action has gone with a relaunch", () => {
      const warned = { error: null, optionalCheckFailures: ["Windows (native)"] };
      const gone: [string, Snapshot][] = [
        ["a relaunched checkout", snapshot(available())],
        ["an unsupported layout", snapshot({ mode: "unsupported", unsupportedReason: "no-launcher" })],
      ];

      test.each(gone)("%s: the card keeps the warning once and offers nothing to press", (_name, s) => {
        const el = render(s, { installOutcome: warned });
        const card = section(el, "install-action")!;
        expect(outcomeLines(card)).toEqual([WARNED]);
        expect(outcomeLines(el)).toHaveLength(1);
        expect(card.children).toHaveLength(1);
        expect(card.querySelector("button, code")).toBeNull();
      });

      test("a refusal stays too", () => {
        const el = render(snapshot(available()), { installOutcome: { error: refusal } });
        expect(outcomeLines(section(el, "install-action"))).toEqual([REFUSED]);
        expect(outcomeLines(el)).toHaveLength(1);
      });

      test("an outcome with neither an error nor a warning draws no card", () => {
        expect(section(render(snapshot(available()), { installOutcome: { error: null, optionalCheckFailures: [] } }), "install-action")).toBeNull();
      });

      test("with no action and no answer there is no install card", () => {
        expect(section(render(snapshot(available())), "install-action")).toBeNull();
      });

      test("Ukrainian wording reaches the answer-only card", () => {
        setLocale("uk");
        const card = section(render(snapshot(available()), { installOutcome: warned }), "install-action")!;
        expect(text(card.querySelector('[data-warning="optional-checks"]'))).toBe("Необов’язкові перевірки CI для цього оновлення не пройшли (Windows (native)).");
      });
    });

    test("Ukrainian wording reaches the card", () => {
      setLocale("uk");
      const card = section(render(snapshot({ ...available(), action }), { installOutcome }), "install-action")!;
      expect(text(card.querySelector('[data-error="action"]'))).toBe("Вибрана ревізія ще не має зеленого статусу CI (privacy-publication, typecheck).");
      expect(text(card.querySelector('[data-warning="optional-checks"]'))).toBe("Необов’язкові перевірки CI для цього оновлення не пройшли (Windows (native)).");
    });
  });

  test("Ukrainian: a memory-guard failure and a 409 refusal carry no English sentence", () => {
    setLocale("uk");
    const failedSteps = steps(["done", "done", "failed"], { 2: { tail: [], exitCode: null, failure: { kind: "memory", availableMb: 2048, neededMb: 4096 } } });
    const el = render(snapshot({
      ...available(),
      update: { ...idleUpdate(CHECKOUT_STEPS), state: "failed", target: NEW, targetShort: "a1b2c3d", targetVersion: "1.2.3", startedAt: new Date(NOW - 5_000).toISOString(), finishedAt: new Date(NOW).toISOString(), steps: failedSteps },
    }), { error: actionError(409, { code: "no-update" }) });
    const outcome = text(el.querySelector('[data-outcome="failed"]'));
    expect(text(el.querySelector("[data-cause]"))).toBe("Замало вільної пам'яті: доступно 2048 МБ, потрібно 4096 МБ.");
    expect(text(el.querySelector('[data-error="action"]'))).toBe("Оновлення немає: спершу запустіть перевірку.");
    /* No run of three Latin words anywhere in what the failure and the refusal say. */
    const english = /[A-Za-z]{2,}\s+[A-Za-z]{2,}\s+[A-Za-z]{2,}/;
    expect(english.test(outcome)).toBe(false);
    expect(english.test(text(el.querySelector('[data-error="action"]')))).toBe(false);
    /* The memory guard failed before any command ran: there is no log to show. */
    expect(el.querySelector('[data-step="install"] [data-action="toggle-log"]')).toBeNull();
  });

  test("Ukrainian: our own check and step failures are worded, a silent host too", () => {
    setLocale("uk");
    let el = render(snapshot({ mode: "managed", check: { ...idleCheck(), state: "failed", at: AT, nextPollAt: NEXT, errorCode: "no-release-target" } }));
    expect(text(el.querySelector('[data-error="check"]'))).toBe("Не вдалося прочитати ціль релізу Delegatus, тож установлена ревізія невідома.");
    flushSync(() => root!.unmount());
    el = render(snapshot({ processes: { web: proc("web"), runtimeHost: proc("runtimeHost", { state: "failed", error: { kind: "no-answer" } }) } }));
    expect(text(section(el, "host")!.querySelector('[data-error="process"]'))).toBe("Runtime host не відповів");
    flushSync(() => root!.unmount());
    const moved = steps(["failed"], { 0: { tail: ["From /var/tmp/remote", "   a1b2c3d..f7e6ce4  main -> refs/self-update/tip"], exitCode: null, failure: { kind: "remote-moved", expected: "a1b2c3d", fetched: "f7e6ce4" } } });
    el = render(snapshot({ ...available(), update: { ...idleUpdate(CHECKOUT_STEPS), state: "failed", target: NEW, targetShort: "a1b2c3d", steps: moved, startedAt: new Date(NOW - 1_000).toISOString(), finishedAt: new Date(NOW).toISOString() } }));
    expect(text(el.querySelector("[data-cause]"))).toBe("Віддалена гілка змінилася після перевірки (a1b2c3d → f7e6ce4). Перевірте знову.");
  });

  test("a deployment the host no longer knows says so, and offers Update", () => {
    const lost = MANAGED_STEPS.map((name, at) => ({ ...pendingSteps(MANAGED_STEPS)[at]!, state: at === 0 ? "done" as const : at === 1 ? "failed" as const : "pending" as const, failure: at === 1 ? { kind: "deployment-lost" as const } : null }));
    const el = render(snapshot({ mode: "managed", ...verified(), update: { ...idleUpdate(MANAGED_STEPS), state: "failed", target: NEW, targetShort: "a1b2c3d", steps: lost, startedAt: new Date(NOW - 200_000).toISOString(), finishedAt: new Date(NOW).toISOString() } }));
    expect(text(el.querySelector("[data-cause]"))).toBe("The runtime host no longer knows this deployment, so the surface stopped waiting for it. The header shows what runs now.");
    expect(text(button(el, "update"))).toBe("Update");
  });

  test("Ukrainian", () => {
    setLocale("uk");
    const el = render(snapshot(available()));
    expect(text(button(el, "check"))).toBe("Перевірити");
    expect(text(el.querySelector("[data-status]"))).toBe("Є оновлення · 5 комітів позаду origin/main · перевірено о 12:04");
    expect(text(section(el, "update")!.querySelector("h2"))).toBe("Оновити до a1b2c3d (1.2.3)");
    expect(text(button(el, "restart-web"))).toBe("Перезапустити веб");
  });
});

for (const locale of ["en", "uk"] as const) {
  test(`install prerequisite renders a single service button in ${locale}`, () => {
    setLocale(locale);
    const container = render(snapshot({ action: { id: "restart-service", button: true, unit: "delegatus.service" } }));
    expect(container.querySelector('[data-action="install-action"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Update it the way");
    expect(container.textContent).not.toContain("Оновіть її так");
  });
}

for (const locale of ["en", "uk"] as const) for (const id of ["restart-service", "start-service"] as const) test(`the ${id} card names the service it acts on in ${locale}`, () => {
  setLocale(locale);
  const el = render(snapshot({ action: { id, button: true, unit: "delegatus-fixture.service" } }));
  expect(text(section(el, "install-action")!.querySelector("p"))).toContain("delegatus-fixture.service");
  expect(text(section(el, "install-action"))).not.toContain("{unit}");
});

for (const locale of ["en", "uk"] as const) test(`a package update explains how to add Node.js in ${locale}`, () => {
  setLocale(locale);
  const update = idleUpdate(["fetch", "install", "ready"]);
  update.steps[0] = { ...update.steps[0]!, state: "failed", failure: { kind: "error", text: installMessages.en.node } };
  const el = render(snapshot({ ...available(), mode: "package", action: null,
    update: { ...update, state: "failed", target: NEW, targetShort: NEW_REV.short, targetVersion: NEW_REV.version } }));
  expect(text(el.querySelector("[data-cause]"))).toBe(installMessages[locale].node);
});

/* No published version names a revision yet, so a packaged install is told
   what main told it: the version, and the package manager. */
for (const locale of ["en", "uk"] as const) test(`a package update without a revision names the version and the package manager in ${locale}`, () => {
  setLocale(locale);
  const available = { version: "1.9.0", sha: "", short: "", date: "" };
  const el = render(snapshot({ mode: "package", action: null, available, check: { ...idleCheck(), state: "update-available", relation: "behind", behind: 1 } }));
  const card = section(el, "update")!;
  expect(card.getAttribute("data-update")).toBe("package-manual");
  expect(text(card.querySelector("h2"))).toContain("1.9.0");
  expect(text(card.querySelector("h2"))).not.toContain("(");
  expect(text(card)).toContain("bunx delegatus-cli@latest");
  expect(button(el, "update")).toBeNull();
  flushSync(() => root!.unmount()); root = null; host?.remove();
  // A version that names its revision keeps the button, and the instruction beside it.
  const verified = render(snapshot({ mode: "package", action: null, available: { ...available, sha: "a".repeat(40), short: "aaaaaaa" }, check: { ...idleCheck(), state: "update-available", relation: "behind", behind: 1 } }));
  expect(section(verified, "update")!.getAttribute("data-update")).toBe("available");
  expect(button(verified, "update")).not.toBeNull();
  expect(text(verified.querySelector('[data-note="package-manual"]'))).toContain("bunx delegatus-cli@latest");
  flushSync(() => root!.unmount()); root = null; host?.remove();
  // A checkout is never told to use a package manager.
  const checkout = render(snapshot({ available: { ...available, sha: "a".repeat(40), short: "aaaaaaa" }, check: { ...idleCheck(), state: "update-available", relation: "behind", behind: 1 } }));
  expect(text(checkout)).not.toContain("bunx delegatus-cli@latest");
});

test.each(["en", "uk"] as const)("every install prerequisite is actionable and localized in %s", (language) => {
  setLocale(language);
  for (const id of ["restart-service", "restart-terminal", "update-first", "start-service", "start-launcher", "docker-deployments", "secure-handoff"] as const) {
    const hasButton = ["restart-service", "update-first", "start-service"].includes(id);
    const el = render(snapshot({ mode: "unsupported", unsupportedReason: "no-launcher", action: { id, button: hasButton, command: "bun bin/cli.mjs --port 45123 --no-open" } }));
    expect(Boolean(button(el, "install-action"))).toBe(hasButton);
    expect(text(el)).not.toContain("Update it the way you installed it");
    expect(text(el)).not.toContain("Оновіть її так, як її встановлювали");
    flushSync(() => root!.unmount()); root = null; host?.remove();
  }
});

for (const mode of ["checkout", "package"] as const) for (const locale of ["en", "uk"] as const) test.each([false, true])(
  `confirmed update instructions describe immediate apply in ${mode}/${locale}, auto=%s`, enabled => {
    setLocale(locale);
    const s = snapshot({ mode, available: rev(NEW, "1.0.1"), check: { ...idleCheck(), state: "update-available" } });
    s.auto = { ...s.auto!, enabled };
    const copy = text(render(s).querySelector('[data-section="update"]'));
    expect(copy).toContain(locale === "en" ? "After you confirm" : "Після підтвердження");
    expect(copy).toContain(locale === "en" ? "launcher, web and runtime host" : "лаунчер, веб і runtime host");
    expect(copy).not.toContain(locale === "en" ? "Nothing restarts" : "Нічого не перезапускається");
    expect(copy).not.toContain(locale === "en" ? "next quiet moment" : "найближчої тихої миті");
  },
);

for (const mode of ["checkout", "package"] as const) for (const locale of ["en", "uk"] as const) test.each([false, true])(
  `apply failure copy preserves serving facts in ${mode}/${locale}, rollback=%s`, rolledBack => {
    setLocale(locale);
    const update = { ...idleUpdate(), state: "failed" as const, rolledBack, target: NEW, targetShort: NEW.slice(0, 7),
      startedAt: new Date(NOW - 60_000).toISOString(), finishedAt: new Date(NOW).toISOString(),
      steps: [...pendingSteps(CHECKOUT_STEPS).map(step => ({ ...step, state: "done" as const })),
        { ...pendingSteps(["switch"])[0]!, state: "failed" as const, failure: { kind: "error" as const, text: "candidate health failed" } }] };
    const el = render(snapshot({ mode, update }));
    const copy = text(el.querySelector('[data-outcome="failed"]'));
    expect(copy).not.toContain(locale === "en" ? "running processes were not touched" : "Запущені процеси не зачеплено");
    expect(copy).toContain(locale === "en" ? "Update stopped" : "Оновлення зупинилося");
    if (rolledBack) expect(copy).toContain(locale === "en" ? "The previous release serves again" : "знову працює попередній реліз");
  },
);

for (const locale of ["en", "uk"] as const) test(`Windows terminal prerequisite describes every update in ${locale}`, async () => {
  const { installAction } = await import("../../lib/selfUpdate/actions");
  setLocale(locale);
  const action = await installAction({ mode: "checkout", reason: null, record: {
    launcher: { pid: 12, startIdentity: "synthetic-owner" }, checkout: "/srv/fixture", releasePointer: "/srv/fixture/pointer", port: 45123,
  } } as never, { cgroup: () => "", ready: () => true, platform: "win32", env: {} });
  const el = render(snapshot({ action }));
  expect(text(el)).toContain(locale === "en" ? "For each update" : "Для кожного оновлення");
  expect(text(el)).not.toContain(locale === "en" ? "once to enable one-click" : "один раз");
});


for (const locale of ["en", "uk"] as const) for (const actionId of ["restart-service", "restart-terminal", "windows-terminal", "full-apply"] as const)
for (const state of ["ready", "done"] as const) test(`whole-installation ${actionId}/${state} has no partial update instruction in ${locale}`, () => {
  setLocale(locale);
  const s = snapshot({ installed: NEW_REV, check: { ...idleCheck(), state: "up-to-date", at: AT },
    action: actionId === "full-apply" ? null : { id: actionId === "windows-terminal" ? "restart-terminal" : actionId,
      button: actionId === "restart-service", terminalEveryUpdate: actionId === "windows-terminal" },
    update: { ...idleUpdate(CHECKOUT_STEPS), state: "done", target: NEW, targetShort: NEW.slice(0, 7), startedAt: AT, finishedAt: NEXT,
      steps: [...pendingSteps(CHECKOUT_STEPS).map(step => ({ ...step, state: "done" as const })),
        { ...pendingSteps(["switch"])[0]!, state: state === "done" ? "done" : "pending" }] } });
  const el = render(s);
  const copy = text(el.querySelector('[data-section="header"]')) + text(el.querySelector('[data-outcome="done"]'));
  expect(copy).not.toMatch(/restart web|restart the runtime host|Restart web|перезапустіть веб|перезапустіть runtime host|Перезапустіть веб/);
  for (const action of ["restart-web", "arm-host", "start-host", "confirm-host"]) expect(button(el, action)).toBeNull();
});

for (const locale of ["en", "uk"] as const) test(`coherent capable launcher retains per-role maintenance controls in ${locale}`, () => {
  setLocale(locale);
  const s = snapshot({ action: null, installed: OLD_REV });
  const el = render(s);
  expect(button(el, "restart-web")).not.toBeNull(); expect(button(el, "arm-host")).not.toBeNull();
});


for (const locale of ["en", "uk"] as const) for (const id of ["restart-service", "restart-terminal", "secure-handoff"] as const)
test(`launcher prerequisite still owns apply when both children serve the build: ${id}/${locale}`, () => {
  setLocale(locale);
  const s = snapshot({ installed: NEW_REV, serving: { web: NEW_REV, runtimeHost: NEW_REV },
    processes: { web: proc("web", { revision: NEW_REV.short }), runtimeHost: proc("runtimeHost", { revision: NEW_REV.short }) },
    action: { id, button: id === "restart-service" },
    update: { ...idleUpdate(CHECKOUT_STEPS), state: "done", target: NEW, targetShort: NEW_REV.short, startedAt: AT, finishedAt: NEXT } });
  const el = render(s);
  expect(button(el, "restart-web")).toBeNull(); expect(button(el, "arm-host")).toBeNull();
  expect(text(el.querySelector('[data-outcome="done"]'))).toContain(locale === "en" ? "installation action above" : "дією для встановлення вище");
});


for (const locale of ["en", "uk"] as const) test(`current Windows launcher keeps its legitimate maintenance controls in ${locale}`, () => {
  setLocale(locale);
  const s = snapshot({ action: { id: "restart-terminal", button: false, terminalEveryUpdate: true } });
  s.meta = { ...s.meta, launcherRevision: OLD, maintenanceRestart: true };
  const el = render(s);
  expect(button(el, "restart-web")).not.toBeNull(); expect(button(el, "arm-host")).not.toBeNull();
});
for (const locale of ["en", "uk"] as const) test(`a backend maintenance refusal is not offered as a button in ${locale}`, () => {
  setLocale(locale);
  const s = snapshot(); s.meta.maintenanceRestart = false;
  const el = render(s);
  expect(button(el, "restart-web")).toBeNull(); expect(button(el, "arm-host")).toBeNull();
});


for (const locale of ["en", "uk"] as const) test(`current package without a checkout SHA keeps maintenance in ${locale}`, () => {
  setLocale(locale);
  const s = snapshot({ mode: "package", action: null });
  s.meta = { ...s.meta, launcherRevision: null, maintenanceRestart: true };
  const el = render(s);
  expect(button(el, "restart-web")).not.toBeNull(); expect(button(el, "arm-host")).not.toBeNull();
});
