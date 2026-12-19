import { expect, test } from "bun:test";

import type { BoardTask } from "@/lib/tasks/types";

import { seatTickRequestPage, withOperatorRequests } from "./operatorRequests";
import { emptySeatTickState, type SeatTickCheckInput, type SeatTickTaskInput } from "./types";
import { seatTickProposalRef } from "./cards";
import { ORCHESTRATOR_SEAT_TICK_CONTRACT, ORCHESTRATOR_VIEWER_CLOCK_HEADING } from "@/lib/orchestrator/prompt";

import { SEAT_TICK_CONTRACT_POINTER, SEAT_TICK_NO_SELF_SCHEDULE, SEAT_TICK_PROMPT_PREVIEW_LIMIT, seatTickBullet, seatTickProposalMessage, seatTickWakeMessage, seatTickWakePayload } from "./report";

/**
 * The seat tick's two briefs (#1245), rendered by the module that already
 * renders the monitor's own report.
 */

const PROJECT = "viewer";

test("a new monitor note and unavailable evidence leave a complete detail summary beside twenty roster rows", () => {
  const now = Date.parse("2026-10-25T06:00:00Z");
  const lanes = Array.from({ length: 20 }, (_, n) => ({ id: `lane${String(n).padStart(4, "0")}`,
    title: `Exporter ${n} ${"long title ".repeat(10)}`, reason: "decision: build stopped", sinceMs: now - (120 - n) * 60_000 }));
  const input = { project: PROJECT, now, seatOwnedLanes: lanes,
    sourceBudgetNote: "Sources skipped after their check budget share: liveness, workerAsks, recordRuleReports. Retried next check.",
    items: [{ kind: "ask" as const, id: lanes[0]!.id, label: "Inspect the failed build. ".repeat(101) }],
    reasons: [{ kind: "worker-ask" as const, detail: "a stage waits on the seat" }], deferred: 19, signals: [],
    gaps: [{ source: "pull-requests" as const, gap: "command-failed" as const, detail: "command-failed" },
      { source: "children" as const, gap: "registry-unreadable" as const, detail: "registry-unreadable" }],
    operatorInstructions: "Inspect failed work. ".repeat(24).slice(0, 480),
    monitorPrompt: "Inspect the build and review queues. ".repeat(200),
    mandateCarriesContract: true, workers: { limit: 3, source: "default", machine: 3, running: 0 },
    snapshotAt: new Date(now).toISOString(),
  };
  const payload = seatTickWakePayload(input);
  expect(payload.text.length).toBeLessThanOrEqual(4_000);
  expect(payload.text).toContain(input.sourceBudgetNote);
  expect(`\n${payload.text}\n`).toContain(`\n${seatTickBullet(payload.items[0]!)}\n`);
  expect(payload.items[0]!.label.length).toBeLessThan(input.items[0]!.label.length);
  for (const lane of lanes) expect(payload.text.split("\n").some(line => line.startsWith(`- ${lane.id}`))).toBe(true);
  expect(payload.text).toContain(input.operatorInstructions);
  for (const gap of input.gaps) expect(payload.text).toContain(gap.detail);
});

test("a full parked-lane roster compacts long fields while retaining the contract and the wake bound", () => {
  const now = Date.parse("2026-10-25T06:00:00Z");
  const lanes = Array.from({ length: 20 }, (_, n) => ({ id: `waiting-${n}`, title: `Export ${n} ${"довга назва ".repeat(50)}`,
    reason: `decision: ${"build stopped ".repeat(100)}`, sinceMs: now - (120 + n) * 60_000 }));
  const text = seatTickWakeMessage({ project: PROJECT, now, seatOwnedLanes: lanes,
    items: [{ kind: "ask", id: "waiting-0", label: "Inspect the failed build ".repeat(100) }],
    reasons: [{ kind: "worker-ask", detail: "a stage waits on the seat" }], deferred: 19, signals: [],
    monitorPrompt: "Inspect outstanding builds. ".repeat(100),
  });
  expect(text.length).toBeLessThanOrEqual(4_000);
  for (const lane of lanes) {
    const line = text.split("\n").find(line => line.startsWith(`- ${lane.id} |`));
    expect(line).toContain("decision");
    expect(line).toContain("2h");
  }
  expectContractClauses(text);
});

/** A wake to a seat whose mandate may not state the contract ends with every
    clause, the last of them last, so nothing was lopped off the foot. */
function expectContractClauses(text: string): void {
  expect(text).toContain(`\nContract:\n- ${SEAT_TICK_NO_SELF_SCHEDULE}\n`);
  for (const clause of ORCHESTRATOR_SEAT_TICK_CONTRACT) expect(text.split(clause)).toHaveLength(2);
  expect(text.endsWith(`- ${ORCHESTRATOR_SEAT_TICK_CONTRACT.at(-1)}`)).toBe(true);
  expect(text).not.toContain(SEAT_TICK_CONTRACT_POINTER);
}

test("a wake says why, lists the items, and names the mandate section holding its contract (#2030)", () => {
  const text = seatTickWakeMessage({
    project: PROJECT,
    reasons: [{ kind: "stalled", detail: "pipeline pipeline_a1 stage review is parked" }],
    items: [{ kind: "pipeline", id: "pipeline_a1", label: "ship the exporter — parked" },
      { kind: "signal", id: "deploy", label: "the last deployment ended rolled-back" }],
    deferred: 2,
    signals: [{ id: "deploy", label: "the last deployment ended rolled-back" }],
  });
  expect(text).toContain("Seat tick — viewer.");
  expect(text).toContain("stalled: pipeline pipeline_a1 stage review is parked");
  expect(text).toContain("[pipeline] pipeline_a1 — ship the exporter — parked");
  expect(text).toContain("2 more item(s) held back for the next wake");
  expect(text).toContain("the last deployment ended rolled-back");
  /* The line that fenced a seat to its agenda is gone (#1749), and nothing
     replaces the assertion: the wording of what stands in its place is the
     operator's to change without a test to update. */
  /* A seat whose mandate may not state the contract gets its clauses. */
  expectContractClauses(text);
  /* One whose delivered mandate states them (#2030) gets a line naming the
     section, and none of the clauses. */
  const named = seatTickWakeMessage({
    project: PROJECT,
    reasons: [{ kind: "stalled", detail: "pipeline pipeline_a1 stage review is parked" }],
    items: [{ kind: "pipeline", id: "pipeline_a1", label: "ship the exporter — parked" },
      { kind: "signal", id: "deploy", label: "the last deployment ended rolled-back" }],
    deferred: 2,
    signals: [{ id: "deploy", label: "the last deployment ended rolled-back" }],
    mandateCarriesContract: true,
  });
  expect(named.endsWith(SEAT_TICK_CONTRACT_POINTER)).toBe(true);
  expect(ORCHESTRATOR_VIEWER_CLOCK_HEADING).toContain(SEAT_TICK_CONTRACT_POINTER.split('"')[1]!);
  for (const clause of ORCHESTRATOR_SEAT_TICK_CONTRACT) expect(named).not.toContain(clause);
  expect(named).not.toContain(SEAT_TICK_NO_SELF_SCHEDULE);
  expect(named).toBe(`${text.slice(0, text.indexOf("\n\nContract:\n"))}\n\n${SEAT_TICK_CONTRACT_POINTER}`);
});

test("a wake with nothing deferred and no signals says neither", () => {
  const text = seatTickWakeMessage({
    project: PROJECT,
    reasons: [{ kind: "interval", detail: "the wake interval elapsed while work is open" }],
    items: [],
    deferred: 0,
    signals: [],
  });
  expect(text).not.toContain("held back");
  expect(text).not.toContain("Signals:");
});

test("the skipped-child summary describes the children, not an outcome they may not have (#1783)", () => {
  const text = seatTickWakeMessage({
    project: PROJECT,
    reasons: [{ kind: "interval", detail: "the wake interval elapsed while work is open" }],
    items: [],
    deferred: 0,
    signals: [],
    skippedChildren: { stale: 3, unreadable: 2, unchanged: 1 },
  });
  /* Both child paths share the eligibility test, so a child counted here may
     be a worker still running or one whose host died over an open turn, and
     neither owes an outcome. Each line says what is true of the CHILD, and
     each count is a count of children. */
  expect(text).toContain("(3 spawned child(ren) not listed: their last activity predates this seat's designation, or an earlier seat epoch already harvested them.)");
  expect(text).toContain("(2 more spawned child(ren) whose transcript Delegatus cannot resolve, named by a later wake.)");
  expect(text).toContain("(1 spawned child(ren) not listed: nothing has changed about them since the wake that showed them.)");
});

test("the proposal brief asks for one ranked card and forbids opening issues or lanes from it", () => {
  const text = seatTickProposalMessage({
    project: PROJECT,
    issues: [{ number: 1245, title: "the native seat tick", labels: ["design", "monitor"], updatedAt: null }],
    signals: [],
    items: 5,
    slot: "20693",
  });
  expect(text).toContain("#1245 the native seat tick [design, monitor]");
  expect(text).toContain(`monitor-ref: ${seatTickProposalRef("20693")}`);
});

/* ------------------------------------------------------------------------- *
 * What the wake could not see (#1298).
 *
 * The reasons stand without the failed source; the seat is told which evidence
 * was missing so it can tell a short agenda from a blind one.
 * ------------------------------------------------------------------------- */

test("a wake names the evidence it could not read, above the items and below the reason kinds", () => {
  const text = seatTickWakeMessage({
    project: PROJECT,
    reasons: [{ kind: "stalled", detail: "pipeline pipeline_a1 stage review is parked" }],
    items: [{ kind: "pipeline", id: "pipeline_a1", label: "ship the exporter — parked" }],
    deferred: 0,
    signals: [],
    gaps: [{
      source: "pull-requests",
      gap: "command-failed",
      detail: "the open pull requests of this project's finished lanes could not be read (command-failed), "
        + "so a pull request a finished lane left unmerged cannot be named in this wake",
    }],
  });
  expect(text).toContain("Evidence unavailable:");
  expect(text).toContain("- pull-requests: the open pull requests of this project's finished lanes could not be read (command-failed)");
  /* Above the agenda, which is the half the length bound eats into: a wake
     that dropped its own blind spot to fit one more item would be the silence
     this section exists to end, one line smaller. */
  expect(text.indexOf("Evidence unavailable:")).toBeLessThan(text.indexOf("Items:"));
  expect(text.indexOf("Wake reasons: stalled")).toBeLessThan(text.indexOf("Evidence unavailable:"));
  expect(text.indexOf("Items:")).toBeLessThan(text.indexOf("Why you were woken:"));
  /* And the contract is untouched, as it is by everything else. */
  expectContractClauses(text);
});

test("a wake with every source readable says nothing about evidence at all", () => {
  const text = seatTickWakeMessage({
    project: PROJECT,
    reasons: [{ kind: "interval", detail: "the wake interval elapsed while work is open" }],
    items: [],
    deferred: 0,
    signals: [],
    gaps: [],
  });
  expect(text).not.toContain("Evidence unavailable");
});

test("an unreadable gh leaves the slot working from the board rather than failing the wake", () => {
  const text = seatTickProposalMessage({ project: PROJECT, issues: [], signals: [], items: 5, slot: "1" });
  expect(text).toContain("(none readable; rank from the board and the signals below)");
});

/* `monitorRefIn` reads `[A-Za-z0-9_-]{4,64}` — a colon in the ref would make the
   marker unreadable, and the next tick would mint a second proposal card. */
test("the proposal ref stays inside what the card marker can read back", () => {
  expect(seatTickProposalRef("20693")).toMatch(/^[A-Za-z0-9_-]{4,64}$/);
});

/* ------------------------------------------------------------------------- *
 * The project's own monitor prompt (#1280).
 * ------------------------------------------------------------------------- */

const HEADING = "Standing monitor note for this project";

function wake(prompt?: string | null): string {
  return seatTickWakeMessage({
    project: PROJECT,
    reasons: [{ kind: "interval", detail: "the wake interval elapsed while work is open" }],
    items: [{ kind: "pipeline", id: "pipeline_a1", label: "ship the exporter — running" },
      { kind: "signal", id: "deploy", label: "the last deployment ended rolled-back" }],
    deferred: 0,
    signals: [{ id: "deploy", label: "the last deployment ended rolled-back" }],
    ...(prompt === undefined ? {} : { monitorPrompt: prompt }),
  });
}

test("a wake carries the project's own monitor prompt beside what the tick derived, above an untouched contract", () => {
  const text = wake("before anything else, check whether the nightly digest actually sent");
  expect(text).toContain(HEADING);
  expect(text).toContain("before anything else, check whether the nightly digest actually sent");
  /* Appended, never a substitution: the reasons, the items, the signals and
     every clause of the contract are still exactly where they were. */
  expect(text).toContain("interval: the wake interval elapsed while work is open");
  expect(text).toContain("[pipeline] pipeline_a1 — ship the exporter — running");
  expect(text).toContain("the last deployment ended rolled-back");
  expectContractClauses(text);
  /* And the contract has the last word, so a prompt cannot read as the thing
     that governs what the turn may do. */
  expect(text.indexOf(HEADING)).toBeLessThan(text.indexOf("Contract:"));
});

test("a project with no prompt gets exactly the wake it got before the field existed", () => {
  const before = wake();
  expect(before).not.toContain(HEADING);
  /* Absent, empty and explicitly cleared are one behaviour: the unchanged
     message, byte for byte. */
  expect(wake(null)).toBe(before);
  expect(wake("")).toBe(before);
});

test("the proposal slot carries the prompt too, and without one is unchanged", () => {
  const proposal = (prompt?: string | null) => seatTickProposalMessage({
    project: PROJECT,
    issues: [],
    signals: [],
    items: 5,
    slot: "20693",
    ...(prompt === undefined ? {} : { monitorPrompt: prompt }),
  });
  const text = proposal("rank the deploy-blocking issues first; I keep missing them");
  expect(text).toContain(HEADING);
  expect(text).toContain("rank the deploy-blocking issues first; I keep missing them");
  expect(text).toContain("ONE ranked list of at most 5 actions");
  expect(text.indexOf(HEADING)).toBeLessThan(text.indexOf("Contract:"));
  expect(proposal()).not.toContain(HEADING);
  expect(proposal(null)).toBe(proposal());
});

/* ------------------------------------------------------------------------- *
 * The contract the limit used to eat (#1280).
 *
 * A production-shaped five-item wake runs to just under 2,900 characters and
 * carries every contract clause. Adding a prompt of the full thousand the
 * settings writer accepts landed the joined message on exactly the 4,000-
 * character limit, and the clamp took the closing clause off the end — the one
 * that says not to wait on the operator — with nothing in the message to say
 * anything had gone. The contract is what tells a seat not to schedule itself
 * and what its stop is, so it is reserved and the agenda is what gives way.
 * ------------------------------------------------------------------------- */

const MAX_PROMPT = "check the digest, then the deploy ledger, then the review queue — in that order, every tick. "
  .repeat(11)
  .slice(0, 1000);

function fullAgenda(monitorPrompt?: string) {
  const detail = " and the rest of the sentence a real board card carries".repeat(5);
  return {
    project: PROJECT,
    reasons: [
      { kind: "lane-event" as const, detail: `pipeline pipeline_a1 stage review recorded a verdict${detail}` },
      { kind: "stalled" as const, detail: `pipeline pipeline_b2 has not moved for three hours${detail}` },
      { kind: "interval" as const, detail: "the wake interval elapsed while work is open" },
    ],
    items: [
      { kind: "pipeline" as const, id: "pipeline_a1", label: `ship the exporter — parked at review${detail}` },
      { kind: "pipeline" as const, id: "pipeline_b2", label: `the digest connector — running, stage build${detail}` },
      { kind: "task" as const, id: "task_c3", label: `the card asking for the worktree census${detail}` },
      { kind: "task" as const, id: "task_d4", label: `the deploy ledger surface nobody has read${detail}` },
      { kind: "pipeline" as const, id: "pipeline_e5", label: `the settings lane — waiting on a reviewer${detail}` },
    ],
    deferred: 3,
    signals: [
      { id: "deploy", label: `the last deployment ended rolled-back${detail}` },
      { id: "limits", label: `one account is inside its five-hour limit window${detail}` },
    ],
    ...(monitorPrompt === undefined ? {} : { monitorPrompt }),
  };
}

test("a maximum-length prompt on a full agenda keeps the contract line, and shortens the agenda instead", () => {
  expect(MAX_PROMPT).toHaveLength(1_000);
  const agenda = seatTickWakeMessage(fullAgenda());
  /* The fixture is genuinely over budget: without the reservation the prompt
     could only be fitted by eating the foot of the message. */
  expect(agenda.length + MAX_PROMPT.length).toBeGreaterThan(4_000);

  const text = seatTickWakeMessage(fullAgenda(MAX_PROMPT));
  expect(text.length).toBeLessThanOrEqual(4_000);
  /* Every clause, and the last of them is the last thing the seat reads, so
     nothing was lopped off the foot. */
  expectContractClauses(text);
  /* The prompt is reserved whole too: half an instruction is its own hazard. */
  expect(text).toContain(MAX_PROMPT);
  /* And the agenda is what gave way, with the ellipsis that says so. */
  expect(text).toContain("…");
});

test("a long issue list cannot cost the proposal its ref line, its prompt or its contract", () => {
  const text = seatTickProposalMessage({
    project: PROJECT,
    issues: Array.from({ length: 200 }, (_unused, index) => ({
      number: 1_000 + index,
      title: "an issue with a title of roughly the length the backlog actually carries",
      labels: ["design", "monitor"],
      updatedAt: null,
    })),
    signals: [],
    items: 5,
    slot: "20693",
    monitorPrompt: MAX_PROMPT,
  });
  expect(text.length).toBeLessThanOrEqual(4_000);
  /* The ref line is what the next tick reads to recognize the card it already
     asked for; losing it to a long backlog would mint a second proposal. */
  expect(text).toContain(`monitor-ref: ${seatTickProposalRef("20693")}`);
  expect(text).toContain(MAX_PROMPT);
  expectContractClauses(text);
});

test("bounded wakes retain observation age before cached issue facts", () => {
  const checkedAt = "2026-10-01T10:00:00.000Z";
  const snapshotAt = "2026-10-01T10:30:00.000Z";
  const issues = Array.from({ length: 40 }, (_, index) => ({ number: index + 1, title: `Stored design ${index}`,
    labels: Array(20).fill("label".repeat(12)), updatedAt: null, checkedAt }));
  const proposal = seatTickProposalMessage({ project: PROJECT, issues, signals: [], items: 5, slot: "1", snapshotAt, monitorPrompt: MAX_PROMPT });
  const wake = seatTickWakeMessage({ project: PROJECT, issues, signals: [], items: [], deferred: 0, snapshotAt,
    monitorPrompt: MAX_PROMPT, reasons: [{ kind: "autonomy-idle", detail: "idle with work sources" }] });
  for (const text of [proposal, wake]) {
    expect(text.length).toBeLessThanOrEqual(4_000);
    expect(text).toContain("…");
    expect(text).toContain("Stored design 0");
    expect(text).toContain("age 30m");
    expect(text.indexOf(checkedAt)).toBeGreaterThan(0);
    expect(text.indexOf(checkedAt)).toBeLessThan(text.indexOf("Stored design 0"));
  }
});

test("a note longer than the wake can carry is shown as a preview that says so and where the rest is (#1450)", () => {
  const note = "lane a: waiting on review; lane b: building; trap: never restart the host mid-deploy. ".repeat(60);
  expect(note.length).toBeGreaterThan(SEAT_TICK_PROMPT_PREVIEW_LIMIT);
  for (const text of [
    seatTickWakeMessage(fullAgenda(note)),
    seatTickProposalMessage({ project: PROJECT, issues: [], signals: [], items: 5, slot: "20693", monitorPrompt: note }),
  ]) {
    expect(text.length).toBeLessThanOrEqual(4_000);
    expect(text).toContain(note.slice(0, SEAT_TICK_PROMPT_PREVIEW_LIMIT).trimEnd());
    /* Never a bare ellipsis: the marker carries the full length and names the
       tool that returns the whole note. */
    expect(text).toContain(`… [preview, ${note.length} chars; seat_tick_settings returns the full note]`);
    expectContractClauses(text);
  }
  /* A note within the preview bound is carried whole, with no marker. */
  expect(seatTickWakeMessage(fullAgenda("short note"))).not.toContain("[preview,");
});

/* #2030: a note the seat's last landed wake already carried is one line, on
   both briefs, and says where the note is. */
test("an unchanged note is one line naming its length and the read that returns it", () => {
  const note = "lane a: waiting on review; lane b: building. ".repeat(40);
  const shown = seatTickWakeMessage(fullAgenda(note));
  const unchanged = seatTickWakeMessage({ ...fullAgenda(note), monitorPromptUnchanged: true, mandateCarriesContract: true });
  expect(shown).toContain(HEADING);
  expect(unchanged).not.toContain(HEADING);
  expect(unchanged).not.toContain("lane a: waiting on review");
  expect(unchanged).toContain(`Standing monitor note unchanged since your last wake (${note.length} chars; seat_tick_settings with verbose:true reads it).`);
  expect(unchanged.endsWith(SEAT_TICK_CONTRACT_POINTER)).toBe(true);
  const proposal = seatTickProposalMessage({ project: PROJECT, issues: [], signals: [], items: 5, slot: "20693", monitorPrompt: note, monitorPromptUnchanged: true });
  expect(proposal).toContain("Standing monitor note unchanged since your last wake");
  expect(proposal).not.toContain("lane a: waiting on review");
  /* With no note, "unchanged" says nothing at all. */
  expect(seatTickWakeMessage({ ...fullAgenda(), monitorPromptUnchanged: true })).toBe(seatTickWakeMessage(fullAgenda()));
});


test("reserved task and form rows add exactly their rendered budget and survive a full roster", () => {
  const base = { project: PROJECT, reasons: [{ kind: "interval" as const, detail: "review".repeat(2000) }], items: [], signals: [], deferred: 0, mandateCarriesContract: true };
  const ordinary = seatTickWakeMessage(base);
  expect(seatTickWakeMessage({ ...base, taskPage: undefined, formPage: undefined })).toBe(ordinary);
  const taskPage = { due: 1, lines: ["Tasks: waiting 1", "- task-fixture | waiting 3d | due none | hold: none | Review"], rows: [] };
  const formPage = { lines: ["Open decision forms: 1", "- prototype review-fixture | asked 4h ago | current | Review"], rows: [] };
  const added = ["", ...taskPage.lines, "", ...formPage.lines].join("\n").length + 1;
  const text = seatTickWakeMessage({ ...base, taskPage, formPage });
  expect(text.length).toBe(ordinary.length + added);
  const instructionReview = "Inherited instructions require review.";
  expect(seatTickWakeMessage({ ...base, instructionReview }).length)
    .toBe(ordinary.length + instructionReview.length + 2);
  expect(seatTickWakeMessage({ ...base, taskPage, formPage, instructionReview }).length)
    .toBe(ordinary.length + added + instructionReview.length + 2);
  for (const row of [...taskPage.lines, ...formPage.lines]) expect(text.split("\n")).toContain(row);
  const roster = seatTickWakeMessage({ ...base, taskPage, formPage, seatOwnedLanes: Array.from({ length: 20 }, (_, n) => ({ id: `row-${n}`, title: "Review", reason: "decision", sinceMs: 0 })) });
  expect(roster.length).toBeLessThanOrEqual(4000 + added);
  for (const row of [...taskPage.lines, ...formPage.lines]) expect(roster.split("\n")).toContain(row);
});


test("proposal forms remain complete beside a long issue list", () => {
  const line = "- prototype proposal-choice | seat form | asked 24h ago | current | Choose a direction";
  const formPage = { lines: ["Open decision forms: 1 waiting on the operator", line], rows: [{ id: "prototype:proposal-choice", line }] };
  const text = seatTickProposalMessage({ project: PROJECT, issues: Array.from({ length: 200 }, (_, n) => ({ number: 2000 + n, title: "Issue ".repeat(30), labels: [], updatedAt: null })), signals: [], items: 5, slot: "20693", formPage });
  expect(text.split("\n")).toContain(line);
  expect(text).toContain(`monitor-ref: ${seatTickProposalRef("20693")}`);
  expect(text.length).toBeLessThanOrEqual(4000 + formPage.lines.join("\n").length + 2);
});

test("the operator requests section precedes the task page, stays bounded and never carries the quote", () => {
  const now = Date.parse("2026-10-25T06:00:00Z");
  const day = 24 * 3_600_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const quote = "words only get_task returns";
  const rows = new Map<string, BoardTask>();
  const tasks: SeatTickTaskInput[] = Array.from({ length: 12 }, (_, index) => {
    const id = `request-${String(index).padStart(2, "0")}-fixture-task`;
    const hold = index === 0 ? { kind: "worker" as const, note: "after the merge", since: iso(now - 20 * day), by: "agent" as const }
      : index === 1 ? { kind: "postponed" as const, note: "next window", since: iso(now - 19 * day), until: iso(now - day), by: "agent" as const } : undefined;
    const askedAt = iso(now - (20 - index) * day);
    rows.set(id, { id, project: PROJECT, status: "inbox", text: `Request ${index}`, placement: "unplaced", assignments: [], createdAt: askedAt, updatedAt: askedAt,
      ...(hold ? { hold } : {}), operatorRequest: { askedAt, via: "seat-chat", quote, markedBy: { kind: "operator" }, markedAt: askedAt } });
    return { id, title: `Request ${index} ${"long title ".repeat(20)}`, status: "inbox" as const, owned: false, updatedAt: askedAt, ...(hold ? { hold } : {}) };
  });
  const input = { project: PROJECT, now, state: emptySeatTickState(), workerAsksObserved: true, decisionForms: { rows: [], count: 0 },
    tasks: withOperatorRequests([...tasks].reverse(), rows, () => [], now) } as unknown as SeatTickCheckInput;
  const requestPage = seatTickRequestPage(input)!;
  const [header, ...lines] = requestPage.lines;
  expect(header).toStartWith("Operator requests: 12 without movement over 48 h and no choice, 0 queued, 0 waiting for the operator, 0 moving.");
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.length).toBeLessThanOrEqual(8);
  /* The bound covers the whole section, its header included. */
  expect(requestPage.lines.join("\n").length).toBeLessThanOrEqual(1_200);
  expect(requestPage.rows.map(row => row.item.id)).toEqual(tasks.slice(0, lines.length).map(task => task.id));
  expect(lines[0]).toStartWith(`- ${tasks[0]!.id} | asked 2026-10-05 via seat-chat | no movement 20d | inbox | hold: worker, no date: after the merge | a date no longer counts | Request 0`);
  expect(lines[1]).toContain("| hold: postponed, until 2026-10-24: next window |");

  const taskPage = { due: 1, lines: ["Tasks: waiting 1", "- task-fixture | waiting 3d | due none | hold: none | Review"], rows: [] };
  const base = { project: PROJECT, now, reasons: [{ kind: "operator-request" as const, detail: "12 operator requests" }], items: [], deferred: 0, signals: [], taskPage };
  const text = seatTickWakePayload({ ...base, requestPage }).text;
  const written = text.split("\n");
  for (const line of requestPage.lines) expect(written).toContain(line);
  expect(written.indexOf(header!)).toBeLessThan(written.indexOf(taskPage.lines[0]!));
  expect(text).not.toContain(quote);

  /* A project with no marked task gets the wake it got before. */
  const unmarked = withOperatorRequests(tasks, new Map(), () => [], now);
  expect(unmarked).toBe(tasks);
  expect(seatTickRequestPage({ ...input, tasks: unmarked })).toBeUndefined();
  expect(seatTickWakeMessage({ ...base, requestPage: undefined })).toBe(seatTickWakeMessage(base));
});
