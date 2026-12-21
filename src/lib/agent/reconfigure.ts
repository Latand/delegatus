import { persistentRefusal, roleEffortScale } from "./efforts";
import { launchModelIds, claudeCatalogModelId, isCodexLaunchModel, validateLaunchModel } from "./models";

export interface AgentReconfiguration {
  model: string;
  effort: string;
  fast: boolean | null;
  accountId?: string;
}

export function reconfigurationFromBody(
  engine: "claude" | "codex" | "copilot" | "antigravity",
  body: { model?: unknown; effort?: unknown; fast?: unknown; accountId?: unknown },
  catalogModelEfforts?: readonly string[] | null,
  role?: string | null,
): { value?: AgentReconfiguration; error?: string } {
  const model = typeof body.model === "string" ? body.model.trim() : "";
  const validModel = engine === "claude" ? claudeCatalogModelId(model)
    : engine === "codex" ? isCodexLaunchModel(model) ? model : null
      : (() => {
          const result = validateLaunchModel(engine, model);
          return "error" in result ? null : result.model;
        })();
  const known = engine === "copilot" || engine === "antigravity"
    ? validModel !== null
    : validModel !== null && launchModelIds(engine).includes(validModel);
  if (!validModel || !known) return { error: `model is not supported by ${engine}` };

  const effort = typeof body.effort === "string" ? body.effort.trim() : "";
  const refusal = persistentRefusal(role, effort);
  if (refusal) return { error: refusal };
  if (!roleEffortScale(role, engine, validModel, catalogModelEfforts)?.includes(effort)) {
    return { error: `effort is not supported by ${engine} model ${validModel}` };
  }
  if (engine !== "codex" && body.fast !== undefined && body.fast !== null) {
    return { error: "speed is only supported by codex" };
  }
  if (engine === "codex" && typeof body.fast !== "boolean") {
    return { error: "speed must be selected for codex" };
  }
  const accountId = body.accountId === undefined || body.accountId === null || body.accountId === ""
    ? undefined
    : typeof body.accountId === "string" ? body.accountId.trim() : "";
  if (accountId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(accountId)) {
    return { error: "account is invalid" };
  }
  return {
    value: {
      model: validModel,
      effort,
      fast: engine === "codex" ? body.fast as boolean : null,
      ...(accountId ? { accountId } : {}),
    },
  };
}
