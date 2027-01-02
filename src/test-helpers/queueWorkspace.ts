import { projectForCwd } from "@/lib/scanner/describe";
import { teamStore } from "@/lib/team/store";

export function grantQueueWorkspace(cwd: string, owner = "m_owner", member = "m_member") {
  const store = teamStore(), at = "2026-01-01T00:00:00.000Z";
  const project = projectForCwd(cwd)!;
  store.insertWorkspace({ id: "w_queue", name: "Queue", nameKey: "queue", color: "teal",
    createdAt: at, updatedAt: at, createdBy: owner });
  store.insertWorkspaceProject({ project, workspaceId: "w_queue", addedAt: at, addedBy: owner });
  store.putWorkspaceMember("w_queue", member, "member", owner, at);
  return project;
}
