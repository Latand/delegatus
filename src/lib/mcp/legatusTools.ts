import { createHash } from "node:crypto";
import type { McpToolName } from "./server";

/** The writes Legatus's standing authority covers (docs/design/legatus/authority.md). Each takes `managementReason`. */
export const LEGATUS_MANAGED_TOOLS = [
  "create_task", "update_task", "create_pipeline", "pipeline_action", "link_task_to_pipeline", "spawn_agent", "conversation_action", "conversation_migration",
  "dismiss_attention", "seat_tick_settings", "role_presets", "auto_updates", "codex_cloud_environment", "account_project_binding",
  "manage_accounts", "manage_settings", "legatus_changes",
] as const satisfies readonly McpToolName[];
export type LegatusManagedTool = typeof LEGATUS_MANAGED_TOOLS[number];
/** The tools only a live grant opens. Their reads too: the change log names every project's work. */
export const LEGATUS_ONLY_TOOLS: ReadonlySet<string> = new Set<LegatusManagedTool>(["manage_accounts", "manage_settings", "legatus_changes"]);

/** The launch identity a recoverable spawn_agent call reserves under its request key. */
export const mcpSpawnAttemptId = (requestId: string) => `mcp_spawn_${createHash("sha256").update(requestId).digest("hex")}`;
