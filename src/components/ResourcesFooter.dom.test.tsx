import { afterEach, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import type { ResourceSession, ResourcesViewer } from "@/lib/types";

import { setLocale, translate, type MessageKey } from "@/lib/i18n";
import { parseSwapUsage, parseVmStat } from "@/lib/proc/memory";
import type { BackgroundWork } from "@/lib/maintenance/types";
import type { DiskPressure, DiskVolume } from "@/lib/state/diskPressure";
import type { MemoryPressure } from "@/lib/state/memoryPressure";

import { CleanupPanel, DiskPressureNotice, lowDiskVolumes, MemoryPressureNotice, resetResourcesForTests, ResourcesFooter, stickySnap } from "./ResourcesFooter";
import { fmtBytes } from "./resources/fmtBytes";

const dom = new Window();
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
  PointerEvent: dom.MouseEvent,
});

const NOW = Date.parse("2026-08-26T12:00:00.000Z") / 1_000;
const hoursAgo = (hours: number) => new Date((NOW - hours * 3_600) * 1_000).toISOString();

function host(over: Partial<ResourceSession> & Pick<ResourceSession, "target">): ResourceSession {
  return {
    panePid: 4_100,
    kind: "structured",
    path: null,
    engine: "claude",
    title: "Structured lane",
    project: "live-log-viewer-next",
    activity: "idle",
    lastActiveAt: hoursAgo(6),
    cwd: "/repo/worktree",
    rssBytes: 600 * 1024 * 1024,
    swapBytes: 0,
    procCount: 3,
    model: "opus",
    role: "builder",
    conversationId: null,
    stage: "implement",
    ownership: "owned",
    seat: false,
    turnBusy: false,
    ...over,
  };
}

interface KillCall {
  url: string;
  body: { action?: string; target?: string; includeSeat?: boolean; intent?: string; idleHours?: number };
}

function stubFetch(): KillCall[] {
  const calls: KillCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
    return Response.json({ ok: true });
  }) as typeof fetch;
  return calls;
}

const mounted: Array<() => void> = [];

function mount(
  sessions: ResourceSession[],
  extra: { sessionsStale?: boolean; sessionsCapturedAt?: string | null; viewer?: ResourcesViewer | null } = {},
): HTMLElement {
  const element = document.createElement("div");
  document.body.append(element);
  const root: Root = createRoot(element);
  flushSync(() => {
    root.render(<CleanupPanel sessions={sessions} now={NOW} {...extra} onRefresh={async () => {}} onClose={() => {}} />);
  });
  mounted.push(() => {
    flushSync(() => { root.unmount(); });
    element.remove();
  });
  return element as unknown as HTMLElement;
}

function click(element: Element | null): void {
  expect(element).not.toBeNull();
  flushSync(() => {
    element!.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
  });
}

/** Bulk kills run one request at a time; let the sequence drain. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function buttonLabelled(view: HTMLElement, text: string): HTMLElement | null {
  return [...view.querySelectorAll("button")].find((button) => button.textContent?.includes(text)) as HTMLElement ?? null;
}

afterEach(() => {
  resetResourcesForTests();
  for (const unmount of mounted.splice(0)) unmount();
  document.body.replaceChildren();
});

test("structured hosts get a row each, with role, stage, model and ownership", () => {
  const view = mount([
    host({ target: "structured:claude:lane" }),
    host({ target: "structured:codex:released", engine: "codex", title: "Released host", ownership: "released", role: null, stage: null, model: null }),
    host({ target: "structured:claude:orphan", title: null, ownership: "orphaned", cwd: "/repo/deleted-worktree" }),
    { target: "agents:4.0", panePid: 100, path: null, engine: "codex", title: "Legacy pane", project: null, activity: "idle", lastActiveAt: hoursAgo(6), cwd: "/repo", rssBytes: 1024, swapBytes: 0, procCount: 1 },
  ]);

  const rows = view.querySelectorAll('[data-testid="resource-host-row"]');
  expect([...rows].map((row) => row.getAttribute("data-target"))).toEqual([
    "structured:claude:lane",
    "structured:codex:released",
    "structured:claude:orphan",
  ]);
  expect(view.querySelectorAll('[data-testid="resource-pane-row"]')).toHaveLength(1);

  const lane = rows[0]!.textContent ?? "";
  expect(lane).toContain("Structured lane");
  expect(lane).toContain("builder");
  expect(lane).toContain("implement");
  expect(lane).toContain("Opus 5.5");
  expect(lane).toContain("owned");
  expect(rows[1]!.textContent).toContain("released");
  expect(rows[2]!.textContent).toContain("orphaned");
  /* The empty state used to name tmux; the list is transport-neutral now. */
  expect(view.textContent).not.toContain("tmux");
});

test("a host row names its model as the catalogue does, Fable 5.2 and Fable 5.1 apart", () => {
  const view = mount([
    host({ target: "structured:claude:new", model: "claude-fable-5-2" }),
    host({ target: "structured:claude:old", model: "claude-fable-5-1" }),
    host({ target: "structured:codex:other", engine: "codex", model: "gpt-6.1-sol" }),
  ]);
  const rows = [...view.querySelectorAll('[data-testid="resource-host-row"]')].map((row) => row.textContent ?? "");
  expect(rows[0]).toContain("Fable 5.2");
  expect(rows[0]).not.toContain("claude-fable-5-2");
  expect(rows[1]).toContain("Fable 5.1");
  expect(rows[1]).not.toContain("Fable 5.2");
  expect(rows[2]).toContain("gpt-6.1-sol");
});

test("the header counts hosts, idle hosts and the memory they hold", () => {
  const view = mount([
    host({ target: "structured:claude:lane" }),
    host({ target: "structured:claude:live", activity: "live", lastActiveAt: hoursAgo(0), rssBytes: 400 * 1024 * 1024 }),
  ]);

  const counts = view.querySelector('[data-testid="resources-counts"]')?.textContent ?? "";
  expect(counts).toContain("2 hosts");
  expect(counts).toContain("1 idle");
  expect(counts).toContain("1000 MiB");
});

test("an empty list says so without naming a transport", () => {
  const view = mount([]);

  expect(view.textContent).toContain("no agent sessions running");
  expect(view.textContent).not.toContain("tmux");
});

test("a per-row kill posts the host target to the structured kill endpoint", async () => {
  const calls = stubFetch();
  const view = mount([host({ target: "structured:claude:lane" })]);

  click(buttonLabelled(view, "Kill"));
  await settle();

  expect(calls).toEqual([{
    url: "/api/runtime/hosts",
    body: { action: "kill", target: "structured:claude:lane", intent: "row", includeSeat: true },
  }]);
});

test("kill idle skips the live host and the unticked orchestrator seat", async () => {
  const calls = stubFetch();
  const view = mount([
    host({ target: "structured:claude:lane" }),
    host({ target: "structured:claude:live", activity: "live", lastActiveAt: hoursAgo(0) }),
    host({ target: "structured:codex:seat", engine: "codex", seat: true }),
  ]);

  const bulk = buttonLabelled(view, "Kill idle");
  expect(bulk?.textContent).toContain("(1)");
  click(bulk);
  await settle();

  /* The threshold travels with the request: the server re-proves the idle age
     against it rather than trusting the snapshot the rail polled. */
  expect(calls.map((call) => call.body)).toEqual([
    { action: "kill", target: "structured:claude:lane", intent: "idle", includeSeat: false, idleHours: 2 },
  ]);
});

test("kill idle reports every target outcome and summary counts", async () => {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { target?: string };
    if (body.target === "structured:codex:gone") {
      return Response.json({ ok: true, via: "already-exited", killed: 0 });
    }
    if (body.target === "structured:claude:refused") {
      return Response.json({ error: "recorded process identity no longer matches" }, { status: 409 });
    }
    return Response.json({ ok: true, via: "process-group", killed: 2 });
  }) as typeof fetch;
  const view = mount([
    host({ target: "structured:claude:killed", title: "Killed lane" }),
    host({ target: "structured:codex:gone", engine: "codex", title: "Gone lane", ownership: "released" }),
    host({ target: "structured:claude:refused", title: "Refused lane" }),
  ]);

  click(buttonLabelled(view, "Kill idle"));
  for (let index = 0; index < 4; index += 1) await settle();

  const summary = view.querySelector('[data-testid="bulk-kill-summary"]')?.textContent ?? "";
  expect(summary).toContain("1 killed");
  expect(summary).toContain("1 already gone");
  expect(summary).toContain("1 refused");
  expect([...view.querySelectorAll('[data-testid="bulk-kill-outcome"]')].map((row) => row.textContent)).toEqual([
    expect.stringContaining("Killed lane · killed"),
    expect.stringContaining("Gone lane · already gone"),
    expect.stringContaining("Refused lane · refused: recorded process identity no longer matches"),
  ]);
});

test("a scan-only host shows its unknown seat status and stays row-kill only", () => {
  const view = mount([host({
    target: "structured:pid:4100",
    ownership: "orphaned",
    seat: null,
    turnBusy: null,
  })]);

  expect(view.textContent).toContain("seat unknown");
  expect((buttonLabelled(view, "Kill all agents") as HTMLButtonElement).disabled).toBeTrue();
  expect(buttonLabelled(view, "Kill")).not.toBeNull();
});

test("ticking an orchestrator seat brings it into the bulk kills", async () => {
  const calls = stubFetch();
  const view = mount([
    host({ target: "structured:claude:lane" }),
    host({ target: "structured:codex:seat", engine: "codex", seat: true }),
  ]);

  click(view.querySelector('[data-target="structured:codex:seat"] input[type="checkbox"]'));
  const bulk = buttonLabelled(view, "Kill idle");
  expect(bulk?.textContent).toContain("(2)");
  click(bulk);
  await settle();

  expect(calls.map((call) => [call.body.target, call.body.includeSeat, call.body.intent])).toEqual([
    ["structured:claude:lane", false, "idle"],
    ["structured:codex:seat", true, "idle"],
  ]);
});

test("kill all arms first, then force-kills the live hosts too but never an unticked seat", async () => {
  const calls = stubFetch();
  const view = mount([
    host({ target: "structured:claude:live", activity: "live", lastActiveAt: hoursAgo(0) }),
    host({ target: "structured:codex:seat", engine: "codex", seat: true }),
  ]);

  const nuke = buttonLabelled(view, "Kill all agents");
  expect(nuke?.textContent).toContain("(1)");
  click(nuke);
  expect(calls).toEqual([]);

  click(buttonLabelled(view, "Confirm"));
  await settle();
  expect(calls.map((call) => [call.body.target, call.body.intent])).toEqual([["structured:claude:live", "all"]]);
});

const VIEWER: ResourcesViewer = {
  actionable: false,
  capturedAt: hoursAgo(0),
  rssBytes: 4 * 1024 ** 3,
  swapBytes: 512 * 1024 ** 2,
  procCount: 5,
  processes: [
    { pid: 10, role: "server", name: "bun-container", rssBytes: 1_300 * 1024 ** 2, swapBytes: 0, procCount: 1 },
    { pid: 20, role: "runtime-host", name: "main", rssBytes: 700 * 1024 ** 2, swapBytes: 0, procCount: 1 },
    { pid: 11, role: "worker", name: "accountMigrationController.worker", rssBytes: 1_000 * 1024 ** 2, swapBytes: 512 * 1024 ** 2, procCount: 1 },
  ],
};

test("a stale table is marked in the header, which never scrolls, and on every row (#2110)", () => {
  /* fmtAge reads the wall clock, so the capture is four days before it. */
  const sessions = [
    host({ target: "structured:claude:lane", activity: "live" }),
    host({ target: "structured:codex:seat", engine: "codex" }),
    host({ target: "structured:claude:idle" }),
  ];
  const view = mount(sessions, { sessionsStale: true, sessionsCapturedAt: new Date(Date.now() - 96 * 3_600_000).toISOString() });

  const header = view.querySelector("[data-resources-panel] > header")!;
  const banner = header.querySelector('[data-testid="resources-sessions-stale"]')?.textContent ?? "";
  expect(banner).toContain("the last refresh failed");
  expect(banner).toContain("4d");
  /* The list is the only scrolling box; the stale text sits outside it. */
  const list = view.querySelector('[data-resources-panel] > div[class*="overflow-y-auto"]')!;
  expect(list.querySelector('[data-testid="resources-sessions-stale"]')).toBeNull();

  const rows = [...view.querySelectorAll('[data-testid="resource-host-row"]')];
  expect(rows).toHaveLength(3);
  for (const row of rows) {
    expect(row.getAttribute("data-stale")).toBe("true");
    expect(row.querySelector('[data-testid="resource-row-stale"]')?.textContent).toBe("stale capture");
    /* No green pulse: the capture says nothing about a turn running now. */
    expect(row.querySelector(".bg-success")).toBeNull();
  }
});

test("a current table carries no stale mark (#2110)", () => {
  const view = mount([host({ target: "structured:claude:lane", activity: "live" })]);

  expect(view.querySelector('[data-testid="resources-sessions-stale"]')).toBeNull();
  expect(view.querySelector('[data-testid="resource-row-stale"]')).toBeNull();
  expect(view.querySelector('[data-testid="resource-host-row"]')!.hasAttribute("data-stale")).toBe(false);
  expect(view.querySelector(".bg-success")).not.toBeNull();
});

test("an empty table after a failed collection never reads as no agents running (#2110)", () => {
  const view = mount([], { sessionsStale: true, sessionsCapturedAt: null });

  expect(view.textContent).toContain("the session list could not be collected");
  expect(view.textContent).not.toContain("no agent sessions running");
});

test("Delegatus's own processes are listed with their memory and no kill control (#1817)", () => {
  const view = mount([host({ target: "structured:claude:lane" })], { viewer: VIEWER });

  const section = view.querySelector('[data-testid="resources-viewer-section"]')!;
  expect(section.textContent).toContain("Delegatus itself");
  expect(section.textContent).toContain("4.0 GiB");
  expect(section.textContent).toContain("nothing here can be killed");
  const rows = [...section.querySelectorAll('[data-testid="resources-viewer-process"]')].map((row) => row.textContent);
  expect(rows).toEqual([
    "web server1.3 GiB",
    "runtime host700 MiB",
    "worker · accountMigrationController.worker1000 MiB + 512 MiB swap",
  ]);
  expect(section.querySelectorAll("button")).toHaveLength(0);
  /* The bulk kills count agent rows only. */
  expect(buttonLabelled(view, "Kill all agents")?.textContent).toContain("(1)");
});

test("the rail keeps the table's stamp and the Viewer section between polls", () => {
  const first = stickySnap(null, { system: null, sessions: [], sessionsStale: true, sessionsCapturedAt: null, viewer: VIEWER }, NOW);
  expect(first.data).toMatchObject({ sessionsStale: true, sessionsCapturedAt: null, viewer: VIEWER });
});

test("the System panel names the low volume, the largest consumers first, and the waiting checkouts", () => {
  const GiB = 1024 ** 3;
  const element = document.createElement("div");
  document.body.append(element);
  const root: Root = createRoot(element);
  mounted.push(() => {
    flushSync(() => { root.unmount(); });
    element.remove();
  });
  const pressure = {
    at: "2026-10-06T10:05:00.000Z", episode: "2026-10-06T10:00:00.000Z", warningBytes: 10 * GiB, criticalBytes: 2 * GiB,
    volumes: [
      { roles: ["state", "worktrees"], freeBytes: 1.5 * GiB, level: "critical" as const },
      { roles: ["temp"], freeBytes: 40 * GiB, level: "ok" as const },
    ],
    consumers: [
      { kind: "state" as const, bytes: 2 * GiB, measuredAt: "2026-10-06T10:04:00.000Z" },
      { kind: "worktrees" as const, bytes: 90 * GiB, measuredAt: "2026-10-06T10:04:00.000Z" },
      { kind: "temp" as const, bytes: GiB, measuredAt: "2026-10-06T10:04:00Z" },
      { kind: "dockerImages" as const, bytes: 3 * GiB, measuredAt: "2026-10-06T10:04:00Z" },
      { kind: "dockerCache" as const, bytes: 4 * GiB, measuredAt: "2026-10-06T10:04:00Z" },
    ],
  };
  flushSync(() => { root.render(<DiskPressureNotice pressure={pressure} />); });
  const notice = element.querySelector("[data-disk-pressure]")!;
  expect(notice.getAttribute("role")).toBe("status");
  expect(notice.textContent).toContain("Disk space low");
  expect(notice.textContent).toContain("State / Worktrees: 1.5 GiB free");
  expect(notice.textContent).not.toContain("Temp:");
  expect([...notice.querySelectorAll("div[title] > div")].map(row => row.textContent))
    .toEqual(["Worktrees 90 GiB", "Docker build cache 4.0 GiB", "Docker images 3.0 GiB", "State 2.0 GiB", "Temporary files (including scratch) 1.0 GiB"]);
  expect(notice.textContent).not.toContain("lower bound");
  expect(notice.textContent).toContain("New checkouts wait for space");
  flushSync(() => { root.render(<DiskPressureNotice pressure={{ ...pressure, volumes: [{ roles: ["temp"], freeBytes: 0.5 * GiB, level: "critical" }] }} />); });
  expect(element.textContent).toContain("Temp: 512 MiB free");
  expect(element.textContent).not.toContain("New checkouts wait");
  flushSync(() => { root.render(<DiskPressureNotice pressure={{ ...pressure, volumes: [{ roles: ["temp"], freeBytes: 0.5 * GiB, level: "critical", provisioning: true }] }} />); });
  expect(element.textContent).toContain("New checkouts wait for space");
  /* Back above the warning threshold, still inside the episode: nothing shown. */
  flushSync(() => { root.render(<DiskPressureNotice pressure={{ ...pressure, volumes: [{ ...pressure.volumes[0]!, freeBytes: 11 * GiB, level: "ok" as const }] }} />); });
  expect(element.querySelector("[data-disk-pressure]")).toBeNull();
});

test("the phone draws low disk space as grid lines, coloured by level", () => {
  const GiB = 1024 ** 3;
  const element = document.createElement("div");
  document.body.append(element);
  const root: Root = createRoot(element);
  mounted.push(() => {
    flushSync(() => { root.unmount(); });
    element.remove();
  });
  const errors: unknown[][] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  mounted.push(() => { console.error = consoleError; });
  const pressure = {
    at: "2026-10-06T10:05:00.000Z", episode: "2026-10-06T10:00:00.000Z", warningBytes: 10 * GiB, criticalBytes: 2 * GiB,
    /* Two low volumes with the same roles, as two host temp views are: each keeps its own line. */
    volumes: [
      { roles: ["state", "worktrees"], freeBytes: 1.5 * GiB, totalBytes: 100 * GiB, level: "critical" as const },
      { roles: ["temp"], freeBytes: 8 * GiB, totalBytes: 64 * GiB, level: "warning" as const },
      { roles: ["temp"], freeBytes: 6 * GiB, level: "warning" as const },
      { roles: ["repository"], freeBytes: 40 * GiB, level: "ok" as const },
    ],
    consumers: [
      { kind: "state" as const, bytes: 2 * GiB, measuredAt: "2026-10-06T10:04:00.000Z" },
      { kind: "worktrees" as const, bytes: 90 * GiB, measuredAt: "2026-10-06T10:04:00.000Z" },
    ],
  };
  flushSync(() => { root.render(<DiskPressureNotice pressure={pressure} lines />); });
  const notice = element.querySelector("[data-disk-pressure]")!;
  expect(notice.getAttribute("role")).toBe("status");
  expect(notice.getAttribute("aria-label")).toBe("Disk space low · State / Worktrees: 1.5 GiB free · Temp: 8.0 GiB free · Temp: 6.0 GiB free · Most space: Worktrees 90 GiB, State 2.0 GiB · New checkouts wait for space and retry automatically.");
  const lines = [...notice.querySelectorAll<HTMLElement>("[data-disk-level]")];
  expect(lines.map((line) => line.dataset.diskLevel)).toEqual(["critical", "warning", "warning"]);
  expect(lines.map((line) => line.querySelector("[data-meter-label]")!.textContent)).toEqual(["Disk", "Disk", "Disk"]);
  expect(lines.map((line) => line.querySelector("[data-meter-value]")!.textContent)).toEqual(["1.5 GiB free", "8.0 GiB free", "6.0 GiB free"]);
  const rest = " · Most space: Worktrees 90 GiB, State 2.0 GiB · New checkouts wait for space and retry automatically.";
  expect(lines.map((line) => line.title)).toEqual(["Disk space low · State / Worktrees: 1.5 GiB free", "Disk space low · Temp: 8.0 GiB free", "Disk space low · Temp: 6.0 GiB free"].map((title) => title + rest));
  /* The bar is the used share of a volume whose size is known, as RAM's is (1.5 of 100 GiB free draws 99, 8 of 64 GiB free draws 88); a critical volume is red and a warning amber, the reading and the bar alike. */
  expect(lines.map((line) => line.querySelector("[data-meter-bar]")?.getAttribute("data-meter-bar") ?? null)).toEqual(["99", "88", null]);
  expect(lines.map((line) => line.querySelector("[data-meter-value] span")!.className)).toEqual(["text-danger", "text-warning", "text-warning"]);
  expect(lines.slice(0, 2).map((line) => (line.querySelector("[data-meter-bar] span") as HTMLElement).style.backgroundColor)).toEqual(["var(--color-danger)", "var(--color-warning)"]);
  expect([...notice.querySelectorAll("div[title] > div")].map(row => row.textContent)).toEqual(["Worktrees 90 GiB", "State 2.0 GiB"]);
  /* Two volumes with the same roles are two keyed lines. */
  expect(errors.filter((args) => String(args[0]).includes("same key"))).toEqual([]);
  /* A warning admits new checkouts, so nothing waits; unmeasured consumers say so in the tooltip. */
  flushSync(() => { root.render(<DiskPressureNotice pressure={{ ...pressure, volumes: [pressure.volumes[1]!], consumers: [] }} lines />); });
  expect(element.querySelector<HTMLElement>("[data-disk-level]")!.title).toBe("Disk space low · Temp: 8.0 GiB free · Measuring Delegatus disk use…");
  flushSync(() => { root.render(<DiskPressureNotice pressure={{ ...pressure, volumes: [pressure.volumes[3]!] }} lines />); });
  expect(element.querySelector("[data-disk-pressure]")).toBeNull();
});

/* The Disk bar fills by used share like RAM and swap: a nearly full disk draws an almost full bar,
   while the reading, the title and the aria-label keep naming the free space. */
test("the phone's Disk bar fills by used share, the free-space texts unchanged", () => {
  const GiB = 1024 ** 3;
  const element = document.createElement("div");
  document.body.append(element);
  const root: Root = createRoot(element);
  mounted.push(() => {
    flushSync(() => { root.unmount(); });
    element.remove();
  });
  const total = 460 * GiB;
  const pressure: DiskPressure = {
    at: "2026-12-01T10:05:00.000Z", episode: "2026-12-01T10:00:00.000Z",
    warningBytes: 100 * GiB, criticalBytes: 2 * GiB, volumes: [], consumers: [],
  };
  const draw = (volume: DiskVolume) => {
    flushSync(() => { root.render(<DiskPressureNotice pressure={{ ...pressure, volumes: [volume] }} lines />); });
    const notice = element.querySelector<HTMLElement>("[data-disk-pressure]")!;
    const line = notice.querySelector<HTMLElement>("[data-disk-level]")!;
    const fill = line.querySelector<HTMLElement>("[data-meter-bar] span");
    return {
      notice,
      line,
      width: fill ? Number.parseFloat(fill.style.width) : null,
      color: fill?.style.backgroundColor ?? null,
      value: line.querySelector("[data-meter-value]")!.textContent,
    };
  };

  const nearlyFull = draw({ roles: ["state"], totalBytes: total, freeBytes: 1.5 * GiB, level: "critical" });
  expect(nearlyFull.width).toBeCloseTo(99.7, 1);
  expect(nearlyFull.color).toBe("var(--color-danger)");
  expect(nearlyFull.value).toBe("1.5 GiB free");
  expect(nearlyFull.line.title).toContain("State: 1.5 GiB free");
  expect(nearlyFull.notice.getAttribute("aria-label")).toContain("State: 1.5 GiB free");

  const warning = draw({ roles: ["state"], totalBytes: total, freeBytes: 69 * GiB, level: "warning" });
  expect(warning.width).toBeCloseTo(85, 0);
  expect(warning.color).toBe("var(--color-warning)");
  expect(warning.value).toBe("69 GiB free");
  expect(warning.line.title).toContain("State: 69 GiB free");
  expect(warning.notice.getAttribute("aria-label")).toContain("State: 69 GiB free");

  /* A fuller disk draws a longer bar. */
  expect(nearlyFull.width!).toBeGreaterThan(warning.width!);

  /* A volume of unknown size draws no bar. */
  const unsized = draw({ roles: ["state"], freeBytes: 1.5 * GiB, level: "critical" });
  expect(unsized.line.querySelector("[data-meter-bar]")).toBeNull();
  expect(unsized.value).toBe("1.5 GiB free");
});

test("volumes of one filesystem are named once, with the lowest reading and the worst level", () => {
  const GiB = 1024 ** 3;
  const pressure = (volumes: DiskVolume[]): DiskPressure => ({
    at: "2026-12-01T10:05:00.000Z", episode: "2026-12-01T10:00:00.000Z", warningBytes: 10 * GiB, criticalBytes: 2 * GiB, volumes, consumers: [],
  });
  const state: DiskVolume = { roles: ["state", "worktrees"], totalBytes: 100 * GiB, freeBytes: 8 * GiB, level: "warning" };
  const temp: DiskVolume = { ...state, roles: ["worktrees", "temp"], level: "critical" };
  const read = (volumes: DiskVolume[]) => lowDiskVolumes(pressure(volumes)).map(({ roles, freeBytes, level }) => [roles.join("/"), (freeBytes ?? 0) / GiB, level]);
  /* One device; two device ids with readings close in time; readings with no device at all. */
  expect(read([{ ...state, volume: "101" }, { ...temp, volume: "101", freeBytes: 1.5 * GiB }])).toEqual([["state/worktrees/temp", 1.5, "critical"]]);
  expect(read([{ ...state, volume: "101", totalBytes: 1024 * GiB, freeBytes: 10 * GiB }, { ...temp, volume: "102", totalBytes: 1024 * GiB }])).toEqual([["state/worktrees/temp", 8, "critical"]]);
  expect(read([state, temp])).toEqual([["state/worktrees/temp", 8, "critical"]]);
  /* A view that matches two others joins them. */
  expect(read([{ ...state, volume: "102", roles: ["repository"] }, { ...temp, volume: "101", freeBytes: 1.5 * GiB }, { ...state, volume: "101" }])).toEqual([["repository/worktrees/temp/state", 1.5, "critical"]]);
  /* Distinct filesystems stay apart, and a volume with room is not named. */
  expect(read([{ ...state, volume: "101" }, { ...temp, volume: "102", totalBytes: 120 * GiB }, { ...state, volume: "103", totalBytes: 200 * GiB, level: "ok" }])).toEqual([["state/worktrees", 8, "warning"], ["worktrees/temp", 8, "critical"]]);
  expect(lowDiskVolumes({ ...pressure([state]), episode: null })).toEqual([]);
});

/* The memory meters state RAM and swap; the notice names the thresholds a pressure episode crossed and the cleanup
   it started, and has nothing to say outside one: `/tmp` has no reading of its own. */
for (const lines of [false, true]) {
  test(`the memory notice speaks during a pressure episode alone${lines ? ", as a note under the phone's lines" : ""}`, () => {
    const GiB = 1024 ** 3;
    const element = document.createElement("div");
    document.body.append(element);
    const root: Root = createRoot(element);
    mounted.push(() => {
      flushSync(() => { root.unmount(); });
      setLocale("en");
      element.remove();
    });
    const draw = (pressure: MemoryPressure) => {
      const notice = pressure.episode ? pressure : null;
      flushSync(() => { root.render(<MemoryPressureNotice readings={{ notice, memoryCause: null }} lines={lines} />); });
      return element.querySelector<HTMLElement>("[data-memory-pressure]");
    };
    const calm: MemoryPressure = {
      at: "2026-11-26T10:00:00.000Z", episode: null, reasons: [], swapWarnPercent: 50, tmpWarnBytes: 4e9,
      ram: { usedBytes: 20 * GiB, totalBytes: 64 * GiB }, swap: { usedBytes: 4 * GiB, totalBytes: 32 * GiB },
      tmp: { usedBytes: GiB, totalBytes: 32 * GiB, tmpfs: true, view: "host" },
    };
    expect(draw(calm)).toBeNull();
    expect(element.textContent).toBe("");

    const hot: MemoryPressure = { ...calm, episode: calm.at, reasons: ["swap", "tmp"],
      swap: { usedBytes: 29 * GiB, totalBytes: 32 * GiB }, tmp: { ...calm.tmp!, usedBytes: 8 * GiB } };
    const block = draw(hot)!;
    expect(block.getAttribute("role")).toBe("status");
    for (const part of ["Memory pressure", "Swap is over 50% used", "/tmp holds over 4 GB in memory"]) expect(block.textContent).toContain(part);
    /* No amount: the meters above hold them. */
    expect(block.textContent).not.toContain("GiB");
    const cleanup = "Temp cleanup of /tmp and /var/tmp runs now, at most every 15 minutes.";
    if (lines) expect(block.title).toBe(cleanup);
    else expect(block.textContent).toContain(cleanup);
    setLocale("uk");
    for (const part of ["Тиск на пам'ять", "Swap зайнятий більше ніж на 50%", "/tmp займає в пам'яті понад 4 GB"]) expect(draw({ ...hot })!.textContent).toContain(part);
    /* Only the crossed threshold is named. */
    setLocale("en");
    expect(draw({ ...hot, reasons: ["swap"] })!.textContent).not.toContain("/tmp holds over");
  });
}

/* Scope act and the clock to the poll tests. The other cases use flushSync. */
function pollClock() {
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = true;
  jest.useFakeTimers({ now: NOW * 1000 });
  return () => {
    jest.useRealTimers();
    env.IS_REACT_ACT_ENVIRONMENT = previous;
  };
}

const nextPoll = async () => { await act(async () => { jest.advanceTimersToNextTimer(); }); };

for (const scenario of ["stalls only", "critical disk only", "stalls with meters"] as const) {
  test(`phone shows and clears pressure without cleanup: ${scenario}`, async () => {
    const restore = pollClock();
    const realFetch = globalThis.fetch;
    const GiB = 1024 ** 3;
    const disk = scenario === "critical disk only";
    const system = scenario === "stalls with meters" ? {
      ramTotal: 16 * GiB, ramAvailable: 6 * GiB, swapTotal: 8 * GiB, swapUsed: GiB, capturedAt: hoursAgo(0),
    } : null;
    let active = !system;
    globalThis.fetch = (async () => Response.json({
      sessions: [], system, memoryStalled: active && !disk,
      diskPressure: active && disk ? { episode: hoursAgo(0), consumers: [], volumes: [
        { roles: ["state"], freeBytes: GiB, totalBytes: 100 * GiB, level: "critical" },
      ] } : undefined,
    })) as unknown as typeof fetch;
    const element = document.createElement("div");
    document.body.append(element);
    const root = createRoot(element);
    const fold = () => element.querySelector<HTMLButtonElement>("[data-resources-fold]");
    const dot = () => fold()?.querySelector("[data-resources-attention]");
    const toggle = () => act(() => fold()!.click());
    try {
      setLocale("en");
      await act(async () => root.render(<ResourcesFooter />));
      const status = element.querySelector('[role="status"]');
      await nextPoll();
      if (system) {
        expect(dot()).toBeNull();
        toggle();
        active = true;
        await nextPoll();
      }
      const reason = disk ? translate("en", "resources.diskLow") : "Memory pressure: Programs are waiting for memory";
      expect(dot()?.getAttribute("data-resources-attention")).toBe(disk ? "danger" : "warning");
      expect(dot()?.getAttribute("aria-label")).toBe(reason);
      if (!system) toggle();
      const open = element.querySelector("[data-resources-readings]")!;
      if (disk) expect(open.querySelector('[data-disk-level="critical"]')).not.toBeNull();
      else {
        const note = open.querySelector<HTMLElement>("[data-memory-pressure]");
        expect(note?.textContent).toBe(reason);
        expect(note?.title).toBe("");
      }
      expect(status?.textContent).toBe(reason);
      expect(open.querySelector("button")?.getAttribute("aria-describedby")).toBe(status!.id);
      active = false;
      await nextPoll();
      expect(status?.textContent).toBe("");
      expect(element.querySelector("[data-resources-attention], [data-memory-pressure], [data-disk-pressure]")).toBeNull();
      if (system) expect(open.textContent).toContain("1.0 GiB / 8.0 GiB");
      else {
        expect(fold()).toBeNull();
        active = true;
        await nextPoll();
        expect(fold()?.getAttribute("aria-expanded")).toBe("false");
        expect(status?.textContent).toBe(reason);
      }
    } finally {
      act(() => root.unmount());
      element.remove();
      restore();
      globalThis.fetch = realFetch;
    }
  });
}

for (const success of [true, false]) {
  test(`the phone paints its last sample before a refresh that ${success ? "succeeds" : "fails"}`, async () => {
    const realFetch = globalThis.fetch;
    const restore = pollClock();
    const first = Promise.withResolvers<Response>();
    const refresh = Promise.withResolvers<Response>();
    let polls = 0;
    globalThis.fetch = (() => ++polls === 1 ? first.promise : refresh.promise) as unknown as typeof fetch;
    const GiB = 1024 ** 3;
    const sample = (available: number) => Response.json({ sessions: [], system: {
      ramTotal: 16 * GiB, ramAvailable: available * GiB, swapTotal: 0, swapUsed: 0, capturedAt: hoursAgo(0),
    } });
    const element = document.createElement("div");
    document.body.append(element);
    const root = createRoot(element);
    const line = () => element.querySelector("[data-resources-fold]")?.textContent;
    try {
      await act(async () => root.render(<ResourcesFooter />));
      await nextPoll();
      expect(polls).toBe(1);
      await act(async () => first.resolve(sample(12)));
      expect(line()).toBe("SystemRAM 25%");
      await act(async () => root.render(null));
      expect(line()).toBeUndefined();
      await act(async () => root.render(<ResourcesFooter />));
      expect(line()).toBe("SystemRAM 25%");
      expect(polls).toBe(1);
      await act(async () => { jest.advanceTimersByTime(0); });
      expect(polls).toBe(2);
      expect(line()).toBe("SystemRAM 25%");
      await act(async () => refresh.resolve(success ? sample(8) : new Response(null, { status: 503 })));
      expect(polls).toBe(2);
      expect(line()).toBe(success ? "SystemRAM 50%" : "SystemRAM 25%");
      if (!success) {
        act(() => element.querySelector<HTMLButtonElement>("[data-resources-fold]")!.click());
        expect(element.querySelector("[data-testid='resources-stale-dot']")).not.toBeNull();
      }
    } finally {
      act(() => root.unmount());
      element.remove();
      restore();
      globalThis.fetch = realFetch;
    }
  });
}

test("the phone's block names why its memory reading is stale", async () => {
  const restore = pollClock();
  const realFetch = globalThis.fetch;
  let polls = 0;
  globalThis.fetch = (async () => {
    polls += 1;
    if (polls > 1) return new Response("{}", { status: 503 });
    return Response.json({
      system: { ramTotal: 32 * 1024 ** 3, ramAvailable: 9 * 1024 ** 3, swapTotal: 8 * 1024 ** 3, swapUsed: 1024 ** 3, capturedAt: new Date().toISOString() },
      sessions: [],
    });
  }) as unknown as typeof fetch;
  const element = document.createElement("div");
  document.body.append(element);
  const root: Root = createRoot(element);
  try {
    act(() => { root.render(<ResourcesFooter />); });
    await nextPoll();
    act(() => { element.querySelector<HTMLButtonElement>("[data-resources-fold]")!.click(); });
    await nextPoll();

    const dot = element.querySelector<HTMLElement>('[data-testid="resources-stale-dot"]')!;
    expect(dot.title).toContain("resource data is stale");
    expect(element.querySelector("[data-resources-readings] button")!.getAttribute("title")).toContain("resource data is stale");
    /* Used of the total, once per resource: the bar beside it draws the same share. */
    expect(element.querySelector("[data-resources-readings] button")!.getAttribute("title")).toContain("RAM 23 GiB of 32 GiB used");
    expect(element.querySelector("[data-resources-readings] button")!.getAttribute("title")).toContain("Swap 1.0 GiB of 8.0 GiB used");
    expect([...element.querySelectorAll("[data-meter-bar]")].map((bar) => bar.getAttribute("data-meter-bar"))).toEqual(["72", "13"]);
    expect([...element.querySelectorAll("[data-meter-value]")].map((value) => value.textContent)).toEqual(["23 GiB / 32 GiB", "1.0 GiB / 8.0 GiB"]);
    expect(element.textContent).not.toContain("9.0 GiB");
    expect(element.querySelector("[data-meter-note]")!.textContent).toContain("captured");
  } finally {
    act(() => { root.unmount(); });
    element.remove();
    restore();
    globalThis.fetch = realFetch;
  }
});

/* CPU load sits beside RAM in the phone's block: the one-minute load average against the core count. */
{
  for (const locale of ["en", "uk"] as const) {
    test(`the open readings show CPU load beside RAM in ${locale}`, async () => {
      const restore = pollClock();
      const realFetch = globalThis.fetch;
      setLocale(locale);
      const load = { loadAverage: 5.8, cpuCores: 24 };
      globalThis.fetch = (async () => Response.json({
        system: { ramTotal: 32 * 1024 ** 3, ramAvailable: 9 * 1024 ** 3, swapTotal: 8 * 1024 ** 3, swapUsed: 1024 ** 3, capturedAt: new Date().toISOString(), ...load },
        sessions: [],
      })) as unknown as typeof fetch;
      const element = document.createElement("div");
      document.body.append(element);
      const root: Root = createRoot(element);
      try {
        act(() => { root.render(<ResourcesFooter />); });
        await nextPoll();
        act(() => { element.querySelector<HTMLButtonElement>("[data-resources-fold]")!.click(); });
        const text = element.querySelector("[data-resources-readings]")!.textContent ?? "";
        const word = locale === "en" ? "load 5.8 / 24" : "навантаження 5.8 / 24";
        expect(text).toContain(word);
        expect(text.indexOf("RAM")).toBeLessThan(text.indexOf("CPU"));
        expect(text.indexOf("CPU")).toBeLessThan(text.indexOf("Swap"));
      } finally {
        act(() => { root.unmount(); });
        element.remove();
        restore();
        globalThis.fetch = realFetch;
        setLocale("en");
      }
    });
  }
}

test("the CPU bar turns amber at 70% of the cores and red at the core count", async () => {
  const restore = pollClock();
  const realFetch = globalThis.fetch;
  setLocale("en");
  const colourFor = async (loadAverage: number | null) => {
    globalThis.fetch = (async () => Response.json({
      system: { ramTotal: 32 * 1024 ** 3, ramAvailable: 20 * 1024 ** 3, swapTotal: 0, swapUsed: 0, capturedAt: new Date().toISOString(), ...(loadAverage === null ? {} : { loadAverage, cpuCores: 10 }) },
      sessions: [],
    })) as unknown as typeof fetch;
    const element = document.createElement("div");
    document.body.append(element);
    const root: Root = createRoot(element);
    resetResourcesForTests();
    try {
      act(() => { root.render(<ResourcesFooter />); });
      await nextPoll();
      act(() => { element.querySelector<HTMLButtonElement>("[data-resources-fold]")!.click(); });
      const lines = [...element.querySelectorAll("[data-meter-line]")];
      const cpu = lines.find((line) => line.textContent?.includes("CPU"));
      return cpu ? (cpu.querySelector("[data-meter-bar] span") as HTMLElement).style.backgroundColor : "absent";
    } finally {
      act(() => { root.unmount(); });
      element.remove();
    }
  };
  try {
    expect(await colourFor(6.9)).toBe("var(--color-muted)");
    expect(await colourFor(7)).toBe("var(--color-warning)");
    expect(await colourFor(10)).toBe("var(--color-danger)");
    expect(await colourFor(25)).toBe("var(--color-danger)");
    /* A host with no load average draws no CPU line at all. */
    expect(await colourFor(null)).toBe("absent");
  } finally {
    restore();
    globalThis.fetch = realFetch;
  }
});

test("the folded block is one line with its dot amber or red by the worst reading, and a tap opens and folds the readings", async () => {
  const restore = pollClock();
  const realFetch = globalThis.fetch;
  setLocale("en");
  const GiB = 1024 ** 3;
  const calm = { ramTotal: 16 * GiB, ramAvailable: 12 * GiB, swapTotal: 8 * GiB, swapUsed: GiB, loadAverage: 2, cpuCores: 8, capturedAt: new Date().toISOString() };
  const fold = async (payload: Record<string, unknown>, swapColor = "muted") => {
    globalThis.fetch = (async () => Response.json({ sessions: [], system: calm, ...payload })) as unknown as typeof fetch;
    const element = document.createElement("div");
    document.body.append(element);
    const root: Root = createRoot(element);
    resetResourcesForTests();
    try {
      act(() => { root.render(<ResourcesFooter />); });
      await nextPoll();
      const line = element.querySelector<HTMLButtonElement>("[data-resources-fold]")!;
      const dot = line.querySelector<HTMLElement>("[data-resources-attention]");
      const read = { level: dot?.dataset.resourcesAttention ?? "none", spoken: dot?.getAttribute("aria-label") ?? null, text: line.textContent };
      expect(line.getAttribute("aria-expanded")).toBe("false");
      expect(element.querySelector("[data-resources-readings]")).toBeNull();
      act(() => { line.click(); });
      expect(line.getAttribute("aria-expanded")).toBe("true");
      expect([...element.querySelectorAll("[data-resources-readings] [data-meter-label]")].map((label) => label.textContent).slice(0, 3)).toEqual(["RAM", "CPU", "Swap"]);
      const fill = element.querySelectorAll<HTMLElement>("[data-resources-readings] [data-meter-bar] span")[2]!;
      expect(fill.style.backgroundColor).toBe(`var(--color-${swapColor})`);
      expect(line.querySelector("[data-resources-attention]")?.getAttribute("data-resources-attention") ?? "none").toBe(read.level);
      act(() => { line.click(); });
      expect(element.querySelector("[data-resources-readings]")).toBeNull();
      return read;
    } finally {
      act(() => { root.unmount(); });
      element.remove();
    }
  };
  const disk = (level: "warning" | "critical") => ({
    diskPressure: { episode: "e", consumers: [], volumes: [{ roles: ["state"], level, freeBytes: GiB, totalBytes: 100 * GiB, volume: "v", provisioning: false }] },
  });
  try {
    expect(await fold({})).toEqual({ level: "none", spoken: null, text: "SystemRAM 25%CPU 25%" });
    expect(await fold({ system: { ...calm, ramAvailable: 3 * GiB } })).toMatchObject({ level: "warning", spoken: "Memory pressure: Less than 30% of RAM is free" });
    expect((await fold({ system: { ...calm, ramAvailable: GiB } })).level).toBe("danger");
    expect((await fold({ system: { ...calm, loadAverage: 8 } })).level).toBe("danger");
    const swapped = { ...calm, swapUsed: 6 * GiB };
    const episode = { episode: "open", reasons: ["swap"], swapWarnPercent: 50 };
    expect(await fold({ system: swapped, memoryPressure: episode })).toMatchObject({ level: "none", spoken: null });
    expect(await fold({ system: { ...swapped, swapUsed: 8 * GiB }, memoryPressure: episode, memoryStalled: false })).toMatchObject({ level: "none", spoken: null });
    expect(await fold({ system: swapped, memoryStalled: true }, "warning")).toMatchObject({ level: "warning", spoken: "Swap 75% · Memory pressure: Programs are waiting for memory" });
    expect(await fold({ system: { ...swapped, swapUsed: 8 * GiB }, memoryStalled: true }, "danger")).toMatchObject({ level: "danger", spoken: "Swap 100% · Memory pressure: Programs are waiting for memory" });
    expect(await fold({ system: swapped, memoryPressure: episode, memoryStalled: true }, "warning")).toMatchObject({ spoken: "Swap 75% · Memory pressure: Swap is over 50% used" });
    expect(await fold({ memoryStalled: true })).toMatchObject({ level: "warning", spoken: "Memory pressure: Programs are waiting for memory" });
    expect(await fold({ system: { ...swapped, ramAvailable: GiB }, memoryStalled: false })).toMatchObject({ level: "danger", spoken: "Memory pressure: Less than 10% of RAM is free" });

    // macOS reports available pages and swap usage without a PSI file.
    const mac = (pages: number) => ({
      ...calm, ...parseSwapUsage("total = 8.00G used = 6.00G free = 2.00G"),
      ramAvailable: parseVmStat(`Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: ${pages}.\nPages inactive: 0.\n`),
    });
    expect(await fold({ system: mac(524288) })).toMatchObject({ level: "none", spoken: null });
    expect(await fold({ system: mac(65536) }, "warning")).toMatchObject({ level: "danger", spoken: "Swap 75% · Memory pressure: Less than 10% of RAM is free" });
    /* The service's weights are not a reading of this block and put no dot on it. */
    expect((await fold({ servicePriority: { viewer: { cpu: 100, io: 100 }, agents: { cpu: 20, io: 20 }, warning: true } })).level).toBe("none");
    expect(await fold(disk("warning"))).toMatchObject({ level: "warning", spoken: translate("en", "resources.diskLow") });
    expect((await fold(disk("critical"))).level).toBe("danger");
  } finally {
    restore();
    globalThis.fetch = realFetch;
  }
});

test.each(["en", "uk"] as const)("%s: the panel lists each background worker with its usage and how its jobs ended", (locale) => {
  setLocale(locale);
  const background: BackgroundWork = {
    cleaner: "off",
    workers: [
      { id: "disk-cleanup", running: true, cpuPercent: 12.4, rssBytes: 180 * 1024 ** 2, job: "attempt-temp",
        waiting: [{ kind: "temp", reason: "memory" }], passes: [
          { kind: "disk-cleaner", at: hoursAgo(0.1), outcome: "owners-unreadable", removed: 0, errors: 1, nextAt: hoursAgo(-0.9) },
          { kind: "worktrees", at: hoursAgo(1), outcome: "done", removed: 0, errors: 37, nextAt: hoursAgo(-3) },
          { kind: "attempt-temp", at: hoursAgo(2), outcome: "done", removed: 3, errors: 0 },
          { kind: "temporary-data", at: hoursAgo(3), outcome: "memory-cap", removed: 0, errors: 1 },
        ] },
      { id: "file-scan", running: false, cpuPercent: null, rssBytes: null, job: null, waiting: [],
        passes: [{ kind: "file-scan", at: hoursAgo(0.01), outcome: "done", removed: 0, errors: 0 }] },
      { id: "account-migrations", running: true, cpuPercent: null, rssBytes: null, job: null, waiting: [], passes: [] },
      { id: "release-retention", running: false, cpuPercent: null, rssBytes: null, job: null, waiting: [], passes: [] },
    ],
  };
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  flushSync(() => { root.render(<CleanupPanel sessions={[]} now={NOW} background={background} onRefresh={async () => {}} onClose={() => {}} />); });
  mounted.push(() => { flushSync(() => { root.unmount(); }); element.remove(); });
  const t = (key: string, params?: Record<string, string | number>) => translate(locale, key as MessageKey, params);
  const section = element.querySelector('[data-testid="resources-background"]')!;
  const worker = (id: string) => section.querySelector(`[data-background-worker="${id}"]`)!.textContent!;
  expect(section.textContent).toContain(t("resources.background.cleaner.off"));
  expect(worker("disk-cleanup")).toContain(t("resources.background.usage", { cpu: 12, memory: fmtBytes(180 * 1024 ** 2) }));
  expect(worker("disk-cleanup")).toContain(t("resources.background.now", { pass: t("resources.background.pass.attempt-temp") }));
  expect(worker("disk-cleanup")).toContain(t("resources.background.outcome.owners-unreadable"));
  expect(worker("disk-cleanup")).toContain(t("resources.background.nextMinutes", { n: 54 }));
  expect(worker("disk-cleanup")).toContain(t("resources.background.outcome.errors", { errors: 37 }));
  expect(worker("disk-cleanup")).toContain(t("resources.background.nextHours", { n: 3 }));
  expect(worker("disk-cleanup")).toContain(t("resources.background.outcome.removed", { n: 3 }));
  expect(worker("disk-cleanup")).toContain(t("resources.background.outcome.memory-cap"));
  expect(worker("disk-cleanup")).toContain(t("resources.background.waiting.memory", { pass: t("resources.background.pass.temp") }));
  expect(worker("file-scan")).toContain(t("resources.background.idle"));
  expect(worker("file-scan")).toContain(`${t("resources.background.pass.file-scan")}: ${t("resources.background.outcome.done")}`);
  expect(worker("account-migrations")).toContain(t("resources.background.running"));
  expect(worker("release-retention")).toContain(t("resources.background.idle"));
  setLocale("en");
});
