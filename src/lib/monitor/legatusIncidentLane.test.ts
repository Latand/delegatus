import { expect, test, harness, loadPipelines, path } from "@/lib/pipelines/engine.fixture";
import { pipelineRoleLookup } from "@/lib/pipelines/roles";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { updateOperatorSettings } from "@/lib/operator/settings";
import { createIncidentLane } from "./legatusIncidentLane";
import { incidentLaneDue, nextIncidentLane, recordIncidentObservations } from "./legatusIncidents";

test("pipeline admission fences a disabled incident and replays its committed creation", async () => {
  const now = Date.UTC(2026, 0, 1);
  const at = new Date(now).toISOString();
  const project = ensureLegatusProject(), conversationId = "conversation_incident_lane";
  const designation = { project, conversationId, clientRequestId: "seat-for-incident", now: at };
  beginOrchestratorSeatIntent({ ...designation, mandate: "Investigate incidents", mode: "existing" });
  expect(completeOrchestratorSeatIntent({ ...designation, path: null }).kind).toBe("activated");
  const set = (enabled: boolean) => updateOperatorSettings({ legatus: { enabled, changedBy: { kind: "operator" } } }, at);
  const signal = { kind: "disk" as const, subject: "fixture", at: now, since: now - 300_000,
    text: "The state volume has 1 GiB free. Review disk usage." };
  const h = harness();
  h.ports.roleLookup = pipelineRoleLookup;
  const preflight = h.ports.preflightRepo;
  const repo = path.join(process.env.LLV_STATE_DIR!, "fixture-repo");
  await recordIncidentObservations([signal]);
  const row = nextIncidentLane(now)!;
  const create = () => createIncidentLane(row, () => { if (!incidentLaneDue(row)) throw new Error("incident closed"); }, h.ports, repo);
  try {
    set(true);
    h.ports.preflightRepo = async dir => { set(false); return preflight(dir); };
    await expect(create()).rejects.toThrow();
    expect(loadPipelines()).toHaveLength(0);
    h.ports.preflightRepo = preflight;
    set(true);
    const id = await create();
    expect(await create()).toBe(id);
    expect(loadPipelines()).toMatchObject([{ id, state: "provisioning", publication: "internal",
      srcConversationId: conversationId, stages: [{ id: "investigate", access: "read-only" }] }]);
    expect(h.spawnInputs).toHaveLength(0);
  } finally { set(false); }
});
