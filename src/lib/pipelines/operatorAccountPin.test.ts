import { expect, test } from "bun:test";

import { stageAccountPinnedByOperator } from "./operatorAccountPin";
import type { Pipeline, PipelineGraphEdit, PipelineRuntimeSwitch } from "./types";

type Lane = Parameters<typeof stageAccountPinnedByOperator>[0];

const OPERATOR = { kind: "operator" } as const;
const AGENT = { kind: "agent", role: null, conversationId: "conversation_seat" } as const;
const PIN = "acct-reserved";

function lane(overrides: Partial<Lane> = {}): Lane {
  return { srcConversationId: null, srcPath: null, graphEdits: [], runs: [{ stageId: "build", attempts: [] }], ...overrides } as Lane;
}

function edit(at: string, actor: PipelineGraphEdit["actor"], fields: Partial<PipelineGraphEdit>): PipelineGraphEdit {
  return { seq: 1, at, actor, action: "override-stage", stageId: "build", pipelineState: "running", effect: "applied",
    appliesFromAttempt: 1, summary: "edit", ...fields };
}

function switched(at: string, actor: PipelineRuntimeSwitch["actor"], accountId: string, phase: PipelineRuntimeSwitch["phase"] = "committed"): PipelineRuntimeSwitch {
  const seat = { engine: "codex" as const, model: "gpt", effort: "high", serviceTier: null };
  return { id: `switch-${at}`, seq: 1, requestedAt: at, actor, mode: "handoff",
    from: { ...seat, accountId: "acct-spare", conversationId: "conversation_stage", launchId: null, sessionId: null, agentPath: null },
    to: { ...seat, accountId, accountPinned: true }, phase };
}

const withSwitch = (item: PipelineRuntimeSwitch) => [{ stageId: "build", attempts: [{ runtimeSwitches: [item] }] }] as unknown as Pipeline["runs"];

test("a pin that came with a lane the operator created without a creator conversation is the operator's", () => {
  expect(stageAccountPinnedByOperator(lane(), { id: "build" }, PIN)).toBe(true);
  // An agent created the lane: its pins are the agent's.
  expect(stageAccountPinnedByOperator(lane({ srcConversationId: "conversation_seat", srcPath: "/transcripts/seat.jsonl" }), { id: "build" }, PIN)).toBe(false);
  // A member's lane is never the operator's.
  expect(stageAccountPinnedByOperator(lane({ workspace: { memberId: "m_member", workspaceId: null } }), { id: "build" }, PIN)).toBe(false);
  // No pin, nothing to exempt.
  expect(stageAccountPinnedByOperator(lane(), { id: "build" }, null)).toBe(false);
});

test("the newest override of the stage's account decides by its actor", () => {
  const agentLane = lane({ srcConversationId: "conversation_seat", srcPath: "/transcripts/seat.jsonl" });
  expect(stageAccountPinnedByOperator({ ...agentLane, graphEdits: [edit("2026-12-17T01:00:00Z", OPERATOR, { accountOverride: PIN })] }, { id: "build" }, PIN)).toBe(true);
  // An agent re-pins the operator's lane afterwards.
  expect(stageAccountPinnedByOperator(lane({ graphEdits: [
    edit("2026-12-17T01:00:00Z", OPERATOR, { accountOverride: PIN }),
    edit("2026-12-17T02:00:00Z", AGENT, { accountOverride: PIN }),
  ] }), { id: "build" }, PIN)).toBe(false);
  // An edit of another stage, or one that names no account, is not about this pin.
  expect(stageAccountPinnedByOperator({ ...agentLane, graphEdits: [
    edit("2026-12-17T01:00:00Z", OPERATOR, { accountOverride: PIN }),
    edit("2026-12-17T02:00:00Z", AGENT, { stageId: "review", accountOverride: PIN }),
    edit("2026-12-17T03:00:00Z", AGENT, { summary: "model only" }),
  ] }, { id: "build" }, PIN)).toBe(true);
  // A record that disagrees with the pin proves nothing.
  expect(stageAccountPinnedByOperator(lane({ graphEdits: [edit("2026-12-17T01:00:00Z", OPERATOR, { accountOverride: "acct-other" })] }), { id: "build" }, PIN)).toBe(false);
  // A stage an agent added to the operator's lane carries the agent's pin.
  expect(stageAccountPinnedByOperator(lane({ graphEdits: [edit("2026-12-17T01:00:00Z", AGENT, { action: "add-stage", appliesFromAttempt: null })] }), { id: "build" }, PIN)).toBe(false);
});

test("a committed runtime switch onto a named account is the actor's pin; an uncommitted one is not", () => {
  const agentLane = lane({ srcConversationId: "conversation_seat", srcPath: "/transcripts/seat.jsonl" });
  expect(stageAccountPinnedByOperator({ ...agentLane, runs: withSwitch(switched("2026-12-17T01:00:00Z", OPERATOR, PIN)) }, { id: "build" }, PIN)).toBe(true);
  expect(stageAccountPinnedByOperator({ ...lane(), runs: withSwitch(switched("2026-12-17T01:00:00Z", AGENT, PIN)) }, { id: "build" }, PIN)).toBe(false);
  expect(stageAccountPinnedByOperator({ ...agentLane, runs: withSwitch(switched("2026-12-17T01:00:00Z", OPERATOR, PIN, "rolled-back")) }, { id: "build" }, PIN)).toBe(false);
  // The operator's switch after an agent's override wins, and the other way round.
  expect(stageAccountPinnedByOperator({ ...agentLane, graphEdits: [edit("2026-12-17T01:00:00Z", AGENT, { accountOverride: PIN })],
    runs: withSwitch(switched("2026-12-17T02:00:00Z", OPERATOR, PIN)) }, { id: "build" }, PIN)).toBe(true);
  expect(stageAccountPinnedByOperator({ ...agentLane, graphEdits: [edit("2026-12-17T03:00:00Z", AGENT, { accountOverride: PIN })],
    runs: withSwitch(switched("2026-12-17T02:00:00Z", OPERATOR, PIN)) }, { id: "build" }, PIN)).toBe(false);
});
