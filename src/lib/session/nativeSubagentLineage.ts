import fs from "node:fs";
import path from "node:path";

import { conversationIdentity } from "@/lib/accounts/identity";
import type { ConversationLookup, RegistryFile } from "@/lib/agent/registry";
import { registryConversationsForEntryKey } from "@/lib/agent/sqliteRegistryStore";
import { claudeSubagentLineage, transcriptRootOf } from "@/lib/scanner/claudeNative";
import { codexThreadIdFromPath } from "@/lib/scanner/codexNative";
import { isNativeSubagentTranscript } from "@/lib/scanner/nativeSubagent";
import type { FileEntry } from "@/lib/types";

/*
 * The parent of an engine-native subagent, read from its own transcript.
 *
 * The registry writes an `engine-native` edge when its inventory admits a
 * subagent. An install whose inventory does not run, a subagent seen before it
 * was admitted, and an account home the inventory never linked all leave the
 * edge out, and the row then arrived with no parent and no provenance: it drew
 * a card of its own and its parent said nothing about it.
 *
 * Both engines record the parent in the transcript itself. Claude keeps a
 * subagent under its session's folder, `<slug>/<session>/subagents/…`; Codex
 * names the parent thread in the first record. This projection reads that and
 * states the same facts the edge states. A recorded edge, a launch of the
 * Viewer's own and an archived predecessor are left as they are.
 *
 * The parent is resolved to its CONVERSATION through the registry's
 * generations, so a subagent started before a resume or an account switch still
 * names the conversation that is on the board now, whatever its transcript is
 * called today. Every step is an identifier or a root-relative name, so a macOS
 * home, or one reached through a symlink, resolves the same way.
 */

interface NativeParent {
  engine: "claude" | "codex";
  /** The parent's native session id. */
  sessionId: string;
  /** Where the transcript layout says the parent is, when it says so. */
  path: string | null;
}

function nativeParentOf(file: FileEntry): NativeParent | null {
  if (file.engine === "claude" && file.root === "claude-projects") {
    const lineage = claudeSubagentLineage(file.name);
    return lineage && { engine: "claude", sessionId: lineage.parentSessionId, path: path.join(transcriptRootOf(file), lineage.parentName) };
  }
  if (file.engine === "codex" && file.nativeParentThreadId) {
    return { engine: "codex", sessionId: file.nativeParentThreadId, path: null };
  }
  return null;
}

/** Points a row at its parent conversation: the parent's transcript when this
    answer carries it, and a tombstone when no transcript is left. */
export function attachParentConversation(
  file: FileEntry,
  parentConversationId: string,
  parentPath: string | null,
  scannedPaths: ReadonlySet<string>,
): void {
  if (parentPath && scannedPaths.has(parentPath)) {
    file.parent = parentPath;
    delete file.parentRemoved;
  } else if (!parentPath || !fs.existsSync(parentPath)) {
    file.parent = null;
    file.parentRemoved = { conversationId: parentConversationId, path: parentPath };
  }
}

export function overlayNativeSubagentLineage(
  files: readonly FileEntry[],
  registry: RegistryFile,
  lookup: ConversationLookup,
  viewerOwned: ReadonlySet<string>,
): void {
  const pending = files.flatMap((file) => {
    if (file.spawnOrigin || file.migratedTo || file.spawn || file.durableLineage?.parentConversationId) return [];
    const parent = nativeParentOf(file);
    if (!parent) return [];
    const conversation = lookup.conversationForPath(file.path);
    if (conversation) {
      if (viewerOwned.has(conversation.id) || registry.lineageEdges[conversation.id]?.source === "viewer-spawn") return [];
      if (conversation.generations.at(-1)?.path !== file.path) return [];
    }
    return [{ file, parent, id: conversation?.id ?? null }];
  });
  if (!pending.length) return;

  const byPath = new Map<string, FileEntry>();
  const byThread = new Map<string, FileEntry>();
  for (const file of files) {
    byPath.set(file.path, file);
    const thread = file.engine === "codex" && file.root === "codex-sessions" ? codexThreadIdFromPath(file.path) : null;
    if (thread) byThread.set(thread, file);
  }
  const scannedPaths = new Set(byPath.keys());
  for (const { file, parent, id } of pending) {
    file.spawnOrigin = "engine";
    /* A subagent another subagent started names that one: the scan already
       matched it by the tool call that launched it. */
    const linked = file.parent ? byPath.get(file.parent) : undefined;
    const nested = linked && isNativeSubagentTranscript(linked) ? linked : undefined;
    const row = nested ?? (parent.path ? byPath.get(parent.path) : byThread.get(parent.sessionId)) ?? linked;
    const conversation = (nested ? lookup.conversationForPath(nested.path) : null)
      ?? (!nested && parent.path ? lookup.conversationForPath(parent.path) : null)
      ?? (!nested ? registryConversationsForEntryKey(registry, `${parent.engine}:${parent.sessionId}`)[0] : null)
      ?? (row ? lookup.conversationForPath(row.path) : null)
      ?? null;
    const parentId = conversation ? lookup.canonicalConversationId(conversation.id) : row ? conversationIdentity(row) : parent.path;
    if (!parentId || parentId === id || parentId === file.path) continue;
    const parentPath = conversation ? registry.conversations[parentId as keyof RegistryFile["conversations"]]?.generations.at(-1)?.path ?? null
      : row?.path ?? parent.path;
    const recorded = file.durableLineage;
    file.durableLineage = {
      kind: recorded?.kind ?? "spawn",
      role: recorded?.role ?? null,
      ...(recorded?.depth === undefined ? {} : { depth: recorded.depth }),
      parentConversationId: parentId,
      reviewsConversationId: recorded?.reviewsConversationId ?? null,
      memberships: recorded?.memberships ?? [],
    };
    attachParentConversation(file, parentId, parentPath, scannedPaths);
  }
}

/** A subagent works in its parent's project. A tool call that moved it to
    another folder must not open a project of its own on the board. */
export function overlayNativeSubagentProjects(files: readonly FileEntry[]): void {
  const byIdentity = new Map<string, FileEntry>();
  const byPath = new Map<string, FileEntry>();
  for (const file of files) {
    byPath.set(file.path, file);
    if (!file.migratedTo) byIdentity.set(conversationIdentity(file), file);
  }
  const parentOf = (file: FileEntry): FileEntry | undefined =>
    byIdentity.get(file.durableLineage?.parentConversationId ?? "") ?? (file.parent ? byPath.get(file.parent) : undefined);
  for (const file of files) {
    if (file.spawnOrigin !== "engine" || file.projectOwnership) continue;
    const seen = new Set([file.path]);
    let root = file;
    for (let parent = parentOf(file); parent && !seen.has(parent.path); parent = parentOf(root)) {
      seen.add(parent.path);
      root = parent;
      if (root.spawnOrigin !== "engine") break;
    }
    if (root === file || root.project === file.project) continue;
    file.project = root.project;
    file.projectName = root.projectName;
    file.projectUnresolved = root.projectUnresolved;
    file.projectRoot = root.projectRoot;
  }
}
