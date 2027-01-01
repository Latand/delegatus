import { isViewerMcpServer } from "@/lib/mcp/presentation";

export const OPEN_LINKED_SETTINGS_EVENT = "delegatus:open-linked-settings";

export function openLinkedSettings(): void {
  window.dispatchEvent(new Event(OPEN_LINKED_SETTINGS_EVENT));
}

export const LINK_RESULT_EVENT = "delegatus:link-result";
export type LinkHint = { origin: string } | { ticket: string; conversation: string };

/** Read only tool output envelopes. The server independently checks the
 * one-use ticket against the conversation and supplies the actual target. */
export function previewTicket(line: string): string | null {
  if (!line.includes("linkPreview")) return null;
  try {
    const row = JSON.parse(line);
    const item = row.payload?.item ?? row.payload;
    let output: unknown;
    if (row.type === "event_msg" && item?.type === "mcp_tool_call_end" && item.invocation?.tool === "link_propose"
      && isViewerMcpServer(item.invocation.server) && !item.result?.Ok?.isError) {
      output = item.result?.Ok?.content;
    } else if (row.type === "response_item" && ["function_call_output", "custom_tool_call_output"].includes(item?.type)) {
      output = item.output;
    } else if (row.type === "user" && Array.isArray(row.message?.content)) {
      output = row.message.content.filter((part: { type: string }) => part.type === "tool_result");
    }
    if (!output) return null;
    const text = typeof output === "string" ? output : JSON.stringify(output);
    return /"linkPreview"\s*:\s*"([a-f0-9]{32})"/.exec(text.replaceAll("\\", ""))?.[1] ?? null;
  } catch { return null; }
}
