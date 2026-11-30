import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { statePath } from "@/lib/configDir";
import { modelDisplayName, registerClaudeModelCatalog, type ClaudeDiscoveredModel } from "./models";

/**
 * The Claude models each account may run, as the installed Claude Code reports
 * them. Its stream-json `initialize` answer carries a `models` list: the rows
 * of its own `/model` menu, for that account's plan and organization. Every
 * structured Claude launch already sends `initialize`, so the list is kept
 * from there; an account no launch has reported yet is asked once with an
 * `initialize`-only call, which starts no conversation and sends no prompt.
 */

export interface ClaudeModelCatalog {
  /** The account's Claude config directory (`CLAUDE_CONFIG_DIR`). */
  home: string;
  capturedAt: string;
  models: ClaudeDiscoveredModel[];
  /** The models a provider account's endpoint lists (`GET /v1/models`). */
  provider?: true;
}

interface StoredCatalogs { version: 1; catalogs: Record<string, ClaudeModelCatalog> }

const STORE_FILE = "claude-model-catalogs.json";
/* A catalogue older than this is read again in the background. */
export const CLAUDE_MODEL_CATALOG_STALE_MS = 6 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 20_000;
/* `--model` values the CLI lists: aliases (`opus`), ids (`claude-fable-5-2`),
   and the 1M-context form (`claude-fable-5-2[1m]`). */
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,119}(?:\[1m\])?$/i;

/* A provider model id as the account form admits one: printable, untrimmed
   whitespace-free, at most 128 characters, no backslash. */
function providerModelId(id: string): boolean {
  return id.length > 0 && id.length <= 128 && id.trim() === id && !/[\u0000-\u001f\u007f\\]/.test(id);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown, max: number): string {
  return typeof value === "string" && value.trim() && value.trim().length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() : "";
}

/** The rows of an `initialize` answer's `models` list. `default` is left out:
    it names whatever the account's default is, which a launch that names no
    model already runs. Unknown shapes give an empty list. Pure. */
export function claudeModelsFromInitialize(models: unknown): ClaudeDiscoveredModel[] {
  if (!Array.isArray(models)) return [];
  const rows = new Map<string, ClaudeDiscoveredModel>();
  for (const raw of models) {
    const item = record(raw);
    const id = text(item?.value, 128);
    if (!id || id === "default" || !MODEL_ID.test(id) || rows.has(id)) continue;
    /* The name of the release the row runs. The `/model` menu's description
       leads with it ("Opus 5.5 · Best for …"); a launch's answer describes the
       row by its use alone ("For complex work and everyday tasks"), so the
       resolved release id names it then. The display name is the family. */
    const resolved = text(item?.resolvedModel, 128);
    const release = text(item?.description, 400).split(" · ")[0]?.trim() ?? "";
    const named = /^(?:Claude\s+)?[A-Z][a-z]+ \d+(?:\.\d+)?$/.test(release) ? release.replace(/^Claude\s+/, "") : "";
    const releaseId = resolved.replace(/-20\d{6}$/, "");
    const fromRelease = releaseId && modelDisplayName("claude", releaseId) !== releaseId ? modelDisplayName("claude", releaseId) : "";
    const name = named || fromRelease || text(item?.displayName, 40) || id;
    rows.set(id, { id, label: /\[1m\]$/i.test(id) ? `${name} (1M)` : name, shortLabel: name, ...(resolved && MODEL_ID.test(resolved) ? { resolved } : {}) });
  }
  return [...rows.values()];
}

function readStore(): StoredCatalogs {
  try {
    const value = JSON.parse(fs.readFileSync(statePath(STORE_FILE), "utf8")) as Partial<StoredCatalogs>;
    if (value.version !== 1 || !record(value.catalogs)) return { version: 1, catalogs: {} };
    const catalogs: Record<string, ClaudeModelCatalog> = {};
    for (const [home, raw] of Object.entries(value.catalogs as Record<string, unknown>)) {
      const item = record(raw);
      if (!item || typeof item.capturedAt !== "string" || !Array.isArray(item.models)) continue;
      /* A provider endpoint names its models its own way (`vendor/model:tag`). */
      const valid = item.provider === true ? providerModelId : (id: string) => MODEL_ID.test(id);
      const models = (item.models as unknown[]).flatMap((model): ClaudeDiscoveredModel[] => {
        const row = record(model);
        return row && typeof row.id === "string" && valid(row.id) && typeof row.label === "string" && typeof row.shortLabel === "string"
          ? [{ id: row.id, label: row.label, shortLabel: row.shortLabel, ...(typeof row.resolved === "string" && MODEL_ID.test(row.resolved) ? { resolved: row.resolved } : {}) }] : [];
      });
      if (models.length) catalogs[home] = { home, capturedAt: item.capturedAt, models, ...(item.provider === true ? { provider: true as const } : {}) };
    }
    return { version: 1, catalogs };
  } catch { return { version: 1, catalogs: {} }; }
}

function writeStore(store: StoredCatalogs): void {
  const file = statePath(STORE_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(store)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

/** Every account's models in one list, the most recently reported first. The
    Viewer admits a launch on any of them; the CLI stays the final arbiter. */
function unionOf(store: StoredCatalogs): ClaudeDiscoveredModel[] {
  const ordered = Object.values(store.catalogs).sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
  return [...new Map(ordered.flatMap((catalog) => catalog.models).map((model) => [model.id, model])).values()];
}

/** Install the stored catalogues into this process's model registry. */
export function registerStoredClaudeModelCatalogs(): void {
  registerClaudeModelCatalog(unionOf(readStore()));
}

/* Claude Code answers `initialize` differently in the two places it is asked:
   the bare probe gets its `/model` menu, a launch under the Viewer's spawn
   settings gets a longer list without the 1M rows. Each is kept on its own,
   so neither replaces a row the other made launchable. */
export type ClaudeCatalogSource = "probe" | "launch";
const catalogKey = (home: string, source: ClaudeCatalogSource) => source === "launch" ? `launch:${home}` : home;

/** Keep the models an `initialize` answer lists for the account at `home`.
    An answer with no usable rows changes nothing. */
export function recordClaudeModelCatalog(home: string, models: unknown, now = new Date(), source: ClaudeCatalogSource = "probe"): ClaudeModelCatalog | null {
  const rows = claudeModelsFromInitialize(models);
  if (!rows.length) return null;
  const store = readStore();
  const catalog = { home, capturedAt: now.toISOString(), models: rows };
  const next = { version: 1 as const, catalogs: { ...store.catalogs, [catalogKey(home, source)]: catalog } };
  writeStore(next);
  registerClaudeModelCatalog(unionOf(next));
  return catalog;
}

/** {@link recordClaudeModelCatalog} for a launch path: a failure to keep the
    list never fails the launch. */
export function recordClaudeModelCatalogQuietly(home: string, models: unknown): void {
  try { recordClaudeModelCatalog(home, models, new Date(), "launch"); }
  catch { /* the pickers keep the last list they had */ }
}

export function storedClaudeModelCatalog(home: string, source: ClaudeCatalogSource = "probe"): ClaudeModelCatalog | null {
  return readStore().catalogs[catalogKey(home, source)] ?? null;
}

/** Where a provider account's model list waits for its launcher
    (`bin/claude-provider-launch.mjs`), which admits `--model` from it. */
export const PROVIDER_MODELS_FILE = ".provider-models";

type ProviderModelConfig = { model: string; smallFastModel: string | null };

/** Keep the models a provider account's endpoint lists, its configured models
    first. They are offered in the pickers for that account and launch as
    themselves. */
export function recordClaudeProviderModels(home: string, config: ProviderModelConfig, ids: readonly string[], now = new Date()): ClaudeModelCatalog {
  const ordered = [...new Set([config.model, ...(config.smallFastModel ? [config.smallFastModel] : []), ...ids])].filter(providerModelId);
  const catalog: ClaudeModelCatalog = { home, capturedAt: now.toISOString(), provider: true, models: ordered.map((id) => ({ id, label: id, shortLabel: id })) };
  const target = path.join(home, PROVIDER_MODELS_FILE);
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(ordered), { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, target);
  } finally { fs.rmSync(temporary, { force: true }); }
  const store = readStore();
  const next = { version: 1 as const, catalogs: { ...store.catalogs, [home]: catalog } };
  writeStore(next);
  registerClaudeModelCatalog(unionOf(next));
  return catalog;
}

/** The model a provider account launches for `requested`: a model its endpoint
    listed runs as itself; `haiku` names its small model; anything else (a
    Claude alias the endpoint does not serve) runs its configured model. */
export function claudeProviderLaunchModel(home: string, config: ProviderModelConfig, requested: string | null | undefined): string {
  const wanted = requested?.trim() ?? "";
  if (wanted && (wanted === config.model || wanted === config.smallFastModel)) return wanted;
  const stored = wanted ? storedClaudeModelCatalog(home) : null;
  if (stored?.provider && stored.models.some((model) => model.id === wanted)) return wanted;
  return wanted === "haiku" && config.smallFastModel ? config.smallFastModel : config.model;
}

/** A provider account's catalogue for a picker: the stored one, read again
    from its endpoint once stale or when none is stored. A failed read keeps
    the stored list, or offers the configured models alone. */
export async function claudeProviderCatalogFor(
  home: string,
  config: ProviderModelConfig,
  list: () => Promise<string[] | null>,
  now = Date.now(),
): Promise<ClaudeModelCatalog> {
  const stored = storedClaudeModelCatalog(home);
  if (stored?.provider && now - Date.parse(stored.capturedAt) <= CLAUDE_MODEL_CATALOG_STALE_MS
    && stored.models[0]?.id === config.model) return stored;
  try {
    const ids = await list();
    return recordClaudeProviderModels(home, config, ids ?? []);
  } catch {
    if (stored?.provider) return stored;
    return recordClaudeProviderModels(home, config, []);
  }
}

export interface ClaudeModelProbeOptions {
  binary?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/** Ask the installed Claude Code for its model list with one `initialize`
    request, then stop it. No prompt is sent and no session is kept. */
export function probeClaudeModels(options: ClaudeModelProbeOptions): Promise<unknown> {
  const binary = options.binary ?? process.env.LLV_CLAUDE_BINARY ?? "claude";
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "delegatus-claude-models-"));
  const requestId = `models-${process.pid}-${Date.now()}`;
  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    let buffered = "";
    const child = spawn(binary, [
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--no-session-persistence", "--strict-mcp-config",
    /* Its own process group, so a stop reaches what the CLI started too. */
    ], { cwd, env: options.env, stdio: ["pipe", "pipe", "ignore"], detached: true });
    const finish = (error: Error | null, models?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch { /* already closed */ }
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* the group is gone */ }
      }
      fs.rmSync(cwd, { recursive: true, force: true });
      if (error) reject(error); else resolve(models);
    };
    const timer = setTimeout(() => finish(new Error("Claude model list timed out")), options.timeoutMs ?? PROBE_TIMEOUT_MS);
    child.on("error", () => finish(new Error("Claude Code could not start")));
    child.stdin.on("error", () => { /* the child closed first; `close` reports it */ });
    child.on("close", () => finish(new Error("Claude Code closed before it listed its models")));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffered += chunk;
      if (buffered.length > 4 * 1024 * 1024) return finish(new Error("Claude model list is too large"));
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        let frame: Record<string, unknown> | null = null;
        try { frame = record(JSON.parse(line)); } catch { continue; }
        const response = record(frame?.response);
        if (frame?.type !== "control_response" || response?.request_id !== requestId) continue;
        if (response.subtype === "error") return finish(new Error("Claude Code refused the model list request"));
        return finish(null, record(response.response)?.models);
      }
    });
    child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "initialize" } })}\n`);
  });
}

const inFlight = new Map<string, Promise<ClaudeModelCatalog | null>>();

/** Read the account's list from Claude Code and keep it. One read per account
    runs at a time; a failed read keeps the stored list. */
export function refreshClaudeModelCatalog(home: string, env: NodeJS.ProcessEnv, probe = probeClaudeModels): Promise<ClaudeModelCatalog | null> {
  const running = inFlight.get(home);
  if (running) return running;
  const next = probe({ env })
    .then((models) => recordClaudeModelCatalog(home, models))
    .catch(() => null)
    .finally(() => inFlight.delete(home));
  inFlight.set(home, next);
  return next;
}

/** The account's catalogue for a picker: the stored one, read again in the
    background once stale, or read now (bounded) when none is stored yet. */
export async function claudeModelCatalogFor(
  home: string,
  env: NodeJS.ProcessEnv,
  options: { now?: number; probe?: typeof probeClaudeModels } = {},
): Promise<ClaudeModelCatalog | null> {
  const stored = storedClaudeModelCatalog(home);
  const now = options.now ?? Date.now();
  /* A list kept before alias rows carried their release cannot tell which
     API models it already runs: read it again now. */
  const aliasWithoutRelease = stored?.models.some((model) => !/\d/.test(model.id) && !model.resolved) ?? false;
  if (stored && !aliasWithoutRelease) {
    if (now - Date.parse(stored.capturedAt) > CLAUDE_MODEL_CATALOG_STALE_MS) void refreshClaudeModelCatalog(home, env, options.probe);
    return stored;
  }
  return (await refreshClaudeModelCatalog(home, env, options.probe)) ?? stored;
}

/*
 * The account's full model list from Anthropic (`GET /v1/models`), read only
 * while the operator allows direct subscription API calls. Claude Code's own
 * menu leaves out models the account can run (Mythos); this list names them.
 * The request carries the subscription OAuth token, sends no conversation
 * text and spends no tokens.
 */
const MODELS_URL = "https://api.anthropic.com/v1/models?limit=1000";
const apiKey = (home: string) => `api:${home}`;

/** The rows of a `GET /v1/models` answer, newest first as Anthropic orders
    them, named without the "Claude" prefix ("Mythos 5.2"). Pure. */
export function claudeModelsFromApi(body: unknown): ClaudeDiscoveredModel[] {
  const data = record(body)?.data;
  if (!Array.isArray(data)) return [];
  const rows = new Map<string, ClaudeDiscoveredModel>();
  for (const raw of data) {
    const item = record(raw);
    const id = text(item?.id, 128);
    if (!id || !MODEL_ID.test(id) || rows.has(id) || record(item)?.type !== "model") continue;
    const name = text(item?.display_name, 60).replace(/^Claude\s+/i, "") || id;
    rows.set(id, { id, label: name, shortLabel: name });
  }
  return [...rows.values()];
}

/** Claude Code's rows first, then the API's models the CLI rows do not
    already run: the newest release of each family, then the older ones. A
    1M-context row stands for its own context only, so the plain release still
    gets a row. Pure. */
export function mergeClaudeModelLists(cli: readonly ClaudeDiscoveredModel[], api: readonly ClaudeDiscoveredModel[]): ClaudeDiscoveredModel[] {
  const covered = new Set(cli.flatMap((row) => [row.id, ...(row.resolved && !/\[1m\]$/i.test(row.id) ? [row.resolved] : [])]));
  const extra = api.filter((row) => !covered.has(row.id));
  const family = (id: string) => /^claude-([a-z]+)-/.exec(id)?.[1] ?? id;
  /* A family whose current release the CLI already offers has no newer row to add. */
  const seen = new Set([...covered].map(family));
  const newest: ClaudeDiscoveredModel[] = [];
  const older: ClaudeDiscoveredModel[] = [];
  for (const row of extra) {
    if (seen.has(family(row.id))) older.push(row);
    else { seen.add(family(row.id)); newest.push(row); }
  }
  return [...cli, ...newest, ...older];
}

export function storedClaudeApiModels(home: string): ClaudeModelCatalog | null {
  return readStore().catalogs[apiKey(home)] ?? null;
}

function recordClaudeApiModels(home: string, models: ClaudeDiscoveredModel[], now = new Date()): ClaudeModelCatalog | null {
  if (!models.length) return null;
  const store = readStore();
  const catalog = { home, capturedAt: now.toISOString(), models };
  const next = { version: 1 as const, catalogs: { ...store.catalogs, [apiKey(home)]: catalog } };
  writeStore(next);
  registerClaudeModelCatalog(unionOf(next));
  return catalog;
}

const apiInFlight = new Map<string, Promise<ClaudeModelCatalog | null>>();

/** The account's `/v1/models` list for a picker: the stored one, read again
    once stale, or read now when none is stored. The token is read only
    when a read goes out; a refused or failed read keeps the stored list.
    The caller checks the operator's consent first. */
export async function claudeApiModelsFor(
  home: string,
  readOauthToken: () => string | null,
  options: { now?: number; fetch?: typeof fetch } = {},
): Promise<ClaudeModelCatalog | null> {
  const stored = storedClaudeApiModels(home);
  if (stored && (options.now ?? Date.now()) - Date.parse(stored.capturedAt) <= CLAUDE_MODEL_CATALOG_STALE_MS) return stored;
  const running = apiInFlight.get(home);
  if (running) return running;
  const next = (async () => {
    const oauthToken = readOauthToken();
    if (!oauthToken) return stored;
    const response = await (options.fetch ?? fetch)(MODELS_URL, {
      redirect: "error",
      headers: { authorization: "Bearer " + oauthToken, "anthropic-beta": "oauth-2025-04-20", "anthropic-version": "2023-06-01" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return stored;
    return recordClaudeApiModels(home, claudeModelsFromApi(await response.json())) ?? stored;
  })().catch(() => stored).finally(() => apiInFlight.delete(home));
  apiInFlight.set(home, next);
  return next;
}
