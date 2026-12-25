import type { NextRequest } from "next/server";
import { agentRegistry } from "@/lib/agent/registry";
import { restoreAttentionMarks } from "@/lib/attention/marks";
import { archiveConversationPaths } from "@/lib/board/archivePlacement";
import { applyBoardCommand } from "@/lib/board/command";
import { boardFor } from "@/lib/board/store";
import { keysJson, keysOwnerRequest } from "@/lib/keys/access";
import { readLegatusChange, type LegatusChange } from "@/lib/orchestrator/legatusChanges";
import { currentLegatusExecution, legatusActor, LegatusRefusal } from "@/lib/orchestrator/legatusExecution";
import { OPERATOR_PAUSE_RESUME_ACTOR } from "@/lib/pauseResumeActor";
import { restoreTaskLink, type TaskLinkState } from "@/lib/tasks/commands";
import { mutateTasksFile } from "@/lib/tasks/store";

/*
 * The undo step for what no control's request can put back: the exact earlier
 * mark, link or board place (docs/design/legatus/authority.md). It is no route
 * of its own. It takes the values from the change it is given, and only while
 * an admitted undo of that change runs.
 */

async function putBack(change: LegatusChange, assertCurrent: (project?: string) => void): Promise<boolean> {
  const { subject, before, after } = change;
  switch (subject.kind) {
    case "attention": return restoreAttentionMarks(Object.keys(before ?? {}).map(key => ({ key, from: after?.[key] ?? null, to: before![key] ?? null })), assertCurrent);
    case "task-link": {
      const actor = legatusActor() ?? OPERATOR_PAUSE_RESUME_ACTOR;
      const result = await mutateTasksFile(state => {
        assertCurrent(state.tasks.find(task => task.id === subject.taskId)?.project);
        const outcome = restoreTaskLink(state.tasks, subject.taskId, subject, after as TaskLinkState, before as TaskLinkState, actor);
        return { state: outcome.ok ? { ...state, tasks: outcome.tasks } : undefined, result: outcome };
      });
      return result.ok;
    }
    case "archive": {
      const was = new Set(before?.archived as string[] ?? []), is = new Set(after?.archived as string[] ?? []);
      const snapshot = agentRegistry().readOnlySnapshot();
      for (const { project, paths } of subject.conversations) {
        assertCurrent(project);
        for (const [action, moved] of [["unarchive", paths.filter(path => is.has(path) && !was.has(path))], ["archive", paths.filter(path => was.has(path) && !is.has(path))]] as const) {
          if (moved.length) archiveConversationPaths(project, action, moved, snapshot, { boardFor, applyBoardCommand: input => applyBoardCommand(input, { registrySnapshot: () => snapshot }) });
        }
      }
      return true;
    }
    default: return false;
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<Record<string, string>> }) {
  const change = readLegatusChange((await params).id ?? "");
  if (!change?.undone || change.undone.at) return keysJson({ error: "no undo of this change is running" }, 409);
  const grant = currentLegatusExecution();
  const restored = await putBack(change, project => {
    if (grant) grant.assert(project);
    else if (!keysOwnerRequest(request)) throw new LegatusRefusal("Only the operator may undo a Legatus change.");
  });
  return restored ? keysJson({ ok: true }) : keysJson({ error: "the value changed since", code: "changed_since" }, 409);
}
