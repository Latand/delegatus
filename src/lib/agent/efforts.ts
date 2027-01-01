/**
 * Reasoning tiers each engine's CLI accepts, shared by the spawn UI, the API
 * validation and the command builders. Client-safe on purpose (no node:*
 * imports) — cli.ts re-exports it for server callers.
 *
 * claude: `--effort <level>` per `claude --help`.
 * codex: `-c model_reasoning_effort=<level>`; the tier list mirrors
 * `supported_reasoning_levels` in ~/.codex/models_cache.json for current models.
 * copilot: `--reasoning-effort <level>`, verbatim from `copilot --help` (1.0.87).
 * There is no per-model scale; the CLI decides what a model supports.
 */
export type AgentEngineName = "claude" | "codex" | "copilot" | "antigravity";

export const ENGINE_EFFORTS: Record<AgentEngineName, readonly string[]> = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh"],
  copilot: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  antigravity: ["low", "medium", "high", "xhigh", "max"],
};

export function isEngineEffort(engine: AgentEngineName, value: string): boolean {
  return (ENGINE_EFFORTS[engine] as readonly string[]).includes(value);
}

/** Canonical low→high ordering across every tier either CLI has ever recorded. */
const EFFORT_ORDER: readonly string[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

/** Whether a token belongs to the canonical CLI tier vocabulary at all —
    engine/model fit is the engine's own verdict (a per-model scale like
    sol/terra's `ultra` exceeds the base engine list, and pre-guessing it
    here would silently downgrade a legitimate selection). */
export function isKnownEffortTier(value: string): boolean {
  return EFFORT_ORDER.includes(value) || value === PERSISTENT_EFFORT;
}

/** Codex's persistent mode (CLI 0.177+), sent as a reasoning effort. It is a
    mode and no rung of the ladder, so {@link effortScale} never carries it: no
    default, clamp, meter or picker built on a scale can reach it, and a caller
    that takes an explicit choice asks {@link acceptsEffort}. */
export const PERSISTENT_EFFORT = "persistent";
const PERSISTENT_MODELS: readonly string[] = ["gpt-6.3-astra"];
/** What a conversation goes back to when nothing remembers an earlier effort. */
export const EFFORT_AFTER_PERSISTENT = "high";

/** Whether Codex lists persistent mode for the model. Each account's own
    catalog still decides (`src/lib/accounts/codexPersistent.ts`). */
export function modelHasPersistent(engine: string, model: string | null | undefined): boolean {
  return engine === "codex" && PERSISTENT_MODELS.includes((model ?? "").trim());
}

/** Whether an explicitly chosen or stored effort is one the model can run at. */
export function acceptsEffort(engine: string, model: string | null | undefined, effort: string, catalogEfforts?: readonly string[] | null): boolean {
  return effort === PERSISTENT_EFFORT ? modelHasPersistent(engine, model) : !!effortScale(engine, model, catalogEfforts)?.includes(effort);
}

/** The refusal of persistent mode on a model without it; null for any other effort. */
export function persistentModelRefusal(engine: string, model: string | null | undefined, effort: unknown): string | null {
  return effort === PERSISTENT_EFFORT && !modelHasPersistent(engine, model)
    ? `persistent mode is not available for ${model || `the default ${engine} model`}; Codex lists it only for ${PERSISTENT_MODELS.join(", ")}` : null;
}

/** The effort work takes when nobody chose the mode for it: a role row, a native
    default or an earlier turn in persistent mode passes on an ordinary effort. */
export function effortWithoutMode<T extends string | null | undefined>(effort: T): T | typeof EFFORT_AFTER_PERSISTENT {
  return effort === PERSISTENT_EFFORT ? EFFORT_AFTER_PERSISTENT : effort;
}

/** A transcript is history. An earlier turn in persistent mode never becomes a
    conversation's own choice, so nothing resumes in the mode because of one. */
export function observedEffortChoice(effort: string | null | undefined): string | null {
  return effort === PERSISTENT_EFFORT ? null : effort ?? null;
}

/** What a conversation is seen running at. `effort` alone is the choice its next turn takes. */
export function shownEffort(file: { effort?: string | null; turnEffort?: string | null }): string | null {
  return file.turnEffort ?? file.effort ?? null;
}

/** The effort a launch or a resume says the mode replaced, as a caller or a store hands it
    over: an ordinary level of the model, and only beside the mode itself. */
export function rememberedEffort(engine: string, model: string | null | undefined, effort: unknown, before: unknown): string | undefined {
  return effort === PERSISTENT_EFFORT && typeof before === "string" && effortScale(engine, model)?.includes(before) ? before : undefined;
}

/** The effort a conversation leaves persistent mode with: the one it had before, where the model has it. */
export function effortAfterPersistent(scale: readonly string[], before?: string | null): string {
  return before && scale.includes(before) ? before : scale.includes(EFFORT_AFTER_PERSISTENT) ? EFFORT_AFTER_PERSISTENT : scale.at(-1)!;
}

/* Codex reasoning scales vary per model (`supported_reasoning_levels` in
   ~/.codex/models_cache.json): gpt-6, gpt-6.1 and gpt-6.2 astra/sol, gpt-6.3-astra and gpt-5.6 sol/terra add
   max+ultra above xhigh, gpt-6-luna and the rest of the 5.6 family add max,
   and everything older (or unknown) runs the classic low…xhigh. First matching prefix wins, and a model
   the table has never been told about falls through to the classic scale — so
   every new flagship has to be added here, or its top tiers vanish from the
   selector without any error to notice. */
const CODEX_MODEL_SCALES: readonly (readonly [RegExp, readonly string[]])[] = [
  [/^gpt-6\.1-terra\b/, ["low", "medium", "high", "xhigh", "max", "ultra"]],
  [/^gpt-6(?:\.[12])?-(astra|sol)\b|^gpt-6\.3-astra\b/, ["low", "medium", "high", "xhigh", "max", "ultra"]],
  [/^gpt-6-luna\b/, ["low", "medium", "high", "xhigh", "max"]],
  [/^gpt-5\.6-(sol|terra)\b/, ["low", "medium", "high", "xhigh", "max", "ultra"]],
  [/^gpt-5\.6\b/, ["low", "medium", "high", "xhigh", "max"]],
];

/* Captured `modelInfo` effort ladders. Model catalogues can add more from
   Copilot transcripts; this known background model remains useful to the
   transcript/runtime helpers even though it is not picker-enabled. */
const COPILOT_MODEL_SCALES: Readonly<Record<string, readonly string[]>> = {
  "gpt-5.4-nano": ["none", "low", "medium", "high", "xhigh"],
};
const COPILOT_CATALOG_SCALES = new Map<string, readonly string[]>();

/** Seed per-model ladders returned by a Copilot account catalogue. Model ids
    are globally stable, so one account's observed ladder applies to the same id. */
export function registerCopilotEffortScales(models: readonly { id: string; efforts: readonly string[] | null }[]): void {
  for (const model of models) if (model.efforts?.length) COPILOT_CATALOG_SCALES.set(model.id, [...model.efforts]);
}

/* Measured `agy 1.5.13` per-model `thought_level` ladders (docs/design/antigravity-engine.md §2.4).
   Dynamic ACP / `agy models` refreshes can register additional or updated ladders at runtime. */
const ANTIGRAVITY_MODEL_SCALES: Readonly<Record<string, readonly string[]>> = {
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
  "gemini-4-argon": ["low", "medium", "high"],
  "gemini-3.8-flash": ["low", "medium", "high"],
  "claude-opus-5-5": ["low", "medium", "high"],
  "claude-sonnet-5-5": ["low", "medium", "high"],
  "gpt-oss-120b-medium": ["medium"],
};
const ANTIGRAVITY_CATALOG_SCALES = new Map<string, readonly string[]>();
let antigravityCatalogScope: string | null = null;
const ANTIGRAVITY_EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;

function currentAntigravityCatalogScope(): string {
  if (typeof process === "undefined" || !process.env) return "";
  return `${process.env.LLV_STATE_DIR ?? ""}\0${process.env.XDG_CONFIG_HOME ?? ""}\0${process.env.HOME ?? ""}`;
}

/** Seed per-model ladders discovered from Antigravity ACP `configOptions` or `agy models`.
    Scoped to the active state/config environment so isolated state roots never inherit
    another directory's cached model catalog. */
export function registerAntigravityEffortScales(models: readonly { id: string; efforts: readonly string[] | null }[]): void {
  const scope = currentAntigravityCatalogScope();
  if (antigravityCatalogScope !== scope) {
    ANTIGRAVITY_CATALOG_SCALES.clear();
    antigravityCatalogScope = scope;
  }
  for (const model of models) if (model.efforts?.length) ANTIGRAVITY_CATALOG_SCALES.set(model.id, [...model.efforts]);
}

function antigravityBaseModelKey(model: string): string {
  const id = model.trim().toLowerCase();
  if (!id || id === "gpt-oss-120b-medium" || id.startsWith("gemini-pro-orchestrator-")) return id;
  return id.replace(ANTIGRAVITY_EFFORT_SUFFIX, "");
}

/* OpenClaw's `--thinking` ladder, kept out of ENGINE_EFFORTS because it is a
   display scale: the Viewer reads a recorded tier off the transcript and
   offers no OpenClaw selector. `off` is the bottom rung; `adaptive` hands the
   choice to the model and so is not a rung at all — it stays out of the scale
   and reads as an unranked tier, which hides the meter and leaves the value in
   the chip tooltip. */
const OPENCLAW_EFFORTS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Reasoning tiers a given engine+model pair can run at, lowest first; null
    for engines without a reasoning dial (shell). Model may be the viewer's
    display-shortened id — matching is prefix-based on the codex slug, and
    claude models all share one CLI scale. */
export function effortScale(engine: string, model: string | null | undefined, copilotModelEfforts?: readonly string[] | null): readonly string[] | null {
  if (engine === "claude") return ENGINE_EFFORTS.claude;
  if (engine === "openclaw") return OPENCLAW_EFFORTS;
  if (engine === "copilot") {
    const id = (model ?? "").trim().toLowerCase();
    return copilotModelEfforts ?? COPILOT_CATALOG_SCALES.get(id) ?? COPILOT_MODEL_SCALES[id] ?? ENGINE_EFFORTS.copilot;
  }
  if (engine === "antigravity") {
    const id = antigravityBaseModelKey(model ?? "");
    const dynamic = antigravityCatalogScope === currentAntigravityCatalogScope()
      ? ANTIGRAVITY_CATALOG_SCALES.get(id)
      : undefined;
    return dynamic ?? ANTIGRAVITY_MODEL_SCALES[id] ?? ENGINE_EFFORTS.antigravity;
  }
  if (engine !== "codex") return null;
  const id = (model ?? "").trim().toLowerCase();
  for (const [re, scale] of CODEX_MODEL_SCALES) {
    if (re.test(id)) return scale;
  }
  return ENGINE_EFFORTS.codex;
}

/**
 * Meter reading of a recorded tier within its own engine+model scale: `slots`
 * is the scale length, `level` the 1-based position (lowest tier = 1, top tier
 * fills the meter). A recognized tier missing from the scale — a transcript
 * from an older or newer CLI than the table knows — clamps to the nearest end
 * and remains visible. level 0 means "hide the indicator".
 */
export function effortMeter(
  engine: string,
  model: string | null | undefined,
  effort: string | null | undefined,
): { level: number; slots: number } {
  const scale = effortScale(engine, model);
  const tier = (effort ?? "").trim().toLowerCase();
  if (!scale || !tier) return { level: 0, slots: 0 };
  const slots = scale.length;
  const idx = scale.indexOf(tier);
  if (idx >= 0) return { level: idx + 1, slots };
  const rank = EFFORT_ORDER.indexOf(tier);
  if (rank < 0) return { level: 0, slots: 0 };
  const below = scale.filter((s) => EFFORT_ORDER.indexOf(s) < rank).length;
  return { level: Math.min(Math.max(below, 1), slots), slots };
}

/**
 * The tier to keep when a model switch changes the reasoning scale (issue #390
 * §4.3): an effort already in the new scale is preserved; otherwise it clamps to
 * the nearest end via the same {@link effortMeter} ranking, so a sol→terra
 * switch drops `ultra`/`max` down to the target's top tier instead of an invalid
 * value. Returns null only for an engine with no reasoning dial.
 */
export function clampEffortToScale(
  engine: string,
  model: string | null | undefined,
  effort: string | null | undefined,
): string | null {
  const scale = effortScale(engine, model);
  if (!scale || scale.length === 0) return null;
  const tier = (effort ?? "").trim().toLowerCase();
  if (scale.includes(tier)) return tier;
  if (tier === PERSISTENT_EFFORT) return modelHasPersistent(engine, model) ? tier : effortAfterPersistent(scale);
  const { level } = effortMeter(engine, model, tier);
  return level > 0 ? scale[level - 1]! : scale[0]!;
}

/** Validates the optional effort/fast fields of a spawn request body. An
    invalid effort produces a client error. Fast applies to codex and stays
    unset elsewhere. */
export function reasoningFromBody(
  engine: AgentEngineName,
  body: { effort?: unknown; fast?: unknown; model?: unknown },
): { effort: string | null; fast: boolean | null; error?: string } {
  const rawEffort = typeof body.effort === "string" ? body.effort.trim() : "";
  const model = typeof body.model === "string" ? body.model : null;
  const refusal = persistentModelRefusal(engine, model, rawEffort);
  if (refusal) return { effort: null, fast: null, error: refusal };
  const scale = effortScale(engine, model)!;
  if (rawEffort && !acceptsEffort(engine, model, rawEffort)) {
    return { effort: null, fast: null, error: `effort for ${engine} must be one of: ${scale.join(", ")}` };
  }
  const fast = engine === "codex" && typeof body.fast === "boolean" ? body.fast : null;
  return { effort: rawEffort || null, fast };
}
