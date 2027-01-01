"use client";

import { useEffect, useState } from "react";
import { useAgentLaunchDraft, type AgentLaunchDraft } from "@/components/draft/AgentLaunchControls";
import { parseProjectPolicy, type ProjectPolicy } from "@/components/kanban/accountChoice";
import { useLocale } from "@/lib/i18n";

/** Only a click in this draft can opt out. Storage, prefill and the incumbent
 * all go through the project's defaults, including after an engine change. */
export function useSeatLaunchDraft(project: string, options: Parameters<typeof useAgentLaunchDraft>[0]): AgentLaunchDraft {
  const draft = useAgentLaunchDraft(options);
  const [read, setRead] = useState<{ project: string; policy: ProjectPolicy }>();
  const [choice, setChoice] = useState<{ project: string; id: string }>();
  useEffect(() => {
    const controller = new AbortController();
    void fetch(`/api/account-project-bindings?project=${encodeURIComponent(project)}`, { cache: "no-store", signal: controller.signal })
      .then(async (response): Promise<ProjectPolicy> => response.ok ? parseProjectPolicy(await response.json()) : { state: "unknown" })
      .catch((): ProjectPolicy => ({ state: "unknown" }))
      .then(policy => { if (!controller.signal.aborted) setRead({ project, policy }); });
    return () => controller.abort();
  }, [project]);

  const { engine, accounts } = draft;
  if (engine !== "claude" && engine !== "codex") return draft;
  const policy = read?.project === project ? read.policy : undefined;
  const pool = policy?.state === "known" ? policy.engines[engine] : undefined;
  // A member may have no access to the owner's list. Leave selection to spawn.
  if (!pool) return { ...draft, launchAccountId: "", accounts: [], accountPending: !policy };
  if (!pool.restricted) return draft;
  const usable = accounts.filter(row => row.authPresent && !row.signedOut);
  const allowed = usable.filter(row => pool.allowed.has(row.id));
  const outsideAccountId = choice?.project === project && choice.id === draft.accountId
    && usable.some(row => row.id === choice.id) && !pool.allowed.has(choice.id) ? choice.id : undefined;
  const launchAccountId = outsideAccountId ?? allowed.find(row => row.id === draft.accountId)?.id
    ?? allowed.find(row => row.id === draft.activeAccountId)?.id ?? allowed[0]?.id ?? "";
  return {
    ...draft, launchAccountId, outsideAccountId, allowedAccounts: pool.allowed,
    // With no catalog the empty id lets the server select within the project.
    accountMissing: !!draft.catalog && !launchAccountId,
    setEngine(value) { setChoice(undefined); draft.setEngine(value); },
    pickAccount(id) {
      setChoice({ project, id });
      draft.setAccountId(id);
    },
  };
}

export function SeatAccountWarning({ draft }: { draft: AgentLaunchDraft }) {
  const { t } = useLocale();
  if (!draft.accountMissing && !draft.outsideAccountId) return null;
  return (
    <p role="status" data-seat-account-warning className="shrink-0 rounded-control border border-warning/45 bg-warning-soft px-3 py-2 text-ui text-warning">
      {t(draft.accountMissing ? "orchPanel.noAccount" : "orchPanel.outsideAccount")}
    </p>
  );
}
