import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { executeOrchestratorRotation } from "@/lib/orchestrator/seatCommand";
import { setBridgeReports } from "@/lib/projects/settings";
import {
  autoRotationCardNotice, autoRotationStep, readSeatContextUsage, runSeatAutoRotation,
  type AutoRotationAttempt, type SeatContextUsage,
} from "./seatAutoRotation";
import { normalizeSeatAutoRotation } from "./seatAutoRotationState";
import { defaultSeatTickSettings, effectiveSeatTickSettings, type AutoRotateSetting } from "./seatTickSettings";
import { AUTO_ROTATE_COOLDOWN_MS, DEFAULT_SEAT_TICK_POLICY } from "./seatTick";
import { readSeatTickState, writeSeatTickState } from "./seatTickState";
import type { SeatTickSources } from "./seatTickSources";
import { emptySeatTickState, type SeatTickCheckInput, type SeatTickSeatInput } from "./types";

/* The never-fires case observed on a Claude Opus seat on 2026-12-20: auto-rotation
   on at 77 percent of the registered 1,000,000-token window, while Claude's own
   auto-compaction fired at about 367,000 tokens every time. The measured context
   never passed 37 percent, and every compaction reset it, so the seat compacted
   seventeen times in two days and never rotated. */
const NOW = Date.parse("2026-12-20T10:00:00Z");
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const actor = { kind: "gateway", conversationId: null, project: null, seatEpoch: null } as const;
const settingsWith = (autoRotate: Partial<AutoRotateSetting> = {}) => effectiveSeatTickSettings({ ...defaultSeatTickSettings("fixture"), autoRotate: {
  enabled: true, thresholdPercent: 77, updatedAt: iso(NOW - 24 * HOUR), setBy: actor, why: null, ...autoRotate,
} }, NOW, AUTO_ROTATE_COOLDOWN_MS);
const settings = settingsWith();
const seat: SeatTickSeatInput = { conversationId: "conversation_fixture", seatEpoch: 1, path: "/srv/fixture.jsonl",
  designatedAt: iso(NOW - HOUR), turn: "idle", activity: null, mandateCarriesTickContract: true };
const busy = { ...seat, turn: "busy", activity: { lifecycle: "running", turnState: "busy" } } as SeatTickSeatInput;
const base = { settings, seat, state: emptySeatTickState(), pendingSeat: false, now: NOW, drainHeld: false, authIncidentOpen: false };

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });
function scratch(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "seat-compaction-"));
  directories.push(directory);
  return directory;
}

const usageRow = (tokens: number) => JSON.stringify({ type: "assistant", timestamp: "2026-12-20T09:00:00.000Z",
  message: { model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "ok" }],
    usage: { input_tokens: 4, cache_read_input_tokens: tokens - 1_004, cache_creation_input_tokens: 1_000, output_tokens: 200 } } });
const boundaryRow = (preTokens: number, postTokens: number, trigger = "auto") => JSON.stringify({ type: "system", subtype: "compact_boundary",
  timestamp: "2026-12-20T09:30:00.000Z", compactMetadata: { trigger, preTokens, postTokens } });

/** The registry's record of a seat conversation, as the tick source reads it. */
const conversation = (transcript: string, startedAt = iso(NOW - HOUR), engine = "claude", model = "opus") =>
  ({ engine, generations: [{ path: transcript, createdAt: startedAt, launchProfile: { model } }] });

describe("auto-rotation on a Claude seat that compacts before the threshold", () => {
  test("an idle seat rotates within a compaction cycle", () => {
    const transcript = path.join(scratch(), "seat.jsonl");
    const timeline = [usageRow(120_000), usageRow(250_000), usageRow(366_800), boundaryRow(367_372, 13_303), usageRow(20_000), usageRow(150_000)];
    const kinds: string[] = [];
    fs.writeFileSync(transcript, "");
    for (const row of timeline) {
      fs.appendFileSync(transcript, row + "\n");
      kinds.push(autoRotationStep({ ...base, usage: readSeatContextUsage(conversation(transcript)) }).kind);
    }
    // Before the first compaction nothing is known about Claude's limit; after it the seat is due.
    expect(kinds).toEqual(["none", "none", "none", "rotate", "rotate", "rotate"]);
  });

  test("after a compaction the decision names the compaction and keeps the point Claude compacted at", () => {
    const transcript = path.join(scratch(), "seat.jsonl");
    fs.writeFileSync(transcript, [usageRow(366_000), boundaryRow(367_372, 13_303), usageRow(21_000)].join("\n") + "\n");
    const usage = readSeatContextUsage(conversation(transcript))!;
    expect(usage).toMatchObject({ tokens: 21_000, windowTokens: 1_000_000, estimated: false,
      compaction: { count: 1, lastPreTokens: 367_372, lastAt: "2026-12-20T09:30:00.000Z", complete: true } });
    const decision = autoRotationStep({ ...base, usage });
    expect(decision).toMatchObject({ kind: "rotate", reason: "compaction" });
    expect(decision.next?.compactionPoint).toEqual({ model: "opus", tokens: 367_372, at: "2026-12-20T09:30:00.000Z" });
    // The persisted record round-trips through the state reader.
    expect(normalizeSeatAutoRotation(JSON.parse(JSON.stringify(decision.next)))?.compactionPoint).toEqual(decision.next?.compactionPoint);
  });

  test("a fresh seat on the same model rotates before Claude's compaction point", () => {
    const state = { ...emptySeatTickState(), autoRotation: { compactionPoint: { model: "opus", tokens: 367_372, at: iso(NOW - 2 * HOUR) } } };
    const transcript = path.join(scratch(), "successor.jsonl");
    for (const [tokens, kind] of [[320_000, "none"], [330_634, "rotate"], [345_000, "rotate"]] as const) {
      fs.writeFileSync(transcript, usageRow(tokens) + "\n");
      const decision = autoRotationStep({ ...base, state, usage: readSeatContextUsage(conversation(transcript)) });
      expect(decision.kind).toBe(kind);
      if (kind === "rotate") expect(decision).toMatchObject({ reason: "context", triggerTokens: 330_634 });
    }
    // Another model's point says nothing about this one: the threshold governs.
    const other = { ...state, autoRotation: { compactionPoint: { model: "fable", tokens: 367_372, at: iso(NOW) } } };
    fs.writeFileSync(transcript, usageRow(345_000) + "\n");
    expect(autoRotationStep({ ...base, state: other, usage: readSeatContextUsage(conversation(transcript)) }).kind).toBe("none");
  });

  test("a threshold below the compaction point keeps governing", () => {
    const state = { ...emptySeatTickState(), autoRotation: { compactionPoint: { model: "opus", tokens: 967_000, at: iso(NOW) } } };
    const usage: SeatContextUsage = { engine: "claude", model: "opus", tokens: 769_999, windowTokens: 1_000_000, estimated: false };
    expect(autoRotationStep({ ...base, state, usage }).kind).toBe("none");
    expect(autoRotationStep({ ...base, state, usage: { ...usage, tokens: 770_000 } })).toMatchObject({ kind: "rotate", reason: "context", triggerTokens: 770_000 });
  });

  test("a manual compaction is the operator's choice and does not count", () => {
    const transcript = path.join(scratch(), "seat.jsonl");
    fs.writeFileSync(transcript, [usageRow(200_000), boundaryRow(200_400, 12_000, "manual"), usageRow(30_000)].join("\n") + "\n");
    const usage = readSeatContextUsage(conversation(transcript))!;
    expect(usage.compaction).toMatchObject({ count: 0, lastPreTokens: null });
    expect(autoRotationStep({ ...base, usage }).kind).toBe("none");
  });

  test("a compacted seat mid-turn waits, then gets one handoff nudge, and rotates only once idle", () => {
    const usage: SeatContextUsage = { engine: "claude", model: "opus", tokens: 20_000, windowTokens: 1_000_000, estimated: true,
      compaction: { count: 1, lastPreTokens: 367_000, lastAt: iso(NOW - HOUR), complete: true } };
    const first = autoRotationStep({ ...base, seat: busy, usage });
    expect(first).toMatchObject({ kind: "wait", reason: "compaction" });
    const later = autoRotationStep({ ...base, seat: busy, usage, state: { ...base.state, autoRotation: first.next }, now: NOW + 15 * 60_000 });
    expect(later.kind).toBe("nudge");
    expect(autoRotationStep({ ...base, seat: busy, usage, state: { ...base.state, autoRotation: later.next }, now: NOW + 20 * 60_000 }).kind).toBe("wait");
    expect(autoRotationStep({ ...base, usage, state: { ...base.state, autoRotation: later.next }, now: NOW + 20 * 60_000 }).kind).toBe("rotate");
  });

  test.each([{ pendingSeat: true }, { authIncidentOpen: true }, { drainHeld: true }])("fence %j holds a compacted seat", override => {
    const usage: SeatContextUsage = { engine: "claude", model: "opus", tokens: 20_000, windowTokens: 1_000_000, estimated: false,
      compaction: { count: 2, lastPreTokens: 367_000, lastAt: iso(NOW), complete: true } };
    const result = autoRotationStep({ ...base, usage, ...override });
    expect(result.kind).toBe("wait");
    expect(result.next?.lastAttempt).toBeUndefined();
  });

  test("a failed attempt's cooldown holds a compacted seat", () => {
    const usage: SeatContextUsage = { engine: "claude", model: "opus", tokens: 20_000, windowTokens: 1_000_000, estimated: false,
      compaction: { count: 1, lastPreTokens: 367_000, lastAt: iso(NOW), complete: true } };
    const attempt: AutoRotationAttempt = { id: "a", seatEpoch: 1, conversationId: seat.conversationId, startedAt: iso(NOW - 59 * 60_000),
      tokens: 367_000, windowTokens: 1_000_000, thresholdPercent: 77, reason: "compaction", state: "failed", told: { report: true, card: true } };
    const state = { ...base.state, autoRotation: { lastAttempt: attempt } };
    expect(autoRotationStep({ ...base, usage, state }).kind).toBe("wait");
    expect(autoRotationStep({ ...base, usage, state, now: NOW + 60_000 }).kind).toBe("rotate");
  });
});

/* #5490: one compaction taught a point of 367,854 tokens and lowered a 50%
   threshold to 331,068 for good, although later seats of the same model were
   measured at 601,000 to 664,000 tokens. */
describe("a learned compaction point that a later seat disproves", () => {
  const half = settingsWith({ thresholdPercent: 50 });
  const point = { model: "opus", tokens: 367_854, at: iso(NOW - 24 * HOUR) };
  const state = { ...emptySeatTickState(), autoRotation: { compactionPoint: point } };
  const none = { count: 0, lastPreTokens: null, lastAt: null, complete: true };
  const reading = (tokens: number, over: Partial<SeatContextUsage> = {}): SeatContextUsage =>
    ({ engine: "claude", model: "opus", tokens, windowTokens: 1_000_000, estimated: false, compaction: none, ...over });
  const step = (usage: SeatContextUsage, over: Partial<Parameters<typeof autoRotationStep>[0]> = {}) =>
    autoRotationStep({ ...base, settings: half, state, usage, ...over });

  test("a context above the point without a compaction drops it and the configured percentage governs", () => {
    const between = step(reading(450_000));
    expect(between.kind).toBe("none");
    expect(between.next?.compactionPoint).toBeUndefined();
    const over = step(reading(601_000));
    expect(over).toMatchObject({ kind: "rotate", reason: "context", triggerTokens: 500_000 });
    expect(over.next?.compactionPoint).toBeUndefined();
    // A later reading below the old point is judged by the percentage too.
    expect(step(reading(340_000), { state: { ...state, autoRotation: between.next } }).kind).toBe("none");
  });

  test("the dropped point stays dropped in the stored row", () => {
    const directory = scratch(), stateFile = path.join(directory, "seat-tick-state.json");
    writeSeatTickState("disproof-fixture", state, stateFile);
    const decision = step(reading(450_000), { state: readSeatTickState("disproof-fixture", stateFile) });
    writeSeatTickState("disproof-fixture", { ...state, autoRotation: decision.next }, stateFile);
    expect(readSeatTickState("disproof-fixture", stateFile).autoRotation?.compactionPoint).toBeUndefined();
  });

  test("a new compaction is learned again after a point was dropped", () => {
    const dropped = step(reading(450_000)).next;
    const again = step(reading(20_000, { compaction: { count: 1, lastPreTokens: 620_000, lastAt: iso(NOW), complete: true } }),
      { state: { ...state, autoRotation: dropped } });
    expect(again.next?.compactionPoint).toEqual({ model: "opus", tokens: 620_000, at: iso(NOW) });
  });

  test.each([
    ["at the point", reading(367_854)],
    ["an estimate", reading(450_000, { estimated: true })],
    ["a transcript not read to its end", reading(450_000, { compaction: { ...none, complete: false } })],
    ["an unreadable transcript", reading(450_000, { compaction: null })],
    ["another model", reading(450_000, { model: "fable" })],
  ] as const)("%s proves nothing and the point stays", (_name, usage) => {
    expect(step(usage).next?.compactionPoint).toEqual(point);
  });

  test("a transcript with a compaction keeps what Claude compacted at", () => {
    const compacted = step(reading(450_000, { compaction: { count: 1, lastPreTokens: 367_854, lastAt: iso(NOW - 24 * HOUR), complete: true } }));
    expect(compacted.next?.compactionPoint).toEqual(point);
  });
});

/* #5490: successors were told the context "reached the threshold of 50%" at 34%
   of the window, because the trigger in force was the lowered one. */
describe("the rotation note names the trigger that fired", () => {
  const half = settingsWith({ thresholdPercent: 50 });
  const project = "trigger-wording-fixture";
  async function rotation(tokens: number, compactionPoint: { model: string; tokens: number; at: string } | undefined) {
    const directory = scratch(), stateFile = path.join(directory, "seat-tick-state.json");
    expect(setBridgeReports(project, false, "fixture", iso(NOW))).not.toBeNull();
    writeSeatTickState(project, { ...emptySeatTickState(), seatEpoch: 4, ...(compactionPoint ? { autoRotation: { compactionPoint } } : {}) }, stateFile);
    const active = { seatEpoch: 4, conversationId: seat.conversationId, activatedAt: iso(NOW - HOUR), intent: { clientRequestId: "seed" } };
    const usage: SeatContextUsage = { engine: "claude", model: "opus", tokens, windowTokens: 1_000_000, estimated: false,
      compaction: { count: 0, lastPreTokens: null, lastAt: null, complete: true } };
    const sources = { seatFor: () => ({ active, pending: null, history: [] }), seatContextUsage: () => usage, now: () => NOW } as unknown as SeatTickSources;
    const notes: string[] = [];
    const cards: { text: string; record?: string }[] = [];
    const rotate = (async (body: Parameters<typeof executeOrchestratorRotation>[0]) => {
      notes.push(String(body.handoffNotes));
      return { status: 409, body: { ok: false, error: "fixture launch refused" } };
    }) as typeof executeOrchestratorRotation;
    await runSeatAutoRotation({ project, now: NOW, seat: { ...seat, seatEpoch: 4 }, state: readSeatTickState(project, stateFile),
      settings: half, policy: DEFAULT_SEAT_TICK_POLICY, pipelines: [], tasks: [], events: [], pullRequests: [], pullRequestsUnavailable: null,
      signals: [], ownLanes: [], children: [], childrenUnavailable: null, changeFingerprint: "fixture" }, sources,
      name => readSeatTickState(name, stateFile), (name, row) => writeSeatTickState(name, row, stateFile),
      (_name, card) => { cards.push({ text: card.detail, record: card.record }); return true; },
      async () => { throw new Error("an idle seat is not nudged"); }, { rotate });
    return { note: notes[0]!, cards, attempt: readSeatTickState(project, stateFile).autoRotation!.lastAttempt! };
  }

  test("a lowered trigger is stated with the point it was lowered for", async () => {
    const { note, attempt, cards } = await rotation(340_000, { model: "opus", tokens: 367_854, at: iso(NOW - 24 * HOUR) });
    expect(note).toContain("the rotation trigger of 331068 tokens");
    expect(note).toContain("lowered from the 50% threshold");
    expect(note).toContain("367854 tokens");
    expect(note).not.toContain("reached the threshold of 50%");
    // The stored attempt keeps the trigger, so later notices say the same.
    expect(attempt.triggerTokens).toBe(331_068);
    expect(attempt.lowered).toEqual({ triggerTokens: 331_068, compactAtTokens: 367_854 });
    expect(cards[0]!.record).toContain("trigger lowered to 331068 tokens");
  });

  test("the configured threshold is named as before when it governs", async () => {
    const { note, attempt, cards } = await rotation(520_000, undefined);
    expect(note).toContain("Automatic rotation because the context reached the threshold of 50%:");
    expect(note).not.toContain("lowered");
    expect(attempt.lowered).toBeUndefined();
    expect(attempt.triggerTokens).toBe(500_000);
    expect(cards[0]!.record).not.toContain("lowered"); expect(cards[0]!.record).not.toContain("not recorded");
  });

  test("the board card of a lowered trigger names no percentage that did not fire", () => {
    const rotated: AutoRotationAttempt = { id: "x", seatEpoch: 3, conversationId: "conversation_before", startedAt: iso(NOW), tokens: 340_000,
      windowTokens: 1_000_000, thresholdPercent: 50, triggerTokens: 331_068, lowered: { triggerTokens: 331_068, compactAtTokens: 367_854 }, state: "rotated",
      successorConversationId: "conversation_after", told: { report: false, card: false } };
    expect(autoRotationCardNotice(rotated, "en", null).text)
      .toBe("Orchestrator replaced\nContext neared the size at which Claude compacts it; a fresh orchestrator took over with a handoff.");
    expect(autoRotationCardNotice(rotated, "uk", null).text)
      .toBe("Оркестратора замінено\nКонтекст наблизився до розміру, на якому Claude його стискає, тож справи передано новому оркестратору.");
    expect(normalizeSeatAutoRotation(JSON.parse(JSON.stringify({ lastAttempt: rotated })))?.lastAttempt).toEqual(rotated);
    // A malformed record drops the field and keeps the attempt.
    const broken = { ...rotated, lowered: { triggerTokens: "many" } };
    expect(normalizeSeatAutoRotation(JSON.parse(JSON.stringify({ lastAttempt: broken })))?.lastAttempt).toEqual({ ...rotated, lowered: undefined });
  });
});

/* #5490: the previous release recorded no trigger with its attempts, and one of
   them can still be pending, or untold, when this one starts. */
describe("an attempt the previous release recorded", () => {
  const stored = (tokens: number, state: AutoRotationAttempt["state"]): AutoRotationAttempt => normalizeSeatAutoRotation(JSON.parse(JSON.stringify({ lastAttempt: {
    id: "seat-autorotate:fixture:3:old", seatEpoch: 3, conversationId: "conversation_before", startedAt: iso(NOW), tokens, windowTokens: 1_000_000, thresholdPercent: 50,
    reason: "context", state, ...(state === "failed" ? { error: "fixture failure" } : { successorConversationId: "conversation_after" }), told: { report: false, card: false } } })))!.lastAttempt!;

  /** The card, the bridge report and the handoff note of one stored attempt. */
  async function told(tokens: number, locale: "en" | "uk") {
    const project = `legacy-${locale}-${tokens}`, stateFile = path.join(scratch(), "state.json");
    const { updateOperatorSettings } = await import("@/lib/operator/settings");
    const { readBridgeReportLog } = await import("@/lib/bridge/store");
    expect(updateOperatorSettings({ locale }, iso(NOW))).not.toBeNull();
    expect(setBridgeReports(project, true, "fixture", iso(NOW))).not.toBeNull();
    const notes: string[] = [], cards: { text: string; record: string }[] = [];
    const run = async (state: AutoRotationAttempt["state"], id: string) => {
      const lastAttempt = { ...stored(tokens, state), id };
      if (state === "pending") delete lastAttempt.successorConversationId;
      writeSeatTickState(project, { ...emptySeatTickState(), autoRotation: { lastAttempt } }, stateFile);
      const active = state === "pending" ? { conversationId: "conversation_before", seatEpoch: 3, intent: { clientRequestId: "seat" } }
        : { conversationId: "conversation_after", seatEpoch: 4, intent: { clientRequestId: "seat" } };
      const sources = { seatFor: () => ({ active, pending: null, history: [] }), now: () => NOW,
        seatContextUsage: () => ({ engine: "claude", model: "opus", tokens: 20_000, windowTokens: 1_000_000, estimated: false }) } as unknown as SeatTickSources;
      const rotate = (async (body: { handoffNotes: string }) => { notes.push(body.handoffNotes); return { status: 202, body: { ok: true, code: "rotation_launch_pending" } }; }) as unknown as typeof executeOrchestratorRotation;
      await runSeatAutoRotation({ project, now: NOW, seat: { ...seat, conversationId: active.conversationId, seatEpoch: active.seatEpoch }, state: readSeatTickState(project, stateFile),
        settings: settingsWith({ thresholdPercent: 50 }), policy: DEFAULT_SEAT_TICK_POLICY } as unknown as SeatTickCheckInput, sources,
        name => readSeatTickState(name, stateFile), (name, row) => writeSeatTickState(name, row, stateFile),
        (_name, card) => { if (card.detail) cards.push({ text: card.detail, record: card.record ?? "" }); return true; }, async () => { throw new Error("no nudge here"); }, { rotate });
    };
    await run("rotated", `${project}:rotated`); await run("pending", `${project}:pending`);
    return { card: cards[0]!, note: notes[0]!, report: readBridgeReportLog().reports.find(row => row.project === project)!.body };
  }

  /* A check that comes late finds the context past the lowered trigger and past
     the configured percentage as well. Its size cannot say which one fired. */
  test.each([["en", 331_500], ["uk", 331_500], ["en", 520_000], ["uk", 520_000]] as const)("legacy overshoot does not identify the configured trigger: %s at %i tokens", async (locale, tokens) => {
    const { card, note, report } = await told(tokens, locale);
    const percent = `${Math.round(tokens / 10_000)}%`;
    expect(card.text).toContain(percent); expect(card.text).not.toContain("50%");
    for (const text of [card.record, note]) { expect(text).toContain(`${tokens} tokens`); expect(text).toContain("not recorded"); expect(text).not.toContain("reached the threshold of 50%"); }
    expect(report).toContain(percent); expect(report).toContain(locale === "en" ? "not recorded" : "не записано");
    expect(report).not.toContain(locale === "en" ? "at the context threshold" : "за порогом контексту");
    expect(autoRotationCardNotice(stored(tokens, "failed"), locale, null).record).toContain("not recorded");
  });

  test("replayed by this release, its handoff note says the same", async () => {
    const stateFile = path.join(scratch(), "state.json");
    writeSeatTickState("fixture-replay", { ...emptySeatTickState(), autoRotation: { lastAttempt: { ...stored(331_500, "pending"), successorConversationId: undefined } } }, stateFile);
    const notes: string[] = [];
    const active = { conversationId: "conversation_before", seatEpoch: 3, intent: { clientRequestId: "seat" } };
    const sources = { seatFor: () => ({ active, pending: null, history: [] }), now: () => NOW,
      seatContextUsage: () => ({ engine: "claude", model: "opus", tokens: 340_000, windowTokens: 1_000_000, estimated: false }) } as unknown as SeatTickSources;
    const rotate = (async (body: { handoffNotes: string }) => { notes.push(body.handoffNotes); return { status: 202, body: { ok: true, code: "rotation_launch_pending" } }; }) as unknown as typeof executeOrchestratorRotation;
    await runSeatAutoRotation({ project: "fixture-replay", now: NOW, seat: { ...seat, conversationId: "conversation_before", seatEpoch: 3 }, state: readSeatTickState("fixture-replay", stateFile),
      settings: settingsWith({ thresholdPercent: 50 }), policy: DEFAULT_SEAT_TICK_POLICY } as unknown as SeatTickCheckInput, sources,
      name => readSeatTickState(name, stateFile), (name, row) => writeSeatTickState(name, row, stateFile), () => true, async () => { throw new Error("no nudge here"); }, { rotate });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("331500 tokens"); expect(notes[0]).toContain("not recorded"); expect(notes[0]).not.toContain("reached the threshold of 50%");
  });
});

describe("auto-rotation by conversation age", () => {
  const young: SeatContextUsage = { engine: "claude", model: "opus", tokens: 90_000, windowTokens: 1_000_000, estimated: false, startedAt: iso(NOW - 6 * HOUR + 1) };
  const old = { ...young, startedAt: iso(NOW - 6 * HOUR) };
  test("the default six hours rotates an idle seat through the same decision", () => {
    expect(autoRotationStep({ ...base, usage: young }).kind).toBe("none");
    expect(autoRotationStep({ ...base, usage: old })).toMatchObject({ kind: "rotate", reason: "age", detail: expect.stringContaining("older than 6 hours") });
  });
  test("a configured limit governs and zero turns the age rule off", () => {
    expect(autoRotationStep({ ...base, settings: settingsWith({ maxAgeHours: 12 }), usage: old }).kind).toBe("none");
    expect(autoRotationStep({ ...base, settings: settingsWith({ maxAgeHours: 12 }), usage: { ...old, startedAt: iso(NOW - 12 * HOUR) } }).kind).toBe("rotate");
    expect(autoRotationStep({ ...base, settings: settingsWith({ maxAgeHours: 0 }), usage: { ...old, startedAt: iso(NOW - 100 * HOUR) } }).kind).toBe("none");
    expect(autoRotationStep({ ...base, settings: settingsWith({ enabled: false }), usage: old }).kind).toBe("none");
  });
  test("an old conversation never rotates mid-turn and is not nudged", () => {
    expect(autoRotationStep({ ...base, seat: busy, usage: old }).kind).toBe("wait");
    const later = autoRotationStep({ ...base, seat: busy, usage: old, now: NOW + 5 * HOUR });
    expect(later.kind).toBe("wait");
    expect(later.next).not.toHaveProperty("overSince"); expect(later.next).not.toHaveProperty("nudged");
    expect(autoRotationStep({ ...base, seat: { ...seat, turn: "unknown" }, usage: old }).kind).toBe("wait");
    expect(autoRotationStep({ ...base, usage: old, state: { ...base.state, outstandingWake: { conversationId: seat.conversationId } as never } }).kind).toBe("wait");
  });
  test("age works when the window or the figure is unknown", () => {
    expect(autoRotationStep({ ...base, usage: { ...old, engine: "codex", model: "unknown", windowTokens: null } }).kind).toBe("rotate");
    expect(autoRotationStep({ ...base, usage: { ...old, tokens: 5_000_000, estimated: true } }).kind).toBe("rotate");
    expect(autoRotationStep({ ...base, usage: { ...young, engine: "codex", windowTokens: null } })).toMatchObject({ kind: "none", detail: expect.stringContaining("no context window") });
  });
  test("the conversation's first generation dates it, not its newest", () => {
    const transcript = path.join(scratch(), "seat.jsonl");
    fs.writeFileSync(transcript, usageRow(50_000) + "\n");
    const usage = readSeatContextUsage({ engine: "claude", generations: [
      { path: "/srv/older.jsonl", createdAt: iso(NOW - 7 * HOUR), launchProfile: { model: "opus" } },
      { path: transcript, createdAt: iso(NOW - HOUR), launchProfile: { model: "opus" } }] });
    expect(usage?.startedAt).toBe(iso(NOW - 7 * HOUR));
    expect(autoRotationStep({ ...base, usage }).kind).toBe("rotate");
  });
  test("an age attempt without figures survives the state reader; a context attempt without them does not", () => {
    const age: AutoRotationAttempt = { id: "age", seatEpoch: 1, conversationId: seat.conversationId, startedAt: iso(NOW), tokens: null, windowTokens: null,
      thresholdPercent: 77, reason: "age", maxAgeHours: 6, state: "pending", told: { report: false, card: false } };
    expect(normalizeSeatAutoRotation(JSON.parse(JSON.stringify({ lastAttempt: age })))?.lastAttempt).toEqual(age);
    expect(normalizeSeatAutoRotation({ lastAttempt: { ...age, reason: "context" } })?.lastAttempt).toBeUndefined();
    const legacy = { ...age, tokens: 610_000, windowTokens: 1_000_000, reason: undefined, maxAgeHours: undefined };
    expect(normalizeSeatAutoRotation(JSON.parse(JSON.stringify({ lastAttempt: legacy })))?.lastAttempt).toMatchObject({ tokens: 610_000, state: "pending" });
    expect(normalizeSeatAutoRotation({ lastAttempt: { ...age, reason: "weather" } })?.lastAttempt).toBeUndefined();
  });
});

describe("the board card names what made the seat due", () => {
  const attempt = (over: Partial<AutoRotationAttempt>): AutoRotationAttempt => ({ id: "x", seatEpoch: 3, conversationId: "conversation_before",
    startedAt: "2026-12-20T02:29:00.000Z", tokens: 367_372, windowTokens: 1_000_000, thresholdPercent: 77, state: "rotated",
    successorConversationId: "conversation_after", told: { report: false, card: false }, ...over });
  test.each([
    ["en", attempt({ reason: "compaction" }), "Orchestrator replaced\nClaude had already compacted its context; a fresh orchestrator took over with a handoff."],
    ["uk", attempt({ reason: "compaction" }), "Оркестратора замінено\nClaude уже стискав його контекст, тож справи передано новому оркестратору."],
    ["en", attempt({ reason: "age", maxAgeHours: 6, tokens: null }), "Orchestrator replaced\nIts conversation was older than 6 h; a fresh orchestrator took over with a handoff."],
    ["uk", attempt({ reason: "age", maxAgeHours: 6, tokens: null }), "Оркестратора замінено\nЙого розмова триває понад 6 год, тож справи передано новому оркестратору."],
  ] as const)("%s %#", (locale, a, text) => {
    const notice = autoRotationCardNotice(a, locale, "Europe/Kyiv");
    expect(notice.text).toBe(text);
    expect(notice.record).toContain("conversation_before");
  });
  test("the record keeps the figures it has and says when it has none", () => {
    expect(autoRotationCardNotice(attempt({ reason: "compaction" }), "en", null).record).toContain("compacted this conversation on its own at 367372 tokens");
    expect(autoRotationCardNotice(attempt({ reason: "age", maxAgeHours: 6, tokens: null, windowTokens: null }), "en", null).record)
      .toContain("older than 6 hours: context not reported");
  });
});

describe("an age rotation goes through the normal rotation command", () => {
  test("handoff, admission flags, the persisted attempt and the cooldown", async () => {
    const directory = scratch();
    const stateFile = path.join(directory, "seat-tick-state.json");
    const project = "age-rotation-fixture";
    expect(setBridgeReports(project, false, "fixture", iso(NOW))).not.toBeNull();
    const active = { seatEpoch: 4, conversationId: seat.conversationId, activatedAt: iso(NOW - 7 * HOUR), intent: { clientRequestId: "seed" } };
    const usage: SeatContextUsage = { engine: "claude", model: "opus", tokens: 120_000, windowTokens: 1_000_000, estimated: false, startedAt: iso(NOW - 7 * HOUR) };
    const sources = { seatFor: () => ({ active, pending: null, history: [] }), seatContextUsage: () => usage, now: () => NOW } as unknown as SeatTickSources;
    const calls: Parameters<typeof executeOrchestratorRotation>[] = [];
    const rotate = (async (...args: Parameters<typeof executeOrchestratorRotation>) => {
      calls.push(args);
      return { status: 409, body: { ok: false, error: "fixture launch refused" } };
    }) as typeof executeOrchestratorRotation;
    const input = (): SeatTickCheckInput => ({ project, now: NOW, seat: { ...seat, seatEpoch: 4 }, state: readSeatTickState(project, stateFile),
      settings, policy: DEFAULT_SEAT_TICK_POLICY, pipelines: [], tasks: [], events: [], pullRequests: [], pullRequestsUnavailable: null,
      signals: [], ownLanes: [], children: [], childrenUnavailable: null, changeFingerprint: "fixture" });
    const cards: string[] = [];
    const run = () => runSeatAutoRotation(input(), sources, project => readSeatTickState(project, stateFile), (project, row) => writeSeatTickState(project, row, stateFile),
      (_project, card) => { cards.push(card.detail); return true; }, async () => { throw new Error("an idle seat is not nudged"); }, { rotate });
    expect(await run()).toContain("auto-rotation: failed");
    expect(calls).toHaveLength(1);
    const [body, , , admission] = calls[0]!;
    expect(body).toMatchObject({ project, expectedIncumbentSeatEpoch: 4 });
    expect(body.handoffNotes).toContain("the conversation was older than 6 hours");
    expect(admission).toMatchObject({ autonomous: true, seatRecovery: true, automaticReplacement: { conversationId: seat.conversationId, seatEpoch: 4 } });
    // The attempt the writer stored is read back whole by the reader.
    expect(readSeatTickState(project, stateFile).autoRotation?.lastAttempt).toMatchObject({ reason: "age", maxAgeHours: 6, tokens: 120_000,
      state: "failed", error: "fixture launch refused", told: { report: true, card: true } });
    expect(cards).toHaveLength(1);
    // The persisted cooldown holds the next tick, as for a context rotation.
    expect(await run()).toContain("cooldown");
    expect(calls).toHaveLength(1);
  });
});
