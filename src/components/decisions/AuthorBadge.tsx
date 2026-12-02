"use client";

import { Bot, Landmark, User } from "lucide-react";

import { useLocale } from "@/lib/i18n";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import type { OperatorDecisionView } from "@/lib/prototypeReview/types";

/*
 * Who a record is from, in a word (docs/design/legatus/build-plan.md, slice 4):
 * «Legatus», «Orchestrator» or «You · typed». Operator and Legatus decisions
 * never mix, so every surface that shows one names its author with this one
 * badge; the word carries the meaning and the mark only repeats it.
 */

export type DecisionAuthor = "legatus" | "orchestrator" | "you-typed";

const MARK = { legatus: Landmark, orchestrator: Bot, "you-typed": User } as const;
const WORD = { legatus: "author.legatus", orchestrator: "author.orchestrator", "you-typed": "author.youTyped" } as const;

export function AuthorBadge({ author }: { author: DecisionAuthor }) {
  const { t } = useLocale();
  const Mark = MARK[author];
  return (
    <span
      data-author-badge={author}
      className={`inline-flex h-5 shrink-0 items-center gap-1 rounded-full border px-1.5 text-caption font-semibold leading-none ${author === "legatus" ? "border-accent/45 text-accent" : "border-border text-secondary"}`}
    >
      <Mark className="h-3 w-3 shrink-0" aria-hidden />
      {t(WORD[author])}
    </span>
  );
}

/** A form's author: Legatus's own, a project orchestrator's, or none for a
    pipeline stage's round, which names its task instead. */
export function decisionAuthor(decision: Pick<OperatorDecisionView, "project" | "taskId">): DecisionAuthor | null {
  if (isLegatusProject(decision.project)) return "legatus";
  return decision.taskId === null ? "orchestrator" : null;
}
