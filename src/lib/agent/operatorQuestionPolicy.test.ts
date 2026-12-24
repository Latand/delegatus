import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "worker-refusal-"));
const previous = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(root, "state");
afterAll(() => {
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
const { viewerMcpToolPolicy } = await import("@/lib/mcp/bindings");
const { MCP_TOOL_NAMES } = await import("@/lib/mcp/server");
const { ROLE_DEFAULTS } = await import("@/lib/roles/defaults");
const { codexNativeToolPolicy } = await import("./operatorQuestionPolicy");
type McpToolName = import("@/lib/mcp/server").McpToolName;

const launcherConversationId = "conversation_launcher";
const roles = [null, ...ROLE_DEFAULTS.map(role => role.id).filter(id => id !== "orchestrator" && id !== "legatus")];

/** The real MCP policy of a conversation the registry records under a role. */
function policyFor(agentRole: string | null) {
  const conversationId = "conversation_worker";
  const registry = { conversations: { [conversationId]: { id: conversationId, agentRole, projectOwnership: null, generations: [], continuityPaths: [] } },
    conversationAliases: {}, memberships: {}, lineageEdges: {}, receipts: {}, entries: {} };
  return viewerMcpToolPolicy({
    attentionAuthority: () => ({ kind: "worker", conversationId, role: agentRole }),
    callerAttribution: () => ({ kind: "agent", conversationId, role: agentRole }),
    authorizedSeats: () => [],
    registrySnapshot: () => registry,
  } as never);
}
const refusal = (agentRole: string | null, launcher: string | null = launcherConversationId) =>
  codexNativeToolPolicy({ launchedWorker: { launcherConversationId: launcher, agentRole } }, root)!.config.hooks.PreToolUse.at(-1)!;
const named = (text: string) => MCP_TOOL_NAMES.filter(tool => new RegExp(`\\b${tool}\\b`).test(text));
const ARGS: Partial<Record<McpToolName, Record<string, unknown>>> = { issue_report: { action: "preview" } };

test("every Delegatus tool a refusal names is allowed to the role that reads it", () => {
  const refusedRoles: string[] = [];
  for (const role of roles) {
    const policy = policyFor(role);
    const { matcher, hooks } = refusal(role);
    expect(matcher).toBe("send_message_to_user_async");
    for (const tool of named(hooks[0]!.command)) expect(policy.permit(tool, ARGS[tool] ?? {}), `${role}: ${tool}`).toEqual({ allowed: true });
    // The refusal and the MCP boundary agree on who may use send_message.
    const maySend = policy.permit("send_message", {}).allowed;
    expect(named(hooks[0]!.command).includes("send_message"), String(role)).toBe(maySend);
    if (!maySend) refusedRoles.push(role!);
  }
  // The restricted roles exist, so the agreement above is not vacuous.
  expect(refusedRoles).toEqual(expect.arrayContaining(["issue-reporter", "maintainer"]));
  expect(named(refusal("issue-reporter").hooks[0]!.command)).toEqual(["issue_report"]);
});

test("every other worker reads the same refusal, whatever its role", () => {
  for (const launcher of [launcherConversationId, null])
    for (const role of ["builder", "reviewer", "deployer", "constructor"]) expect(refusal(role, launcher)).toEqual(refusal(null, launcher));
});
