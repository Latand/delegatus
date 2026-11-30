"use client";

import { useEffect, useSyncExternalStore } from "react";

import {
  claudeModelCatalogVersion,
  ENGINE_MODELS,
  registerClaudeModelCatalog,
  subscribeClaudeModelCatalog,
  type AgentModelOption,
  type ClaudeDiscoveredModel,
} from "@/lib/agent/models";

const FRESH_MS = 60_000;
const reads = new Map<string, { at: number; pending: Promise<void> }>();

/** The rows of a `/api/accounts/claude/models` body; anything malformed is dropped. */
export function claudeModelsOfBody(body: unknown): ClaudeDiscoveredModel[] {
  const models = (body as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return [];
  return models.flatMap((item): ClaudeDiscoveredModel[] => {
    const row = item as Partial<ClaudeDiscoveredModel> | null;
    return row && typeof row.id === "string" && typeof row.label === "string" && typeof row.shortLabel === "string"
      ? [{ id: row.id, label: row.label, shortLabel: row.shortLabel }] : [];
  });
}

function readCatalog(accountId: string): Promise<void> {
  const known = reads.get(accountId);
  if (known && Date.now() - known.at < FRESH_MS) return known.pending;
  const query = accountId ? `?account=${encodeURIComponent(accountId)}` : "";
  const pending = fetch(`/api/accounts/claude/models${query}`)
    .then(async (response) => {
      /* A member without the owner's catalogue, or an older Viewer: the reviewed rows stay. */
      if (!response.ok) return;
      registerClaudeModelCatalog(claudeModelsOfBody(await response.json()));
    })
    .catch(() => { reads.delete(accountId); });
  reads.set(accountId, { at: Date.now(), pending });
  return pending;
}

/**
 * Keeps the Claude pickers on the models the account's installed Claude Code
 * lists: reads that list (empty `accountId`: the active account) and installs
 * it, so every `ENGINE_MODELS.claude` reader sees it. Returns the Claude rows,
 * a new array only when the list changes, for memoized option lists.
 */
export function useClaudeModelCatalog(accountId: string | null | undefined, enabled = true): readonly AgentModelOption[] {
  useEffect(() => {
    if (enabled) void readCatalog(accountId ?? "");
  }, [accountId, enabled]);
  useSyncExternalStore(subscribeClaudeModelCatalog, claudeModelCatalogVersion, () => 0);
  return ENGINE_MODELS.claude;
}
