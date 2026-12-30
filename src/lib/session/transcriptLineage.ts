import fs from "node:fs/promises";
import path from "node:path";

import type { NativeGeneration } from "@/lib/accounts/migration/contracts";
import { readCodexSessionMeta } from "@/lib/accounts/migration/codexSessionMeta";
import { agentRegistry } from "@/lib/agent/registry";
import type { TranscriptLineage } from "@/lib/types";

/*
 * The transcripts one conversation is written in, oldest first. An account
 * switch gives a conversation a new file. Claude copies the history into it; a
 * paginated Codex fork holds only its own turns and names its parent, whose
 * turns stay in the parent's file. Whoever wants the start of a conversation
 * reads these files in order.
 *
 * Only files the registry holds for this conversation take part: a fork whose
 * parent is another conversation begins with itself.
 */

/** What the walk needs from the registry's record of a conversation. */
export interface ConversationFiles {
  engine: string;
  generations: readonly Pick<NativeGeneration, "id" | "path">[];
  continuityPaths: readonly string[];
}

/** As many links as an account switch copies (`preflightCodexSource`). */
const MAX_LINKS = 128;

export async function transcriptLineage(
  pathname: string,
  allowed: (pathname: string) => boolean,
  conversationFor: (pathname: string) => ConversationFiles | null = (target) => agentRegistry().conversationForPath(target),
): Promise<TranscriptLineage> {
  const conversation = conversationFor(pathname);
  if (!conversation) return { paths: [pathname], complete: true };
  const { engine, generations, continuityPaths } = conversation;
  const metaOf = engine === "codex" ? readCodexSessionMeta : () => null;
  const filesOf = (id: string) => [
    ...generations.filter((generation) => generation.id === id).map((generation) => generation.path),
    ...continuityPaths.filter((candidate) => path.basename(candidate).endsWith(`${id}.jsonl`)),
  ];
  const readable = (target: string) => allowed(target) ? fs.stat(target).then((stat) => stat.isFile(), () => false) : false;
  const paths = [pathname];
  const seen = new Set<string>();
  let index = generations.findIndex((generation) => generation.path === pathname);
  for (;;) {
    const meta = metaOf(paths[0]!);
    if (meta) seen.add(meta.id);
    if (index >= 0) seen.add(generations[index]!.id);
    /* The parent a Codex fork names, else the generation the registry has before this one. */
    const named = meta?.forkedFromId && filesOf(meta.forkedFromId).length ? meta.forkedFromId : null;
    const parent = named ?? generations.slice(0, Math.max(0, index)).findLast((generation) => !seen.has(generation.id))?.id;
    if (!parent) return { paths, complete: true };
    if (seen.has(parent) || paths.length >= MAX_LINKS) return { paths, complete: false };
    let file: string | null = null;
    for (const candidate of filesOf(parent)) if (await readable(candidate)) { file = candidate; break; }
    /* Without the older file: Claude's successor and an unpaginated Codex fork begin with a copy of it. */
    if (!file) return { paths, complete: engine !== "codex" || Boolean(named && meta!.historyMode !== "paginated") };
    paths.unshift(file);
    index = generations.findIndex((generation) => generation.id === parent);
  }
}
