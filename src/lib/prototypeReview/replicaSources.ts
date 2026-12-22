import { isMaterialSource } from "@/lib/artifact/materialSource";
import type { PrototypeReviewReplica } from "./types";

/** Early v8 carried a checkout description without a byte binding. Drop
 * just that field on a copy. Never synthesize a digest on stored data. */
export function normalizeReplicaSources(input: PrototypeReviewReplica): PrototypeReviewReplica {
  const replica = structuredClone(input);
  for (const round of replica.rounds) for (const variant of round.variants) {
    for (const item of [...variant.frames.flatMap(frame => [frame.image, frame.original]), ...variant.videos.map(video => video.media)]) {
      const source = item?.source;
      if (item && source?.kind === "checkout" && source.lane === round.source.pipelineId
        && !Object.hasOwn(source, "digest") && isMaterialSource({ ...source, digest: item.id })) delete item.source;
    }
  }
  return replica;
}
