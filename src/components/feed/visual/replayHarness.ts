import { isValidElement, type ReactNode } from "react";

import { projectEngineHostEvent } from "@/lib/runtime/engineHostEvents";
import type { RuntimeEvent } from "@/lib/runtime/engineHost";
import { appendRuntimeLiveTurnDelta, projectRuntimeLiveTurnItem, runtimeLiveTurnItems, type RuntimeLiveTurn } from "@/lib/runtime/liveTurn";

import { advanceMdStream, CodeBlock, createMdStream, mdBlocks, type MdStreamState } from "../markdown";
import { createFeedSession, type Item } from "../parse";
import type { ComponentFailure } from "@/lib/visual/componentSpans";
import { ComponentBlock, ComponentSource, OpenComponentBox } from "./registry";

/*
 * Test support for the live-to-reload acceptance cases
 * (docs/investigations/intelligent-ui.md, section 3, cases 6, 8 and 9): one
 * turn replayed the way the product sees it. The events a host recorded go
 * through the host-event projection and the live-turn reducer in growing
 * prefixes, each live row through the streaming Markdown machine; the
 * transcript lines of the same turn go through the feed reducer and the
 * settled renderer. Both sides are read as the blocks they draw.
 */

export type Drawn =
  | { kind: "component"; lang: string; code: string }
  | { kind: "open"; lang: string }
  | { kind: "code"; code: string };

/** The blocks a rendered Markdown tree draws, in order: components, open component boxes and code blocks. */
export function drawnBlocks(tree: ReactNode): Drawn[] {
  const found: Drawn[] = [];
  const walk = (node: ReactNode): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!isValidElement(node)) return;
    const props = node.props as { lang?: string; code?: string; children?: ReactNode; nodes?: ReactNode };
    if (node.type === ComponentBlock) { found.push({ kind: "component", lang: String(props.lang), code: String(props.code) }); return; }
    if (node.type === OpenComponentBox) { found.push({ kind: "open", lang: String(props.lang) }); return; }
    if (node.type === CodeBlock) { found.push({ kind: "code", code: String(props.code) }); return; }
    walk(props.nodes);
    walk(props.children);
  };
  walk(tree);
  return found;
}

/** Why each registered block that is shown as its source was not drawn, in order. */
export function sourceCauses(tree: ReactNode): { lang: string; cause: ComponentFailure }[] {
  const found: { lang: string; cause: ComponentFailure }[] = [];
  const walk = (node: ReactNode): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!isValidElement(node)) return;
    const props = node.props as { lang?: string; cause?: ComponentFailure; children?: ReactNode; nodes?: ReactNode };
    if (node.type === ComponentSource) { found.push({ lang: String(props.lang), cause: props.cause! }); return; }
    walk(props.nodes);
    walk(props.children);
  };
  walk(tree);
  return found;
}

export interface LiveRowState {
  partKey: string | null;
  phase: "streaming" | "awaiting-echo";
  text: string;
  /** What the live row draws at this point. */
  drawn: Drawn[];
  /** What the same text draws through the settled renderer the feed uses for a completed live row. */
  settled: Drawn[];
}

export interface LiveStep {
  /** The recorded event this state follows. */
  event: RuntimeEvent["kind"];
  rows: LiveRowState[];
}

/**
 * The live feed after each recorded host event. Each delta and item goes
 * through `projectEngineHostEvent`, whose payload is what the Viewer's reducer
 * receives, and then through the live-turn reducer.
 */
export function replayLive(events: readonly RuntimeEvent[], conversationId = "conversation_replay", hostKey = "claude:replay"): LiveStep[] {
  let live: RuntimeLiveTurn | null = null;
  const streams = new Map<string, MdStreamState>();
  const steps: LiveStep[] = [];
  for (const event of events) {
    if (event.kind !== "delta" && event.kind !== "item") continue;
    const input = projectEngineHostEvent(conversationId, hostKey, event);
    if (!input) continue;
    const payload = input.payload as { turnId?: string; text?: string; partKey?: string; item?: unknown; phase?: "started" | "completed" };
    const turnId = payload.turnId ?? "unknown";
    live = event.kind === "delta"
      ? appendRuntimeLiveTurnDelta(live, turnId, payload.text ?? "", null, payload.partKey ?? null)
      : projectRuntimeLiveTurnItem(live, turnId, payload.item, payload.phase ?? "completed", null);
    const rows = runtimeLiveTurnItems(live).filter((item) => !item.tool).map((item, index) => {
      const key = item.partKey ?? item.itemId ?? `row:${index}`;
      let stream = streams.get(key);
      if (!stream) streams.set(key, stream = createMdStream());
      const components = Boolean(item.partKey);
      return {
        partKey: item.partKey ?? null,
        phase: item.phase,
        text: item.text,
        drawn: drawnBlocks(advanceMdStream(stream, item.text, item.phase === "streaming", { components })),
        settled: drawnBlocks(mdBlocks(item.text, 0, { components })),
      };
    });
    steps.push({ event: event.kind, rows });
  }
  return steps;
}

export interface SettledRow {
  kind: Item["kind"];
  drawn: Drawn[];
}

/** The transcript lines of the same turn after a fresh read: the feed reducer's items and what each assistant row draws. */
export function replayTranscript(lines: string[], engine: "claude" | "codex"): SettledRow[] {
  const session = createFeedSession({ engine, fmt: engine, cwd: "/workspace/orbit", showSvc: false, lineFilter: "" } as Parameters<typeof createFeedSession>[0]);
  return session.feed(lines, 0, true).items.map(({ item }) => ({
    kind: item.kind,
    drawn: item.kind === "prose" ? drawnBlocks(mdBlocks(item.text, 0, { components: true })) : [],
  }));
}

/** Text in pieces of `size` characters, the way a stream delivers it. */
export function pieces(text: string, size = 9): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length; at += size) out.push(text.slice(at, at + size));
  return out;
}
