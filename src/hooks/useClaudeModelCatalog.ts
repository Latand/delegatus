"use client";

import { useEffect, useSyncExternalStore } from "react";

import {
  claudeModelCatalogVersion,
  ENGINE_MODELS,
  registerClaudeModelCatalog,
  registeredClaudeModelsAreProvider,
  subscribeClaudeModelCatalog,
  type AgentModelOption,
  type ClaudeDiscoveredModel,
} from "@/lib/agent/models";

const FRESH_MS = 60_000;
type Known = { models: ClaudeDiscoveredModel[]; provider: boolean };
const reads = new Map<string, { at: number; known: Known | null; pending: Promise<void> | null }>();

/** The rows of a `/api/accounts/claude/models` body; anything malformed is dropped. */
export function claudeCatalogOfBody(body: unknown): Known {
  const value = body as { models?: unknown; provider?: unknown } | null;
  const models = Array.isArray(value?.models) ? value.models.flatMap((item): ClaudeDiscoveredModel[] => {
    const row = item as Partial<ClaudeDiscoveredModel> | null;
    return row && typeof row.id === "string" && typeof row.label === "string" && typeof row.shortLabel === "string"
      ? [{ id: row.id, label: row.label, shortLabel: row.shortLabel }] : [];
  }) : [];
  return { models, provider: value?.provider === true };
}

function install(known: Known): void {
  registerClaudeModelCatalog(known.models, { provider: known.provider });
}

function readCatalog(accountId: string): void {
  const entry = reads.get(accountId);
  /* The account's last answer goes in at once, so moving between accounts
     shows each one's own list before any read returns. */
  if (entry?.known) install(entry.known);
  if (entry && (entry.pending || Date.now() - entry.at < FRESH_MS)) return;
  const query = accountId ? `?account=${encodeURIComponent(accountId)}` : "";
  const next = { at: Date.now(), known: entry?.known ?? null, pending: null as Promise<void> | null };
  next.pending = fetch(`/api/accounts/claude/models${query}`)
    .then(async (response) => {
      /* A member without the owner's catalogue, or an older Viewer: the reviewed rows stay. */
      if (!response.ok) return;
      next.known = claudeCatalogOfBody(await response.json());
      next.at = Date.now();
      if (current === accountId) install(next.known);
    })
    .catch(() => { next.at = 0; })
    .finally(() => { next.pending = null; });
  reads.set(accountId, next);
}

/* The account the most recently mounted picker shows; a late answer for
   another account is kept for later but not installed over it. */
let current: string | null = null;

/**
 * Keeps the Claude pickers on the models the account can run: the list its
 * installed Claude Code reports, or a provider account's endpoint models.
 * Reads that list (empty `accountId`: the active account) and installs it, so
 * every `ENGINE_MODELS.claude` reader sees it. Returns the Claude rows, a new
 * array only when the list changes, for memoized option lists.
 */
export function useClaudeModelCatalog(accountId: string | null | undefined, enabled = true): readonly AgentModelOption[] {
  useEffect(() => {
    if (!enabled) return;
    current = accountId ?? "";
    readCatalog(current);
  }, [accountId, enabled]);
  useSyncExternalStore(subscribeClaudeModelCatalog, claudeModelCatalogVersion, () => 0);
  return ENGINE_MODELS.claude;
}

/**
 * The active account's list for every Claude picker that reads its rows
 * without naming an account (roles, onboarding, relays, pipeline stages).
 * It gives way to a picker that names its account: it installs nothing once
 * one has.
 */
export function useActiveClaudeModelCatalog(): void {
  useEffect(() => {
    if (current !== null) return;
    const entry = reads.get("");
    if (entry?.known) { install(entry.known); return; }
    void fetch("/api/accounts/claude/models")
      .then(async (response) => {
        if (!response.ok) return;
        const known = claudeCatalogOfBody(await response.json());
        reads.set("", { at: Date.now(), known, pending: null });
        if (current === null) install(known);
      })
      .catch(() => {});
  }, []);
}

/**
 * A draft on a provider account runs only its endpoint's models: a choice
 * outside that list would quietly run the configured model instead, so the
 * draft moves onto the list's first (configured) model, and the face names
 * what Send launches.
 */
export function useProviderModelChoice(engine: string, model: string, setModel: (model: string) => void, rows: readonly AgentModelOption[]): void {
  useEffect(() => {
    if (engine !== "claude" || !registeredClaudeModelsAreProvider()) return;
    const offered = rows.filter((row) => !row.retired).map((row) => row.id);
    if (offered.length && !offered.includes(model)) setModel(offered[0]!);
  }, [engine, model, setModel, rows]);
}
