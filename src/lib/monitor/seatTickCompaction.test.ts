import { expect, test, fs, path, SANDBOX, runSeatTickCheck, readSeatTickState, writeSeatTickState, AgentRegistry, setAgentRegistryForTests, emptySeatTickState, PROJECT, NOW, MINUTE, harness, OVERDUE, HELD, MONITOR_PROMPT, LEDGER_NOTE, REPLACEMENT_PROMPT, promptSettings, busyBoard, CURRENT_SEAT } from "./seatTickController.fixture";
import type { SeatTickSettings } from "./seatTickController.fixture";
import { roleMemorySelectorEnabled } from "@/lib/memory/settings";
import { seatTickCompactionSection } from "./report";
import { defaultSeatTickSources } from "./seatTickSources";

/* #5055. A seat's transcript records a compaction; the checks after it run the
   real scan, decision, renderer, landing and state store over that transcript. */

type Engine = "claude" | "codex";
const HOUR = 61 * MINUTE;
const row = (value: object) => `${JSON.stringify(value)}\n`;
const compactionRows = (engine: Engine, at: string) => engine === "claude"
  ? row({ type: "system", subtype: "compact_boundary", timestamp: at, compactMetadata: { trigger: "auto", preTokens: 360_000 } })
  /* What Codex writes for ONE compaction: the replaced history, past a megabyte, and an event a moment later. */
  : row({ timestamp: at, ordinal: 7, type: "compacted", payload: { message: "", replacement_history: [{ text: "h".repeat(1_500_000) }] } })
    + row({ timestamp: new Date(Date.parse(at) + 30).toISOString(), type: "event_msg", payload: { type: "item_completed", item: { type: "ContextCompaction", id: "c1" } } });

function seat(engine: Engine, settings: SeatTickSettings = promptSettings()) {
  const dir = fs.mkdtempSync(path.join(SANDBOX, "compaction-"));
  const transcript = path.join(dir, `${crypto.randomUUID()}.jsonl`);
  fs.writeFileSync(transcript, row({ type: "user", timestamp: new Date(NOW - 5 * HOUR).toISOString(), message: { role: "user", content: "start" } }));
  const registry = new AgentRegistry(path.join(dir, "agent-registry.json"), () => false, undefined, { sqliteMode: "sqlite" });
  const conversationId = registry.ensureConversation(engine, transcript, null).id;
  const stateFile = path.join(dir, "seat-tick.json");
  writeSeatTickState(PROJECT, { ...emptySeatTickState(), seatEpoch: 7, ...OVERDUE, lastProposalAt: new Date(NOW).toISOString() }, stateFile);
  let hour = 0;
  return {
    stateFile, settings,
    compact: (at = new Date(NOW + hour * HOUR - 2 * MINUTE).toISOString()) => fs.appendFileSync(transcript, compactionRows(engine, at)),
    state: () => readSeatTickState(PROJECT, stateFile),
    /** One check an hour after the last, on a board that moved since. */
    async check(options: Partial<Parameters<typeof harness>[0]> = {}) {
      const now = NOW + hour++ * HOUR;
      const rig = harness({ stateFile, now, settings: this.settings, pipelines: busyBoard(now - MINUTE),
        seat: { ...CURRENT_SEAT, conversationId }, ...options });
      rig.deps.sources!.seatCompaction = defaultSeatTickSources().seatCompaction;
      setAgentRegistryForTests(registry);
      try { await runSeatTickCheck(PROJECT, rig.deps); } finally { setAgentRegistryForTests(null); }
      return rig.sent.map(message => message.text);
    },
    async wake(options: Partial<Parameters<typeof harness>[0]> = {}) {
      const sent = await this.check(options);
      expect(sent).toHaveLength(1);
      return sent[0]!;
    },
  };
}
const SHORT = "Standing monitor note unchanged";

for (const engine of ["codex", "claude"] as const) {
  for (const memory of ["on", "off"] as const) test(`a ${engine} seat gets the note and where its mandate is once, on the wake after a compaction, with learned memory ${memory}`, async () => {
    const before = process.env.LLV_ROLE_MEMORY;
    process.env.LLV_ROLE_MEMORY = memory;
    try {
    expect(roleMemorySelectorEnabled()).toBe(memory === "on");
    const f = seat(engine);
    const recovery = seatTickCompactionSection(MONITOR_PROMPT);
    const first = await f.wake();
    expect(first).toContain(MONITOR_PROMPT);
    expect(first).not.toContain(recovery);
    // No compaction: the short line, as before.
    const second = await f.wake();
    expect(second).toContain(SHORT);
    expect(second).not.toContain(MONITOR_PROMPT);
    f.compact();
    const third = await f.wake();
    expect(third).toContain(recovery);
    expect(third).toContain(MONITOR_PROMPT);
    expect(third).not.toContain(SHORT);
    // The agenda is still there beside it.
    expect(third).toContain("pipeline_0000ab");
    const fourth = await f.wake();
    expect(fourth).toContain(SHORT);
    expect(fourth).not.toContain(recovery);
    // A second compaction is a new one.
    f.compact();
    expect(await f.wake()).toContain(recovery);
    expect(await f.wake()).toContain(SHORT);
    } finally {
      if (before === undefined) delete process.env.LLV_ROLE_MEMORY; else process.env.LLV_ROLE_MEMORY = before;
    }
  });
}

test("a note longer than the wake's preview comes back whole, and one past the recovery bound says where the rest is", async () => {
  const f = seat("claude", { ...promptSettings(), monitorPrompt: LEDGER_NOTE });
  await f.wake();
  expect(await f.wake()).toContain(SHORT);
  f.compact();
  const text = await f.wake();
  expect(LEDGER_NOTE.length).toBeGreaterThan(1_000);
  expect(text).toContain(LEDGER_NOTE);
  expect(text).toContain("pipeline_0004ab");

  f.settings = { ...promptSettings(), monitorPrompt: "ї".repeat(15_000) };
  f.compact();
  const long = await f.wake();
  expect(Buffer.byteLength(long)).toBeLessThan(32_000);
  expect(long).toContain("ї".repeat(4_900));
  expect(long).toContain("[preview, 15000 chars");
});

test("a seat with no note still learns that its context was compacted, once", async () => {
  const f = seat("claude", { ...promptSettings(), monitorPrompt: null });
  await f.wake();
  f.compact();
  expect(await f.wake()).toContain(seatTickCompactionSection(null));
  expect(await f.wake()).not.toContain(seatTickCompactionSection(null));
});

test("a wake that never landed leaves the compaction owed", async () => {
  const f = seat("claude");
  await f.wake();
  f.compact();
  const refused = await f.wake({ delivery: { ok: false, outcome: "failed", error: "temporarily unavailable", status: 503 } });
  expect(refused).toContain(seatTickCompactionSection(MONITOR_PROMPT));
  expect(f.state().compactionShown).toBeUndefined();
  // The refused attempt is rebuilt from current sources and still carries it.
  f.settings = { ...promptSettings(), monitorPrompt: REPLACEMENT_PROMPT };
  const retried = await f.wake({ wakeState: "absent" });
  expect(retried).toContain(seatTickCompactionSection(REPLACEMENT_PROMPT));
  expect(f.state().compactionShown).toBeTruthy();
});

test("a wake the transport holds answers the compaction only once it lands", async () => {
  const f = seat("claude");
  await f.wake();
  f.compact();
  await f.wake({ delivery: HELD });
  const held = f.state().outstandingWake!;
  expect(held.commit.compactionShown).toBeTruthy();
  expect(f.state().compactionShown).toBeUndefined();
  // A check settles the held wake; the one after it has the short line again.
  expect(await f.check({ wakeState: "landed" })).toEqual([]);
  expect(f.state().compactionShown).toBe(held.commit.compactionShown!);
  expect(await f.wake()).toContain(SHORT);
});
