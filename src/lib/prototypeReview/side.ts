import { createHash } from "node:crypto";
import { retainedSource } from "@/lib/artifact/materialWitness";
import type { PrototypeMedia, PrototypeReviewRound } from "./types";

export type MediaSlot = "image" | "original" | "video";

export function publicationSide(round: PrototypeReviewRound, variant: number, position: number, slot: MediaSlot, digest: string) {
  return createHash("sha256").update(JSON.stringify([round.id, round.inputDigest, round.source.pipelineId,
    variant, position, slot, digest])).digest("hex");
}

/** Rebuild the coordinates from the containing round. Equal pixels can
 * share a file, while each occurrence has its own publication key. */
export function publicationSides(round: PrototypeReviewRound) {
  const sides = new Map<PrototypeMedia, { expectedKey?: string; captureId?: string; source?: PrototypeMedia["source"] }>();
  for (const variant of round.variants) {
    const visit = (item: PrototypeMedia, i: number, slot: MediaSlot) => {
      const side = publicationSide(round, variant.number, i, slot, item.id);
      const expectedKey = round.captureKeys?.[side];
      const source = retainedSource(item.source, item.id, item.witness, round.source.pipelineId, expectedKey);
      if (source?.kind !== "checkout") sides.set(item, { source });
      else sides.set(item, { source, expectedKey,
        captureId: createHash("sha256").update(JSON.stringify([side, expectedKey])).digest("hex") });
    };
    variant.frames.forEach(({ image, original }, i) => {
      visit(image, i, "image");
      if (original) visit(original, i, "original");
    });
    variant.videos.forEach(({ media }, i) => visit(media, i, "video"));
  }
  return sides;
}
