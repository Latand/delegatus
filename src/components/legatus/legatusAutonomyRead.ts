"use client";

import { useEffect, useState } from "react";

import { LEGATUS_LOG_LIMIT, LEGATUS_LOG_MAX_AGE_MS } from "@/lib/prototypeReview/legatusDecisionSchema";

/*
 * What the «How far Legatus decides alone» block reads, from the readers that
 * exist (no new route and no new field):
 *
 *  - the installation switch: `GET /api/operator/settings` → `legatus`
 *    (null while nobody has chosen, which is off);
 *  - the issue-report policy, #4739: `GET /api/operator/settings/issue-report-policy`
 *    (owner only), read only while the switch is on, because the policy
 *    delegates nothing while the switch is off;
 *  - Legatus's answers: `GET /api/legatus/decisions?limit=&before=` (owner
 *    only), the log of answers whose author is Legatus. It pages at most 100
 *    rows, keeps the newest 2,000 rows of the last 90 days and gives no total,
 *    so the count is the pages walked to the end: at most 20 requests, sent
 *    one after the other, and only while the block is open.
 *
 * A read that fails is never drawn as «off» or as «zero answers»: each reader
 * has its own «unread» face, and an answer log the caller may not read (403)
 * is left out of the block.
 */

export type SwitchReading = "on" | "off" | "unread";
export type PolicyReading = "on" | "off" | "unread";

export interface LegatusAnswerRow {
  id: string;
  /** ISO time of the answer. */
  at: string;
  /** Canonical project key. */
  project: string;
  /** The first question of the form and what Legatus chose for it. */
  question: string;
  choice: string;
  /** How many further questions the same form held. */
  more: number;
}

export type AnswerLog =
  | { state: "hidden" }
  | { state: "unread" }
  | {
    state: "read";
    /** Log rows authored by Legatus inside the log's window. */
    count: number;
    /**
     * The count is a floor: the log is at its row limit (older answers were
     * dropped) or the walk stopped at its page bound before the log ended.
     */
    atLeast: boolean;
    latest: readonly LegatusAnswerRow[];
  };

/** The most rows the log answers in one page. */
export const ANSWER_PAGE = 100;
/** The log holds at most `LEGATUS_LOG_LIMIT` rows, so this many pages reach its end. */
export const ANSWER_PAGES = Math.ceil(LEGATUS_LOG_LIMIT / ANSWER_PAGE);
export const LATEST_SHOWN = 5;
/** The read window of the log, in days. */
export const ANSWER_WINDOW_DAYS = Math.round(LEGATUS_LOG_MAX_AGE_MS / 86_400_000);
export { LEGATUS_LOG_LIMIT };

const READ_TIMEOUT_MS = 8000;

function within(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]);
}

async function readJson(url: string, signal: AbortSignal): Promise<{ status: number; body: unknown } | null> {
  try {
    const response = await fetch(url, { cache: "no-store", signal: within(signal) });
    const body: unknown = response.ok ? await response.json() : null;
    return { status: response.status, body };
  } catch {
    return null;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export async function readSwitch(signal: AbortSignal): Promise<SwitchReading> {
  const answer = await readJson("/api/operator/settings", signal);
  if (!answer || answer.status !== 200 || !isRecord(answer.body) || !("legatus" in answer.body)) return "unread";
  const { legatus } = answer.body;
  if (legatus === null) return "off";
  return isRecord(legatus) && typeof legatus.enabled === "boolean" ? (legatus.enabled ? "on" : "off") : "unread";
}

export async function readIssueReportPolicy(signal: AbortSignal): Promise<PolicyReading> {
  const answer = await readJson("/api/operator/settings/issue-report-policy", signal);
  if (!answer || answer.status !== 200 || !isRecord(answer.body) || !("policy" in answer.body)) return "unread";
  const { policy } = answer.body;
  if (policy === null) return "off";
  return isRecord(policy) && typeof policy.enabled === "boolean" ? (policy.enabled ? "on" : "off") : "unread";
}

interface AnswerPage {
  rows: LegatusAnswerRow[];
  /** Rows authored by Legatus on this page. */
  authored: number;
  next: string | null;
}

function parsePage(body: unknown): AnswerPage | null {
  if (!isRecord(body) || !Array.isArray(body.decisions) || !(body.nextBefore === null || typeof body.nextBefore === "string")) return null;
  const rows: LegatusAnswerRow[] = [];
  let authored = 0;
  for (const entry of body.decisions as unknown[]) {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.at !== "string" || typeof entry.project !== "string"
      || !Array.isArray(entry.chosen)) return null;
    /* The log holds Legatus's own answers; the author is checked anyway, so a row of another kind is never counted as one. */
    if (!isRecord(entry.decidedBy) || entry.decidedBy.kind !== "legatus") continue;
    authored += 1;
    /* A logged form always has a question; one without is still an answer, drawn under the form's title. */
    const first: unknown = entry.chosen[0];
    if (first === undefined) {
      rows.push({ id: entry.id, at: entry.at, project: entry.project, question: typeof entry.subject === "string" ? entry.subject : "", choice: "", more: 0 });
      continue;
    }
    if (!isRecord(first) || typeof first.question !== "string" || !Array.isArray(first.labels)
      || !first.labels.every((label): label is string => typeof label === "string")) return null;
    rows.push({ id: entry.id, at: entry.at, project: entry.project, question: first.question, choice: first.labels.join(", "), more: entry.chosen.length - 1 });
  }
  return { rows, authored, next: body.nextBefore };
}

/** Walk the log from its newest row to its end: the count and the latest answers. */
export async function readAnswerLog(signal: AbortSignal): Promise<AnswerLog> {
  let before: string | null = null;
  let count = 0;
  const latest: LegatusAnswerRow[] = [];
  for (let page = 0; page < ANSWER_PAGES; page += 1) {
    const url: string = `/api/legatus/decisions?limit=${ANSWER_PAGE}${before ? `&before=${encodeURIComponent(before)}` : ""}`;
    const answer = await readJson(url, signal);
    if (answer?.status === 403) return { state: "hidden" };
    const parsed = answer && answer.status === 200 ? parsePage(answer.body) : null;
    if (!parsed) return { state: "unread" };
    count += parsed.authored;
    if (latest.length < LATEST_SHOWN) latest.push(...parsed.rows.slice(0, LATEST_SHOWN - latest.length));
    if (parsed.next === null) return { state: "read", count, atLeast: count >= LEGATUS_LOG_LIMIT, latest };
    before = parsed.next;
  }
  /* The walk ended before the log did: the count is a floor, drawn as «at least». */
  return { state: "read", count, atLeast: true, latest };
}

export interface LegatusAutonomyReading {
  /** Null until the first read answers. */
  mode: SwitchReading | null;
  policy: PolicyReading | null;
  answers: AnswerLog | null;
}

/**
 * The switch is read on mount, for the summary's word; the policy and the
 * answer log are read each time the block opens (one after the other, so an
 * open block costs one request while the switch is off or the log is short),
 * and an answer from before the block closed again is dropped.
 */
export function useLegatusAutonomy(open: boolean): LegatusAutonomyReading {
  const [reading, setReading] = useState<LegatusAutonomyReading>({ mode: null, policy: null, answers: null });
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const show = (next: Partial<LegatusAutonomyReading>) => { if (!signal.aborted) setReading((held) => ({ ...held, ...next })); };
    void readSwitch(signal).then(async (mode) => {
      show({ mode });
      if (!open || signal.aborted) return;
      /* The policy delegates nothing while the switch is not on, so it is read only then. */
      const policy = mode === "on" ? await readIssueReportPolicy(signal) : null;
      show({ policy });
      show({ answers: await readAnswerLog(signal) });
    });
    return () => controller.abort();
  }, [open]);
  return reading;
}
