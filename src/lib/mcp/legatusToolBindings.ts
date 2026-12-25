import { listClaudeAccounts } from "@/lib/accounts/claude";
import { listCodexAccounts } from "@/lib/accounts/codex";
import { listCopilotAccounts } from "@/lib/accounts/copilot";
import { currentLegatusExecution, LegatusRefusal, WHOLE_INSTALLATION } from "@/lib/orchestrator/legatusExecution";
import { legatusChangeView, listLegatusChanges, readLegatusChange } from "@/lib/orchestrator/legatusChanges";
import { accountSelectionStep, accountUseStep, LEGATUS_SETTING_AREAS, readLegatusSubject, settingAreaIsProject, type LegatusSettingArea, type LegatusState, type LegatusStep } from "@/lib/orchestrator/legatusSubjects";
import type { ViewerControlDependencies } from "./bindings";
import { legatusManagedWrite } from "./legatusManagement";
import { McpDispatchUncertainError, McpToolRefusal, type McpToolArgs, type McpToolPayload } from "./server";

/*
 * The controls that had no agent entry point: accounts, the settings only a
 * screen could write, and Legatus's own change log
 * (docs/design/legatus/authority.md). Each write is one request to the route
 * its own control calls.
 */

const invalid = (message: string): never => { throw new McpToolRefusal(message, { code: "invalid_request", retryable: false }); };
const id = (args: McpToolArgs, field: string): string => {
  const value = args[field];
  return typeof value === "string" && value.trim() ? value.trim() : invalid(`${field} is required for ${String(args.action)}`);
};
const flag = (args: McpToolArgs): boolean => typeof args.enabled === "boolean" ? args.enabled : invalid(`enabled must be true or false for ${String(args.action)}`);
const engineOf = (args: McpToolArgs): "claude" | "codex" => args.engine === "claude" || args.engine === "codex" ? args.engine : invalid(`engine must be claude or codex for ${String(args.action)}`);

/** An answer that never came back is unknown: the same key asks the same writer again. */
async function send(control: ViewerControlDependencies, pathname: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  try { return await control.post(pathname, body); }
  catch (error) {
    if (error instanceof McpToolRefusal || error instanceof LegatusRefusal || error instanceof McpDispatchUncertainError) throw error;
    throw new McpDispatchUncertainError(error instanceof Error ? error.message : String(error));
  }
}

async function runStep(control: ViewerControlDependencies, step: LegatusStep): Promise<Record<string, unknown>> {
  const answer = await send(control, "/api/legatus/changes/run", { step });
  const before = answer.before as LegatusState | null, after = answer.after as LegatusState | null;
  currentLegatusExecution()?.change?.note({ before, after });
  return { before, after, result: answer.result };
}

function accountList(): McpToolPayload {
  const state = (engine: "claude" | "codex", accountId: string) => readLegatusSubject({ kind: "account", engine, accountId });
  const active = (engine: "claude" | "codex" | "copilot") => readLegatusSubject({ kind: "account-selection", engine })?.active ?? null;
  return {
    claude: { selected: active("claude"), accounts: listClaudeAccounts().map(account => ({ accountId: account.id, ...state("claude", account.id) })) },
    codex: { selected: active("codex"), ...readLegatusSubject({ kind: "account-policy" }), accounts: listCodexAccounts().map(account => ({ accountId: account.id, ...state("codex", account.id),
      ...readLegatusSubject({ kind: "reset-credit", accountId: account.id }) })) },
    copilot: { selected: active("copilot"), accounts: listCopilotAccounts().map(account => ({ accountId: account.id })) },
  };
}

function accountStep(args: McpToolArgs): LegatusStep {
  switch (args.action) {
    case "select": return accountSelectionStep(args.engine === "copilot" ? "copilot" : engineOf(args), id(args, "accountId"));
    case "remove-from-use": case "return-to-use": return accountUseStep(engineOf(args), id(args, "accountId"), args.action === "return-to-use");
    case "spend-credits": return { route: "/api/accounts/codex/spend-credits", method: "PATCH", body: { accountId: id(args, "accountId"), spendCredits: flag(args) } };
    case "auto-switching": return { route: "/api/accounts/codex/policy", method: "PATCH", body: { automaticSwitching: flag(args) } };
    case "reset-limit": return { route: "/api/accounts/codex/reset-credits", method: "POST",
      // The change's own id is the provider's key, so a repeat can never spend a second reset.
      body: { id: id(args, "accountId"), idempotencyKey: currentLegatusExecution()!.change!.id } };
    default: return invalid("action must be list, select, remove-from-use, return-to-use, spend-credits, auto-switching or reset-limit");
  }
}

export async function manageAccountsTool(args: McpToolArgs, control: ViewerControlDependencies): Promise<McpToolPayload> {
  if (args.action === "list") return accountList();
  return { action: args.action, ...await runStep(control, accountStep(args)) };
}

export async function manageSettingsTool(args: McpToolArgs, control: ViewerControlDependencies): Promise<McpToolPayload> {
  const area = String(args.area) as LegatusSettingArea;
  if (!Object.hasOwn(LEGATUS_SETTING_AREAS, area)) return invalid(`area must be one of ${Object.keys(LEGATUS_SETTING_AREAS).join(", ")}`);
  const { route, method, keys } = LEGATUS_SETTING_AREAS[area];
  if (settingAreaIsProject(area)) id(args, "project");
  if (args.action === "read") {
    const project = settingAreaIsProject(area) ? id(args, "project") : null;
    if (project) currentLegatusExecution()?.assert(project);
    return { area, ...(project ? { project } : {}), values: readLegatusSubject({ kind: "setting", area, ...(project ? { project } : {}) }), keys: [...keys] };
  }
  const values = args.values && typeof args.values === "object" && !Array.isArray(args.values) ? args.values as Record<string, unknown> : {};
  const unknown = Object.keys(values).filter(key => !(keys as readonly string[]).includes(key));
  if (!Object.keys(values).length || unknown.length) return invalid(`values for ${area} takes ${keys.join(", ")}${unknown.length ? `; not ${unknown.join(", ")}` : ""}`);
  const { subject } = legatusManagedWrite("manage_settings", args)!;
  const project = subject.kind === "setting" ? subject.project : undefined;
  return { area, ...(project ? { project } : {}), ...await runStep(control, { route, method, body: { ...values, ...(project ? { project } : {}) } }) };
}

export async function legatusChangesTool(args: McpToolArgs, control: ViewerControlDependencies): Promise<McpToolPayload> {
  const execution = currentLegatusExecution()!;
  // A Legatus that acts for one member reads and undoes only what was done under that binding.
  const { workspace } = execution.designation, bound = workspace !== WHOLE_INSTALLATION;
  const reached = (projects: readonly string[]) => {
    if (!bound) return true;
    try { for (const project of projects) execution.assert(project); return true; } catch { execution.assert(); return false; }
  };
  if (args.action !== "undo") {
    const page = listLegatusChanges({ limit: typeof args.limit === "number" ? args.limit : 10, after: typeof args.cursor === "string" ? args.cursor : undefined,
      project: typeof args.project === "string" ? args.project : undefined, ...(bound ? { workspace } : {}) });
    return { changes: page.changes.filter(change => reached(change.projects)).map(legatusChangeView), nextCursor: page.next };
  }
  const changeId = id(args, "changeId"), change = readLegatusChange(changeId);
  if (!change || bound && change.designation.workspace !== workspace) throw new McpToolRefusal("No such change. Nothing was done.", { code: "not_found", retryable: false });
  for (const project of change.projects) execution.assert(project);
  const undone = () => execution.change?.note({ subject: change.subject, project: change.project, before: change.after, after: change.before });
  // A repeat after a lost answer finds its own undo done.
  if (change.undone?.at && change.undone.by.kind === "legatus" && change.undone.by.conversationId === execution.designation.conversationId) {
    undone();
    return { change: legatusChangeView(change), alreadyDone: true };
  }
  const answer = await send(control, `/api/legatus/changes/${encodeURIComponent(changeId)}/undo`, {});
  undone();
  return { change: answer.change };
}
