import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import type { OrchestratorSeat } from "@/lib/orchestrator/seats";
import { CheckoutWorkObserver, deploymentHandoff } from "@/lib/selfUpdate/protectedWork";
import { checkoutWorkEvidence } from "@/lib/selfUpdate/protectedWorkEvidence";
import { PROTECTED_WORK_BUDGET_MS, inventoryName, prepareWorkInventory, readInventory } from "@/lib/selfUpdate/protectedWorkInventory";
import { compactFile, handoffDirectory, pendingFile, readCompact } from "@/lib/selfUpdate/protectedWorkStore";
import { runStructuredHostStartup } from "@/lib/viewerInstrumentation";
import { RuntimeJournal } from "@/runtime-host/journal";
import { interruptionObligationDirectory, interruptionObligationStore } from "./interruptionObligations";
import { adoptStructuredHostsAtStartup, structuredStartupDeferral, type StructuredStartupDependencies } from "./startup";
import { addStructuredRestartConversation, runtimeJournalClient } from "./startupRecipient.fixture";
import { markStructuredHostStartupReady } from "./startupStatus";
import { bindStructuredDeliveryQueue } from "./structuredDeliveryController";

setDefaultTimeout(60_000);

const id = "checkout-seal";
const cutAt = Date.parse("2026-12-01T10:00:00Z");
const deadline = cutAt + PROTECTED_WORK_BUDGET_MS;
const cleanups: Array<() => void | Promise<void>> = [];

beforeEach(() => {
  setSystemTime(cutAt + 30_000);
  // This file stands for the first startup of a successor process each time.
  for (const key of Object.keys(process)) {
    if (/^__llv(?:StructuredHostStartup|RestartCut)/.test(key)) delete (process as unknown as Record<string, unknown>)[key];
  }
});
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  setSystemTime();
});

const sessionId = (n: number) => ["f8000000", "0000", "4000", "8000", String(n).padStart(12, "0")].join("-");
const line = (record: Record<string, unknown>) => JSON.stringify(record) + "\n";
const toolCall = (at: number) => ({ type: "assistant", timestamp: new Date(at).toISOString(),
  message: { role: "assistant", content: [{ type: "tool_use", id: `tool-${at}`, name: "Bash" }] } });
function transcript(end: "tool-call" | "end-turn") {
  return [
    { type: "user", timestamp: new Date(cutAt - 60_000).toISOString(), message: { role: "user", content: "run the suite" } },
    end === "tool-call" ? toolCall(cutAt - 59_000)
      : { type: "assistant", timestamp: new Date(cutAt - 59_000).toISOString(),
        message: { role: "assistant", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" } },
  ];
}

/** A deployment cut these conversations; this process is the successor. */
function deployed(rows: Record<string, "idle" | "cut" | "undecided">, setup?: (registry: AgentRegistry, ids: Record<string, `conversation_${string}`>) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-seal-"));
  const dir = path.join(root, "self-update");
  const registry = new AgentRegistry(path.join(root, "agent-registry.json"));
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  setAgentRegistryForTests(registry);
  const ids: Record<string, `conversation_${string}`> = {}, files: Record<string, string> = {}, hosts: Record<string, string> = {};
  Object.entries(rows).forEach(([name, kind], index) => {
    const { artifactPath, conversation } = addStructuredRestartConversation(registry, root, {
      engine: "claude", sessionId: sessionId(index + 1), status: kind === "idle" ? "idle" : "live",
      turn: kind === "idle" ? "terminal" : "busy", activeTurnRef: kind === "idle" ? null : `turn-${name}`,
      transcriptRecords: transcript(kind === "idle" ? "end-turn" : "tool-call"),
      ...(kind === "undecided" ? { transcriptSuffix: "\n{\"type\":\"assist" } : {}),
    });
    fs.utimesSync(artifactPath, new Date(cutAt), new Date(cutAt));
    ids[name] = conversation.id as `conversation_${string}`;
    files[name] = artifactPath;
    hosts[name] = `claude:${sessionId(index + 1)}`;
  });
  setup?.(registry, ids);
  const evidence = checkoutWorkEvidence();
  fs.mkdirSync(path.dirname(pendingFile(dir, id)), { recursive: true });
  fs.mkdirSync(path.dirname(compactFile(dir, id)), { recursive: true });
  const verdict = prepareWorkInventory(path.join(dir, inventoryName(id)), id, "predecessor", cutAt, evidence.capture());
  fs.writeFileSync(compactFile(dir, id), JSON.stringify(verdict));
  fs.writeFileSync(pendingFile(dir, id), JSON.stringify({ generation: "predecessor", verdict }));
  fs.writeFileSync(path.join(dir, "apply.json"), JSON.stringify({ deploymentId: id, state: "switching" }));
  const observer = new CheckoutWorkObserver(dir, evidence, () => Date.now());
  observer.start();
  const scheduled: Array<() => void | Promise<void>> = [];
  const dependencies: StructuredStartupDependencies = {
    registry, client, orchestratorSeats: () => [],
    refreshTranscriptState: async () => new Set<string>(),
    pipelineEvidence: () => ({ settled: new Set(), deferred: new Set() }),
    adopt: async () => [], adoptClaude: async () => [],
    schedule: callback => { scheduled.push(callback); return { unref() {} }; },
  };
  cleanups.push(async () => {
    observer.stop();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    setAgentRegistryForTests(null);
    journal.close();
    registry.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const sealFile = path.join(handoffDirectory(dir, id), "closed.json");
  return { registry, ids, hosts, files, scheduled, dir,
    boot: (extra: Partial<StructuredStartupDependencies> = {}) =>
      adoptStructuredHostsAtStartup({ ...dependencies, ...extra,
        deploymentHandoff: extra.deploymentHandoff ?? deploymentHandoff(dir, "successor") }),
    sealed: () => fs.existsSync(sealFile) && JSON.parse(fs.readFileSync(sealFile, "utf8")).complete === true,
    sample: () => observer.sample(),
    verdict: () => readCompact(dir, id)!,
    row: (name: string) => readInventory(dir, id).rows.find(row => row.conversationId === ids[name])!,
    /** The receipt phase outlasts what is left of the five minutes. */
    slowReceipts() {
      const candidates = registry.terminalDeliveryCandidates.bind(registry);
      const reached: boolean[] = [];
      registry.terminalDeliveryCandidates = () => {
        reached.push(this.sealed());
        setSystemTime(deadline + 21_000);
        return candidates();
      };
      return reached;
    },
  };
}

test("a receipt phase that outlasts the deadline finds the handoff sealed, the idle conversation settled and the cut turn named", async () => {
  const f = deployed({ idle: "idle", cut: "cut" });
  const reached = f.slowReceipts();
  let beforeReceipts: string[] = [];
  await f.boot({ adoptClaude: async () => {
    await f.sample();
    beforeReceipts = [f.row("idle").state, f.row("cut").state];
    return [];
  } });
  expect(reached).toEqual([true]);
  expect(beforeReceipts).toEqual(["not_interrupted", "owed"]);
  await f.sample();
  expect(f.verdict()).toMatchObject({ state: "needs_decision", owed: 1, recovered: 0, givenUp: 0,
    items: [{ conversationId: f.ids.cut, reason: "Continuation still owed" }] });
  expect(f.verdict().inventoryError).toBeUndefined();
});

test("conversations deferred by an unavailable pipeline registry carry no cut and hold no seal", async () => {
  const f = deployed({ idle: "idle", member: "idle" });
  await f.boot({ pipelineEvidence: () => ({ settled: new Set(), deferred: new Set([f.ids.member!]) }) });
  expect(structuredStartupDeferral()?.hostKeys).toEqual([f.hosts.member!]);
  expect(f.sealed()).toBe(true);
  await f.sample();
  // Rows settle at once; the verdict waits for startup's last look at them.
  expect(readInventory(f.dir, id).rows.map(row => row.state)).toEqual(["not_interrupted", "not_interrupted"]);
  expect(f.verdict().state).toBe("observing");
  markStructuredHostStartupReady();
  await f.sample();
  expect(f.verdict()).toMatchObject({ state: "recovered", owed: 0, items: [] });
  expect(Date.parse(f.verdict().settledAt!)).toBeLessThan(deadline);
});

test.each(["before", "after"] as const)("a first startup pass that fails %s cut recognition leaves the seal to the first pass that completes it", async when => {
  const f = deployed({ idle: "idle", cut: "cut" });
  const retries: Array<() => void> = [];
  let failures = 1;
  const fail = () => { if (failures-- > 0) throw Object.assign(new Error("interruption obligation import is busy"), { name: "FileTransactionBusyError" }); };
  const handoff = deploymentHandoff(f.dir, "successor");
  const logs: string[] = [];
  const startup = runStructuredHostStartup(() => f.boot({ deploymentHandoff: handoff,
    orchestratorSeats: (): OrchestratorSeat[] => { if (when === "before") fail(); return []; },
    refreshTranscriptState: async () => { if (when === "after") fail(); return new Set<string>(); },
    // The observer samples every ten seconds while startup adopts.
    adoptClaude: async () => { await f.sample(); return []; },
  }), message => logs.push(String(message)), { waitUntilReady: true, schedule: callback => { retries.push(callback); return { unref() {} }; } });
  for (let turn = 0; turn < 2_000 && !retries.length; turn++) await Bun.sleep(5);
  expect(logs).toEqual(["[structured hosts] startup adoption failed; retry scheduled"]);
  expect(f.sealed()).toBe(when === "after");
  const reached = f.slowReceipts();
  retries.shift()!();
  await startup;
  expect(reached).toEqual([true]);
  await f.sample();
  expect(f.verdict()).toMatchObject({ owed: 1, items: [{ conversationId: f.ids.cut }] });
  expect(f.verdict().inventoryError).toBeUndefined();
});

test("a continuation an earlier deployment still owes does not leave this one unconfirmed", async () => {
  const f = deployed({ idle: "idle", earlier: "idle" }, (registry, ids) => {
    interruptionObligationStore(interruptionObligationDirectory(registry.filename)).record({
      engine: "claude", conversationId: ids.earlier!, path: "/transcripts/earlier.jsonl", hostKey: `claude:${sessionId(2)}`,
      claimEpoch: 2, turnRef: "earlier-turn", owner: null, seat: null, checkpoint: { lastEventAt: null, lastEventKind: null },
      boundary: "viewer-restart:turn", reason: "viewer-restart", recordedAt: new Date(cutAt - 3_600_000).toISOString(),
    });
    registry.holdDelivery(ids.earlier!, "a newer message that has not arrived", "newer-message", "text");
  });
  await f.boot();
  expect(structuredStartupDeferral()).toMatchObject({ hostKeys: [f.hosts.earlier!],
    message: "waiting for 1 host attachment(s) or interrupted delivery outcome(s)" });
  expect(f.sealed()).toBe(true);
  markStructuredHostStartupReady();
  await f.sample();
  expect(f.verdict()).toMatchObject({ state: "recovered", owed: 0 });
  expect(f.verdict().inventoryError).toBeUndefined();
});

test("a row startup cannot decide is named alone, and its cut still reaches it after the seal", async () => {
  const f = deployed({ idle: "idle", unsure: "undecided" });
  await f.boot();
  markStructuredHostStartupReady();
  expect(f.sealed()).toBe(true);
  await f.sample();
  expect(f.row("idle").state).toBe("not_interrupted");
  expect(f.row("unsure")).toMatchObject({ state: "owed", obligationId: null, undecidedAtHandoff: true });
  expect(f.verdict()).toMatchObject({ state: "observing", owed: 1 });

  fs.writeFileSync(f.files.unsure!, transcript("tool-call").map(line).join(""));
  await f.scheduled.shift()!();
  await f.sample();
  const [cut] = interruptionObligationStore(interruptionObligationDirectory(f.registry.filename)).list();
  expect(cut).toMatchObject({ conversationId: f.ids.unsure, state: "owed" });
  expect(f.row("unsure")).toMatchObject({ state: "owed", obligationId: cut!.id, reason: "Continuation still owed" });
  setSystemTime(deadline);
  await f.sample();
  expect(f.verdict()).toMatchObject({ state: "needs_decision", owed: 1, items: [{ conversationId: f.ids.unsure }] });
  expect(f.verdict().inventoryError).toBeUndefined();
});

test("a conversation launched after the census and still undecided joins the inventory by name", async () => {
  const f = deployed({ idle: "idle" });
  const late = addStructuredRestartConversation(f.registry, path.dirname(f.dir), { engine: "claude", sessionId: sessionId(9),
    status: "live", turn: "busy", activeTurnRef: "late-turn", transcriptRecords: transcript("tool-call"), transcriptSuffix: "\n{\"type\":\"assist" });
  fs.utimesSync(late.artifactPath, new Date(cutAt), new Date(cutAt));
  await f.boot();
  await f.sample();
  expect(readInventory(f.dir, id).rows).toMatchObject([{ state: "not_interrupted" },
    { conversationId: late.conversation.id, hostKey: `claude:${sessionId(9)}`, turnRef: "late-turn", state: "owed", watching: false }]);
});

test("a settled idle row reopens when its evidence moves after the seal", async () => {
  const f = deployed({ idle: "idle", other: "idle" });
  let settled: string[] = [];
  await f.boot({ refreshTranscriptState: async () => {
    await f.sample();
    settled = [f.row("idle").state, f.row("other").state, f.verdict().state];
    fs.appendFileSync(f.files.idle!, line(toolCall(cutAt - 1_000)));
    return new Set<string>();
  } });
  expect(settled).toEqual(["not_interrupted", "not_interrupted", "observing"]);
  markStructuredHostStartupReady();
  await f.sample();
  expect(f.row("idle")).toMatchObject({ state: "owed", reason: "Awaiting restart cut recognition" });
  expect(f.row("other").state).toBe("not_interrupted");
  expect(f.verdict()).toMatchObject({ state: "observing", owed: 1, items: [{ conversationId: f.ids.idle }] });
});

test("a missed deadline names the startup phase that held it, at the deadline and again when the seal arrives late", async () => {
  const f = deployed({ idle: "idle" });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const missed = () => errors.mock.calls.filter(([message]) => message === "[protected work] handoff seal missed its deadline").map(([, detail]) => detail);
    setSystemTime(deadline - 5);
    const handoff = deploymentHandoff(f.dir, "successor");
    // A startup that is still waiting to begin when the budget runs out.
    for (let turn = 0; turn < 400 && !missed().length; turn++) await Bun.sleep(5);
    expect(missed()).toMatchObject([{ deploymentId: id, side: "successor", phase: "waiting for structured startup" }]);
    setSystemTime(deadline + 21_000);
    await f.boot({ deploymentHandoff: handoff });
    expect(missed()).toHaveLength(2);
    expect(missed()[1]).toMatchObject({ phase: "waiting for structured startup", lateMs: 21_000 });
    expect(f.sealed()).toBe(false);
  } finally { errors.mockRestore(); }
  await f.sample();
  expect(f.verdict()).toMatchObject({ state: "needs_decision", inventoryError: "The release handoff was not confirmed before the deadline" });
});
