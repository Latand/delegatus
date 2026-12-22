import type { CaptionTarget } from "@/lib/audio/captions";

import type { AttentionRequestV1 } from "./types";

/*
 * What an agent's `request_attention` may do to the operator's view: nothing.
 *
 * The request arrives as the existing notification (the «An agent asks you to
 * look» sound caption) whose click navigates, so it never takes the screen
 * from someone reading, typing or dictating, in the target's project or in
 * any other. Only the operator's own act moves them: a click, or a command
 * they gave.
 *
 * Pure and browser-safe.
 */

/** The project the request's target belongs to, as the record stored it. */
export function requestProject(request: Pick<AttentionRequestV1, "frameAtCreation">): string {
  return request.frameAtCreation.project;
}

/**
 * Whether this request may move no view. True for every request an agent
 * raised, whatever project the view has open, a view with none open (the
 * overview, Legatus's screen) included, and whatever state the record is in.
 */
export function requestMovesNoView(request: Pick<AttentionRequestV1, "origin">): boolean {
  return request.origin === "root-agent";
}

/**
 * Where a click on the notification goes: the card the request named when the
 * sound captions can open it, otherwise its project.
 */
export function captionTargetForRequest(request: Pick<AttentionRequestV1, "target" | "frameAtCreation">): CaptionTarget {
  const project = requestProject(request);
  switch (request.target.kind) {
    case "conversation":
      return { kind: "conversation", path: request.target.path };
    case "pipeline":
    case "stage":
      return { kind: "lane", pipelineId: request.target.pipelineId, project };
    default:
      return { kind: "project", project };
  }
}
