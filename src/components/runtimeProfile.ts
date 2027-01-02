import { conversationIdentity } from "@/lib/accounts/identity";
import { acceptsEffort, clampEffortToScale, effortAfterPersistent, effortScale, PERSISTENT_EFFORT } from "@/lib/agent/efforts";
import { ENGINE_MODELS, claudeCatalogModelId, modelDisplayName } from "@/lib/agent/models";
import type { TFunction } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

/** A concrete, fully-resolved runtime selection (model + effort + fast). Used by
    the pill face, the live-tmux draft and the resume/stage pickers. `serviceTier`
    names a Codex catalog tier the fast flag cannot say (ultrafast); absent or
    null, `fast` alone is the speed. */
export type RuntimeDraft = { model: string; effort: string; fast: boolean; serviceTier?: string | null;
  /** With persistent mode chosen, the effort it replaced. It belongs to that one choice and travels with it. */
  effortBeforePersistent?: string };

/** The tier as a draft field: present only when one is named, so a draft that has
    none keeps the shape every earlier reader and stored record has. */
function tierField(tier: string | null | undefined): { serviceTier?: string } {
  return tier ? { serviceTier: tier } : {};
}

/** The remembered effort as a draft field: only a draft in persistent mode carries one. */
function modeField(effort: string, before: string | null | undefined): { effortBeforePersistent?: string } {
  return effort === PERSISTENT_EFFORT && before ? { effortBeforePersistent: before } : {};
}

/** A draft with another effort. Entering persistent mode remembers the effort it replaces. */
export function draftWithEffort<T extends Pick<RuntimeDraft, "effort" | "effortBeforePersistent">>(draft: T, effort: string): T {
  const { effortBeforePersistent: held, ...rest } = draft;
  return { ...rest, effort, ...modeField(effort, draft.effort === PERSISTENT_EFFORT ? held : draft.effort) } as T;
}

/** The effort of a stored draft and what it replaced. A stored value that does not name a
    valid pair falls back to the conversation's own level, fitted to the final model, and
    never to persistent mode: that is chosen by a value that names it. */
function storedEffort(engine: RuntimeProfileEngine, model: string, value: Partial<RuntimeDraft>, file: FileEntry, fallback: RuntimeDraft): Pick<RuntimeDraft, "effort" | "effortBeforePersistent"> {
  if (value.effort && acceptsEffort(engine, model, value.effort)) return { effort: value.effort, ...modeField(value.effort, value.effortBeforePersistent) };
  const scale = effortScale(engine, model) ?? [];
  const own = fallback.effort === PERSISTENT_EFFORT && scale.length ? effortAfterPersistent(scale, file.effortBeforePersistent) : fallback.effort;
  return { effort: clampEffortToScale(engine, model, own) ?? own };
}

/** The tiers that are `fast` itself: a named tier beyond them only `serviceTier` can carry. */
function namedServiceTier(tier: string | null | undefined): string | null {
  return tier && !["default", "standard", "priority"].includes(tier) ? tier : null;
}

/** A *sparse* per-conversation runtime selection: only the fields the user has
    explicitly chosen. Persisted under the `:profile` key so a synthesized
    display default never becomes a silent override (issue #241 finding 4). */
export type RuntimeProfile = { model?: string; effort?: string; fast?: boolean };

/** Base identity-scoped storage key for a conversation's runtime state. */
export function storageKey(file: FileEntry): string {
  return `llvAgentRuntime:${conversationIdentity(file)}`;
}

/** The live-tmux reconfigure convergence phase marker key. */
export function phaseKey(file: FileEntry): string {
  return storageKey(file) + ":phase";
}

/** The operation that owns the persisted reconfigure phase across remounts. */
export function phaseOperationKey(file: FileEntry): string {
  return phaseKey(file) + ":operation";
}

/** Browser rollback snapshot for the operation that owns the persisted phase. */
export function phaseRollbackKey(file: FileEntry): string {
  return phaseKey(file) + ":rollback";
}

/** The "on resume" profile key (issue #241 §4). */
export function resumeKey(file: FileEntry): string {
  return storageKey(file) + ":resume";
}

/** The auto-apply per-conversation profile key (issue #390 §4.5). */
export function profileKey(file: FileEntry): string {
  return storageKey(file) + ":profile";
}

type RuntimeProfileEngine = "claude" | "codex" | "copilot" | "antigravity";

const COPILOT_MODEL = /^[a-z0-9][a-z0-9.-]{0,127}$/;
const ANTIGRAVITY_MODEL = /^[a-z0-9][a-z0-9._-]{0,127}$/;

function isSelectableDraftModel(engine: RuntimeProfileEngine, model: unknown): model is string {
  if (typeof model !== "string") return false;
  if (ENGINE_MODELS[engine].some((item) => item.id === model)) return true;
  if (engine === "copilot") return COPILOT_MODEL.test(model);
  if (engine === "antigravity") return ANTIGRAVITY_MODEL.test(model);
  return false;
}

function trimmedModel(value: string | null | undefined): string | null {
  const model = typeof value === "string" ? value.trim() : "";
  return model ? model : null;
}

/** The catalogue row an engine's model id names, or null. A Claude transcript id
    reads as its catalogue row only when that row names the same release: a
    versioned id the catalogue has no row for (`opus-4-1`) is not the family
    alias row (`opus` = Opus 5.5), and picking the alias would name another model. */
function catalogModelId(engine: RuntimeProfileEngine, raw: string | null): string | null {
  if (!raw) return null;
  if (engine === "copilot") return COPILOT_MODEL.test(raw) ? raw : null;
  if (engine === "antigravity") return ANTIGRAVITY_MODEL.test(raw) ? raw : null;
  if (engine === "codex") return ENGINE_MODELS.codex.some((item) => item.id === raw) ? raw : null;
  const stem = raw.trim().toLowerCase().replace(/-20\d{6}$/, "");
  /* A 1M-tagged id (`fable-5-1[1m]`) is the same release as its pinned row. */
  const release = stem.replace(/\[1m\]$/, "").replace(/^claude-/, "");
  const pinned = ENGINE_MODELS.claude.find((item) => item.id === `claude-${release}`);
  if (pinned) return pinned.id;
  const id = claudeCatalogModelId(raw);
  const row = ENGINE_MODELS.claude.find((item) => item.id === id);
  if (!row) return null;
  return row.id === stem || !/\d/.test(stem) || modelDisplayName("claude", stem) === row.label || standsForFamily(row) ? row.id : null;
}

/** An alias row whose label carries no version stands for every release of its
    family when the catalogue lists no other release of that family: a
    transcript's versioned id of that family is that row. A family with a pinned
    sibling row (`sonnet` next to `claude-sonnet-5-5`) or a versioned label
    (`opus` = Opus 5.5, `fable` = Fable 5.2) names one release, and another
    version is not it. */
function standsForFamily(row: { id: string; label: string }): boolean {
  if (/\d/.test(row.label)) return false;
  return !ENGINE_MODELS.claude.some((item) => item.id !== row.id && item.id.startsWith(`claude-${row.id}-`));
}

/** The model the transcript reports, as the catalogue names it when it does and as stored otherwise. */
export function observedModelId(file: FileEntry): string | null {
  const engine = file.engine as RuntimeProfileEngine;
  const reported = trimmedModel(file.model);
  return engine === "claude" ? catalogModelId(engine, reported) ?? reported : reported;
}

/** The model the launch asked for (stage override, project or role setting), recorded before any transcript line. */
export function launchedModelId(file: FileEntry): string | null {
  const engine = file.engine as RuntimeProfileEngine;
  const requested = trimmedModel(file.launchModel);
  return engine === "claude" ? catalogModelId(engine, requested) ?? requested : requested;
}

/** The model the conversation runs on: the observed one, else the launch's, else
    null. Never an engine default: a name nobody observed or asked for is a guess. */
export function runningModelId(file: FileEntry): string | null {
  return observedModelId(file) ?? launchedModelId(file);
}

/** The running model as the catalogue lists it, or "" when it is unknown or
    outside the catalogue (the pill then names the stored id itself). */
export function listedModelId(file: FileEntry): string {
  return catalogModelId(file.engine as RuntimeProfileEngine, runningModelId(file)) ?? "";
}

/** The running model's own name where the catalogue has no row for it (a model
    the transcript reports that the pickers do not list), or "" when none is known. */
export function unlistedModelName(file: FileEntry): string {
  const id = runningModelId(file);
  return id && !listedModelId(file) ? modelDisplayName(file.engine, id) : "";
}

/** Why a change that sends a model is held, in words: one line for a conversation
    with no known model and another for one whose model the pickers cannot send,
    worded for the change held (a reasoning or speed edit, or an account move).
    Null when the conversation runs on a listed model. */
export function modelHoldMessage(t: TFunction, file: FileEntry, held: "edit" | "move" = "edit"): string | null {
  if (listedModelId(file)) return null;
  const name = unlistedModelName(file);
  if (held === "move") return name ? t("runtimeConfig.moveModelUnlisted", { model: name }) : t("runtimeConfig.moveModelUnknown");
  return name ? t("runtimeConfig.modelUnlisted", { model: name }) : t("runtimeConfig.modelUnknown");
}

/** Engine defaults for a conversation: the running model when the catalogue lists
    it, else "" (no model); the observed effort when it is in that model's scale,
    else the scale's lowest tier. */
export function defaults(file: FileEntry): RuntimeDraft {
  const engine = file.engine as RuntimeProfileEngine;
  const model = listedModelId(file);
  const efforts = effortScale(engine, model) ?? [];
  /* The transcript shows a mode nobody chose here: the choice this draft starts from is an ordinary level. */
  const effort = acceptsEffort(engine, model, file.effort ?? "") ? file.effort!
    : !file.effort && file.turnEffort === PERSISTENT_EFFORT && efforts.length ? effortAfterPersistent(efforts) : efforts[0]!;
  return { model, effort, ...modeField(effort, file.effortBeforePersistent), fast: file.serviceTier ? !["default", "standard"].includes(file.serviceTier) : file.fast ?? false, ...tierField(file.serviceTier) };
}

/** The live-tmux persisted draft (full), or the conversation's defaults. */
export function readDraft(file: FileEntry): RuntimeDraft {
  const fallback = defaults(file);
  try {
    const value = JSON.parse(localStorage.getItem(storageKey(file)) ?? "null") as Partial<RuntimeDraft> | null;
    if (!value) return fallback;
    const engine = file.engine as RuntimeProfileEngine;
    const model = isSelectableDraftModel(engine, value.model) ? value.model : fallback.model;
    return {
      model,
      ...storedEffort(engine, model, value, file, fallback),
      fast: engine === "codex" && typeof value.fast === "boolean" ? value.fast : fallback.fast,
      ...tierField(storedServiceTier(engine, value, fallback)),
    };
  } catch {
    return fallback;
  }
}

/** A stored draft's tier: its own, else the conversation's while the stored speed
    still agrees with it, since a draft written before tiers existed names none. */
function storedServiceTier(engine: string, value: Partial<RuntimeDraft> | null, fallback: RuntimeDraft): string | null {
  if (engine !== "codex") return null;
  if (typeof value?.serviceTier === "string") return value.serviceTier;
  return typeof value?.fast !== "boolean" || value.fast === fallback.fast ? fallback.serviceTier ?? null : null;
}

/** The persisted resume profile for a conversation, or its defaults — for
    *display* only (the picker always needs a concrete model/effort to show). */
export function readResumeDraft(file: FileEntry): RuntimeDraft {
  return savedResumeProfile(file) ?? defaults(file);
}

/**
 * The *explicitly saved* resume profile, or `null` when the user never applied
 * one. This is the send-path source of truth (issue #241 finding 4): a display
 * default must never become a silent model/effort override on resume, because
 * `defaults()` synthesizes a first-catalog model even for unknown legacy models.
 */
export function savedResumeProfile(file: FileEntry): RuntimeDraft | null {
  return readConcreteProfile(file, resumeKey(file));
}

function readConcreteProfile(file: FileEntry, key: string): RuntimeDraft | null {
  const fallback = defaults(file);
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null") as Partial<RuntimeDraft> | null;
    if (!value) return null;
    const engine = file.engine as RuntimeProfileEngine;
    const model = isSelectableDraftModel(engine, value.model) ? value.model : fallback.model;
    return {
      model,
      ...storedEffort(engine, model, value, file, fallback),
      fast: engine === "codex" && typeof value.fast === "boolean" ? value.fast : fallback.fast,
      ...tierField(storedServiceTier(engine, value, fallback)),
    };
  } catch {
    return null;
  }
}

/** The sparse auto-apply profile (only explicitly-selected fields), or null. */
export function readProfile(file: FileEntry): RuntimeProfile | null {
  try {
    const value = JSON.parse(localStorage.getItem(profileKey(file)) ?? "null") as RuntimeProfile | null;
    if (!value || typeof value !== "object") return null;
    const engine = file.engine as RuntimeProfileEngine;
    const profile: RuntimeProfile = {};
    if (isSelectableDraftModel(engine, value.model)) profile.model = value.model;
    if (typeof value.effort === "string" && acceptsEffort(engine, profile.model ?? readModelFor(file, value), value.effort)) profile.effort = value.effort;
    if (engine === "codex" && typeof value.fast === "boolean") profile.fast = value.fast;
    return Object.keys(profile).length ? profile : null;
  } catch {
    return null;
  }
}

function readModelFor(file: FileEntry, value: RuntimeProfile): string {
  const engine = file.engine as RuntimeProfileEngine;
  return isSelectableDraftModel(engine, value.model) ? value.model : defaults(file).model;
}

/** Merge and persist explicitly-selected fields into the sparse profile.
    Writing only the chosen keys preserves finding 4 (a display default is never
    persisted); a model change clamps a now-out-of-scale effort. */
export function writeProfile(file: FileEntry, patch: RuntimeProfile): RuntimeProfile {
  const current = readProfile(file) ?? {};
  const next: RuntimeProfile = { ...current, ...patch };
  const engine = file.engine as RuntimeProfileEngine;
  if (patch.model !== undefined && next.effort !== undefined) {
    next.effort = clampEffortToScale(engine, next.model, next.effort) ?? next.effort;
  }
  if (engine !== "codex") delete next.fast;
  try {
    localStorage.setItem(profileKey(file), JSON.stringify(next));
  } catch { /* quota/opaque-origin: the in-memory selection still rides the send */ }
  return next;
}

/** Merge and persist a selection into the *resume* profile (issue #241 §4):
    unlike the sparse `:profile`, the resume key stores a concrete draft (what
    `savedResumeProfile` reads and `resumeProfileBody` rides on the spawn), so
    the first explicit selection materializes the current display draft and
    edits it — auto-apply IS the save (issue #390 §5). */
export function writeResumeProfile(file: FileEntry, patch: RuntimeProfile): RuntimeDraft {
  const engine = file.engine as RuntimeProfileEngine;
  const current = savedResumeProfile(file) ?? defaults(file);
  let next: RuntimeDraft = { ...current, ...patch, effort: current.effort };
  next = draftWithEffort(next, patch.effort ?? current.effort);
  if (patch.model !== undefined) next = draftWithEffort(next, clampEffortToScale(engine, next.model, next.effort) ?? next.effort);
  if (engine !== "codex") next.fast = false;
  /* A speed choice replaces the tier along with `fast`; the tier names only what `fast` cannot. */
  if (patch.fast !== undefined) next.serviceTier = (patch as Partial<RuntimeDraft>).serviceTier ?? null;
  if (engine !== "codex" || !next.serviceTier) delete next.serviceTier;
  try {
    localStorage.setItem(resumeKey(file), JSON.stringify(next));
  } catch { /* quota/opaque-origin: the in-memory selection still rides the send */ }
  return next;
}

/** Forget the choice saved for the next resume: a conversation that runs on it, or on a
    choice made after it, must not be put back on it when it is resumed again. */
export function dropResumeSelection(file: FileEntry): void {
  try { localStorage.removeItem(resumeKey(file)); } catch { /* opaque origin: nothing was stored */ }
}

/** Whether a live conversation already runs on the choice saved for its resume. */
export function resumeSelectionApplied(file: FileEntry): boolean {
  const saved = savedResumeProfile(file);
  if (!saved) return false;
  const own = defaults(file);
  return saved.model === own.model && saved.effort === file.effort && (file.engine !== "codex" || saved.fast === own.fast);
}

/** Forget the stored draft and sparse profile: a structured face that shows the
    observed runtime must not leave an older selection riding the next send. */
export function dropStoredSelection(file: FileEntry): void {
  try {
    localStorage.removeItem(storageKey(file));
    localStorage.removeItem(profileKey(file));
  } catch { /* opaque origin: nothing was stored */ }
}

/** The concrete profile the next message resolves to: the user's persisted
    selection where present, otherwise the observed/boot runtime, otherwise
    engine defaults (issue #390 §3.1 "the face is the truth about the next
    message"). */
export function effectiveProfile(file: FileEntry): RuntimeDraft {
  const base = defaults(file);
  const profile = readProfile(file);
  if (!profile) return base;
  const engine = file.engine as RuntimeProfileEngine;
  const model = profile.model ?? base.model;
  const effort = profile.effort && acceptsEffort(engine, model, profile.effort)
    ? profile.effort
    : clampEffortToScale(engine, model, profile.effort ?? base.effort) ?? base.effort;
  const fast = engine === "codex" ? profile.fast ?? base.fast : false;
  return { model, effort, ...modeField(effort, base.effort === PERSISTENT_EFFORT ? base.effortBeforePersistent : base.effort), fast, ...tierField(fast === base.fast ? base.serviceTier : null) };
}

/** The subset of a concrete draft to ride a structured send as `runtime`: only
    the fields the user explicitly selected (from the sparse profile), so an
    unselected display default never overrides the host's own runtime. */
export function sendRuntimeFrom(file: FileEntry): RuntimeProfile | undefined {
  const profile = readProfile(file);
  if (!profile) return undefined;
  const engine = file.engine as RuntimeProfileEngine;
  const runtime: RuntimeProfile = {};
  if (profile.model) runtime.model = profile.model;
  if (profile.effort) runtime.effort = profile.effort;
  /* A per-turn `fast` is priority: on a thread running a named tier beyond it
     (ultrafast) it would slow every turn down to Fast. */
  if (engine === "codex" && typeof profile.fast === "boolean" && profile.fast !== (file.fast ?? null)
    && !(profile.fast && namedServiceTier(file.serviceTier))) runtime.fast = profile.fast;
  return Object.keys(runtime).length ? runtime : undefined;
}

/** Move the `:profile` record across a conversation identity rotation, mirroring
    the composer draft's `adoptComposerState`: a provisional→canonical id swap
    (or a migration path flap) must carry the selection along, or a poll that
    fills in the canonical id would silently drop the user's chosen runtime.
    `:phase` rides too — a live-tmux reconfigure that is pending/confirming when
    the identity rotates must keep converging under the canonical id. */
export function adoptRuntimeProfile(fromIdentity: string, toIdentity: string): void {
  if (!fromIdentity || fromIdentity === toIdentity) return;
  try {
    for (const suffix of [":profile", ":resume", ":phase", ":phase:operation", ":phase:rollback", ""]) {
      const legacy = localStorage.getItem(`llvAgentRuntime:${fromIdentity}${suffix}`);
      if (legacy === null) continue;
      if (localStorage.getItem(`llvAgentRuntime:${toIdentity}${suffix}`) === null) {
        localStorage.setItem(`llvAgentRuntime:${toIdentity}${suffix}`, legacy);
      }
      localStorage.removeItem(`llvAgentRuntime:${fromIdentity}${suffix}`);
    }
  } catch { /* quota/opaque-origin: the in-memory selection still rides the send */ }
}
