import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import { discoverTemporaryData } from "@/lib/runtime/temporaryDataProduction";
import { TemporaryDataStore } from "@/lib/runtime/temporaryDataStore";
import { conversationCatalogSnapshot, replaceConversationCatalog } from "@/lib/scanner/conversationCatalog";
import { projectForCwd } from "@/lib/scanner/describe";
import { mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { createWorkspace } from "@/lib/team/workspaces";

export function seedAgentMarkdownEvidence(cwd: string) {
  const project = projectForCwd(cwd);
  if (!project) throw new Error("fixture project is unavailable");
  const foreignProject = "repo-fixture-other";
  const priorCatalog = [...conversationCatalogSnapshot()];
  replaceConversationCatalog([project, foreignProject].map(key => ({
    path: path.join(cwd, key + ".jsonl"), root: "codex-sessions", name: key, project: key,
    title: key, firstPrompt: "", engine: "codex", kind: "session", fmt: "codex", mtime: 0, size: 0,
  })));
  const registry = new AgentRegistry(statePath("agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite", now: () => 1_780_000_000_000 });
  setAgentRegistryForTests(registry);
  const launch = (label: string, key: string, parentConversationId?: `conversation_${string}`) => {
    const result = registry.beginSpawnRequest({
      engine: "codex", cwd, transport: "structured", clientAttemptId: label,
      launchProfile: { project: key, title: label }, parentConversationId, parentSource: parentConversationId ? "explicit" : null,
    });
    if (result.kind !== "created") throw new Error("could not create fixture receipt");
    const { launchId, conversationId } = result.receipt;
    const hash = createHash("sha256").update(launchId).digest("hex").slice(0, 32);
    const directory = statePath("evidence", "agents", hash);
    fs.mkdirSync(directory, { recursive: true });
    return { launchId, conversationId, hash, directory };
  };
  const parent = launch("parent-report", project);
  const child = launch("child-report", project, parent.conversationId);
  const foreign = launch("foreign-report", foreignProject, parent.conversationId);
  const index = new TemporaryDataStore();
  try { discoverTemporaryData(index, registry, () => 1_780_000_000_000, 1, () => 0); }
  finally { index.close(); }

  resetTeamStoreForTests();
  const store = teamStore();
  const now = Date.now();
  const timestamp = new Date(now).toISOString();
  const people = ["fixture_owner", "fixture_reader", "fixture_other"].map((id, i) => ({
    id, role: i === 0 ? "owner" as const : "member" as const, name: "Fixture reader",
    status: "active" as const, color: "teal" as const, telegram: null, createdAt: timestamp, createdBy: "fixture", revokedAt: null,
  }));
  for (const person of people) store.insertMember(person);
  const ownWorkspace = `w_${"a".repeat(32)}`;
  const otherWorkspace = `w_${"b".repeat(32)}`;
  createWorkspace(store, people[0]!, { id: ownWorkspace, name: "Reports", projects: [project] });
  createWorkspace(store, people[0]!, { id: otherWorkspace, name: "Other", projects: [foreignProject] });
  store.putWorkspaceMember(ownWorkspace, people[1]!.id, "member", people[0]!.id, timestamp);
  store.putWorkspaceMember(otherWorkspace, people[2]!.id, "member", people[0]!.id, timestamp);
  const sessions = people.map(person => mintSession(store, person.id, "claim", { surface: "desktop", browser: "chrome" }, now).value);
  return {
    parent, child, foreign, project, sessions,
    revokeReader: () => store.removeWorkspaceMember(ownWorkspace, people[1]!.id),
    close() {
      replaceConversationCatalog(priorCatalog);
      setAgentRegistryForTests(null);
      registry.close();
      resetTeamStoreForTests();
    },
  };
}
