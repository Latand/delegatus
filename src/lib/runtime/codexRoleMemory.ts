import { constants, promises as fs } from "node:fs";
import { LEARNED_RULES_HEADING, RULE_REPLACEMENT_NOTICE } from "@/lib/memory/roleRender";

/** Only the block prepared by Delegatus belongs in a refresh. Never copy
 * account instructions, runtime flags or an arbitrary transcript excerpt. */
export function carriesRoleMemory(text: string | undefined): text is string {
  return !!text && (text.startsWith(LEARNED_RULES_HEADING) || text.includes("\n\n" + LEARNED_RULES_HEADING));
}

const WINDOW = 2 * 1024 * 1024;
export const CLEARED_ROLE_MEMORY = LEARNED_RULES_HEADING + ": No learned rules are in force for this run.";
const heading = Buffer.from(LEARNED_RULES_HEADING);
type Evidence = "current" | "refresh" | "empty" | "unavailable";

function developerBlock(message: unknown, expected: string): Evidence | undefined {
  const item = message as { type?: string; role?: string; content?: { type?: string; text?: string }[] } | null;
  if (item?.type !== "message" || item.role !== "developer" || !Array.isArray(item.content)) return;
  for (let i = item.content.length - 1; i >= 0; i--) {
    const part = item.content[i];
    if (part?.type !== "input_text" || typeof part.text !== "string" || !part.text.includes(LEARNED_RULES_HEADING)) continue;
    // Codex can surround the launch block with other instruction sections.
    // A prefix of the previous wording cannot stand for a shorter rule.
    const at = part.text.lastIndexOf(expected);
    if (at < 0) return "refresh";
    const rest = part.text.slice(at + expected.length);
    // A frozen block can regain its exact text when an exception ends. Its
    // old replacement notice belongs to that block, even across a blank line.
    if (rest.startsWith("\n\n" + RULE_REPLACEMENT_NOTICE) || rest.includes(LEARNED_RULES_HEADING)) return "refresh";
    return !rest || rest.startsWith("\n\n") ? "current" : "refresh";
  }
}

/** A resumed app-server uses its materialized history for the next turn.
 * Look backwards for the last developer snapshot, never for a quotation in
 * a user message or a tool result. Bound cold reads on long-lived seats.
 * If the whole visible window advanced, supply a fresh copy once. */
export async function codexMemoryEvidence(path: string | null | undefined, expected: string, hasTurns: boolean): Promise<Evidence> {
  if (!path) return hasTurns ? "unavailable" : "empty";
  try {
    const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return "unavailable";
      const start = Math.max(0, stat.size - WINDOW);
      const bytes = Buffer.allocUnsafe(stat.size - start);
      let filled = 0;
      while (filled < bytes.length) {
        const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, start + filled);
        if (!bytesRead) return "unavailable";
        filled += bytesRead;
      }
      let materialized = hasTurns || start > 0;
      for (let end = filled; end > 0;) {
        const newline = bytes.lastIndexOf(10, end - 1);
        if (newline < 0 && start > 0) break;
        const line = bytes.subarray(newline + 1, end);
        end = newline;
        if (!line.length || (!line.includes(heading) && !line.includes('"compacted"')
          && (materialized || !line.includes('"turn_context"')))) continue;
        const row = JSON.parse(line.toString("utf8"));
        if (row?.type === "turn_context") materialized = true;
        if (row?.type === "response_item") {
          const evidence = developerBlock(row.payload, expected);
          if (evidence) return evidence;
        }
        if (row?.type === "compacted") {
          const history = row.payload?.replacement_history;
          if (Array.isArray(history)) {
            for (let i = history.length - 1; i >= 0; i--) {
              const evidence = developerBlock(history[i], expected);
              if (evidence) return evidence;
            }
          }
          return expected === CLEARED_ROLE_MEMORY ? "empty" : "refresh";
        }
      }
      // An empty start needs no historical message unless a previous block
      // was found or an older part of this history is outside the window.
      if (expected === CLEARED_ROLE_MEMORY && !start) return "empty";
      return materialized ? "refresh" : "empty";
    } finally { await file.close(); }
  } catch {
    // Neither transcript lines nor private paths belong in diagnostics.
    return "unavailable";
  }
}
