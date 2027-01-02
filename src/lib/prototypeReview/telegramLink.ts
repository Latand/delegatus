import { publicEntry } from "@/lib/links/publicEntry";
import { backgroundPublicOrigin } from "@/lib/links/self";
import type { PrototypeReviewRound } from "./types";

/** Telegram opens these on the owner's phone: the public origin when one is
 * configured or saved; a local install keeps its own entry. */
function viewerPage(): URL {
  return new URL(backgroundPublicOrigin() ?? `http://localhost:${publicEntry().port}`);
}

export function prototypeTelegramLink(round: Pick<PrototypeReviewRound, "id" | "taskId" | "project">): string {
  const url = viewerPage();
  if (round.taskId) url.searchParams.set("prototypeTask", round.taskId);
  url.searchParams.set("prototypeReview", round.id);
  url.searchParams.set("project", round.project);
  return url.href;
}

export function taskTelegramLink(taskId: string): string {
  const url = viewerPage();
  url.hash = `task=${encodeURIComponent(taskId)}`;
  return url.href;
}
