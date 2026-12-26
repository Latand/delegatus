import { getPipeline } from "@/lib/pipelines/engine";
import { realExec } from "@/lib/workflows/provision";
import type { LaneReviewDependencies } from "./http";

/** The production ports of the lane review route. */
export const laneReviewDependencies: LaneReviewDependencies = { pipeline: getPipeline, exec: realExec };
