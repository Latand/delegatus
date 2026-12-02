import { decisionsRequest, decideWithOpenAi, decideWithPlan, decisionsCostCeilingUsd } from "@/lib/openaiServices/decisions";
import { dispatchClassifier, ClassifierUnavailable, type ClassifierTarget, type ResolveClassifier } from "@/lib/openaiServices/dispatch";
import type { ClassifierProvider } from "@/lib/openaiServices/policy";
import { JEV_ENDPOINT, JEV_INPUT_PRICE_USD, JevError } from "@/lib/asks/jev";
import { groundedRequest, memoryGate, selectOffers, type Candidate, type SelectionInput } from "./selection";

import type { MemoryTurnReason } from "./viewTypes";

export interface InjectionInput extends Omit<SelectionInput, "candidates"> {
  origin: string; project: string; conversation: string; requestId: string;
}
export interface InjectionPorts {
  provider?: ClassifierProvider;
  resolve?: ResolveClassifier;
  enabled(): boolean;
  ownsTraffic(): boolean;
  candidates(deadline: number): Candidate[] | Promise<Candidate[]>;
  reserve(ceiling: number): boolean;
  decide(body: ReturnType<typeof groundedRequest>, signal: AbortSignal, target: ClassifierTarget, authorize: () => boolean): Promise<{ scores: Record<string, number>; cost: number }>;
  settle(cost: number, ceiling: number, dispatched: boolean): void;
  record(entries: Array<Candidate & { score: number }>): void;
  activity?(event: "decisions" | "skipped" | "failed" | "noCandidates" | "noMatches" | "prepared"): void;
  reason?(reason: MemoryTurnReason, phase: "preparation" | "candidates" | "decision"): void;
  timeoutMs?: number;
  deadline?: number;
  signal?: AbortSignal;
}

/** No error can turn an optional memory offer into a failed operator turn. */
export async function injectMemory(input: InjectionInput, ports: InjectionPorts): Promise<string> {
  let outcome: "skipped" | "failed" | "noCandidates" | "noMatches" | "prepared" = "skipped";
  let reason: MemoryTurnReason = "invalidTurn";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let phase: "preparation" | "candidates" | "decision" = "preparation";
  const abort = new AbortController();
  const cancel = () => abort.abort();
  ports.signal?.addEventListener("abort", cancel, { once: true });
  const deadline = Math.min(ports.deadline ?? Infinity, performance.now() + Math.min(1500, ports.timeoutMs ?? 1500));
  const interruption = () => ports.signal?.aborted && performance.now() < deadline ? "cancelled" : "timeout";
  try {
    if (ports.signal?.aborted) { reason = interruption(); return ""; }
    if (!ports.enabled()) { reason = "projectOff"; return ""; }
    if (!memoryGate({ ...input, enabled: true })) return "";
    if (!ports.ownsTraffic()) { reason = "notOwner"; return ""; }
    if (performance.now() >= deadline) { reason = "timeout"; return ""; }
    phase = "candidates";
    const expired = new Promise<never>((_, reject) => {
      abort.signal.addEventListener("abort", () => reject(new JevError("timeout", "memory deadline expired")), { once: true });
    });
    void expired.catch(() => {}); // A synchronous candidate read can throw before the race starts.
    timer = setTimeout(cancel, Math.max(0, deadline - performance.now()));
    const candidates = await Promise.race([expired, ports.candidates(deadline)]);
    if (abort.signal.aborted) { reason = interruption(); return ""; }
    if (performance.now() >= deadline) { reason = "timeout"; return ""; }
    if (!ports.enabled()) { reason = "projectOff"; return ""; }
    if (!ports.ownsTraffic()) { reason = "notOwner"; return ""; }
    if (!candidates.length) { outcome = reason = "noCandidates"; return ""; }
    const body = groundedRequest({ ...input, candidates });
    if (performance.now() >= deadline) { reason = "timeout"; return ""; }
    phase = "decision";
    const { value: verdict } = await dispatchClassifier({
      resolve: ports.resolve ?? (() => ({ provider: ports.provider ?? "openrouter", apiKey: "" })),
      deadline, signal: abort.signal, enabled: () => ports.enabled() && ports.ownsTraffic(),
      ceiling: provider => Math.max(.01, provider === "openai" ? decisionsCostCeilingUsd(decisionsRequest(body))
        : (4096 + Buffer.byteLength(JSON.stringify(body))) * JEV_INPUT_PRICE_USD),
      reserve: ports.reserve, settle: ports.settle,
      send: async (target, authorize) => {
        const value = await Promise.race([expired, ports.decide(body, abort.signal, target, authorize)]);
        if (!Number.isFinite(value.cost) || value.cost < 0) throw new JevError("shape", "missing usage");
        return value;
      },
      cost: value => value.cost,
    });
    try { ports.activity?.("decisions"); } catch { /* optional ledger */ }
    if (abort.signal.aborted || performance.now() >= deadline) { reason = interruption(); return ""; }
    if (!ports.enabled()) { reason = "projectOff"; return ""; }
    if (!ports.ownsTraffic()) { reason = "notOwner"; return ""; }
    const result = selectOffers(candidates, verdict.scores);
    outcome = reason = result.entries.length ? "prepared" : "noMatches";
    if (result.entries.length) ports.record(result.entries);
    return result.block;
  } catch (error) {
    if (error instanceof ClassifierUnavailable) { reason = error.reason; return ""; }
    outcome = "failed";
    reason = ports.signal?.aborted || (error instanceof JevError && error.code === "timeout") ? interruption() : "failed";
    return "";
  }
  finally { clearTimeout(timer); ports.signal?.removeEventListener("abort", cancel); abort.abort();
    try { ports.reason?.(reason, phase); } catch { /* optional status */ }
    try { ports.activity?.(outcome); } catch { /* optional ledger */ }
  }
}

export async function decideMemories(body: ReturnType<typeof groundedRequest>, key: string, signal: AbortSignal, provider: ClassifierProvider = "openrouter", request: typeof fetch = fetch, authorize = () => !signal.aborted) {
  if (provider === "chatgpt-plan") return decideWithPlan(decisionsRequest(body), signal, authorize);
  if (provider === "openai") return decideWithOpenAi(decisionsRequest(body), { apiKey: key, signal, fetch: request });
  let response: Response;
  try {
    response = await request(JEV_ENDPOINT, { method: "POST", redirect: "error", signal,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch { throw new JevError(signal.aborted ? "timeout" : "network", "memory decision unavailable"); }
  if (!response.ok) throw new JevError("http", "memory decision unavailable", response.status);
  let result;
  try { result = await response.json(); }
  catch (error) { throw new JevError(signal.aborted ? "timeout" : error instanceof SyntaxError ? "shape" : "network", "memory decision unreadable", response.status); }
  const cost = result?.usage?.cost;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) throw new JevError("shape", "missing usage", response.status);
  const scores: Record<string, number> = {};
  for (const id of Object.keys(body.questions)) {
    const score = result?.answers?.[id]?.noul;
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) throw new JevError("shape", "invalid decision", response.status, cost);
    scores[id] = score;
  }
  return { scores, cost };
}
