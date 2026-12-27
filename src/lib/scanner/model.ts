import path from "node:path";

import type { FileEntry } from "../types";
import { headRecordsResult, tailRecordsResult } from "./activity";
import { globalCache } from "./caches";
import { readJson, recordValue, stringValue } from "./json";
import { openclawProviderAssistant } from "./openclawNative";

export interface EntryModels {
  display: string | null;
  launch: string | null;
}

export interface EntryModelsResult {
  value: EntryModels;
  complete: boolean;
}

const modelCache = globalCache<[number, number, EntryModels]>("model");

function shortModel(value: string | null): string | null {
  if (!value) return null;
  return value.trim().replace(/^claude-/, "").replace(/-20\d{6}$/, "");
}

function pickModel(entry: FileEntry, obj: Record<string, unknown>): string | null {
  if (entry.root === "codex-sessions") {
    if (obj.type === "turn_context" || obj.type === "session_meta") {
      return stringValue(recordValue(obj.payload)?.model);
    }
  } else if (entry.root === "openclaw-sessions") {
    /* Only a record a real provider served may name the displayed model. The
       synthetic assistant records OpenClaw writes for itself carry model labels
       no provider ever ran, and they are appended often enough to become the
       newest assistant record in an ordinary session. */
    return stringValue(openclawProviderAssistant(obj)?.model);
  } else if (entry.root === "copilot-sessions") {
    /* `selectedModel` on start/resume, then the newest model change or the
       model an assistant message names. */
    const data = recordValue(obj.data);
    if (obj.type === "session.auto_mode_resolved") return stringValue(data?.chosenModel);
    if (obj.type === "session.model_change") return stringValue(data?.newModel);
    if (obj.type === "assistant.message") return stringValue(data?.model);
    if (obj.type === "session.start" || obj.type === "session.resume") return stringValue(data?.selectedModel);
  } else if (entry.root === "antigravity-sessions") {
    const data = recordValue(obj.data);
    if (obj.type === "session.model_change") return stringValue(data?.model) ?? stringValue(data?.newModel) ?? stringValue(data?.baseModel);
    if (obj.type === "assistant.message") return stringValue(data?.model);
    if (obj.type === "session.start" || obj.type === "session.resume") {
      return stringValue(data?.model) ?? stringValue(data?.baseModel) ?? stringValue(data?.selectedModel);
    }
  } else if (obj.type === "assistant") {
    const model = stringValue(recordValue(obj.message)?.model);
    if (model && model !== "<synthetic>") return model;
  }
  return null;
}

/** `tailOnly` answers from the tail window alone and never opens the head. */
export function entryModelsResult(entry: FileEntry, tailOnly = false): EntryModelsResult {
  if (entry.root === "claude-projects" && entry.path.includes(path.sep + "subagents" + path.sep)) {
    const meta = readJson(entry.path.slice(0, -".jsonl".length) + ".meta.json") ?? {};
    const model = stringValue(meta.model);
    if (model) return { value: { display: shortModel(model), launch: model }, complete: true };
  }
  if (
    (entry.root !== "claude-projects" && entry.root !== "codex-sessions" && entry.root !== "openclaw-sessions" && entry.root !== "copilot-sessions" && entry.root !== "antigravity-sessions")
    || !entry.path.endsWith(".jsonl")
  ) {
    return { value: { display: null, launch: null }, complete: true };
  }
  const mtimeMs = entry.mtime * 1000;
  const cached = modelCache.get(entry.path);
  if (cached?.[0] === entry.size && cached[1] === mtimeMs) return { value: cached[2], complete: true };
  let model: string | null = null;
  const tail = tailRecordsResult(entry.path, entry.size, mtimeMs);
  let complete = tail.complete;
  for (const obj of tail.records.reverse()) {
    model = pickModel(entry, obj);
    if (model) break;
  }
  if (!model && !tailOnly) {
    const head = headRecordsResult(entry.path, entry.size, mtimeMs);
    complete &&= head.complete;
    for (const obj of head.records) {
      model = pickModel(entry, obj);
      if (model) break;
    }
  }
  const value = { display: shortModel(model), launch: model };
  if (complete && (model || !tailOnly)) modelCache.set(entry.path, [entry.size, mtimeMs, value]);
  return { value, complete };
}

export function entryModels(entry: FileEntry): EntryModels {
  return entryModelsResult(entry).value;
}
