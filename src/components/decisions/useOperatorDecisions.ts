"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { forgetDecisionDraft, reconcileSeatDrafts } from "@/components/prototypeReview/decisionDrafts";
import { fireTasksChanged, TASKS_CHANGED_EVENT } from "@/components/tasks/taskApi";
import type { DecidePrototypeInput, OperatorDecisionView, OperatorDecisionsRead } from "@/lib/prototypeReview/types";
import type { SecretActionAnswer, SecretRequestView } from "@/lib/secretRequests/view";

/** How often an open «Рішення» tab reads its project's decisions. */
export const DECISIONS_POLL_MS = 3000;

/** The cross-project list's key (the Legatus column): every project's
    decisions the caller may read, through `scope=all`. */
export const ALL_DECISIONS = "*";

export function decisionsUrl(project: string, review?: string): string {
  if (project === ALL_DECISIONS) return "/api/projects/decisions?scope=all";
  return `/api/projects/decisions?project=${encodeURIComponent(project)}${review ? `&review=${encodeURIComponent(review)}` : ""}`;
}

/** The operator's three timer actions on a waiting form. */
export type TimerAction = "extend" | "cancel" | "restore";

export type DecisionAnswer = Omit<DecidePrototypeInput, "reviewId">;

/**
 * A project's open decisions while the column shows them: read at once, then
 * every few seconds. An answer leaves the list the moment it is pressed and
 * comes back, with the server's reason and the operator's stored draft, only if the
 * server refused it (docs/design/operator-decision-forms.md §2.4).
 *
 * A record already decided stays where it is: Retry draws its message as on
 * its way and Revoke draws the access as refused, both at once, and a refusal
 * puts the record back as it was beside the reason (audit B13).
 */
export function useOperatorDecisions(project: string, active: boolean, initial?: OperatorDecisionView[]) {
  const [state, setState] = useState<{ project: string; decisions: OperatorDecisionView[] | null; failed: boolean; secretRequests?: SecretRequestView[] }>(
    () => ({ project, decisions: initial ?? null, failed: false }));
  const [withdrawing, setWithdrawing] = useState<string | null>(null);
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const [answering, setAnswering] = useState<ReadonlySet<string>>(() => new Set());
  /* Decided records whose Retry or Revoke is on its way, drawn as it will leave them. */
  const [predicted, setPredicted] = useState<ReadonlyMap<string, OperatorDecisionView>>(() => new Map());
  const inflight = useRef(new Set<string>());
  const [error, setError] = useState<{ reviewId: string; message: string; kind?: "retry" | "revoke" } | null>(null);
  const sequence = useRef(0);
  const current = state.project === project ? state : { project, decisions: null, failed: false };

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const seq = ++sequence.current;
    let unauthorized = false;
    try {
      const response = await fetch(decisionsUrl(project), { signal, cache: "no-store" });
      unauthorized = response.status === 401 || response.status === 403;
      const body = await response.json() as OperatorDecisionsRead & { error?: string };
      if (!response.ok) throw new Error(body.error ?? "decisions unavailable");
      if (seq === sequence.current && !signal?.aborted) {
        setState({ project, decisions: body.decisions, secretRequests: body.secretRequests, failed: false });
        if (project === ALL_DECISIONS) {
          /* Each project's drafts are reconciled against that project's own list. */
          const byProject = new Map<string, OperatorDecisionView[]>();
          for (const decision of body.decisions) byProject.set(decision.project, [...byProject.get(decision.project) ?? [], decision]);
          for (const [key, list] of byProject) reconcileSeatDrafts(key, list);
        } else reconcileSeatDrafts(body.project, body.decisions);
      }
    } catch {
      if (seq === sequence.current && !signal?.aborted) setState((held) => ({
        project, decisions: held.project === project ? held.decisions : null, failed: true,
        secretRequests: !unauthorized && held.project === project ? held.secretRequests : undefined,
      }));
    }
  }, [project]);

  useEffect(() => {
    if (!active || initial) return;
    const controller = new AbortController();
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- the read sets state when its answer arrives */
    void refresh(controller.signal);
    const timer = setInterval(() => { void refresh(controller.signal); }, DECISIONS_POLL_MS);
    /* A decision taken elsewhere (the review window, another tab's column) leaves the list at once. */
    const changed = () => { void refresh(controller.signal); };
    window.addEventListener(TASKS_CHANGED_EVENT, changed);
    return () => { controller.abort(); clearInterval(timer); window.removeEventListener(TASKS_CHANGED_EVENT, changed); };
  }, [active, initial, refresh]);

  /* The list as last read, so an answer from the cross-project list names its own project. */
  const listed = useRef<OperatorDecisionView[] | null>(null);
  useEffect(() => { listed.current = current.decisions; });
  const answer = useCallback(async (reviewId: string, body: DecisionAnswer | { retry: true }, record?: OperatorDecisionView): Promise<boolean> => {
    if (inflight.current.has(reviewId)) return false;
    const target = project === ALL_DECISIONS ? (record ?? listed.current?.find((row) => row.id === reviewId))?.project : project;
    if (!target) return false;
    inflight.current.add(reviewId);
    setError(null);
    const decided = record?.decision ? recordAfter(record, body) : null;
    if (decided) setPredicted((held) => new Map(held).set(reviewId, decided));
    else setAnswering((held) => new Set([...held, reviewId]));
    ++sequence.current;
    try {
      const response = await fetch("/api/projects/decisions", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: target, reviewId, ...body }),
      });
      const result = await response.json() as OperatorDecisionsRead & { error?: string };
      if (!response.ok) throw new Error(result.error ?? "the answer could not be saved");
      ++sequence.current;
      /* Saved: the draft the form kept as the operator typed goes. A refusal leaves it for the form that comes back. */
      if (!("retry" in body) && !decided) forgetDecisionDraft(reviewId);
      /* The answer is the project's next read; the cross-project list keeps its
         other projects' rows and drops or replaces only that project's. */
      setState(held => ({ project, failed: false,
        decisions: project === ALL_DECISIONS
          ? [...(held.decisions ?? []).filter(row => row.project !== result.project), ...result.decisions.map(row => ({ ...row, project: result.project }))]
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
          : result.decisions,
        secretRequests: held.project === project ? held.secretRequests : undefined }));
      fireTasksChanged();
      return true;
    } catch (failure) {
      setError({ reviewId, message: failure instanceof Error ? failure.message : String(failure), ...(decided ? { kind: "retry" in body ? "retry" as const : "revoke" as const } : {}) });
      return false;
    } finally {
      inflight.current.delete(reviewId);
      setAnswering((held) => { if (!held.has(reviewId)) return held; const next = new Set(held); next.delete(reviewId); return next; });
      setPredicted((held) => { if (!held.has(reviewId)) return held; const next = new Map(held); next.delete(reviewId); return next; });
    }
  }, [project]);

  /* A timer action keeps the row and its draft: it only replaces the project's list with the server's answer. */
  const [timing, setTiming] = useState<string | null>(null);
  const [timerError, setTimerError] = useState<{ reviewId: string; message: string } | null>(null);
  const timer = useCallback(async (decision: OperatorDecisionView, action: TimerAction): Promise<boolean> => {
    if (inflight.current.has(decision.id)) return false;
    inflight.current.add(decision.id);
    setTiming(decision.id); setTimerError(null);
    ++sequence.current;
    try {
      const response = await fetch("/api/projects/decisions", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: decision.project, reviewId: decision.id, deadline: action }),
      });
      const result = await response.json() as OperatorDecisionsRead & { error?: string };
      if (!response.ok) throw new Error(result.error ?? "the timer could not be changed");
      ++sequence.current;
      setState(held => ({ project, failed: false,
        decisions: project === ALL_DECISIONS
          ? [...(held.decisions ?? []).filter(row => row.project !== result.project), ...result.decisions.map(row => ({ ...row, project: result.project }))]
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
          : result.decisions,
        secretRequests: held.project === project ? held.secretRequests : undefined }));
      fireTasksChanged();
      return true;
    } catch (failure) {
      setTimerError({ reviewId: decision.id, message: failure instanceof Error ? failure.message : String(failure) });
      return false;
    } finally { inflight.current.delete(decision.id); setTiming(null); }
  }, [project]);

  const withdraw = useCallback(async (decision: OperatorDecisionView) => {
    if (inflight.current.has(decision.id)) return;
    inflight.current.add(decision.id);
    setWithdrawing(decision.id); setWithdrawError(null);
    ++sequence.current;
    try {
      const response = await fetch("/api/attention/dismissals", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: decision.project, target: { kind: "prototype", taskId: decision.taskId, reviewId: decision.id } }),
      });
      if (!response.ok) throw new Error("withdrawal refused");
      ++sequence.current;
      setState(held => ({ ...held, decisions: held.decisions?.filter(row => row.id !== decision.id) ?? null }));
      fireTasksChanged();
    } catch { setWithdrawError(decision.id); }
    finally { inflight.current.delete(decision.id); setWithdrawing(null); }
  }, []);

  const updateSecrets = (request: SecretRequestView, answer: SecretActionAnswer) => {
    const removeAll = answer.code === "operator_only" || answer.code === "owner_required";
    const remove = !answer.code || answer.code === "secret_not_pending" || answer.code === "secret_expired";
    if (!answer.secretRequests && !removeAll && !remove) return;
    ++sequence.current;
    const fresh = answer.secretRequests?.find(row => row.id === request.id);
    setState(held => held.project !== project ? held : { ...held, secretRequests: removeAll ? undefined
      : held.secretRequests?.flatMap(row => {
        if (row.id !== request.id) return [row];
        if (remove) return [];
        return [fresh && row.destinationRevision === request.destinationRevision ? fresh : row];
      }) });
    fireTasksChanged();
  };
  const decisions = current.decisions?.filter((decision) => !answering.has(decision.id)).map((decision) => predicted.get(decision.id) ?? decision) ?? null;
  return { decisions, secretRequests: current.secretRequests, updateSecrets, loaded: current.decisions !== null, failed: current.failed && current.decisions === null, answer, error, refresh, timer, timing, timerError, withdraw, withdrawing, withdrawError };
}

/** A decided record as its Retry (the message on its way) or its Revoke (the access refused) leaves it. */
export function recordAfter(record: OperatorDecisionView, body: DecisionAnswer | { retry: true }): OperatorDecisionView | null {
  const made = record.decision;
  if (!made) return null;
  if ("retry" in body) return { ...record, decision: { ...made, delivery: { state: "pending", retryable: false } } };
  if (record.nativeAssociationState === "approved") return { ...record, nativeAssociationState: "refused" };
  return null;
}
