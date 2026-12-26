import { describe, expect, test } from "bun:test";

import { openCaptionTarget } from "./captionNavigation";

interface Entry { id: string }

function shell(needsYou: Entry[] = []) {
  const calls: string[] = [];
  return {
    calls,
    navigation: {
      needsYou,
      jumpToEntry: (entry: Entry) => { calls.push(`entry:${entry.id}`); },
      focusLane: (pipelineId: string, project: string) => { calls.push(`lane:${pipelineId}@${project}`); },
      selectProject: (project: string) => { calls.push(`project:${project}`); },
      openConversation: (target: { path?: string; conversationId?: string }) => { calls.push(`open:${target.conversationId ?? target.path}`); },
    },
  };
}

describe("a sound caption's click navigates", () => {
  test("a project target selects that project", () => {
    const { calls, navigation } = shell();
    openCaptionTarget({ kind: "project", project: "other-project" }, navigation);
    expect(calls).toEqual(["project:other-project"]);
  });

  test("a conversation click passes the address to the resolver before the file list arrives", () => {
    const { calls, navigation } = shell();
    openCaptionTarget({ kind: "conversation", path: "/sessions/reviewer.jsonl" }, navigation);
    openCaptionTarget({ kind: "conversation", conversationId: "conv-1" }, navigation);
    openCaptionTarget({ kind: "conversation" }, navigation);
    expect(calls).toEqual(["open:/sessions/reviewer.jsonl", "open:conv-1"]);
  });

  test("a lane target focuses the lane in its project", () => {
    const { calls, navigation } = shell();
    openCaptionTarget({ kind: "lane", pipelineId: "p1", project: "other-project" }, navigation);
    expect(calls).toEqual(["lane:p1@other-project"]);
  });

  test("a waiting entry wins, and a gone entry falls back to what it names", () => {
    const waiting = shell([{ id: "e1" }]);
    openCaptionTarget({ kind: "needs-you", entryId: "e1", then: { kind: "project", project: "p" } }, waiting.navigation);
    expect(waiting.calls).toEqual(["entry:e1"]);

    const gone = shell();
    openCaptionTarget({ kind: "needs-you", entryId: "e1", then: { kind: "project", project: "p" } }, gone.navigation);
    expect(gone.calls).toEqual(["project:p"]);
  });
});
