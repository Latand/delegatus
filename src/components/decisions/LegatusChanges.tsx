"use client";

import { LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { fireTasksChanged } from "@/components/tasks/taskApi";
import { useLocale, type MessageKey, type TFunction } from "@/lib/i18n";
import type { LegatusChangeView } from "@/lib/orchestrator/legatusChanges";

import { ANSWERED_POLL_MS, answeredWhen } from "./AnsweredForYou";
import { AuthorBadge } from "./AuthorBadge";
import { useDecisionOrigin } from "./decisionOrigin";

/*
 * What Legatus changed on its standing authority
 * (docs/design/legatus/authority.md), newest first, above the forms it
 * answered: when, in which project, what and why, and one tap to put the
 * earlier value back while it still can be.
 */

const PAGE = 5;
type Page = { changes: LegatusChangeView[]; next: string | null };
const KIND: Record<LegatusChangeView["subject"]["kind"], MessageKey> = {
  call: "legatusChanges.kind.call", task: "legatusChanges.kind.task", pipeline: "legatusChanges.kind.pipeline", agent: "legatusChanges.kind.agent",
  attention: "legatusChanges.kind.attention", "task-link": "legatusChanges.kind.taskLink", archive: "legatusChanges.kind.archive", launch: "legatusChanges.kind.launch",
  setting: "legatusChanges.kind.setting", "seat-tick": "legatusChanges.kind.seatTick", roles: "legatusChanges.kind.roles", "worker-limit": "legatusChanges.kind.workerLimit",
  updates: "legatusChanges.kind.updates", "cloud-environment": "legatusChanges.kind.cloudEnvironment", "account-binding": "legatusChanges.kind.accountBinding",
  "account-selection": "legatusChanges.kind.accountSelection", account: "legatusChanges.kind.account", "account-policy": "legatusChanges.kind.accountPolicy", "reset-credit": "legatusChanges.kind.resetCredit",
};
/** The fields a person meets most, in words; any other keeps the name its writer gives it. */
const FIELD: Partial<Record<string, MessageKey>> = {
  text: "legatusChanges.field.text",
  details: "legatusChanges.field.details",
  status: "legatusChanges.field.status",
  priority: "legatusChanges.field.priority",
  dueAt: "legatusChanges.field.dueAt",
  enabled: "legatusChanges.field.enabled",
  wakeIntervalMinutes: "legatusChanges.field.wakeIntervalMinutes",
  value: "legatusChanges.field.value",
  inUse: "legatusChanges.field.inUse",
  spendCredits: "legatusChanges.field.spendCredits",
  active: "legatusChanges.field.active",
  automaticSwitching: "legatusChanges.field.automaticSwitching",
  bound: "legatusChanges.field.bound",
  fallback: "legatusChanges.field.fallback",
  environmentId: "legatusChanges.field.environmentId",
  state: "legatusChanges.field.state",
  tasks: "legatusChanges.field.tasks",
  dismissed: "legatusChanges.field.dismissed",
  mergeOnReview: "legatusChanges.field.mergeOnReview",
  name: "legatusChanges.field.name",
  archived: "legatusChanges.field.archived",
  order: "legatusChanges.field.order",
  task: "legatusChanges.field.text",
  spec: "legatusChanges.field.spec",
  repoDir: "legatusChanges.field.repoDir",
  link: "legatusChanges.field.link",
  locale: "legatusChanges.field.locale",
  localeSource: "legatusChanges.field.localeSource",
  timeZone: "legatusChanges.field.timeZone",
};
/** What a value says to a person: a mark is there or not, a link names its agent, a path is only counted. */
function meant(change: LegatusChangeView, field: string, value: unknown): unknown {
  const row = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (change.subject.kind === "attention") return !!row && !row.restoredAt;
  if (change.subject.kind === "task-link" && field === "link") return row ? row.conversationId ?? row.path : null;
  if (change.subject.kind === "archive") return Array.isArray(value) ? value.length : value;
  return Array.isArray(value) && value.every(item => typeof item === "string") ? value.join(", ") : value;
}
const QUIET = "inline-flex h-6 shrink-0 items-center gap-1 rounded-control px-1 text-label font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-45 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:px-2";

function shown(t: TFunction, value: unknown): string {
  if (value === null || value === undefined || value === "") return t("legatusChanges.none");
  if (typeof value === "boolean") return t(value ? "legatusChanges.on" : "legatusChanges.off");
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
}

/** The thing itself, in the words it carries: a card's first line, an account's name. */
function subjectName(change: LegatusChangeView): string | null {
  const text = change.after?.text ?? change.before?.text;
  if (change.subject.kind === "task" && typeof text === "string") return text.split("\n", 1)[0]!;
  return "accountId" in change.subject ? change.subject.accountId : "area" in change.subject ? change.subject.area : null;
}

export function LegatusChanges({ touch = false, initial, clock = Date.now }: { touch?: boolean; initial?: Page; clock?: () => number }) {
  const { t, locale } = useLocale();
  const origin = useDecisionOrigin();
  const [page, setPage] = useState<Page | null>(initial ?? null);
  const [open, setOpen] = useState<string | null>(null);
  const [undoing, setUndoing] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; text: string } | null>(null);
  const reads = useRef(0);

  const read = useCallback(async (after?: string) => {
    const mine = after ? null : ++reads.current;
    try {
      const response = await fetch(`/api/legatus/changes?${new URLSearchParams({ limit: String(PAGE), ...(after ? { after } : {}) })}`, { cache: "no-store" });
      if (!response.ok) return;
      const next = await response.json() as Page;
      if (mine !== null && mine !== reads.current) return;
      setPage(held => {
        if (after) return { changes: [...held?.changes ?? [], ...next.changes.filter(row => !held?.changes.some(old => old.id === row.id))], next: next.next };
        // A fresh first page over older pages already shown.
        const last = next.changes.at(-1), tail = last && next.next ? held?.changes.filter(row => row.at < last.at && !next.changes.some(old => old.id === row.id)) ?? [] : [];
        return { changes: [...next.changes, ...tail], next: tail.length ? held!.next : next.next };
      });
    } catch { /* The next read tries again; what is shown stays. */ }
  }, []);

  useEffect(() => {
    if (initial) return;
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- the read sets state when its answer arrives */
    void read();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void read(); }, ANSWERED_POLL_MS);
    const held = reads;
    return () => { ++held.current; clearInterval(timer); };
  }, [initial, read]);

  const undo = async (change: LegatusChangeView) => {
    if (undoing) return;
    setUndoing(change.id);
    setFailed(null);
    try {
      const response = await fetch(`/api/legatus/changes/${encodeURIComponent(change.id)}/undo`, { method: "POST" });
      const body = await response.json().catch(() => null) as { change?: LegatusChangeView; code?: string } | null;
      if (!response.ok || !body?.change) {
        setFailed({ id: change.id, text: t(body?.code === "changed_since" ? "legatusChanges.changedSince" : "legatusChanges.undoFailed") });
        return;
      }
      // A read that left before the undo would bring the old row back.
      ++reads.current;
      setPage(held => held && { ...held, changes: held.changes.map(row => row.id === change.id ? body.change! : row) });
      fireTasksChanged();
    } catch { setFailed({ id: change.id, text: t("legatusChanges.undoFailed") }); }
    finally { setUndoing(null); }
  };

  if (!page?.changes.length) return null;
  return (
    <section data-legatus-changes={page.changes.length} aria-label={t("legatusChanges.title")} className={`max-h-[45%] shrink-0 overflow-y-auto border-b border-border ${touch ? "px-4 pt-3" : "px-3 pt-3"}`}>
      <h3 className="m-0 px-1 text-label font-semibold text-secondary">{t("legatusChanges.title")}</h3>
      <ul className="m-0 flex list-none flex-col p-0">
        {page.changes.map(change => {
          const fields = [...new Set([...Object.keys(change.before ?? {}), ...Object.keys(change.after ?? {})])];
          const name = subjectName(change), details = open === change.id, detailsId = `legatus-change-${change.id}`;
          const where = change.projects.map(project => origin?.projectName(project) ?? project).join(", ") || t("legatusChanges.installation");
          const label = (field: string) => change.subject.kind === "attention" ? t(field.startsWith("escalation:") ? "legatusChanges.field.escalated" : "legatusChanges.field.dismissed") : FIELD[field] ? t(FIELD[field]) : field;
          const state = change.undoneAt ? t("legatusChanges.undone", { time: answeredWhen(change.undoneAt, locale, clock()) })
            : change.phase === "refused" ? t("legatusChanges.refused") : change.phase === "unknown" ? t("legatusChanges.unknown") : change.phase === "admitted" ? t("legatusChanges.running") : null;
          return (
            <li key={change.id} data-legatus-change={change.id} className="flex flex-col gap-1 border-b border-border px-1 py-2.5 last:border-b-0">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <AuthorBadge author="legatus" />
                <time dateTime={change.at} className="shrink-0 text-label tabular-nums text-muted">{answeredWhen(change.at, locale, clock())}</time>
                <span className="min-w-0 flex-1 truncate text-label text-secondary" title={where}>{where}</span>
                {change.undo === "ready" || undoing === change.id ? (
                  <button type="button" data-legatus-undo="" className={QUIET} disabled={undoing !== null} onClick={() => void undo(change)}>
                    {undoing === change.id ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}{t("legatusChanges.undo")}
                  </button>
                ) : null}
              </div>
              <p className="m-0 text-body font-semibold text-primary [overflow-wrap:anywhere]">{t(KIND[change.subject.kind])}{name ? `: ${name}` : ""}</p>
              <p data-legatus-reason="" className="m-0 text-ui text-secondary [overflow-wrap:anywhere]">{change.reason}</p>
              {fields.length ? (
                <button type="button" data-legatus-values="" aria-expanded={details} aria-controls={detailsId} className={`${QUIET} -ml-1 self-start`} onClick={() => setOpen(details ? null : change.id)}>
                  {t("legatusChanges.values")} <span aria-hidden className={`inline-block transition-transform ${details ? "rotate-90" : ""}`}>›</span>
                </button>
              ) : null}
              {details ? (
                <dl id={detailsId} className="m-0 flex flex-col gap-1 text-ui">
                  {fields.map(field => (
                    <div key={field} className="[overflow-wrap:anywhere]">
                      <dt className="inline text-muted">{label(field)}: </dt>
                      <dd className="m-0 inline text-primary"><s className="text-muted">{shown(t, meant(change, field, change.before?.[field]))}</s> → {shown(t, meant(change, field, change.after?.[field]))}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {state ? <p data-legatus-state={change.undoneAt ? "undone" : change.phase} className="m-0 text-label text-muted">{state}</p> : null}
              {failed?.id === change.id ? <p role="alert" data-legatus-undo-failed="" className="m-0 text-ui text-danger">{failed.text}</p> : null}
            </li>
          );
        })}
      </ul>
      {page.next ? <button type="button" data-legatus-older="" className={`${QUIET} my-1`} onClick={() => void read(page.next!)}>{t("legatusChanges.older")}</button> : null}
    </section>
  );
}
