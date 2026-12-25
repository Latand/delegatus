import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CODEX_TOKEN_COUNT } from "../orchestrator/codexUsage.fixture";
import { contextReading, readOrchestratorTranscriptFacts } from "../orchestrator/health";
import { autoRotationCardNotice, autoRotationStep, type AutoRotationAttempt, type SeatContextUsage } from "./seatAutoRotation";
import { defaultSeatTickSettings, effectiveSeatTickSettings } from "./seatTickSettings";
import { AUTO_ROTATE_COOLDOWN_MS } from "./seatTick";
import { emptySeatTickState, type SeatTickSeatInput } from "./types";

const NOW = Date.parse("2026-10-09T03:00:00Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const actor = { kind: "gateway", conversationId: null, project: null, seatEpoch: null } as const;
const settings = effectiveSeatTickSettings({ ...defaultSeatTickSettings("fixture"), autoRotate: {
  enabled: true, thresholdPercent: 60, updatedAt: at(0), setBy: actor, why: null,
} }, NOW, AUTO_ROTATE_COOLDOWN_MS);
const seat: SeatTickSeatInput = { conversationId: "conversation_fixture", seatEpoch: 1, path: "/srv/fixture.jsonl", designatedAt: at(-60), turn: "idle", activity: null, mandateCarriesTickContract: true };
const usage: SeatContextUsage = { engine: "claude", model: "opus", tokens: 610_000, windowTokens: 1_000_000, estimated: false };
const base = { settings, seat, state: emptySeatTickState(), pendingSeat: false, usage, now: NOW, drainHeld: false, authIncidentOpen: false };
const busy = { ...seat, turn: "busy", activity: { lifecycle: "running", turnState: "busy" } } as SeatTickSeatInput;
const attempt = (state: AutoRotationAttempt["state"], minutes: number): AutoRotationAttempt => ({ id: "fixture-attempt", seatEpoch: 1, conversationId: seat.conversationId,
  startedAt: at(minutes), tokens: 610_000, windowTokens: 1_000_000, thresholdPercent: 60, state, told: { report: true, card: true } });

describe("context auto-rotation decision", () => {
  test.each([50, 60, 90])("Codex provider totals govern a threshold of %i percent", thresholdPercent => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-rotation-"));
    const transcript = path.join(directory, "context.jsonl");
    try {
      for (const delta of [-1, 0, 1]) {
        const row = structuredClone(CODEX_TOKEN_COUNT);
        const total = row.payload.info.model_context_window * thresholdPercent / 100 + delta;
        const record = { ...row, payload: { ...row.payload, info: { ...row.payload.info,
          last_token_usage: { ...row.payload.info.last_token_usage, input_tokens: total - 420, total_tokens: total },
        } } };
        fs.writeFileSync(transcript, JSON.stringify(record) + "\n");
        const reading = contextReading({ policy: null, facts: readOrchestratorTranscriptFacts(transcript, null) });
        const result = autoRotationStep({ ...base,
          settings: { ...settings, autoRotate: { ...settings.autoRotate!, thresholdPercent } },
          usage: { engine: "codex", model: "gpt-6.1-sol", tokens: reading.tokens, windowTokens: reading.limit, estimated: reading.estimated },
        });
        expect(result.kind).toBe(delta < 0 ? "none" : "rotate");
        expect(reading.tokens).toBe(total);
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
  test("absent setting is off and leaves state untouched", () => {
    const state = { ...base.state, autoRotation: { lastAttempt: attempt("failed", -10) } };
    const result = autoRotationStep({ ...base, state, settings: effectiveSeatTickSettings(defaultSeatTickSettings("fixture"), NOW, AUTO_ROTATE_COOLDOWN_MS) });
    expect(result).toEqual({ kind: "none", detail: null, next: state.autoRotation });
    expect(result.next).toBe(state.autoRotation);
  });
  test.each([
    [seat, "rotate"], [busy, "wait"], [{ ...seat, turn: "busy", activity: null }, "wait"],
    [{ ...seat, turn: "busy", activity: { lifecycle: "waiting", turnState: "idle" } }, "rotate"],
    [{ ...seat, turn: "busy", activity: { lifecycle: "stalled", reason: "host_alive_transcript_silent", turnState: "busy" } }, "wait"],
    [{ ...seat, turn: "busy", activity: { lifecycle: "stalled", turnState: "unknown" } }, "wait"],
    [{ ...seat, turn: "busy", activity: { lifecycle: "waiting" } }, "wait"],
    [{ ...seat, turn: "unknown" }, "wait"], [{ ...seat, turn: "terminal" }, "rotate"],
  ] as const)("turn %j yields %s", (value, expected) => expect(autoRotationStep({ ...base, seat: value as SeatTickSeatInput }).kind).toBe(expected));
  test("outstanding wake fences an otherwise idle seat", () => {
    expect(autoRotationStep({ ...base, state: { ...base.state, outstandingWake: { conversationId: seat.conversationId } as never } }).kind).toBe("wait");
  });
  test("one nudge after fifteen minutes, withheld with wakes off, scoped to the epoch", () => {
    const state = { ...base.state, autoRotation: { overSince: { seatEpoch: 1, at: at(-14) } } };
    expect(autoRotationStep({ ...base, seat: busy, state }).kind).toBe("wait");
    const nudged = autoRotationStep({ ...base, seat: busy, state, now: NOW + 60_000 });
    expect(nudged.kind).toBe("nudge");
    expect(autoRotationStep({ ...base, seat: busy, state: { ...state, autoRotation: nudged.next }, now: NOW + 5 * 60_000 }).kind).toBe("wait");
    expect(autoRotationStep({ ...base, seat: busy, state, settings: { ...settings, enabled: false }, now: NOW + 60_000 }).kind).toBe("wait");
    const nextEpoch = { ...busy, seatEpoch: 2 };
    const nextState = { ...state, autoRotation: { ...nudged.next, overSince: { seatEpoch: 2, at: at(-15) } } };
    expect(autoRotationStep({ ...base, seat: nextEpoch, state: nextState }).kind).toBe("nudge");
  });
  test("a silent busy turn receives the bounded handoff nudge and remains deferred", () => {
    const stalled = { ...busy, activity: { lifecycle: "stalled", turnState: "busy" } } as SeatTickSeatInput;
    const state = { ...base.state, autoRotation: { overSince: { seatEpoch: 1, at: at(-15) } } };
    const result = autoRotationStep({ ...base, seat: stalled, state });
    expect(result.kind).toBe("nudge");
    expect(autoRotationStep({ ...base, seat: stalled, state: { ...state, autoRotation: result.next } }).kind).toBe("wait");
  });
  test("estimates wait, compaction clears the episode, equality triggers", () => {
    expect(autoRotationStep({ ...base, usage: { ...usage, tokens: 1_500_000, estimated: true } }).kind).toBe("wait");
    const state = { ...base.state, autoRotation: { overSince: { seatEpoch: 1, at: at(-15) }, nudged: { seatEpoch: 1, at: at(-5) } } };
    const below = autoRotationStep({ ...base, state, usage: { ...usage, tokens: 590_000 } });
    expect(below.kind).toBe("none"); expect(below.next?.overSince).toBeUndefined(); expect(below.next?.nudged).toBeUndefined();
    expect(autoRotationStep({ ...base, usage: { ...usage, tokens: 600_000 } }).kind).toBe("rotate");
  });
  test.each(["pending", "failed", "superseded"] as const)("%s attempt enforces a persistent sixty-minute cooldown", state => {
    const row = { ...base.state, autoRotation: { lastAttempt: attempt(state, -59) } };
    expect(autoRotationStep({ ...base, state: row }).kind).toBe("wait");
    expect(autoRotationStep({ ...base, state: row, now: NOW + 60_000 }).kind).toBe("rotate");
  });
  // #5490: the hour stops retry loops. A rotation that succeeded retries nothing,
  // so the successor is replaced as soon as it is due itself.
  test("a successful rotation leaves no cooldown on the successor", () => {
    const successor = { ...seat, seatEpoch: 2, conversationId: "conversation_successor" };
    const row = { ...base.state, autoRotation: { lastAttempt: { ...attempt("rotated", -1), successorConversationId: successor.conversationId } } };
    expect(autoRotationStep({ ...base, seat: successor, state: row }).kind).toBe("rotate");
    expect(autoRotationStep({ ...base, seat: successor, state: row, usage: { ...usage, tokens: 100_000 } }).kind).toBe("none");
  });
  /* #5490: with no wait after a success, a seat that starts at its trigger was
     replaced at every check. Each replacement here starts a fresh seat. */
  describe("replacements in a row without work between them", () => {
    const learned = { model: "opus", tokens: 66_000, at: at(-600) }; // Trigger 59,400.
    type Auto = NonNullable<typeof base.state.autoRotation>;
    const reading = (tokens: number, over: Partial<SeatContextUsage> = {}): SeatContextUsage => ({ ...usage, tokens, ...over });
    /** Rotates while the step allows it; `start` and `end` are a seat's context when it began and when it is checked. */
    function run(seats: { start: number; end: number; reason?: SeatContextUsage["compaction"] }[], from: Auto = { compactionPoint: learned }) {
      let auto = from;
      const kinds: string[] = [];
      let last = autoRotationStep({ ...base, state: { ...base.state, autoRotation: auto } });
      seats.forEach(({ start, end, reason }, index) => {
        const id = `conversation_${index}`;
        last = autoRotationStep({ ...base, now: NOW + index * 60_000, seat: { ...seat, conversationId: id, seatEpoch: index + 1 }, state: { ...base.state, autoRotation: auto },
          usage: reading(end, { startTokens: start, compaction: reason ?? { count: 0, lastPreTokens: null, lastAt: null, complete: false } }) });
        kinds.push(last.paused ? "paused" : last.kind);
        auto = last.next!;
        if (last.kind === "rotate") auto = { ...auto, lastAttempt: { ...attempt("rotated", index), conversationId: id, seatEpoch: index + 1, successorConversationId: `conversation_${index + 1}`,
          ...(last.idleReplacements ? { idleReplacements: last.idleReplacements } : {}) } };
      });
      return { kinds, auto, last };
    }
    const idle = { start: 60_000, end: 62_000 };
    test("stop at the bound and stay stopped", () => {
      expect(run(Array.from({ length: 4 }, () => idle)).kinds).toEqual(["rotate", "rotate", "rotate", "paused"]);
      const { auto } = run(Array.from({ length: 4 }, () => idle));
      const again = autoRotationStep({ ...base, seat: { ...seat, conversationId: "conversation_3", seatEpoch: 4 }, now: NOW + 48 * 60 * 60_000, state: { ...base.state, autoRotation: auto }, usage: reading(62_000) });
      expect(again).toMatchObject({ kind: "wait", paused: true });
    });
    /* The pause waits for work the seat may never do. The age limit asks for no
       work, and it used to be read only while the context asked for nothing. */
    test("a paused context rotation still honors the independent age limit", () => {
      const { auto } = run(Array.from({ length: 4 }, () => idle));
      const check = (hours: number, over: object = {}, autoRotation = auto) => autoRotationStep({ ...base, seat: { ...seat, conversationId: "conversation_3", seatEpoch: 4 }, now: NOW + hours * 3_600_000,
        state: { ...base.state, autoRotation }, usage: reading(62_000, { startTokens: 60_000, startedAt: at(0) }), ...over });
      const aged = (maxAgeHours: number) => ({ settings: { ...settings, autoRotate: { ...settings.autoRotate!, maxAgeHours } } });
      expect(check(5.9)).toMatchObject({ kind: "wait", paused: true });
      expect(check(6)).toMatchObject({ kind: "rotate", reason: "age", idleReplacements: 3 });
      expect(check(6).lowered).toBeUndefined();
      expect(check(11.9, aged(12))).toMatchObject({ kind: "wait", paused: true });
      expect(check(12, aged(12))).toMatchObject({ kind: "rotate", reason: "age" });
      expect(check(200, aged(0))).toMatchObject({ kind: "wait", paused: true });
      // Due, and still only at an idle moment, unasked, and after the hour a failure costs.
      const mid = check(6, { seat: { ...busy, conversationId: "conversation_3", seatEpoch: 4 } });
      expect(mid.kind).toBe("wait"); expect(mid.next?.nudged).toBeUndefined();
      const failed = { ...auto, lastAttempt: { ...attempt("failed", 350), conversationId: "conversation_3", seatEpoch: 4, idleReplacements: 3 } };
      expect(check(6, {}, failed)).toMatchObject({ kind: "wait", detail: expect.stringContaining("cooldown") });
      expect(check(6.9, {}, failed)).toMatchObject({ kind: "rotate", reason: "age" });
      // The replacement carries the count: starting at the trigger again, it waits for its own age.
      const next = { ...check(6).next!, lastAttempt: { ...attempt("rotated", 360), conversationId: "conversation_3", seatEpoch: 4, successorConversationId: "conversation_4", idleReplacements: 3 } };
      expect(check(6.1, { seat: { ...seat, conversationId: "conversation_4", seatEpoch: 5 }, usage: reading(62_000, { startTokens: 60_000, startedAt: at(360) }) }, next)).toMatchObject({ kind: "wait", paused: true });
    });
    test("a seat that worked rotates at once and starts the count again", () => {
      const worked = { start: 20_000, end: 60_000 };
      expect(run([idle, idle, idle, worked, idle, idle, idle, idle]).kinds).toEqual(["rotate", "rotate", "rotate", "rotate", "rotate", "rotate", "rotate", "paused"]);
      expect(run(Array.from({ length: 12 }, () => worked)).kinds).toEqual(Array.from({ length: 12 }, () => "rotate"));
    });
    test("the paused seat is replaced once its own context has grown", () => {
      const { auto } = run(Array.from({ length: 4 }, () => ({ start: 35_000, end: 60_000 })));
      const check = (tokens: number) => autoRotationStep({ ...base, seat: { ...seat, conversationId: "conversation_3", seatEpoch: 4 }, state: { ...base.state, autoRotation: auto }, usage: reading(tokens) });
      expect(check(64_000)).toMatchObject({ kind: "wait", paused: true });
      expect(check(65_000).kind).toBe("rotate"); expect(check(65_000).idleReplacements).toBeUndefined();
    });
    test("seats Claude compacts again and again are bounded the same way", () => {
      const compacted = { start: 60_000, end: 21_000, reason: { count: 1, lastPreTokens: 62_000, lastAt: at(-1), complete: true } };
      expect(run(Array.from({ length: 4 }, () => compacted)).kinds).toEqual(["rotate", "rotate", "rotate", "paused"]);
    });
    test("a paused busy seat is not asked to wrap up", () => {
      const { auto } = run(Array.from({ length: 4 }, () => idle));
      const step = autoRotationStep({ ...base, seat: { ...busy, conversationId: "conversation_3", seatEpoch: 4 }, now: NOW + 60 * 60_000, state: { ...base.state, autoRotation: auto }, usage: reading(62_000) });
      expect(step).toMatchObject({ kind: "wait", paused: true }); expect(step.next?.nudged).toBeUndefined();
    });
    test("a seat somebody else designated, or a changed setting, counts afresh", () => {
      const { auto } = run(Array.from({ length: 4 }, () => idle));
      const step = (over: object) => autoRotationStep({ ...base, now: NOW + 60 * 60_000, seat: { ...seat, conversationId: "conversation_3", seatEpoch: 4 }, state: { ...base.state, autoRotation: auto }, usage: reading(62_000), ...over });
      expect(step({ seat: { ...seat, conversationId: "conversation_manual", seatEpoch: 5 } }).kind).toBe("rotate");
      expect(step({ settings: { ...settings, autoRotate: { ...settings.autoRotate!, updatedAt: at(30) } } }).kind).toBe("rotate");
    });
    test("a failed attempt keeps its hour and does not hide the count", () => {
      const { auto } = run([idle, idle]);
      const failed = { ...auto, lastAttempt: { ...attempt("failed", 2), conversationId: "conversation_2", seatEpoch: 3 }, tenure: { conversationId: "conversation_2", startTokens: 60_000, idleReplacements: 2 } };
      const step = (minutes: number) => autoRotationStep({ ...base, now: NOW + minutes * 60_000, seat: { ...seat, conversationId: "conversation_2", seatEpoch: 3 }, state: { ...base.state, autoRotation: failed }, usage: reading(62_000) });
      expect(step(61).kind).toBe("wait"); expect(step(61).detail).toContain("cooldown");
      expect(step(62)).toMatchObject({ kind: "rotate", idleReplacements: 3 });
      // Its successor died after taking the seat, and the same seat is back.
      const restored = { ...failed, lastAttempt: { ...failed.lastAttempt, idleReplacements: 3 }, tenure: { conversationId: "conversation_3", startTokens: 60_000, idleReplacements: 3 } };
      const back = autoRotationStep({ ...base, now: NOW + 62 * 60_000, seat: { ...seat, conversationId: "conversation_2", seatEpoch: 5 }, state: { ...base.state, autoRotation: restored }, usage: reading(62_000) });
      expect(back).toMatchObject({ kind: "rotate", idleReplacements: 3 });
    });
  });
  test.each([{ pendingSeat: true }, { seat: { ...seat, path: null } }, { authIncidentOpen: true }, { drainHeld: true }])("fence %j creates no attempt", override => {
    const result = autoRotationStep({ ...base, ...override });
    expect(result.kind).toBe("wait"); expect(result.next?.lastAttempt).toBeUndefined();
  });
  test("unknown windows cannot trigger", () => {
    const result = autoRotationStep({ ...base, usage: { ...usage, engine: "codex", windowTokens: null } });
    expect(result.kind).toBe("none"); expect(result.detail).toContain("no context window");
  });
});

// The board card a settled attempt leaves (#2577 UI check): a short title and
// one plain sentence in the operator's language. Ids, token counts and the
// engine's English error go to the record the card keeps in its details.
describe("context auto-rotation board card", () => {
  const attempt = (over: Partial<AutoRotationAttempt>): AutoRotationAttempt => ({
    id: "seat-autorotate:viewer:3:2026-10-09T02:29:00.000Z", seatEpoch: 3, conversationId: "conversation_before", startedAt: "2026-10-09T02:29:00.000Z",
    tokens: 720000, windowTokens: 1000000, thresholdPercent: 60, triggerTokens: 600000, state: "rotated", told: { report: false, card: false }, ...over,
  });
  const rotated = attempt({ successorConversationId: "conversation_after" });
  const failed = attempt({ state: "failed", error: "successor launch failed; the predecessor was restored" });
  test.each([
    ["en", rotated, "Orchestrator replaced\nContext reached 60%; a fresh orchestrator took over with a handoff."],
    ["uk", rotated, "Оркестратора замінено\nКонтекст досяг 60%, тож справи передано новому оркестратору."],
    ["en", failed, "Automatic rotation failed\nThe current orchestrator keeps working. Next try after 06:29."],
    ["uk", failed, "Ротація не вдалася\nПоточний оркестратор працює далі. Наступна спроба після 06:29."],
  ] as const)("%s %#: the card text", (locale, a, text) => {
    const notice = autoRotationCardNotice(a, locale, "Europe/Kyiv");
    expect(notice.text).toBe(text);
    for (const hidden of ["conversation_", "720", "1000000", "successor", "monitor-ref"]) expect(notice.text).not.toContain(hidden);
    expect(notice.record).toContain("conversation_before");
    expect(notice.record).toContain("72% (720000 of 1000000 tokens, provider-reported)");
  });
  test("the record keeps the successor and the engine's error for agents", () => {
    expect(autoRotationCardNotice(rotated, "uk", null).record).toContain("New: conversation_after.");
    expect(autoRotationCardNotice(failed, "uk", null).record).toContain("Automatic rotation failed: successor launch failed; the predecessor was restored.");
  });
});
