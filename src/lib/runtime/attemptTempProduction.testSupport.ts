import fs from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { pipelineIdentity, savePipelines } from "@/lib/pipelines/store";
import { ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS } from "./attemptScratchPolicy";
import { AttemptTempStore } from "./attemptTempRetention";
import { finishedLane } from "./attemptTempRetention.testSupport";

export const WORK_TICK = Date.parse("2026-11-24T17:53:00Z");
export const oldestWorkExpiry = WORK_TICK - 624_407_000;

export function seedWorkScratchFixture(root: string, total: number, overdue: number) {
  const store = new AttemptTempStore();
  const lane = finishedLane(root, new Date(WORK_TICK - 3 * 86400_000).toISOString());
  const closedLane = (id: string, at: number) => ({
    ...lane, ...pipelineIdentity(id, lane.task, lane.repoDir), id, closedAt: new Date(at).toISOString(),
  });
  const oldestLane = closedLane("oldest-lane", oldestWorkExpiry - ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS);
  const youngLane = closedLane("young-lane", WORK_TICK - 3_600_000);
  savePipelines([lane, oldestLane, youngLane]);
  const scratch = statePath("scratch");
  fs.mkdirSync(scratch);
  const directories = Array.from({ length: total }, (_, index) => {
    const directory = path.join(scratch, `llv-stage-${String(index).padStart(6, "0")}`);
    fs.mkdirSync(directory, { mode: 0o700 });
    fs.writeFileSync(path.join(directory, "payload"), "fixture");
    const owner = index === overdue - 1 ? oldestLane : index < overdue ? lane : youngLane;
    store.register({ directory, pipelineId: owner.id, launchId: `fixture-launch-${index}`,
      retainUntilClose: true, createdAt: WORK_TICK - 10 * 86400_000 });
    store.measure(directory, index === overdue - 1 ? 12_288 : 1_950_000, WORK_TICK);
    store.retainRoot(directory, Date.parse(owner.closedAt!) + ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS);
    return directory;
  });
  return { store, directories };
}
