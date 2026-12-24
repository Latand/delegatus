import type { RuntimeLiveTurnItem } from "@/lib/runtime/liveTurn";
import { visualArgs } from "@/lib/visual/tool";

import { normalizeEdit } from "../diff";
import { timestampMilliseconds } from "../duration";
import { isToolSchemaLoader } from "../tools";
import { boundedToolArguments } from "../toolRedaction";
import { claudeCall } from "./claude";
import { codexCall } from "./codex";
import { agentLinks, shownFigure, viewerCall } from "./facts";
import type { CallItem, CallState, ConversationItem } from "./types";

/* The turn as the engine streams it, brought to the same items as the
   transcript. A live row and the recorded one that replaces it have one key,
   so nothing moves when the record arrives. */

const STATES: Record<string, CallState> = { run: "running", ok: "done", err: "failed", unknown: "unknown" };

function liveCall(source: RuntimeLiveTurnItem, tool: NonNullable<RuntimeLiveTurnItem["tool"]>, at: number | null, id: string): CallItem {
  const facts = (tool.engine === "codex" ? codexCall : claudeCall)(tool.name, tool.args, normalizeEdit(tool.name, tool.args));
  const viewer = viewerCall(facts, visualArgs(tool.name, tool.args) ?? boundedToolArguments(tool.args), null);
  const ended = timestampMilliseconds(source.completedAt);
  const state = STATES[tool.status] ?? "unknown";
  return {
    kind: "call", key: `c:${id}`, anchorKey: null, at, id, facts, state,
    durationMs: state !== "running" && at !== null && ended !== null ? Math.max(0, ended - at) : null,
    context: null, cause: "", ...agentLinks(facts, viewer, null), pictures: [], viewer, line: null,
  };
}

const items = new WeakMap<RuntimeLiveTurnItem, ConversationItem | null>();

export function liveItem(source: RuntimeLiveTurnItem, index: number): ConversationItem | null {
  const known = items.get(source);
  if (known !== undefined) return known;
  const id = source.itemId ?? `live-${index}`;
  const at = timestampMilliseconds(source.startedAt);
  const base = { anchorKey: null, at };
  let item: ConversationItem | null = null;
  if (source.omittedItems && !source.tool && !source.text.trim()) {
    item = { ...base, kind: "notice", key: `l:${id}`, event: "earlier", text: "", label: "", failure: null, count: source.omittedItems, entry: null };
  } else if (source.tool) {
    item = isToolSchemaLoader(source.tool.name) ? null : shownFigure(liveCall(source, source.tool, at, id));
  } else if (source.text.trim()) {
    item = { ...base, kind: "answer", key: `a:${id}`, text: source.text, turnMs: null, streaming: source.phase === "streaming", ...(source.omittedChars ? { omitted: source.omittedChars } : {}), ...(source.partKey ? {} : { plain: true as const }) };
  }
  items.set(source, item);
  return item;
}
