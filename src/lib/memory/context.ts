import fs from "node:fs";
import { normalizeSessionLine } from "@/lib/session/reader";
import { readMessagesPage } from "@/lib/session/messagesPage";
import { decodeCodexStructuredUserText } from "@/lib/runtime/codexStructuredUserText.server";
import { claudeMessageProvenance } from "@/lib/runtime/claudeMessageProvenance";
import { memoryIndex } from "./service";
import { cleanEnvelope } from "./selection";

interface MemoryTurn { role: string; text: string; citationText?: string }

/** A bounded prefix for the opening request and the existing bounded tail reader. */
export function memoryTurnContext(filename: string, engine: "claude" | "codex", latest: string, conversation?: string, provenance?: ReturnType<typeof claudeMessageProvenance>) {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filename, "r");
    const size = fs.fstatSync(fd).size;
    const claudeOrigins = engine === "claude" ? provenance ?? claudeMessageProvenance(filename) : {};
    const terminalOrigins = memoryIndex().terminalContextOrigins(filename, engine, conversation);
    const roleFor = (role: string, text: string, sourceId?: string, offset?: number) => {
      if (role !== "user") return role;
      const nativeOrigin = offset === undefined ? undefined : terminalOrigins.get(offset);
      if (nativeOrigin && nativeOrigin !== "operator") return "machine";
      const origin = engine === "codex" ? decodeCodexStructuredUserText(text).origin?.kind : sourceId ? claudeOrigins[sourceId]?.origin : undefined;
      return origin === "agent" ? "machine" : role;
    };
    const prefix = Buffer.alloc(Math.min(size, 256000));
    fs.readSync(fd, prefix, 0, prefix.length, 0);
    let opening: MemoryTurn | undefined;
    let position = 0;
    for (;;) {
      const end = prefix.indexOf(10, position);
      if (end < 0) break;
      const offset = position, line = prefix.subarray(position, end).toString("utf8"); position = end + 1;
      try {
        const row = JSON.parse(line);
        const sourceId = engine === "claude" && typeof row.uuid === "string" ? row.uuid : undefined;
        for (const { record } of normalizeSessionLine(engine, row)) {
          if (record.kind === "message" && roleFor(record.role, record.text, sourceId, offset) === "user" && cleanEnvelope(record.text) && !/^(# AGENTS\.md|<environment_context>|<permissions instructions>)/.test(record.text.trim())) {
            opening = { role: "user", text: record.text }; break;
          }
        }
      } catch { /* incomplete prefix line */ }
      if (opening) break;
    }
    const page = readMessagesPage({ descriptor: fd, size, engine }, { kinds: new Set(["message"]), roles: new Set(["user", "assistant"]), limit: 16, maxChars: 4000 });
    const recent: MemoryTurn[] = page.records.reverse().map(r => {
      // Keep the full envelope for selection.contextView to separate UI-owned
      // context from operator text without losing the supplied transcript ref.
      const turn: MemoryTurn = { role: roleFor(r.role, r.text, r.sourceId, r.seq), text: r.text };
      // The reader already bounds transcript work. Keep only a bounded tail
      // for local outcome accounting, outside the serialized Jev context.
      if (r.role === "assistant") Object.defineProperty(turn, "citationText", { value: (r.sourceText ?? r.text).slice(-16000), enumerable: false });
      return turn;
    });
    if (recent.at(-1)?.role === "user" && cleanEnvelope(recent.at(-1)!.text) === cleanEnvelope(latest)) recent.pop();
    return opening ? [opening, ...recent.filter(r => r.text !== opening.text)] : recent;
  } catch { return []; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
