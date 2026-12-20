import { providerOpen, type ProviderOpen } from "./providerOpens";
import { redactTranscriptText } from "@/components/feed/toolRedaction";
import type { ExternalRelayProgress } from "./protocol";
export type EphemeralAgentEvent =
  | { type: "provider_open"; open: ProviderOpen }
  | { type: "note"; text: string }
  | { type: "tool"; phase: "start" | "done"; tool: string; ok: boolean | null }
  | { type: "violation"; detail: "unexpected Codex item" | "unexpected Claude tools" | "unexpected Claude tool" };
export function mapAgentLine(
  engine: "claude" | "codex",
  line: string,
  profile: { webSearch: boolean; session?: boolean; imageGeneration?: boolean } = { webSearch: false },
): EphemeralAgentEvent[] {
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(line);
  } catch {
    return [];
  }
  if (engine === "codex") {
    if (typeof event.type === "string" && event.type.startsWith("item.")) {
      const item = event.item as Record<string, unknown> | undefined;
      if (
        !item ||
        !["agent_message", "reasoning", "error", ...(profile.webSearch ? ["web_search"] : []), ...(profile.session ? ["context_compaction"] : []), ...(profile.imageGeneration ? ["image_generation", "image_generation_call"] : [])].includes(String(item.type))
      )
        return [{ type: "violation", detail: "unexpected Codex item" }];
      // Native tool progress is admitted only by the negotiated run profile.
      if (item.type === "web_search" || item.type === "image_generation" || item.type === "image_generation_call") {
        if (event.type !== "item.started" && event.type !== "item.completed") return [];
        const open = item.type === "web_search" ? providerOpen(item, event.type === "item.started" ? "start" : "done") : null;
        return [...(open ? [{ type: "provider_open" as const, open }] : []),
          { type: "tool", phase: event.type === "item.started" ? "start" : "done", tool: item.type === "web_search" ? "web_search" : "image_generation", ok: null }];
      }
      if (
        event.type === "item.completed" &&
        item.type === "agent_message" &&
        typeof item.text === "string"
      ) {
        try {
          JSON.parse(item.text);
          return [];
        } catch {
          return [{ type: "note", text: item.text }];
        }
      }
    }
    return [];
  }
  if (event.type === "system" && event.subtype === "init") {
    const tools = event.tools;
    const servers = event.mcp_servers;
    const expected = profile.webSearch ? ["StructuredOutput", "WebSearch"] : ["StructuredOutput"];
    if (
      !Array.isArray(tools) ||
      tools.length !== expected.length ||
      !expected.every((name) => tools.includes(name)) ||
      !Array.isArray(servers) ||
      servers.length !== 0
    )
      return [{ type: "violation", detail: "unexpected Claude tools" }];
  }
  if (event.type !== "assistant") return [];
  const message = event.message as { content?: unknown } | undefined;
  if (!Array.isArray(message?.content)) return [];
  const events: EphemeralAgentEvent[] = [];
  for (const block of message.content as Record<string, unknown>[]) {
    if (block.type === "tool_use" && block.name === "WebSearch" && profile.webSearch) {
      events.push({ type: "tool", phase: "start", tool: "web_search", ok: null });
      continue;
    }
    if (block.type === "tool_use" && block.name !== "StructuredOutput")
      return [{ type: "violation", detail: "unexpected Claude tool" }];
    if (block.type === "text" && typeof block.text === "string")
      events.push({ type: "note", text: block.text });
  }
  return events;
}
export function progressForEvent(
  event: EphemeralAgentEvent,
): ExternalRelayProgress | null {
  if (event.type === "violation" || event.type === "provider_open") return null;
  const raw =
    event.type === "note"
      ? (event.text.split(/\r\n|\r|\n/).find((line) => line.trim()) ?? "")
      : event.tool;
  const label = redactTranscriptText(raw)
    .replace(/\s+/g, " ")
    .trim();
  const shortened = Array.from(label).slice(0, 160).join("");
  if (!shortened) return null;
  return {
    kind:
      event.type === "note"
        ? "note"
        : event.phase === "start"
          ? "tool_start"
          : "tool_done",
    label: shortened,
    tool:
      event.type === "tool"
        ? Array.from(event.tool).slice(0, 64).join("")
        : null,
    status:
      event.type === "tool"
        ? event.phase === "start"
          ? "running"
          : event.ok === false
            ? "failed"
            : "completed"
        : null,
    at: new Date().toISOString(),
  };
}

/** Removes the requested progress line from the start of a reply. The prompt
 * asks for that line as its own message before the JSON answer, so it is
 * narration wherever it appears. Each leading line that repeats a line of the
 * note goes, with the blank lines around it; a reply that held nothing else is
 * left without text, which no check accepts as an answer. Mention offsets
 * (Unicode scalars) move with the text, and mentions inside the removed lines
 * are dropped. Other answers pass unchanged. */
export function withoutProgressNote(answer: unknown, note: string): unknown {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return answer;
  const raw = answer as Record<string, unknown>;
  if (raw.action !== "reply" || typeof raw.text !== "string") return answer;
  const key = (line: string) => line.replace(/\s+/gu, " ").trim();
  const noteLines = new Set(note.split(/\r\n|\r|\n/u).map(key).filter(Boolean));
  const text = raw.text;
  let cut = 0, removed = false;
  while (cut < text.length) {
    const line = /^[^\r\n]*(?:\r\n|\r|\n)?/u.exec(text.slice(cut))![0];
    const value = key(line);
    if (value && !noteLines.has(value)) break;
    removed ||= !!value;
    cut += line.length;
  }
  if (!removed) return answer;
  const removedScalars = [...text.slice(0, cut)].length;
  const result: Record<string, unknown> = { ...raw, text: text.slice(cut) };
  if (Array.isArray(raw.mentions)) result.mentions = raw.mentions.flatMap((mention: unknown) => {
    const offset = mention && typeof mention === "object" ? (mention as { offset?: unknown }).offset : undefined;
    // A malformed mention stays for the answer check to refuse.
    if (typeof offset !== "number") return [mention];
    return offset < removedScalars ? [] : [{ ...(mention as object), offset: offset - removedScalars }];
  });
  return result;
}
