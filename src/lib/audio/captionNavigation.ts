import type { CaptionTarget } from "./captions";

/**
 * What a sound caption's click does (docs/design/sound-captions.md §4): the
 * entry it announced when it is still waiting, else the lane, project or
 * conversation behind it. The shell hands in its own navigation, so the rule
 * lives here and can be exercised without mounting the shell.
 */
export interface CaptionNavigation<Entry extends { id: string }> {
  needsYou: readonly Entry[];
  jumpToEntry(entry: Entry): void;
  focusLane(pipelineId: string, project: string): void;
  selectProject(project: string): void;
  /** The Viewer resolves this link even if the summary has no row yet. */
  openConversation(target: Extract<CaptionTarget, { kind: "conversation" }>): void;
}

export function openCaptionTarget<Entry extends { id: string }>(
  first: CaptionTarget,
  navigation: CaptionNavigation<Entry>,
): void {
  let target: CaptionTarget | null = first;
  if (target.kind === "needs-you") {
    const { entryId } = target;
    const entry = navigation.needsYou.find((candidate) => candidate.id === entryId);
    if (entry) {
      navigation.jumpToEntry(entry);
      return;
    }
    target = target.then;
  }
  if (!target || target.kind === "needs-you") return;
  if (target.kind === "lane") {
    navigation.focusLane(target.pipelineId, target.project);
    return;
  }
  if (target.kind === "project") {
    navigation.selectProject(target.project);
    return;
  }
  if (target.path || target.conversationId) navigation.openConversation(target);
}
