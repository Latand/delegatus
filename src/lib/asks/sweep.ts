import { askDecisionsCeilingUsd } from "@/lib/openaiServices/decisions";
import { ClassifierUnavailable, dispatchClassifier, type ResolveClassifier } from "@/lib/openaiServices/dispatch";
import type { ClassifierProvider } from "@/lib/openaiServices/policy";
import crypto from "node:crypto";

import type { FinalAssistantMessage } from "@/lib/scanner/lastAssistantMessage";

import { askGist, askSkipReason } from "./gist";
import { ASK_THRESHOLD, jevCostCeilingUsd, JEV_TIMEOUT_MS, type JevVerdict } from "./jev";
import { spendMonth, type OperatorAskRecord, type OperatorAsksFileV1 } from "./store";

/*
 * One pass of the "Asks you" classifier (docs/research/attention-classifier.md
 * §7.1). For each conversation whose turn has ended, the last text the agent
 * wrote is classified unless a filter or the monthly cap prevents it, or the
 * same words were already scored; an answer at or over the threshold records
 * an ask. An explicit provider failure permits one alternate within the same
 * deadline. An uncertain send remains seen and conservatively charged.
 *
 * The send is written ahead of the call: the message marked seen and its
 * largest possible cost counted, then settled to what the call cost once it
 * answers. A state write that fails after the call, or a process that dies
 * during it, leaves the ceiling counted and the message never sent again; a
 * send that cannot be recorded is not made. A state file that cannot be read
 * holds a spend nobody knows, so it counts as a cap reached: nothing is sent.
 */

/** A message older than this when the sweep first sees it is history. */
export const ASK_MAX_AGE_MS = 30 * 60_000;

/** One conversation as the sweep sees it. */
export interface AskCandidate {
  /** The durable conversation id, or the transcript path. */
  subject: string;
  conversationId: string | null;
  path: string;
  project: string;
  role: string | null;
  title: string | null;
  /** The agent is working: its turn has not ended. */
  working: boolean;
  /** A structured reason already holds: a question, a plan, a prompt. */
  structuredAsk: boolean;
  /** Epoch ms the latest turn started, when known. */
  lastTurnStartedAt: number | null;
}

export interface AskSweepPorts {
  now(): Date;
  /** The operator's switch and cap as they stand now. Read before every
      call, so a switch turned off mid-sweep sends nothing more. */
  settings(): { enabled: boolean; capUsd: number };
  /** When the switch turned on: nothing older is sent. */
  enabledSince: number | null;
  apiKey?: string | null;
  resolve?: ResolveClassifier;
  candidates: readonly AskCandidate[];
  finalMessage(candidate: AskCandidate): FinalAssistantMessage | null;
  classify(text: string, apiKey: string, provider?: ClassifierProvider, signal?: AbortSignal, authorize?: () => boolean): Promise<JevVerdict>;
  read(): OperatorAsksFileV1;
  write(mutation: (file: OperatorAsksFileV1) => void): void;
  /** Called once a new ask is recorded, so the board reads it without waiting. */
  onAsk?(ask: OperatorAskRecord): void;
}

export interface AskSweepResult {
  classified: number;
  asks: OperatorAskRecord[];
  skipped: number;
  capped: number;
  failed: number;
  /** The state file could not be read, so nothing was sent. */
  unreadable: boolean;
}

function bodyKey(text: string): string {
  return `body:${crypto.createHash("sha1").update(text.trim()).digest("hex").slice(0, 20)}`;
}

export function askId(subject: string, messageId: string): string {
  return `ask:${subject}:${messageId}`;
}

/**
 * `sent` is the caller's record of every message this process has sent, by
 * seen key to the message's time, kept for the life of the process: a message
 * is never sent twice here even while the state file cannot be written. A key
 * leaves it once its message is too old to be sent at all.
 */
export async function runAskSweep(ports: AskSweepPorts, sent: Map<string, number> = new Map()): Promise<AskSweepResult> {
  const result: AskSweepResult = { classified: 0, asks: [], skipped: 0, capped: 0, failed: 0, unreadable: false };
  if (!ports.settings().enabled) return result;
  const resolve: ResolveClassifier = ports.resolve ?? (() => {
    const { apiKey } = ports;
    return apiKey ? { provider: "openrouter", apiKey } : null;
  });
  if (!resolve()) return result;
  const horizon = ports.now().getTime() - ASK_MAX_AGE_MS;
  for (const [key, messageAt] of sent) if (messageAt < horizon) sent.delete(key);
  let state: OperatorAsksFileV1;
  try {
    state = ports.read();
  } catch {
    result.unreadable = true;
    return result;
  }
  const seen = new Set(state.seen);
  for (const candidate of ports.candidates) {
    if (candidate.working || candidate.structuredAsk) continue;
    const message = ports.finalMessage(candidate);
    if (!message) continue;
    const now = ports.now();
    /* The message must end the latest turn: one written before the latest
       prompt was already answered. */
    if (candidate.lastTurnStartedAt !== null && message.ts < candidate.lastTurnStartedAt) continue;
    if (now.getTime() - message.ts > ASK_MAX_AGE_MS) continue;
    if (ports.enabledSince !== null && message.ts < ports.enabledSince) continue;
    const seenKey = `${candidate.subject}:${message.id}`;
    if (seen.has(seenKey) || sent.has(seenKey)) continue;
    const skip = message.engineError ? "engine-error" : askSkipReason(message.text);
    if (skip) {
      ports.write((file) => { file.seen.push(seenKey); });
      seen.add(seenKey);
      result.skipped += 1;
      continue;
    }
    const settings = ports.settings();
    if (!settings.enabled) break;
    const resolved = resolve();
    if (!resolved) break;
    const digest = bodyKey(message.text);
    const scoreKey = (provider: ClassifierProvider) => provider === "openrouter" ? digest : provider + ":" + digest;
    const askFor = (score: number): OperatorAskRecord | null => score >= ASK_THRESHOLD ? {
      id: askId(candidate.subject, message.id),
      subject: candidate.subject,
      conversationId: candidate.conversationId,
      path: candidate.path,
      project: candidate.project,
      role: candidate.role,
      title: candidate.title,
      messageId: message.id,
      messageAt: message.ts,
      gist: askGist(message.text),
      score,
      recordedAt: ports.now().toISOString(),
    } : null;
    const record = (ask: OperatorAskRecord | null) => {
      if (!ask) return;
      result.asks.push(ask);
      ports.onAsk?.(ask);
    };
    /* Words already judged, by this agent before or by another, are judged
       the same again without a call: a question repeated after the operator
       answered is a new ask. */
    const known = ports.read().scores[scoreKey(resolved.provider)];
    if (known !== undefined) {
      const ask = askFor(known);
      ports.write((file) => {
        file.seen.push(seenKey);
        if (ask && !file.asks.some((held) => held.id === ask.id)) file.asks.push(ask);
      });
      seen.add(seenKey);
      result.skipped += 1;
      record(ask);
      continue;
    }
    const deadline = performance.now() + JEV_TIMEOUT_MS;
    const signal = AbortSignal.timeout(JEV_TIMEOUT_MS);
    let month = spendMonth(now);
    let verdict: JevVerdict;
    let textKey: string;
    try {
      const classified = await dispatchClassifier({
        resolve, deadline, signal, enabled: () => ports.settings().enabled,
        ceiling: provider => provider === "openai" ? askDecisionsCeilingUsd(message.text) : jevCostCeilingUsd(message.text),
        reserve: ceiling => {
          let admitted = false;
          ports.write(file => {
            if (file.seen.includes(seenKey) && !seen.has(seenKey)) throw new ClassifierUnavailable("cancelled");
            if (ceiling > 0 && file.spend.usd + ceiling > ports.settings().capUsd) return;
            if (!seen.has(seenKey)) file.seen.push(seenKey);
            month = file.spend.month;
            file.spend.calls++;
            file.spend.usd += ceiling;
            admitted = true;
          });
          if (admitted) { seen.add(seenKey); sent.set(seenKey, message.ts); }
          return admitted;
        },
        send: (target, authorize) => ports.classify(message.text, target.apiKey, target.provider, signal, authorize),
        cost: value => value.costUsd,
        settle: (cost, ceiling, dispatched) => ports.write(file => {
          if (file.spend.month !== month) return;
          file.spend.usd = Math.max(0, file.spend.usd - ceiling + cost);
          if (!dispatched) file.spend.calls--;
        }),
      });
      verdict = classified.value;
      textKey = scoreKey(classified.provider);
    } catch (error) {
      if (error instanceof ClassifierUnavailable && error.reason === "capped") {
        ports.write(file => { if (!file.seen.includes(seenKey)) file.seen.push(seenKey); file.spend.capped++; });
        seen.add(seenKey);
        result.capped++;
      } else result.failed++;
      continue;
    }
    const ask = askFor(verdict.score);
    ports.write((file) => {
      delete file.scores[textKey];
      file.scores[textKey] = verdict.score;
      if (ask && !file.asks.some((held) => held.id === ask.id)) file.asks.push(ask);
    });
    result.classified += 1;
    record(ask);
  }
  return result;
}
