import { randomBytes } from "node:crypto";
import { agentRegistry } from "@/lib/agent/registry";
import { findPipelineRecord } from "@/lib/pipelines/store";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { resolveLocal } from "@/lib/artifact/localFile";
import { pictureOutcome, unavailablePicture } from "./mention";
import { recordTexts, writtenPicturePaths } from "./paths";
import { keepWrittenPictures } from "./store";
import { pinPictures, type PictureSnapshot } from "./intake";

/** The caller publishes this opaque selector with the durable event. An
 * abandoned preparation cannot occupy a future sequence number. */
export async function preparePictureEvent(record: unknown, receivedAt: number,
  owner: { lane: string } | { project: string | null; conversation: string | null },
  atAdmission?: PictureSnapshot) {
  const paths = writtenPicturePaths(recordTexts(record));
  if (!paths.length) return;
  if (receivedAt <= 0) return "unavailable-unbound";
  const snapshot = atAdmission ?? await pinPictures(paths, receivedAt);
  const { signal, failures } = snapshot;
  const mention = randomBytes(32).toString("hex");
  return withViewerOperation("media.chat", async () => {
    const select = () => {
      if ("lane" in owner) return { lane: owner.lane };
      const { project, conversation } = owner;
      if (!project || !conversation?.startsWith("conversation_")) return;
      const rows = agentRegistry().conversationMemberships(conversation as `conversation_${string}`)
        .filter(row => row.kind === "pipeline" && row.conversationId === conversation);
      const row = rows[0];
      if (!row || rows.length !== 1) return;
      const lane = findPipelineRecord(row.containerId);
      const attempt = lane?.runs.find(run => run.stageId === row.stageId)?.attempts.find(a => a.n === row.round);
      if (!lane || lane.closedAt || lane.state !== "running" || lane.project !== project || attempt?.conversationId !== conversation
        || !attempt.launchId || attempt.completedAt || attempt.historical || attempt.suspension || attempt.state !== "running") return;
      return { lane: lane.id, launch: attempt.launchId, createdAt: lane.createdAt, epoch: lane.delivery?.epoch };
    };
    const initial = select();
    const saved = await keepWrittenPictures(paths, { mention, ...snapshot, lane: initial?.lane, journalProject: "project" in owner ? owner.project : null,
      stillOwned: () => JSON.stringify(select()) === JSON.stringify(initial) });
    return pictureOutcome(mention, paths.map(resolveLocal), saved, failures);
  }).catch(error => {
    const outcome = unavailablePicture(signal.aborted ? signal.reason : error);
    console.warn("[report-media] event", outcome);
    return pictureOutcome(mention, paths.map(resolveLocal), [], failures, outcome);
  });
}
