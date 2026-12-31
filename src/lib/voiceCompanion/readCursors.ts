import { mcpPageCursorStore } from "@/lib/mcp/pageCursors";
import type { SpeechReadResult, VoiceProject } from "./boardReads";
import { voiceProjectEntries } from "./projectNames";
import { byteShort } from "./prototypeRead";

export const PROJECT_PAGE_LIMIT = 8;

function continuation(scope: string, value: string) {
  const handle = mcpPageCursorStore().issue(scope, value);
  if (!handle) throw new Error("ANSWER_TOO_LARGE");
  return handle;
}

function resolve(scope: string, handle: unknown) {
  const value = mcpPageCursorStore().resolve(handle, scope);
  if (!value) throw new Error("INVALID_CURSOR");
  return value;
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
interface Position { folded: string; handle: string; pages: number; read: number }

export function projectPage(sessionId: string, args: Record<string, unknown>, load: () => VoiceProject[], clean: (text: string) => string): SpeechReadResult {
  const all = args.all === true;
  const scope = JSON.stringify(["voice", sessionId, "list_projects", all]);
  const after: Position | undefined = args.cursor === undefined ? undefined : JSON.parse(resolve(scope, args.cursor));
  const entries = voiceProjectEntries(load(), String(args.project), all, clean)
    .sort((a, b) => compare(a.folded, b.folded) || compare(a.row.handle, b.row.handle));
  const rows: (typeof entries)[number]["row"][] = [];
  let bytes = 2; // JSON array brackets
  let last: Position | undefined;
  const pages = (after?.pages ?? 0) + 1;
  let read = after?.read ?? 0;
  let truncated = false;
  for (const { folded, row } of entries) {
    if (after && (folded < after.folded || (folded === after.folded && row.handle <= after.handle))) continue;
    const item = { ...row, name: byteShort(clean(row.name), 400) };
    bytes += Buffer.byteLength(JSON.stringify(item)) + (rows.length ? 1 : 0);
    if (bytes > 3200) { truncated = true; break; }
    rows.push(item);
    last = { folded, handle: row.handle, pages, read: ++read };
  }
  const more = truncated && pages < PROJECT_PAGE_LIMIT;
  if (more && !last) throw new Error("ANSWER_TOO_LARGE");
  return { rows, total: entries.length, shown: rows.length, read, more, truncated,
    next_cursor: more ? continuation(scope, JSON.stringify(last)) : null,
    speech: byteShort(`Read ${read} of ${entries.length} projects.${truncated && !more ? " Eight-page limit reached." : ""} ${rows.map(row => row.name).join(", ")}`, 600) };
}

export type VoiceSeat = string | { conversationId: string; seatEpoch: number } | null;

/** Keep the backing transcript handles private. A continuation must still
 * belong to this call, project, tool and designation before a cache can answer. */
export function seatRead(project: string, start: string, sessionId: string, name: string,
  args: Record<string, unknown>, recipient: () => VoiceSeat) {
  const foreign = project !== start;
  if (foreign && (name === "search_transcripts" || name === "agent_activity")) throw new Error("ORCHESTRATOR_ONLY");
  const generic = name === "conversation_messages";
  if (generic ? !foreign : name !== "orchestrator_messages" && name !== "orchestrator_actions") return;
  const seat = recipient();
  const id = typeof seat === "string" ? seat : seat?.conversationId;
  if (generic && (!id || args.conversationId !== id)) throw new Error("ORCHESTRATOR_ONLY");
  if (!id) throw new Error("NO_ORCHESTRATOR");
  const key = JSON.stringify(seat);
  const current = () => JSON.stringify(recipient()) === key;
  const check = () => { if (!current()) throw new Error("STALE_SEAT"); };
  const scope = JSON.stringify(["voice", sessionId, name, project, key]);
  const input = { ...args };
  if (foreign) for (const field of ["before", "message", "cursor"]) {
    if (args[field] !== undefined) input[field] = resolve(scope, args[field]);
  }
  const wrap = (value: string) => continuation(scope, value);
  const output = (result: SpeechReadResult) => {
    check();
    if (!foreign) return result;
    if (result.before) result.before = wrap(result.before);
    if (result.nextCursor) result.nextCursor = wrap(result.nextCursor);
    if (name === "orchestrator_messages") {
      for (const row of [...(result.rows ?? []), result.item]) {
        if (!row) continue;
        const message = row as { handle?: string; rest?: { message: string } };
        if (message.handle) message.handle = wrap(message.handle);
        if (message.rest) message.rest.message = wrap(message.rest.message);
      }
    }
    return result;
  };
  return { key, current, check, input, output };
}
