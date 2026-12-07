import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { ProcessView, Revision, ResumeWork, Snapshot, WorkEvidence } from "@/lib/selfUpdate/types";
import { CHECKOUT_STEPS, MANAGED_STEPS, idleCheck, idleUpdate, stoppedProcess } from "@/lib/selfUpdate/types";

/*
 * The update confirmation (docs/design/self-update-confirm.md, variant 1):
 * the running work named by card, role and project and grouped by project,
 * never by a project key or a conversation id; work not read yet said in
 * words; and Escape taking back the confirmation before the Update dialog.
 */

const dom = new Window({ url: "http://localhost/" });
const globals = globalThis as Record<string, unknown>;
const overrides: Record<string, unknown> = {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  KeyboardEvent: dom.KeyboardEvent,
  MouseEvent: dom.MouseEvent,
  localStorage: dom.localStorage,
  requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => callback(Date.now()), 0),
  // No stream: the dialog's feed polls the mocked fetch.
  EventSource: undefined,
  IS_REACT_ACT_ENVIRONMENT: true,
};
const saved = new Map<string, { present: boolean; value: unknown }>();
beforeAll(() => {
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, { present: key in globals, value: globals[key] });
    globals[key] = value;
  }
});
afterAll(() => {
  for (const [key, entry] of saved) {
    if (entry.present) globals[key] = entry.value;
    else delete globals[key];
  }
  void dom.happyDOM.close();
});

const { groupWorkRows, publishBlockerNames, workRows } = await import("./blockerNames");
const { SelfUpdateConfirm } = await import("./SelfUpdateConfirm");
const { SelfUpdateDialog } = await import("./SelfUpdateDialog");
const { setLocale, translate } = await import("@/lib/i18n");
const { setFragmentNavigator } = await import("@/lib/navigation/fragmentNavigation");
const { MOBILE_LAYOUT_QUERY, mobileLayoutViewport } = await import("@/lib/attention/eligibility");

/* Opaque keys of the scanner's shape, built here so no literal looks like one. */
const DELEGATUS = `repo-${"ab".repeat(10)}`;
const SITE = `repo-${"ef".repeat(10)}`;
const LOOSE = `dir-${"cd".repeat(10)}`;

const WORK: ResumeWork = {
  turns: 5, stages: 3, unreadable: null,
  stageList: [
    { pipelineId: "lane-one", stageId: "review", cursor: "running", task: "#12 retry deletion: fix the fail", conversationId: "conversation_one", project: DELEGATUS, roleId: "reviewer", taskId: "task-one" },
    { pipelineId: "lane-two", stageId: "polish-copy", cursor: "running", task: "Legacy lane title", conversationId: "conversation_two", project: SITE, roleId: null, taskId: null },
    { pipelineId: "flow:loose", stageId: "review", cursor: "reviewing", task: "Review the change", conversationId: null, project: null, roleId: null, taskId: null },
  ],
  turnList: [
    { conversationId: "conversation_one", engine: "codex", project: DELEGATUS, stage: { pipelineId: "lane-one", stageId: "review" }, seat: false },
    { conversationId: "conversation_seat", engine: "claude", project: DELEGATUS, stage: null, seat: true },
    { conversationId: "conversation_loose", engine: "claude", project: LOOSE, stage: null, seat: false },
    { conversationId: "conversation_card", engine: "codex", project: SITE, stage: null, seat: false },
    { conversationId: "conversation_bare", engine: "codex", project: null, stage: null, seat: false },
  ],
};

const NAMES = {
  projects: { [DELEGATUS]: "Delegatus", [SITE]: "landing-site" },
  conversations: { conversation_loose: "Find why the photo backup stopped", conversation_card: "the conversation's own title" },
  tasks: { "task-one": "Retry deletion: fix the failing tests" },
  cards: { conversation_card: "Pricing page theme" },
};

const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate("en", key, params);

describe("workRows", () => {
  test("each item is named by its card, its role and its project's name", () => {
    expect(workRows(WORK, NAMES, t as never)).toEqual([
      { key: "stage:lane-one:review", kind: "stage", title: "Retry deletion: fix the failing tests", who: "Reviewer", project: "Delegatus" },
      { key: "stage:lane-two:polish-copy", kind: "stage", title: "Legacy lane title", who: "Polish copy", project: "landing-site" },
      { key: "stage:flow:loose:review", kind: "stage", title: "Review the change", who: "review loop", project: null },
      { key: "turn:conversation_seat", kind: "seat", title: "Orchestrator", who: "Claude agent", project: "Delegatus" },
      { key: "turn:conversation_loose", kind: "agent", title: "Find why the photo backup stopped", who: "Claude agent", project: null },
      { key: "turn:conversation_card", kind: "agent", title: "Pricing page theme", who: "Codex agent", project: "landing-site" },
      { key: "turn:conversation_bare", kind: "agent", title: "Codex agent", who: "", project: null },
    ]);
  });

  test("with no names published, a stage falls back to its lane's text and a turn to its agent", () => {
    const rows = workRows(WORK, { projects: {}, conversations: {} }, t as never);
    expect(rows.map((row) => row.title)).toEqual(["#12 retry deletion: fix the fail", "Legacy lane title", "Review the change", "Orchestrator", "Claude agent", "Codex agent", "Codex agent"]);
    /* Every key here is opaque, so no project has a name to show. */
    expect(rows.every((row) => row.project === null)).toBe(true);
  });

  test("an opaque stage id is no name", () => {
    const stage = { ...WORK.stageList![1]!, stageId: "ab".repeat(6) };
    expect(workRows({ ...WORK, stageList: [stage], turnList: [] }, NAMES, t as never)[0]!.who).toBe("");
  });

  test("rows group under each project in order, the unnamed group last", () => {
    const groups = groupWorkRows(workRows(WORK, NAMES, t as never));
    expect(groups.map((group) => [group.project, group.rows.map((row) => row.key)])).toEqual([
      ["Delegatus", ["stage:lane-one:review", "turn:conversation_seat"]],
      ["landing-site", ["stage:lane-two:polish-copy", "turn:conversation_card"]],
      [null, ["stage:flow:loose:review", "turn:conversation_loose", "turn:conversation_bare"]],
    ]);
  });
});

/* ── Rendering ───────────────────────────────────────────────────────────── */

const OLD = "7fb7345".padEnd(40, "1");
const NEW = "e7893bc".padEnd(40, "2");
const NOW = Date.parse("2026-10-11T12:35:00Z");
const AT = new Date(NOW - 40_000).toISOString();
const rev = (sha: string, version: string): Revision => ({ version, sha, short: sha.slice(0, 7), date: "2026-10-11T09:00:00Z" });
const proc = (pid: number): ProcessView => ({ ...stoppedProcess(), state: "healthy", pid, startedAt: AT, lastHealthAt: AT, lastHealthOk: true, revision: OLD.slice(0, 7), tail: [] });

function snapshot(work: WorkEvidence["state"], resumeWork: ResumeWork | null = WORK): Snapshot {
  return {
    mode: "checkout",
    unsupportedReason: null,
    installed: rev(OLD, "1.10.4"),
    serving: { web: rev(OLD, "1.10.4"), runtimeHost: rev(OLD, "1.10.4") },
    available: rev(NEW, "1.11.0"),
    check: { ...idleCheck(), state: "update-available", at: AT, nextPollAt: AT, relation: "behind", behind: 5 },
    update: idleUpdate(CHECKOUT_STEPS),
    processes: { web: { ...proc(48213), port: 45123 }, runtimeHost: proc(48190) },
    busy: null,
    meta: { branch: "main", remote: "/var/tmp/remote.git", checkout: "/var/tmp/checkout", pollMinutes: 60, serverTime: new Date(NOW).toISOString() },
    workEvidence: { state: work, since: AT, at: work === "ready" ? AT : null, error: work === "unavailable" ? "journal read timed out" : null, phases: null },
    ...(work === "ready" && resumeWork ? { resumeWork } : {}),
  };
}

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  publishBlockerNames({ projects: {}, conversations: {} });
  dom.window.localStorage.removeItem("delegatus.self-update.intent.v1");
  setLocale("en");
});

async function mount(element: React.ReactElement) {
  host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.appendChild(host as never);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
}

const confirmDialog = () => dom.document.querySelector("[data-team-dialog='self-update-confirm']");
const text = () => confirmDialog()?.textContent ?? "";
/** A button under `scope`, typed as the DOM's (happy-dom's types are its own). */
const button = (scope: { querySelector(selector: string): unknown } | null, selector: string) => scope?.querySelector(selector) as HTMLButtonElement;

describe("SelfUpdateConfirm", () => {
  for (const locale of ["en", "uk"] as const) {
    test(`${locale}: the work is listed under each project's name and said once to resume`, async () => {
      setLocale(locale);
      publishBlockerNames(NAMES);
      await mount(<SelfUpdateConfirm snapshot={snapshot("ready")} title="Update to e7893bc (1.11.0)?" onConfirm={() => {}} onCancel={() => {}} />);
      const dialog = confirmDialog()!;
      expect(dialog.getAttribute("aria-label")).toBe("Update to e7893bc (1.11.0)?");
      expect([...dialog.querySelectorAll("[data-confirm-project]")].map((node) => node.textContent))
        .toEqual(["Delegatus", "landing-site", translate(locale, "dash.projectUnnamed")]);
      expect(dialog.querySelectorAll("[data-confirm-row]").length).toBe(7);
      expect(dialog.querySelector("[data-confirm-count]")?.textContent).toBe("7");
      expect(text().split(translate(locale, "selfUpdate.confirmApply.resumes")).length).toBe(2);
      expect(text()).toContain(translate(locale, "roleCopy.reviewer.name"));
      expect(text()).not.toMatch(/repo-|dir-|conversation_/);
      expect(button(dialog, "[data-action='confirm-apply']").textContent).toBe(translate(locale, "selfUpdate.confirmApply.go"));
    });
  }

  test("what the server counted beyond its list is said as «and N more»", async () => {
    await mount(<SelfUpdateConfirm snapshot={snapshot("ready", { ...WORK, stages: 25, turns: 5 })} title="t" onConfirm={() => {}} onCancel={() => {}} />);
    expect(confirmDialog()!.querySelector("[data-confirm-more]")?.textContent).toBe("and 22 more");
    expect(confirmDialog()!.querySelector("[data-confirm-count]")?.textContent).toBe("29");
  });

  test("pending work says it is still being read, lists nothing and leaves «Update now» enabled", async () => {
    await mount(<SelfUpdateConfirm snapshot={snapshot("pending")} title="t" onConfirm={() => {}} onCancel={() => {}} />);
    expect(confirmDialog()!.querySelector("[data-confirm-work]")?.getAttribute("data-confirm-work")).toBe("pending");
    expect(text()).toContain(translate("en", "selfUpdate.confirmApply.pending"));
    expect(confirmDialog()!.querySelector("[data-confirm-list]")).toBeNull();
    expect(text()).not.toContain(translate("en", "selfUpdate.confirmApply.idle"));
    expect(button(confirmDialog(), "[data-action='confirm-apply']").disabled).toBe(false);
  });

  test("unreadable work is said with its reason and never as no work", async () => {
    await mount(<SelfUpdateConfirm snapshot={snapshot("unavailable")} title="t" onConfirm={() => {}} onCancel={() => {}} />);
    const line = confirmDialog()!.querySelector("[data-confirm-work='unavailable']");
    expect(line?.getAttribute("role")).toBe("alert");
    expect(line?.textContent).toBe(translate("en", "selfUpdate.confirmApply.unavailable", { detail: "journal read timed out" }));
    await act(async () => { root!.render(<SelfUpdateConfirm snapshot={snapshot("ready", { ...WORK, unreadable: "registry unreadable" })} title="t" onConfirm={() => {}} onCancel={() => {}} />); });
    expect(confirmDialog()!.querySelector("[data-confirm-work='unavailable']")?.textContent).toContain("registry unreadable");
    expect(text()).not.toContain(translate("en", "selfUpdate.confirmApply.idle"));
  });

  test("work read as empty says nothing is running", async () => {
    await mount(<SelfUpdateConfirm snapshot={snapshot("ready", { turns: 0, stages: 0, turnList: [], stageList: [], unreadable: null })} title="t" onConfirm={() => {}} onCancel={() => {}} />);
    expect(confirmDialog()!.querySelector("[data-confirm-work]")?.getAttribute("data-confirm-work")).toBe("idle");
  });
});

/* ── Inside the Update dialog ────────────────────────────────────────────── */

describe("the Update dialog asks before it applies", () => {
  async function open(work: WorkEvidence["state"] = "ready", served: (work: WorkEvidence["state"]) => Snapshot = snapshot, openAction = "update") {
    const posts: { path: string; body: unknown }[] = [];
    globals.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (init?.method === "POST") {
        posts.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined });
        return new Response(JSON.stringify(served(work)), { status: 202, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify(served(work)), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    let closed = 0;
    await mount(<SelfUpdateDialog onClose={() => { closed += 1; }} />);
    for (let wait = 0; wait < 40 && !dom.document.querySelector(`[data-action='${openAction}']`); wait++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    const update = button(dom.document, `[data-action='${openAction}']`);
    expect(update).not.toBeNull();
    await act(async () => { update.click(); });
    expect(confirmDialog()).not.toBeNull();
    return { posts, closed: () => closed };
  }
  const press = (key: string) => act(async () => { dom.document.body.dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true }) as never); });

  test("Escape takes back the confirmation first and the Update dialog stays", async () => {
    const { posts, closed } = await open();
    expect(confirmDialog()!.getAttribute("aria-label")).toBe("Update to e7893bc (1.11.0)?");
    await press("Escape");
    expect(confirmDialog()).toBeNull();
    expect(dom.document.querySelector("[data-self-update-dialog]")).not.toBeNull();
    expect(closed()).toBe(0);
    await press("Escape");
    expect(closed()).toBe(1);
    expect(posts).toEqual([]);
  });

  test("Cancel applies nothing; «Update now» closes the question and runs the update once", async () => {
    const first = await open("pending");
    await act(async () => { button(confirmDialog(), "[data-action='cancel-apply']").click(); });
    expect(confirmDialog()).toBeNull();
    expect(first.posts).toEqual([]);
    await act(async () => { button(dom.document, "[data-action='update']").click(); });
    await act(async () => { button(confirmDialog(), "[data-action='confirm-apply']").click(); });
    expect(confirmDialog()).toBeNull();
    expect(first.posts.map((post) => post.path)).toEqual(["/api/self-update/update"]);
    expect(Object.keys(first.posts[0]!.body as object)).toEqual(["key"]);
  });

  test("the install action's primary button repeats the action's own words and posts the action", async () => {
    const needsRestart = (work: WorkEvidence["state"]): Snapshot => ({
      ...snapshot(work),
      action: { id: "restart-service", button: true },
    } as unknown as Snapshot);
    const { posts } = await open("ready", needsRestart, "install-action");
    expect(confirmDialog()!.getAttribute("aria-label")).toBe("Restart launcher?");
    const go = button(confirmDialog(), "[data-action='confirm-apply']");
    expect(go.textContent).toBe("Restart launcher");
    expect(text()).not.toContain(translate("en", "selfUpdate.confirmApply.go"));
    await act(async () => { go.click(); });
    expect(posts.map((post) => post.path)).toEqual(["/api/self-update/action"]);
  });

  test("Retry asks with a short title, names the target in the body and posts the retry", async () => {
    const failed = (work: WorkEvidence["state"]): Snapshot => {
      const base = snapshot(work);
      const steps = idleUpdate(CHECKOUT_STEPS).steps.map((step, index) => ({ ...step, state: index === 0 ? "failed" as const : "pending" as const }));
      return { ...base, update: { ...idleUpdate(CHECKOUT_STEPS), state: "failed", trigger: "operator", target: NEW, targetShort: NEW.slice(0, 7), targetVersion: "1.11.0", steps } };
    };
    const { posts } = await open("ready", failed, "retry");
    expect(confirmDialog()!.getAttribute("aria-label")).toBe("Retry the update?");
    expect(text()).toContain("Trying the update to e7893bc (1.11.0) again.");
    await act(async () => { button(confirmDialog(), "[data-action='confirm-apply']").click(); });
    expect(posts.map((post) => post.path)).toEqual(["/api/self-update/update"]);
    expect(Object.keys(posts[0]!.body as object).sort()).toEqual(["key", "retry"]);
    expect((posts[0]!.body as { retry: boolean }).retry).toBe(true);
  });
});

/* A managed install has no retry of a chosen revision: its failed card offers
   the normal Update, which names the verified revision, and hands the update to
   an agent without asking here (the agent asks before each step itself). */
describe("a failed managed update", () => {
  const VERIFIED = "c0ffee1".padEnd(40, "3");
  const failed = (live = false): Snapshot => ({
    ...snapshot("ready"),
    mode: "managed",
    managedUpdate: { state: "ready", target: rev(VERIFIED, "1.11.1"), newer: null, delta: null, behind: 2 },
    update: { ...idleUpdate(MANAGED_STEPS), state: "failed", trigger: "operator", target: NEW, targetShort: NEW.slice(0, 7), deploymentId: "deploy_fixture",
      steps: idleUpdate(MANAGED_STEPS).steps.map((step, index) => ({ ...step, state: index === 0 ? "failed" as const : "pending" as const })) },
    updateAgent: live ? { updateId: "deploy_fixture", live: true, conversationId: "conversation_agent" } : { updateId: "deploy_fixture", live: false },
  });
  const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  let visited: string[] = [];
  let release = () => {};
  beforeAll(() => { release = setFragmentNavigator((hash) => { visited.push(hash); return true; }); });
  afterAll(() => release());
  afterEach(() => { visited = []; });

  async function open(answer: () => Response | Promise<Response>, served: () => Snapshot = failed) {
    const posts: { path: string; body: unknown }[] = [];
    let closed = 0;
    globals.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return json(200, served());
      posts.push({ path: String(input), body: init.body ? JSON.parse(String(init.body)) : undefined });
      return answer();
    }) as typeof fetch;
    await mount(<SelfUpdateDialog onClose={() => { closed += 1; }} />);
    for (let tries = 0; tries < 40 && !dom.document.querySelector("[data-action='update-agent']"); tries++) await wait(25);
    return { posts, closed: () => closed };
  }
  const press = (action: string) => act(async () => { button(dom.document, `[data-action='${action}']`).click(); await new Promise((resolve) => setTimeout(resolve, 10)); });

  test("offers no retry: Update asks with the verified revision and posts a plain press", async () => {
    const { posts } = await open(() => json(202, failed()));
    expect(dom.document.querySelector("[data-action='retry']")).toBeNull();
    await press("update");
    expect(confirmDialog()!.getAttribute("aria-label")).toBe("Update to c0ffee1 (1.11.1)?");
    expect(confirmDialog()!.querySelector("[data-confirm-lead]")).toBeNull();
    await act(async () => { button(confirmDialog(), "[data-action='confirm-apply']").click(); });
    expect(posts.map((post) => post.path)).toEqual(["/api/self-update/update"]);
    expect(Object.keys(posts[0]!.body as object)).toEqual(["key"]);
  });

  test("an uncertain Update keeps its browser intent across a dialog restart", async () => {
    const first = await open(async () => { throw new TypeError("connection lost after admission"); });
    await press("update");
    await act(async () => { button(confirmDialog(), "[data-action='confirm-apply']").click(); await wait(5); });
    const firstKey = (first.posts[0]!.body as { key: string }).key;
    act(() => { root!.unmount(); }); root = null; host?.remove(); host = null;

    const second = await open(() => json(202, failed()));
    await press("update");
    await act(async () => { button(confirmDialog(), "[data-action='confirm-apply']").click(); await wait(5); });
    expect((second.posts[0]!.body as { key: string }).key).toBe(firstKey);
    expect(dom.window.localStorage.getItem("delegatus.self-update.intent.v1")).toBeNull();
  });

  for (const [name, status, live] of [["starts", 202, false], ["opens the live one", 200, true]] as const) {
    test(`the agent button ${name}: it posts the failed update, closes the panel and goes to that conversation`, async () => {
      const { posts, closed } = await open(() => json(status, { state: live ? "live" : "launched", conversationId: "conversation_agent" }), () => failed(live));
      await press("update-agent");
      expect(confirmDialog()).toBeNull();
      expect(posts).toEqual([{ path: "/api/self-update/agent", body: { updateId: "deploy_fixture" } }]);
      expect(closed()).toBe(1);
      expect(visited).toEqual(["#c=conversation_agent"]);
    });
  }

  test("a refused launch stays on the Update card with its reason, and goes nowhere", async () => {
    const { closed } = await open(() => json(409, { code: "agent-unavailable", error: "No local checkout is available", snapshot: failed() }));
    await press("update-agent");
    expect(dom.document.querySelector("[data-section='update'] [data-error='action']")?.textContent).toBe("The agent could not be started: No local checkout is available");
    expect(closed()).toBe(0);
    expect(visited).toEqual([]);
  });

  test("an answer that lands after the panel closed moves nobody", async () => {
    let answer: (response: Response) => void = () => {};
    const { closed } = await open(() => new Promise<Response>((resolve) => { answer = resolve; }));
    await press("update-agent");
    act(() => root!.unmount());
    await act(async () => { answer(json(202, { state: "launched", conversationId: "conversation_agent" })); await new Promise((resolve) => setTimeout(resolve, 10)); });
    root = null;
    expect(closed()).toBe(0);
    expect(visited).toEqual([]);
  });
});

/* Audit B27: the automatic-updates switch flips at once and stays pressable;
   one write is out at a time, and a refusal shows the stored value with the error. */
describe("the automatic-updates switch", () => {
  test("flips at once, sends once while the write is out, and a refusal shows the stored value again with the error", async () => {
    const withAuto = (enabled: boolean): Snapshot => ({ ...snapshot("ready"), auto: { availability: "available", enabled, off: null, phase: "idle", target: null, green: null, blockers: null, waitingSince: null, longWait: false } });
    const posts: { path: string; body: unknown }[] = [];
    let refuse: () => void = () => {};
    globals.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (init?.method === "POST") {
        posts.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined });
        await new Promise<void>((resolve) => { refuse = resolve; });
        return new Response(JSON.stringify({ error: "the auto-update state is read-only", code: "auto-unavailable" }), { status: 409, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify(withAuto(false)), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    await mount(<SelfUpdateDialog onClose={() => {}} />);
    for (let wait = 0; wait < 40 && !dom.document.querySelector("[data-action='toggle-auto']"); wait++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    const toggle = () => button(dom.document, "[data-action='toggle-auto']");
    expect(toggle().textContent).toBe("Turn on");
    await act(async () => { toggle().click(); });
    expect(toggle().textContent).toBe("Turn off");
    expect(toggle().disabled).toBe(false);
    await act(async () => { toggle().click(); });
    expect(posts).toEqual([{ path: "/api/self-update/auto", body: { enabled: true } }]);
    await act(async () => { refuse(); await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(toggle().textContent).toBe("Turn on");
    expect(dom.document.querySelector("[data-error='action']")).not.toBeNull();
  });
});

/* An answer is drawn where its own action's button is, however many actions
   the person started before it came back: the Update card's refusal belongs in
   that card at every window size, because the confirmation scrolls the dialog
   to that card, and Check now's answer always belongs in the header. */
describe("an action's answer lands with the action that asked", () => {
  const REFUSED = "The selected revision is not green (typecheck).";
  const CHECK_FAILED = "The request failed (HTTP 500).";
  const VIEWPORTS = [
    ["a portrait phone", 390, 844],
    ["a landscape phone", 844, 390],
    ["a short desktop window in one column", 800, 650],
    ["a desktop", 1440, 900],
  ] as const;

  const held = () => {
    let release: (response: Response) => void = () => {};
    const promise = new Promise<Response>((resolve) => { release = resolve; });
    return { promise, release };
  };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const refusal = () => json(409, { code: "deployment-refused", detail: "red", snapshot: snapshot("ready"),
    green: { state: "red", detail: "typecheck", checks: ["typecheck"] } });
  const lines = (scope: { querySelectorAll(selector: string): Iterable<{ textContent: string | null }> } | null) =>
    [...(scope?.querySelectorAll("[data-error='action']") ?? [])].map((line) => line.textContent);
  const where = (name: string) => dom.document.querySelector(`[data-section='${name}']`);
  const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

  /* happy-dom reads the query list's comma as AND, so the phone query is
     answered here by the project's own predicate for the viewport under test. */
  let viewport = { width: 1024, height: 768 };
  beforeAll(() => {
    (dom as unknown as { matchMedia: unknown }).matchMedia = (query: string) => ({
      matches: query === MOBILE_LAYOUT_QUERY ? mobileLayoutViewport(viewport) : false,
      media: query, addEventListener() {}, removeEventListener() {},
    });
  });
  afterAll(() => { delete (dom as unknown as { matchMedia?: unknown }).matchMedia; });
  afterEach(() => { viewport = { width: 1024, height: 768 }; });

  for (const [name, width, height] of VIEWPORTS) for (const order of ["update first", "check first"] as const) {
    test(`${name}: Update's refusal and Check now's failure keep their own places (${order})`, async () => {
      viewport = { width, height };
      const update = held();
      const check = held();
      globals.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (init?.method === "POST") return path.endsWith("/update") ? update.promise : check.promise;
        return json(200, snapshot("ready"));
      }) as typeof fetch;
      await mount(<SelfUpdateDialog onClose={() => {}} />);
      for (let tries = 0; tries < 40 && !dom.document.querySelector("[data-action='update']"); tries++) await wait(25);

      await act(async () => { button(dom.document, "[data-action='update']").click(); });
      await act(async () => { button(confirmDialog(), "[data-action='confirm-apply']").click(); });
      /* Update's answer is still out when Check now is pressed. */
      await act(async () => { button(dom.document, "[data-action='check']").click(); });

      const answers = order === "update first"
        ? [() => update.release(refusal()), () => check.release(json(500, {}))]
        : [() => check.release(json(500, {})), () => update.release(refusal())];
      for (const answer of answers) { await act(async () => { answer(); await new Promise((resolve) => setTimeout(resolve, 10)); }); }

      expect(lines(where("update"))).toEqual([REFUSED]);
      expect(lines(where("header"))).toEqual([CHECK_FAILED]);
      expect(lines(dom.document.body)).toHaveLength(2);
    });
  }
});

/* A confirmed action's answer is drawn in the card the confirmation scrolls
   to, at every layout, and scrolled into the dialog's scroller once drawn, so
   the answer is where the person is looking. The install action (Restart
   launcher) has its own card above the header; Update has the Update card. */
describe("a confirmed action keeps its answer in its own card and on screen", () => {
  const WARNED = "Optional CI checks failed for this update (Windows (native)).";
  const REFUSED = "The selected revision is not green (typecheck).";
  const VIEWPORTS = [["a portrait phone", 390, 844], ["a landscape phone", 844, 390], ["a short desktop window in one column", 800, 650], ["a desktop", 1440, 900]] as const;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const needsRestart = (): Snapshot => ({ ...snapshot("ready"), action: { id: "restart-service", button: true, unit: "delegatus.service" } } as unknown as Snapshot);
  const lines = (scope: { querySelectorAll(selector: string): Iterable<{ textContent: string | null }> } | null) =>
    [...(scope?.querySelectorAll("[data-error='action'], [data-warning='optional-checks']") ?? [])].map((line) => line.textContent);
  const where = (name: string) => dom.document.querySelector(`[data-section='${name}']`);
  const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

  let viewport = { width: 1024, height: 768 };
  const scrolledTo: (string | null)[] = [];
  const proto = (dom.window as unknown as { Element: { prototype: { scrollIntoView?: unknown } } }).Element.prototype;
  let originalScroll: unknown;
  beforeAll(() => {
    (dom as unknown as { matchMedia: unknown }).matchMedia = (query: string) => ({
      matches: query === MOBILE_LAYOUT_QUERY ? mobileLayoutViewport(viewport) : false,
      media: query, addEventListener() {}, removeEventListener() {},
    });
    originalScroll = proto.scrollIntoView;
    /* A card is recorded by its section; an outcome line by the card that drew it. */
    proto.scrollIntoView = function (this: { getAttribute(name: string): string | null; closest(selector: string): { getAttribute(name: string): string | null } | null }) {
      scrolledTo.push(this.getAttribute("data-section") ?? `outcome:${this.closest("[data-section]")?.getAttribute("data-section")}`);
    };
  });
  afterAll(() => {
    delete (dom as unknown as { matchMedia?: unknown }).matchMedia;
    proto.scrollIntoView = originalScroll;
  });
  afterEach(() => { viewport = { width: 1024, height: 768 }; scrolledTo.length = 0; });

  for (const [name, width, height] of VIEWPORTS) for (const [answer, response, expected] of [
    ["admitted with a warning", () => json(202, { ...needsRestart(), optionalCheckFailures: ["Windows (native)"] }), [WARNED]],
    ["refused for a red required check", () => json(409, { code: "deployment-refused", detail: "red", snapshot: needsRestart(),
      green: { state: "red", detail: "typecheck", checks: ["typecheck"] } }), [REFUSED]],
  ] as const) {
    test(`${name}: the answer to a confirmed Restart launcher, ${answer}, is in the install card, which the confirmation scrolls to`, async () => {
      viewport = { width, height };
      const posts: string[] = [];
      globals.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "POST") { posts.push(String(input)); return response(); }
        return json(200, needsRestart());
      }) as typeof fetch;
      await mount(<SelfUpdateDialog onClose={() => {}} />);
      for (let tries = 0; tries < 40 && !dom.document.querySelector("[data-action='install-action']"); tries++) await wait(25);
      await act(async () => { button(dom.document, "[data-action='install-action']").click(); });
      await act(async () => { button(confirmDialog(), "[data-action='confirm-apply']").click(); });
      await wait(30);

      expect(posts).toEqual(["/api/self-update/action"]);
      /* The confirmation scrolls to the card; the answer then scrolls its own lines in. */
      expect(scrolledTo).toEqual(["install-action", "outcome:install-action"]);
      expect(lines(where("install-action"))).toEqual([...expected]);
      expect(lines(where("header"))).toEqual([]);
      expect(lines(dom.document.body)).toHaveLength(1);
    });
  }

  test("a verified target entering measurement during confirmation gives a neutral Update result", async () => {
    viewport = { width: 390, height: 844 };
    const ready = { ...snapshot("ready"), mode: "managed", managedUpdate: {
      state: "ready", target: rev(NEW, "1.11.0"), newer: null, delta: null, behind: 1,
    }, update: idleUpdate(MANAGED_STEPS) } as unknown as Snapshot;
    const measuring = { ...ready, managedUpdate: { state: "measuring", detail: "artifact run is still active" } } as Snapshot;
    let posts = 0;
    globals.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts++;
        return new Response(JSON.stringify({ code: "no-verified-update", snapshot: measuring }), { status: 409, headers: { "content-type": "application/json" } });
      }
      return json(200, ready);
    }) as typeof fetch;
    await mount(<SelfUpdateDialog onClose={() => {}} />);
    for (let tries = 0; tries < 40 && !dom.document.querySelector("[data-action='update']"); tries++) await wait(25);
    await act(async () => { button(dom.document, "[data-action='update']").click(); });
    await act(async () => { button(confirmDialog(), "[data-action='confirm-apply']").click(); });
    await wait(30);
    expect(posts).toBe(1);
    expect(dom.document.querySelector("[data-selection='measuring']")).not.toBeNull();
    expect(dom.document.querySelector("[data-section='update'] [data-error='action']")).toBeNull();
  });

  /* The Update card's answer, at every size where the dialog scrolls. The
     confirmation scrolls to the card before the answer exists, and the answer
     adds lines under the button, so the lines are scrolled in once drawn. */
  for (const [name, width, height] of VIEWPORTS) for (const [answer, response, expected] of [
    ["admitted with a warning", () => json(202, { ...snapshot("ready"), optionalCheckFailures: ["Windows (native)"] }), [WARNED]],
    ["refused for a red required check", () => json(409, { code: "deployment-refused", detail: "red", snapshot: snapshot("ready"),
      green: { state: "red", detail: "typecheck", checks: ["typecheck"] } }), [REFUSED]],
  ] as const) {
    test(`${name}: the answer to a confirmed Update, ${answer}, is in the Update card and scrolled into view`, async () => {
      viewport = { width, height };
      globals.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === "POST" ? response() : json(200, snapshot("ready"))) as typeof fetch;
      await mount(<SelfUpdateDialog onClose={() => {}} />);
      for (let tries = 0; tries < 40 && !dom.document.querySelector("[data-action='update']"); tries++) await wait(25);
      await act(async () => { button(dom.document, "[data-action='update']").click(); });
      await act(async () => { button(confirmDialog(), "[data-action='confirm-apply']").click(); });
      await wait(30);

      expect(scrolledTo).toEqual(["update", "outcome:update"]);
      expect(lines(where("update"))).toEqual([...expected]);
      expect(lines(where("header"))).toEqual([]);
      expect(lines(dom.document.body)).toHaveLength(1);
    });
  }

  /* A confirmed Restart launcher relaunches the Viewer. The snapshot that
     answers afterwards comes from a different web process and carries no
     action (a relaunch-capable launcher needs none), so the card that held the
     answer loses its action. The answer stays, once, beside the new-version
     banner, and is scrolled in again because the banner moved the card. */
  const relaunched = (): Snapshot => ({ ...snapshot("ready"), processes: { web: { ...proc(51377), port: 45123 }, runtimeHost: proc(48190) }, action: null } as unknown as Snapshot);
  const afterRelaunch = async (response: () => Response) => {
    let reconnected = false;
    globals.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") { reconnected = true; return response(); }
      return json(200, reconnected ? relaunched() : needsRestart());
    }) as typeof fetch;
    await mount(<SelfUpdateDialog onClose={() => {}} />);
    for (let tries = 0; tries < 40 && !dom.document.querySelector("[data-action='install-action']"); tries++) await wait(25);
    await act(async () => { button(dom.document, "[data-action='install-action']").click(); });
    await act(async () => { button(confirmDialog(), "[data-action='confirm-apply']").click(); });
    await wait(30);
    // The answer is drawn, and the action is still offered.
    expect(dom.document.querySelector("[data-banner='reload']")).toBeNull();
    for (let tries = 0; tries < 60 && !dom.document.querySelector("[data-banner='reload']"); tries++) await wait(50);
  };

  for (const [name, width, height] of VIEWPORTS) {
    test(`${name}: a Restart launcher's optional-check warning stays once, beside the new-version banner, when the action disappears`, async () => {
      viewport = { width, height };
      await afterRelaunch(() => json(202, { ...needsRestart(), optionalCheckFailures: ["Windows (native)"] }));

      const banner = dom.document.querySelector("[data-banner='reload']");
      const card = where("install-action");
      expect(banner).not.toBeNull();
      expect(dom.document.querySelector("[data-action='install-action']")).toBeNull();
      expect(card).not.toBeNull();
      expect(lines(card)).toEqual([WARNED]);
      expect(lines(dom.document.body)).toHaveLength(1);
      // Banner first, then the card holding only the answer.
      expect(banner!.compareDocumentPosition(card as never) & 4).toBe(4);
      expect(card!.textContent).toBe(WARNED);
      // The confirmation, the answer, then the new-version banner each brought the lines into the scroller.
      expect(scrolledTo).toEqual(["install-action", "outcome:install-action", "outcome:install-action"]);
    });
  }

  test("a Restart launcher's refusal stays once when the action it was refused for disappears", async () => {
    await afterRelaunch(() => json(409, { code: "deployment-refused", detail: "red", snapshot: needsRestart(),
      green: { state: "red", detail: "typecheck", checks: ["typecheck"] } }));
    expect(dom.document.querySelector("[data-action='install-action']")).toBeNull();
    expect(lines(where("install-action"))).toEqual([REFUSED]);
    expect(lines(dom.document.body)).toHaveLength(1);
  });

  test("an install card with no action and no answer is not drawn", async () => {
    globals.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) => json(200, relaunched())) as typeof fetch;
    await mount(<SelfUpdateDialog onClose={() => {}} />);
    await wait(60);
    expect(dom.document.querySelector("[data-section='header']")).not.toBeNull();
    expect(where("install-action")).toBeNull();
  });

  test("an answer that carries no lines scrolls nothing beyond the card", async () => {
    globals.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === "POST" ? json(202, snapshot("ready")) : json(200, snapshot("ready"))) as typeof fetch;
    await mount(<SelfUpdateDialog onClose={() => {}} />);
    for (let tries = 0; tries < 40 && !dom.document.querySelector("[data-action='update']"); tries++) await wait(25);
    await act(async () => { button(dom.document, "[data-action='update']").click(); });
    await act(async () => { button(confirmDialog(), "[data-action='confirm-apply']").click(); });
    await wait(30);
    expect(scrolledTo).toEqual(["update"]);
  });

  test("an Update confirmation still scrolls to the Update card", async () => {
    globals.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === "POST" ? json(202, snapshot("ready")) : json(200, snapshot("ready"))) as typeof fetch;
    await mount(<SelfUpdateDialog onClose={() => {}} />);
    for (let tries = 0; tries < 40 && !dom.document.querySelector("[data-action='update']"); tries++) await wait(25);
    await act(async () => { button(dom.document, "[data-action='update']").click(); });
    await act(async () => { button(confirmDialog(), "[data-action='confirm-apply']").click(); });
    await wait(30);
    expect(scrolledTo).toEqual(["update"]);
  });
});
