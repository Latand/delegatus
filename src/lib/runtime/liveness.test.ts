import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";

import {
  conversationTurnLiveness,
  backgroundWorkAwaitedAtCut,
  decideTurnLiveness,
  engineRecordSince,
  LIVENESS_CPU_PROGRESS_WINDOW_MS,
  LIVENESS_OBSERVATION_WINDOW_MS,
  observeHostCpuProgress,
  outstandingDeliverySince,
  processLaunchedAt,
  readHostProcessEvidence,
  readTranscriptEvidence,
  resetHostCpuProgressForTests,
  restartCutDecision,
  transcriptCutEvidenceFromRecords,
  transcriptEvidenceFromRecords,
  type RestartCutInput,
  type TurnLivenessEvidence,
} from "./liveness";
import type { HostTurnRecord } from "./eventStore";
import type { StableTailRead } from "@/lib/scanner/activity";
import { openClaudeApiRequest } from "./claudeApiRequest";

const NOW = Date.parse("2026-08-29T04:02:00.000Z");
const MINUTE = 60_000;

test.each([
  ["tools-used", [{ type: "tools-used", tools: ["Read"] }]],
  ["last-prompt and session metadata", [
    { type: "last-prompt", lastPrompt: "Fixture prompt." }, { type: "session-owner" }, { type: "atis-latch" },
  ]],
  ["route and data-flow metadata", [
    { type: "api-request-route", route: "messages" }, { type: "data-flow-records", records: [] },
    { type: "queue-operation", operation: "enqueue" },
  ]],
] as const)("Claude API request remains open after %s metadata", (_name, metadata) => {
  const at = "2026-11-25T07:46:31.000Z";
  const request = { type: "api-request", id: "fixture-request", timestamp: at };
  const tail: StableTailRead = { integrity: "complete", prefixTruncated: false, records: [request, ...metadata] };
  expect(openClaudeApiRequest(tail)).toEqual({ id: "fixture-request", at: Date.parse(at), index: 0 });
  expect(openClaudeApiRequest({ ...tail, records: [...tail.records, { type: "assistant", timestamp: "2026-11-25T07:47:00.000Z" }] })).toBeNull();
});

test.each([
  ["assistant response", { type: "assistant" }],
  ["user tool result", { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "fixture-tool" }] } }],
  ["API error", { type: "system", subtype: "api_error" }],
  ["API retry", { type: "system", subtype: "api_retry" }],
  ["retry record", { type: "retry" }],
] as const)("Claude API %s supersedes the open request", (_name, response) => {
  const tail: StableTailRead = { integrity: "complete", prefixTruncated: false, records: [
    { type: "api-request", id: "fixture-request", timestamp: "2026-11-25T07:46:31.000Z" }, response,
  ] };
  expect(openClaudeApiRequest(tail)).toBeNull();
});

test("a newer Claude API request replaces the previous open request", () => {
  expect(openClaudeApiRequest({ integrity: "complete", prefixTruncated: false, records: [
    { type: "api-request", id: "older", timestamp: "2026-11-25T07:46:31.000Z" },
    { type: "api-request", id: "newer", timestamp: "2026-11-25T07:47:31.000Z" },
  ] })).toMatchObject({ id: "newer", index: 1 });
});

test("delivery liveness reads only its conversation and agrees with the complete reservation ledger", async () => {
  const { AgentRegistry, normalizeRegistry } = await import("@/lib/agent/registry");
  const { SqliteAgentRegistryStore } = await import("@/lib/agent/sqliteRegistryStore");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "liveness-index-"));
  const seed = new AgentRegistry(path.join(directory, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = seed.ensureConversation("codex", "/sessions/liveness-index.jsonl", "default");
  const template = seed.holdDelivery(conversation.id, "fixture", "fixture");
  const initial = seed.snapshot();
  seed.close();
  for (let n = 0; n < 2_000; n++) {
    const id = `history-${n}`;
    initial.heldDeliveries[id] = { ...template, id, conversationId: `conversation_history-${n}`,
      state: "delivered", createdAt: new Date(NOW - n * MINUTE).toISOString() };
  }
  const states = ["held", "assigned", "delivery-uncertain", "delivered", "failed"] as const;
  states.forEach((state, n) => {
    const id = `selected-${n}`;
    initial.heldDeliveries[id] = { ...template, id, state, createdAt: new Date(NOW - (n + 1) * MINUTE).toISOString() };
  });
  initial.heldDeliveries["invalid-clock"] = { ...template, id: "invalid-clock", createdAt: "invalid" };
  let reads = 0;
  const store = new SqliteAgentRegistryStore(path.join(directory, "registry.sqlite"), {
    initialSnapshot: initial, normalize: normalizeRegistry,
    onRowPayloadRead: (collection, count) => { if (collection === "heldDeliveries") reads += count; },
  });
  try {
    store.archiveInactive(4_096);
    const snapshot = store.readOnlySnapshot().file;
    reads = 0;
    expect(outstandingDeliverySince(snapshot, conversation.id)).toBe(NOW - 3 * MINUTE);
    expect(outstandingDeliverySince(snapshot, conversation.id, "selected-0")).toBe(NOW - 3 * MINUTE);
    expect(reads).toBeLessThanOrEqual(10);
    const oracle = (id: string) => {
      const clocks = Object.values(initial.heldDeliveries).filter(row => row.conversationId === id
        && ["held", "assigned", "delivery-uncertain"].includes(row.state))
        .map(row => Date.parse(row.createdAt)).filter(Number.isFinite);
      return clocks.length ? Math.min(...clocks) : null;
    };
    for (const id of new Set(["conversation_absent", ...Object.values(initial.heldDeliveries).map(row => row.conversationId)])) {
      expect(outstandingDeliverySince(snapshot, id)).toBe(oracle(id));
      expect(outstandingDeliverySince(initial, id)).toBe(oracle(id));
    }
    store.mutate(file => {
      file.heldDeliveries["selected-2"]!.state = "delivered";
      file.heldDeliveries["fresh"] = { ...template, id: "fresh", createdAt: new Date(NOW - 4 * MINUTE).toISOString() };
      expect(outstandingDeliverySince(file, conversation.id)).toBe(NOW - 4 * MINUTE);
    }, false);
    expect(outstandingDeliverySince(store.readOnlySnapshot().file, conversation.id)).toBe(NOW - 4 * MINUTE);
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test.each(["delete", "rebind"] as const)("a held delivery snapshot preserves its conversation lookup after a peer %s", async (change) => {
  const { AgentRegistry, normalizeRegistry } = await import("@/lib/agent/registry");
  const { SqliteAgentRegistryStore } = await import("@/lib/agent/sqliteRegistryStore");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "liveness-held-delivery-"));
  const filename = path.join(directory, "registry.sqlite");
  const seed = new AgentRegistry(path.join(directory, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = seed.ensureConversation("codex", "/sessions/held-delivery.jsonl", "default");
  const delivery = seed.holdDelivery(conversation.id, "fixture", "fixture");
  const initial = seed.snapshot();
  initial.heldDeliveries[delivery.id]!.state = "assigned";
  seed.close();
  const options = { initialSnapshot: initial, normalize: normalizeRegistry };
  const reader = new SqliteAgentRegistryStore(filename, options);
  const writer = new SqliteAgentRegistryStore(filename, options);
  try {
    const held = reader.readOnlySnapshot().file;
    const expected = Date.parse(delivery.createdAt);
    expect(outstandingDeliverySince(held, conversation.id)).toBe(expected);
    expect(Object.values(held.heldDeliveries)
      .filter(row => row.conversationId === conversation.id && ["held", "assigned", "delivery-uncertain"].includes(row.state))
      .map(row => Date.parse(row.createdAt)).filter(Number.isFinite).sort((left, right) => left - right)[0] ?? null).toBe(expected);

    writer.mutate(file => {
      if (change === "delete") delete file.heldDeliveries[delivery.id];
      else file.heldDeliveries[delivery.id]!.conversationId = "conversation_rebound";
    }, false);

    expect(outstandingDeliverySince(held, conversation.id)).toBe(expected);
    expect(outstandingDeliverySince(reader.readOnlySnapshot().file, conversation.id)).toBeNull();
  } finally {
    writer.close();
    reader.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function evidence(overrides: {
  transcriptTail?: Partial<TurnLivenessEvidence["transcriptTail"]>;
  host?: Partial<TurnLivenessEvidence["host"]>;
  delivery?: Partial<TurnLivenessEvidence["delivery"]>;
} = {}): TurnLivenessEvidence {
  return {
    now: NOW,
    transcriptTail: {
      lastEventAt: NOW - MINUTE,
      kind: "tool-call",
      lastWriteAt: NOW - MINUTE,
      turn: "busy",
      ...overrides.transcriptTail,
    },
    host: {
      expected: { pid: 4242, startIdentity: "4242:900" },
      present: true,
      observedIdentity: "4242:900",
      cpuMs: 4_700,
      cpuProgress: null,
      launchedAt: NOW - 30 * MINUTE,
      ...overrides.host,
    },
    delivery: { outstandingSince: null, ...overrides.delivery },
  };
}

test("a ten-minute gap after a tool call this host wrote is still working", () => {
  const decision = decideTurnLiveness(evidence({
    transcriptTail: { lastEventAt: NOW - 10 * MINUTE, lastWriteAt: NOW - 10 * MINUTE, kind: "tool-call", turn: "busy" },
    host: { cpuMs: 12 },
  }));
  expect(decision.state).toBe("working");
  expect(decision.reason).toContain("after its own launch");
  expect(decision.since).toBeNull();
});

test("a host appending to a transcript whose tail cannot be parsed is judged either way", () => {
  /* The file is being written, which used to be enough to answer `working`.
     It is the same observation a host makes while replaying a transcript it
     will never answer, and the tail that would separate them is the one thing
     unreadable here — so the reading stops at the gate with the verdicts that
     matter: no kill, no retry, no nudge (#1281). */
  const decision = decideTurnLiveness(evidence({
    transcriptTail: { lastEventAt: null, kind: null, lastWriteAt: NOW - 30_000, turn: "unknown" },
  }));
  expect(decision.state).toBe("unknown");
  expect(decision.since).toBeNull();
});

test("a host writing normally is working", () => {
  expect(decideTurnLiveness(evidence({
    transcriptTail: { lastEventAt: NOW - 2_000, lastWriteAt: NOW - 2_000 },
  })).state).toBe("working");
});

test.each([false, true])("adoption sidecars cannot make an inherited message working (post-launch message: %s)", async (wroteMessage) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-liveness-adoption-"));
  try {
    const pathname = path.join(directory, "session.jsonl");
    const messageAt = wroteMessage ? NOW - 10_000 : NOW - 3 * 24 * 60 * MINUTE;
    fs.writeFileSync(pathname, [
      { type: "assistant", timestamp: new Date(messageAt).toISOString(), message: { content: [{ type: "tool_use", id: "t1", name: "Bash" }] } },
      { type: "mode", mode: "default", timestamp: new Date(NOW).toISOString() },
      { type: "last-prompt", lastPrompt: "resume" },
    ].map((record) => JSON.stringify(record)).join("\n") + "\n");
    fs.utimesSync(pathname, NOW / 1_000, NOW / 1_000);
    const transcriptTail = await readTranscriptEvidence("claude", pathname);
    const decision = decideTurnLiveness(evidence({
      transcriptTail,
      host: { launchedAt: NOW - MINUTE, cpuMs: 0 },
    }));
    expect(decision.state).toBe(wroteMessage ? "working" : "unknown");
    expect(decision.lastEvent).toEqual({ kind: "tool-call", at: messageAt });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("the #1281 specimen — nothing written and no CPU since its own launch — is severed", () => {
  const decision = decideTurnLiveness(evidence({
    /* The last transcript event is the pre-redeploy tool result, before this
       process existed: this host inherited the turn from a severed predecessor. */
    transcriptTail: { lastEventAt: NOW - 38 * MINUTE, lastWriteAt: NOW - 38 * MINUTE, kind: "tool-result", turn: "busy" },
    host: { launchedAt: NOW - 34 * MINUTE, cpuMs: 4_700 },
  }));
  expect(decision.state).toBe("severed");
  expect(decision.reason).toContain("written nothing since its own launch");
  expect(decision.reason).toContain("tool-result");
  expect(decision.lastEvent).toEqual({ kind: "tool-result", at: NOW - 38 * MINUTE });
  /* Stable, so a consumer's grace period does not restart on every read. */
  expect(decision.since).toBe(NOW - 34 * MINUTE);
});

test("the #1296 measured CPU-flat window is severed despite one-time launch CPU", () => {
  const decision = decideTurnLiveness(evidence({
    transcriptTail: { lastEventAt: NOW - 5 * MINUTE, lastWriteAt: NOW - 5 * MINUTE, kind: "tool-result", turn: "busy" },
    host: {
      launchedAt: NOW - 4 * MINUTE,
      cpuMs: 1_700,
      cpuProgress: { consumedMs: 200, observedMs: 100_000 },
    },
  }));

  expect(decision.state).toBe("severed");
  expect(decision.reason).toContain("only 200ms");
  expect(decision.reason).toContain("latest 100s");
});

test("CPU progress sampling keeps the oldest sample that spans the observation window", () => {
  resetHostCpuProgressForTests();
  const processIdentity = { pid: 77, startIdentity: "77:6000" };
  const sample = (now: number, cpuMs: number) => observeHostCpuProgress({
    process: processIdentity,
    observedIdentity: processIdentity.startIdentity,
    cpuMs,
    transcriptLastWriteAt: NOW - 5 * MINUTE,
    now,
  });

  expect(sample(NOW, 1_500)).toBeNull();
  expect(sample(NOW + LIVENESS_CPU_PROGRESS_WINDOW_MS - 1, 1_620)).toBeNull();
  expect(sample(NOW + LIVENESS_CPU_PROGRESS_WINDOW_MS, 1_630)).toEqual({
    consumedMs: 130,
    observedMs: LIVENESS_CPU_PROGRESS_WINDOW_MS,
  });
});

test("a working CPU window remains evidence on the next ordinary poll", () => {
  resetHostCpuProgressForTests();
  const processIdentity = { pid: 78, startIdentity: "78:6000" };
  const sample = (now: number, cpuMs: number) => observeHostCpuProgress({
    process: processIdentity,
    observedIdentity: processIdentity.startIdentity,
    cpuMs,
    transcriptLastWriteAt: NOW - 5 * MINUTE,
    now,
  });

  expect(sample(NOW, 4_700)).toBeNull();
  expect(sample(NOW + LIVENESS_CPU_PROGRESS_WINDOW_MS, 5_000)).toEqual({
    consumedMs: 300,
    observedMs: LIVENESS_CPU_PROGRESS_WINDOW_MS,
  });
  expect(sample(NOW + LIVENESS_CPU_PROGRESS_WINDOW_MS + 10_000, 5_050)).toEqual({
    consumedMs: 350,
    observedMs: LIVENESS_CPU_PROGRESS_WINDOW_MS + 10_000,
  });
});

test("an inherited turn whose host is burning CPU is working", () => {
  const decision = decideTurnLiveness(evidence({
    transcriptTail: { lastEventAt: NOW - 38 * MINUTE, lastWriteAt: NOW - 38 * MINUTE, kind: "tool-result", turn: "busy" },
    host: { launchedAt: NOW - 10 * MINUTE, cpuMs: 120_000 },
  }));
  expect(decision.state).toBe("working");
  expect(decision.reason).toContain("CPU");
});

test("a process that no longer exists is severed from the last thing it did", () => {
  const decision = decideTurnLiveness(evidence({
    host: { present: false, observedIdentity: null, cpuMs: null },
  }));
  expect(decision.state).toBe("severed");
  expect(decision.since).toBe(NOW - MINUTE);
  expect(decision.turn).toBe("busy");
});

test("every reading that reaches severed answers unknown once the turn is unreadable", () => {
  /* The four routes to `severed`, each handed the process and delivery facts
     that decide it and a tail that cannot be parsed instead of one that ends on
     an open turn. None of them may still decide: what separates a turn severed
     mid-work from a turn that ended long ago under a row nobody updated is the
     transcript, and that is the missing evidence in all four (#1281). */
  const unreadable = { lastEventAt: null, kind: null, lastWriteAt: NOW - 38 * MINUTE, turn: "unknown" } as const;

  const gone = decideTurnLiveness(evidence({
    transcriptTail: unreadable,
    host: { present: false, observedIdentity: null, cpuMs: null },
  }));
  expect(gone.state).toBe("unknown");
  expect(gone.since).toBeNull();

  const reusedPid = decideTurnLiveness(evidence({
    transcriptTail: unreadable,
    host: { observedIdentity: "4242:99999" },
  }));
  expect(reusedPid.state).toBe("unknown");
  expect(reusedPid.since).toBeNull();

  const noCpuSinceLaunch = decideTurnLiveness(evidence({
    transcriptTail: unreadable,
    host: { launchedAt: NOW - 34 * MINUTE, cpuMs: 4_700 },
  }));
  expect(noCpuSinceLaunch.state).toBe("unknown");
  expect(noCpuSinceLaunch.since).toBeNull();

  const deliveryWaiting = decideTurnLiveness(evidence({
    transcriptTail: unreadable,
    host: { launchedAt: NOW - 34 * MINUTE, cpuMs: null },
    delivery: { outstandingSince: NOW - 6 * MINUTE },
  }));
  expect(deliveryWaiting.state).toBe("unknown");
  expect(deliveryWaiting.since).toBeNull();
});

test("a settled turn whose host has since exited reads as settled", () => {
  /* An idle seat at a redeploy: nothing was in flight, so nothing was cut off
     and there is nothing to resume (#1276). */
  const decision = decideTurnLiveness(evidence({
    transcriptTail: { turn: "terminal", kind: "assistant-message" },
    host: { present: false, observedIdentity: null, cpuMs: null },
  }));
  expect(decision.state).toBe("settled");
});

test("a pid the registry no longer owns is severed", () => {
  const decision = decideTurnLiveness(evidence({ host: { observedIdentity: "4242:99999" } }));
  expect(decision.state).toBe("severed");
  expect(decision.reason).toContain("no longer the process the registry recorded");
});

test("a present pid whose identity cannot be revalidated proves nothing about it", () => {
  /* The kernel did not answer for a pid that is there. The mismatch branch
     cannot speak, so before #1281 the reading fell through to the branches
     below it and an outstanding delivery was enough to call the turn severed —
     on a pid that may by then belong to somebody else entirely. */
  const unreadableIdentity = decideTurnLiveness(evidence({
    transcriptTail: { lastEventAt: NOW - 38 * MINUTE, lastWriteAt: NOW - 38 * MINUTE, kind: "tool-result", turn: "busy" },
    host: { present: true, observedIdentity: null, cpuMs: null, launchedAt: NOW - 34 * MINUTE },
    delivery: { outstandingSince: NOW - 30 * MINUTE },
  }));
  expect(unreadableIdentity.state).toBe("unknown");
  expect(unreadableIdentity.reason).toContain("did not report its start identity");
  expect(unreadableIdentity.since).toBeNull();

  /* Same for a row that never recorded one: there is nothing to revalidate
     against, so the pid is not evidence that this host is the recorded host. */
  const unrecordedIdentity = decideTurnLiveness(evidence({
    transcriptTail: { lastEventAt: NOW - 38 * MINUTE, lastWriteAt: NOW - 38 * MINUTE, kind: "tool-result", turn: "busy" },
    host: {
      expected: { pid: 4242, startIdentity: null },
      present: true,
      observedIdentity: "4242:900",
      cpuMs: 4_700,
      launchedAt: NOW - 34 * MINUTE,
    },
  }));
  expect(unrecordedIdentity.state).toBe("unknown");
  expect(unrecordedIdentity.reason).toContain("recorded no start identity");
});

test("a host too young to have written anything answers unknown", () => {
  const decision = decideTurnLiveness(evidence({
    transcriptTail: { lastEventAt: NOW - 38 * MINUTE, lastWriteAt: NOW - 38 * MINUTE, kind: "tool-result", turn: "busy" },
    host: { launchedAt: NOW - (LIVENESS_OBSERVATION_WINDOW_MS - 1_000), cpuMs: 0 },
  }));
  expect(decision.state).toBe("unknown");
});

test("a host waiting for a first prompt it never got is not called severed, however long the wait", () => {
  /* It inherited no turn: the transcript is empty because nothing has been
     delivered to it yet, which is a different fact from a severed turn. */
  const decision = decideTurnLiveness(evidence({
    transcriptTail: { lastEventAt: null, lastWriteAt: null, kind: null, turn: "unknown" },
    host: { launchedAt: NOW - 20 * MINUTE, cpuMs: 300 },
  }));
  expect(decision.state).toBe("unknown");
  /* A delivery that has waited says a delivery is stuck. It does not say a turn
     was cut off mid-work, and on an empty transcript there is no turn to say it
     about — so the wait no longer buys `severed` here, and the kill and retry it
     used to authorise stay refused (#1281). The same wait against a transcript
     that does end on an open turn still decides, two cases below. */
  const waited = decideTurnLiveness(evidence({
    transcriptTail: { lastEventAt: null, lastWriteAt: null, kind: null, turn: "unknown" },
    host: { launchedAt: NOW - 20 * MINUTE, cpuMs: 300 },
    delivery: { outstandingSince: NOW - 6 * MINUTE },
  }));
  expect(waited.state).toBe("unknown");
  expect(waited.since).toBeNull();
});

test("without CPU accounting an idle inherited turn is unknown until a delivery has waited", () => {
  const platformBlind = {
    transcriptTail: { lastEventAt: NOW - 38 * MINUTE, lastWriteAt: NOW - 38 * MINUTE, kind: "tool-result" as const, turn: "busy" as const },
    host: { launchedAt: NOW - 34 * MINUTE, cpuMs: null },
  };
  expect(decideTurnLiveness(evidence(platformBlind)).state).toBe("unknown");
  const waited = decideTurnLiveness(evidence({
    ...platformBlind,
    delivery: { outstandingSince: NOW - 6 * MINUTE },
  }));
  expect(waited.state).toBe("severed");
  expect(waited.reason).toContain("outstanding");
});

test("a turn this host closed itself reads as settled", () => {
  const decision = decideTurnLiveness(evidence({
    transcriptTail: { lastEventAt: NOW - MINUTE, kind: "assistant-message", turn: "terminal" },
  }));
  expect(decision.state).toBe("settled");
});

test("a row with no recorded process says nothing about an open turn", () => {
  expect(decideTurnLiveness(evidence({ host: { expected: null } })).state).toBe("unknown");
});

test("the launch clock reads both start-time token shapes", () => {
  expect(processLaunchedAt("4242:1756000000:250000")).toBe(1756000000250);
  const linux = processLaunchedAt("4242:6000", { now: () => 1_000_000, uptimeSeconds: () => 100 });
  expect(linux).toBe(1_000_000 - 100_000 + 60_000);
  expect(processLaunchedAt(null)).toBeNull();
  expect(processLaunchedAt("nonsense")).toBeNull();
});

test("process evidence reads liveness, identity and CPU for one recorded pid", () => {
  const readings = readHostProcessEvidence({ pid: 77, startIdentity: "77:6000" }, {
    pidAlive: (pid) => pid === 77,
    processIdentity: () => "77:6000",
    processCpuMs: () => 812,
    now: () => 1_000_000,
    uptimeSeconds: () => 100,
  });
  expect(readings).toMatchObject({ present: true, observedIdentity: "77:6000", cpuMs: 812 });
  expect(readings.launchedAt).toBe(960_000);
  const gone = readHostProcessEvidence({ pid: 77, startIdentity: "77:6000" }, {
    pidAlive: () => false,
    processIdentity: () => null,
    processCpuMs: () => 812,
  });
  expect(gone).toMatchObject({ present: false, cpuMs: null });
});

test("the last transcript event carries its kind for both engines", () => {
  const claudeToolCall = transcriptEvidenceFromRecords([
    { type: "user", timestamp: "2026-08-29T03:00:00.000Z", message: { content: "go" } },
    { type: "assistant", timestamp: "2026-08-29T03:01:00.000Z", message: { content: [{ type: "tool_use", id: "t1", name: "Bash" }] } },
  ], "claude", null);
  expect(claudeToolCall).toMatchObject({ kind: "tool-call", turn: "busy" });
  expect(claudeToolCall.lastEventAt).toBe(Date.parse("2026-08-29T03:01:00.000Z"));

  const claudeToolResult = transcriptEvidenceFromRecords([
    { type: "assistant", timestamp: "2026-08-29T03:01:00.000Z", message: { content: [{ type: "tool_use", id: "t1", name: "Bash" }] } },
    { type: "user", timestamp: "2026-08-29T03:02:00.000Z", message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } },
  ], "claude", null);
  expect(claudeToolResult).toMatchObject({ kind: "tool-result", turn: "busy" });

  const codex = transcriptEvidenceFromRecords([
    { timestamp: "2026-08-29T03:00:00.000Z", payload: { type: "user_message" } },
    { timestamp: "2026-08-29T03:01:00.000Z", payload: { type: "function_call", call_id: "c1" } },
  ], "codex", null);
  expect(codex).toMatchObject({ kind: "tool-call", turn: "busy" });
});

test("an unreadable transcript reports no evidence rather than an empty turn", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-liveness-transcript-"));
  try {
    const missing = await readTranscriptEvidence("claude", path.join(directory, "absent.jsonl"));
    expect(missing).toEqual({ lastEventAt: null, kind: null, lastWriteAt: null, turn: "unknown" });
    const pathname = path.join(directory, "session.jsonl");
    fs.writeFileSync(pathname, [
      JSON.stringify({ type: "assistant", timestamp: "2026-08-29T03:01:00.000Z", message: { content: [{ type: "tool_use", id: "t1" }] } }),
      "",
    ].join("\n"));
    expect(await readTranscriptEvidence("claude", pathname)).toMatchObject({ kind: "tool-call", turn: "busy" });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("conversation liveness reads the registry row and its outstanding delivery", async () => {
  const { AgentRegistry } = await import("@/lib/agent/registry");
  const { beginLegacySpawnFixture } = await import("@/lib/agent/registryTestFixtures");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-liveness-conversation-"));
  try {
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: "off" });
    /* The generation id is read back out of the transcript file name, so the
       fixture has to name the file after the session it seats. */
    const sessionId = crypto.randomUUID();
    const transcript = path.join(directory, `${sessionId}.jsonl`);
    fs.writeFileSync(transcript, `${JSON.stringify({
      type: "user",
      timestamp: "2026-08-29T03:24:05.000Z",
      message: { content: [{ type: "tool_result", tool_use_id: "t1" }] },
    })}\n`);
    /* The artifact's own clock is evidence too: it has to predate the host's
       launch, or the file counts as written since. */
    const lastWrite = new Date("2026-08-29T03:24:05.000Z");
    fs.utimesSync(transcript, lastWrite, lastWrite);
    const begun = beginLegacySpawnFixture(registry, {
      engine: "claude",
      cwd: directory,
      transport: "structured",
      accountId: null,
    });
    if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
    const settled = registry.settleSpawn(begun.receipt.launchId, {
      key: { engine: "claude", sessionId },
      artifactPath: transcript,
      cwd: directory,
      accountId: null,
      status: "live",
      host: null,
      structuredHost: {
        kind: "claude-broker",
        endpoint: "stdio:4242",
        process: { pid: 4242, startIdentity: "4242:900" },
        eventCursor: 0,
        protocolVersion: "test",
        writerClaimEpoch: 1,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 1,
      claimOwner: "structured-host:test",
      pendingAction: null,
    });
    if (settled.kind !== "settled") throw new Error("structured conversation was unavailable");
    const decision = await conversationTurnLiveness(registry, settled.conversation.id, {
      now: () => NOW,
      pidAlive: () => true,
      processIdentity: () => "4242:900",
      processCpuMs: () => 4_700,
      /* The recorded start-time token is 900 ticks (9s) into an uptime chosen so
         the launch lands at 03:28:15 — inside the redeploy window. */
      uptimeSeconds: () => (NOW - Date.parse("2026-08-29T03:28:15.000Z")) / 1_000 + 9,
    });
    expect(decision?.state).toBe("severed");
    expect(decision?.reason).toContain("tool-result");
    expect(decision?.key).toEqual({ engine: "claude", sessionId });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["busy", "terminal"] as const)(
  "a recorded %s turn buys nothing when the transcript cannot be read",
  async (recordedTurn) => {
    const { AgentRegistry } = await import("@/lib/agent/registry");
    const { beginLegacySpawnFixture } = await import("@/lib/agent/registryTestFixtures");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-liveness-stale-turn-"));
    try {
      const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: "off" });
      const sessionId = crypto.randomUUID();
      const transcript = path.join(directory, `${sessionId}.jsonl`);
      /* A tail that cannot be parsed: the read is `uncertain`, so the transcript
         has no turn, no last event and no kind to give. */
      fs.writeFileSync(transcript, '{"type":"assistant","timestamp":"2026-08-29T03:24:0');
      const lastWrite = new Date("2026-08-29T03:24:05.000Z");
      fs.utimesSync(transcript, lastWrite, lastWrite);
      const begun = beginLegacySpawnFixture(registry, {
        engine: "claude",
        cwd: directory,
        transport: "structured",
        accountId: null,
      });
      if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
      const settled = registry.settleSpawn(begun.receipt.launchId, {
        key: { engine: "claude", sessionId },
        artifactPath: transcript,
        cwd: directory,
        accountId: null,
        status: "live",
        host: null,
        structuredHost: {
          kind: "claude-broker",
          endpoint: "stdio:4242",
          process: { pid: 4242, startIdentity: "4242:900" },
          eventCursor: 0,
          protocolVersion: "test",
          writerClaimEpoch: 1,
          activeTurnRef: null,
          pendingAttention: [],
          activeFlags: [],
        },
        claimEpoch: 1,
        claimOwner: "structured-host:test",
        pendingAction: null,
      });
      if (settled.kind !== "settled") throw new Error("structured conversation was unavailable");
      /* The status word the row carries, inherited from whoever wrote it last. */
      registry.reconcileConversations([{
        engine: "claude",
        path: transcript,
        accountId: null,
        launchProfile: settled.conversation.generations.at(-1)!.launchProfile,
        turn: {
          state: recordedTurn,
          source: "lifecycle",
          terminalAt: recordedTurn === "terminal" ? "2026-08-29T03:24:05.000Z" : null,
        },
        observedAt: "2026-08-29T03:30:00.000Z",
      }]);
      expect(registry.readOnlySnapshot().conversations[settled.conversation.id]!.turn.state).toBe(recordedTurn);

      const decision = await conversationTurnLiveness(registry, settled.conversation.id, {
        now: () => NOW,
        pidAlive: () => true,
        processIdentity: () => "4242:900",
        processCpuMs: () => 4_700,
        /* The same 34-minute-old launch as the severed specimen: everything
           except the transcript is identical to the reading that is severed. */
        uptimeSeconds: () => (NOW - Date.parse("2026-08-29T03:28:15.000Z")) / 1_000 + 9,
      });

      /* Before this, an unreadable transcript borrowed the row's own word: a
         stale `busy` produced `severed` and a stale `terminal` produced
         `settled`, both with no event and no kind behind them. Neither is
         evidence, and `unknown` authorises nothing (#1281). */
      expect(decision?.state).toBe("unknown");
      expect(decision?.turn).toBe("unknown");
      expect(decision?.lastEvent).toEqual({ kind: null, at: null });
      expect(decision?.since).toBeNull();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

/* Restart cut recognition (docs/design/restart-cut-recognition.md): the
   decision table and the slice of the transcript that belongs to the host's
   newest turn. */
const AT = (offset: number) => new Date(NOW + offset * 1_000).toISOString();
const tailOf = (records: Record<string, unknown>[], prefixTruncated = false): StableTailRead =>
  ({ integrity: "complete", prefixTruncated, records });
function ledgerOf(
  turn: { turnId: string; closed?: "completed" | "interrupted" | "error" } | null,
  framesBefore: Array<[string, "user" | "assistant", string | null]> = [],
  framesAfter: Array<[string, "user" | "assistant", string | null]> = [],
  mtimeMs = NOW,
): HostTurnRecord {
  const frames = (items: typeof framesBefore) => items.map(([uuid, type, turnId]) => ({ uuid, type, turnId }));
  return {
    state: "read", identity: "ledger", mtimeMs,
    turn: turn ? { turnId: turn.turnId, closed: turn.closed ? { by: "turn-ended", status: turn.closed } : null } : null,
    framesBefore: frames(framesBefore), framesAfter: frames(framesAfter),
  };
}
const claudeUser = (uuid: string, content: unknown, extra: Record<string, unknown> = {}) =>
  ({ type: "user", uuid, timestamp: AT(0), message: { role: "user", content }, ...extra });
const claudeTool = (uuid: string, id: string) =>
  ({ type: "assistant", uuid, timestamp: AT(1), message: { model: "claude", content: [{ type: "tool_use", id, name: "Bash" }] } });
const claudeResult = (uuid: string, id: string) =>
  ({ type: "user", uuid, timestamp: AT(2), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
const claudeEnd = (uuid: string, dated = true) =>
  ({ type: "assistant", uuid, ...(dated ? { timestamp: AT(3) } : {}), message: { model: "claude", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } });
const NOTIFICATION = "<task-notification>\n<task-id>gatetask1</task-id>\n<status>completed</status>\n</task-notification>";
const codex = (type: string, extra: Record<string, unknown> = {}, dated = true) =>
  ({ ...(dated ? { timestamp: AT(0) } : {}), type: "event_msg", payload: { type, ...extra } });

const liveRow = { status: "live" as const, turnRef: "T", neverObserved: false };
test.each([
  { row: 1, input: { host: { state: "unreadable" }, record: "open" }, decision: "undecided" },
  { row: 2, input: { host: { state: "open", turnId: "T" }, record: "unreadable" }, decision: "undecided" },
  { row: 2, input: { host: { state: "none" }, record: "undelimited" }, decision: "undecided" },
  { row: 3, input: { host: { state: "open", turnId: "T" }, record: "open" }, decision: "cut" },
  { row: 3, input: { host: { state: "open", turnId: "T" }, record: "empty" }, decision: "cut" },
  { row: 3, input: { host: { state: "open", turnId: "T" }, record: "unknown" }, decision: "cut" },
  { row: 4, input: { host: { state: "open", turnId: "T" }, record: "closed" }, decision: "no-cut" },
  { row: 4, input: { host: { state: "open", turnId: "T" }, record: "closed", backgroundWork: true }, decision: "cut" },
  { row: 5, input: { host: { state: "closed", turnId: "T" }, record: "open" }, decision: "cut" },
  { row: 6, input: { host: { state: "closed", turnId: "T" }, record: "closed" }, decision: "no-cut" },
  { row: 6, input: { host: { state: "closed", turnId: "T" }, record: "empty" }, decision: "no-cut" },
  { row: 6, input: { host: { state: "closed", turnId: "T" }, record: "empty", backgroundWork: true }, decision: "cut" },
  { row: 7, input: { host: { state: "none" }, record: "empty", row: { ...liveRow, neverObserved: true } }, decision: "cut" },
  { row: 7, input: { host: { state: "none" }, record: "unknown", row: { ...liveRow, neverObserved: true } }, decision: "cut" },
  { row: 8, input: { host: { state: "none" }, record: "open", row: { status: "idle", turnRef: null, neverObserved: false } }, decision: "no-cut" },
  { row: 8, input: { host: { state: "none" }, record: "closed", row: { status: "idle", turnRef: null, neverObserved: false }, backgroundWork: true }, decision: "cut" },
  { row: 9, input: { host: { state: "none" }, record: "open" }, decision: "cut" },
  { row: 10, input: { host: { state: "none" }, record: "closed" }, decision: "no-cut" },
  { row: 10, input: { host: { state: "none" }, record: "closed", backgroundWork: true }, decision: "cut" },
  { row: 11, input: { host: { state: "none" }, record: "empty", stage: true }, decision: "cut" },
  { row: 11, input: { host: { state: "none" }, record: "unknown", stage: true }, decision: "cut" },
  { row: 12, input: { host: { state: "none" }, record: "empty" }, decision: "no-cut" },
  { row: 12, input: { host: { state: "none" }, record: "unknown" }, decision: "no-cut" },
] as const)("restart cut table row $row: $input.host.state host, $input.record record is $decision", ({ row, input, decision }) => {
  const decided = restartCutDecision({ row: liveRow, stage: false, backgroundWork: false, ...input } as RestartCutInput);
  expect(decided).toMatchObject({ decision, row });
  if (decided.decision === "cut") {
    expect(decided.namedBy).toBe(input.host.state === "none" ? "row" : "turn");
  }
});

test.each([
  { host: { state: "open", turnId: "T" }, record: "closed" },
  { host: { state: "closed", turnId: "T" }, record: "open" },
  { host: { state: "closed", turnId: "T" }, record: "empty" },
  { host: { state: "none" }, record: "closed" },
] as const)("background work that cannot be read whole leaves a $host.state host over a $record record undecided (row 2)", ({ host, record }) => {
  expect(restartCutDecision({ host, record, row: liveRow, stage: false, backgroundWork: "unreadable" }))
    .toEqual({ decision: "undecided", row: 2 });
});

test("a Claude background task remains part of an open turn's succession cut", async () => {
  const evidence = transcriptCutEvidenceFromRecords([
    claudeUser("prompt", "work"),
    claudeUser("task", NOTIFICATION),
    claudeTool("assistant", "task-tool"),
  ], "claude");
  let reads = 0;
  const result = await backgroundWorkAwaitedAtCut("claude", "/unused", evidence, NOW, false, async () => {
    reads++;
    return { state: "read", names: ["background task gatetask1"] };
  });
  expect(reads).toBe(1);
  expect(result).toEqual({ state: "read", names: ["background task gatetask1"] });
});

test.each([
  { slice: "Claude, after a closed turn: task notification, then a tool call", reads: "open",
    engine: "claude", host: ledgerOf({ turnId: "T", closed: "completed" }, [["a1", "assistant", "T"]]),
    records: [claudeEnd("a1"), claudeUser("n1", NOTIFICATION), claudeTool("a2", "t2")] },
  { slice: "Claude, the same follow-up finished", reads: "closed",
    engine: "claude", host: ledgerOf({ turnId: "T", closed: "completed" }, [["a1", "assistant", "T"]]),
    records: [claudeEnd("a1"), claudeUser("n1", NOTIFICATION), claudeTool("a2", "t2"), claudeResult("u2", "t2"), claudeEnd("a3")] },
  { slice: "Claude, after a closed turn: a task notification alone", reads: "open",
    engine: "claude", host: ledgerOf({ turnId: "T", closed: "completed" }, [["a1", "assistant", "T"]]),
    records: [claudeEnd("a1"), claudeUser("n1", NOTIFICATION)] },
  { slice: "Claude, after a closed turn: nothing but an interrupt marker", reads: "empty",
    engine: "claude", host: ledgerOf({ turnId: "T", closed: "interrupted" }, [["a1", "assistant", "T"], ["m1", "user", "T"]]),
    records: [claudeTool("a1", "t1"), claudeUser("m1", "[Request interrupted by user]"), claudeUser("m2", "replayed", { isMeta: true })] },
  { slice: "Claude, an open turn's own records ending on an undated provider end", reads: "closed",
    engine: "claude", host: ledgerOf({ turnId: "T" }, [["a0", "assistant", "T0"]], [["a1", "assistant", "T"]]),
    records: [claudeEnd("a0"), claudeUser("u1", "go"), claudeTool("a1", "t1"), claudeResult("u2", "t1"), claudeEnd("a2", false)] },
  { slice: "Claude, an open turn's own records: tool call, then a shutdown interrupt marker", reads: "open",
    engine: "claude", host: ledgerOf({ turnId: "T" }, [["a0", "assistant", "T0"]]),
    records: [claudeEnd("a0"), claudeUser("u1", "go"), claudeTool("a1", "t1"), claudeUser("m1", "[Request interrupted by user for tool use]", { interruptedByShutdown: true })] },
  { slice: "Claude, an open turn whose prompt the transcript has not echoed", reads: "empty",
    engine: "claude", host: ledgerOf({ turnId: "T2" }, [["a1", "assistant", "T1"]]),
    records: [claudeUser("u1", "go"), claudeEnd("a1")] },
  { slice: "Codex, the turn's own records: start, tool call, turn_aborted naming it", reads: "open",
    engine: "codex", host: ledgerOf({ turnId: "T" }),
    records: [codex("task_started", { turn_id: "T" }), codex("function_call", { call_id: "c1" }), codex("turn_aborted", { turn_id: "T" })] },
  { slice: "Codex, the turn's own records: start, undated task_complete naming it", reads: "closed",
    engine: "codex", host: ledgerOf({ turnId: "T" }),
    records: [codex("task_started", { turn_id: "T" }), codex("task_complete", { turn_id: "T" }, false)] },
  { slice: "Codex, an earlier turn's completion and nothing of the open one", reads: "empty",
    engine: "codex", host: ledgerOf({ turnId: "T2" }),
    records: [codex("task_started", { turn_id: "T1" }), codex("task_complete", { turn_id: "T1" }, false)] },
  { slice: "Codex, a closed host turn", reads: "empty",
    engine: "codex", host: ledgerOf({ turnId: "T", closed: "completed" }),
    records: [codex("task_started", { turn_id: "T" }), codex("function_call", { call_id: "c1" })] },
  { slice: "Codex, a reasoning item alone, no host turn", reads: "unknown",
    engine: "codex", host: { state: "absent" }, records: [codex("reasoning")] },
  { slice: "Codex, no host turn: a tool call, then turn_aborted", reads: "open",
    engine: "codex", host: { state: "absent" },
    records: [codex("user_message"), codex("function_call", { call_id: "c1" }), codex("turn_aborted")] },
  { slice: "either engine, no record", reads: "empty", engine: "claude", host: { state: "absent" }, records: [] },
] as const)("the engine's record since the host's boundary: $slice reads $reads", ({ engine, host, records, reads }) => {
  expect(engineRecordSince(engine, host as HostTurnRecord, tailOf(records as unknown as Record<string, unknown>[]))).toBe(reads);
});

test("the slice is found by identity, or the row is left undelimited", () => {
  const own = [claudeUser("u1", "go"), claudeTool("a1", "t1")];
  /* The anchor lies above a tail that starts mid-file: all of it is after. */
  expect(engineRecordSince("claude", ledgerOf({ turnId: "T" }, [["a0", "assistant", "T0"]]), tailOf(own, true))).toBe("open");
  /* A whole transcript holding none of the assistant frames the host recorded. */
  expect(engineRecordSince("claude", ledgerOf({ turnId: "T" }, [["a0", "assistant", "T0"]]), tailOf(own))).toBe("undelimited");
  /* A ledger with no frame: the records dated after its last write. */
  expect(engineRecordSince("claude", ledgerOf({ turnId: "T" }, [], [], NOW - 60_000), tailOf(own))).toBe("open");
  expect(engineRecordSince("claude", ledgerOf({ turnId: "T" }, [], [], NOW + 60_000), tailOf(own))).toBe("empty");
  expect(engineRecordSince("claude", ledgerOf({ turnId: "T" }), tailOf([...own, claudeEnd("a2", false)]))).toBe("undelimited");
  /* A frame recorded under no turn after the close that never reached the transcript. */
  expect(engineRecordSince("claude",
    ledgerOf({ turnId: "T", closed: "completed" }, [["a1", "assistant", "T"]], [["a2", "assistant", null]]),
    tailOf([claudeEnd("a1")]))).toBe("open");
  /* Codex lifecycle records that name no turn, their start record above the tail. */
  expect(engineRecordSince("codex", ledgerOf({ turnId: "T" }), tailOf([codex("task_complete")], true))).toBe("undelimited");
  expect(engineRecordSince("codex", ledgerOf({ turnId: "T" }), tailOf([codex("function_call", { call_id: "c1", turn_id: "T" })], true))).toBe("open");
  expect(engineRecordSince("codex", ledgerOf({ turnId: "T" }), tailOf([codex("function_call", { call_id: "c1", turn_id: "T" })]))).toBe("undelimited");
  expect(engineRecordSince("claude", ledgerOf({ turnId: "T" }), { integrity: "uncertain", records: [] })).toBe("unreadable");
});

test.each([
  { after: "nothing", records: [] },
  { after: "a shutdown marker", records: [{ type: "user", timestamp: "2026-10-07T00:00:09.000Z", interruptedByShutdown: true, message: { role: "user", content: "[Request interrupted by user]" } }] },
  { after: "a meta prompt and a synthetic no-op", records: [
    { type: "user", timestamp: "2026-10-07T00:00:09.000Z", isMeta: true, message: { role: "user", content: "Continue." } },
    { type: "assistant", timestamp: "2026-10-07T00:00:10.000Z", message: { model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] } },
  ] },
])("a Claude turn the agent's own records ended stays ended after $after", ({ records }) => {
  const ended = [
    { type: "user", timestamp: "2026-10-07T00:00:00.000Z", message: { role: "user", content: "run the gate" } },
    { type: "assistant", timestamp: "2026-10-07T00:00:01.000Z", message: { model: "claude", stop_reason: "end_turn", content: [{ type: "text", text: "Waiting." }] } },
  ];
  expect(transcriptCutEvidenceFromRecords([...ended, ...records], "claude")).toEqual({
    verified: true, turn: "terminal", lastWork: { at: Date.parse("2026-10-07T00:00:01.000Z"), kind: expect.anything() },
  });
});
