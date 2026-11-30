"use client";

import { useActiveClaudeModelCatalog } from "@/hooks/useClaudeModelCatalog";

/** Puts the active Claude account's model list behind every Claude picker,
    including the ones that name no account. Renders nothing. */
export function ClaudeModelCatalogSync() {
  useActiveClaudeModelCatalog();
  return null;
}
