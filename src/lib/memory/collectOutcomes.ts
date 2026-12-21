import fs from "node:fs";
import path from "node:path";
import { agentRegistry } from "@/lib/agent/registry";
import { FileClaudeDeliveryLedger } from "@/lib/runtime/claudeStreamBrokerHost";
import { decodeCodexStructuredUserText } from "@/lib/runtime/codexStructuredUserText";
import { messageTextDigest } from "@/lib/runtime/messageTextDigest";
import { consumeMemoryJournals } from "@/lib/search/transcriptSearch";
import { normalizeSessionLine } from "@/lib/session/reader";
import type { MemoryIndex } from "./index";
import type { OutcomeTurn } from "./outcomes";

type Engine = OutcomeTurn["engine"];
type Read = NonNullable<OutcomeTurn["reads"]>[number];

function sourceRead(name: string, input: Record<string, unknown>): Read | undefined {
  if (name === "Read" || name === "read_file") {
    const file = input.file_path ?? input.path;
    const first = Number(input.offset ?? 1), limit = Number(input.limit ?? 2000);
    if (typeof file === "string" && Number.isSafeInteger(first) && first >= 1 && Number.isSafeInteger(limit) && limit > 0)
      return { path: file, first, last: first + limit - 1 };
  }
  if (name === "exec_command" || name === "Bash") {
    const command = input.cmd ?? input.command;
    if (typeof command !== "string") return;
    // Accept only standalone literal reads. A path in arbitrary shell text
    // (an edit, grep pattern, failed compound command, etc.) proves nothing.
    const match = /^(?:cat(?: --)?|sed -n '(\d+),(\d+)p') (?:"([^"$`\\]+)"|'([^']+)'|([^\s;&|<>()$`"'\\*?]+))$/.exec(command.trim());
    if (match) return { path: match[3] ?? match[4] ?? match[5], first: Number(match[1] ?? 1), last: Number(match[2] ?? Infinity) };
  }
}

/** Ignore partial records and any prefix without a proven user boundary.
 * Only normalized assistant prose and paired successful reads contribute. */
export function journalTurns(bytes: Buffer, engine: Engine, conversation: string, deliveries: Map<string, string>,
  native: Map<string, string>, fromByte = 0) {
  const turns: OutcomeTurn[] = [];
  let active: OutcomeTurn | undefined, turnId = "";
  const pending = new Map<string, Read>();
  let prior: { text: string; representation?: string } | undefined;
  // The prefix supplies the user boundary and pending read calls only.
  // Never apply old prose against a later revision of a memory file.
  let position = 0;
  for (;;) {
    const end = bytes.indexOf(10, position);
    if (end < 0) break;
    const fresh = position >= fromByte;
    const line = bytes.toString("utf8", position, end);
    position = end + 1;
    try {
      const row = JSON.parse(line);
      const payload = row.payload;
      if (engine === "codex" && typeof payload?.turn_id === "string" && payload.turn_id !== turnId) {
        turnId = payload.turn_id;
        active = undefined; prior = undefined; pending.clear();
      }
      for (const { record, call, representation } of normalizeSessionLine(engine, row)) {
        if (record.kind === "message" && record.role === "user") {
          if (engine === "codex" && prior?.text === record.text && prior.representation !== representation) {
            prior = undefined;
            continue;
          }
          prior = { text: record.text, representation };
          pending.clear();
          const decoded = engine === "codex" ? decodeCodexStructuredUserText(record.text) : undefined;
          const structured = decoded?.metadataRef ?? decoded?.deliveryDedup ?? deliveries.get(row.uuid);
          const nativeKey = "native:" + (engine === "codex" ? turnId : row.uuid);
          const request = structured ?? (native.get(nativeKey) === messageTextDigest(record.text)
            ? nativeKey : "journal:" + messageTextDigest(line));
          active = { conversation, request, engine, replies: [], reads: [], searches: [] };
          turns.push(active);
          continue;
        }
        if (!active) continue;
        prior = undefined;
        if (record.kind === "message" && record.role === "assistant") {
          if (fresh) active.replies.push(record.text);
        } else if (record.kind === "tool_call") {
          const name = record.name ?? call?.tool ?? "";
          const id = call?.id ?? payload?.call_id;
          if (!call?.input && !record.text.startsWith("{")) continue;
          const input = call?.input ?? JSON.parse(record.text);
          if (fresh && (name === "mcp__viewer__search_memory" || (call?.server === "viewer" && call.tool === "search_memory"))
            && typeof input.id === "string" && typeof input.clientRequestId === "string")
            active.searches!.push({ id: input.id.trim().toLowerCase(), request: input.clientRequestId.trim() });
          const read = sourceRead(name, input);
          if (read && id && read.last >= read.first && read.first > 0) pending.set(id, read);
        } else if (record.kind === "tool_result") {
          const id = call?.id ?? payload?.call_id;
          const read = pending.get(id);
          pending.delete(id);
          if (fresh && read && record.text.trim() && (call ? call.error === false : /^(?:Process exited with code 0|Exit code: 0)\s*$/m.test(record.text)))
            active.reads!.push(read);
        }
      }
    } catch {
      active = undefined; prior = undefined; pending.clear();
    }
  }
  return turns;
}

export function collectOutcomes(index: MemoryIndex) {
  consumeMemoryJournals((file, engine, size, fromByte) => {
    const owner = agentRegistry().conversationForPath(file, { skipColdKeyInitialization: true });
    if (owner && owner.engine !== engine) return;
    const conversation = owner?.id ?? "journal:" + messageTextDigest(file);
    const start = Math.max(0, size - 4 * 1024 * 1024);
    const bytes = Buffer.alloc(size - start);
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, "r");
      if (fs.readSync(fd, bytes, 0, bytes.length, start) !== bytes.length) return;
    } catch { return; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
    const deliveries = new Map<string, string>();
    if (engine === "claude") {
      for (const row of new FileClaudeDeliveryLedger().load(path.basename(file, ".jsonl")))
        if (row.engineMessageId) deliveries.set(row.engineMessageId, row.entry.id);
    }
    const native = new Map(index.nativeTurns(conversation, file).map(t => [t.request, t.digest]));
    for (const turn of journalTurns(bytes, engine, conversation, deliveries, native, fromByte - start)) {
      if (turn.replies.length || turn.reads?.length || turn.searches?.length) index.recordTurn(turn);
    }
  });
}
