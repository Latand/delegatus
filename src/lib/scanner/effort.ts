import { yieldToRuntime } from "@/lib/cooperative";
import type { FileEntry } from "../types";
import { agentRegistry, RegistryReadError } from "../agent/registry";
import { headRecordsResult, tailRecordsResult } from "./activity";
import { observedEffortChoice as effortUnlessMode } from "../agent/efforts";
import { globalCache } from "./caches";
import { knownCodexTurn, windowCodexTurn } from "./codexTurnMode";
import { codexTurnEffort, recordValue, recordsValue, stringValue } from "./json";
import { readArgv } from "./process";

const effortCache = globalCache<[number, number, string | null]>("effort");

/** Union of all three CLI scales: codex minimal…ultra, claude low…max, and
    OpenClaw's `--thinking`, which adds `off` at the bottom and `adaptive` —
    a request to let the model choose, which is a recorded setting rather than
    a rung on the ladder. Codex's persistent mode is recorded the same way. Copilot adds `none` at the bottom of its own ladder. */
const TIERS = new Set(["none", "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "adaptive", "persistent"]);

function normalizeEffort(value: string | null | undefined): string | null {
  const tier = value?.trim().toLowerCase() ?? "";
  return TIERS.has(tier) ? tier : null;
}

function pickEffort(entry: FileEntry, obj: Record<string, unknown>): string | null {
  if (entry.root === "codex-sessions" && obj.type === "turn_context") {
    return codexTurnEffort(obj);
  }
  if (entry.root === "copilot-sessions" && (obj.type === "session.start" || obj.type === "session.model_change")) {
    return stringValue(recordValue(obj.data)?.reasoningEffort);
  }
  if (entry.root === "antigravity-sessions" && (obj.type === "session.start" || obj.type === "session.resume" || obj.type === "session.model_change")) {
    const data = recordValue(obj.data);
    return stringValue(data?.effort) ?? stringValue(data?.reasoningEffort);
  }
  if (entry.root === "openclaw-sessions" && obj.type === "thinking_level_change") {
    return stringValue(obj.thinkingLevel);
  }
  if (entry.root === "claude-projects" && obj.type === "assistant") {
    const message = recordValue(obj.message);
    const content = recordsValue(message?.content);
    if (content.some((item) => stringValue(item.type) === "thinking")) return "high";
  }
  return null;
}

/** Live-process argv: codex `-c model_reasoning_effort=X`, claude `--effort X`.
    Claude JSONL can still prove thinking use through assistant content blocks. */
function argvEffort(entry: FileEntry): string | null {
  if (entry.pid === null) return null;
  const argv = readArgv(entry.pid);
  for (let i = 0; i < argv.length - 1; i++) {
    if (entry.engine === "codex" && (argv[i] === "-c" || argv[i] === "--config")) {
      const match = argv[i + 1].match(/^model_reasoning_effort\s*=\s*"?([a-z]+)"?$/i);
      if (match) return match[1];
    }
    if (entry.engine === "claude" && argv[i] === "--effort") return argv[i + 1];
  }
  return null;
}

/**
 * Reasoning-effort tier of a transcript entry, or null when undetectable.
 * Codex uses turn_context. Claude uses explicit argv first, then JSONL thinking
 * blocks as a transcript-backed fallback.
 */
export function entryEffort(entry: FileEntry): string | null {
  return entryEffortResult(entry).value;
}

export interface EntryEffortResult {
  value: string | null;
  complete: boolean;
}

export function entryEffortResult(entry: FileEntry): EntryEffortResult {
  if (
    (entry.root !== "claude-projects" && entry.root !== "codex-sessions" && entry.root !== "openclaw-sessions" && entry.root !== "copilot-sessions" && entry.root !== "antigravity-sessions")
    || !entry.path.endsWith(".jsonl")
  ) {
    return { value: null, complete: true };
  }
  const argv = normalizeEffort(argvEffort(entry));
  if (entry.root === "claude-projects" && argv) return { value: argv, complete: true };
  const mtimeMs = entry.mtime * 1000;
  const codex = entry.root === "codex-sessions";
  /* The last turn's own effort, when a read past the window found it. It is what ran, also in
     a turn that ended; whether it may be taken over is asked where it would be. */
  const found = codex ? normalizeEffort(knownCodexTurn(entry.path, entry.size)?.effort) : null;
  if (found) return { value: found, complete: true };
  const cached = effortCache.get(entry.path);
  if (cached?.[0] === entry.size && cached[1] === mtimeMs) return { value: cached[2] ?? argv, complete: true };
  let effort: string | null = null;
  const tail = tailRecordsResult(entry.path, entry.size, mtimeMs);
  let complete = tail.complete;
  const turn = codex ? windowCodexTurn(tail.records, tail.prefixTruncated) : null;
  effort = normalizeEffort(turn?.effort);
  /* A level read from an earlier turn is a fair guess at the last one. Persistent mode is not. */
  if (!effort) for (const obj of tail.records.reverse()) {
    effort = effortUnlessMode(normalizeEffort(pickEffort(entry, obj)));
    if (effort) break;
  }
  if (!effort) {
    const head = headRecordsResult(entry.path, entry.size, mtimeMs);
    complete &&= head.complete;
    for (const obj of head.records) {
      effort = effortUnlessMode(normalizeEffort(pickEffort(entry, obj)));
      if (effort) break;
    }
  }
  // A guess is not kept: the read that finds the turn may still be under way.
  if (complete && (!codex || turn?.resolved || !tail.prefixTruncated)) effortCache.set(entry.path, [entry.size, mtimeMs, effort]);
  return { value: effort ?? argv, complete };
}

const serviceTierCache = globalCache<[number, number, string | null]>("serviceTier-v2");
function normalizeServiceTier(value: unknown): string | null {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(value)) return null;
  return value === "standard" ? "default" : value;
}

/** Codex thread settings survive structured starts, later turns and stopped sessions. */
export function entryServiceTier(entry: FileEntry, durableTiers?: ReadonlyMap<string, string | null>): string | null {
  return entryServiceTierResult(entry, durableTiers).value;
}

export function entryServiceTierResult(entry: Pick<FileEntry, "engine" | "pid" | "path" | "mtime" | "size">,
  durableTiers?: ReadonlyMap<string, string | null>): { value: string | null; source: "native" | "profile" | null } {
  const profile = () => { const value = durableServiceTier(entry, durableTiers); return { value, source: value === null ? null : "profile" as const }; };
  if (entry.engine !== "codex") return { value: null, source: null };
  const argv = entry.pid === null ? [] : readArgv(entry.pid);
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] !== "-c" && argv[i] !== "--config") continue;
    const match = argv[i + 1].match(/^service_tier\s*=\s*"?([a-z][a-z0-9_-]{0,31})"?$/);
    if (match) return { value: normalizeServiceTier(match[1]), source: "native" };
  }
  const mtimeMs = entry.mtime * 1000;
  const cached = serviceTierCache.get(entry.path);
  if (cached?.[0] === entry.size && cached[1] === mtimeMs) return cached[2] ? { value: cached[2], source: "native" } : profile();
  const pick = (records: Record<string, unknown>[]) => {
    for (const record of [...records].reverse()) {
      const payload = recordValue(record.payload);
      if (record.type !== "event_msg" || payload?.type !== "thread_settings_applied") continue;
      const tier = normalizeServiceTier(recordValue(payload.thread_settings)?.service_tier);
      if (tier) return tier;
    }
    return null;
  };
  const tail = tailRecordsResult(entry.path, entry.size, mtimeMs);
  // An older head setting may have been overridden beyond both read windows.
  // When the tail cannot answer, use the durable profile rather than an old head setting.
  const tier = pick(tail.records);
  if (tail.complete) serviceTierCache.set(entry.path, [entry.size, mtimeMs, tier]);
  return tier ? { value: tier, source: "native" } : profile();
}

/** Resolve only the scanner's current paths, with bounded synchronous slices.
 * No archived receipt census is needed to answer a missing tier. */
export async function durableServiceTierIndexForPaths(paths: readonly string[], registry = agentRegistry()): Promise<ReadonlyMap<string, string | null>> {
  const tiers = new Map<string, string | null>();
  for (let offset = 0; offset < paths.length; offset += 16) {
    for (const pathname of paths.slice(offset, offset + 16)) {
      try {
        const profile = registry.launchProfileForPath(pathname);
        tiers.set(pathname, profile ? normalizeServiceTier(profile.serviceTier)
          ?? (profile.fast === true ? "priority" : profile.fast === false ? "default" : null) : null);
      } catch (error) { if (!(error instanceof RegistryReadError)) throw error; }
    }
    if (offset + 16 < paths.length) await yieldToRuntime();
  }
  return tiers;
}

function durableServiceTier(entry: Pick<FileEntry, "path">, tiers?: ReadonlyMap<string, string | null>): string | null {
  if (tiers) return tiers.get(entry.path) ?? null;
  try {
    const profile = agentRegistry().launchProfileForPath(entry.path);
    return normalizeServiceTier(profile?.serviceTier)
      ?? (profile?.fast === true ? "priority" : profile?.fast === false ? "default" : null);
  } catch (error) {
    if (error instanceof RegistryReadError) return null;
    throw error;
  }
}
