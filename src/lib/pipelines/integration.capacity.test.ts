import { resolverFixture } from "./integration.fixture";
import { test, expect, harness, loadPipelines, savePipelines, tickPipelines, entry, type PipelineStageStopResult } from "./engine.fixture";
import { pipelineRevision } from "./store";
import { startPipelineIntegration, patchPipeline } from "./engine";
import { integrationAttempt } from "./integration";
import { setMergeOnReview } from "@/lib/projects/settings";
import type { PipelineStageAttempt } from "./types";

test.each([
  { activePeer: true, batchRelation: "same" }, { activePeer: false, batchRelation: "same" },
  { activePeer: true, batchRelation: "different" }, { activePeer: false, batchRelation: "different" },
])("reviewer a resumed item keeps one resolver slot across same and different batches (%#)", async ({ activePeer, batchRelation }) => {
  savePipelines([]);
  const h = harness(), now = h.ports.now();
  const lookup = h.ports.roleLookup!;
  h.ports.roleLookup = id => lookup(id === "merger" ? "builder" : id);
  setMergeOnReview("viewer", true, "operator", now);
  const a=resolverFixture("item-a", now),b=resolverFixture("item-b", now);savePipelines([a,b]);
  expect((await startPipelineIntegration(a,h.ports)).error).toBeUndefined();
  let rows=loadPipelines();const parked=rows.find(p=>p.id===a.id)!;
  parked.state="needs_decision";parked.stateDetail="Choose contract";parked.cursor!.state="running";
  const stage=parked.stages.find(s=>s.id==="integration-resolve")!;
  parked.runs.find(r=>r.stageId===stage.id)!.attempts.push({n:1,state:"needs_decision",effectiveRole:stage.effectiveRole,launchId:null,conversationId:null,sessionId:null,agentPath:null,paneId:null,flowId:null,startedAt:now,completedAt:now,output:null,verdict:{status:"needs_decision"},error:null} as PipelineStageAttempt);
  integrationAttempt(parked);
  for (const row of rows) row.merge!.integration!.batch.cursor=1;
  savePipelines(rows);
  expect((await startPipelineIntegration(loadPipelines().find(p=>p.id===b.id)!,h.ports)).error).toBeUndefined();
  rows=loadPipelines();const peer=rows.find(p=>p.id===b.id)!;
  if (batchRelation === "different")
    peer.merge!.integration!.batch={owner:peer.id,items:[peer.id],cursor:0,deadline:peer.merge!.integration!.deadline};
  peer.state=activePeer?"running":"needs_decision";peer.cursor!.state="running";
  const peerStage=peer.stages.find(s=>s.id==="integration-resolve")!;
  peer.runs.find(r=>r.stageId===peerStage.id)!.attempts.push({n:1,state:activePeer?"running":"needs_decision",effectiveRole:peerStage.effectiveRole,launchId:"peer-launch",conversationId:"conversation_peer",sessionId:"session-peer",agentPath:"/codex/peer.jsonl",paneId:"%peer",flowId:null,startedAt:now,completedAt:null,output:null,verdict:null,error:null} as PipelineStageAttempt);
  integrationAttempt(peer);savePipelines(rows);
  h.setHostsResident(true);h.setConversationActive(true);
  const current=loadPipelines().find(p=>p.id===a.id)!;
  const resumed=await patchPipeline(a.id,{action:"resolve-decision",clientRequestId:"resume-capacity",answer:"Keep compatible contract",expectedStageId:"integration-resolve",expectedAttempt:1,expectedRevision:pipelineRevision(current)},h.ports);
  expect(resumed.error).toBeUndefined();
  await tickPipelines([entry("/codex/peer.jsonl")],h.ports);
  await tickPipelines([entry("/codex/peer.jsonl")],h.ports);
  if (activePeer) {
    expect(h.spawnInputs.filter(p=>p.membership.containerId===a.id)).toHaveLength(0);
    const latest = loadPipelines();
    const released = latest.find(p=>p.id===b.id)!;
    released.state="needs_decision";
    const heldAttempt=released.runs.find(r=>r.stageId==="integration-resolve")!.attempts.at(-1)!;
    heldAttempt.state="needs_decision";heldAttempt.completedAt=now;heldAttempt.verdict={status:"needs_decision"};
    integrationAttempt(released);savePipelines(latest);
    await tickPipelines([entry("/codex/peer.jsonl")],h.ports);
    await tickPipelines([entry("/codex/peer.jsonl")],h.ports);
  }
  console.info("reviewer capacity resume",JSON.stringify({spawned:h.spawnInputs.map(p=>({item:p.membership.containerId,slot:p.membership.slot})),rows:loadPipelines().map(p=>({id:p.id,state:p.state,cursor:p.cursor,attempt:p.runs.find(r=>r.stageId===p.cursor?.stageId)?.attempts.at(-1)?.state,detail:p.stateDetail}))}));
  expect(h.spawnInputs.filter(p=>p.membership.containerId===a.id)).toHaveLength(1);
});

const parallelFixes = "two pending integration fixes after restart take turns in one repository";
test(parallelFixes, async () => {
  const h = harness(), now = h.ports.now();
  const lookup = h.ports.roleLookup!;
  h.ports.roleLookup = id => lookup(id === "merger" ? "builder" : id);
  const resumed = process.env.FIX_CAPACITY_RESTART;
  if (!resumed) {
    setMergeOnReview("viewer", true, "operator", now);
    const lanes = ["item-a", "item-b"].map(id => resolverFixture(id, now));
    savePipelines(lanes);
    for (const lane of lanes) {
      expect((await startPipelineIntegration(lane, h.ports)).error).toBeUndefined();
      const rows = loadPipelines(), active = rows.find(row => row.id === lane.id)!;
      active.state = "running";
      active.cursor!.stageId = "integration-review";
      active.merge!.integration!.state = "reviewing";
      savePipelines(rows);
    }
    const rows = loadPipelines();
    for (const row of rows) {
      const review = row.stages.find(s => s.id === "integration-review")!;
      row.runs.find(r => r.stageId === review.id)!.attempts.push({
        n: 1, state: "failed", effectiveRole: review.effectiveRole, launchId: null, conversationId: null,
        sessionId: null, agentPath: null, paneId: null, flowId: null, startedAt: now, completedAt: now,
        output: null, verdict: { status: "fail" }, error: null,
      } as PipelineStageAttempt);
      row.cursor = { stageId: "integration-fix", state: "pending", input: null,
        activatedBy: { stageId: review.id, attempt: 1, edge: "fail" } };
    }
    savePipelines(rows);
    const child = Bun.spawn([process.execPath, "test", "--timeout=60000", import.meta.path, "-t", parallelFixes], {
      env: { ...process.env, FIX_CAPACITY_RESTART: process.env.LLV_STATE_DIR }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit, out + err).toBe(0);
    expect(loadPipelines().map(p => p.runs.find(r => r.stageId === "integration-fix")!.attempts.length)).toEqual([1, 1]);
    return;
  }
  const ownState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = resumed;
  try {
    h.setHostsResident(true);
    h.setConversationActive(true);
    for (let n = 0; n < 3; n++) await tickPipelines([], h.ports);
    expect(h.spawnInputs).toHaveLength(1);
    const rows = loadPipelines(), first = rows.find(p => p.id === h.spawnInputs[0]!.membership.containerId)!;
    const attempts = rows.flatMap(p => p.runs.find(r => r.stageId === "integration-fix")!.attempts);
    expect(attempts).toHaveLength(1);
    first.state = "needs_decision";
    Object.assign(attempts[0]!, { state: "needs_decision", completedAt: now, verdict: { status: "needs_decision" } });
    integrationAttempt(first);
    savePipelines(rows);
    for (let n = 0; n < 3; n++) await tickPipelines([], h.ports);
    expect(h.spawnInputs.map(input => input.membership.containerId).sort()).toEqual(["item-a", "item-b"]);
  } finally { process.env.LLV_STATE_DIR = ownState; }
}, 60_000);
