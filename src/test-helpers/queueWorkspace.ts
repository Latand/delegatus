import { projectForCwd } from "@/lib/scanner/describe";
import { teamStore } from "@/lib/team/store";

export function grantQueueWorkspace(cwd: string) {
  const store = teamStore(), at = "2026-01-01T00:00:00.000Z";
  const project = projectForCwd(cwd)!;
  store.insertWorkspace({ id: "w_queue", name: "Queue", nameKey: "queue", color: "teal",
    createdAt: at, updatedAt: at, createdBy: "m_owner" });
  store.insertWorkspaceProject({ project, workspaceId: "w_queue", addedAt: at, addedBy: "m_owner" });
  store.putWorkspaceMember("w_queue", "m_member", "member", "m_owner", at);
  return project;
}
