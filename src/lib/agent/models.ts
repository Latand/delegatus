/** Curated model choices shown by the viewer's agent-launch surfaces. */
export type AgentModelOption = {
  id: string;
  label: string;
  /** Compact face label for the composer runtime pill (issue #390 §3.1); the
      full `label` stays in menu rows and accessible names. */
  shortLabel: string;
  use: "implement" | "review" | "general";
  /** This row is a launch alias of the row with this id: it stays a valid
      model id but is not offered beside it (see listedModels). */
  duplicateOf?: string;
  /** A choice fresh menus no longer offer. The row stays so a saved selection
      keeps its label and stays listed while it is the current choice. */
  retired?: true;
};

export const CODEX_GPT62_SOL_MODEL = "gpt-6.2-sol";
export const CODEX_GPT62_ASTRA_MODEL = "gpt-6.2-astra";
export const CODEX_ASTRA_MODEL = "gpt-6-astra";
export const CODEX_GPT61_SOL_MODEL = "gpt-6.1-sol";
export const CODEX_GPT61_TERRA_MODEL = "gpt-6.1-terra";
export const CODEX_GPT6_SOL_MODEL = "gpt-6-sol";
export const CODEX_GPT6_LUNA_MODEL = "gpt-6-luna";
export const CODEX_SOL_MODEL = "gpt-5.6-sol";
export const CODEX_TERRA_MODEL = "gpt-5.6-terra";
export const CODEX_LUNA_MODEL = "gpt-5.6-luna";

// Wire admission remains stable when a picker retires an older choice.
const CODEX_LAUNCH_MODEL_IDS = [CODEX_GPT62_SOL_MODEL, CODEX_GPT62_ASTRA_MODEL, CODEX_ASTRA_MODEL, CODEX_GPT61_SOL_MODEL,
  CODEX_GPT6_SOL_MODEL, CODEX_GPT6_LUNA_MODEL, CODEX_SOL_MODEL,
  CODEX_TERRA_MODEL, CODEX_LUNA_MODEL, CODEX_GPT61_TERRA_MODEL] as const;

/** Models offered by Codex Cloud transports; the existing default stays Sol 6.1. */
export const CODEX_CLOUD_MODEL_IDS: readonly string[] = [CODEX_GPT62_SOL_MODEL, CODEX_GPT62_ASTRA_MODEL, CODEX_GPT61_SOL_MODEL];

const CODEX_IMAGE_INPUT_MODELS = new Set([
  CODEX_GPT62_SOL_MODEL,
  CODEX_GPT62_ASTRA_MODEL,
  CODEX_ASTRA_MODEL,
  CODEX_GPT61_SOL_MODEL,
  CODEX_GPT61_TERRA_MODEL,
  CODEX_GPT6_SOL_MODEL,
  CODEX_GPT6_LUNA_MODEL,
  CODEX_SOL_MODEL,
  CODEX_TERRA_MODEL,
  CODEX_LUNA_MODEL,
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.4-mini",
]);

/** Current app-server model/list image modalities, used for pre-spawn admission. */
export function codexModelSupportsImages(model: string | null | undefined): boolean {
  if (!model?.trim()) return true;
  return CODEX_IMAGE_INPUT_MODELS.has(model.trim());
}

export const COPILOT_AUTO_MODEL = "auto";
export const ANTIGRAVITY_DEFAULT_MODEL = "gemini-4-neon";

/* A Copilot model id as the CLI takes it: dotted, lower case (`gpt-5.4`,
   `claude-sonnet-5`). The CLI is the arbiter of whether the account's plan
   offers it; a refused id fails the spawn with the CLI's own message. */
const COPILOT_MODEL_ID = /^[a-z0-9][a-z0-9.-]*$/;
/* An Antigravity model id: base id (`gemini-4-neon`) or combined `agy models`
   id (`gemini-4-neon-xhigh`). The CLI remains the final arbiter. */
const ANTIGRAVITY_MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

/** A Claude model as the installed Claude Code offers it to one account: a row
    of the `models` list its stream-json `initialize` answer carries (the list
    its own `/model` menu shows). `id` is the value `--model` takes. */
export interface ClaudeDiscoveredModel {
  id: string;
  label: string;
  shortLabel: string;
  /** The release an alias row runs (`opus` → `claude-opus-5-5`), when the CLI names it. */
  resolved?: string;
}

/* The discovered catalogue lives on the global object, not in this module: the
   Viewer's startup bundle, its route bundles and the browser each load their
   own copy of this module, and every copy must read the one list. */
type ClaudeCatalogRegistry = {
  models: readonly ClaudeDiscoveredModel[];
  /** The list names a provider account's endpoint models, which are its only launchable choices. */
  provider: boolean;
  rows: readonly AgentModelOption[];
  version: number;
  listeners: Set<() => void>;
};
const CLAUDE_REGISTRY_KEY = "__delegatusClaudeModelCatalog";

function claudeRegistry(): ClaudeCatalogRegistry {
  const holder = globalThis as typeof globalThis & { [CLAUDE_REGISTRY_KEY]?: ClaudeCatalogRegistry };
  holder[CLAUDE_REGISTRY_KEY] ??= { models: [], provider: false, rows: CLAUDE_REVIEWED_MODELS, version: 0, listeners: new Set() };
  return holder[CLAUDE_REGISTRY_KEY]!;
}

function claudeUse(id: string): AgentModelOption["use"] {
  const family = normalizeClaudeLaunchModel(id);
  return family === "opus" ? "review" : family === "sonnet" ? "implement" : "general";
}

/** The Claude rows pickers offer. With a discovered catalogue, its rows lead in
    the CLI's own order and are the only fresh choices; a reviewed row the CLI
    does not list stays as a retired row, so a saved selection keeps its label
    and still launches. Without one, the reviewed rows stand as they are. */
export function claudeCatalogRows(
  discovered: readonly ClaudeDiscoveredModel[],
  reviewed: readonly AgentModelOption[] = CLAUDE_REVIEWED_MODELS,
): AgentModelOption[] {
  if (!discovered.length) return [...reviewed];
  const listed = discovered.map((model): AgentModelOption => ({ id: model.id, label: model.label, shortLabel: model.shortLabel, use: claudeUse(model.id) }));
  const ids = new Set(listed.map((row) => row.id));
  /* A kept row is no fresh choice, so it is no alias of one either. */
  const kept = reviewed.filter((row) => !ids.has(row.id)).map((row): AgentModelOption => {
    const copy: AgentModelOption = { ...row, retired: true };
    delete copy.duplicateOf;
    return copy;
  });
  return [...listed, ...kept];
}

/** Install the catalogue the installed Claude Code reported. An empty list
    returns the pickers to the reviewed rows. Listeners hear only a change. */
export function registerClaudeModelCatalog(models: readonly ClaudeDiscoveredModel[], options: { provider?: boolean } = {}): void {
  const registry = claudeRegistry();
  const unique = [...new Map(models.map((model) => [model.id, model])).values()];
  const provider = options.provider === true && unique.length > 0;
  if (JSON.stringify(unique) === JSON.stringify(registry.models) && provider === registry.provider) return;
  registry.models = unique;
  registry.provider = provider;
  registry.rows = claudeCatalogRows(unique);
  registry.version += 1;
  for (const listener of registry.listeners) listener();
}

/** The discovered Claude catalogue now installed; empty while none is. */
export function registeredClaudeModels(): readonly ClaudeDiscoveredModel[] {
  return claudeRegistry().models;
}

/** Whether the installed list is a provider account's: then a model outside
    it does not run as itself, and a picker moves the choice onto the list. */
export function registeredClaudeModelsAreProvider(): boolean {
  return claudeRegistry().provider;
}

/** Subscribe to catalogue changes (`useSyncExternalStore` shape). */
export function subscribeClaudeModelCatalog(listener: () => void): () => void {
  const { listeners } = claudeRegistry();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function claudeModelCatalogVersion(): number {
  return claudeRegistry().version;
}

/* The reviewed Claude rows: what a Viewer offers before Claude Code has
   reported its own list, and what keeps older saved selections readable. */
const CLAUDE_REVIEWED_MODELS: readonly AgentModelOption[] = [
    // Claude Code 2.1.280 resolves the `opus` alias to claude-opus-5-5 on
    // first-party auth, so the alias row names what it launches.
    { id: "opus", label: "Opus 5.5", shortLabel: "Opus 5.5", use: "review" },
    // What `fable` runs depends on the installed Claude Code: 2.1.318 resolves
    // it to claude-fable-5-1, 2.1.321 to claude-fable-5-2. Its label names no
    // version, and fresh menus offer the pinned Fable 5.2 row instead, which
    // both releases launch as itself (2.1.318 accepts the id with a warning).
    // Fable 5.1 is retired: its conversations keep reading and relaunching as 5.1.
    { id: "fable", label: "Fable", shortLabel: "Fable", use: "general", retired: true },
    { id: "claude-fable-5-2", label: "Fable 5.2", shortLabel: "Fable 5.2", use: "general" },
    { id: "claude-fable-5-1", label: "Fable 5.1", shortLabel: "Fable 5.1", use: "general", retired: true },
    { id: "sonnet", label: "Sonnet", shortLabel: "Sonnet", use: "implement" },
    // Pinned id of the Sonnet the `sonnet` alias resolves to in Claude Code
    // 2.1.284. The alias moves when the next Sonnet ships; this row does not.
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", shortLabel: "Sonnet 5.5", use: "implement" },
    // Claude Code 2.1.296 resolves `haiku` to claude-haiku-5-5 on
    // first-party auth. Haiku 4.5 is retired: saved selections still read and launch.
    { id: "haiku", label: "Haiku 5.5", shortLabel: "Haiku 5.5", use: "general", duplicateOf: "claude-haiku-5-5" },
    { id: "claude-haiku-5-5", label: "Haiku 5.5", shortLabel: "Haiku 5.5", use: "general" },
    { id: "claude-haiku-4-5", label: "Haiku 4.5", shortLabel: "Haiku 4.5", use: "general", retired: true },
];

export const ENGINE_MODELS: Record<"claude" | "codex" | "copilot" | "antigravity", readonly AgentModelOption[]> = {
  /* Claude's rows follow the catalogue the installed Claude Code reported
     (registerClaudeModelCatalog), and the reviewed rows until it has. */
  get claude() { return claudeRegistry().rows; },
  codex: [
    // Catalogue order is independent of the shipped launch fallback below.
    // Fresh menus offer the current rows; the retired rows keep saved
    // selections and transcript provenance readable.
    { id: CODEX_GPT62_SOL_MODEL, label: "GPT-6.2-Sol", shortLabel: "6.2-Sol", use: "review" },
    { id: CODEX_GPT62_ASTRA_MODEL, label: "GPT-6.2-Astra", shortLabel: "6.2-Astra", use: "review" },
    { id: CODEX_ASTRA_MODEL, label: "GPT-6-Astra", shortLabel: "6-Astra", use: "review" },
    { id: CODEX_GPT61_SOL_MODEL, label: "GPT-6.1-Sol", shortLabel: "6.1-Sol", use: "review" },
    { id: CODEX_GPT61_TERRA_MODEL, label: "GPT-6.1-Terra", shortLabel: "6.1-Terra", use: "implement" },
    { id: CODEX_GPT6_LUNA_MODEL, label: "GPT-6-Luna", shortLabel: "6-Luna", use: "general" },
    { id: CODEX_GPT6_SOL_MODEL, label: "GPT-6-Sol", shortLabel: "6-Sol", use: "review", retired: true },
    { id: CODEX_SOL_MODEL, label: "GPT-5.6-Sol", shortLabel: "5.6-Sol", use: "review", retired: true },
    { id: CODEX_TERRA_MODEL, label: "GPT-5.6-Terra", shortLabel: "5.6-Terra", use: "implement", retired: true },
    { id: CODEX_LUNA_MODEL, label: "GPT-5.6-Luna", shortLabel: "5.6-Luna", use: "general", retired: true },
  ],
  // `auto` heads the list because it is the one value every Copilot plan
  // accepts, Free included. The ids after it are unverified against a
  // logged-in catalogue (docs/design/copilot-engine.md 3.8); slice 2 reads
  // the account's real one.
  copilot: [
    { id: COPILOT_AUTO_MODEL, label: "Auto", shortLabel: "Auto", use: "general" },
    { id: "claude-sonnet-5", label: "Claude Sonnet 5", shortLabel: "Sonnet 5", use: "implement" },
    { id: "gpt-5.4", label: "GPT-5.4", shortLabel: "5.4", use: "review" },
    { id: "claude-haiku-4.5", label: "Claude Haiku 4.5", shortLabel: "Haiku 4.5", use: "general" },
    { id: "gpt-5-mini", label: "GPT-5 mini", shortLabel: "5 mini", use: "general" },
  ],
  // Measured `agy 1.5.13` ACP `configOptions.model` / `agy models` catalogue
  // (docs/design/antigravity-engine.md §2.4).
  antigravity: [
    { id: ANTIGRAVITY_DEFAULT_MODEL, label: "Gemini 4 Neon", shortLabel: "4 Neon", use: "review" },
    { id: "gemini-4-argon", label: "Gemini 4 Argon", shortLabel: "4 Argon", use: "implement" },
    { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", shortLabel: "4 Hydrogen", use: "review" },
    { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", shortLabel: "3.8 Flash", use: "general" },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", shortLabel: "Opus 5.5", use: "review" },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", shortLabel: "Sonnet 5.5", use: "implement" },
    { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)", shortLabel: "OSS 120B", use: "general" },
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", shortLabel: "Orch Neon", use: "review" },
    { id: "gemini-pro-orchestrator-g1-pro", label: "Orchestrator (Argon)", shortLabel: "Orch Argon", use: "review" },
  ],
};

/** The rows a picker offers for `engine`. A retired row is listed only while it
    is a current choice, so a saved selection is never rewritten. A launch alias
    that names the same release as a pinned row stays valid but is not listed
    beside it, unless it is a current choice, which then stands in for the
    pinned row. With several current choices (what runs, what is drafted), the
    earlier one decides between an alias and its pinned row. */
export function listedModels(
  engine: "claude" | "codex" | "copilot" | "antigravity",
  current?: string | null | readonly (string | null | undefined)[],
  rows: readonly AgentModelOption[] = ENGINE_MODELS[engine],
): readonly AgentModelOption[] {
  const order = (Array.isArray(current) ? current : [current]).flatMap((value) => typeof value === "string" && value.trim() ? [value.trim()] : []);
  const kept = new Set(order);
  for (const row of rows) {
    if (!row.duplicateOf || !kept.has(row.id) || !kept.has(row.duplicateOf)) continue;
    kept.delete(order.indexOf(row.id) < order.indexOf(row.duplicateOf) ? row.duplicateOf : row.id);
  }
  const alias = rows.find((option) => option.duplicateOf && kept.has(option.id));
  return rows.filter((option) => kept.has(option.id) || (!option.duplicateOf && !option.retired && option.id !== alias?.duplicateOf));
}

export type LaunchModelValidation = { model: string } | { error: string };

/** Accepted wire ids, including reviewed models awaiting catalogue presentation.
    Historical catalogue ids remain valid for saved role and pipeline values. */
export function launchModelIds(engine: "claude" | "codex" | "copilot" | "antigravity"): string[] {
  return engine === "codex" ? [...CODEX_LAUNCH_MODEL_IDS] : ENGINE_MODELS[engine].map(option => option.id);
}

/** Validate a fresh-launch model against the reviewed launch ids.
    Resume and migration paths deliberately do not call this helper. */
export function validateLaunchModel(engine: "claude" | "codex" | "copilot" | "antigravity", model: string): LaunchModelValidation {
  const requested = model.trim();
  const validIds = launchModelIds(engine);
  if (validIds.includes(requested)) return { model: requested };
  if (engine === "copilot" && requested.length <= 128 && COPILOT_MODEL_ID.test(requested)) return { model: requested };
  if (engine === "antigravity" && requested.length <= 128 && ANTIGRAVITY_MODEL_ID.test(requested)) return { model: requested };
  return {
    error: `invalid ${engine} model id ${JSON.stringify(requested)}; valid ${engine} model ids: ${validIds.join(", ")}`,
  };
}

/** The shipped fresh-launch fallback; explicit catalogue selections stay available. */
export function defaultModelFor(engine: "claude" | "codex" | "copilot" | "antigravity"): string {
  if (engine === "copilot") return COPILOT_AUTO_MODEL;
  if (engine === "antigravity") return ANTIGRAVITY_DEFAULT_MODEL;
  return engine === "codex" ? CODEX_GPT61_SOL_MODEL : "opus";
}

const CLAUDE_MODEL_FAMILIES = ["fable", "opus", "sonnet", "haiku"] as const;
export type ClaudeLaunchModel = (typeof CLAUDE_MODEL_FAMILIES)[number];

/** The release each launch alias runs on the installed Claude Code (2.1.321),
    as its bundled catalogue's `aliases.<family>.default` names it for
    first-party auth. The context-window registry and the onboarding cost
    estimate read an alias through this table, so they price and size what the
    alias launches. Claude Code 2.1.318 and earlier resolve `fable` to
    claude-fable-5-1 instead; the picker therefore launches Fable 5.2 by its
    pinned id, which does not depend on the installed alias table. */
export const CLAUDE_ALIAS_RELEASES: Readonly<Record<ClaudeLaunchModel, string>> = {
  fable: "claude-fable-5-2",
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
};

/**
 * Claude transcripts preserve provider model provenance, including dated ids
 * that the installed CLI may reject as launch arguments. Resume and migration
 * succession share this bounded family projection. Unknown ids intentionally
 * omit `--model`, allowing native resume semantics to choose a supported model.
 */
export function normalizeClaudeLaunchModel(value: string | null | undefined): ClaudeLaunchModel | null {
  if (typeof value !== "string") return null;
  const model = value.trim().toLowerCase();
  if (!model || model.length > 128 || /[\u0000-\u001f\u007f]/.test(model)) return null;
  for (const family of CLAUDE_MODEL_FAMILIES) {
    if (model === family || new RegExp(`(?:^|[-_.])${family}(?:[-_.]|$)`).test(model)) return family;
  }
  return null;
}

/** The catalog row a Claude model id names. A pinned id the catalog carries
    (`claude-sonnet-5-5`, with or without a dated suffix) keeps itself, so a
    runtime pill compares the id the conversation was launched with; every other
    id falls back to its family alias (`sonnet`), as normalizeClaudeLaunchModel
    does. */
export function claudeCatalogModelId(value: string | null | undefined): string | null {
  return claudePinnedModelId(value) ?? normalizeClaudeLaunchModel(value);
}

/** The pinned catalogue id a Claude model id names (`claude-fable-5-2`, with or
    without a dated suffix), or null for an alias or an id the catalogue does
    not pin. Resume keeps such an id, so a conversation goes on with the release
    it ran on instead of whatever the family alias names in the installed CLI. */
export function claudePinnedModelId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const model = value.trim().toLowerCase().replace(/-20\d{6}$/, "");
  const pinned = ENGINE_MODELS.claude.find((option) => option.id === model && /\d/.test(option.id));
  return pinned ? pinned.id : null;
}

/* A versioned Claude id as the scanner keeps it (`opus-5-5`, `claude-opus-5`,
   `fable-5-1[1m]`), dated suffixes already stripped. Older family-last ids
   (`3-7-sonnet`) and provider-prefixed ones do not match and read as stored. */
const CLAUDE_VERSIONED_MODEL = /^(?:claude-)?(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(\[1m\])?$/;

/** The name a card shows for the model a conversation ran on. Claude ids read
    as the CLI's own display names (`opus-5-5` → "Opus 5.5", `opus-5` →
    "Opus 5", `sonnet-4-0` → "Sonnet 4"); anything else, Codex ids included,
    is shown as stored. */
export function modelDisplayName(engine: string, model: string): string {
  if (engine !== "claude") return model;
  const match = CLAUDE_VERSIONED_MODEL.exec(model.trim().toLowerCase());
  if (!match) {
    /* A launch alias (`haiku`, `opus`) is what a live conversation records
       until its transcript names the resolved id; it reads as its catalogue
       row, the way the resolved id would. */
    return ENGINE_MODELS.claude.find((option) => option.id === model.trim().toLowerCase())?.label ?? model;
  }
  const [, family, major, minor, tagged1m] = match;
  const version = minor && Number(minor) !== 0 ? `${major}.${minor}` : major;
  const name = `${family.charAt(0).toUpperCase()}${family.slice(1)} ${version}`;
  return tagged1m ? `${name} (1M)` : name;
}

/** The provider tier bucket a Claude spawn of `model` draws on (issues #1796,
    #1431). The families the Viewer launches are named exactly as the provider
    spells its `seven_day_<tier>` buckets, so the family IS the tier: a Fable
    spawn answers to Fable's window and an Opus spawn to Opus's. A family the
    provider meters no bucket for is gated by the general week alone, which is
    what the caller sees when this tier names no reported window. An
    absent model resolves to the launch default. An unknown explicit model has
    no known tier and uses only the general windows. */
export function claudeSpawnTier(model: string | null | undefined): string | null {
  return model?.trim() ? normalizeClaudeLaunchModel(model) : defaultModelFor("claude");
}

const CLAUDE_TIER_DISPLAY: Record<string, string> = { fable: "Fable", mythos: "Mythos", opus: "Opus", sonnet: "Sonnet", haiku: "Haiku" };

/** Display name of a provider tier bucket. The provider's own label wins when
    it sends one (issue #1839): several of its buckets are filed under codenames
    like `nimbus_quill`, and a codename is never what the operator reads while a
    human label exists. Without a label, a known tier key renders as its name
    (`opus` → "Opus") and any other key is spelled out word by word, so a bucket
    nobody has seen yet still reads as a name. */
export function claudeTierDisplayName(tier: string, label?: string | null): string {
  const named = label?.trim();
  if (named) return named;
  const key = tier.trim().toLowerCase();
  if (CLAUDE_TIER_DISPLAY[key]) return CLAUDE_TIER_DISPLAY[key];
  if (!key) return tier;
  return key.split(/[-_\s]+/).filter(Boolean).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

/** True when a model id is a valid codex launch model: a `gpt-*` id, printable
    and within the CLI length bound. Shared by the API's pipeline validator and
    the builder's client-side pre-check so a valid-looking submission never 400s
    on a bound the client failed to mirror. */
export function isCodexLaunchModel(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  const model = value.trim();
  return model.startsWith("gpt-") && model.length <= 128 && !/[\u0000-\u001f\u007f]/.test(model);
}

/** Model ids travel to a shell-quoted CLI argument. Keep them bounded and printable. */
export function modelFromBody(body: { model?: unknown }): { model: string | null; error?: string } {
  if (body.model === undefined || body.model === null || body.model === "") return { model: null };
  if (typeof body.model !== "string") return { model: null, error: "model must be a string" };
  const model = body.model.trim();
  if (!model) return { model: null };
  if (model.length > 128 || /[\u0000-\u001f\u007f]/.test(model)) {
    return { model: null, error: "model must be a printable id up to 128 characters" };
  }
  return { model };
}
