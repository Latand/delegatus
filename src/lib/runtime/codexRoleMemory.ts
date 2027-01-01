import { constants, promises as fs } from "node:fs";
import { LEARNED_RULES_HEADING } from "@/lib/memory/roleRender";

/** Only the block prepared by Delegatus belongs in a refresh. Never copy
 * account instructions, runtime flags or an arbitrary transcript excerpt. */
export function carriesRoleMemory(text: string | undefined): text is string {
  return !!text && (text.startsWith(LEARNED_RULES_HEADING) || text.includes("\n\n" + LEARNED_RULES_HEADING));
}

/** Older callers supplied only the composed string. A compact snapshot
 * consists of a heading and contiguous rule lines. Multi-section snapshots
 * from the launch builder carry their own exact identity. */
export function legacyRoleMemoryBlock(text: string | undefined): string | null {
  if (!carriesRoleMemory(text)) return null;
  const section = text.startsWith(LEARNED_RULES_HEADING) ? text : text.slice(text.indexOf("\n\n" + LEARNED_RULES_HEADING) + 2);
  const split = section.indexOf("\n\n");
  return split > 0 && section.slice(0, split).includes("\n- [") ? section.slice(0, split) : section;
}

export const CLEARED_ROLE_MEMORY = LEARNED_RULES_HEADING + ": No learned rules are in force for this run.";
const GUIDANCE = "These standing orders and launch instructions replace earlier versions for this run. Keep later operator corrections in force.\n\n";
const RESTORE = "Restore the earlier Delegatus learned rules";
const restore = (position: number) => `${RESTORE} in developer block number ${position} counting backwards from here. Count only nonempty learned-rule blocks. Ignore intervening replacements and withdrawals. Keep later operator corrections in force.`;

type Evidence = "current" | "refresh" | "empty" | "unavailable";
type Context = { memory: Evidence; materialized: boolean; restore?: string; guidance?: string };

function exactSection(text: string, expected: string) {
  const at = text.lastIndexOf(expected);
  if (at < 0 || (at > 0 && text[at - 1] !== "\n")) return false;
  const rest = text.slice(at + expected.length);
  return !rest || (rest.startsWith("\n\n") && !rest.includes(LEARNED_RULES_HEADING));
}

/** Read the stable prefix in reverse pages. Keep split lines as bytes until
 * complete, and skip unrelated events without decoding their payloads. */
async function* history(file: fs.FileHandle, size: number) {
  let parts: Buffer[] = [];
  for (let cursor = size; cursor > 0;) {
    const length = Math.min(cursor, 256 * 1024);
    cursor -= length;
    const bytes = Buffer.allocUnsafe(length);
    for (let filled = 0; filled < length;) {
      const { bytesRead } = await file.read(bytes, filled, length - filled, cursor + filled);
      if (!bytesRead) throw Error("Codex history changed during read");
      filled += bytesRead;
    }
    for (let end = length; end > 0;) {
      const newline = bytes.lastIndexOf(10, end - 1);
      const slice = bytes.subarray(newline + 1, end);
      end = newline;
      if (newline < 0 && cursor) { parts.push(slice); break; }
      const line = parts.length ? Buffer.concat([slice, ...parts.reverse()]) : slice;
      parts = [];
      if (line.includes('"turn_context"') || line.includes('"compacted"') || line.includes('"developer"')) {
        yield JSON.parse(line.toString("utf8"));
      }
    }
  }
}

/** Resolve the latest directive and any earlier exact copy independently.
 * A compaction replaces everything before it. A reference can only restore
 * a block that is still present in the replacement history. */
export async function codexRoleContext(path: string | null | undefined, expected: string, hasTurns: boolean,
  instructions?: string, turnId?: string): Promise<Context> {
  const unavailable: Context = { memory: "unavailable", materialized: hasTurns };
  if (!path) return hasTurns ? unavailable : { memory: "empty", materialized: false };
  const withdrawal = expected === CLEARED_ROLE_MEMORY;
  const raw = !expected.startsWith(LEARNED_RULES_HEADING);
  const adjacent = instructions?.split(expected).map(part => part.trim()).filter(Boolean).join("\n\n");
  const guidance = adjacent ? GUIDANCE + adjacent : undefined;
  let guidanceCurrent: boolean | undefined = guidance ? undefined : true;
  let materialized = hasTurns;
  let latest: string | undefined;
  let position = 0;
  let match = 0;
  let foundTurn = !turnId;
  const inspect = (message: unknown) => {
    const item = message as { type?: string; role?: string; content?: { type?: string; text?: string }[] } | null;
    if (item?.type !== "message" || item.role !== "developer" || !Array.isArray(item.content)) return;
    for (let i = item.content.length - 1; i >= 0; i--) {
      const part = item.content[i];
      if (part?.type !== "input_text" || typeof part.text !== "string") continue;
      const text = part.text;
      if (text.startsWith(GUIDANCE)) {
        guidanceCurrent ??= text === guidance;
        continue;
      }
      if (instructions && exactSection(text, instructions)) guidanceCurrent ??= true;
      if (raw) {
        if (text.startsWith(expected) && exactSection(text, expected)) latest ??= text;
        continue;
      }
      if (text.startsWith(RESTORE)) { latest ??= text; continue; }
      if (!carriesRoleMemory(text)) continue;
      latest ??= text;
      if (exactSection(text, CLEARED_ROLE_MEMORY)) continue;
      position++;
      if (!match && exactSection(text, expected)) match = position;
    }
  };
  try {
    const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return unavailable;
      for await (const row of history(file, stat.size)) {
        if (row?.type === "turn_context") {
          materialized = true;
          if (!foundTurn && row.payload?.turn_id !== turnId) return unavailable;
          foundTurn = true;
        }
        if (!foundTurn) continue;
        if (row?.type === "response_item") inspect(row.payload);
        if (row?.type === "compacted") {
          materialized = true;
          const replacement = row.payload?.replacement_history;
          if (Array.isArray(replacement)) for (let i = replacement.length - 1; i >= 0; i--) inspect(replacement[i]);
          break;
        }
        if (guidanceCurrent !== undefined && latest && (raw || withdrawal || match)) break;
      }
    } finally { await file.close(); }
  } catch { return unavailable; }
  if (!foundTurn) return unavailable;
  const current = latest && (exactSection(latest, expected) || (match && latest === restore(match)));
  const memory = current ? "current" : latest || (materialized && !withdrawal) ? "refresh" : "empty";
  return { memory, materialized, restore: match ? restore(match) : undefined, guidance: guidanceCurrent ? undefined : guidance };
}

export async function codexMemoryEvidence(path: string | null | undefined, expected: string, hasTurns: boolean, turnId?: string): Promise<Evidence> {
  return (await codexRoleContext(path, expected, hasTurns, undefined, turnId)).memory;
}
