"use client";

import { useEffect, useState } from "react";

import { RECEIPT_TEXT_SUMMARY_LIMIT } from "@/components/runtime/deliveryState";

/** Between two tries at a read that failed. */
const RETRY_MS = 5_000;
const KEPT = 64;

/** What the server answered: the words, or null when it no longer holds them. */
const answers = new Map<string, string | null>();

async function readFullText(operationId: string, signal: AbortSignal): Promise<string | null> {
  const query = new URLSearchParams({ operationId, text: "1" });
  const response = await fetch(`/api/runtime/delivery-progress?${query}`, { cache: "no-store", signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json() as { texts?: { operationId?: unknown; text?: unknown }[] };
  const text = body.texts?.find((row) => row.operationId === operationId)?.text;
  return typeof text === "string" ? text : null;
}

/**
 * The full words of a message whose row holds a runtime receipt's summary,
 * which the journal cuts at {@link RECEIPT_TEXT_SUMMARY_LIMIT} characters.
 * The registry keeps the words, so they are read once per operation. Until
 * they are here `whole` is false and the row marks the cut.
 */
export function useFullDeliveryText(operationId: string, summary: string): { text: string; whole: boolean } {
  const cut = summary.length === RECEIPT_TEXT_SUMMARY_LIMIT;
  const [, redraw] = useState(0);
  useEffect(() => {
    if (!cut || answers.has(operationId)) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const text = await readFullText(operationId, controller.signal);
        if (controller.signal.aborted) return;
        if (answers.size >= KEPT) answers.delete(answers.keys().next().value!);
        answers.set(operationId, text);
        redraw((count) => count + 1);
      } catch {
        if (!controller.signal.aborted) timer = setTimeout(() => void read(), RETRY_MS);
      }
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [cut, operationId]);
  if (!cut) return { text: summary, whole: true };
  const full = answers.get(operationId);
  // Another operation's words never stand in for this message's.
  return full?.startsWith(summary) ? { text: full, whole: true } : { text: summary, whole: false };
}

/** Tests only. */
export function resetFullDeliveryTextForTests(): void {
  answers.clear();
}
