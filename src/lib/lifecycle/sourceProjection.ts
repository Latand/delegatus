import { progress, laneTransition, advance } from "./projectionProgress";
import { agentRegistry } from "@/lib/agent/registry";
import { visitLifecyclePipelines } from "@/lib/pipelines/store";
import type { ViewerDeploymentStatus } from "@/lib/runtime/contracts";
import type { JournalRow } from "@/lib/state/journalCollection";
import { journaledDeliveries, projectJournal, type LifecycleEventInput } from "./journal";
import { projectDeliveryEvents, projectDeploymentEvents, projectPipelineEvents } from "./projector";

/** Source clocks select rows. A row can change without a transition (for
 * example an archive move), or acquire a new fact on an old attempt. Keep
 * finite progress per current source, independent of event time and journal
 * retention. Sharding lets one change read and replace only its own bucket. */
type Cursor = { identity: string; seq: number };

function cursor(value: unknown): Cursor | undefined {
  if (value === undefined) return;
  const cut = value as Cursor;
  if (!cut || typeof cut.identity !== "string" || !Number.isSafeInteger(cut.seq) || cut.seq < 0) {
    throw new Error("invalid lifecycle source cursor");
  }
  return cut;
}

/** A losing concurrent projection re-reads both cuts. A write after a cut
 * remains strictly above that cut even when its timestamp is older. */
export function refreshLifecycleSources(deployments: ViewerDeploymentStatus[]): number {
  return projectJournal((get, file) => {
    const checkpoints: JournalRow[] = [];
    const inputs: LifecycleEventInput[] = [];
    const previousLanes = cursor(get("lanes"));
    const previousDeliveries = cursor(get("deliveries"));
    const journaled = journaledDeliveries(file);
    const open = new Set(journaled.open.map(row => row.id));
    // A pre-upgrade journal with missing history has already forgotten ids.
    // Establish its baseline once. Keep the sequence and all subscriber rows.
    const legacy = !previousLanes && file.lastSeq > file.events.length + file.retired.length;
    const through = legacy
      ? file.events.reduce((latest, event) => Math.max(latest, Date.parse(event.at) || 0), 0) || Infinity
      : 0;
    const accept = (event: LifecycleEventInput, outcome = false) => {
      if (!legacy || outcome || Date.parse(event.at) > through) inputs.push(event);
    };
    const lanes = progress(get, "lane", checkpoints);
    const laneCut = visitLifecyclePipelines(previousLanes, (id, lane) => {
      lanes.visit(id, lane && (state => {
        for (const event of projectPipelineEvents([lane])) if (laneTransition(state, event)) accept(event);
      }));
    });
    lanes.finish(laneCut.full);
    if (laneCut.full || previousLanes?.seq !== laneCut.cursor.seq) checkpoints.push({ key: "lanes", value: laneCut.cursor });

    const registry = agentRegistry();
    // Only the deprecated JSON backend lacks the transactional delivery
    // clock. Reconcile its current records as for a replacement database.
    const fallback = progress(get, "delivery", checkpoints);
    const deliveryCut = registry.lifecycleDeliveryChanges(previousDeliveries, journaled, (delivery, indexed) => {
      const offer = () => {
        for (const event of projectDeliveryEvents([delivery])) accept(event, open.has(delivery.id));
      };
      if (indexed) offer();
      else fallback.visit(delivery.id, state => {
        const bit = delivery.state === "held" ? 1 : delivery.state === "failed" ? 2 : delivery.state === "delivered" ? 4 : 0;
        if (bit && !(bit === 1 && state.states) && advance(state, "states", bit)) offer();
      });
    });
    if (!deliveryCut) fallback.finish(true);
    else if (previousDeliveries?.seq !== deliveryCut.seq || previousDeliveries.identity !== deliveryCut.identity) {
      checkpoints.push({ key: "deliveries", value: deliveryCut });
    }

    // The deployment route returns the latest 100, the tick at most 40.
    // Keep the union of their most recent complete windows, including when
    // one of the two consumers is idle or its ledger cannot be read.
    if (deployments.length) {
      const saved = get("deployments");
      const phases = new Map<string, number>();
      if (saved !== undefined) {
        if (!Array.isArray(saved)) throw new Error("invalid deployment progress");
        for (const entry of saved) {
          if (!Array.isArray(entry) || typeof entry[0] !== "string" || !Number.isSafeInteger(entry[1])) throw new Error("invalid deployment phase");
          phases.set(entry[0], entry[1]);
        }
      }
      for (const deployment of deployments) {
        const { deploymentId, phase } = deployment;
        const bit = phase === "admitted" ? 1 : phase === "succeeded" ? 2 : phase === "failed" ? 4 : phase === "rolled-back" ? 8 : 0;
        const before = phases.get(deploymentId) ?? 0;
        if (bit && !(before & bit)) for (const event of projectDeploymentEvents([deployment])) accept(event);
        phases.delete(deploymentId);
        phases.set(deploymentId, before | bit);
      }
      const value = [...phases].slice(-140);
      if (JSON.stringify(value) !== JSON.stringify(saved)) checkpoints.push({ key: "deployments", value });
    }
    return { inputs: inputs.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)), checkpoints };
  });
}
