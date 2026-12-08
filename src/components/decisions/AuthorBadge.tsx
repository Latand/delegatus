"use client";

import { Bot, User } from "lucide-react";

import { RoleAvatar } from "@/components/brand/RoleAvatar";
import { useLocale } from "@/lib/i18n";
import type { OperatorDecisionView } from "@/lib/prototypeReview/types";
import { seatRole } from "@/lib/roleFrames";

/*
 * Who a record is from, in a word (docs/design/legatus/build-plan.md, slice 4):
 * «Legatus», «Orchestrator» or «You · typed». Operator and Legatus decisions
 * never mix, so every surface that shows one names its author with this one
 * badge; the word carries the meaning and the mark only repeats it. Legatus's
 * mark is its own costume, the crested helmet at 14 px (slice 14a).
 */

export type DecisionAuthor = "legatus" | "orchestrator" | "you-typed";

const MARK = { orchestrator: Bot, "you-typed": User } as const;
const WORD = { legatus: "author.legatus", orchestrator: "author.orchestrator", "you-typed": "author.youTyped" } as const;

function AuthorMark({ author }: { author: DecisionAuthor }) {
  if (author === "legatus") return <RoleAvatar role="legatus" size={14} />;
  const Mark = MARK[author];
  return <Mark className="h-3 w-3 shrink-0" aria-hidden />;
}

export function AuthorBadge({ author }: { author: DecisionAuthor }) {
  const { t } = useLocale();
  return (
    <span
      data-author-badge={author}
      className={`inline-flex h-5 shrink-0 items-center gap-1 rounded-full border px-1.5 text-caption font-semibold leading-none ${author === "legatus" ? "border-accent/45 text-accent" : "border-border text-secondary"}`}
    >
      <AuthorMark author={author} />
      {t(WORD[author])}
    </span>
  );
}

/** A form's author: Legatus's own, a project orchestrator's, or none for a
    pipeline stage's round, which names its task instead. */
export function decisionAuthor(decision: Pick<OperatorDecisionView, "project" | "taskId">): DecisionAuthor | null {
  if (seatRole(decision.project) === "legatus") return "legatus";
  return decision.taskId === null ? "orchestrator" : null;
}
