import { expect, test } from "bun:test";
import { AGENT_STATE_POLICY, centralIdleEligible, evaluateAgentState, fact, unknown, validAgentFacts, type AgentFacts } from "./model";

const now = 1_000_000;
function facts(): AgentFacts {
  const evidence = { source: "proc" as const, observedAt: now, subjectRevision: "one", ref: "fixture" };
  return { subject: "fixture", engine: "codex", revision: "one", process: fact({ status: "alive", identity: { pid: 100, startIdentity: "start", bootEpoch: "boot" } }, evidence),
    owner: fact("held", evidence), turn: fact({ state: "closed", nativeId: "turn", localRef: null, opening: "task_started", closing: "task_complete", at: now, tools: 0 }, evidence),
    attention: fact([], evidence), obligations: fact([], evidence), activity: fact({ tools: 0, flags: [], providerRetry: false }, evidence), transcript: fact({ artifact: "opaque", signature: "one", size: 100, mtimeMs: now, coveredFrom: 0, bytesRead: 100 }, evidence) };
}
test("six states share one precedence and preserve silent open-turn facts for unowned and dead processes", () => {
  const f = facts();
  expect(evaluateAgentState(f, now).state).toBe("idle");
  f.turn = { ...f.turn, value: { ...(f.turn.determined ? f.turn.value : {} as never), state: "open" }, determined: true };
  expect(evaluateAgentState(f, now).state).toBe("working");
  expect(evaluateAgentState(f, now + AGENT_STATE_POLICY.stuckMs).state).toBe("stuck");
  f.attention = fact(["permission"], f.attention.evidence);
  expect(evaluateAgentState(f, now).state).toBe("waiting-operator");
  f.owner = fact("absent", f.owner.evidence);
  expect(evaluateAgentState(f, now + AGENT_STATE_POLICY.stuckMs)).toMatchObject({ state: "unowned", stuck: true });
  f.process = fact({ status: "dead", identity: { pid: 100, startIdentity: "start", bootEpoch: "boot" } }, f.process.evidence);
  expect(evaluateAgentState(f, now).state).toBe("dead");
  expect(f.turn.determined && f.turn.value.state).toBe("open");
});
test("missing, expired or independently held evidence cannot authorize idle retirement", () => {
  const f = facts();
  expect(AGENT_STATE_POLICY.idleMs).toBe(3_600_000);
  expect(centralIdleEligible(f, now + AGENT_STATE_POLICY.idleMs)).toBe(true);
  for (const key of ["process", "owner", "turn", "attention", "transcript", "obligations", "activity"] as const) {
    const bad = { ...f, [key]: unknown("unreadable", f[key].evidence) };
    expect(centralIdleEligible(bad, now + AGENT_STATE_POLICY.idleMs)).toBe(false);
    expect(evaluateAgentState(bad, now).missing).toContain(key);
  }
  f.obligations = fact(["accepted-delivery"], f.obligations.evidence);
  expect(evaluateAgentState(f, now).state).toBe("idle");
  expect(centralIdleEligible(f, now + AGENT_STATE_POLICY.idleMs)).toBe(false);
  f.obligations = fact([], f.obligations.evidence);
  expect(centralIdleEligible(f, now + AGENT_STATE_POLICY.idleMs)).toBe(true);
  f.obligations = fact([], { ...f.obligations.evidence, validUntil: now - 1 });
  expect(centralIdleEligible(f, now + AGENT_STATE_POLICY.idleMs)).toBe(false);
});

test("persisted transcript facts accept legacy and versioned summaries while refusing malformed versions", () => {
  const f = facts();
  f.subject = "a".repeat(48);
  if (!f.transcript.determined) throw new Error("fixture transcript missing");
  f.transcript.value.artifact = "b".repeat(24);
  expect(validAgentFacts(JSON.parse(JSON.stringify(f)))).toBe(true);
  for (const boundaryVersion of [1, 2, 0, -1, 1.5, "1", null]) {
    const row = JSON.parse(JSON.stringify(f));
    row.transcript.value.boundaryVersion = boundaryVersion;
    expect(validAgentFacts(row)).toBe(boundaryVersion === 1 || boundaryVersion === 2);
  }
});

test("a persistent turn stays working through hours of silence, and its dead process is still found", () => {
  const f = facts();
  if (f.turn.determined) f.turn = { ...f.turn, value: { ...f.turn.value, state: "open" } };
  const later = now + 20 * 3_600_000;
  expect(evaluateAgentState(f, later)).toMatchObject({ state: "stuck", stuck: true });
  if (f.activity.determined) f.activity = { ...f.activity, value: { ...f.activity.value, flags: ["persistent"] } };
  expect(evaluateAgentState(f, later)).toMatchObject({ state: "working", stuck: false });
  expect(centralIdleEligible(f, later)).toBeFalse();
  if (f.process.determined) f.process = { ...f.process, value: { ...f.process.value, status: "dead" } };
  expect(evaluateAgentState(f, later).state).toBe("dead");
});
