"use client";

import { useCallback, useEffect, useState } from "react";

import type { StartContext } from "@/lib/agent/startContext";

/** One learned rule the agent receives; `text` is null where the wording sent is no longer kept. */
export interface StartRule { id: string; text: string | null }

export type StartRules =
  | { state: "reading" }
  | { state: "failed" }
  /** `exact` once the launch recorded what it sent; before that the rules are the most that can go in. */
  | { state: "read"; rules: readonly StartRule[]; exact: boolean };

export interface StartRulesReading { rules: StartRules | null; retry: () => void }

const RETRY_MS = [500, 1_000, 2_000, 4_000, 8_000];

async function readRules(request: object, exact: boolean, signal: AbortSignal): Promise<StartRules | "pending"> {
  const response = await fetch("/api/spawn/context", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
    signal,
  });
  if (response.status === 202) return "pending";
  const body = response.ok ? await response.json() as { rules?: unknown } : null;
  if (!body || !Array.isArray(body.rules)) return { state: "failed" };
  return { state: "read", exact, rules: body.rules as StartRule[] };
}

/**
 * The learned rules behind a start (`POST /api/spawn/context`): before it, the
 * most that can go in for these choices; with a `launchId`, the ones that
 * launch sent, asked again while it settles. Null: nothing to read. The
 * request leaves after the window is on screen, and an answer to an earlier
 * choice is dropped.
 */
export function useStartRules(ask: { engine: string; cwd: string; project: string; context: StartContext } | { launchId: string } | null): StartRulesReading {
  /* The person's own rules are in the window already, so they ask nothing. */
  const request = !ask ? null : "launchId" in ask ? { launchId: ask.launchId } : ask.cwd && (!ask.context.clean || ask.context.role) ? {
    engine: ask.engine,
    cwd: ask.cwd,
    ...(ask.project ? { project: ask.project } : {}),
    startContext: { clean: ask.context.clean, ...(ask.context.clean ? { role: ask.context.role } : {}) },
  } : null;
  const key = request ? JSON.stringify(request) : null;
  const [answers, setAnswers] = useState<ReadonlyMap<string, StartRules>>(() => new Map());
  const settled = key ? answers.get(key)?.state === "read" || answers.get(key)?.state === "failed" : true;
  useEffect(() => {
    if (!key || settled) return;
    const abort = new AbortController();
    const exact = "launchId" in (JSON.parse(key) as object);
    let timer = 0;
    let tries = 0;
    const run = async () => {
      const answer = await readRules(JSON.parse(key) as object, exact, abort.signal).catch((): StartRules => ({ state: "failed" }));
      if (abort.signal.aborted) return;
      /* A launch still settling is asked again, ever more rarely. */
      if (answer === "pending" || (exact && answer.state === "failed" && tries < RETRY_MS.length)) {
        timer = window.setTimeout(() => void run(), RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]);
        tries += 1;
        return;
      }
      setAnswers((current) => new Map(current).set(key, answer));
    };
    timer = window.setTimeout(() => void run(), 0);
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [key, settled, setAnswers]);
  const retry = useCallback(() => {
    setAnswers((current) => {
      const next = new Map(current);
      if (key) next.delete(key);
      return next;
    });
  }, [key, setAnswers]);
  return { rules: key ? answers.get(key) ?? { state: "reading" } : null, retry };
}
