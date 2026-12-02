import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { cooperativeSlice, type CooperativeSliceOptions } from "@/lib/cooperative";
import { classifierPolicy, type ClassifierProvider } from "@/lib/openaiServices/policy";
import { roleMemoryEnabled } from "./settings";
import { ruleLine } from "./roleConsolidate";
import { learnedRulesByteCounter } from "./roleRender";
import type { RoleMemoryRule } from "./roleTypes";
import { countSelectionCall, reserveSelectionSpend, settleSelectionSpend } from "./roleSelectionSpend";
import { emptySelectionEvidence, configuredRoleSelectionProvider, RoleSelectionProviderError, type RoleSelectionProvider, type SelectionEvidence } from "./roleSelectionProvider";

export const MEMORY_SELECTION_DEADLINE_MS = 3_000;
export const SHADOW_BLOCK_MAX_BYTES = 24_000;
export const ROLE_SELECTION_THRESHOLD = 0.02;
export type SelectionScopes = readonly { scope: string; rules: readonly RoleMemoryRule[] }[];
type Scopes = SelectionScopes;
export interface ShadowSelection { selector: "whole" | "bm25" | "jev"; selectorVersion: string; reason: string; scores: [string, number][]; shadowIds: string[]; evidence?: SelectionEvidence }
type Options = { apiKey?: string | null; fetch?: typeof fetch; signal?: AbortSignal; timeoutMs?: number; now?: () => Date; provider?: RoleSelectionProvider; cooperative?: CooperativeSliceOptions };
type Checkpoint = ReturnType<typeof cooperativeSlice>;
const stop = new Set("the and for with from this that before after when then into every only its any are not all one each has was have than your you of to in on at by is it as an a or be do".split(" "));
const terms = (text: string) => (text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(term => !stop.has(term));
const points = (text: string) => [...text].length;
const failure = (reason: string): ShadowSelection => ({ selector: "whole", selectorVersion: "1", reason, scores: [], shadowIds: [] });
export function alwaysOn(rules: readonly RoleMemoryRule[]): Set<string> {
  let reserved = 0;
  const kept = rules.filter(rule => rule.keptByOperatorAt);
  // The source records who supplied the evidence. A later agent rewrite owns
  // the current wording, so the old typed decision no longer gives that text
  // operator priority.
  const typed = rules.filter(rule => !rule.keptByOperatorAt && rule.source?.origin === "decision" && rule.source.author === "typed"
    && !rule.wordingRevision && rule.revisedBy?.by !== "agent");
  return new Set([...kept, ...typed].filter(rule => {
    const length = points(ruleLine(rule)) + (reserved ? 1 : 0);
    if (reserved + length > 3_000) return false;
    reserved += length;
    return true;
  }).map(rule => rule.id));
}

async function bm25(rules: readonly RoleMemoryRule[], brief: string, checkpoint: Checkpoint): Promise<number[]> {
  const query = new Set(terms(brief));
  const documents: Map<string, number>[] = [], lengths: number[] = [];
  const frequencies = new Map<string, number>();
  for (let i = 0; i < rules.length; i++) {
    const pending = checkpoint(); if (pending) await pending;
    const counts = new Map<string, number>();
    const words = terms(rules[i].rule);
    for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
    for (const word of query) if (counts.has(word)) frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
    documents.push(counts); lengths.push(words.length);
  }
  const mean = lengths.reduce((a, b) => a + b, 0) / (rules.length || 1) || 1;
  const words = [...query];
  const scores: number[] = [];
  for (let i = 0; i < documents.length; i++) {
    const pending = checkpoint(); if (pending) await pending;
    const doc = documents[i];
    let score = 0;
    for (const word of words) {
      const tf = doc.get(word) ?? 0, df = frequencies.get(word) ?? 0;
      score += Math.log(1 + (rules.length - df + 0.5) / (df + 0.5)) * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * lengths[i] / mean));
    }
    scores.push(score);
  }
  return scores;
}

export async function packRoleSelection(scopes: Scopes, rules: RoleMemoryRule[], scores: number[], threshold: number, signal: AbortSignal, checkpoint: Checkpoint = cooperativeSlice(signal)): Promise<Pick<ShadowSelection, "scores" | "shadowIds">> {
  const protectedIds = alwaysOn(rules);
  const selected = new Set(protectedIds);
  const byteCount = await learnedRulesByteCounter(scopes, protectedIds, checkpoint);
  let chars = 0;
  const order = rules.map((rule, rank) => ({ rule, rank, score: scores[rank] })).sort((a, b) => b.score - a.score || a.rank - b.rank || a.rule.id.localeCompare(b.rule.id));
  for (let i = 0; i < order.length; i++) {
    const pending = checkpoint(); if (pending) await pending;
    const { rule, score } = order[i];
    if (selected.has(rule.id) || score < threshold) continue;
    const length = points(ruleLine(rule)) + (chars ? 1 : 0);
    if (chars + length > 9_000) continue;
    if (!byteCount.add(rule.id, SHADOW_BLOCK_MAX_BYTES)) continue;
    selected.add(rule.id);
    chars += length;
  }
  return { shadowIds: rules.filter(rule => selected.has(rule.id)).map(rule => rule.id), scores: rules.flatMap((rule, i) => selected.has(rule.id) && !protectedIds.has(rule.id) ? [[rule.id, Math.round(scores[i] * 1000) / 1000] as [string, number]] : []) };
}

/** The adapter's real requests run against an injected fetch in tests. */
export async function selectRoleMemory(scopes: Scopes, brief: string, options: Options = {}): Promise<ShadowSelection> {
  return withViewerOperation("memory.select", async () => {
    const start = performance.now();
    const budgetMs = Math.max(0, options.timeoutMs ?? MEMORY_SELECTION_DEADLINE_MS);
    const deadline = start + budgetMs;
    let provider = options.provider ?? configuredRoleSelectionProvider(options);
    let phaseStart = start;
    const evidence: SelectionEvidence = { ...emptySelectionEvidence("bm25"), provider: provider.id, model: provider.model };
    const phase = (next: string) => {
      const now = performance.now();
      evidence.timings.push([evidence.phase, Math.max(0, now - phaseStart)]);
      evidence.phase = next; phaseStart = now;
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - performance.now()));
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    let abort!: () => void;
    const expired = new Promise<never>((_, reject) => { abort = () => reject(Error("timeout")); signal.addEventListener("abort", abort, { once: true }); });
    void expired.catch(() => {});
    const checkDeadline = () => {
      if (performance.now() >= deadline) controller.abort();
      signal.throwIfAborted();
    };
    // Both local phases spend one slice. Checking the deadline here also
    // catches cancellation while synchronous arithmetic is still running.
    const localCheckpoint = (): Checkpoint => {
      const slice = cooperativeSlice(signal, options.cooperative);
      return () => { checkDeadline(); return slice(); };
    };
    const checkpoint = localCheckpoint();
    // Start external work only after checking the monotonic deadline. A timer
    // callback can run late when the event loop is busy.
    const bounded = async <T>(work: () => Promise<T>, observe?: (value: T) => void): Promise<T> => { checkDeadline(); const result = await Promise.race([work(), expired]); observe?.(result); checkDeadline(); return result; };
    const evaluate = async (): Promise<ShadowSelection> => {
      try {
        checkDeadline();
        const rules = scopes.flatMap(scope => [...scope.rules]);
        const protectedIds = alwaysOn(rules);
        const candidates = rules.filter(rule => !protectedIds.has(rule.id));
        let fallback: Pick<ShadowSelection, "scores" | "shadowIds"> | undefined;
        let suffix = "bm25-no-match";
        try {
          const candidateScores = await bm25(candidates, brief, checkpoint);
          const byId = new Map(candidates.map((rule, i) => [rule.id, candidateScores[i]]));
          const scores = rules.map(rule => byId.get(rule.id) ?? 0);
          evidence.allScores = candidates.map((rule, i) => [rule.id, candidateScores[i]]);
          phase("pack-bm25");
          fallback = await packRoleSelection(scopes, rules, scores, -Infinity, signal, checkpoint);
          suffix = scores.some(score => score > 0) ? "bm25" : "bm25-no-match";
        } catch {
          // A local scoring defect must not bypass a working Decisions path.
          checkDeadline();
        }
        const result = (reason: string): ShadowSelection => fallback
          ? { selector: "bm25", selectorVersion: "bm25-1", reason: `${reason},${suffix}`, ...fallback }
          : failure(`${reason},bm25-error`);
        if (points(candidates.map(ruleLine).join("\n")) > 120_000) return result("jev-pool");
        if (!candidates.length) return result("jev-empty");
        let mayRetry = false;
        const excluded: ClassifierProvider[] = [];
        let attemptedProviders = 0;
        const attempt = async (): Promise<ShadowSelection> => {
          let reservation: Awaited<ReturnType<typeof reserveSelectionSpend>> = null;
          try {
            phase("key");
            const key = await bounded(() => provider.readKey(signal));
            if (!key) { mayRetry = true; return result("jev-no-key"); }
            phase("prepare");
            const plan = provider.prepare({ role: scopes.find(scope => scope.scope.startsWith("role:"))?.scope.split(":").at(-1) ?? "agent", brief, rules: candidates });
            if (!Number.isFinite(plan.ceilingUsd) || (plan.ceilingUsd < 0 || (plan.ceilingUsd === 0 && provider.id !== "chatgpt-plan"))) throw new RoleSelectionProviderError("shape");
            evidence.ceilingUsd = plan.ceilingUsd;
            phase("admission");
            mayRetry = true; // Admission sends no rule text.
            const admission = await bounded(() => plan.admit(key, signal), value => { evidence.admission = value; });
            if (admission.status !== "admitted") { mayRetry = true; return result("jev-provider-limit"); }
            mayRetry = false;
            phase("reserve");
            reservation = await bounded(() => reserveSelectionSpend(plan.ceilingUsd, signal, options.now?.()), held => {
              if (held) evidence.reservedUsd = evidence.costUsd = held.ceiling;
            });
            if (!reservation) { mayRetry = true; return result("jev-cap"); }
            phase("authority");
            const authorize = async () => {
              if (await bounded(() => provider.readKey(signal)) !== key || !roleMemoryEnabled()) throw new RoleSelectionProviderError("authority-changed");
              checkDeadline();
            };
            try { await authorize(); }
            catch (error) {
              mayRetry = !signal.aborted;
              await bounded(() => settleSelectionSpend(reservation!, 0, signal), () => { evidence.costUsd = 0; });
              throw error;
            }
            phase("decisions");
            let accounted = 0, billed = 0, unknown = false;
            evidence.billedUsd = null;
            let probabilities: number[];
            let dispatched = 0;
            const beforeBatch = async () => {
              await bounded(() => countSelectionCall(reservation!.month, signal));
              await authorize();
              if (dispatched++ === 0) attemptedProviders++;
            };
            try {
              probabilities = await bounded(() => plan.decide(key, signal, beforeBatch, (cost, ceiling) => {
                signal.throwIfAborted();
                accounted += ceiling;
                billed += cost ?? ceiling;
                unknown ||= cost === null;
                if (!unknown && Math.abs(accounted - reservation!.ceiling) < 1e-12) evidence.billedUsd = billed;
              }, () => {
                const policy = classifierPolicy("rules", excluded);
                return policy.available && policy.effective === provider.id && roleMemoryEnabled() && !signal.aborted && performance.now() < deadline;
              }));
            } catch (error) {
              mayRetry = error instanceof RoleSelectionProviderError && (["http", "shape"].includes(error.message) || (dispatched === 0 && error.message === "authority-changed"));
              throw error;
            } finally {
              // Replies that were never observed keep their reserved ceiling.
              // Late callbacks cannot refund a timed-out or cancelled request.
              if (!signal.aborted) {
                phase("settle");
                const charge = Math.max(0, reservation.ceiling - accounted) + billed;
                await bounded(() => settleSelectionSpend(reservation!, charge, signal), () => { evidence.costUsd = charge; });
                if (!unknown && Math.abs(accounted - reservation.ceiling) < 1e-12) evidence.billedUsd = billed;
              }
            }
            if (probabilities.length !== candidates.length || probabilities.some(value => !Number.isFinite(value) || value < 0 || value > 1)) throw new RoleSelectionProviderError("shape");
            await authorize();
            evidence.allScores = candidates.map((rule, i) => [rule.id, probabilities[i]]);
            evidence.scoreSource = "jev";
            const jevScores = new Map(evidence.allScores);
            phase("pack-jev");
            return { selector: "jev", selectorVersion: `${provider.model}-v2`, reason: "jev", ...await packRoleSelection(scopes, rules, rules.map(rule => jevScores.get(rule.id) ?? 0), ROLE_SELECTION_THRESHOLD, signal, localCheckpoint()) };
          } catch (error) {
            return result(signal.aborted ? "jev-timeout" : error instanceof RoleSelectionProviderError ? `jev-${error.message}` : error instanceof SyntaxError ? "jev-shape" : "jev-network");
          }
        };
        let selection = await attempt();
        while (mayRetry && attemptedProviders < 2 && !options.provider && options.apiKey === undefined
          && !signal.aborted && performance.now() < deadline && roleMemoryEnabled()) {
          excluded.push(provider.id as ClassifierProvider);
          const next = classifierPolicy("rules", excluded);
          if (!next.available) break;
          const previous = { cost: evidence.costUsd, ceiling: evidence.ceilingUsd, reserved: evidence.reservedUsd, billed: evidence.billedUsd };
          provider = configuredRoleSelectionProvider(options, excluded);
          if (provider.id !== next.effective || excluded.includes(provider.id as ClassifierProvider)) break;
          Object.assign(evidence, { provider: provider.id, model: provider.model, admission: null, costUsd: 0, reservedUsd: 0, ceilingUsd: 0, billedUsd: 0 });
          mayRetry = false;
          selection = await attempt();
          evidence.costUsd += previous.cost;
          evidence.reservedUsd += previous.reserved;
          evidence.ceilingUsd += previous.ceiling;
          evidence.billedUsd = previous.billed === null || evidence.billedUsd === null ? null : previous.billed + evidence.billedUsd;
        }
        return selection;
      } catch { return failure(signal.aborted ? "selector-timeout" : "selector-error"); }
    };
    try {
      const result = await evaluate();
      const finished = performance.now();
      evidence.latencyMs = Math.max(0, finished - start);
      evidence.timings.push([evidence.phase, Math.max(0, finished - phaseStart)]);
      return { ...result, evidence };
    } finally { clearTimeout(timer); signal.removeEventListener("abort", abort); controller.abort(); }
  });
}
